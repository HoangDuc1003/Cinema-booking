import { AppError, ErrorCode } from '../core/errors.js';
import { logFailure } from '../core/logger.js';
import { sendFailure } from '../core/response.js';

export const notFoundHandler = (req, res) => sendFailure(res, 404, {
    code: ErrorCode.NOT_FOUND,
    message: `Route ${req.method} ${req.originalUrl.split('?')[0].slice(0, 256)} does not exist.`,
    ...(req.requestId ? { requestId: req.requestId } : {}),
});

const publicError = (error, status) => {
    if (error instanceof AppError) {
        return { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) };
    }
    // body-parser includes a sample of the request body in syntax errors.
    if (error?.type === 'entity.parse.failed') {
        return { code: ErrorCode.INVALID_JSON, message: 'Unexpected token or invalid JSON syntax.' };
    }
    if (status === 413) return { code: ErrorCode.PAYLOAD_TOO_LARGE, message: 'Request body is too large.' };
    if (status < 500) return { code: ErrorCode.BAD_REQUEST, message: 'The request could not be processed.' };
    return { code: ErrorCode.INTERNAL_ERROR, message: 'Something went wrong. Please try again.' };
};

export const errorHandler = (error, req, res, next) => {
    const requestedStatus = Number(error?.statusCode || error?.status);
    const status = Number.isInteger(requestedStatus) && requestedStatus >= 400 && requestedStatus < 600
        ? requestedStatus : 500;
    const failure = publicError(error, status);
    logFailure('unhandled-request-error', error, { requestId: req.requestId, method: req.method, status, code: failure.code });
    if (res.headersSent) return next(error);
    return sendFailure(res, status, { ...failure, requestId: req.requestId });
};
