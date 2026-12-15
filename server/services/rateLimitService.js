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

/**
 * Limits one signed-in user's requests to an endpoint group. Without Redis the
 * request goes ahead: MongoDB still caps unpaid bookings, so this only guards
 * against bursts (Stripe calls, lock contention), not against overselling.
 */
export const limitPerUser = (name, options, consume = consumeRateLimit) => async (req, res, next) => {
    const userId = req.auth?.()?.userId;
    if (!userId) return next();
    let retryAfter = 0;
    try {
        retryAfter = await consume(redisKeys.rateLimit(name, userId), options);
    } catch (error) {
        console.warn(JSON.stringify({ event: 'rate-limit-unavailable', name, errorCode: error?.code || error?.name || 'UNKNOWN' }));
    }
    if (!retryAfter) return next();
    res.set('Retry-After', String(retryAfter));
    return res.status(429).json({
        success: false,
        code: 'RATE_LIMIT_EXCEEDED',
        message: `Too many requests. Please wait ${retryAfter} seconds and try again.`,
    });
};
