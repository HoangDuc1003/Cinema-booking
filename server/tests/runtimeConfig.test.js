import test from 'node:test';
import assert from 'node:assert/strict';
import {
    getClientOrigin,
    getClerkConfigStatus,
    getConfiguredClientUrl,
    getPaymentConfigStatus,
    validateClerkConfig,
    validateRuntimeConfig,
} from '../configs/runtimeConfig.js';

test('production requires CLIENT_URL', () => {
    assert.throws(
        () => getConfiguredClientUrl({ NODE_ENV: 'production' }),
        (error) => error.code === 'CLIENT_URL_MISSING' && error.statusCode === 503,
    );
});

test('CLIENT_URL is validated and normalized', () => {
    assert.equal(
        getConfiguredClientUrl({ NODE_ENV: 'production', CLIENT_URL: 'https://nitrocine.example.com/path/' }),
        'https://nitrocine.example.com',
    );
    assert.throws(
        () => getConfiguredClientUrl({ NODE_ENV: 'production', CLIENT_URL: 'not-a-url' }),
        /valid URL/,
    );
});

test('local origin falls back to request origin', () => {
    assert.equal(
        getClientOrigin({ headers: { origin: 'http://127.0.0.1:5173' } }, { NODE_ENV: 'development' }),
        'http://127.0.0.1:5173',
    );
});

test('payment health exposes presence only', () => {
    assert.deepEqual(
        getPaymentConfigStatus({ STRIPE_SECRET_KEY: 'secret', CLIENT_URL: 'https://example.com' }),
        { stripe: { configured: true }, clientUrl: { configured: true } },
    );
});

test('production Clerk configuration warns for test keys without exposing values', () => {
    assert.deepEqual(
        getClerkConfigStatus({ CLERK_PUBLISHABLE_KEY: 'pk_live_public', CLERK_SECRET_KEY: 'sk_live_secret' }),
        {
            publishableKey: { configured: true, live: true },
            secretKey: { configured: true, live: true },
        },
    );
    const validation = validateClerkConfig({
        NODE_ENV: 'production',
        CLERK_PUBLISHABLE_KEY: 'pk_test_public',
        CLERK_SECRET_KEY: 'sk_test_secret',
    });
    assert.equal(validation.warning, 'CLERK_LIVE_KEYS_RECOMMENDED');
});

test('a bad production value is reported by name and never stops the API from starting', () => {
    const env = {
        NODE_ENV: 'production',
        MONGODB_URI: 'mongodb://localhost/test',
        REDIS_URL: 'redis://localhost:6379',
        CLERK_PUBLISHABLE_KEY: 'pk_test_fixture',
        CLERK_SECRET_KEY: 'sk_test_fixture',
        CLERK_ISSUER: 'https://clerk.example/',
        CLERK_AUDIENCE: 'cinema-api',
        CLIENT_URL: 'https://cinema.example/',
        STRIPE_SECRET_KEY: 'sk_test_fixture',
        STRIPE_WEBHOOK_SECRET: 'whsec_fixture',
        TMDB_API_KEY: 'fixture',
        INNGEST_EVENT_KEY: 'fixture',
        INNGEST_SIGNING_KEY: 'fixture',
    };
    const config = validateRuntimeConfig(env);
    assert.equal(getConfiguredClientUrl(env), 'https://cinema.example');
    assert.equal(config.issuer, 'https://clerk.example');
    assert.equal(config.audience, 'cinema-api');
    assert.deepEqual(config.invalid, []);
    for (const [field, value] of Object.entries({
        MONGODB_URI: 'https://private-value.example',
        REDIS_URL: 'https://private-value.example',
        TMDB_API_KEY: '',
        STRIPE_WEBHOOK_SECRET: 'private-value',
        CLERK_SECRET_KEY: 'sk_live_private-value',
        INNGEST_EVENT_KEY: undefined,
        INNGEST_SIGNING_KEY: '',
        CLERK_ISSUER: 'https://wrong.example/path',
        CLERK_AUDIENCE: 'two words',
        CLIENT_URL: 'http://insecure.example',
        CORS_ALLOWED_ORIGINS: 'http://localhost:5173, not-a-url',
    })) {
        assert.deepEqual(validateRuntimeConfig({ ...env, [field]: value }).invalid, [field]);
    }
    const { invalid } = validateRuntimeConfig({ NODE_ENV: 'production' });
    for (const name of ['MONGODB_URI', 'REDIS_URL', 'CLERK_SECRET_KEY', 'TMDB_API_KEY', 'STRIPE_SECRET_KEY',
        'STRIPE_WEBHOOK_SECRET', 'INNGEST_EVENT_KEY', 'INNGEST_SIGNING_KEY', 'CLIENT_URL']) {
        assert.ok(invalid.includes(name), name);
    }
    // Still refused where it is used: no Stripe redirect is ever built from it.
    assert.throws(() => getConfiguredClientUrl({ ...env, CLIENT_URL: 'http://insecure.example' }), /HTTPS/);
});

test('trusted hops are explicit and prefixes cannot contain Redis glob syntax', () => {
    assert.equal(validateRuntimeConfig({}).trustProxyHops, 0);
    // VERCEL is only set when the project exposes system variables. Trusting no
    // proxy there would put every visitor in one rate-limit bucket.
    assert.equal(validateRuntimeConfig({ NODE_ENV: 'production' }).trustProxyHops, 1);
    // A prefix production already uses must keep working.
    assert.equal(validateRuntimeConfig({ REDIS_KEY_PREFIX: '"nitro/prod"' }).trustProxyHops, 0);
    assert.equal(validateRuntimeConfig({ VERCEL: '1' }).trustProxyHops, 1);
    assert.equal(validateRuntimeConfig({ VERCEL: '1', TRUST_PROXY_HOPS: '0' }).trustProxyHops, 0);
    for (const env of [{ TRUST_PROXY_HOPS: 'true' }, { TRUST_PROXY_HOPS: '-1' }, { PORT: '65536' }, { REDIS_KEY_PREFIX: '*' }]) {
        assert.throws(() => validateRuntimeConfig(env), /configuration/);
    }
});

test('local checkout URLs ignore untrusted host, origin and referer headers', () => {
    const headers = { host: 'untrusted.example', origin: 'https://untrusted.example', referer: 'https://untrusted.example/' };
    assert.equal(getClientOrigin({ headers }, {}), 'http://localhost:5173');
});
