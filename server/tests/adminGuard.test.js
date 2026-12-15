import test from 'node:test';
import assert from 'node:assert/strict';
import { clerkClient } from '@clerk/express';
import { protectAdmin } from '../middleware/auth.js';

const fakeRes = () => ({
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
});

const guard = async (getUser, userId = 'user_1') => {
    const original = Object.getOwnPropertyDescriptor(clerkClient, 'users');
    Object.defineProperty(clerkClient, 'users', { value: { getUser }, configurable: true });
    const originalError = console.error;
    console.error = () => {};
    try {
        const res = fakeRes();
        let passed = false;
        await protectAdmin({ auth: () => ({ userId }) }, res, () => { passed = true; });
        return { passed, status: res.statusCode, code: res.body?.code };
    } finally {
        console.error = originalError;
        if (original) Object.defineProperty(clerkClient, 'users', original);
    }
};

test('protectAdmin tells a missing user, a non-admin and a Clerk outage apart', async () => {
    assert.deepEqual(await guard(async () => ({ privateMetadata: { role: 'admin' } })), { passed: true, status: undefined, code: undefined });
    assert.deepEqual(await guard(async () => ({ privateMetadata: {} })), { passed: false, status: 403, code: 'ADMIN_REQUIRED' });
    assert.deepEqual(await guard(async () => { throw Object.assign(new Error('gone'), { status: 404 }); }), { passed: false, status: 401, code: 'AUTHENTICATION_REQUIRED' });
    assert.deepEqual(await guard(async () => { throw new Error('ECONNRESET'); }), { passed: false, status: 503, code: 'AUTH_UNAVAILABLE' });
    assert.deepEqual(await guard(async () => ({}), null), { passed: false, status: 401, code: 'AUTHENTICATION_REQUIRED' });
});
