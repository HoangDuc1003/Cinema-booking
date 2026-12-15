import express from 'express';
import helmet from 'helmet';
import { clerkMiddleware } from '@clerk/express';
import connectDB from '../configs/db.js';
import { connectRedis, getRedisHealth } from '../configs/redis.js';
import showRouter from '../routes/showRoutes.js';
import bookingRouter from '../routes/bookingRoutes.js';
import adminRouter from '../routes/adminRoutes.js';
import userRouter from '../routes/userRoutes.js';
import { stripeWebhooks } from '../controllers/stripeWebhooks.js';
import {
    getClerkConfigStatus,
    getConfiguredClientUrl,
    getPaymentConfigStatus,
    validateClerkConfig,
} from '../configs/runtimeConfig.js';
import { createCorsMiddleware, getAllowedCorsOrigins, handleCorsError } from '../middleware/corsPolicy.js';
import { errorHandler, notFoundHandler } from '../middleware/errorHandler.js';
import { requestContext } from '../middleware/requestContext.js';
import { AppError, ErrorCode } from './errors.js';

/**
 * Builds the Express app without starting a server or touching process-wide
 * handlers, so Vercel (api/index.js), the local server (bin/server.js) and the
 * HTTP integration tests all run exactly the same middleware and routes.
 *
 * @param {object} [options]
 * @param {import('express').RequestHandler} [options.authenticate] Replaces Clerk;
 *   integration tests use it to sign requests in without real tokens.
 */
export const createApp = ({ authenticate } = {}) => {
    const app = express();
    // Vercel's proxy sets X-Forwarded-For to the real client address; per-IP limits read it as req.ip.
    app.set('trust proxy', 1);

    app.use(requestContext);
    // Security headers. The image proxy is loaded by <img> tags on the client's
    // own origin, so resources must stay embeddable cross-origin.
    app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));

    let clerkReady = true;
    try {
        const clerkValidation = validateClerkConfig();
        if (clerkValidation.warning) {
            console.warn(JSON.stringify({
                event: 'runtime-config-warning',
                config: 'clerk',
                warningCode: clerkValidation.warning,
            }));
        }
    } catch (error) {
        clerkReady = false;
        console.error(JSON.stringify({ event: 'runtime-config-invalid', config: 'clerk', errorCode: error.code }));
    }

    // CORS and preflight must complete before body parsing, Clerk and database work.
    // The policy uses a normalized explicit allowlist and never combines `*` with credentials.
    app.use(createCorsMiddleware());
    app.use(handleCorsError);

    // Stripe signature verification requires the untouched request bytes.
    app.post('/api/webhooks/stripe', express.raw({ type: 'application/json' }), stripeWebhooks);

    // Every API body is a few IDs or a short form; nothing needs more.
    app.use(express.json({ limit: '100kb' }));

    app.get('/', (req, res) => res.send('Server is live!'));
    app.get('/api/health', async (req, res) => res.status(200).json({ success: true, status: 'ok' }));

    app.get('/api/health/ready', async (req, res) => {
        let database = { connected: false, status: 'unavailable' };
        try {
            await connectDB({ ensureIndexes: false });
            database = { connected: true, status: 'ready' };
        } catch {
            database = { connected: false, status: 'unavailable' };
        }
        const redis = await getRedisHealth();
        const paymentConfig = getPaymentConfigStatus();
        const clerkConfig = getClerkConfigStatus();
        let clientUrl = paymentConfig.clientUrl;
        try {
            clientUrl = { configured: Boolean(getConfiguredClientUrl()) };
        } catch {
            clientUrl = { configured: false };
        }
        const configurationReady = clerkConfig.publishableKey.configured
            && clerkConfig.secretKey.configured
            && Boolean(process.env.TMDB_API_KEY)
            && clientUrl.configured;
        const ready = database.connected && configurationReady && (!redis.configured || redis.connected);
        return res.status(ready ? 200 : 503).json({
            success: ready,
            status: ready ? 'ready' : 'unavailable',
            dependencies: {
                database,
                redis,
                clerk: clerkConfig,
                tmdb: { configured: Boolean(process.env.TMDB_API_KEY) },
                clientUrl,
                hero:{ mode: 'newest-rotation', rotationHours: 12, noRepeatDays: 30, timezone: 'Asia/Ho_Chi_Minh' },
            },
        });
    });

    // Degraded mode when Clerk keys are missing: the public catalog keeps working,
    // and anything that asks who the user is answers 503 instead of a wrong 401.
    const authUnavailable = (req, _res, next) => {
        req.auth = () => {
            throw new AppError(503, ErrorCode.AUTH_UNAVAILABLE, 'Sign-in is temporarily unavailable. Please try again later.');
        };
        next();
    };

    // Tests pass their own `authenticate`; everything else uses Clerk.
    app.use(authenticate || (clerkReady ? clerkMiddleware({
        secretKey: process.env.CLERK_SECRET_KEY,
        publishableKey: process.env.CLERK_PUBLISHABLE_KEY,
        // Only session tokens minted for our own front ends are accepted.
        authorizedParties: [...getAllowedCorsOrigins()],
    }) : authUnavailable));

    app.use(async (req, res, next) => {
        const isPublicShowRead = req.method === 'GET' && req.path.startsWith('/api/show');
        const isDatabaseIndependentHomeRequest = (
            (req.method === 'GET' && req.path === '/api/show/tmdb/home-now-showing')
            || (req.method === 'POST' && req.path === '/api/show/tmdb/trailers')
        );
        const timing = {};
        if (isDatabaseIndependentHomeRequest) {
            req.nitroTiming = { database: 'bypassed' };
            return next();
        }
        try {
            await connectDB({ ensureIndexes: !isPublicShowRead, timing });
            req.nitroTiming = timing;
            next();
        } catch (error) {
            console.error(JSON.stringify({
                event: 'database-connection-failed',
                path: req.path,
                method: req.method,
                errorCode: error?.code || error?.name || 'UNKNOWN',
                requestId: req.requestId,
            }));
            res.set('Cache-Control', 'private, no-store');
            return res.status(503).json({
                success: false,
                code: error?.code === 'INVALID_CONFIGURATION' ? 'INVALID_CONFIGURATION' : 'DATABASE_UNAVAILABLE',
                requestId: req.requestId,
                message: 'Database temporarily unavailable. Please retry.',
            });
        }
    });

    // Inngest loads asynchronously, so its handler is attached to a router that is
    // already in place. Mounting it later with app.use would put it behind the 404
    // handler below and every Inngest call would be answered "not found".
    const inngestRouter = express.Router();
    app.use('/api/inngest', inngestRouter);

    const mountInngest = async () => {
        try {
            const { inngest, functions } = await import('../inngest/index.js');
            if (functions?.length) {
                const { serve } = await import('inngest/express');
                inngestRouter.use(serve({ client: inngest, functions }));
                console.log('[Inngest] Functions mounted');
            }
        } catch (error) {
            console.warn('[Inngest] Skipped:', error.message);
        }
    };

    mountInngest();
    connectRedis().catch((error) => {
        console.warn('[Redis] Startup connection deferred:', error.message);
    });

    app.use('/api/show', showRouter);
    app.use('/api/booking', bookingRouter);
    app.use('/api/admin', adminRouter);
    app.use('/api/user', userRouter);

    app.use(notFoundHandler);
    app.use(errorHandler);

    return app;
};
