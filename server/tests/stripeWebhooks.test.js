import test from 'node:test';
import assert from 'node:assert/strict';

// No database, Redis or network: models and the Stripe client are stubbed below.
process.env.STRIPE_SECRET_KEY = 'sk_test_webhook_suite';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_webhook_suite';
process.env.REDIS_URL = '';
globalThis._mongooseConnection = { conn: {}, promise: null };
globalThis.__nitroCineIndexState = { ready: true, promise: null };

const { default: mongoose } = await import('mongoose');
const { default: Booking } = await import('../models/Booking.js');
const { default: Show } = await import('../models/Show.js');
const { default: SeatReservation } = await import('../models/SeatReservation.js');
const { default: PaymentSettlement } = await import('../models/PaymentSettlement.js');
const { getStripeClient } = await import('../services/stripeService.js');
const { stripeWebhooks } = await import('../controllers/stripeWebhooks.js');

const stripe = getStripeClient();
const BOOKING_ID = '65f000000000000000000001';
const SHOW_ID = '65f0000000000000000000aa';

let state;
const reset = ({ bookings = [], seatTakenByOther = false, refunded = 0 } = {}) => {
    state = { bookings, seatTakenByOther, refunded, bookingWrites: [], refunds: [], ledger: new Map() };
};

mongoose.startSession = async () => ({ withTransaction: (work) => work(), endSession() {} });
Booking.find = () => ({ session: async () => state.bookings });
Booking.updateOne = async (_filter, update) => {
    state.bookingWrites.push(update.$set);
    return { matchedCount: 1 };
};
PaymentSettlement.findById = (id) => ({ session: () => ({ lean: async () => state.ledger.get(id) }) });
PaymentSettlement.create = async ([entry]) => { state.ledger.set(entry._id, entry); };
PaymentSettlement.updateOne = async ({ _id }, update) => { Object.assign(state.ledger.get(_id), update.$set); };
Show.findById = () => ({ session: async () => ({ movie: '550', occupiedSeats: {} }) });
Show.updateOne = async () => {};
SeatReservation.deleteMany = () => ({ session: async () => ({}) });
SeatReservation.exists = () => ({ session: async () => (state.seatTakenByOther ? { _id: 'other' } : null) });
SeatReservation.findOneAndUpdate = async () => {};
stripe.refunds.list = async () => ({ data: state.refunded ? [{ amount: state.refunded, status: 'succeeded' }] : [] });
stripe.refunds.create = async (params) => {
    state.refunds.push(params.amount);
    return { id: `re_${state.refunds.length}`, amount: params.amount };
};

let eventCount = 0;
const deliver = async ({
    sessionId = 'cs_new', paymentStatus = 'paid', amountTotal = 2000,
    userId = 'user_1', currency = 'usd', invalidSignature = false,
} = {}) => {
    eventCount += 1;
    const body = JSON.stringify({
        id: `evt_${eventCount}`,
        object: 'event',
        type: 'checkout.session.completed',
        data: {
            object: {
                id: sessionId,
                payment_status: paymentStatus,
                payment_intent: 'pi_test',
                amount_total: amountTotal,
                currency,
                metadata: { bookingId: BOOKING_ID, userId },
            },
        },
    });
    const signature = stripe.webhooks.generateTestHeaderString({ payload: body, secret: process.env.STRIPE_WEBHOOK_SECRET });
    const res = {
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.body = payload; return this; },
    };
    await stripeWebhooks({ body, headers: { 'stripe-signature': invalidSignature ? 'invalid' : signature } }, res);
    return res;
};

const pendingBooking = (overrides = {}) => ({
    _id: BOOKING_ID,
    show: SHOW_ID,
    user: 'user_1',
    bookedSeats: ['H1'],
    amount: 20,
    isPaid: false,
    ...overrides,
});

test('a paid checkout confirms its booking and remembers which checkout paid it', async () => {
    reset({ bookings: [pendingBooking()] });
    const res = await deliver();
    assert.equal(res.statusCode, 200);
    assert.deepEqual(state.bookingWrites, [{ isPaid: true, status: 'paid', paymentLink: '', paidCheckoutSessionId: 'cs_new' }]);
    assert.deepEqual(state.refunds, []);
});

test('a completed but unpaid checkout confirms nothing', async () => {
    reset({ bookings: [pendingBooking()] });
    await deliver({ paymentStatus: 'unpaid' });
    assert.deepEqual(state.bookingWrites, []);
    assert.deepEqual(state.refunds, []);
});

test('payment for a cancelled booking is refunded in full', async () => {
    reset({ bookings: [] });
    const res = await deliver();
    assert.equal(res.statusCode, 200);
    assert.deepEqual(state.refunds, [2000]);
});

test('a second checkout paid for the same booking is refunded', async () => {
    reset({ bookings: [pendingBooking({ isPaid: true, paidCheckoutSessionId: 'cs_old' })] });
    await deliver({ sessionId: 'cs_new' });
    assert.deepEqual(state.refunds, [2000]);
});

test('another event for the checkout that paid is not refunded', async () => {
    reset({ bookings: [pendingBooking({ isPaid: true, paidCheckoutSessionId: 'cs_new' })] });
    await deliver({ sessionId: 'cs_new' });
    assert.deepEqual(state.refunds, []);
});

test('a seat sold to someone else after the hold expired is refunded, not confirmed', async () => {
    reset({ bookings: [pendingBooking()], seatTakenByOther: true });
    await deliver();
    assert.deepEqual(state.bookingWrites, []);
    assert.deepEqual(state.refunds, [2000]);
});

test('a redelivered event never refunds more than was owed', async () => {
    reset({ bookings: [], refunded: 2000 });
    await deliver();
    assert.deepEqual(state.refunds, []);
});

test('a cancelled booking stays cancelled when a late payment arrives', async () => {
    reset({ bookings: [pendingBooking({ status: 'cancelled' })] });
    const res = await deliver();
    assert.equal(res.statusCode, 200);
    assert.deepEqual(state.bookingWrites, []);
    assert.deepEqual(state.refunds, [2000]);
});

test('a late payment keeps its ticket although the booking was already labelled expired', async () => {
    reset({ bookings: [pendingBooking({ status: 'expired' })] });
    await deliver();
    assert.equal(state.bookingWrites[0]?.status, 'paid');
    assert.deepEqual(state.refunds, []);
});

test('an underpaid session cannot confirm a full-price ticket', async () => {
    reset({ bookings: [pendingBooking()] });
    const res = await deliver({ amountTotal: 1000 });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(state.bookingWrites, []);
    assert.deepEqual(state.refunds, [1000]);
});

test('a superseded checkout cannot take over the current hold', async () => {
    reset({ bookings: [pendingBooking({ checkoutSessionId: 'cs_replacement' })] });
    await deliver({ sessionId: 'cs_superseded' });
    assert.deepEqual(state.bookingWrites, []);
    assert.deepEqual(state.refunds, [2000]);
});

test('a modern hold with no attached session cannot be confirmed by metadata alone', async () => {
    reset({ bookings: [pendingBooking({ holdExpiresAt: new Date(Date.now() + 60000) })] });
    await deliver();
    assert.deepEqual(state.bookingWrites, []);
    assert.deepEqual(state.refunds, [2000]);
});

test('a refunded checkout stays refunded even if the seat later becomes free', async () => {
    reset({ bookings: [pendingBooking()], seatTakenByOther: true });
    await deliver();
    state.seatTakenByOther = false;
    await deliver();
    assert.deepEqual(state.bookingWrites, []);
    assert.deepEqual(state.refunds, [2000]);
});

test('a signature failure cannot create tickets, refunds or settlement records', async () => {
    reset({ bookings: [pendingBooking()] });
    assert.equal((await deliver({ invalidSignature: true })).statusCode, 400);
    assert.deepEqual(state.bookingWrites, []);
    assert.deepEqual(state.refunds, []);
    assert.equal(state.ledger.size, 0);
});

test('a different currency or customer cannot fulfil a booking', async () => {
    for (const invalid of [{ currency: 'eur' }, { userId: 'user_2' }]) {
        reset({ bookings: [pendingBooking()] });
        assert.equal((await deliver(invalid)).statusCode, 200);
        assert.deepEqual(state.bookingWrites, []);
        assert.deepEqual(state.refunds, [2000]);
    }
});

test('a failed refund resumes from the stored decision even if the seat is now free', async () => {
    reset({ bookings: [pendingBooking()], seatTakenByOther: true });
    const create = stripe.refunds.create;
    stripe.refunds.create = async () => { throw new Error('Temporary outage'); };
    try {
        assert.equal((await deliver()).statusCode, 500);
    } finally {
        stripe.refunds.create = create;
    }
    assert.equal(state.ledger.get('cs_new').refundSubmittedAt, undefined);
    state.seatTakenByOther = false;
    assert.equal((await deliver()).statusCode, 200);
    assert.ok(state.ledger.get('cs_new').refundSubmittedAt);
    assert.deepEqual(state.bookingWrites, []);
    assert.deepEqual(state.refunds, [2000]);
});
