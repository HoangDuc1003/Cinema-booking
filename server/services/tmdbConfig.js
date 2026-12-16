// Shared by the now-showing list, the Hero and the showtime sync. Kept in its own
// module so those services can import each other's data without an import cycle.
export const TMDB_REGION = 'VN';
// All movie text on the site is English, whatever country the viewer is in.
export const TMDB_LANGUAGE = 'en-US';

// TMDB calls use a fixed HTTPS origin. Keep credentials and image requests on it.
export const tmdbRequestOptions = (fallbackMs = 5000, rawTimeout = process.env.TMDB_TIMEOUT_MS) => {
    const configured = Number(rawTimeout);
    const timeout = Number.isInteger(configured) && configured > 0 && configured <= 30_000
        ? configured : fallbackMs;
    return {
        maxRedirects: 0,
        maxContentLength: 5 * 1024 * 1024,
        timeout,
        signal: AbortSignal.timeout(timeout),
    };
};

// TMDB list endpoints return genre IDs only. The movie genre list is fixed, so a
// static table saves a request per poster.
export const TMDB_MOVIE_GENRES = Object.freeze({
    12: 'Adventure',
    14: 'Fantasy',
    16: 'Animation',
    18: 'Drama',
    27: 'Horror',
    28: 'Action',
    35: 'Comedy',
    36: 'History',
    37: 'Western',
    53: 'Thriller',
    80: 'Crime',
    99: 'Documentary',
    878: 'Science Fiction',
    9648: 'Mystery',
    10402: 'Music',
    10749: 'Romance',
    10751: 'Family',
    10752: 'War',
    10770: 'TV Movie',
});
