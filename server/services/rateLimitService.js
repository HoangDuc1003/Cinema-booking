import { connectRedis, runWithCommandTimeout } from '../configs/redis.js';
import { redisKeys } from './redisKeys.js';

/**
 * Fixed-window counter shared by every serverless instance through Redis.
 * Returns how many seconds the caller must wait, or 0 when it may go ahead.
 */
export const consumeRateLimit = async (key, { limit, windowSeconds }, getClient = connectRedis) => {
    const client = await getClient();
    if (!client?.isReady) return 0;
    // SET NX starts the window with its expiry in one step (works before Redis 7's EXPIRE NX).
    const [count, ttl] = await runWithCommandTimeout(client, (redis) => redis.multi()
        .set(key, '0', { EX: windowSeconds, NX: true })
        .incr(key)
        .ttl(key)
        .exec()
        .then(([, hits, seconds]) => [Number(hits), Number(seconds)]));
    return count > limit ? Math.max(ttl, 1) : 0;
};

const rejectOverLimit = (res, retryAfter) => {
    res.set('Retry-After', String(retryAfter));
    return res.status(429).json({
        success: false,
        code: 'RATE_LIMIT_EXCEEDED',
        message: `Too many requests. Please wait ${retryAfter} seconds and try again.`,
    });
};

/**
 * Builds a limiter keyed by whatever `identify` returns for a request (no key:
 * no limit). Without Redis the request goes ahead: MongoDB still caps unpaid
 * bookings, so limits only guard against bursts, never against overselling.
 */
const createLimiter = (identify) => (name, options, consume = consumeRateLimit) => async (req, res, next) => {
    const id = identify(req);
    if (!id) return next();
    let retryAfter = 0;
    try {
        retryAfter = await consume(redisKeys.rateLimit(name, id), options);
    } catch (error) {
        console.warn(JSON.stringify({ event: 'rate-limit-unavailable', name, errorCode: error?.code || error?.name || 'UNKNOWN' }));
    }
    return retryAfter ? rejectOverLimit(res, retryAfter) : next();
};

/** One signed-in user's requests to an endpoint group. */
export const limitPerUser = createLimiter((req) => req.auth?.()?.userId);

/** One client IP's requests; `trust proxy` must be set where a proxy fronts the app. */
export const limitPerIp = createLimiter((req) => req.ip);
