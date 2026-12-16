import test from 'node:test';
import assert from 'node:assert/strict';
import { requireUser } from '../middleware/auth.js';
import { consumeRateLimit, limitPerUser } from '../services/rateLimitService.js';
import { refundPayment, releaseCheckoutSession } from '../services/stripeService.js';

const fakeRes = () => ({
    headers: {},
    set(name, value) { this.headers[name] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
});

test('requireUser answers a guest with 401 JSON instead of a redirect', () => {
    const res = fakeRes();
    let passed = false;
    requireUser({ auth: () => ({ userId: null }) }, res, () => { passed = true; });
    assert.equal(passed, false);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.code, 'AUTHENTICATION_REQUIRED');

    requireUser({ auth: () => ({ userId: 'user_1' }) }, fakeRes(), () => { passed = true; });
    assert.equal(passed, true);
});

test('limitPerUser returns 429 with Retry-After once the window is used up', async () => {
    const counts = new Map();
    const consume = async (key, { limit }) => {
        counts.set(key, (counts.get(key) || 0) + 1);
        return counts.get(key) > limit ? 42 : 0;
    };
    const limiter = limitPerUser('test', { limit: 2, windowSeconds: 60 }, consume);
    const req = { auth: () => ({ userId: 'user_1' }) };
    let allowed = 0;
    for (let index = 0; index < 3; index += 1) {
        const res = fakeRes();
        await limiter(req, res, () => { allowed += 1; });
        if (index === 2) {
            assert.equal(res.statusCode, 429);
            assert.equal(res.headers['Retry-After'], '42');
        }
    }
    assert.equal(allowed, 2);
});

test('limitPerUser lets requests through when Redis fails', async () => {
    const limiter = limitPerUser('test', { limit: 1, windowSeconds: 60 }, async () => { throw new Error('down'); });
    let allowed = false;
    await limiter({ auth: () => ({ userId: 'user_1' }) }, fakeRes(), () => { allowed = true; });
    assert.equal(allowed, true);
});

test('consumeRateLimit counts in Redis and reports the remaining window', async () => {
    let hits = 0;
    const client = {
        isReady: true,
        multi() {
            const chain = { set: () => chain, incr: () => chain, ttl: () => chain, exec: async () => [null, ++hits, 30] };
            return chain;
        },
    };
    const options = { limit: 1, windowSeconds: 60 };
    assert.equal(await consumeRateLimit('k', options, async () => client), 0);
    assert.equal(await consumeRateLimit('k', options, async () => client), 30);
    assert.equal(await consumeRateLimit('k', options, async () => null), 0);
});

test('releaseCheckoutSession reports a paid checkout instead of hiding it', async () => {
    const stripeWith = (status, expireFails) => ({
        checkout: {
            sessions: {
                expire: async () => { if (expireFails) throw new Error('not open'); },
                retrieve: async () => ({ status }),
            },
        },
    });
    assert.equal(await releaseCheckoutSession(null, stripeWith('open')), 'none');
    assert.equal(await releaseCheckoutSession('cs_1', stripeWith('open', false)), 'expired');
    assert.equal(await releaseCheckoutSession('cs_1', stripeWith('complete', true)), 'complete');
    assert.equal(await releaseCheckoutSession('cs_1', stripeWith('expired', true)), 'expired');
    await assert.rejects(releaseCheckoutSession('cs_1', stripeWith('open', true)), /not open/);
});

test('a completed checkout whose delayed payment failed is as good as expired', async () => {
    const stripeWith = (status) => ({
        checkout: {
            sessions: {
                expire: async () => { throw new Error('not open'); },
                retrieve: async () => ({ status: 'complete', payment_intent: { id: 'pi_1', status } }),
            },
        },
    });
    assert.equal(await releaseCheckoutSession('cs_1', stripeWith('processing')), 'complete');
    assert.equal(await releaseCheckoutSession('cs_1', stripeWith('succeeded')), 'complete');
    assert.equal(await releaseCheckoutSession('cs_1', stripeWith('requires_payment_method')), 'expired');
});

test('refundPayment only refunds what has not been refunded yet', async () => {
    const created = [];
    const stripe = (existing) => ({
        refunds: {
            list: async () => ({ data: existing }),
            create: async (params, options) => { created.push({ amount: params.amount, key: options.idempotencyKey }); return params; },
        },
    });
    await refundPayment({ paymentIntent: 'pi_1', amountCents: 3000, reference: 'cs_1' }, stripe([
        { amount: 1000, status: 'succeeded' },
        { amount: 500, status: 'failed' },
    ]));
    assert.deepEqual(created, [{ amount: 2000, key: 'booking-unfulfilled:cs_1:2000' }]);
    assert.equal(await refundPayment({ paymentIntent: 'pi_1', amountCents: 3000, reference: 'cs_1' }, stripe([
        { amount: 3000, status: 'succeeded' },
    ])), null);
});
