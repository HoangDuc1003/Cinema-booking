import express from 'express'
import {
    addShow,
    getCinemas,
    getHomeHero,
    getNowPlayingMovies,
    getShow,
    getShows,
    getTmdbMovie,
    getTmdbImage,
    getTmdbHomeNowShowing,
    getTmdbNowPlaying,
    getTmdbPopular,
    getTmdbSimilar,
    getTmdbTrailers,
    postTmdbTrailers,
    getTmdbUpcoming,
    getTmdbVideos,
    importTrendingMovies,
    searchTmdbMovies,
    syncNowPlayingShowsAdmin,
} from '../controllers/showController.js';
import { z } from 'zod';
import { protectAdmin } from '../middleware/auth.js';
import { movieId, positiveInteger, validate } from '../middleware/validate.js';
import { limitPerIp, limitPerUser } from '../services/rateLimitService.js';
import { MAX_TRAILER_MOVIES } from '../services/tmdbTrailerService.js';
const showRouter = express.Router();

// Every search misses the cache for a new query and costs a TMDB call.
const limitSearch = limitPerIp('movie-search', { limit: 30, windowSeconds: 60 });
const limitAdminWrites = limitPerUser('admin-write', { limit: 20, windowSeconds: 60 });
const limitTrailerBatches = limitPerIp('movie-trailers', { limit: 60, windowSeconds: 60 });

export const addShowSchema = {
    body: z.strictObject({
        movieId,
        showPrice: z.union([z.number(), z.string().regex(/^\d+(?:\.\d{1,2})?$/)])
            .pipe(z.coerce.number().positive().max(1000)),
        showInput: z.array(z.strictObject({
            date: z.iso.date(),
            times: z.array(z.iso.time({ precision: -1 })).min(1).max(24),
            hall: z.string().trim().max(50).optional(),
        })).min(1).max(31),
    }),
};
export const movieIdParam = { params: z.object({ movieId }) };
const page = positiveInteger(500).optional();
const limit = positiveInteger(20).optional();
export const moviePageQuery = { query: z.strictObject({ page }) };
export const searchQuery = { query: z.strictObject({ page, query: z.string().trim().min(2).max(100) }) };
const homeQuery = { query: z.strictObject({ limit, region: z.string().regex(/^[a-z]{2}$/i).optional() }) };
const limitQuery = { query: z.strictObject({ limit }) };
const imageQuery = { query: z.strictObject({
    path: z.string().min(1).max(512),
    size: z.string().min(1).max(8).optional(),
}) };
const trailerBatch = { body: z.strictObject({ movieIds: z.array(movieId).min(1).max(MAX_TRAILER_MOVIES) }) };

showRouter.get('/now-playing',protectAdmin,getNowPlayingMovies)
// Writes movies to the database, so it is a POST: a GET must never change data.
showRouter.post('/import-trending', protectAdmin, limitAdminWrites, importTrendingMovies)
showRouter.post('/add', protectAdmin, limitAdminWrites, validate(addShowSchema), addShow)
showRouter.post('/sync-now-playing', protectAdmin, limitAdminWrites, syncNowPlayingShowsAdmin)
showRouter.get('/hero', getHomeHero)
showRouter.get('/all',getShows)
showRouter.get('/cinemas',getCinemas)
showRouter.get('/tmdb/popular', validate(moviePageQuery), getTmdbPopular)
showRouter.get('/tmdb/upcoming', validate(moviePageQuery), getTmdbUpcoming)
showRouter.get('/tmdb/now-playing', validate(moviePageQuery), getTmdbNowPlaying)
showRouter.get('/tmdb/home-now-showing', validate(homeQuery), getTmdbHomeNowShowing)
showRouter.get('/tmdb/image', validate(imageQuery), getTmdbImage)
showRouter.get('/tmdb/trailers', validate(limitQuery), getTmdbTrailers)
showRouter.post('/tmdb/trailers', limitTrailerBatches, validate(trailerBatch), postTmdbTrailers)
showRouter.get('/tmdb/search', limitSearch, validate(searchQuery), searchTmdbMovies)
showRouter.get('/tmdb/movie/:movieId/videos', validate(movieIdParam), getTmdbVideos)
showRouter.get('/tmdb/movie/:movieId/similar', validate({ ...movieIdParam, ...limitQuery }), getTmdbSimilar)
showRouter.get('/tmdb/movie/:movieId', validate(movieIdParam), getTmdbMovie)
// The ID ends up in a TMDB URL path when the movie is not stored yet.
showRouter.get('/:movieId', validate(movieIdParam), getShow)

export default showRouter;
