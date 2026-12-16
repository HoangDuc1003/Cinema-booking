// @ts-check
import mongoose from 'mongoose';
import Booking from '../models/Booking.js';
import Show from '../models/Show.js';
import SeatReservation from '../models/SeatReservation.js';
import PaymentSettlement from '../models/PaymentSettlement.js';
import { isMongoDuplicateKey, normalizeSeats, occupiedSeatSet, seatAliases } from './seatService.js';
import { refundPayment } from './stripeService.js';

/**
 * @typedef {import('stripe').Stripe} Stripe
 * @typedef {import('stripe').Stripe.Checkout.Session} Checkout
 * @typedef {Checkout & { amount_total: number, metadata: import('stripe').Stripe.Metadata }} PaidCheckout Checked in settlePaidCheckout.
 * @typedef {import('mongoose').ClientSession} ClientSession
 * @typedef {InstanceType<typeof Booking>} BookingDocument
 * @typedef {{ bookingId: string, reason: string }} Refusal
 * @typedef {{ _id: string, paymentIntent?: string | null, refundCents: number, unfulfilled: unknown[], refundSubmittedAt?: Date | null }} Settlement
 */

/** @param {unknown} amount */
const toCents = (amount) => Math.round(Number(amount) * 100);

/** @param {Pick<Checkout, 'metadata'>} checkout */
const parseBookingIds = ({ metadata }) => {
    const ids = (metadata?.bookingIds ?? metadata?.bookingId ?? '').split(',');
    return [...new Set(ids.filter((id) => mongoose.isValidObjectId(id)))];
};

/** @param {BookingDocument | undefined} booking @param {PaidCheckout} checkout */
const refusalReason = (booking, checkout) => {
    if (!booking) return 'BOOKING_NOT_FOUND';
    if (booking.isPaid) return 'ALREADY_PAID';
    if (booking.status === 'cancelled') return 'HOLD_RELEASED';
    if ((booking.holdExpiresAt || booking.checkoutSessionId) && booking.checkoutSessionId !== checkout.id) {
        return 'STALE_CHECKOUT';
    }
    if (checkout.metadata.userId !== booking.user) return 'OWNER_MISMATCH';
    return null;
};

/** @param {BookingDocument} booking @param {string} checkoutId @param {ClientSession} session */
const confirmSeats = async (booking, checkoutId, session) => {
    const show = await Show.findById(booking.show).session(session);
    if (!show) return { reason: 'SHOW_NOT_FOUND' };
    // The schedule sync may close a show once its only holds have expired.
    if (booking.status === 'expired' && show.bookingOpen === false) return { reason: 'HOLD_RELEASED' };
    let seats;
    try {
        seats = normalizeSeats(booking.bookedSeats);
    } catch {
        // A legacy booking with duplicate aliases must never become two tickets.
        return { reason: 'INVALID_SEAT_LIST' };
    }
    const occupied = occupiedSeatSet(show);
    if (seats.some((seat) => occupied.has(seat))) return { reason: 'SEAT_TAKEN' };

    // A delayed event can honour a lapsed booking only if no other customer has
    // a current claim. Whether it is already labelled expired does not matter:
    // the customer paid, and the label depends on unrelated requests.
    // A cancelled booking is never revived.
    const otherBooking = { show: booking.show, seat: { $in: seatAliases(seats) }, booking: { $ne: booking._id } };
    await SeatReservation.deleteMany({
        ...otherBooking,
        status: 'held',
        expiresAt: { $lte: new Date() },
    }).session(session);
    if (await SeatReservation.exists(otherBooking).session(session)) return { reason: 'SEAT_TAKEN' };

    for (const seat of seats) {
        await SeatReservation.findOneAndUpdate({
            show: booking.show,
            seat: { $in: seatAliases([seat]) },
            booking: booking._id,
        }, {
            $set: { seat, status: 'confirmed', expiresAt: null, user: booking.user },
            $setOnInsert: { show: booking.show, booking: booking._id },
        }, { upsert: true, session });
    }
    const setOccupied = Object.fromEntries(seats.map((seat) => [`occupiedSeats.${seat}`, booking.user]));
    await Show.updateOne({ _id: booking.show }, { $set: setOccupied }, { session });
    const paid = await Booking.updateOne({
        _id: booking._id,
        isPaid: false,
        status: { $ne: 'cancelled' },
        checkoutSessionId: booking.checkoutSessionId ?? null,
    }, {
        $set: { isPaid: true, status: 'paid', paymentLink: '', paidCheckoutSessionId: checkoutId },
    }, { session });
    if (!paid.matchedCount) throw new Error('Booking changed during confirmation.');
    return { showId: String(booking.show), movieId: String(show.movie), seats };
};

// Pin both the ticket decisions and the refund amount in the transaction
// that sells the seats. A later event must never recompute a different result.
/** @param {PaidCheckout} checkout @param {string} eventId @param {string[]} bookingIds @param {ClientSession} session */
const decidePayment = async (checkout, eventId, bookingIds, session) => {
    const previous = await PaymentSettlement.findById(checkout.id).session(session).lean();
    if (previous) return { confirmed: [], settlement: previous };

    const bookings = await Booking.find({ _id: { $in: bookingIds } }).session(session);
    const byId = new Map(bookings.map((booking) => [String(booking._id), booking]));
    const expected = bookings.reduce((sum, booking) => sum + toCents(booking.amount), 0);
    const badTotal = checkout.amount_total < expected
        || (bookings.length === bookingIds.length && checkout.amount_total !== expected);
    const mismatch = badTotal || checkout.currency !== 'usd';
    const confirmed = [];
    const unfulfilled = [];
    let fulfilledCents = 0;
    for (const bookingId of bookingIds) {
        const booking = byId.get(bookingId);
        // Replays of checkouts settled before the ledger was introduced.
        if (booking?.isPaid && (!booking.paidCheckoutSessionId || booking.paidCheckoutSessionId === checkout.id)) {
            fulfilledCents += toCents(booking.amount);
            continue;
        }
        const reason = mismatch ? 'AMOUNT_MISMATCH' : refusalReason(booking, checkout);
        if (reason || !booking) {
            unfulfilled.push({ bookingId, reason: reason || 'BOOKING_NOT_FOUND' });
            continue;
        }
        const result = await confirmSeats(booking, checkout.id, session);
        if (result.reason) {
            unfulfilled.push({ bookingId, reason: result.reason });
            continue;
        }
        fulfilledCents += toCents(booking.amount);
        confirmed.push({ bookingId, ...result });
    }

    const settlement = {
        _id: checkout.id,
        eventId,
        paymentIntent: typeof checkout.payment_intent === 'string' ? checkout.payment_intent : checkout.payment_intent?.id,
        refundCents: Math.max(0, checkout.amount_total - fulfilledCents),
        unfulfilled,
    };
    await PaymentSettlement.create([settlement], { session });
    return { confirmed, settlement };
};

/** @param {PaidCheckout} checkout @param {string} eventId @param {string[]} bookingIds */
const recordPayment = async (checkout, eventId, bookingIds) => {
    const session = await mongoose.startSession();
    try {
        return await session.withTransaction(() => decidePayment(checkout, eventId, bookingIds, session));
    } catch (error) {
        // Two event IDs may settle the same checkout at the same instant.
        if (isMongoDuplicateKey(error)) {
            const existing = await PaymentSettlement.findById(checkout.id).lean();
            if (existing) return { confirmed: [], settlement: existing };
        }
        throw error;
    } finally {
        await session.endSession();
    }
};

// Stripe calls happen after commit. If a process stops between the two writes,
// retries resume the same refund with the same provider idempotency key.
/** @param {Settlement} settlement @param {Stripe} [stripe] */
export const submitSettlementRefund = async (settlement, stripe) => {
    const { _id: reference, paymentIntent, refundCents: amountCents, unfulfilled, refundSubmittedAt } = settlement;
    if (refundSubmittedAt || !amountCents) return;
    console.error(JSON.stringify({ event: 'payment-unfulfilled', unfulfilled, refundCents: amountCents }));
    if (!paymentIntent) throw new Error('Missing payment intent for refund.');
    const refund = await refundPayment({ paymentIntent, amountCents, reference }, stripe);
    await PaymentSettlement.updateOne({ _id: reference }, { $set: { refundSubmittedAt: new Date() } });
    console.info(JSON.stringify({ event: 'payment-refunded', refundCents: refund?.amount || 0 }));
};

/** @param {Stripe} stripe @param {Checkout} checkout @param {string} eventId */
export const settlePaidCheckout = async (stripe, checkout, eventId) => {
    const bookingIds = parseBookingIds(checkout);
    if (!bookingIds.length) return []; // This Stripe account may receive unrelated payments.
    if (!checkout.id || !Number.isSafeInteger(checkout.amount_total) || Number(checkout.amount_total) <= 0) {
        throw new Error('Missing checkout ID or payment amount.');
    }
    const { confirmed, settlement } = await recordPayment(/** @type {PaidCheckout} */ (checkout), eventId, bookingIds);
    await submitSettlementRefund(settlement, stripe);
    return confirmed;
};

// A provider outage can last longer than Stripe's webhook retry window.
// Work oldest first and rotate failures so one bad entry cannot block others.
/** @param {Stripe} [stripe] */
export const reconcilePendingRefunds = async (stripe) => {
    const pending = await PaymentSettlement.find({
        refundCents: { $gt: 0 },
        refundSubmittedAt: null,
        updatedAt: { $lte: new Date(Date.now() - 5 * 60000) },
    }).sort({ updatedAt: 1 }).limit(5).lean();
    const attempts = await Promise.allSettled(pending.map(async (entry) => {
        const claimed = await PaymentSettlement.updateOne({
            _id: entry._id,
            updatedAt: entry.updatedAt,
            refundSubmittedAt: null,
        }, { $set: { refundAttemptedAt: new Date() } });
        if (claimed.matchedCount) await submitSettlementRefund(entry, stripe);
    }));
    const failed = attempts.filter((attempt) => attempt.status === 'rejected').length;
    if (failed) throw new Error(`Failed to reconcile ${failed} booking refunds.`);
    return { reviewed: pending.length };
};
