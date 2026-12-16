import test from 'node:test';
import assert from 'node:assert/strict';

const enabled = process.env.ALLOW_INTEGRATION_TESTS === 'true' && Boolean(process.env.TEST_MONGODB_URI);

test('a conflicting admin show batch rolls back every insertion', { skip: !enabled }, async (t) => {
    const uri = new URL(process.env.TEST_MONGODB_URI);
    const database = 'nitrocine_showtime_test_' + process.pid + '_' + Date.now();
    uri.pathname = '/' + database;
    process.env.REDIS_URL = '';
    process.env.TMDB_API_KEY = '';
    const { default: mongoose } = await import('mongoose');
    const { default: Movie } = await import('../models/Movie.js');
    const { default: Show } = await import('../models/Show.js');
    const { createShowtimes } = await import('../services/showtimeService.js');
    await mongoose.connect(uri.toString());
    t.after(async () => {
        try {
            if (mongoose.connection.db.databaseName === database) await mongoose.connection.dropDatabase();
        } finally {
            await mongoose.disconnect();
        }
    });
    await Promise.all([Movie.init(), Show.init()]);
    await Movie.collection.insertOne({ _id: '550', title: 'Feature' });
    const batch = (...times) => createShowtimes({
        movieId: '550', showPrice: 25, showInput: [{ date: '2099-10-10', times, hall: 'A' }],
    });
    await batch('12:00');
    await assert.rejects(batch('10:00', '12:00'), { code: 11000 });
    assert.equal(await Show.countDocuments({ movie: '550' }), 1);
    await batch('10:00', '14:00');
    assert.equal(await Show.countDocuments({ movie: '550' }), 3);
});
