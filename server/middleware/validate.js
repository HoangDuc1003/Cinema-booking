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
export const validate = (schemas) => (req, _res, next) => {
    const issues = [];
    for (const source of SOURCES) {
        if (!schemas[source]) continue;
        const result = schemas[source].safeParse(req[source] ?? {});
        if (!result.success) {
            issues.push(...result.error.issues.map((issue) => ({
                in: source,
                path: issue.path.join('.'),
                message: issue.message,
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
};

export const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Must be a valid ID.');
// TMDB movie IDs are positive integers; clients send them as numbers or strings.
export const movieId = z.union([z.string(), z.number()])
    .transform(String)
    .pipe(z.string().regex(/^\d{1,12}$/, 'Must be a numeric movie ID.'));

/** `?page=&limit=` with a hard cap, so no list can be read in one huge request. */
export const paginationQuery = ({ defaultLimit = 20, maxLimit = 100 } = {}) => z.object({
    page: z.coerce.number().int().min(1).max(10_000).default(1),
    limit: z.coerce.number().int().min(1).max(maxLimit).default(defaultLimit),
});
