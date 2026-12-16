import mongoose from 'mongoose';
import Movie from '../models/Movie.js';
import Show from '../models/Show.js';
import { AppError, ErrorCode } from '../core/errors.js';
import { invalidateMovieCatalog } from './cacheInvalidationService.js';
import { fetchMovieFromTmdb } from './movieService.js';

export const SHOWTIME_TIME_ZONE = 'Asia/Ho_Chi_Minh';
export const SHOWTIME_UTC_OFFSET = '+07:00';

// Lists and bookings share this rule: a show that cannot be booked yet must not
// be listed, or the visitor picks a time and gets a 404.
export const BOOKING_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const bookableShows = (now = new Date()) => ({
    bookingOpen: true,
    showDateTime: { $gt: now, $lt: new Date(now.getTime() + BOOKING_WINDOW_MS) },
    hall: { $ne: 'Virtual Hall' },
});

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

const dateFormatter = new Intl.DateTimeFormat('en-US', {
    timeZone: SHOWTIME_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
});

export const getShowtimeDateKey = (value) => {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) throw new RangeError('Invalid showtime date.');

    const parts = Object.fromEntries(
        dateFormatter
            .formatToParts(date)
            .filter((part) => part.type !== 'literal')
            .map((part) => [part.type, part.value]),
    );
    return `${parts.year}-${parts.month}-${parts.day}`;
};

export const parseCinemaShowDateTime = (date, time) => {
    const dateValue = String(date || '').trim();
    const timeValue = String(time || '').trim();
    if (!DATE_PATTERN.test(dateValue) || !TIME_PATTERN.test(timeValue)) {
        throw new RangeError('Show date and time must use YYYY-MM-DD and HH:mm.');
    }

    const showDateTime = new Date(`${dateValue}T${timeValue}:00${SHOWTIME_UTC_OFFSET}`);
    if (Number.isNaN(showDateTime.getTime()) || getShowtimeDateKey(showDateTime) !== dateValue) {
        throw new RangeError('Invalid show date and time.');
    }
    return showDateTime;
};

export const createShowtimes = async ({ movieId, showInput, showPrice }) => {
    // Validate the entire batch before a provider call or the first write.
    const shows = showInput.flatMap(({ date, times, hall = '' }) => times.map((time) => ({
        movie: movieId,
        showDateTime: parseCinemaShowDateTime(date, time),
        showPrice,
        hall,
    })));
    const unique = new Set(shows.map((show) => show.showDateTime.getTime() + ':' + show.hall));
    if (!shows.length || unique.size !== shows.length) {
        throw new AppError(400, ErrorCode.VALIDATION_ERROR, 'Provide one or more distinct showtimes.');
    }
    // A past show would report success but never appear in any list.
    if (shows.some((show) => show.showDateTime <= new Date())) {
        throw new AppError(400, ErrorCode.VALIDATION_ERROR, 'Showtimes must be in the future (Vietnam time).');
    }
    const movie = await Movie.exists({ _id: movieId }) ? null : await fetchMovieFromTmdb(movieId);
    // A duplicate in the middle must not leave a partially inserted schedule.
    await mongoose.connection.transaction(async (session) => {
        if (movie) await Movie.updateOne(
            { _id: movieId },
            { $setOnInsert: movie },
            { upsert: true, session },
        );
        await Show.insertMany(shows, { session });
    });
    await invalidateMovieCatalog(movieId);
};

export const groupPersistedShowtimes = (shows = []) => {
    const grouped = {};
    const sortedShows = [...shows].sort(
        (left, right) => new Date(left.showDateTime).getTime() - new Date(right.showDateTime).getTime(),
    );

    for (const show of sortedShows) {
        const showDateTime = new Date(show.showDateTime);
        if (Number.isNaN(showDateTime.getTime())) continue;
        const dateKey = getShowtimeDateKey(showDateTime);
        if (!grouped[dateKey]) grouped[dateKey] = [];
        grouped[dateKey].push({
            showId: String(show._id),
            time: showDateTime.toISOString(),
            price: Number(show.showPrice),
            hall: String(show.hall || 'Standard Hall'),
            isVirtual: false,
        });
    }

    return grouped;
};
