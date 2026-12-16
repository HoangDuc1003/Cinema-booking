import test from 'node:test';
import assert from 'node:assert/strict';
import supertest from 'supertest';
import mongoose from 'mongoose';
import { clerkClient } from '@clerk/express';

const enabled = process.env.ALLOW_INTEGRATION_TESTS === 'true' && Boolean(process.env.TEST_MONGODB_URI);

test('v1 HTTP booking lifecycle and paged public/admin reads', { skip: !enabled }, async (t) => {
    const name = `nitrocine_v1_test_${process.pid}_${Date.now()}`;
    const uri = new URL(process.env.TEST_MONGODB_URI);
    uri.pathname = '/' + name;
    Object.assign(process.env, {
        NODE_ENV: 'test',
        MONGODB_URI: uri.href,
        REDIS_URL: process.env.TEST_REDIS_URL || '',
        REDIS_KEY_PREFIX: name,
        CLIENT_URL: 'http://localhost:5173',
        STRIPE_SECRET_KEY: 'sk_test_fixture',
    });

    const { createApp } = await import('../core/createApp.js');
    const { default: connectDB } = await import('../configs/db.js');
    const { getRedisClient } = await import('../configs/redis.js');
    const { getStripeClient } = await import('../services/stripeService.js');
    const { default: Booking } = await import('../models/Booking.js');
    const { default: Show } = await import('../models/Show.js');
    const { default: Movie } = await import('../models/Movie.js');
    const { default: User } = await import('../models/User.js');
    const { v1Operations } = await import('../routes/v1OpenApi.js');
    const matchesDocs = (operation, response) => v1Operations[operation].data.parse(response.body.data);
    const original = Object.getOwnPropertyDescriptor(clerkClient, 'users');
    Object.defineProperty(clerkClient, 'users', {
        configurable: true,
        value: { getUser: async (id) => ({ privateMetadata: { role: id === 'manager' ? 'admin' : 'guest' } }) },
    });
    t.after(async () => {
        if (original) Object.defineProperty(clerkClient, 'users', original);
        else delete clerkClient.users;
        if (mongoose.connection.db?.databaseName === name) await mongoose.connection.db.dropDatabase();
        await mongoose.disconnect();
        const client = getRedisClient();
        if (client?.isOpen) await client.quit();
    });
    await connectDB();
    assert.equal(mongoose.connection.db.databaseName, name);
    const http = supertest(createApp({ authenticate(req, _res, next) {
        req.auth = () => ({ userId: req.get('x-test-user') });
        next();
    } }));
    await User.create({ _id: 'owner', name: 'Customer', email: 'private@example.test', image: '/pic' });
    const movie = await Movie.create({
        _id: '550', title: 'Movie (A.*)', overview: 'Test', poster_path: '/poster.jpg', backdrop_path: '/back.jpg',
        release_date: '2020-01-01', genres: [], casts: [], vote_average: 7, runtime: 90,
        heroVideoStorageId: 'storage-private',
    });
    const showDateTime = new Date(Date.now() + 86_400_000);
    const [show] = await Show.create(['A', 'B'].map((hall) => ({
        hall, movie: movie._id, showPrice: 10, showDateTime, occupiedSeats: { C1: 'another-customer' },
    })));
    const showId = String(show._id);
    const stripe = getStripeClient();
    let createdSessions = 0;
    stripe.checkout.sessions.create = async () => {
        createdSessions++;
        return { id: 'cs_secret_test', url: 'https://checkout.stripe.test/session' };
    };
    stripe.checkout.sessions.expire = async () => ({ status: 'expired' });

    const as = (userId) => ({ 'x-test-user': userId });
    const owner = as('owner');
    const book = (seat) => http.post('/api/v1/bookings').set(owner).set('Idempotency-Key', 'res-1')
        .send({ showId, selectedSeats: [seat] });
    const [created, replay] = (await Promise.all([book('A1'), book('A01')])).sort((a, b) => b.status - a.status);
    assert.equal(created.status, 201, created.text);
    assert.equal(replay.status, 200, replay.text);
    assert.deepEqual(replay.body.data, created.body.data);
    const { bookingId } = created.body.data;
    assert.equal(created.body.data.amount, 20);
    matchesDocs('POST /bookings', created);
    assert.equal(created.body.meta.requestId, created.headers['x-request-id']);
    assert.equal(await Booking.countDocuments({ user: 'owner' }), 1);
    assert.equal(createdSessions, 0, 'v1 reservations must not contact Stripe');
    const conflict = await book('A2');
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, 'IDEMPOTENCY_KEY_REUSED');
    const seats = await http.get(`/api/v1/showtimes/${showId}/seats`).expect(200);
    assert.deepEqual(seats.body.data.occupiedSeats, ['A1', 'C1']);

    matchesDocs('GET /showtimes/{showId}/seats', seats);

    const path = `/api/v1/bookings/${bookingId}`;
    for (const action of ['checkout', 'cancel']) {
        const denied = await http.post(`${path}/${action}`).set(as('someone-else')).expect(404);
        assert.equal(denied.body.error.code, 'BOOKING_NOT_FOUND');
    }
    assert.equal(createdSessions, 0);
    const checkout = await http.post(path + '/checkout').set(owner).expect(200);
    assert.match(checkout.body.data.url, /^https:\/\/checkout\.stripe\.test\//);
    matchesDocs('POST /bookings/{id}/checkout', checkout);
    const mine = await http.get('/api/v1/me/bookings?status=pending&sortOrder=asc').set(owner).expect(200);
    const admin = await http.get('/api/v1/admin/bookings?status=pending').set(as('manager')).expect(200);
    matchesDocs('GET /me/bookings', mine);
    matchesDocs('GET /admin/bookings', admin);
    for (const response of [mine, admin]) {
        assert.equal(response.body.data.items[0]._id, bookingId);
        assert.equal(response.body.data.pagination.totalItems, 1);
        assert.equal(response.body.data.pagination.limit, 20);
        assert.doesNotMatch(response.text, /checkoutSessionId|paymentLink|requestKey|private@example|another-customer|cs_secret/);
    }
    const shows = await http.get('/api/v1/admin/showtimes?movieId=550').set(as('manager')).expect(200);
    assert.equal(shows.body.data.items[0].occupiedSeats.C1, true);
    assert.doesNotMatch(shows.text, /another-customer/);

    const movies = await http.get('/api/v1/movies').query({ search: '(A.*)' }).expect(200);
    assert.equal(movies.body.data.items[0]._id, '550');
    assert.doesNotMatch(movies.text, /storage-private/);
    const literal = await http.get('/api/v1/movies').query({ search: '^Movie' }).expect(200);
    assert.deepEqual(literal.body.data.items, []);
    const pages = await Promise.all([1, 2].map((page) =>
        http.get('/api/v1/showtimes').query({ movieId: '550', page, limit: 1 }).expect(200)));
    assert.equal(pages[0].body.data.pagination.totalPages, 2);
    assert.notEqual(pages[0].body.data.items[0]._id, pages[1].body.data.items[0]._id);
    assert.doesNotMatch(pages[0].text, /occupiedSeats|another-customer/);
    const cinemas = await http.get('/api/v1/cinemas').expect(200);
    assert.deepEqual(cinemas.body.data.cinemas, ['A', 'B']);
    matchesDocs('GET /admin/showtimes', shows);
    matchesDocs('GET /movies', movies);
    matchesDocs('GET /showtimes', pages[0]);
    matchesDocs('GET /cinemas', cinemas);
    matchesDocs('POST /checkout/batch', await http.post('/api/v1/checkout/batch').set(owner).expect(200));

    matchesDocs('POST /bookings/{id}/cancel', await http.post(path + '/cancel').set(owner).expect(200));
    const retry = await book('A1');
    assert.equal(retry.status, 200, retry.text);
    assert.equal(retry.body.data.status, 'cancelled');
    assert.equal(await Booking.countDocuments({ user: 'owner' }), 1);
    const legacy = await http.get('/api/booking/my-bookings').set(owner).expect(200);
    assert.deepEqual(legacy.body.bookings, []);
    assert.equal(legacy.body.data, undefined);
});
