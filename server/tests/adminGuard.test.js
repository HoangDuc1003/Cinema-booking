import test from 'node:test';
import assert from 'node:assert/strict';
import { clerkClient } from '@clerk/express';
import { protectAdmin, requireUser } from '../middleware/auth.js';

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
        else delete clerkClient.users;
    }
};

test('protectAdmin tells a missing user, a non-admin and a Clerk outage apart', async () => {
    assert.deepEqual(await guard(async () => ({ privateMetadata: { role: 'admin' } })), { passed: true, status: undefined, code: undefined });
    assert.deepEqual(await guard(async () => ({ privateMetadata: {} })), { passed: false, status: 403, code: 'ADMIN_REQUIRED' });
    assert.deepEqual(await guard(async () => { throw Object.assign(new Error('gone'), { status: 404 }); }), { passed: false, status: 401, code: 'AUTHENTICATION_REQUIRED' });
    assert.deepEqual(await guard(async () => { throw new Error('ECONNRESET'); }), { passed: false, status: 503, code: 'AUTH_UNAVAILABLE' });
    assert.deepEqual(await guard(async () => ({}), null), { passed: false, status: 401, code: 'AUTHENTICATION_REQUIRED' });
});

test('Clerk service authentication and quota failures never sign out the user', async () => {
    for (const status of [401, 403, 429, 503]) {
        const result = await guard(async () => { throw Object.assign(new Error('provider error'), { status }); });
        assert.deepEqual(result, { passed: false, status: 503, code: 'AUTH_UNAVAILABLE' });
    }
});

test('admin writes require an active session belonging to the same user', async (t) => {
    let session;
    const userId = 'user_fixture';
    const mockApi = {
        users: { getUser: async () => ({ privateMetadata: { role: 'admin' } }) },
        sessions: { getSession: async () => session },
    };
    for (const [key, value] of Object.entries(mockApi)) {
        const original = Object.getOwnPropertyDescriptor(clerkClient, key);
        Object.defineProperty(clerkClient, key, { value, configurable: true });
        t.after(() => {
            if (original) Object.defineProperty(clerkClient, key, original);
            else delete clerkClient[key];
        });
    }
    const req = { method: 'POST', auth: () => ({ userId, sessionId: 'sess_fixture', tokenType: 'session_token' }) };
    for (session of [{ userId, status: 'revoked' }, { userId: 'user_other', status: 'active' }, null]) {
        const res = fakeRes();
        await protectAdmin(req, res, () => assert.fail('invalid session authorized'));
        assert.equal(res.statusCode, 401);
    }
    session = { status: 'active', userId };
    let allowed = false;
    await protectAdmin(req, fakeRes(), () => { allowed = true; });
    assert.equal(allowed, true);
    assert.ok(req.adminActor && !req.adminActor.includes(userId));
});

test('protected resources enforce session type and configured issuer and audience', () => {
    const iss = 'https://clerk.example';
    const app = { locals: { clerkSession: { issuer: iss, audience: 'cinema' } } };
    const invoke = (sessionClaims, tokenType = 'session_token') => {
        const res = fakeRes();
        const auth = () => ({ userId: 'user_fixture', sessionClaims, tokenType });
        requireUser({ app, auth }, res, () => { res.statusCode = 200; });
        return res.statusCode;
    };
    assert.equal(invoke({ iss, aud: 'cinema' }), 200);
    assert.equal(invoke({ iss, aud: ['cinema', 'other'] }), 200);
    assert.equal(invoke({ iss }), 401);
    assert.equal(invoke({ iss, aud: 'other' }), 401);
    assert.equal(invoke({ iss: 'https://other.example', aud: 'cinema' }), 401);
    assert.equal(invoke({ iss, aud: 'cinema' }, 'oauth_token'), 401);
});
