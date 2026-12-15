// Booking use cases: hold seats, extend or release holds, cancel, list. Each
// function takes plain values and returns data or throws (AppError,
// BookingConflictError, LockBusyError). HTTP status mapping, Stripe checkout
// creation and response shapes stay in controllers/bookingController.js.
import mongoose from 'mongoose';
import Show from '../models/Show.js';
import Booking from '../models/Booking.js';
import SeatReservation from '../models/SeatReservation.js';
import { rememberJson } from './cacheService.js';
import { invalidateSeatAvailability } from './cacheInvalidationService.js';
import { withDistributedLock } from './lockService.js';
import { createSeatHolds, releaseSeatHolds } from './seatHoldService.js';
import { calculateBookingAmount, canExtendHold, isMongoDuplicateKey } from './seatService.js';
import { redisKeys, redisTtl } from './redisKeys.js';
import { releaseCheckoutSession } from './stripeService.js';
import { BookingConflictError, classifyReservationConflict } from './bookingConflictService.js';
import ensureCriticalIndexes from '../configs/indexes.js';
import { pageWindow, toPagination } from '../core/pagination.js';
import { AppError } from '../core/errors.js';

const BOOKING_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
// Unpaid bookings a user may hold at once; each one keeps seats off sale.
const MAX_PENDING_BOOKINGS = 5;

export const isPersistedShowId = (showId) => mongoose.isValidObjectId(String(showId || ''));

const holdLimitReached = (booking) => Boolean(booking.holdExpiresAt) && !canExtendHold(booking.createdAt, {
    holdSeconds: redisTtl.seatHold,
    maxHoldSeconds: redisTtl.maxSeatHold,
});

const holdLimitError = () => new AppError(
    410,
    'HOLD_LIMIT_REACHED',
    'This booking has been held for as long as allowed. Please choose seats again.',
);

const holdExpiredError = () => new AppError(410, undefined, 'The seat hold expired. Please book again.');

// A show is bookable only while it is open and starts inside the booking window.
const bookableShowFilter = (showId) => ({
    _id: showId,
    bookingOpen: true,
    showDateTime: { $gt: new Date(), $lt: new Date(Date.now() + BOOKING_WINDOW_MS) },
    hall: { $ne: 'Virtual Hall' },
});

const isBookable = (show) => show.bookingOpen
    && show.showDateTime > new Date()
    && show.showDateTime < new Date(Date.now() + BOOKING_WINDOW_MS);

const invalidateBookingCaches = async (show, alias = null) => invalidateSeatAvailability({
    showId: String(show._id),
    movieId: String(show.movie?._id || show.movie),
    aliases: alias ? [alias] : [],
});

// Runs `work` inside a MongoDB transaction while holding the show's Redis lock.
const inShowTransaction = (showId, waitMs, work) => withDistributedLock(
    redisKeys.bookingLock(showId),
    { ttlMs: redisTtl.bookingLockMs, waitMs, retryMs: 75 },
    async () => {
        const session = await mongoose.startSession();
        try {
            return await session.withTransaction(() => work(session));
        } finally {
            await session.endSession();
        }
    },
);

export const earliestHoldExpiry = (bookings) => bookings.reduce((earliest, booking) => (
    !earliest || booking.holdExpiresAt < earliest ? booking.holdExpiresAt : earliest
), null);

/**
 * Kills the checkout links already issued for these bookings, so only the newest
 * one can be paid. If one was already paid the money is on its way and nothing
 * may be re-linked or cancelled; the webhook settles that booking.
 */
const releaseCheckouts = async (bookings) => {
    const sessionIds = [...new Set(bookings.map((booking) => booking.checkoutSessionId).filter(Boolean))];
    for (const sessionId of sessionIds) {
        if (await releaseCheckoutSession(sessionId) === 'complete') {
            throw new AppError(409, 'PAYMENT_IN_PROGRESS', 'This booking has just been paid. Refresh My Bookings in a moment.');
        }
    }
};

export const findActiveBookingConflict = async ({ showId, seats, userId, session = null }) => {
    const now = new Date();
    let reservationQuery = SeatReservation.find({
        show: showId,
        seat: { $in: seats },
        $or: [
            { status: 'confirmed' },
            { status: 'held', expiresAt: { $gt: now } },
        ],
    });
    if (session) reservationQuery = reservationQuery.session(session);
    const reservations = await reservationQuery.lean();
    if (!reservations.length) return null;

    const bookingIds = [...new Set(reservations.map((item) => String(item.booking)))];
    let pendingBooking = null;
    if (bookingIds.length === 1) {
        let bookingQuery = Booking.findOne({
            _id: bookingIds[0],
            user: userId,
            isPaid: false,
            status: 'pending',
            holdExpiresAt: { $gt: now },
        });
        if (session) bookingQuery = bookingQuery.session(session);
        pendingBooking = await bookingQuery.lean();
    }

    return classifyReservationConflict({ reservations, requestedSeats: seats, userId, pendingBooking });
};

// Frees seats whose holds have lapsed so they can be sold again; their bookings become expired.
const clearExpiredHolds = async (showId, seats, session) => {
    const lapsed = { show: showId, seat: { $in: seats }, status: 'held', expiresAt: { $lte: new Date() } };
    const expired = await SeatReservation.find(lapsed).select('booking').session(session).lean();
    if (!expired.length) return;
    await SeatReservation.deleteMany(lapsed).session(session);
    await Booking.updateMany(
        { _id: { $in: [...new Set(expired.map((item) => String(item.booking)))] }, isPaid: false },
        { $set: { status: 'expired', paymentLink: '' } },
    ).session(session);
};

/**
 * Holds `seats` (already normalized) for `userId` and creates a pending booking.
 * Returns `{ booking, show }`; the caller attaches a checkout link.
 */
export const holdSeats = async ({ userId, showId, seats }) => {
    await ensureCriticalIndexes();
    if (!isPersistedShowId(showId)) throw new AppError(400, undefined, 'A valid persisted show ID is required.');

    const pendingCount = await Booking.countDocuments({
        user: userId,
        isPaid: false,
        status: 'pending',
        holdExpiresAt: { $gt: new Date() },
    });
    if (pendingCount >= MAX_PENDING_BOOKINGS) {
        throw new AppError(
            429,
            'TOO_MANY_PENDING_BOOKINGS',
            `You already have ${pendingCount} unpaid bookings. Pay or cancel one in My Bookings first.`,
        );
    }
    const show = await Show.findOne(bookableShowFilter(showId));
    if (!show) throw new AppError(404, undefined, 'Show not found.');

    let booking;
    try {
        await inShowTransaction(show._id, 1500, async (session) => {
            const currentShow = await Show.findById(show._id).session(session);
            if (!currentShow) throw new AppError(404, undefined, 'Show not found.');
            if (!isBookable(currentShow)) {
                throw new AppError(409, 'SHOW_NOT_BOOKABLE', 'This show is no longer available for booking.');
            }
            // Seats sold before SeatReservation existed live only in occupiedSeats.
            const legacyOccupied = new Set(Object.keys(currentShow.occupiedSeats || {}));
            if (seats.some((seat) => legacyOccupied.has(seat))) {
                throw new AppError(409, undefined, 'One or more seats are no longer available.');
            }

            await clearExpiredHolds(currentShow._id, seats, session);
            const conflict = await findActiveBookingConflict({ showId: currentShow._id, seats, userId, session });
            if (conflict) throw new BookingConflictError(conflict);

            const holdExpiresAt = new Date(Date.now() + (redisTtl.seatHold * 1000));
            [booking] = await Booking.create([{
                user: userId,
                show: currentShow._id,
                amount: calculateBookingAmount(currentShow.showPrice, seats),
                bookedSeats: seats,
                holdExpiresAt,
            }], { session });

            // The unique (show, seat) index is the final guard against double selling.
            await SeatReservation.insertMany(seats.map((seat) => ({
                show: currentShow._id,
                seat,
                booking: booking._id,
                user: userId,
                status: 'held',
                expiresAt: holdExpiresAt,
            })), { session, ordered: true });
        });
    } catch (error) {
        if (!isMongoDuplicateKey(error)) throw error;
        // Another request won the race for one of these seats; tell the user which kind of conflict it is.
        let conflict = null;
        try {
            conflict = await findActiveBookingConflict({ showId: show._id, seats, userId });
        } catch (lookupError) {
            console.error('[holdSeats conflict lookup]', lookupError.message);
        }
        if (conflict) throw new BookingConflictError(conflict);
        throw new AppError(409, 'SEATS_HELD_BY_ANOTHER_CUSTOMER', 'One or more seats were just held by another customer. Please choose again.');
    }

    await createSeatHolds({ showId: show._id, seats, bookingId: booking._id });
    await invalidateBookingCaches(show, showId);
    return { booking, show };
};

const extendActiveHold = async (booking) => {
    // Legacy bookings created before SeatReservation rollout have no hold expiry.
    if (!booking.holdExpiresAt) return booking;
    if (holdLimitReached(booking)) throw holdLimitError();
    const showId = booking.show?._id || booking.show;
    const nextExpiry = new Date(Date.now() + (redisTtl.seatHold * 1000));

    await inShowTransaction(showId, 1000, async (session) => {
        const reservations = await SeatReservation.updateMany({
            booking: booking._id,
            status: 'held',
            expiresAt: { $gt: new Date() },
        }, { $set: { expiresAt: nextExpiry } }, { session });
        if (reservations.matchedCount !== booking.bookedSeats.length) throw holdExpiredError();
        await Booking.updateOne({ _id: booking._id, isPaid: false }, {
            $set: { holdExpiresAt: nextExpiry, status: 'pending' },
        }, { session });
    });

    booking.holdExpiresAt = nextExpiry;
    await createSeatHolds({ showId, seats: booking.bookedSeats, bookingId: booking._id });
    if (booking.show?._id) await invalidateBookingCaches(booking.show);
    return booking;
};

/**
 * Gets one unpaid booking ready for a fresh checkout: kills its old link and
 * extends its hold. Returns the booking with its show and movie populated.
 * `onFound` receives the booking once it is known to be payable, so later errors can name it.
 */
export const prepareBookingPayment = async ({ userId, bookingId, onFound = () => {} }) => {
    if (!mongoose.isValidObjectId(bookingId)) throw new AppError(400, undefined, 'Invalid booking ID.');
    const booking = await Booking.findOne({ _id: { $eq: bookingId }, user: userId }).populate({
        path: 'show',
        populate: { path: 'movie' },
    });
    if (!booking) throw new AppError(404, undefined, 'Booking not found.');
    if (booking.isPaid) throw new AppError(409, undefined, 'Booking is already paid.');
    if (booking.status === 'expired' || booking.holdExpiresAt <= new Date()) throw holdExpiredError();
    onFound(booking);
    if (holdLimitReached(booking)) throw holdLimitError();

    await releaseCheckouts([booking]);
    return extendActiveHold(booking);
};

/**
 * Gets every unpaid booking of a user that can still be paid ready for one
 * checkout. Lapsed ones are marked expired. Returns the bookings to charge.
 */
export const prepareBatchPayment = async ({ userId }) => {
    const unpaidBookings = await Booking.find({ user: userId, isPaid: false })
        .populate({ path: 'show', populate: { path: 'movie' } });
    if (!unpaidBookings.length) throw new AppError(404, undefined, 'No unpaid bookings found.');

    const now = new Date();
    const expiredIds = unpaidBookings
        .filter((booking) => booking.status === 'expired' || (booking.holdExpiresAt && booking.holdExpiresAt <= now))
        .map((booking) => booking._id);
    if (expiredIds.length) {
        await Booking.updateMany(
            { _id: { $in: expiredIds }, user: userId, isPaid: false },
            { $set: { status: 'expired', paymentLink: '' } },
        );
    }

    const expiredIdSet = new Set(expiredIds.map(String));
    const candidates = unpaidBookings.filter((booking) => (
        !expiredIdSet.has(String(booking._id)) && !holdLimitReached(booking)
    ));
    await releaseCheckouts(candidates);
    const payable = [];
    for (const booking of candidates) {
        try {
            await extendActiveHold(booking);
            payable.push(booking);
        } catch (error) {
            // One lapsed hold must not block paying for the others.
            if (error.statusCode !== 410) throw error;
        }
    }
    if (!payable.length) {
        throw new AppError(410, undefined, 'All unpaid booking holds have expired. Please choose seats again.');
    }
    return payable;
};

// Records the checkout link that now pays for these bookings.
export const attachCheckout = (bookingIds, userId, checkout) => Booking.updateMany(
    { _id: { $in: bookingIds }, user: userId, isPaid: false },
    { paymentLink: checkout.url, checkoutSessionId: checkout.id },
);

// Cancels an unpaid booking and frees its seats.
export const cancelBooking = async ({ userId, bookingId }) => {
    // $eq: an ID is only ever compared, never read as a query operator.
    const booking = await Booking.findOne({ _id: { $eq: bookingId }, user: userId }).lean();
    if (!booking) throw new AppError(404, undefined, 'Booking not found.');
    if (booking.isPaid) throw new AppError(409, undefined, 'Cannot delete a paid booking.');

    // Once its checkout link is dead the booking can no longer be paid behind our back.
    await releaseCheckouts([booking]);
    const show = await Show.findById(booking.show).lean();
    if (!show) throw new AppError(404, undefined, 'Show not found.');

    await inShowTransaction(show._id, 1000, async (session) => {
        const deleted = await Booking.deleteOne({ _id: booking._id, user: userId, isPaid: false }, { session });
        if (!deleted.deletedCount) throw new AppError(409, undefined, 'This booking was paid or removed meanwhile.');
        await SeatReservation.deleteMany({ booking: booking._id, status: 'held' }).session(session);

        const unset = {};
        for (const seat of booking.bookedSeats) {
            if (show.occupiedSeats?.[seat] === userId) unset[`occupiedSeats.${seat}`] = '';
        }
        if (Object.keys(unset).length) {
            await Show.updateOne({ _id: show._id }, { $unset: unset }, { session });
        }
    });

    await releaseSeatHolds({ showId: show._id, seats: booking.bookedSeats, bookingId: booking._id });
    await invalidateBookingCaches(show);
};

// Seats that cannot be chosen: sold, or held by a live booking. Cached in Redis.
export const getSeatMap = async (showId) => {
    if (!isPersistedShowId(showId)) throw new AppError(400, undefined, 'A valid persisted show ID is required.');
    return rememberJson(redisKeys.seatMap(showId), redisTtl.seatMap, async () => {
        const show = await Show.findOne(bookableShowFilter(showId)).lean();
        if (!show) return [];

        const reservations = await SeatReservation.find({
            show: show._id,
            $or: [
                { status: 'confirmed' },
                { status: 'held', expiresAt: { $gt: new Date() } },
            ],
        }).select('seat').lean();

        const seats = new Set(Object.keys(show.occupiedSeats || {}));
        for (const reservation of reservations) seats.add(reservation.seat);
        return [...seats].sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));
    });
};

export const listUserBookings = async ({ userId, query }) => {
    const filter = { user: userId, ...(query.status ? { status: query.status } : {}) };
    const { skip, limit } = pageWindow(query);
    const [bookings, totalItems] = await Promise.all([Booking.find(filter)
        .select('-checkoutSessionId -paidCheckoutSessionId')
        .populate({
            path: 'show',
            populate: { path: 'movie', select: 'title poster_path runtime genres release_date' },
            // occupiedSeats maps every sold seat to its buyer's user ID; it is not this user's data.
            select: 'showDateTime hall showPrice',
        })
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .lean(), Booking.countDocuments(filter)]);
    return {
        bookings: bookings.filter((booking) => booking.show?.movie),
        pagination: toPagination(query, totalItems),
    };
};
