import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import request from 'supertest';
import { clerkClient } from '@clerk/express';
import { errorHandler } from '../middleware/errorHandler.js';
import showRouter from '../routes/showRoutes.js';
import adminRouter from '../routes/adminRoutes.js';
import userRouter from '../routes/userRoutes.js';
import { resolveFavoriteMovies } from '../controllers/userController.js';
import Movie from '../models/Movie.js';
import SiteConfig from '../models/SiteConfig.js';
import Show from '../models/Show.js';

// Use local rate limits and stubbed users. Never fall through to external services.
process.env.REDIS_URL = '';
process.env.TMDB_API_KEY = '';
const catalog = (t, userId) => {
    const original = Object.getOwnPropertyDescriptor(clerkClient, 'users');
    Object.defineProperty(clerkClient, 'users', { configurable: true, value: {
        getUser: async () => ({ privateMetadata: { role: userId } }),
    } });
    t.after(() => {
        if (original) Object.defineProperty(clerkClient, 'users', original);
        else delete clerkClient.users;
    });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.auth = () => ({ userId }); next(); });
    app.use('/show', showRouter);
    app.use('/admin', adminRouter);
    app.use('/user', userRouter);
    app.use(errorHandler);
    return request(app);
};

test('TMDB proxy rejects invalid scalar, batch and query shapes before lookup', async (t) => {
    const api = catalog(t);
    for (const path of [
        'popular?page=1&page=2', 'upcoming?page=501', 'now-playing?page=1abc',
        'home-now-showing?region=invalid', 'movie/0123', 'movie/1234567890123/videos',
        'movie/123/similar?limit=-1', 'search?query=ab&query=cd', 'search?query=' + 'x'.repeat(101),
        'image?path=/p.jpg&size=w500&size=w780', 'trailers?limit=21',
    ]) {
        const res = await api.get('/show/tmdb/' + path).expect(400);
        assert.equal(res.body.code, 'VALIDATION_ERROR', path);
    }
    await api.post('/show/tmdb/trailers').send({ movieIds: [['123']] }).expect(400);
});

test('route schemas accept every request the deployed client sends', () => {
    // Mirrors client/src/services/tmdb.js, heroImages.js and the admin pages.
    const calls = [
        [showRouter, 'get', '/tmdb/popular', 'query', { page: '21' }],
        [showRouter, 'get', '/tmdb/upcoming', 'query', { page: '1' }],
        [showRouter, 'get', '/tmdb/now-playing', 'query', { page: '1' }],
        [showRouter, 'get', '/tmdb/home-now-showing', 'query', { limit: '20', region: 'VN' }],
        [showRouter, 'get', '/tmdb/home-now-showing', 'query', { limit: '10' }],
        [showRouter, 'get', '/tmdb/image', 'query', { path: '/abc_-1.jpg', size: 'original' }],
        [showRouter, 'get', '/tmdb/trailers', 'query', { limit: '10' }],
        [showRouter, 'post', '/tmdb/trailers', 'body', { movieIds: ['550', '551'] }],
        [showRouter, 'get', '/tmdb/search', 'query', { query: ' spider man ', page: '1' }],
        [showRouter, 'get', '/tmdb/movie/:movieId/similar', 'query', { limit: '10' }],
        [showRouter, 'post', '/add', 'body', {
            movieId: 550, showPrice: 12.5, showInput: [{ date: '2099-01-31', times: ['09:05', '23:59'] }],
        }],
        [adminRouter, 'get', '/all-shows', 'query', {}],
        [adminRouter, 'get', '/all-bookings', 'query', {}],
        [adminRouter, 'put', '/hero', 'body', { mode: 'auto', movieIds: [] }],
        [adminRouter, 'put', '/hero', 'body', { mode: 'manual', movieIds: ['1', '2', '3', '4', '5'] }],
    ];
    for (const [router, method, path, source, value] of calls) {
        const route = router.stack.find((layer) => layer.route?.path === path && layer.route.methods[method])?.route;
        const schema = route?.stack.map((layer) => layer.handle.schemas?.[source]).find(Boolean);
        assert.ok(schema, `${method} ${path} has no ${source} schema`);
        const result = schema.safeParse(value);
        assert.ok(result.success, `${method} ${path} rejects ${JSON.stringify(value)}: ${result.error?.message}`);
    }
});

test('profile creation, admin filters and show input reject unauthorized fields and wrong types', async (t) => {
    const api = catalog(t, 'admin');
    await api.post('/user/profiles').send({ id: 'p1', name: 'An', avatarId: 'nitro-red' }).expect(400);
    await api.patch('/user/profiles/p1').send({ isKids: 'false' }).expect(400);
    await api.get('/admin/all-shows?movieId[$ne]=123').expect(400);
    await api.get('/admin/all-bookings?status=other').expect(400);
    await api.get('/admin/all-shows?sortBy=occupiedSeats').expect(400);
    await api.put('/admin/hero').send({ unexpected: 'field' }).expect(400);
    const showInput = [{ date: '2028-02-29', times: ['10:00'] }];
    for (const showPrice of [true, [10], -1, '0x10']) {
        await api.post('/show/add').send({ movieId: 123, showInput, showPrice }).expect(400);
    }
    await api.post('/show/add').send({ movieId: 123, showInput: [...showInput, ...showInput], showPrice: 10 }).expect(400);
});

for (const [user, status] of [[undefined, 401], ['member', 403]]) {
    test('catalog writes require administrator access (' + status + ')', async (t) => {
        const api = catalog(t, user);
        for (const path of [
            '/show/import-trending', '/show/add', '/show/sync-now-playing', '/admin/hero/randomize', '/admin/catalog/refresh',
        ]) await api.post(path).send({}).expect(status);
        await api.put('/admin/hero').send({}).expect(status);
        await api.get('/admin/all-bookings').expect(status);
        await api.get('/admin/all-shows').expect(status);
    });
}

const movie = { _id: '550', title: 'Movie', heroVideoStorageId: 'private', heroVideoPublicId: 'private' };
const chain = (rows) => ({
    sort() { return this; },
    select() { return this; },
    async lean() { return rows; },
});

// The on-demand fallback for featured movies is covered by catalogSchedule.integration.test.js.
test('with generation switched off, reading a movie is read-only and omits storage metadata', async (t) => {
    const api = catalog(t);
    process.env.DEMO_SHOWTIMES_ENABLED = 'false';
    t.after(() => delete process.env.DEMO_SHOWTIMES_ENABLED);
    t.mock.method(Show, 'find', () => chain([]));
    t.mock.method(Movie, 'findById', () => chain(movie));
    const writes = t.mock.method(Show, 'bulkWrite', async () => ({ upsertedCount: 1 }));
    const settings = t.mock.method(SiteConfig, 'findOne', () => chain(null));
    const res = await api.get('/show/550').expect(200);
    assert.equal(settings.mock.callCount(), 0, 'GET must not initiate a schedule sync');
    assert.equal(writes.mock.callCount(), 0);
    assert.deepEqual(res.body.dateTime, {});
    assert.deepEqual(res.body.movie, { _id: '550', title: 'Movie' });
});

test('favorites use bounded scalar IDs and project public movie fields only', async () => {
    const favorites = await resolveFavoriteMovies('member', {
        getUser: async () => ({ privateMetadata: { favorites: ['550', { $ne: null }, ['123'], 'historical-id'] } }),
        findMovies: async (ids) => {
            assert.deepEqual(ids, ['550', 'historical-id']);
            return [movie];
        },
    });
    assert.deepEqual(favorites, [{ _id: '550', title: 'Movie' }]);
});
