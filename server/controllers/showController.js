import Movie from '../models/Movie.js';
import Show from '../models/Show.js';
import { importTrendingMoviesLogic, fetchMovieFromTmdb, PUBLIC_MOVIE_SELECT, toPublicMovie } from '../services/movieService.js';
import { getJson, rememberJson, setJson } from '../services/cacheService.js';
import { AppError } from '../core/errors.js';
import { logFailure } from '../core/logger.js';
import { sendSuccess, sendFailure as sendApiFailure } from '../core/response.js';
import { redisKeys, redisTtl } from '../services/redisKeys.js';
import { createHeroEtag, getPublicHomeHero, matchesHeroEtag } from '../services/heroService.js';
import {
    createHomeNowShowingEtag,
    getPublicHomeNowShowing,
} from '../services/homeNowShowingService.js';
import { fetchTmdbImage } from '../services/tmdbImageService.js';
import { fetchTmdbJson } from '../services/tmdbService.js';
import {
    getTmdbTrailersBatch,
    MAX_TRAILER_MOVIES,
    normalizeTrailerMovieIds,
} from '../services/tmdbTrailerService.js';
import { calculateCurrentSlot, getPublicHomePayload } from '../services/catalogRefreshService.js';
import { bookableShows, groupPersistedShowtimes, createShowtimes } from '../services/showtimeService.js';
import { isScheduledMovie } from '../services/scheduleMovieService.js';
import { requestIdFor } from '../middleware/requestContext.js';
import {
    ensureScheduledShowtimes,
    getBookableNowShowingMovies,
    isGeneratedScheduleKey,
    isShowtimeGenerationEnabled,
    SCHEDULE_DAYS,
    SHOWS_PER_DAY,
    TMDB_LANGUAGE,
    TMDB_REGION,
    syncNowPlayingShows,
} from '../services/nowPlayingShowSyncService.js';

const setCacheHeader = (res, cache) => res.set('X-Cache', cache);
const HOME_BROWSER_CACHE_CONTROL = 'public, max-age=60, stale-if-error=86400';
const HOME_CDN_CACHE_CONTROL = 's-maxage=300, stale-while-revalidate=43200, stale-if-error=86400';

const setTimingHeader = (res, timing = {}) => {
    const entries = [
        ['db', timing.dbConnectMs],
        ['indexes', timing.indexVerificationMs],
        ['redis', timing.redisMs],
        ['catalog', timing.catalogMs],
        ['total', timing.totalMs],
    ].filter(([, value]) => Number.isFinite(value));
    if (entries.length) res.set('Server-Timing', entries.map(([name, value]) => `${name};dur=${Number(value).toFixed(2)}`).join(', '));
};

const parsePage = (value) => Math.min(Math.max(Number.parseInt(value, 10) || 1, 1), 500);
const validMovieId = (value) => /^\d+$/.test(String(value));
const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const toTmdbMovie = (movie) => ({
    ...toPublicMovie(movie),
    id: movie.id || movie._id,
    credits: movie.credits || { cast: movie.casts || [] },
});

const loadDatabaseMovies = async ({ query = null, limit = 20 } = {}) => {
    const filter = query ? { title: { $regex: escapeRegex(query), $options: 'i' } } : {};
    const movies = await Movie.find(filter).select(PUBLIC_MOVIE_SELECT).sort({ updatedAt: -1 }).limit(limit).lean();
    return { page: 1, total_pages: 1, total_results: movies.length, results: movies.map(toTmdbMovie) };
};

const isUnknownToTmdb = (error) => error?.response?.status === 404;

const withMovieFallback = async (label, remoteLoader, fallbackLoader = () => loadDatabaseMovies()) => {
    try {
        return await remoteLoader();
    } catch (error) {
        logFailure(label + '-tmdb-fallback', error);
        return fallbackLoader(error);
    }
};

const sendTmdbResponse = async (res, key, ttl, loader) => {
    const result = await rememberJson(key, ttl, loader);
    return setCacheHeader(res, result.cache).json({ success: true, data: result.value });
};

export const getTmdbPopular = async (req, res) => {
    try {
        const page = parsePage((req.validatedQuery || req.query).page);
        return await sendTmdbResponse(
            res,
            redisKeys.tmdbPopular(page),
            redisTtl.movies,
            () => withMovieFallback(
                'getTmdbPopular',
                () => fetchTmdbJson('/movie/popular', { language: 'en-US', include_adult: false, page }),
            ),
        );
    } catch (error) {
        logFailure('getTmdbPopular', error, req);
        return res.status(502).json({ success: false, message: 'Unable to load popular movies.' });
    }
};
// Movie text is English for every viewer, so one cached copy serves everyone.
const HOME_VARY = 'Origin';

export const createGetHomeHeroHandler = ({
    loadHero = getPublicHomeHero,
    makeEtag = createHeroEtag,
    etagMatches = matchesHeroEtag,
} = {}) => async (req, res) => {
    try {
        const payload = await loadHero();
        const etag = makeEtag(payload);
        res.set('ETag', etag);
        // One line-up for everyone, so the CDN may hold it. Stale serving is kept
        // short so the 12-hour rotation is not masked for long.
        res.set('Cache-Control', 'public, max-age=60, s-maxage=300, stale-while-revalidate=600');
        res.set('Vary', HOME_VARY);
        res.set('Content-Language', TMDB_LANGUAGE);
        setCacheHeader(res, payload.cache);
        if (etagMatches(req.get('if-none-match'), etag)) {
            return res.status(304).end();
        }
        return res.json({
            success: true,
            version: payload.version,
            batchId: payload.batchId,
            batchKey: payload.batchKey,
            generatedAt: payload.generatedAt,
            nextRefreshAt: payload.nextRefreshAt,
            timezone: payload.timezone,
            settings: payload.settings,
            movies: payload.movies,
            rotation: payload.rotation,
            meta: payload.meta,
            cache: payload.cache,
        });
    } catch (error) {
        logFailure('getHomeHero', error, req);
        return res.status(500).json({ success: false, message: 'Unable to load home hero.' });
    }
};

export const createGetHomeNowShowingHandler = ({
    loadHome = getPublicHomeNowShowing,
    makeEtag = createHomeNowShowingEtag,
    etagMatches = matchesHeroEtag,
} = {}) => async (req, res) => {
    const requestId = requestIdFor(req);
    const startedAt = performance.now();
    res.set('X-Request-Id', requestId);

    try {
        const result = await loadHome({
            limit: (req.validatedQuery || req.query).limit,
            region: (req.validatedQuery || req.query).region,
        });
        const value = result?.value;
        const timing = {
            ...(req.nitroTiming || {}),
            ...(result?.timing || {}),
            totalMs: performance.now() - startedAt,
        };

        if (!Array.isArray(value?.results) || !value.results.length) {
            res.set('Cache-Control', 'private, no-store');
            setTimingHeader(res, timing);
            console.warn(JSON.stringify({
                event: 'home-now-showing-unavailable',
            requestId,
            totalMs: Number(timing.totalMs.toFixed(2)),
            dbConnectionState: timing.dbConnectionState,
            source: value?.meta?.source || 'empty',
                cache: 'bypass',
            }));
            return res.status(503).json({
                success: false,
                code: 'NOW_SHOWING_UNAVAILABLE',
                requestId,
                message: 'Home now-showing movies are temporarily unavailable.',
            });
        }

        const etag = makeEtag(value);
        const catalog = value.meta?.catalog || {};
        res.set('ETag', etag);
        res.set('Cache-Control', HOME_BROWSER_CACHE_CONTROL);
        res.set('Vercel-CDN-Cache-Control', HOME_CDN_CACHE_CONTROL);
        res.set('Vary', HOME_VARY);
        res.set('Content-Language', TMDB_LANGUAGE);
        setCacheHeader(res, result.cache || 'bypass');
        res.set('X-Data-Source', value.meta?.source || 'unknown');
        res.set('X-Catalog-Version', String(catalog.version ?? ''));
        res.set('X-Catalog-Slot', String(catalog.slot ?? ''));
        setTimingHeader(res, timing);

        if (etagMatches(req.get?.('if-none-match'), etag)) {
            console.info(JSON.stringify({
                event: 'home-now-showing',
                requestId,
                totalMs: Number(timing.totalMs.toFixed(2)),
                source: value.meta?.source || 'unknown',
                cache: result.cache || 'bypass',
                status: 304,
            }));
            return res.status(304).end();
        }

        console.info(JSON.stringify({
            event: 'home-now-showing',
            requestId,
            totalMs: Number(timing.totalMs.toFixed(2)),
            dbConnectMs: timing.dbConnectMs,
            indexVerificationMs: timing.indexVerificationMs,
            dbConnectionState: timing.dbConnectionState,
            redisMs: timing.redisMs,
            catalogMs: timing.catalogMs,
            source: value.meta?.source || 'unknown',
            cache: result.cache || 'bypass',
            status: 200,
        }));
        return res.json({ success: true, data: value });
    } catch (error) {
        const timing = { ...(req.nitroTiming || {}), totalMs: performance.now() - startedAt };
        res.set('Cache-Control', 'private, no-store');
        setTimingHeader(res, timing);
        console.error(JSON.stringify({
            event: 'home-now-showing-error',
            requestId,
            totalMs: Number(timing.totalMs.toFixed(2)),
            dbConnectionState: timing.dbConnectionState,
            errorCode: error?.code || error?.name || 'UNKNOWN',
        }));
        const unavailableCodes = new Set([
            'DATABASE_UNAVAILABLE',
            'DATABASE_INDEX_UNAVAILABLE',
            'TMDB_UNAVAILABLE',
            'TMDB_EMPTY_RESPONSE',
            'INVALID_CONFIGURATION',
        ]);
        const code = unavailableCodes.has(error?.code)
            ? (String(error.code).startsWith('DATABASE') ? 'DATABASE_UNAVAILABLE' : 'TMDB_UNAVAILABLE')
            : 'INTERNAL_ERROR';
        return res.status(code === 'INTERNAL_ERROR' ? 500 : 503).json({
            success: false,
            code,
            requestId,
            message: code === 'TMDB_UNAVAILABLE'
                ? 'Current theatrical releases are temporarily unavailable.'
                : code === 'DATABASE_UNAVAILABLE'
                    ? 'Database temporarily unavailable. Please retry.'
                : 'Unable to load home now-showing movies.',
        });
    }
};

export const getTmdbHomeNowShowing = createGetHomeNowShowingHandler();

export const syncNowPlayingShowsAdmin = async (req, res) => {
    try {
        const result = await syncNowPlayingShows({ requestedBy: req.auth?.()?.userId || 'admin' });
        if (!result.success && result.skipped) {
            return res.status(503).json({
                success: false,
                code: result.code || 'SCHEDULE_EMPTY',
                message: 'Neither the Hero nor Now Showing had movies to schedule. Existing schedules were preserved.',
                summary: result,
            });
        }
        return res.json({ success: true, summary: result });
    } catch (error) {
        const status = error?.statusCode === 409 ? 409 : 503;
        return res.status(status).json({
            success: false,
            code: error?.code || 'TMDB_UNAVAILABLE',
            message: status === 409 ? 'A now-playing sync is already running.' : 'Now-playing sync failed. Existing schedules were preserved.',
        });
    }
};

export const getTmdbImage = async (req, res) => {
    try {
        const image = await fetchTmdbImage({
            path: (req.validatedQuery || req.query).path,
            size: (req.validatedQuery || req.query).size,
        });
        return res
            .set('Content-Type', image.contentType)
            .set('Cache-Control', 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=2592000')
            .set('Content-Length', String(image.body.length))
            .send(image.body);
    } catch (error) {
        const status = error.status === 400 ? 400 : 502;
        logFailure('getTmdbImage', error, req);
        return res.status(status).json({
            success: false,
            message: status === 400 ? 'Invalid image request.' : 'Unable to load movie image.',
        });
    }
};

export const getTmdbUpcoming = async (req, res) => {
    try {
        const page = parsePage((req.validatedQuery || req.query).page);
        return await sendTmdbResponse(
            res,
            redisKeys.tmdbUpcoming(page),
            redisTtl.movies,
            () => withMovieFallback(
                'getTmdbUpcoming',
                () => fetchTmdbJson('/movie/upcoming', { language: 'en-US', page }),
            ),
        );
    } catch (error) {
        logFailure('getTmdbUpcoming', error, req);
        return res.status(502).json({ success: false, message: 'Unable to load upcoming movies.' });
    }
};

export const getTmdbNowPlaying = async (req, res) => {
    try {
        const page = parsePage((req.validatedQuery || req.query).page);
        return await sendTmdbResponse(
            res,
            redisKeys.tmdbNowPlaying(page),
            redisTtl.movies,
            () => withMovieFallback(
                'getTmdbNowPlaying',
                () => fetchTmdbJson('/movie/now_playing', { region: TMDB_REGION, language: TMDB_LANGUAGE, page }),
            ),
        );
    } catch (error) {
        logFailure('getTmdbNowPlaying', error, req);
        return res.status(502).json({ success: false, message: 'Unable to load now-playing movies.' });
    }
};

export const getTmdbMovie = async (req, res) => {
    try {
        const movieId = String(req.params.movieId || '');
        if (!validMovieId(movieId)) return res.status(400).json({ success: false, message: 'Invalid movie ID.' });
        return await sendTmdbResponse(
            res,
            redisKeys.tmdbMovie(movieId),
            redisTtl.movie,
            () => withMovieFallback(
                'getTmdbMovie',
                () => fetchTmdbJson(`/movie/${movieId}`, { language: 'en-US', append_to_response: 'credits' }),
                async (tmdbError) => {
                    const movie = await Movie.findById(movieId).select(PUBLIC_MOVIE_SELECT).lean();
                    if (!movie) throw tmdbError;
                    return toTmdbMovie(movie);
                },
            ),
        );
    } catch (error) {
        if (isUnknownToTmdb(error)) return res.status(404).json({ success: false, message: 'Movie not found.' });
        logFailure('getTmdbMovie', error, req);
        return res.status(502).json({ success: false, message: 'Unable to load movie details.' });
    }
};

export const createGetTmdbVideosHandler = ({
    fetchJson = fetchTmdbJson,
    sendResponse = sendTmdbResponse,
    videosKey = redisKeys.tmdbVideos,
    ttl = redisTtl.movie,
} = {}) => async (req, res) => {
    try {
        const movieId = String(req.params.movieId || '');
        if (!validMovieId(movieId)) return res.status(400).json({ success: false, message: 'Invalid movie ID.' });
        return await sendResponse(
            res,
            videosKey(movieId),
            ttl,
            () => fetchJson(`/movie/${movieId}/videos`, { language: 'en-US' }),
        );
    } catch (error) {
        logFailure('getTmdbVideos', error, req);
        return res.status(502).json({ success: false, message: 'Unable to load movie videos.' });
    }
};

export const getTmdbVideos = createGetTmdbVideosHandler();

export const createGetTmdbTrailersBatchHandler = ({
    loadTrailers = getTmdbTrailersBatch,
} = {}) => async (req, res) => {
    const requestedIds = req.body?.movieIds;
    if (!Array.isArray(requestedIds) || requestedIds.length === 0 || requestedIds.length > MAX_TRAILER_MOVIES) {
        return res.status(400).json({
            success: false,
            message: `movieIds must contain between 1 and ${MAX_TRAILER_MOVIES} TMDB IDs.`,
        });
    }
    const movieIds = normalizeTrailerMovieIds(requestedIds);
    if (!movieIds.length || movieIds.length !== new Set(requestedIds.map((id) => String(id).trim())).size) {
        return res.status(400).json({
            success: false,
            message: 'movieIds must contain numeric TMDB IDs.',
        });
    }

    try {
        const data = await loadTrailers({ movieIds });
        return res.json({ success: true, data });
    } catch (error) {
        console.error('[getTmdbTrailersBatch]', error?.code || error?.name || 'UNKNOWN');
        return res.status(502).json({
            success: false,
            message: 'Unable to load movie trailers.',
        });
    }
};

export const postTmdbTrailers = createGetTmdbTrailersBatchHandler();

const loadBookableMovieIds = async () => Show.distinct('movie', bookableShows());

const loadSimilarMovieFallback = async (movieId, limit = 20) => {
    const currentMovie = await Movie.findById(movieId).select(PUBLIC_MOVIE_SELECT).lean();
    const genreIds = (currentMovie?.genres || [])
        .map((genre) => genre?.id)
        .filter(Number.isFinite);
    const baseFilter = {
        _id: { $ne: movieId },
        poster_path: { $nin: [null, ''] },
    };
    const genreFilter = genreIds.length
        ? { ...baseFilter, 'genres.id': { $in: genreIds } }
        : baseFilter;
    let movies = await Movie.find(genreFilter).select(PUBLIC_MOVIE_SELECT).sort({ vote_average: -1, updatedAt: -1 }).limit(limit).lean();
    if (!movies.length && genreIds.length) {
        movies = await Movie.find(baseFilter).select(PUBLIC_MOVIE_SELECT).sort({ vote_average: -1, updatedAt: -1 }).limit(limit).lean();
    }
    return {
        page: 1,
        total_pages: 1,
        total_results: movies.length,
        results: movies.map(toTmdbMovie),
    };
};

export const normalizeSimilarMovieResults = ({
    results = [],
    movieId,
    bookableMovieIds = [],
    limit = 4,
}) => {
    const currentMovieId = String(movieId);
    const bookableIds = new Set(bookableMovieIds.map(String));
    const seen = new Set([currentMovieId]);

    return results
        .map((movie, index) => ({ movie, index }))
        .filter(({ movie }) => {
            const id = String(movie?.id || movie?._id || '');
            if (!/^\d+$/.test(id) || seen.has(id) || movie?.adult === true) return false;
            if (!movie?.poster_path && !movie?.backdrop_path) return false;
            seen.add(id);
            return true;
        })
        .map(({ movie, index }) => {
            const id = String(movie.id || movie._id);
            return {
                ...movie,
                id: Number(id),
                _id: id,
                hasShowtimes: bookableIds.has(id),
                __sourceIndex: index,
            };
        })
        .sort((left, right) => (
            Number(right.hasShowtimes) - Number(left.hasShowtimes)
            || left.__sourceIndex - right.__sourceIndex
        ))
        .slice(0, limit)
        .map(({ __sourceIndex, ...movie }) => movie);
};

export const createGetTmdbSimilarHandler = ({
    fetchJson = fetchTmdbJson,
    sendResponse = sendTmdbResponse,
    similarKey = redisKeys.tmdbSimilar,
    ttl = redisTtl.movies,
    loadBookableIds = loadBookableMovieIds,
    loadFallback = loadSimilarMovieFallback,
} = {}) => async (req, res) => {
    try {
        const movieId = String(req.params.movieId || '');
        if (!validMovieId(movieId)) {
            return res.status(400).json({ success: false, message: 'Invalid movie ID.' });
        }
        const limit = Math.min(Math.max(Number.parseInt((req.validatedQuery || req.query).limit, 10) || 4, 1), 20);
        return await sendResponse(
            res,
            similarKey(movieId, limit),
            ttl,
            async () => {
                const [payload, bookableMovieIds] = await Promise.all([
                    withMovieFallback(
                        'getTmdbSimilar',
                        () => fetchJson(`/movie/${movieId}/similar`, {
                            language: 'en-US',
                            include_adult: false,
                            page: 1,
                        }),
                        () => loadFallback(movieId, 20),
                    ),
                    loadBookableIds(),
                ]);
                const results = normalizeSimilarMovieResults({
                    results: payload?.results,
                    movieId,
                    bookableMovieIds,
                    limit,
                });
                return {
                    page: 1,
                    total_pages: 1,
                    total_results: results.length,
                    results,
                };
            },
        );
    } catch (error) {
        logFailure('getTmdbSimilar', error, req);
        return res.status(502).json({ success: false, message: 'Unable to load similar movies.' });
    }
};

export const getHomeHero = createGetHomeHeroHandler();

export const getTmdbSimilar = createGetTmdbSimilarHandler();

export const searchTmdbMovies = async (req, res) => {
    try {
        const query = String((req.validatedQuery || req.query).query || '').trim().slice(0, 100);
        if (query.length < 2) return res.status(400).json({ success: false, message: 'Search query is too short.' });
        const page = parsePage((req.validatedQuery || req.query).page);
        return await sendTmdbResponse(
            res,
            redisKeys.tmdbSearch(query, page),
            redisTtl.showtimes,
            () => withMovieFallback(
                'searchTmdbMovies',
                () => fetchTmdbJson('/search/movie', { query, language: 'en-US', include_adult: false, page }),
                () => loadDatabaseMovies({ query }),
            ),
        );
    } catch (error) {
        logFailure('searchTmdbMovies', error, req);
        return res.status(502).json({ success: false, message: 'Unable to search movies.' });
    }
};

export const getTmdbTrailers = async (req, res) => {
    try {
        const limit = Math.min(Math.max(Number.parseInt((req.validatedQuery || req.query).limit, 10) || 10, 1), 20);
        let payload;
        try {
            payload = await getPublicHomePayload(limit, 'US', new Date());
        } catch {
            const movies = await Movie.find({ poster_path: { $nin: [null, ''] } })
                .select(PUBLIC_MOVIE_SELECT)
                .sort({ updatedAt: -1 })
                .limit(limit)
                .lean();
            payload = { nowShowing: movies, popular: [], recommended: [], meta: null };
        }
        const candidates = [
            ...(payload.nowShowing || []),
            ...(payload.popular || []),
            ...(payload.recommended || []),
        ].slice(0, limit).map((movie) => ({
            id: movie.id || movie._id,
            _id: movie._id || movie.id,
            title: movie.title,
            overview: movie.overview,
            release_date: movie.release_date,
            vote_average: movie.vote_average,
            poster_path: movie.poster_path?.startsWith('http') ? movie.poster_path : (movie.poster_path ? `https://image.tmdb.org/t/p/w500${movie.poster_path}` : null),
            backdrop_path: movie.backdrop_path?.startsWith('http') ? movie.backdrop_path : (movie.backdrop_path ? `https://image.tmdb.org/t/p/w780${movie.backdrop_path}` : null),
            qualityLabel: 'HD',
        }));
        const batchId = payload.meta?.batchId || 'fallback';
        const slot = payload.meta?.slot ?? calculateCurrentSlot(new Date());
        return await sendTmdbResponse(
            res,
            redisKeys.tmdbTrailers(batchId, slot, limit),
            redisTtl.movies,
            async () => candidates,
        );
    } catch (error) {
        logFailure('getTmdbTrailers', error, req);
        return res.status(500).json({ success: false, message: 'Unable to load trailers.' });
    }
};

export const getNowPlayingMovies = async (req, res) => {
    try {
        const result = await rememberJson(redisKeys.nowPlayingMovies(), redisTtl.movies, async () => {
            const data = await fetchTmdbJson('/movie/now_playing');
            return data.results;
        });
        setCacheHeader(res, result.cache).json({ success: true, movies: result.value });
    } catch (error) {
        logFailure('getNowPlayingMovies', error, req);
        return res.status(500).json({ success: false, message: 'Unable to load movies.' });
    }
};

export const addShow = async (req, res) => {
    try {
        await createShowtimes(req.body);
        return sendSuccess(res, 201, { message: 'Show added successfully.' });
    } catch (error) {
        if (error instanceof AppError) return sendApiFailure(res, error.statusCode, { code: error.code, message: error.message });
        if (error instanceof RangeError) return sendApiFailure(res, 400, { message: 'Invalid show date or time.' });
        if (error?.code === 11000) return sendApiFailure(res, 409, { message: 'One or more showtimes already exist.' });
        logFailure('add-show-failed', error, req);
        return sendApiFailure(res, error.isAxiosError ? 502 : 500, { message: 'Unable to add shows.' });
    }
};

export const importTrendingMovies = async (req, res) => {
    try {
        const result = await importTrendingMoviesLogic();
        return res.json({ success: true, message: `Successfully imported ${result.count} movies.` });
    } catch (error) {
        logFailure('importTrendingMovies', error, req);
        return res.status(500).json({ success: false, message: 'Unable to import movies.' });
    }
};

export const getShows = async (req, res) => {
    try {
        const result = await rememberJson(
            redisKeys.bookableNowShowing(TMDB_REGION, SCHEDULE_DAYS),
            redisTtl.movies,
            () => getBookableNowShowingMovies({
                region: TMDB_REGION,
                days: SCHEDULE_DAYS,
                limit: 20,
            }),
        );

        setCacheHeader(res, result.cache).json({ success: true, shows: result.value.map(toPublicMovie) });
    } catch (error) {
        logFailure('getShows', error, req);
        return res.status(500).json({ success: false, message: 'Unable to load shows.' });
    }
};

export const getCinemas = async (req, res) => {
    try {
        const result = await rememberJson(redisKeys.cinemas(), redisTtl.cinemas, async () => {
            const halls = await Show.distinct('hall', bookableShows());
            return [...new Set(halls.map((hall) => hall || 'Standard Hall'))].sort();
        });
        setCacheHeader(res, result.cache);
        return sendSuccess(res, 200, { cinemas: result.value });
    } catch (error) {
        logFailure('getCinemas', error, req);
        return sendApiFailure(res, 500, { message: 'Unable to load cinemas.' });
    }
};

const readOpenShows = (movieId) => Show.find({ movie: movieId, ...bookableShows() })
    .select('showDateTime showPrice hall scheduleKey').sort({ showDateTime: 1, _id: 1 }).lean();

// Today and the last day of the booking window may be partial; the days between are whole.
const isFullSchedule = (shows) => Object.values(groupPersistedShowtimes(shows))
    .filter((day) => day.length >= SHOWS_PER_DAY).length >= SCHEDULE_DAYS - 1;

// The scheduled job is the main writer. This fallback keeps a Hero or Now Showing
// movie bookable when the job is not configured, has not run since a deploy, or the
// line-up changed after it. It only ever materializes the same deterministic shows
// for featured movies, so repeated or hostile GETs cannot create anything else.
const topUpSchedule = async (movieId, shows) => {
    if (!isShowtimeGenerationEnabled()
        || isFullSchedule(shows)
        // An admin's own shows are the schedule.
        || shows.some((show) => !isGeneratedScheduleKey(show.scheduleKey))) return shows;
    try {
        if (!await isScheduledMovie(movieId)) return shows;
        await ensureScheduledShowtimes({ movieId });
    } catch (error) {
        // Whatever is already stored is still served.
        logFailure('scheduled-showtimes-failed', error);
    }
    return readOpenShows(movieId);
};

export const getShow = async (req, res) => {
    try {
        const movieId = String(req.params.movieId || '');
        if (!movieId || movieId === 'undefined') {
            return res.status(400).json({ success: false, message: 'Invalid movie ID.' });
        }

        const loadShowtimes = async () => {
            const [shows, cachedMovie] = await Promise.all([
                readOpenShows(movieId).then((stored) => topUpSchedule(movieId, stored)),
                getJson(redisKeys.movie(movieId)),
            ]);
            const databaseMovie = cachedMovie ? null : await Movie.findById(movieId).select(PUBLIC_MOVIE_SELECT).lean();
            const movie = toPublicMovie(cachedMovie || databaseMovie || await fetchMovieFromTmdb(movieId));
            await setJson(redisKeys.movie(movieId), movie, redisTtl.movie);
            return {
                movie,
                dateTime: groupPersistedShowtimes(shows),
                simulated: shows.some((show) => isGeneratedScheduleKey(show.scheduleKey)),
            };
        };

        const result = await rememberJson(redisKeys.showtimes(movieId), redisTtl.showtimes, loadShowtimes);
        const { movie, dateTime, simulated } = result.value;
        setCacheHeader(res, result.cache).json({ success: true, movie: toPublicMovie(movie), dateTime, simulated });
    } catch (error) {
        if (isUnknownToTmdb(error)) return res.status(404).json({ success: false, message: 'Movie not found.' });
        logFailure('getShow', error, req);
        return res.status(500).json({ success: false, message: 'Unable to load showtimes.' });
    }
};

export default {
    getNowPlayingMovies,
    addShow,
    importTrendingMovies,
    getShows,
    getCinemas,
    getShow,
    getTmdbSimilar,
    getHomeHero
};
