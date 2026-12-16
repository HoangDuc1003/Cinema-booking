// @ts-check
import { randomUUID } from 'node:crypto';
import { ErrorCode } from './errors.js';

/** @typedef {import('express').Response} Response */
/** @param {Response} res */
const isVersioned = (res) => /^\/api\/v1(?:[/?]|$)/i.test(res.req?.originalUrl || '');

/** @param {Response} res */
const meta = (res) => ({
    requestId: String(res.getHeader('X-Request-Id') || randomUUID()),
    timestamp: new Date().toISOString(),
});

/**
 * Keep unversioned endpoints compatible with the existing React client.
 * @template {Record<string, unknown>} T
 * @param {Response} res
 * @param {number} status
 * @param {T} data
 */
export function sendSuccess(res, status, data) {
    if (!isVersioned(res)) return res.status(status).json({ success: true, ...data });
    const { bookings, shows, pagination } = data;
    const items = bookings ?? shows;
    const result = pagination && Array.isArray(items) ? { items, pagination } : data;
    /** @type {import('./contracts.js').ApiResponse<typeof result>} */
    const body = { success: true, data: result, meta: meta(res) };
    return res.status(status).json(body);
}

/** @type {Record<number, string>} */
const statusCodes = {
    400: ErrorCode.BAD_REQUEST, 401: ErrorCode.AUTHENTICATION_REQUIRED,
    403: ErrorCode.FORBIDDEN, 404: ErrorCode.NOT_FOUND, 409: ErrorCode.CONFLICT,
    410: ErrorCode.BOOKING_EXPIRED, 413: ErrorCode.PAYLOAD_TOO_LARGE,
    429: ErrorCode.RATE_LIMIT_EXCEEDED, 502: ErrorCode.UPSTREAM_ERROR,
    503: ErrorCode.SERVICE_UNAVAILABLE, 504: ErrorCode.UPSTREAM_TIMEOUT,
};

/**
 * Only controller-created public fields belong in a failure. Raw exceptions
 * must go through errorHandler first.
 * @param {Response} res
 * @param {number} status
 * @param {{message: string, code?: string, details?: unknown} & Record<string, unknown>} failure
 */
export function sendFailure(res, status, failure) {
    const { message, details } = failure;
    const code = typeof failure.code === 'string' && Object.hasOwn(ErrorCode, failure.code)
        ? failure.code : statusCodes[status] ?? ErrorCode.INTERNAL_ERROR;
    if (!isVersioned(res)) return res.status(status).json({ success: false, ...failure, code });
    const error = { code, message, ...(details !== undefined ? { details } : {}) };
    /** @type {import('./contracts.js').ApiResponse<never>} */
    const body = { success: false, error, meta: meta(res) };
    return res.status(status).json(body);
}
