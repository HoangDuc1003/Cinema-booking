import assert from 'node:assert/strict';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../core/createApp.js';
import { consumeRateLimit, limitPerUser } from '../services/rateLimitService.js';

// The test runner isolates this file. No local database/provider is used.
Object.assign(process.env, {
    NODE_ENV: 'test', VERCEL: '', VERCEL_ENV: '', TRUST_PROXY_HOPS: '', CLIENT_URL: '',
    REDIS_URL: '', MONGODB_URI: '', CORS_ALLOWED_ORIGINS: '', CLERK_ISSUER: '', CLERK_AUDIENCE: '',
    CLERK_PUBLISHABLE_KEY: '', CLERK_SECRET_KEY: '',
    INNGEST_DEV: '', INNGEST_SIGNING_KEY: `signkey-prod-${'0'.repeat(64)}`,
    STRIPE_SECRET_KEY: 'sk_test_fixture', STRIPE_WEBHOOK_SECRET: 'whsec_fixture',
});

const probe = () => {
    const calls = { auth: 0, db: 0 };
    const app = createApp({
        authenticate(req, _res, next) {
            calls.auth += 1;
            req.auth = () => ({ userId: null });
            next();
        },
        async connectDatabase() { calls.db += 1; },
    });
    return { http: request(app), calls };
};

test('preflight and cookie mutations check Origin before auth and DB access', async () => {
    const { http, calls } = probe();
    const path = '/api/v1/bookings';
    const trusted = 'http://localhost:5173';
    const preflight = await http.options(path).set('Origin', trusted)
        .set('Access-Control-Request-Headers', 'authorization,idempotency-key,untrusted-header')
        .set('Access-Control-Request-Method', 'POST');
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers['access-control-allow-headers'], /idempotency-key/i);
    assert.doesNotMatch(preflight.headers['access-control-allow-headers'], /untrusted-header/i);
    const denied = await http.post(path).set('Origin', 'https://untrusted.example').set('Cookie', '__session=fixture');
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error.code, 'CORS_ORIGIN_DENIED');
    const missing = await http.post(path).set('Cookie', '__session=fixture');
    assert.equal(missing.status, 403);
    assert.equal(missing.body.error.code, 'CSRF_ORIGIN_REQUIRED');
    assert.deepEqual(calls, { auth: 0, db: 0 });
    await http.post(path).set('Cookie', '__session=fixture').set('Origin', trusted).expect(401);
    await http.post(path).set('Authorization', 'Bearer fixture').expect(401);
    assert.deepEqual(calls, { auth: 2, db: 2 });
});

test('parser fails early, reports safe errors and excludes private input from logs', async (t) => {
    const { http, calls } = probe();
    const logs = [];
    for (const level of ['info', 'error']) t.mock.method(console, level, (line) => logs.push(line));
    const bad = await http.post('/api/v1/bookings?token=private-query')
        .set('Content-Type', 'application/json')
        .set('X-Request-Id', 'req-fixture')
        .set('Authorization', 'Bearer private-bearer')
        .send('{"foo":private-body}');
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, 'INVALID_JSON');
    assert.equal(bad.body.meta.requestId, 'req-fixture');
    assert.equal(bad.headers['x-request-id'], 'req-fixture');
    assert.equal(bad.headers['x-content-type-options'], 'nosniff');
    assert.match(logs.join(' '), /http-request/);
    assert.doesNotMatch(JSON.stringify([bad.body, logs]), /private-/);
    const large = await http.post('/api/booking/create').send({ text: 'x'.repeat(102401) });
    assert.equal(large.status, 413);
    assert.equal(large.body.code, 'PAYLOAD_TOO_LARGE');
    assert.deepEqual(calls, { auth: 0, db: 0 });
});

test('global quota uses the direct peer, ahead of parsing, except health and signed webhooks', async (t) => {
    const state = globalThis.__nitroCineRedisState;
    const previous = state.client;
    t.after(() => {
        state.client = previous;
        process.env.REDIS_URL = '';
    });
    const keys = [];
    // Several people on one network, or a mobile carrier's shared address, pass 120 a minute.
    let hits = 600;
    const multi = {
        set(key) { keys.push(key); return this; },
        incr() { return this; },
        ttl() { return this; },
        exec: async () => [null, hits, 12],
    };
    process.env.REDIS_URL = 'redis://127.0.0.1:63999';
    state.client = { isReady: true, multi: () => multi };
    const { http, calls } = probe();
    await http.get('/api/v1/openapi.json').expect(200);
    keys.length = calls.auth = calls.db = 0;
    hits = 601;
    const limited = await http.post('/api/v1/bookings')
        .set('X-Forwarded-For', '192.0.2.55').set('Content-Type', 'application/json').send('{');
    assert.equal(limited.status, 429);
    assert.equal(limited.body.error.code, 'RATE_LIMIT_EXCEEDED');
    assert.equal(limited.headers['retry-after'], '12');
    await http.get('/api/health').expect(200);
    const webhook = await http.post('/api/webhooks/stripe')
        .set('Cookie', 'ignored=1').set('Content-Type', 'application/json').send('{');
    assert.equal(webhook.status, 400);
    assert.match(webhook.body.error, /signature/i);
    assert.equal(keys.length, 1);
    assert.match(keys[0], /:rate:global:/);
    assert.doesNotMatch(keys[0], /192\.0\.2\.55/);
    assert.deepEqual(calls, { auth: 0, db: 0 });
});

test('behind one proxy each visitor has a bucket of their own and cannot pick it', async (t) => {
    const keys = [];
    const multi = {
        set(key) { keys.push(key); return this; },
        incr() { return this; },
        ttl() { return this; },
        exec: async () => [null, 1, 60],
    };
    const state = globalThis.__nitroCineRedisState;
    const previous = state.client;
    // VERCEL stays empty: a project can hide the system variables from its functions.
    Object.assign(process.env, { NODE_ENV: 'production', REDIS_URL: 'redis://127.0.0.1:63999' });
    state.client = { isReady: true, multi: () => multi };
    t.after(() => {
        state.client = previous;
        Object.assign(process.env, { NODE_ENV: 'test', REDIS_URL: '' });
    });
    t.mock.method(console, 'error', () => {});
    const { http } = probe();
    for (const forwarded of ['192.0.2.1', '192.0.2.2', '198.51.100.9, 192.0.2.1']) {
        await http.get('/api/v1/openapi.json').set('X-Forwarded-For', forwarded).expect(200);
    }
    assert.notEqual(keys[0], keys[1]);
    assert.equal(keys[2], keys[0]);
});

test('Inngest may post job state well above the size of an API form', async () => {
    const { http } = probe();
    const post = (size) => http.post('/api/inngest').send({ steps: 'x'.repeat(size) });
    assert.equal((await post(1024 * 1024)).status, 401); // Read in full, then refused: it is not signed.
    assert.equal((await post(5 * 1024 * 1024)).status, 413);
});

test('missing or unavailable Redis keeps per-key fallback limits until the window expires', async (t) => {
    let now = 0;
    t.mock.method(Date, 'now', () => now);
    const options = { limit: 1, windowSeconds: 60 };
    const missing = async () => null;
    assert.equal(await consumeRateLimit('a', options, missing), 0);
    assert.equal(await consumeRateLimit('b', options, missing), 0);
    now += 2000;
    assert.equal(await consumeRateLimit('a', options, missing), 58);
    now += 58000;
    assert.equal(await consumeRateLimit('a', options, missing), 0);
    const limiter = limitPerUser('fallback-test', options, async () => { throw new Error('offline'); });
    const req = { auth: () => ({ userId: 'user_fixture' }) };
    const res = { set() {}, status(s) { this.statusCode = s; return this; }, json() {} };
    let allowed = 0;
    for (let i = 0; i < 2; i += 1) await limiter(req, res, () => { allowed += 1; });
    assert.equal(allowed, 1);
    assert.equal(res.statusCode, 429);
});

test('a production deploy with missing variables serves what it can and answers 503 for the rest', async (t) => {
    const logs = [];
    for (const level of ['info', 'warn', 'error', 'log']) t.mock.method(console, level, (line) => logs.push(line));
    const changes = {
        NODE_ENV: 'production', STRIPE_SECRET_KEY: '', STRIPE_WEBHOOK_SECRET: 'private-webhook',
        INNGEST_SIGNING_KEY: '', INNGEST_EVENT_KEY: '', CORS_ALLOWED_ORIGINS: 'http://localhost:5173,private-origin',
    };
    const previous = Object.fromEntries(Object.keys(changes).map((name) => [name, process.env[name]]));
    Object.assign(process.env, changes);
    t.after(() => {
        for (const [name, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    });

    const http = request(createApp({ connectDatabase: async () => {} }));
    await http.get('/api/health').set('Origin', 'https://nitrocine.vercel.app').expect(200);
    await http.get('/api/v1/openapi.json').expect(200);
    const user = await http.get('/api/booking/my-bookings');
    assert.deepEqual([user.status, user.body.code], [503, 'AUTH_UNAVAILABLE']);
    await http.post('/api/webhooks/stripe').type('json').send('{}').expect(503);
    for (const method of ['get', 'put', 'post']) await http[method]('/api/inngest').expect(503);
    const readiness = await http.get('/api/health/ready');
    assert.equal(readiness.status, 503);
    assert.deepEqual(readiness.body.dependencies.configuration, { valid: false });
    assert.deepEqual(readiness.body.dependencies.inngest, { configured: false });

    const warning = logs.find((line) => line.includes('runtime-config-invalid'));
    for (const name of ['MONGODB_URI', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'INNGEST_SIGNING_KEY', 'CORS_ALLOWED_ORIGINS', 'CLIENT_URL']) {
        assert.ok(JSON.parse(warning).variables.includes(name), name);
    }
    assert.doesNotMatch(JSON.stringify([logs, readiness.body]), /private-/);
});

test('local development without Clerk degrades explicitly', async () => {
    const http = request(createApp({ connectDatabase: async () => {} }));
    const res = await http.get('/api/v1/me/bookings');
    assert.equal(res.status, 503);
    assert.equal(res.body.error.code, 'AUTH_UNAVAILABLE');
    const readiness = await http.get('/api/health/ready');
    assert.equal(readiness.status, 503);
    assert.doesNotMatch(JSON.stringify(readiness.body), /sk_test|whsec/);
});
