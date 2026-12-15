import { AppError, ErrorCode } from '../core/errors.js';

// Unknown API routes answer in the same JSON shape as every other API error,
// instead of Express's default HTML page.
export const notFoundHandler = (req, res) => {
    res.status(404).json({
        success: false,
        code: ErrorCode.NOT_FOUND,
        message: `Route ${req.method} ${req.originalUrl} does not exist.`,
    });
};

// Last line of defence for errors a controller did not handle. The stack trace
// and internal message stay in the server log; the client gets a stable code
// and the request ID it can quote when reporting the problem.
export const errorHandler = (error, req, res, next) => {
    const requestedStatus = Number(error?.statusCode || error?.status);
    const status = requestedStatus >= 400 && requestedStatus < 600 ? requestedStatus : 500;
    // body-parser marks malformed JSON as `entity.parse.failed`.
    const code = error?.type === 'entity.parse.failed' ? ErrorCode.INVALID_JSON : (error?.code || ErrorCode.INTERNAL_ERROR);
    // An AppError's message is written for clients; any other 5xx may describe internals.
    const showMessage = error instanceof AppError || status < 500;

    console.error(JSON.stringify({
        event: 'unhandled-request-error',
        requestId: req.requestId,
        method: req.method,
        path: req.path,
        status,
        errorCode: code,
        message: error?.message,
    }));

    // Express can only abort a response that has already started.
    if (res.headersSent) return next(error);
    res.status(status).json({
        success: false,
        code: typeof code === 'string' ? code : ErrorCode.INTERNAL_ERROR,
        message: showMessage && error?.message ? error.message : 'Something went wrong. Please try again.',
        ...(error instanceof AppError && error.details ? { details: error.details } : {}),
        requestId: req.requestId,
    });
};
