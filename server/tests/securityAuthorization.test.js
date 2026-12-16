import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import { clerkClient } from '@clerk/express';
import request from 'supertest';

// Real Clerk middleware, verifying locally signed session tokens. No provider is called.
const clerk = generateKeyPairSync('rsa', { modulusLength: 2048 });
const clientOrigin = 'https://nitrocine.vercel.app';
const issuer = 'https://clerk.fixture.example';
Object.assign(process.env, {
    NODE_ENV: 'test', VERCEL: '', VERCEL_ENV: '', TRUST_PROXY_HOPS: '', CLIENT_URL: '', CORS_ALLOWED_ORIGINS: '',
    REDIS_URL: '', MONGODB_URI: '', CLERK_ISSUER: '', CLERK_AUDIENCE: '', CLERK_TELEMETRY_DISABLED: '1',
    CLERK_PUBLISHABLE_KEY: `pk_test_${Buffer.from('clerk.fixture.example$').toString('base64')}`,
    CLERK_SECRET_KEY: 'sk_test_fixture',
    CLERK_JWT_KEY: clerk.publicKey.export({ type: 'spki', format: 'pem' }),
});
const { createApp } = await import('../core/createApp.js');
const routers = {
    '/api/show': (await import('../routes/showRoutes.js')).default,
    '/api/booking': (await import('../routes/bookingRoutes.js')).default,
    '/api/admin': (await import('../routes/adminRoutes.js')).default,
    '/api/user': (await import('../routes/userRoutes.js')).default,
    '/api/v1': (await import('../routes/v1Routes.js')).default,
};

const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const sessionToken = (claims = {}, key = clerk.privateKey) => {
    const now = Math.floor(Date.now() / 1000);
    // `cat` is how Clerk marks a session token.
    const unsigned = `${encode({ alg: 'RS256', typ: 'JWT', kid: 'ins_fixture', cat: 'cl_B7d4PD111AAA' })}.${encode({
        iss: issuer, sub: 'user_regular', sid: 'sess_fixture', azp: clientOrigin,
        iat: now - 10, nbf: now - 10, exp: now + 60, ...claims,
    })}`;
    return `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(key).toString('base64url')}`;
};

const app = () => request(createApp({ connectDatabase: async () => {} }));
const http = app();
const errorCode = ({ body }) => body.error?.code ?? body.code;

// Everything not listed here has to be admin-only, so a new route fails this
// file until it is either guarded or deliberately added to a list.
const PUBLIC = new Set([
    'GET /api/show/hero', 'GET /api/show/all', 'GET /api/show/cinemas', 'GET /api/show/:movieId',
    'GET /api/show/tmdb/popular', 'GET /api/show/tmdb/upcoming', 'GET /api/show/tmdb/now-playing',
    'GET /api/show/tmdb/home-now-showing', 'GET /api/show/tmdb/image', 'GET /api/show/tmdb/trailers',
    'POST /api/show/tmdb/trailers', 'GET /api/show/tmdb/search', 'GET /api/show/tmdb/movie/:movieId',
    'GET /api/show/tmdb/movie/:movieId/videos', 'GET /api/show/tmdb/movie/:movieId/similar',
    'GET /api/booking/seat/:showId',
    'GET /api/v1/movies', 'GET /api/v1/showtimes', 'GET /api/v1/cinemas',
    'GET /api/v1/showtimes/:showId/seats', 'GET /api/v1/openapi.json',
]);
const SIGNED_IN = new Set([
    'POST /api/booking/create', 'POST /api/booking/pay-now', 'POST /api/booking/pay-all',
    'DELETE /api/booking/:id', 'GET /api/booking/my-bookings',
    'GET /api/user/bookings', 'POST /api/user/update-favorite', 'GET /api/user/favorites',
    'GET /api/user/profiles', 'POST /api/user/profiles', 'PATCH /api/user/profiles/:profileId',
    'DELETE /api/user/profiles/:profileId', 'POST /api/user/sync-avatar',
    'POST /api/v1/bookings', 'GET /api/v1/me/bookings', 'POST /api/v1/bookings/:id/checkout',
    'POST /api/v1/checkout/batch', 'POST /api/v1/bookings/:id/cancel',
]);

const routes = Object.entries(routers).flatMap(([mount, router]) => router.stack
    .filter(({ route }) => route)
    .flatMap(({ route }) => Object.keys(route.methods).map((method) => ({
        name: `${method.toUpperCase()} ${mount}${route.path}`,
        call: (token) => {
            const req = http[method](mount + route.path.replace(/:\w+/g, '65f000000000000000000001'));
            return token ? req.set('Authorization', `Bearer ${token}`) : req;
        },
    }))));

test('the route list covers every router the app mounts and every listed route exists', () => {
    const mounted = createApp({ connectDatabase: async () => {} }).router.stack
        .map(({ handle }) => handle).filter((handle) => Array.isArray(handle.stack));
    assert.deepEqual(new Set(mounted), new Set(Object.values(routers)));
    const names = routes.map(({ name }) => name);
    for (const name of [...PUBLIC, ...SIGNED_IN]) assert.ok(names.includes(name), name);
});

test('guests get 401 on every protected route and non-admins get 403 on every admin route', async (t) => {
    // Only private metadata is trusted; a user can write the unsafe kind.
    t.mock.method(clerkClient.users, 'getUser', async () => (
        { privateMetadata: {}, publicMetadata: { role: 'admin' }, unsafeMetadata: { role: 'admin' } }));
    t.mock.method(clerkClient.sessions, 'getSession', async () => ({ status: 'active', userId: 'user_regular' }));
    const token = sessionToken();
    let admin = 0;
    for (const { name, call } of routes) {
        if (PUBLIC.has(name)) continue;
        const guest = await call();
        assert.deepEqual([guest.status, errorCode(guest)], [401, 'AUTHENTICATION_REQUIRED'], name);
        if (SIGNED_IN.has(name)) continue;
        admin += 1;
        const regular = await call(token);
        assert.deepEqual([regular.status, errorCode(regular)], [403, 'ADMIN_REQUIRED'], name);
    }
    assert.ok(admin >= 16, `only ${admin} admin routes were checked`);
});

test('only a current session token signed by Clerk for our own site signs a user in', async () => {
    const now = Math.floor(Date.now() / 1000);
    const stranger = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    // An invalid page size stops a signed-in request at validation, before the database.
    const statusOf = async (token) => (await http.get('/api/v1/me/bookings?limit=0').set('Authorization', `Bearer ${token}`)).status;
    assert.equal(await statusOf(sessionToken()), 400);
    for (const [reason, token] of Object.entries({
        expired: sessionToken({ iat: now - 200, nbf: now - 200, exp: now - 100 }),
        'signed by another key': sessionToken({}, stranger),
        'issued for another site': sessionToken({ azp: 'https://other.example' }),
        'without a site': sessionToken({ azp: undefined }),
        garbage: 'not.a.token',
    })) {
        assert.equal(await statusOf(token), 401, reason);
        // A stale token must not cost a visitor the public catalog.
        await http.get('/api/v1/openapi.json').set('Authorization', `Bearer ${token}`).expect(200);
    }
});

test('pinned claims are enforced, and a pin with a typo closes sign-in but not the catalog', async (t) => {
    t.after(() => Object.assign(process.env, { CLERK_ISSUER: '', CLERK_AUDIENCE: '' }));
    const statusWith = async (env, claims) => {
        Object.assign(process.env, { CLERK_ISSUER: '', CLERK_AUDIENCE: '', ...env });
        const pinned = app();
        await pinned.get('/api/v1/openapi.json').expect(200);
        return (await pinned.get('/api/v1/me/bookings?limit=0')
            .set('Authorization', `Bearer ${sessionToken(claims)}`)).status;
    };
    assert.equal(await statusWith({ CLERK_ISSUER: `${issuer}/` }), 400);
    assert.equal(await statusWith({ CLERK_ISSUER: issuer }, { iss: 'https://other.example' }), 401);
    assert.equal(await statusWith({ CLERK_AUDIENCE: 'cinema' }, { aud: 'cinema' }), 400);
    assert.equal(await statusWith({ CLERK_AUDIENCE: 'cinema' }), 401);
    assert.equal(await statusWith({ CLERK_ISSUER: 'clerk.fixture.example' }), 503);
});

test('Clerk keys it cannot use close sign-in but not the catalog', async (t) => {
    const valid = process.env.CLERK_PUBLISHABLE_KEY;
    t.after(() => { process.env.CLERK_PUBLISHABLE_KEY = valid; });
    process.env.CLERK_PUBLISHABLE_KEY = 'pk_test_fixture';
    const broken = app();
    await broken.get('/api/v1/openapi.json').expect(200);
    const user = await broken.get('/api/booking/my-bookings');
    assert.deepEqual([user.status, user.body.code], [503, 'AUTH_UNAVAILABLE']);
});
