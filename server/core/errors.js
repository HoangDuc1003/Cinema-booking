/**
 * Error codes the API may return. Clients branch on these, never on messages,
 * so a code is added here before it is used and is never renamed.
 */
export const ErrorCode = Object.freeze({
    VALIDATION_ERROR: 'VALIDATION_ERROR',
    INVALID_JSON: 'INVALID_JSON',
    AUTHENTICATION_REQUIRED: 'AUTHENTICATION_REQUIRED',
    AUTH_UNAVAILABLE: 'AUTH_UNAVAILABLE',
    ADMIN_REQUIRED: 'ADMIN_REQUIRED',
    NOT_FOUND: 'NOT_FOUND',
    RATE_LIMIT_EXCEEDED: 'RATE_LIMIT_EXCEEDED',
    INTERNAL_ERROR: 'INTERNAL_ERROR',
});

/**
 * An error whose status, code and message are safe to show the client. The
 * central error handler sends it as `{ success: false, code, message, details }`.
 */
export class AppError extends Error {
    constructor(statusCode, code, message, details) {
        super(message);
        this.name = 'AppError';
        this.statusCode = statusCode;
        this.code = code;
        this.details = details;
    }
}
