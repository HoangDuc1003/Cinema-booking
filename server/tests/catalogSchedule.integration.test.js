// Catalog schedule against a real MongoDB replica set (and Redis when TEST_REDIS_URL
// is set): what the public reads list must really be bookable, and the schedule sync
// must never close a show that somebody is booking. TMDB is stubbed.
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

const enabled = process.env.ALLOW_INTEGRATION_TESTS === 'true' && Boolean(process.env.TEST_MONGODB_URI);
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const HERO_IDS = ['101', '102', '103', '104', '105'];

describe('catalog schedule', { skip: !enabled }, () => {
    let request;
    let mongoose;
    let axios;
    let models;
    let schedule;
    let booking;
    let deletePattern;
    const realAxiosGet = {};
    const nowPlaying = [{ id: 201, title: 'Now Showing', poster_path: '/n.jpg', release_date: '2026-01-01', popularity: 9 }];

    const movieDoc = (id, extra = {}) => ({
        _id: id, title: `Movie ${id}`, overview: 'o', poster_path: '/p.jpg', backdrop_path: '/b.jpg',
        release_date: '2026-01-01', genres: [], casts: [], vote_average: 7, runtime: 110, ...extra,
    });
    const generated = (movie, showDateTime, index = 0) => ({
        movie, showDateTime, showPrice: 10, hall: 'Hall 1', source: 'tmdb-now-playing',
        scheduleKey: `tmdb-vn:${movie}:seed:${index}`,
    });
    const syncOther = (extra = {}) => schedule.syncNowPlayingShows({
        loadScheduleMovies: async () => ({ movies: [{ id: '999', title: 'Other' }], complete: true }),
        lock: (_key, _options, task) => task(),
        logger: {},
        ...extra,
    });
    const hold = (show, userId = 'viewer', seats = ['C1']) => booking.holdSeats({ userId, showId: String(show._id), seats });

    before(async () => {
        const database = `nitrocine_schedule_test_${process.pid}_${Date.now()}`;
        const uri = new URL(process.env.TEST_MONGODB_URI);
        uri.pathname = '/' + database;
        Object.assign(process.env, {
            NODE_ENV: 'test',
            MONGODB_URI: uri.toString(),
            REDIS_URL: process.env.TEST_REDIS_URL || '',
            REDIS_KEY_PREFIX: `nitrocine-test-schedule-${process.pid}-${Date.now()}`,
            TMDB_API_KEY: 'stub',
        });
        delete process.env.DEMO_SHOWTIMES_ENABLED;
        const [{ default: express }, { default: supertest }, { default: showRouter }, catalog, { validate }] = await Promise.all([
            import('express'),
            import('supertest'),
            import('../routes/showRoutes.js'),
            import('../modules/catalog/publicCatalog.js'),
            import('../middleware/validate.js'),
        ]);
        ({ default: mongoose } = await import('mongoose'));
        ({ default: axios } = await import('axios'));
        schedule = await import('../services/nowPlayingShowSyncService.js');
        booking = await import('../services/bookingService.js');
        ({ deleteByPattern: deletePattern } = await import('../services/cacheService.js'));
        const names = ['Movie', 'Show', 'Booking', 'SeatReservation', 'HeroRotation', 'SiteConfig'];
        const loaded = await Promise.all(names.map((name) => import(`../models/${name}.js`)));
        models = Object.fromEntries(names.map((name, index) => [name, loaded[index].default]));
        await mongoose.connect(uri.toString());
        assert.equal(mongoose.connection.db.databaseName, database);
        await Promise.all(Object.values(models).map((model) => model.init()));

        realAxiosGet.get = axios.get;
        axios.get = async (url) => {
            if (url.endsWith('/movie/now_playing')) return { data: { results: nowPlaying } };
            throw Object.assign(new Error('not found'), { isAxiosError: true, response: { status: 404 } });
        };
        const app = express();
        app.use(express.json());
        app.use('/api/show', showRouter);
        app.get('/api/v1/showtimes', validate(catalog.showtimeList), catalog.listShowtimes);
        request = supertest(app);
    });

    beforeEach(async () => {
        await Promise.all(Object.values(models).map((model) => model.deleteMany({})));
        const { redisKeys } = await import('../services/redisKeys.js');
        await deletePattern(`${redisKeys.prefix}:*`);
    });

    after(async () => {
        if (!mongoose) return;
        axios.get = realAxiosGet.get;
        const { redisKeys } = await import('../services/redisKeys.js');
        await deletePattern(`${redisKeys.prefix}:*`);
        await mongoose.connection.dropDatabase();
        await mongoose.disconnect();
        const { getRedisClient } = await import('../configs/redis.js');
        await getRedisClient()?.quit?.().catch(() => undefined);
    });

    test('a featured movie is bookable although no sync job has ever run', async () => {
        await models.Movie.insertMany(HERO_IDS.map((id) => movieDoc(id)));
        const [first, second] = await Promise.all([
            request.get('/api/show/101').expect(200),
            request.get('/api/show/101').expect(200),
        ]);
        const days = Object.values(first.body.dateTime);
        assert.ok(days.length >= 6, `only ${days.length} days are listed`);
        assert.deepEqual(second.body.dateTime, first.body.dateTime);
        const stored = await models.Show.countDocuments({ movie: '101' });
        await request.get('/api/show/101').expect(200);
        assert.equal(await models.Show.countDocuments({ movie: '101' }), stored, 'reading again must not add shows');
        assert.equal(await models.Show.countDocuments({ movie: { $ne: '101' } }), 0);
    });

    test('reading a movie that is not featured never creates shows', async () => {
        await models.Movie.insertMany([...HERO_IDS, '300'].map((id) => movieDoc(id, id === '300' ? { release_date: '1999-01-01' } : {})));
        const res = await request.get('/api/show/300').expect(200);
        assert.deepEqual(res.body.dateTime, {});
        assert.equal(await models.Show.countDocuments({}), 0);
    });

    test('a movie TMDB does not know is a 404, an unreachable TMDB is not', async () => {
        await request.get('/api/show/987654').expect(404);
        await request.get('/api/show/tmdb/movie/987654').expect(404);
        const get = axios.get;
        axios.get = async () => { throw Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }); };
        try {
            await request.get('/api/show/987655').expect(500);
            await request.get('/api/show/tmdb/movie/987655').expect(502);
        } finally {
            axios.get = get;
        }
    });

    test('the sync stores full details for a new movie, and still schedules it when that lookup fails', async () => {
        const get = axios.get;
        axios.get = async (url, options) => (url.endsWith('/movie/201')
            ? { data: { ...nowPlaying[0], runtime: 187, genres: [{ id: 18, name: 'Drama' }] } }
            : get(url, options));
        try {
            await syncOther({ loadScheduleMovies: async () => ({
                movies: [{ ...nowPlaying[0], _id: '201', runtime: null }, { id: 202, title: 'No details' }], complete: true,
            }) });
        } finally {
            axios.get = get;
        }
        const [full, listOnly] = await models.Movie.find({ _id: { $in: ['201', '202'] } }).sort({ _id: 1 }).lean();
        assert.equal(full.runtime, 187, 'tickets and the seat page show this runtime');
        assert.equal(full.genres[0].name, 'Drama');
        assert.equal(listOnly.title, 'No details');
        assert.ok(await models.Show.countDocuments({ movie: '202' }) >= 21);
    });

    test('public lists contain only shows inside the booking window', async () => {
        await models.Movie.create(movieDoc('300', { release_date: '1999-01-01' }));
        const at = (hours) => new Date(Date.now() + (hours * HOUR_MS));
        await models.Show.insertMany([1, 24, 6 * 24, 7 * 24 + 2, 20 * 24].map((hours) => (
            { movie: '300', showDateTime: at(hours), showPrice: 10, hall: 'A' }
        )));
        // A show stored before bookingOpen existed cannot be booked either.
        await models.Show.collection.insertOne({ movie: '300', showDateTime: at(30), showPrice: 10, hall: 'B' });

        const legacy = await request.get('/api/show/300').expect(200);
        const v1 = await request.get('/api/v1/showtimes?movieId=300&limit=100').expect(200);
        const lists = {
            legacy: Object.values(legacy.body.dateTime).flat().map((show) => show.showId),
            v1: v1.body.data.items.map((show) => show._id),
        };
        const between = await request.get('/api/v1/showtimes').query({
            movieId: '300', from: at(2).toISOString(), to: at(30 * 24).toISOString(),
        }).expect(200);
        assert.deepEqual(between.body.data.items.map((show) => show._id), lists.v1.slice(1), 'a wider range cannot leave the window');
        for (const [name, ids] of Object.entries(lists)) {
            assert.equal(ids.length, 3, `${name} lists ${ids.length} shows`);
            for (const [index, showId] of ids.entries()) {
                const held = await booking.holdSeats({ userId: `${name}-${index}`, showId, seats: [name === 'v1' ? 'C2' : 'C1'] });
                assert.ok(held.booking);
            }
        }
    });

    test('the sync keeps a show open when a hold commits after its booking check', async () => {
        const [show] = await models.Show.create([generated('550', new Date(Date.now() + DAY_MS))]);
        const bookingModel = {
            distinct: async (...args) => {
                const booked = await models.Booking.distinct(...args);
                await hold(show);
                return booked;
            },
        };
        await syncOther({ bookingModel });
        assert.equal((await models.Show.findById(show._id)).bookingOpen, true);
    });

    test('the sync waits for a hold whose transaction is still open', async () => {
        const [show] = await models.Show.create([generated('550', new Date(Date.now() + DAY_MS))]);
        const create = models.Booking.create;
        let inTransaction;
        let release;
        const entered = new Promise((resolve) => { inTransaction = resolve; });
        const gate = new Promise((resolve) => { release = resolve; });
        models.Booking.create = async function pausedCreate(...args) {
            inTransaction();
            await gate;
            return create.apply(this, args);
        };
        try {
            const holding = hold(show);
            await entered;
            const syncing = syncOther();
            setTimeout(release, 300);
            const [held] = await Promise.all([holding, syncing]);
            assert.equal(held.booking.status, 'pending');
            assert.equal((await models.Show.findById(show._id)).bookingOpen, true);
        } finally {
            models.Booking.create = create;
        }
    });

    test('holds racing the sync never end on a closed show', async () => {
        const shows = await models.Show.insertMany(Array.from({ length: 40 }, (_, index) => (
            generated('550', new Date(Date.now() + DAY_MS + (index * 60_000)), index)
        )));
        const [results] = await Promise.all([
            Promise.allSettled(shows.map((show, index) => hold(show, `racer-${index}`))),
            syncOther(),
            syncOther(),
        ]);
        const unexpected = results.filter((result) => result.status === 'rejected'
            && !['SHOW_NOT_BOOKABLE', 'NOT_FOUND'].includes(result.reason.code) && result.reason.statusCode !== 404);
        assert.deepEqual(unexpected.map((result) => result.reason.message), []);
        const held = await models.Booking.distinct('show');
        assert.equal(held.length, results.filter((result) => result.status === 'fulfilled').length);
        assert.equal(await models.Show.countDocuments({ _id: { $in: held }, bookingOpen: { $ne: true } }), 0);
        await syncOther();
        assert.equal(await models.Show.countDocuments({ movie: '550', bookingOpen: true }), held.length,
            'a later run still closes every show nobody booked');
    });
});
