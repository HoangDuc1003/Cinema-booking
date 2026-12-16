// @ts-check
// OpenAPI 3.1 document for /api/v1. Inputs and authentication are read from the
// router itself; only summaries and response data are described here.
import { z } from 'zod';
import { ErrorCode } from '../core/errors.js';
import { protectAdmin, requireUser } from '../middleware/auth.js';

const date = z.iso.datetime();
const message = z.strictObject({ message: z.string() });
const reservation = z.strictObject({
    bookingId: z.string(),
    showId: z.string(),
    bookedSeats: z.array(z.string()),
    status: z.enum(['pending', 'paid', 'expired', 'cancelled']),
    amount: z.number().describe('Total in US dollars.'),
    holdExpiresAt: date,
});
const checkoutUrl = z.url().describe('Stripe Checkout page. A newer link invalidates this one.');
const pagination = z.strictObject({
    page: z.int(),
    limit: z.int(),
    totalItems: z.int(),
    totalPages: z.int(),
    hasNextPage: z.boolean(),
    hasPreviousPage: z.boolean(),
});
/** @param {z.ZodRawShape} item */
const page = (item) => z.strictObject({ items: z.array(z.looseObject(item)), pagination });
const booking = {
    _id: z.string(), amount: z.number(), bookedSeats: z.array(z.string()), status: z.string(), isPaid: z.boolean(),
};
const showtime = { _id: z.string(), hall: z.string(), showDateTime: date, showPrice: z.number() };

/** @type {Record<string, { summary: string, data: z.ZodType, status?: number, headers?: object[] }>} */
export const v1Operations = {
    'POST /bookings': {
        summary: 'Hold seats without creating a payment. A retry with the same key answers 200 with the original booking.',
        status: 201,
        data: reservation,
        headers: [{
            in: 'header',
            name: 'Idempotency-Key',
            required: false,
            schema: { type: 'string', pattern: '^[A-Za-z0-9._:-]{1,128}$' },
        }],
    },
    'GET /me/bookings': { summary: 'List the signed-in customer\'s bookings.', data: page(booking) },
    'POST /bookings/{id}/checkout': {
        summary: 'Renew the hold and create a Stripe Checkout link for one booking.',
        data: z.strictObject({ bookingId: z.string(), holdExpiresAt: date, url: checkoutUrl }),
    },
    'POST /checkout/batch': {
        summary: 'Create one Stripe Checkout link for every payable booking.',
        data: z.strictObject({ bookingIds: z.array(z.string()), holdExpiresAt: date, url: checkoutUrl }),
    },
    'POST /bookings/{id}/cancel': { summary: 'Cancel an unpaid booking and release its seats.', data: message },
    'GET /showtimes/{showId}/seats': {
        summary: 'List seats that are sold or held.',
        data: z.strictObject({ occupiedSeats: z.array(z.string()) }),
    },
    'GET /movies': { summary: 'List and search movies.', data: page({ _id: z.string(), title: z.string() }) },
    'GET /showtimes': { summary: 'List showtimes open for booking.', data: page({ ...showtime, movie: z.string() }) },
    'POST /showtimes': { summary: 'Add showtimes for a movie.', status: 201, data: message },
    'GET /cinemas': {
        summary: 'List cinema halls with upcoming showtimes.',
        data: z.strictObject({ cinemas: z.array(z.string()) }),
    },
    'GET /admin/bookings': { summary: 'List all bookings.', data: page(booking) },
    'GET /admin/showtimes': { summary: 'List all upcoming showtimes.', data: page(showtime) },
};

/**
 * @param {z.ZodType} schema
 * @returns {{ properties?: Record<string, object>, required?: string[] }}
 */
const toSchema = (schema) => {
    const { $schema: _dialect, ...result } = z.toJSONSchema(schema, { io: 'input' });
    return /** @type {any} */ (result);
};

/**
 * @param {'path' | 'query'} place
 * @param {z.ZodType} [schema]
 */
const toParameters = (place, schema) => {
    if (!schema) return [];
    const { properties = {}, required = [] } = toSchema(schema);
    return Object.entries(properties).map(([name, value]) => ({
        in: place, name, required: place === 'path' || required.includes(name), schema: value,
    }));
};

/** @param {z.ZodType} schema */
const json = (schema) => ({ 'application/json': { schema: toSchema(schema) } });
const meta = z.strictObject({ requestId: z.string(), timestamp: date });
const failure = z.strictObject({
    success: z.literal(false),
    error: z.strictObject({
        code: z.enum(Object.values(ErrorCode)),
        message: z.string(),
        details: z.unknown().optional(),
    }),
    meta,
});

/** @param {import('express').Router} router */
export const buildOpenApi = (router) => {
    /** @type {Record<string, Record<string, object>>} */
    const paths = {};
    for (const { route } of router.stack) {
        if (!route) continue;
        const { method } = route.stack[0];
        const path = route.path.replace(/:(\w+)/g, '{$1}');
        const key = `${method.toUpperCase()} ${path}`;
        const operation = v1Operations[key];
        if (!operation) throw new Error(`Undocumented API route: ${key}`);

        const handlers = route.stack.map(({ handle }) => /** @type {any} */ (handle));
        const schemas = handlers.find((handle) => handle.schemas)?.schemas ?? {};
        // The router guards /admin once for every route below it.
        const admin = handlers.includes(protectAdmin) || path.startsWith('/admin/');
        const secured = admin || handlers.includes(requireUser);
        const hasBody = schemas.body && Object.keys(toSchema(schemas.body).properties ?? {}).length > 0;
        const success = z.strictObject({ success: z.literal(true), data: operation.data, meta });
        paths[path] = {
            ...paths[path],
            [method]: {
                summary: operation.summary + (admin ? ' Admins only.' : ''),
                ...(secured && { security: [{ session: [] }] }),
                parameters: [
                    ...toParameters('path', schemas.params),
                    ...toParameters('query', schemas.query),
                    ...(operation.headers ?? []),
                ],
                ...(hasBody && { requestBody: { required: true, content: json(schemas.body) } }),
                responses: {
                    [operation.status ?? 200]: { description: 'Success', content: json(success) },
                    default: { $ref: '#/components/responses/Failure' },
                },
            },
        };
    }
    return {
        openapi: '3.1.0',
        info: { title: 'NitroCine API', version: '1.0.0' },
        servers: [{ url: '/api/v1' }],
        paths,
        components: {
            securitySchemes: { session: { type: 'http', scheme: 'bearer', description: 'Clerk session token.' } },
            responses: {
                Failure: {
                    description: 'Failure. Branch on error.code, never on the message.',
                    content: json(failure),
                },
            },
        },
    };
};
