import assert from 'node:assert/strict';
import test from 'node:test';
import supertest from 'supertest';
import { clerkClient } from '@clerk/express';
import { createApp } from '../core/createApp.js';
import { reserve } from '../modules/bookings/reserve.js';
import { v1Operations } from '../routes/v1OpenApi.js';

process.env.NODE_ENV = 'test';
process.env.REDIS_URL = '';
const showId = '65f000000000000000000001';
const input = { userId: 'user1', showId, seats: ['A1'], requestKey: 'case-101' };
const booking = {
    _id: 'booking1', show: showId, bookedSeats: ['A1'], status: 'pending', amount: 20,
    holdExpiresAt: new Date(), checkoutSessionId: 'do-not-expose',
};

test('reservation retries resolve the committed row, without disclosing provider fields', async () => {
    let saved;
    const repository = {
        findByKey(userId, key) {
            assert.equal(userId, input.userId);
            assert.match(key, /^[a-f0-9]{64}$/);
            return saved;
        },
        hold() {
            saved = booking;
            throw new Error('connection lost during commit');
        },
    };
    const retry = await reserve(repository, { ...input, seats: ['A01'] });
    assert.equal(retry.created, false);
    assert.equal(retry.data.bookingId, 'booking1');
    assert.equal(retry.data.checkoutSessionId, undefined);
    await assert.rejects(reserve(repository, { ...input, seats: ['H2'] }), { code: 'IDEMPOTENCY_KEY_REUSED' });
    await assert.rejects(reserve(repository, { ...input, showId: '65f000000000000000000002' }),
        { code: 'IDEMPOTENCY_KEY_REUSED' });
    await assert.rejects(reserve({ ...repository, findByKey: () => null }, input), /connection lost/);
});

test('a retry after the hold lapsed reports the reservation as expired, like My Bookings does', async () => {
    const replay = (changes) => reserve({ findByKey: async () => ({ ...booking, ...changes }), hold: assert.fail }, input);
    const lapsed = new Date(Date.now() - 1000);
    assert.equal((await replay({ holdExpiresAt: lapsed })).data.status, 'expired');
    assert.equal((await replay({ holdExpiresAt: new Date(Date.now() + 60_000) })).data.status, 'pending');
    assert.equal((await replay({ holdExpiresAt: lapsed, status: 'paid' })).data.status, 'paid');
});

const authenticate = (req, _res, next) => {
    req.auth = () => ({ userId: req.get('x-test-user') });
    next();
};
const http = supertest(createApp({ authenticate, connectDatabase: async () => {} }));

const checkError = (res, status, code) => {
    assert.equal(res.status, status, JSON.stringify(res.body));
    assert.equal(res.body.success, false);
    assert.equal(res.body.error.code, code);
    assert.equal(res.body.meta.requestId, res.headers['x-request-id']);
    assert.ok(Number.isFinite(Date.parse(res.body.meta.timestamp)));
    assert.equal(res.body.data, undefined);
};

test('every protected v1 route rejects guests before handling input', async () => {
    const paths = [
        ['post', '/bookings'], ['post', '/bookings/id/checkout'], ['post', '/checkout/batch'],
        ['post', '/bookings/id/cancel'], ['get', '/me/bookings'], ['post', '/showtimes'],
        ['get', '/admin/bookings'], ['get', '/admin/showtimes'],
    ];
    for (const [method, path] of paths) {
        checkError(await http[method]('/api/v1' + path), 401, 'AUTHENTICATION_REQUIRED');
    }
    const legacy = await http.get('/api/booking/my-bookings');
    assert.equal(legacy.body.code, 'AUTHENTICATION_REQUIRED');
    assert.equal(legacy.body.error, undefined);
});

test('admin reads and mutations require a trusted role', async (t) => {
    const original = Object.getOwnPropertyDescriptor(clerkClient, 'users');
    Object.defineProperty(clerkClient, 'users', { configurable: true, value: {
        getUser: async () => ({ privateMetadata: {}, publicMetadata: { role: 'admin' } }),
    } });
    t.after(() => {
        if (original) Object.defineProperty(clerkClient, 'users', original);
        else delete clerkClient.users;
    });
    for (const [method, path] of [['post', '/showtimes'], ['get', '/admin/bookings'], ['get', '/admin/showtimes']]) {
        checkError(await http[method]('/api/v1' + path).set('x-test-user', 'regular'), 403, 'ADMIN_REQUIRED');
    }
});

test('v1 validation rejects unknown fields, duplicate params and malformed input', async () => {
    for (const path of [
        '/movies?search=ab&search=cd', '/movies?sortBy=$where', '/movies?limit=101',
        '/showtimes?movieId[$ne]=1', '/showtimes?from=2026-04-05T00:00:00Z&to=2025-04-04T00:00:00Z',
        '/showtimes/invalid/seats', '/me/bookings?status[$ne]=paid', '/me/bookings?sortOrder=0',
    ]) {
        checkError(await http.get('/api/v1' + path).set('x-test-user', 'tester'), 400, 'VALIDATION_ERROR');
    }
    const body = { showId, selectedSeats: ['H1'] };
    const book = () => http.post('/api/v1/bookings').set('x-test-user', 'tester');
    checkError(await book().send({ ...body, isPaid: true }), 400, 'VALIDATION_ERROR');
    checkError(await book().set('Idempotency-Key', 'has spaces').send(body), 400, 'VALIDATION_ERROR');
    checkError(await book().type('json').send('{"token":"secret"'), 400, 'INVALID_JSON');
    checkError(await http.post(`/api/v1/bookings/${showId}/checkout`)
        .set('x-test-user', 'tester').send({ bookingId: showId }), 400, 'VALIDATION_ERROR');
    checkError(await http.get('/api/v1/missing'), 404, 'NOT_FOUND');
});

test('v1 database errors keep the caller request ID and omit exception text', async () => {
    const unavailable = supertest(createApp({ authenticate, connectDatabase: async () => { throw new Error('private'); } }));
    const response = await unavailable.get('/api/v1/movies').set('X-Request-Id', 'request-example');
    checkError(response, 503, 'DATABASE_UNAVAILABLE');
    assert.equal(response.body.meta.requestId, 'request-example');
    assert.doesNotMatch(response.text, /private/);
});

test('the published API document describes every v1 route with its real inputs and auth', async () => {
    const { body } = await http.get('/api/v1/openapi.json').expect(200);
    const operations = Object.entries(body.paths).flatMap(([path, item]) =>
        Object.keys(item).map((method) => `${method.toUpperCase()} ${path}`));
    // An undocumented route fails at startup; this catches a description left behind by a removed one.
    assert.deepEqual(operations.sort(), Object.keys(v1Operations).sort());
    const create = body.paths['/bookings'].post;
    assert.deepEqual(create.security, [{ session: [] }]);
    assert.deepEqual(create.requestBody.content['application/json'].schema.required, ['showId', 'selectedSeats']);
    assert.equal(create.parameters[0].name, 'Idempotency-Key');
    const limit = body.paths['/admin/bookings'].get.parameters.find(({ name }) => name === 'limit');
    assert.equal(limit.required, false);
    assert.deepEqual(body.paths['/admin/bookings'].get.security, [{ session: [] }]);
    assert.equal(body.paths['/movies'].get.security, undefined);
    assert.ok(body.components.responses.Failure.content['application/json'].schema.properties.error
        .properties.code.enum.includes('IDEMPOTENCY_KEY_REUSED'));
});
