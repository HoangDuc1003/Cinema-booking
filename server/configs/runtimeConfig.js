import { z } from 'zod';

export class RuntimeConfigError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'RuntimeConfigError';
        this.code = code;
        this.statusCode = 503;
    }
}

export const isProduction = (env) => env.NODE_ENV === 'production' || env.VERCEL_ENV === 'production';

const normalizeHttpUrl = (value, variableName, httpsOnly = false) => {
    if (!value) return null;
    let parsed;
    try {
        parsed = new URL(value);
    } catch {
        throw new RuntimeConfigError(`${variableName} must be a valid URL.`, `${variableName}_INVALID`);
    }
    if (!['http:', 'https:'].includes(parsed.protocol) || (httpsOnly && parsed.protocol !== 'https:')
        || parsed.username || parsed.password || parsed.hostname.includes('*')) {
        throw new RuntimeConfigError(`${variableName} must use a trusted HTTP${httpsOnly ? 'S' : '(S)'} origin without credentials.`, `${variableName}_INVALID`);
    }
    return parsed.origin;
};

export const getConfiguredClientUrl = (env = process.env) => {
    const clientUrl = normalizeHttpUrl(env.CLIENT_URL?.trim(), 'CLIENT_URL', isProduction(env));
    if (!clientUrl && isProduction(env)) {
        throw new RuntimeConfigError('CLIENT_URL must be configured in production.', 'CLIENT_URL_MISSING');
    }
    return clientUrl;
};

export const PRODUCTION_CLIENT_ORIGIN = 'https://nitrocine.vercel.app';
export const LOCAL_CLIENT_ORIGINS = Object.freeze(['http://localhost:5173', 'http://127.0.0.1:5173']);

const configuredOrigins = (env) => [env.CLIENT_URL, ...(env.CORS_ALLOWED_ORIGINS?.split(',') || [])]
    .map((value) => value?.trim()).filter(Boolean);

// null when the value may not be trusted. One bad entry costs that entry only.
const trustedOrigin = (value, env) => {
    try {
        return normalizeHttpUrl(value, 'CORS_ALLOWED_ORIGINS', isProduction(env));
    } catch {
        return null;
    }
};

export const getAllowedCorsOrigins = (env = process.env) => {
    const origins = new Set([PRODUCTION_CLIENT_ORIGIN]);
    if (!isProduction(env)) LOCAL_CLIENT_ORIGINS.forEach((origin) => origins.add(origin));
    for (const value of configuredOrigins(env)) {
        const origin = trustedOrigin(value, env);
        if (origin) origins.add(origin);
    }
    return origins;
};

export const getClientOrigin = (req, env = process.env) => {
    const configured = getConfiguredClientUrl(env);
    if (configured) return configured;
    // Never construct Stripe redirects from Host or Referer, even locally.
    const origin = req?.headers?.origin;
    return getAllowedCorsOrigins(env).has(origin) ? origin : LOCAL_CLIENT_ORIGINS[0];
};

export const requireStripeSecret = (env = process.env) => {
    if (!env.STRIPE_SECRET_KEY?.trim()) {
        throw new RuntimeConfigError('STRIPE_SECRET_KEY is not configured.', 'STRIPE_SECRET_KEY_MISSING');
    }
    return env.STRIPE_SECRET_KEY.trim();
};

export const requireStripeWebhookSecret = (env = process.env) => {
    if (!env.STRIPE_WEBHOOK_SECRET?.trim()) {
        throw new RuntimeConfigError('STRIPE_WEBHOOK_SECRET is not configured.', 'STRIPE_WEBHOOK_SECRET_MISSING');
    }
    return env.STRIPE_WEBHOOK_SECRET.trim();
};

export const getPaymentConfigStatus = (env = process.env) => {
    let clientUrlConfigured = false;
    try {
        clientUrlConfigured = Boolean(getConfiguredClientUrl(env));
    } catch {
        clientUrlConfigured = false;
    }
    return {
        stripe: { configured: Boolean(env.STRIPE_SECRET_KEY?.trim()) },
        clientUrl: { configured: clientUrlConfigured },
    };
};

const hasKeyPrefix = (value, prefix) => String(value || '').trim().startsWith(prefix);

export const getClerkConfigStatus = (env = process.env) => ({
    publishableKey: {
        configured: Boolean(env.CLERK_PUBLISHABLE_KEY?.trim()),
        live: hasKeyPrefix(env.CLERK_PUBLISHABLE_KEY, 'pk_live_'),
    },
    secretKey: {
        configured: Boolean(env.CLERK_SECRET_KEY?.trim()),
        live: hasKeyPrefix(env.CLERK_SECRET_KEY, 'sk_live_'),
    },
});

export const validateClerkConfig = (env = process.env) => {
    const status = getClerkConfigStatus(env);
    if (!status.publishableKey.configured || !status.secretKey.configured) {
        throw new RuntimeConfigError(
            'CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY must be configured.',
            'CLERK_KEYS_MISSING',
        );
    }
    if (isProduction(env) && (!status.publishableKey.live || !status.secretKey.live)) {
        return { ...status, warning: 'CLERK_LIVE_KEYS_RECOMMENDED' };
    }
    return status;
};

const configured = z.string().trim().min(1).regex(/^[^<>\s]+$/);
const productionConfig = z.object({
    MONGODB_URI: configured.regex(/^mongodb(?:\+srv)?:\/\/[^/?#]+/),
    REDIS_URL: z.url({ protocol: /^rediss?$/ }),
    CLERK_PUBLISHABLE_KEY: configured.regex(/^pk_(?:live|test)_.+/),
    CLERK_SECRET_KEY: configured.regex(/^sk_(?:live|test)_.+/),
    TMDB_API_KEY: configured,
    STRIPE_SECRET_KEY: configured.regex(/^(?:sk|rk)_(?:live|test)_.+/),
    STRIPE_WEBHOOK_SECRET: configured.regex(/^whsec_.+/),
    INNGEST_EVENT_KEY: configured,
    INNGEST_SIGNING_KEY: configured,
}).refine((keys) => keys.CLERK_PUBLISHABLE_KEY.split('_')[1] === keys.CLERK_SECRET_KEY.split('_')[1],
    { path: ['CLERK_SECRET_KEY'] });

const runtimeOptions = z.object({
    PORT: z.coerce.number().int().min(1).max(65535),
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10),
    // Cache invalidation builds Redis patterns from the prefix.
    REDIS_KEY_PREFIX: z.string().regex(/^[^*?[\]\\]+$/),
});

const passes = (check) => {
    try {
        return check();
    } catch {
        return false;
    }
};

// Local process settings are fatal. A missing or malformed provider variable is
// listed in `invalid` instead: its feature answers 503 and the rest keeps
// serving, because one bad key must not take the whole site down on deploy.
// Report names only. Zod issues can contain raw values.
export const validateRuntimeConfig = (env = process.env) => {
    const options = runtimeOptions.safeParse({
        PORT: env.PORT || 3000,
        // Vercel sets VERCEL only when the project exposes system variables, so
        // production always assumes one proxy. Without it all visitors share an IP.
        TRUST_PROXY_HOPS: env.TRUST_PROXY_HOPS || (env.VERCEL === '1' || isProduction(env) ? 1 : 0),
        REDIS_KEY_PREFIX: env.REDIS_KEY_PREFIX || 'nitrocine',
    });
    if (!options.success) {
        const names = options.error.issues.map((issue) => issue.path[0]).join(', ');
        throw new RuntimeConfigError(`Invalid configuration: ${names}.`, 'INVALID_CONFIGURATION');
    }
    const providers = isProduction(env) ? productionConfig.safeParse(env) : null;
    const issuer = env.CLERK_ISSUER?.trim().replace(/\/$/, '') || null;
    const audience = env.CLERK_AUDIENCE?.trim() || undefined;
    const checks = {
        CLIENT_URL: () => getConfiguredClientUrl(env) || !isProduction(env),
        CORS_ALLOWED_ORIGINS: () => configuredOrigins({ ...env, CLIENT_URL: '' }).every((value) => trustedOrigin(value, env)),
        CLERK_ISSUER: () => !issuer || normalizeHttpUrl(issuer, 'CLERK_ISSUER', true) === issuer,
        CLERK_AUDIENCE: () => !audience || configured.safeParse(audience).success,
    };
    const invalid = [
        ...new Set((providers?.error?.issues || []).map((issue) => String(issue.path[0]))),
        ...Object.keys(checks).filter((name) => !passes(checks[name])),
    ];
    return {
        port: options.data.PORT,
        trustProxyHops: options.data.TRUST_PROXY_HOPS,
        issuer,
        audience,
        origins: getAllowedCorsOrigins(env),
        invalid,
    };
};
