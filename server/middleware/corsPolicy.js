import cors from 'cors';
import { ErrorCode } from '../core/errors.js';
import { sendFailure } from '../core/response.js';
import { getAllowedCorsOrigins } from '../configs/runtimeConfig.js';

export { getAllowedCorsOrigins, PRODUCTION_CLIENT_ORIGIN, LOCAL_CLIENT_ORIGINS } from '../configs/runtimeConfig.js';

export const createCorsOptions = (env = process.env) => {
    const allowedOrigins = getAllowedCorsOrigins(env);

    return {
        origin(requestOrigin, callback) {
            // Browsers send serialized origins, never paths, userinfo or lists.
            // Origin-less requests are checked separately for ambient cookies.
            if (!requestOrigin || allowedOrigins.has(requestOrigin)) {
                callback(null, true);
                return;
            }

            const error = new Error('Origin is not allowed by the CORS policy.');
            error.code = ErrorCode.CORS_ORIGIN_DENIED;
            callback(error);
        },
        credentials: true,
        methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
        allowedHeaders: ['Authorization', 'Content-Type', 'X-Request-Id', 'Idempotency-Key', 'If-None-Match', 'Cache-Control', 'Pragma'],
        exposedHeaders: ['X-Request-Id', 'Retry-After', 'ETag', 'X-Data-Source'],
        optionsSuccessStatus: 204,
        maxAge: 86400,
    };
};

export const createCorsMiddleware = (env = process.env) => cors(createCorsOptions(env));

// Clerk reads cookies as well as Bearer tokens. For state changes a cookie
// must be accompanied by an Origin already accepted by the CORS middleware.
// Server clients using only an Authorization header can omit Origin.
export const requireCookieOrigin = (req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || !req.headers.cookie || req.headers.origin) {
        return next();
    }
    res.set('Cache-Control', 'private, no-store');
    return sendFailure(res, 403, {
        code: ErrorCode.CSRF_ORIGIN_REQUIRED,
        message: 'Cookie-authenticated changes require a trusted Origin.',
        requestId: req.requestId,
    });
};

export const handleCorsError = (error, req, res, next) => {
    if (error?.code !== ErrorCode.CORS_ORIGIN_DENIED) return next(error);

    res.vary('Origin');
    res.set('Cache-Control', 'private, no-store');
    return sendFailure(res, 403, {
        code: ErrorCode.CORS_ORIGIN_DENIED,
        message: 'Origin is not allowed by the CORS policy.',
        requestId: req.requestId,
    });
};
