// HTTP layer for bookings: reads the request, calls services/bookingService.js,
// creates the Stripe checkout and shapes the response. The client branches on
// these response bodies, so their fields stay as they are.
import Movie from '../models/Movie.js';
import { LockBusyError } from '../services/lockService.js';
import { sendSuccess, sendFailure as sendApiFailure } from '../core/response.js';
import { logFailure } from '../core/logger.js';
import { getClientOrigin } from '../configs/runtimeConfig.js';
import { AppError } from '../core/errors.js';
import {
    attachCheckout,
    cancelBooking,
    earliestHoldExpiry,
    getSeatMap,
    holdSeats,
    listUserBookings,
    prepareBatchPayment,
    prepareBookingPayment,
} from '../services/bookingService.js';
import {
    buildPaymentRetryPayload,
    createBatchCheckoutSession,
    createBookingCheckoutSession,
    getPaymentErrorCode,
    getPaymentErrorStatus,
    getSafeStripeError,
} from '../services/stripeService.js';
import { BookingConflictError } from '../services/bookingConflictService.js';

export { isPersistedShowId } from '../services/bookingService.js';

const logStripeSessionFailure = ({ label, error, booking, bookings, amount }) => {
    console.error(label, {
        bookingId: booking?._id && String(booking._id),
        bookingIds: bookings?.map((item) => String(item._id)),
        amount: amount ?? booking?.amount,
        hasStripeSecret: Boolean(process.env.STRIPE_SECRET_KEY),
        hasClientUrl: Boolean(process.env.CLIENT_URL),
        stripeError: getSafeStripeError(error),
    });
};

const formatHoldExpiry = (value) => {
    const date = value && new Date(value);
    return date && !Number.isNaN(date.getTime()) ? date.toISOString() : 'the current hold expires';
};

const getPaymentFailureMessage = ({ error, holdExpiresAt, create = false }) => {
    const status = getPaymentErrorStatus(error);
    if (status === 503) {
        return create
            ? 'Seats are held, but payment is not configured on the server. Retry payment from My Bookings before the hold expires.'
            : `Payment is temporarily unavailable because the server configuration is incomplete. Your seats are still held until ${formatHoldExpiry(holdExpiresAt)}.`;
    }
    if (status === 400) {
        return create
            ? 'Seats are held, but the booking amount is invalid. Please retry from My Bookings or contact support.'
            : `The booking amount is invalid. Your seats are still held until ${formatHoldExpiry(holdExpiresAt)}.`;
    }
    return create
        ? 'Seats are held, but the payment link could not be created. Retry payment from My Bookings before the hold expires.'
        : `Payment provider is temporarily unavailable. Your seats are still held until ${formatHoldExpiry(holdExpiresAt)}.`;
};

const sendBookingConflict = (res, error) => {
    const existing = error.code === 'EXISTING_PENDING_BOOKING';
    return sendApiFailure(res, 409, {
        code: error.code,
        message: error.message,
        existingBookingId: error.bookingId || undefined,
        holdExpiresAt: error.holdExpiresAt || undefined,
        retryPayment: existing,
        retryEndpoint: existing ? '/api/booking/pay-now' : undefined,
    });
};

// Expected failures (AppError) show their own message; anything else gets `fallback`.
const sendFailure = (res, error, fallback, extra = {}) => {
    const busy = error instanceof LockBusyError;
    const appError = error instanceof AppError;
    const status = busy || appError ? error.statusCode : 500;
    if (status >= 500) logFailure('booking-failed', error, { requestId: res.req?.requestId, status });
    return sendApiFailure(res, status, {
        code: busy ? 'BOOKING_BUSY' : appError ? error.code : undefined,
        ...extra,
        message: busy || appError ? error.message : fallback,
    });
};

export const createBooking = async (req, res) => {
    try {
        const { userId } = req.auth();
        const seats = req.body.selectedSeats;
        const { booking, show } = await holdSeats({ userId, showId: String(req.body.showId || ''), seats });

        try {
            const movie = await Movie.findById(show.movie).select('title').lean();
            const origin = getClientOrigin(req);
            const checkout = await createBookingCheckoutSession({ booking, movieTitle: movie?.title, origin, userId });
            await attachCheckout([booking], userId, checkout);
            return sendSuccess(res, 201, {
                bookingId: booking._id,
                holdExpiresAt: booking.holdExpiresAt,
                url: checkout.url,
                message: 'Seats held. Complete payment before the hold expires.',
            });
        } catch (stripeError) {
            if (stripeError instanceof AppError) throw stripeError;
            // The seats stay held: the user can retry payment from My Bookings.
            logStripeSessionFailure({ label: '[Stripe session failed]', error: stripeError, booking });
            return sendApiFailure(res, getPaymentErrorStatus(stripeError), buildPaymentRetryPayload({
                booking,
                error: stripeError,
                message: getPaymentFailureMessage({ error: stripeError, holdExpiresAt: booking.holdExpiresAt, create: true }),
            }));
        }
    } catch (error) {
        if (error instanceof BookingConflictError) return sendBookingConflict(res, error);
        return sendFailure(res, error, 'Unable to create the booking.');
    }
};

export const getOccupiedSeats = async (req, res) => {
    try {
        const result = await getSeatMap(String(req.params.showId || ''));
        res.set('X-Cache', result.cache);
        return sendSuccess(res, 200, { occupiedSeats: result.value });
    } catch (error) {
        return sendFailure(res, error, 'Unable to load the seat map.');
    }
};

export const getUserBookings = async (req, res) => {
    try {
        const { userId } = req.auth();
        const page = await listUserBookings({ userId, query: req.validatedQuery || { page: 1, limit: 20 } });
        return sendSuccess(res, 200, page);
    } catch (error) {
        return sendFailure(res, error, 'Unable to load bookings.');
    }
};

export const payNowBooking = async (req, res) => {
    let booking;
    try {
        const { userId } = req.auth();
        await prepareBookingPayment({
            userId,
            bookingId: req.body.bookingId,
            onFound: (found) => { booking = found; },
        });
        try {
            const origin = getClientOrigin(req);
            const checkout = await createBookingCheckoutSession({
                booking,
                movieTitle: booking.show?.movie?.title,
                origin,
                userId,
            });
            await attachCheckout([booking], userId, checkout);
            return sendSuccess(res, 200, {
                bookingId: booking._id,
                holdExpiresAt: booking.holdExpiresAt,
                url: checkout.url,
            });
        } catch (paymentError) {
            if (paymentError instanceof AppError) throw paymentError;
            logStripeSessionFailure({ label: '[Pay-now Stripe session failed]', error: paymentError, booking });
            return sendApiFailure(res, getPaymentErrorStatus(paymentError), buildPaymentRetryPayload({
                booking,
                error: paymentError,
                message: getPaymentFailureMessage({ error: paymentError, holdExpiresAt: booking.holdExpiresAt }),
            }));
        }
    } catch (error) {
        return sendFailure(res, error, 'Unable to prepare this booking for payment.', {
            bookingId: booking?._id,
            holdExpiresAt: booking?.holdExpiresAt,
        });
    }
};

export const deleteBooking = async (req, res) => {
    try {
        const { userId } = req.auth();
        await cancelBooking({ userId, bookingId: req.params.id });
        return sendSuccess(res, 200, { message: 'Booking cancelled and seats released.' });
    } catch (error) {
        return sendFailure(res, error, 'Unable to cancel the booking.');
    }
};

export const payAllBookings = async (req, res) => {
    let payable = [];
    try {
        const { userId } = req.auth();
        payable = await prepareBatchPayment({ userId });
        const bookingIds = payable.map((booking) => booking._id);
        const holdExpiresAt = earliestHoldExpiry(payable);
        try {
            const origin = getClientOrigin(req);
            const checkout = await createBatchCheckoutSession({ bookings: payable, origin, userId });
            await attachCheckout(payable, userId, checkout);
            return sendSuccess(res, 200, { bookingIds, holdExpiresAt, url: checkout.url });
        } catch (paymentError) {
            if (paymentError instanceof AppError) throw paymentError;
            logStripeSessionFailure({
                label: '[Pay-all Stripe session failed]',
                error: paymentError,
                bookings: payable,
                amount: payable.reduce((sum, booking) => sum + Number(booking.amount), 0),
            });
            return sendApiFailure(res, getPaymentErrorStatus(paymentError), {
                code: getPaymentErrorCode(paymentError),
                bookingIds,
                holdExpiresAt,
                retryPayment: true,
                retryEndpoint: '/api/booking/pay-all',
                message: getPaymentFailureMessage({ error: paymentError, holdExpiresAt }),
            });
        }
    } catch (error) {
        return sendFailure(res, error, 'Unable to prepare bookings for payment.', {
            bookingIds: payable.map((booking) => booking._id),
        });
    }
};
