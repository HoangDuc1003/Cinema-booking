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
import { movieId, validate } from '../middleware/validate.js';
import { limitPerIp, limitPerUser } from '../services/rateLimitService.js';
const showRouter = express.Router();

// Every search misses the cache for a new query and costs a TMDB call.
const limitSearch = limitPerIp('movie-search', { limit: 30, windowSeconds: 60 });
const limitAdminWrites = limitPerUser('admin-write', { limit: 20, windowSeconds: 60 });

const addShowSchema = {
    body: z.object({
        movieId,
        showPrice: z.coerce.number().positive().max(1000),
        // Dates and times are parsed strictly by parseCinemaShowDateTime.
        showInput: z.array(z.object({
            date: z.string().max(10),
            times: z.array(z.string().max(5)).max(24),
            hall: z.string().trim().max(50).optional(),
        })).min(1).max(31),
    }),
};
const movieIdParam = { params: z.object({ movieId }) };

showRouter.get('/now-playing',protectAdmin,getNowPlayingMovies)
// Writes movies to the database, so it is a POST: a GET must never change data.
showRouter.post('/import-trending', protectAdmin, limitAdminWrites, importTrendingMovies)
showRouter.post('/add', protectAdmin, limitAdminWrites, validate(addShowSchema), addShow)
showRouter.post('/sync-now-playing', protectAdmin, limitAdminWrites, syncNowPlayingShowsAdmin)
showRouter.get('/hero', getHomeHero)
showRouter.get('/all',getShows)
showRouter.get('/cinemas',getCinemas)
showRouter.get('/tmdb/popular', getTmdbPopular)
showRouter.get('/tmdb/upcoming', getTmdbUpcoming)
showRouter.get('/tmdb/now-playing', getTmdbNowPlaying)
showRouter.get('/tmdb/home-now-showing', getTmdbHomeNowShowing)
showRouter.get('/tmdb/image', getTmdbImage)
showRouter.get('/tmdb/trailers', getTmdbTrailers)
showRouter.post('/tmdb/trailers', postTmdbTrailers)
showRouter.get('/tmdb/search', limitSearch, searchTmdbMovies)
showRouter.get('/tmdb/movie/:movieId/videos', getTmdbVideos)
showRouter.get('/tmdb/movie/:movieId/similar', getTmdbSimilar)
showRouter.get('/tmdb/movie/:movieId', getTmdbMovie)
// The ID ends up in a TMDB URL path when the movie is not stored yet.
showRouter.get('/:movieId', validate(movieIdParam), getShow)

export default showRouter;
