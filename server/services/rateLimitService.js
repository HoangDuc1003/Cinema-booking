import { connectRedis, getPublicCacheTimeoutMs, runWithCommandTimeout } from '../configs/redis.js';
import { ErrorCode } from '../core/errors.js';
import { logFailure } from '../core/logger.js';
import { sendFailure } from '../core/response.js';
import { redisKeys } from './redisKeys.js';

// Degraded mode only. Bound memory under high-cardinality traffic, and keep
// the same limits per process while Redis reconnects. MongoDB owns quotas.
const localWindows = new Map();
const MAX_LOCAL_WINDOWS = 10_000;
const consumeLocally = (key, { limit, windowSeconds }) => {
    const now = Date.now();
    let window = localWindows.get(key);
    if (!window || window.end <= now) {
        localWindows.delete(key);
        if (localWindows.size >= MAX_LOCAL_WINDOWS) localWindows.delete(localWindows.keys().next().value);
        window = { end: now + windowSeconds * 1000, count: 0 };
        localWindows.set(key, window);
    }
    window.count += 1;
    return window.count > limit ? Math.ceil((window.end - now) / 1000) : 0;
};

/**
 * Fixed-window counter shared by every serverless instance through Redis.
 * Returns how many seconds the caller must wait, or 0 when it may go ahead.
 */
export const consumeRateLimit = async (key, { limit, windowSeconds }, getClient = connectRedis) => {
    const timeoutMs = getPublicCacheTimeoutMs();
    const client = await getClient({ timeoutMs });
    if (!client?.isReady) return consumeLocally(key, { limit, windowSeconds });
    // SET NX starts the window with its expiry in one step (works before Redis 7's EXPIRE NX).
    const [count, ttl] = await runWithCommandTimeout(client, (redis) => redis.multi()
        .set(key, '0', { EX: windowSeconds, NX: true })
        .incr(key)
        .ttl(key)
        .exec()
        .then(([, hits, seconds]) => [Number(hits), Number(seconds)]),
    { timeoutMs, invalidateOnTimeout: false });
    return count > limit ? Math.max(ttl, 1) : 0;
};

const rejectOverLimit = (req, res, retryAfter) => {
    res.set('Retry-After', String(retryAfter));
    res.set('Cache-Control', 'private, no-store');
    return sendFailure(res, 429, {
        code: ErrorCode.RATE_LIMIT_EXCEEDED,
        requestId: req.requestId,
        message: `Too many requests. Please wait ${retryAfter} seconds and try again.`,
    });
};

const createLimiter = (identify) => (name, options, consume = consumeRateLimit) => async (req, res, next) => {
    const id = identify(req);
    if (!id) return next();
    const key = redisKeys.rateLimit(name, id);
    let retryAfter;
    try {
        retryAfter = await consume(key, options);
    } catch (error) {
        logFailure('rate-limit-unavailable', error, { requestId: req.requestId });
        retryAfter = consumeLocally(key, options);
    }
    return retryAfter ? rejectOverLimit(req, res, retryAfter) : next();
};

/** One signed-in user's requests to an endpoint group. */
export const limitPerUser = createLimiter((req) => req.auth?.()?.userId);

/** One client IP's requests; `trust proxy` must be set where a proxy fronts the app. */
export const limitPerIp = createLimiter((req) => req.ip);
