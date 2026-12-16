import express from 'express';
import helmet from 'helmet';
import { clerkMiddleware } from '@clerk/express';
import connectDB from '../configs/db.js';
import { connectRedis, getRedisHealth } from '../configs/redis.js';
import showRouter from '../routes/showRoutes.js';
import bookingRouter from '../routes/bookingRoutes.js';
import adminRouter from '../routes/adminRoutes.js';
import userRouter from '../routes/userRoutes.js';
import v1Router from '../routes/v1Routes.js';
import { stripeWebhooks } from '../controllers/stripeWebhooks.js';
import {
    getClerkConfigStatus,
    getPaymentConfigStatus,
    isProduction,
    RuntimeConfigError,
    validateClerkConfig,
    validateRuntimeConfig,
} from '../configs/runtimeConfig.js';
import { createCorsMiddleware, handleCorsError, requireCookieOrigin } from '../middleware/corsPolicy.js';
import { errorHandler, notFoundHandler } from '../middleware/errorHandler.js';
import { requestContext } from '../middleware/requestContext.js';
import { limitPerIp } from '../services/rateLimitService.js';
import { AppError, ErrorCode } from './errors.js';
import { logFailure } from './logger.js';
import { sendFailure } from './response.js';

const authUnavailable = (req, _res, next) => {
    req.auth = () => {
        throw new AppError(503, ErrorCode.AUTH_UNAVAILABLE, 'Sign-in is temporarily unavailable. Please try again later.');
    };
    next();
};

// Without a usable Clerk setup the public catalog keeps working, and anything
// that asks who the user is answers 503 instead of a wrong 401.
const createAuthentication = ({ origins, audience, invalid }) => {
    // A claim check someone asked for is never skipped because of a typo.
    if (invalid.includes('CLERK_ISSUER') || invalid.includes('CLERK_AUDIENCE')) return authUnavailable;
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
        logFailure('clerk-unconfigured', error);
        return authUnavailable;
    }

    const authenticate = clerkMiddleware({
        secretKey: process.env.CLERK_SECRET_KEY,
        publishableKey: process.env.CLERK_PUBLISHABLE_KEY,
        authorizedParties: [...origins],
        audience,
    });
    return (req, res, next) => authenticate(req, res, (error) => {
        if (!error) return next();
        logFailure('clerk-auth-failed', error, { requestId: req.requestId });
        return authUnavailable(req, res, next);
    });
};

// Jobs verify their provider signature and open their own DB connections.
// Await the lazy import on the first request, including a cold Vercel start.
const loadInngest = async () => {
    if (isProduction(process.env) && !process.env.INNGEST_SIGNING_KEY?.trim()) {
        throw new RuntimeConfigError('INNGEST_SIGNING_KEY is not configured.', 'INNGEST_SIGNING_KEY_MISSING');
    }
    const [{ inngest, functions }, { serve }] = await Promise.all([
        import('../inngest/index.js'),
        import('inngest/express'),
    ]);
    if (!functions?.length) throw new Error('No jobs registered');
    return serve({ client: inngest, functions });
};

/**
 * Build the app without starting a server or touching process-wide handlers.
 * @param {object} [options]
 * @param {import('express').RequestHandler} [options.authenticate] Replaces Clerk in tests.
 * @param {typeof connectDB} [options.connectDatabase] Replaces the DB gateway in HTTP contract tests.
 */
export const createApp = ({ authenticate, connectDatabase = connectDB } = {}) => {
    const config = validateRuntimeConfig();
    if (config.invalid.length) {
        console.error(JSON.stringify({ event: 'runtime-config-invalid', variables: config.invalid }));
    }
    const app = express();
    app.set('trust proxy', config.trustProxyHops || false);
    app.locals.clerkSession = { issuer: config.issuer, audience: config.audience };
    app.locals.port = config.port;

    app.use(requestContext);
    // The image proxy is loaded by cross-origin <img> tags on the client.
    app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
    app.use(createCorsMiddleware());
    app.use(handleCorsError);

    app.get('/', (_req, res) => res.send('Server is live!'));
    app.get('/api/health', (_req, res) => res.status(200).json({ success: true, status: 'ok' }));

    app.get('/api/health/ready', async (_req, res) => {
        let database;
        try {
            await connectDatabase({ ensureIndexes: false });
            database = { connected: true, status: 'ready' };
        } catch {
            database = { connected: false, status: 'unavailable' };
        }
        const redis = await getRedisHealth();
        const payment = getPaymentConfigStatus();
        const clerk = getClerkConfigStatus();
        const tmdb = { configured: Boolean(process.env.TMDB_API_KEY?.trim()) };
        const stripe = { configured: payment.stripe.configured && Boolean(process.env.STRIPE_WEBHOOK_SECRET?.trim()) };
        const configurationReady = !config.invalid.length && clerk.publishableKey.configured && clerk.secretKey.configured
            && tmdb.configured && payment.clientUrl.configured && stripe.configured;
        const ready = database.connected && configurationReady && (!redis.configured || redis.connected);
        res.set('Cache-Control', 'no-store');
        return res.status(ready ? 200 : 503).json({
            success: ready,
            status: ready ? 'ready' : 'unavailable',
            dependencies: {
                database, redis, clerk, tmdb, stripe, clientUrl: payment.clientUrl,
                inngest: { configured: Boolean(process.env.INNGEST_SIGNING_KEY?.trim() && process.env.INNGEST_EVENT_KEY?.trim()) },
                // The variable names are in the runtime-config-invalid log line.
                configuration: { valid: !config.invalid.length },
                hero: { mode: 'newest-rotation', rotationHours: 12, noRepeatDays: 30, timezone: 'Asia/Ho_Chi_Minh' },
            },
        });
    });

    // Provider callbacks are independent of browser cookies, Clerk and IP quotas.
    // Stripe signature verification requires the untouched request bytes.
    app.post('/api/webhooks/stripe', express.raw({ type: 'application/json', limit: '100kb' }), stripeWebhooks);
    const parseJson = express.json({ limit: '100kb' });
    let inngestHandler;
    // Inngest posts the whole event and step state; Vercel itself stops at 4.5 MB.
    app.use('/api/inngest', express.json({ limit: '4mb' }), async (req, res, next) => {
        let handle;
        try {
            inngestHandler ??= loadInngest();
            handle = await inngestHandler;
        } catch (error) {
            inngestHandler = null;
            logFailure('inngest-unavailable', error, { requestId: req.requestId });
            return next(new AppError(503, ErrorCode.SERVICE_UNAVAILABLE, 'Jobs are temporarily unavailable.'));
        }
        return handle(req, res, next);
    });

    // A flood guard, not a per-person quota: one address can be a whole office or
    // a mobile carrier, an open seat map polls 12 times a minute, and a home page
    // can load a few dozen posters through the image proxy.
    app.use(limitPerIp('global', { limit: 600, windowSeconds: 60 }));
    app.use(requireCookieOrigin);
    app.use(parseJson);
    app.use(authenticate || createAuthentication(config));

    app.use(async (req, res, next) => {
        const isPublicShowRead = req.method === 'GET' && (
            req.path.startsWith('/api/show/')
            || /^\/api\/v1\/(?:movies|cinemas|showtimes)\/?$/.test(req.path)
        );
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
            await connectDatabase({ ensureIndexes: !isPublicShowRead, timing });
            req.nitroTiming = timing;
        } catch (error) {
            logFailure('database-connection-failed', error, { method: req.method, requestId: req.requestId });
            res.set('Cache-Control', 'private, no-store');
            return sendFailure(res, 503, {
                code: error?.code === ErrorCode.INVALID_CONFIGURATION ? ErrorCode.INVALID_CONFIGURATION : ErrorCode.DATABASE_UNAVAILABLE,
                requestId: req.requestId,
                message: 'Database temporarily unavailable. Please retry.',
            });
        }
        return next();
    });

    connectRedis().catch((error) => logFailure('redis-startup-deferred', error));

    app.use('/api/show', showRouter);
    app.use('/api/booking', bookingRouter);
    app.use('/api/admin', adminRouter);
    app.use('/api/user', userRouter);
    app.use('/api/v1', v1Router);

    app.use(notFoundHandler);
    app.use(errorHandler);
    return app;
};
