import mongoose from 'mongoose';
import Booking from '../models/Booking.js';
import Show from '../models/Show.js';
import SeatReservation from '../models/SeatReservation.js';
import { getValue, setValue } from '../services/cacheService.js';
import { invalidateSeatAvailability } from '../services/cacheInvalidationService.js';
import { withDistributedLock, LockBusyError } from '../services/lockService.js';
import { releaseSeatHolds } from '../services/seatHoldService.js';
import { redisKeys, redisTtl } from '../services/redisKeys.js';
import connectDB from '../configs/db.js';
import ensureCriticalIndexes from '../configs/indexes.js';
import {
    getSafeStripeError,
    getStripeClient,
    getStripeWebhookSecret,
    refundPayment,
} from '../services/stripeService.js';

const getCheckoutSession = async (stripe, event) => {
    if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
        return event.data.object;
    }
    if (event.type === 'payment_intent.succeeded') {
        const sessions = await stripe.checkout.sessions.list({ payment_intent: event.data.object.id, limit: 1 });
        return sessions.data[0] || null;
    }
    return null;
};

const parseBookingIds = (session) => {
    const metadata = session?.metadata || {};
    const rawIds = metadata.bookingIds ? metadata.bookingIds.split(',') : [metadata.bookingId];
    return [...new Set(rawIds.filter((id) => mongoose.isValidObjectId(id)))];
};

const toCents = (amount) => Math.round(Number(amount) * 100);

/**
 * Confirms every booking a paid checkout covers, inside one transaction.
 * A booking that can no longer be honoured (cancelled, already paid by another
 * checkout, or its seat sold after the hold ran out) is reported instead of
 * failing the whole event, so the caller can refund exactly that part.
 */
const confirmBookings = async (bookingIds, checkoutId) => {
    let confirmed = [];
    let unfulfilled = [];
    let fulfilledCents = 0;
    if (!bookingIds.length) return { confirmed, unfulfilled, fulfilledCents };
    const mongoSession = await mongoose.startSession();

    try {
        await mongoSession.withTransaction(async () => {
            // withTransaction may run this callback again; start each attempt clean.
            confirmed = [];
            unfulfilled = [];
            fulfilledCents = 0;
            const bookings = await Booking.find({ _id: { $in: bookingIds } }).session(mongoSession);
            const byId = new Map(bookings.map((booking) => [String(booking._id), booking]));

            for (const bookingId of bookingIds) {
                const booking = byId.get(bookingId);
                if (!booking) {
                    unfulfilled.push({ bookingId, reason: 'BOOKING_NOT_FOUND' });
                    continue;
                }
                if (booking.isPaid) {
                    // Same checkout seen again (another event type), or a booking paid
                    // before checkout IDs were stored: already fulfilled, nothing to refund.
                    if (!booking.paidCheckoutSessionId || booking.paidCheckoutSessionId === checkoutId) {
                        fulfilledCents += toCents(booking.amount);
                    } else {
                        unfulfilled.push({ bookingId, reason: 'ALREADY_PAID' });
                    }
                    continue;
                }

                const show = await Show.findById(booking.show).session(mongoSession);
                if (!show) {
                    unfulfilled.push({ bookingId, reason: 'SHOW_NOT_FOUND' });
                    continue;
                }
                const occupied = show.occupiedSeats || {};
                if (booking.bookedSeats.some((seat) => occupied[seat] && occupied[seat] !== booking.user)) {
                    unfulfilled.push({ bookingId, reason: 'SEAT_TAKEN' });
                    continue;
                }
                // A hold that ran out belongs to nobody, so the customer who paid may take the seat.
                const otherBooking = { show: booking.show, seat: { $in: booking.bookedSeats }, booking: { $ne: booking._id } };
                await SeatReservation.deleteMany({
                    ...otherBooking,
                    status: 'held',
                    expiresAt: { $lte: new Date() },
                }).session(mongoSession);
                if (await SeatReservation.exists(otherBooking).session(mongoSession)) {
                    unfulfilled.push({ bookingId, reason: 'SEAT_TAKEN' });
                    continue;
                }

                for (const seat of booking.bookedSeats) {
                    await SeatReservation.findOneAndUpdate({
                        show: booking.show,
                        seat,
                        booking: booking._id,
                    }, {
                        $set: { status: 'confirmed', expiresAt: null, user: booking.user },
                        $setOnInsert: { show: booking.show, seat, booking: booking._id },
                    }, { upsert: true, new: true, session: mongoSession });
                }

                const setOccupied = Object.fromEntries(
                    booking.bookedSeats.map((seat) => [`occupiedSeats.${seat}`, booking.user]),
                );
                await Show.updateOne({ _id: booking.show }, { $set: setOccupied }, { session: mongoSession });
                await Booking.updateOne({ _id: booking._id, isPaid: false }, {
                    $set: { isPaid: true, status: 'paid', paymentLink: '', paidCheckoutSessionId: checkoutId },
                }, { session: mongoSession });

                fulfilledCents += toCents(booking.amount);
                confirmed.push({
                    bookingId,
                    showId: String(booking.show),
                    movieId: String(show.movie),
                    seats: booking.bookedSeats,
                });
            }
        });
    } finally {
        await mongoSession.endSession();
    }

    return { confirmed, unfulfilled, fulfilledCents };
};

// Money taken for bookings that cannot be honoured goes back to the customer,
// and is logged loudly so it never disappears without a trace.
const refundUnfulfilled = async (stripe, checkout, { unfulfilled, fulfilledCents }) => {
    const paymentIntent = typeof checkout.payment_intent === 'string'
        ? checkout.payment_intent
        : checkout.payment_intent?.id;
    const amountCents = Number(checkout.amount_total || 0) - fulfilledCents;
    console.error(JSON.stringify({
        event: 'payment-unfulfilled',
        checkoutSessionId: checkout.id,
        unfulfilled,
        refundCents: amountCents,
    }));
    if (amountCents <= 0 || !paymentIntent) return;
    const refund = await refundPayment({ paymentIntent, amountCents, reference: checkout.id }, stripe);
    console.error(JSON.stringify({
        event: 'payment-refunded',
        checkoutSessionId: checkout.id,
        refundId: refund?.id || null,
        refundCents: refund?.amount || 0,
    }));
};

export const stripeWebhooks = async (req, res) => {
    let stripe;
    let webhookSecret;
    try {
        stripe = getStripeClient();
        webhookSecret = getStripeWebhookSecret();
    } catch (error) {
        console.error('[Stripe webhook config]', getSafeStripeError(error));
        return res.status(503).json({ error: 'Stripe webhook is not configured.' });
    }

    let event;
    try {
        event = stripe.webhooks.constructEvent(
            req.body,
            req.headers['stripe-signature'],
            webhookSecret,
        );
    } catch (error) {
        console.error('[Stripe webhook signature]', getSafeStripeError(error));
        return res.status(400).json({ error: 'Webhook signature verification failed.' });
    }

    try {
        await connectDB();
        await ensureCriticalIndexes();
        const processedKey = redisKeys.paymentEvent(event.id);
        if (await getValue(processedKey)) {
            return res.status(200).json({ received: true, duplicate: true });
        }

        const confirmed = await withDistributedLock(
            redisKeys.paymentEventLock(event.id),
            { ttlMs: redisTtl.paymentLockMs, waitMs: 500, retryMs: 50 },
            async () => {
                if (await getValue(processedKey)) return [];
                const checkout = await getCheckoutSession(stripe, event);
                let confirmedBookings = [];
                // A completed checkout can still be unpaid (delayed payment methods);
                // its async_payment_succeeded event arrives later and confirms it then.
                if (checkout?.payment_status === 'paid') {
                    const result = await confirmBookings(parseBookingIds(checkout), checkout.id);
                    if (result.unfulfilled.length) await refundUnfulfilled(stripe, checkout, result);
                    confirmedBookings = result.confirmed;
                }
                await setValue(processedKey, 'processed', redisTtl.paymentIdempotency);
                return confirmedBookings;
            },
        );

        await Promise.all(confirmed.flatMap((item) => [
            releaseSeatHolds({
                showId: item.showId,
                seats: item.seats,
                bookingId: item.bookingId,
            }),
            invalidateSeatAvailability({ showId: item.showId, movieId: item.movieId }),
        ]));

        return res.status(200).json({ received: true });
    } catch (error) {
        const status = error instanceof LockBusyError ? 409 : 500;
        console.error('[Stripe webhook] Processing failed:', error.message);
        return res.status(status).json({ error: 'Webhook processing failed.' });
    }
};
