import { randomUUID } from 'node:crypto';
import { pageWindow, toPagination } from '../core/pagination.js';
import { sendSuccess, sendFailure as sendApiFailure } from '../core/response.js';
import { logFailure } from '../core/logger.js';
import Booking from '../models/Booking.js';
import Show from '../models/Show.js';
import User from '../models/User.js';
import {
    getAdminHomeHero,
    randomizeHomeHero,
    updateHomeHero,
} from '../services/heroService.js';
import { inngest } from '../inngest/index.js';
import {
    failQueuedCatalogRefreshRun,
    getCatalogRefreshRun,
    queueCatalogRefreshRun,
} from '../services/catalogRefreshService.js';

export const isAdmin = async (_req, res) => {
    res.json({ success: true, isAdmin: true });
};

// Dashboard cap on upcoming shows; the list endpoints page instead.
const ADMIN_LIST_LIMIT = 500;
const ADMIN_PAGE_LIMIT = 100;
const SHOW_MOVIE_SELECT = 'title poster_path vote_average runtime release_date';
const SHOW_SELECT = 'movie showDateTime showPrice hall bookingOpen';
const BOOKING_SELECT = 'user show amount bookedSeats isPaid status holdExpiresAt createdAt';

const failAdminRequest = (res, event, error, message) => {
    // Admin responses must not carry internal failure details (server/AGENTS.md).
    logFailure(event, error);
    return sendApiFailure(res, 500, { message });
};

export const getDashboardData = async (_req, res) => {
    try {
        // Totals are aggregated in MongoDB; loading every paid booking only to
        // count and sum it grows unbounded with revenue.
        const active = { showDateTime: { $gte: new Date() }, bookingOpen: { $ne: false } };
        const [[totals], activeShows, totalActiveShows, totalUser] = await Promise.all([
            Booking.aggregate([
                { $match: { isPaid: true } },
                { $group: { _id: null, totalBookings: { $sum: 1 }, totalRevenue: { $sum: '$amount' } } },
            ]),
            Show.find(active)
                .select(SHOW_SELECT)
                .populate({ path: 'movie', select: SHOW_MOVIE_SELECT })
                .sort({ showDateTime: 1 })
                .limit(ADMIN_LIST_LIMIT)
                .lean(),
            Show.countDocuments(active),
            User.countDocuments(),
        ]);
        return res.json({
            success: true,
            dashboardData: {
                totalBookings: totals?.totalBookings || 0,
                totalRevenue: totals?.totalRevenue || 0,
                activeShows: activeShows.filter((show) => show.movie),
                totalActiveShows,
                totalUser,
            },
        });
    } catch (error) {
        return failAdminRequest(res, 'admin-dashboard-failed', error, 'Unable to load dashboard data.');
    }
};

const adminPage = (req) => req.validatedQuery || { page: 1, limit: ADMIN_PAGE_LIMIT };

export const getAllShows = async (req, res) => {
    try {
        const query = adminPage(req);
        const { skip, limit } = pageWindow(query);
        const filter = { showDateTime: { $gte: new Date() }, ...(query.movieId && { movie: query.movieId }) };
        const direction = query.sortOrder === 'desc' ? -1 : 1;
        const [shows, totalItems] = await Promise.all([Show.find(filter)
            .select(SHOW_SELECT + ' occupiedSeats')
            .populate({ path: 'movie', select: SHOW_MOVIE_SELECT })
            .sort({ showDateTime: direction, _id: direction })
            .skip(skip)
            .limit(limit)
            .lean(), Show.countDocuments(filter)]);
        // Preserve the seat keys used by the admin table, without exposing buyer IDs.
        return sendSuccess(res, 200, {
            shows: shows.filter((show) => show.movie).map(({ occupiedSeats, ...show }) => ({
                ...show,
                occupiedSeats: Object.fromEntries(Object.keys(occupiedSeats || {}).map((seat) => [seat, true])),
            })),
            pagination: toPagination(query, totalItems),
        });
    } catch (error) {
        return failAdminRequest(res, 'admin-all-shows-failed', error, 'Unable to load shows.');
    }
};

export const getAllBookings = async (req, res) => {
    try {
        const query = adminPage(req);
        const { skip, limit } = pageWindow(query);
        const filter = query.status ? { status: query.status } : {};
        const direction = query.sortOrder === 'asc' ? 1 : -1;
        const [bookings, totalItems] = await Promise.all([Booking.find(filter)
            .select(BOOKING_SELECT)
            // Only the display name is needed; populating the whole user exposes email and avatar.
            .populate({ path: 'user', select: 'name -_id' })
            .populate({
                path: 'show',
                select: 'showDateTime hall showPrice movie',
                populate: { path: 'movie', select: SHOW_MOVIE_SELECT },
            })
            .sort({ createdAt: direction, _id: direction })
            .skip(skip)
            .limit(limit)
            .lean(), Booking.countDocuments(filter)]);
        // A booking whose show or movie was deleted would crash the admin table renderer.
        return sendSuccess(res, 200, {
            bookings: bookings.filter((booking) => booking.user && booking.show?.movie),
            pagination: toPagination(query, totalItems),
        });
    } catch (error) {
        return failAdminRequest(res, 'admin-all-bookings-failed', error, 'Unable to load bookings.');
    }
};

export const getHeroSettings = async (_req, res) => {
    try {
        const hero = await getAdminHomeHero();
        return res.json({ success: true, hero });
    } catch (error) {
        const status = error.status || error.statusCode || 500;
        console.error(JSON.stringify({
            event: 'admin-hero-settings-failed',
            errorCode: error?.code || error?.name || 'UNKNOWN',
        }));
        return res.status(status).json({
            success: false,
            message: status < 500 ? error.message : 'Unable to load hero settings.',
        });
    }
};

const failHeroAction = (res, event, error, fallbackMessage) => {
    const status = error.status || error.statusCode || 500;
    console.error(JSON.stringify({ event, errorCode: error?.code || error?.name || 'UNKNOWN' }));
    return res.status(status).json({
        success: false,
        code: error.code || 'HERO_UPDATE_FAILED',
        // Validation messages are written for the admin; 5xx details stay server-side.
        message: status < 500 ? error.message : fallbackMessage,
        ...(error.invalidMovies ? { invalidMovies: error.invalidMovies } : {}),
    });
};

export const updateHeroSettings = async (req, res) => {
    try {
        const result = await updateHomeHero(req.body || {});
        return res.json({
            success: true,
            message: 'Hero poster settings updated successfully.',
            settings: result.settings,
            liveHero: result.liveHero,
            meta: result.meta,
        });
    } catch (error) {
        return failHeroAction(res, 'admin-hero-update-failed', error, 'Unable to update hero settings.');
    }
};

export const randomizeHeroAction = async (_req, res) => {
    try {
        const hero = await randomizeHomeHero();
        return res.json({
            success: true,
            message: 'Hero posters were reshuffled with a fresh daily seed.',
            hero,
        });
    } catch (error) {
        return failHeroAction(res, 'admin-hero-randomize-failed', error, 'Unable to randomize the hero.');
    }
};

export const refreshCatalogAction = async (req, res) => {
    const runId = randomUUID();
    try {
        const { dryRun } = req.body;
        if (typeof dryRun !== 'undefined' && typeof dryRun !== 'boolean') {
            return res.status(400).json({ success: false, message: 'dryRun must be a boolean.' });
        }
        if (typeof inngest?.send !== 'function') {
            return res.status(503).json({ success: false, message: 'Catalog refresh queue is unavailable.' });
        }
        const requestedBy = req.auth()?.userId || 'admin';
        await queueCatalogRefreshRun({ runId, source: 'admin', requestedBy, dryRun: Boolean(dryRun) });
        await inngest.send({
            id: runId,
            name: 'catalog/refresh.requested',
            data: { runId, dryRun: Boolean(dryRun), requestedBy },
        });
        return res.status(202).json({ success: true, jobId: runId, status: 'queued' });
    } catch (error) {
        console.error(JSON.stringify({
            event: 'catalog-refresh-queue-failed',
            runId,
            errorCode: error?.code || error?.name || 'UNKNOWN',
        }));
        await failQueuedCatalogRefreshRun(runId, error).catch(() => undefined);
        return res.status(503).json({ success: false, message: 'Unable to queue catalog refresh.' });
    }
};

export const getCatalogRefreshStatusAction = async (req, res) => {
    try {
        const runId = String(req.params.runId || '').trim();
        if (!/^[a-zA-Z0-9:_-]{8,160}$/.test(runId)) {
            return res.status(400).json({ success: false, message: 'Invalid catalog refresh job ID.' });
        }
        const run = await getCatalogRefreshRun(runId);
        if (!run) return res.status(404).json({ success: false, message: 'Catalog refresh job not found.' });
        // Never return provider error text, internal lock tokens or Clerk IDs, including cached jobs.
        const { requestedBy, fencingToken, errorMessage, ...job } = run;
        return res.json({ success: true, job });
    } catch (error) {
        console.error(JSON.stringify({
            event: 'catalog-refresh-status-failed',
            errorCode: error?.code || error?.name || 'UNKNOWN',
        }));
        return res.status(500).json({ success: false, message: 'Unable to read catalog refresh status.' });
    }
};
