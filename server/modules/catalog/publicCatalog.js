// @ts-check
import { z } from 'zod';
import Movie from '../../models/Movie.js';
import Show from '../../models/Show.js';
import { movieId, paginationQuery } from '../../middleware/validate.js';
import { pageWindow, toPagination } from '../../core/pagination.js';
import { sendSuccess } from '../../core/response.js';
import { bookableShows } from '../../services/showtimeService.js';

const order = z.enum(['asc', 'desc']).default('asc');
export const movieList = {
    query: paginationQuery().extend({
        search: z.string().trim().min(2).max(100).optional(),
        sortBy: z.enum(['title', 'release_date']).default('title'),
        sortOrder: order,
    }).strict(),
};

export const showtimeList = {
    query: paginationQuery().extend({
        movieId: movieId.optional(),
        from: z.iso.datetime({ offset: true }).transform((value) => new Date(value)).optional(),
        to: z.iso.datetime({ offset: true }).transform((value) => new Date(value)).optional(),
        sortBy: z.literal('showDateTime').default('showDateTime'),
        sortOrder: order,
    }).strict().refine(({ from, to }) => !from || !to || from < to, {
        message: 'The end of the interval must be after the start.',
        path: ['to'],
    }),
};

/**
 * @template T
 * @param {import('mongoose').Model<T>} model
 * @param {import('mongoose').QueryFilter<T>} filter
 * @param {string} fields
 * @param {import('../../core/contracts.js').Page & {sortBy:string, sortOrder:'asc'|'desc'}} query
 */
const getPage = async (model, filter, fields, query) => {
    const { skip, limit } = pageWindow(query);
    const direction = query.sortOrder === 'desc' ? -1 : 1;
    const [items, total] = await Promise.all([
        model.find(filter).select(fields)
            .sort({ [query.sortBy]: direction, _id: direction }).skip(skip).limit(limit).lean(),
        model.countDocuments(filter),
    ]);
    return { items, pagination: toPagination(query, total) };
};

/**
 * @param {{validatedQuery: z.infer<typeof movieList.query>}} req
 * @param {import('express').Response} res
 */
export const listMovies = async (req, res) => {
    const { search } = req.validatedQuery;
    /** @type {import('mongoose').QueryFilter<import('mongoose').InferSchemaType<typeof Movie.schema>>} */
    const filter = { adult: { $ne: true } };
    if (search) {
        // The query is a literal substring, even when it contains regex syntax.
        filter.title = { $regex: search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
    }
    const page = await getPage(Movie, filter,
        'title overview poster_path backdrop_path release_date vote_average runtime', req.validatedQuery);
    return sendSuccess(res, 200, page);
};

/**
 * @param {{validatedQuery: z.infer<typeof showtimeList.query>}} req
 * @param {import('express').Response} res
 */
export const listShowtimes = async (req, res) => {
    const { movieId, from, to } = req.validatedQuery;
    const filter = {
        ...bookableShows(),
        ...(movieId && { movie: movieId }),
        ...((from || to) && { $and: [{ showDateTime: { ...(from && { $gte: from }), ...(to && { $lt: to }) } }] }),
    };
    const page = await getPage(Show, filter, 'movie hall showDateTime showPrice', req.validatedQuery);
    return sendSuccess(res, 200, page);
};
