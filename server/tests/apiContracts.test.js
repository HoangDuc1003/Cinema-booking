import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { AppError } from '../core/errors.js';
import { errorHandler } from '../middleware/errorHandler.js';
import { movieId, objectId, validate } from '../middleware/validate.js';

const fakeRes = () => ({
    headersSent: false,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
});
const run = (middleware, req) => new Promise((resolve) => { middleware(req, fakeRes(), resolve); });

test('validate replaces input with parsed values and strips unknown keys', async () => {
    const req = { body: { showId: '65f000000000000000000001', isAdmin: true }, query: { page: '2' } };
    const error = await run(validate({
        body: z.object({ showId: objectId }),
        query: z.object({ page: z.coerce.number() }),
    }), req);
    assert.equal(error, undefined);
    assert.deepEqual(req.body, { showId: '65f000000000000000000001' });
    assert.deepEqual(req.validatedQuery, { page: 2 });
});

test('validate rejects operator objects and reports every bad field', async () => {
    const req = { body: { showId: { $ne: null } }, params: { movieId: '../search' } };
    const error = await run(validate({
        body: z.object({ showId: objectId }),
        params: z.object({ movieId }),
    }), req);
    assert.ok(error instanceof AppError);
    assert.equal(error.statusCode, 400);
    assert.equal(error.code, 'VALIDATION_ERROR');
    assert.deepEqual(error.details.map((issue) => `${issue.in}.${issue.path}`), ['params.movieId', 'body.showId']);
});

test('movieId accepts numbers and numeric strings only', () => {
    assert.equal(movieId.parse(550), '550');
    assert.equal(movieId.parse('550'), '550');
    assert.equal(movieId.safeParse('550?x=1').success, false);
    assert.equal(movieId.safeParse(0).success, false);
    assert.equal(movieId.safeParse('00550').success, false);
});

test('error handler sends AppError details, and its 5xx message', () => {
    const original = console.error;
    console.error = () => {};
    try {
        const res = fakeRes();
        errorHandler(new AppError(400, 'VALIDATION_ERROR', 'The request is invalid.', [{ path: 'x' }]), { requestId: 'r1' }, res, () => {});
        assert.deepEqual(res.body, {
            success: false, code: 'VALIDATION_ERROR', message: 'The request is invalid.', details: [{ path: 'x' }], requestId: 'r1',
        });
        const unavailable = fakeRes();
        errorHandler(new AppError(503, 'AUTH_UNAVAILABLE', 'Sign-in is temporarily unavailable.'), {}, unavailable, () => {});
        assert.equal(unavailable.statusCode, 503);
        assert.equal(unavailable.body.message, 'Sign-in is temporarily unavailable.');

        let forwarded;
        const started = { ...fakeRes(), headersSent: true };
        const late = new Error('late');
        errorHandler(late, {}, started, (error) => { forwarded = error; });
        assert.equal(forwarded, late);
    } finally {
        console.error = original;
    }
});
