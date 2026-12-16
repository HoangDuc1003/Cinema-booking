import { z } from 'zod';
import { AppError, ErrorCode } from '../core/errors.js';

const SOURCES = ['params', 'query', 'body'];

/**
 * Checks request input against zod schemas before the controller runs.
 * The parsed (coerced, stripped) values replace the raw ones, so a controller
 * never sees unexpected keys or operator objects such as `{ "$ne": null }`.
 * Express 5 makes `req.query` a getter, so parsed query values go to
 * `req.validatedQuery` instead.
 */
// The attached schemas are what the OpenAPI document is generated from.
export const validate = (schemas) => Object.assign((req, _res, next) => {
    const issues = [];
    for (const source of SOURCES) {
        if (!schemas[source]) continue;
        const result = schemas[source].safeParse(req[source] ?? {});
        if (!result.success) {
            issues.push(...result.error.issues.slice(0, 20).map((issue) => ({
                in: source,
                path: issue.path.join('.'),
                message: issue.code === 'unrecognized_keys' ? 'Unexpected fields.' : issue.message,
            })));
            continue;
        }
        if (source === 'query') req.validatedQuery = result.data;
        else req[source] = result.data;
    }
    if (issues.length) {
        return next(new AppError(400, ErrorCode.VALIDATION_ERROR, 'The request is invalid.', issues));
    }
    return next();
}, { schemas });

export const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Must be a valid ID.');
// TMDB movie IDs are positive integers; clients send them as numbers or strings.
export const movieId = z.union([z.string(), z.number()])
    .transform(String)
    .pipe(z.string().regex(/^[1-9]\d{0,11}$/, 'Must be a positive numeric movie ID.'));

// Coercion alone accepts booleans, single-element arrays, hex and exponents.
export const positiveInteger = (maximum) => z.union([z.string().regex(/^[1-9]\d*$/).transform(Number), z.number()])
    .pipe(z.number().int().positive().max(maximum));

export const paginationQuery = ({ defaultLimit = 20, maxLimit = 100 } = {}) => z.object({
    page: positiveInteger(10_000).default(1),
    limit: positiveInteger(maxLimit).default(defaultLimit),
});
