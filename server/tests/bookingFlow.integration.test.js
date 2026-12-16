// End-to-end booking and payment flow over HTTP, against a real MongoDB replica
// set (transactions, unique indexes) and, when TEST_REDIS_URL is set, a real
// Redis (locks, holds, rate limits). Only Stripe's HTTP API and Clerk are
// replaced: Stripe calls are recorded in memory and requests sign in with an
// `x-test-user` header.
//
//   docker compose up -d --wait mongo redis
//   ALLOW_INTEGRATION_TESTS=true \
//   TEST_MONGODB_URI="mongodb://127.0.0.1:27017/nitrocine_test?directConnection=true" \
//   TEST_REDIS_URL=redis://127.0.0.1:6379 npm run test:integration
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';

const enabled = process.env.ALLOW_INTEGRATION_TESTS === 'true' && Boolean(process.env.TEST_MONGODB_URI);

describe('booking and payment flow', { skip: !enabled }, () => {
    let request;
    let models;
    let stripe;
    let show;
    let closeAll;
    const sessions = new Map();
    const refunds = [];
    let sessionCount = 0;
    let eventCount = 0;

    const as = (userId) => ({ 'x-test-user': userId });
    const book = (userId, seats, showId = show._id) => request.post('/api/booking/create')
        .set(as(userId))
        .send({ showId: String(showId), selectedSeats: seats });
    const sessionIdOf = (url) => url.split('/').pop();

    // Delivers a signed "checkout.session.completed" for a session, as Stripe would.
    const payCheckout = async (sessionId) => {
        const session = sessions.get(sessionId);
        session.status = 'complete';
        eventCount += 1;
        const body = JSON.stringify({
            id: `evt_integration_${eventCount}`,
            object: 'event',
            type: 'checkout.session.completed',
            data: {
                object: {
                    id: sessionId,
                    object: 'checkout.session',
                    payment_status: 'paid',
                    payment_intent: `pi_${sessionId}`,
                    amount_total: session.params.line_items[0].price_data.unit_amount,
                    currency: session.params.line_items[0].price_data.currency,
                    metadata: session.params.metadata,
                },
            },
        });
        const signature = stripe.webhooks.generateTestHeaderString({ payload: body, secret: process.env.STRIPE_WEBHOOK_SECRET });
        return request.post('/api/webhooks/stripe')
            .set('content-type', 'application/json')
            .set('stripe-signature', signature)
            .send(body);
    };

    before(async () => {
        Object.assign(process.env, {
            NODE_ENV: 'test',
            // A fresh database per run, so indexes are built from scratch and nothing is left behind.
            MONGODB_URI: (() => {
                const uri = new URL(process.env.TEST_MONGODB_URI);
                uri.pathname = `/nitrocine_flow_test_${process.pid}_${Date.now()}`;
                return uri.toString();
            })(),
            REDIS_URL: process.env.TEST_REDIS_URL || '',
            // Keys of this run never collide with another run or a real app.
            REDIS_KEY_PREFIX: `nitrocine-test-${process.pid}-${Date.now()}`,
            STRIPE_SECRET_KEY: 'sk_test_fixture',
            STRIPE_WEBHOOK_SECRET: 'whsec_integration',
            CLIENT_URL: 'http://localhost:5173',
            CLERK_PUBLISHABLE_KEY: 'pk_test_integration',
            CLERK_SECRET_KEY: 'sk_test_fixture',
        });

        const [{ default: supertest }, { default: mongoose }, { default: connectDB }, { createApp }, { getStripeClient }, { getRedisClient }] = await Promise.all([
            import('supertest'),
            import('mongoose'),
            import('../configs/db.js'),
            import('../core/createApp.js'),
            import('../services/stripeService.js'),
            import('../configs/redis.js'),
        ]);
        const [Movie, Show, Booking, SeatReservation] = await Promise.all([
            import('../models/Movie.js'),
            import('../models/Show.js'),
            import('../models/Booking.js'),
            import('../models/SeatReservation.js'),
        ].map((load) => load.then((module) => module.default)));
        models = { Movie, Show, Booking, SeatReservation };

        await connectDB();
        // This suite drops its database: refuse to run against anything not named as a test database.
        const databaseName = mongoose.connection.db.databaseName;
        assert.match(databaseName, /test/i, `refusing to use database "${databaseName}"`);
        // The unique (show, seat) index must exist before the seat tests run.
        await Promise.all(Object.values(models).map((model) => model.init()));

        stripe = getStripeClient();
        stripe.checkout.sessions.create = async (params) => {
            sessionCount += 1;
            const id = `cs_test_${sessionCount}`;
            sessions.set(id, { status: 'open', params });
            return { id, url: `https://checkout.stripe.test/${id}` };
        };
        stripe.checkout.sessions.expire = async (id) => {
            const session = sessions.get(id);
            if (session?.status !== 'open') throw new Error('Only open sessions can be expired.');
            session.status = 'expired';
            return { id, status: 'expired' };
        };
        stripe.checkout.sessions.retrieve = async (id) => ({ id, status: sessions.get(id)?.status });
        stripe.refunds.list = async ({ payment_intent: paymentIntent }) => ({
            data: refunds.filter((refund) => refund.payment_intent === paymentIntent).map((refund) => ({ ...refund, status: 'succeeded' })),
        });
        stripe.refunds.create = async (params) => {
            refunds.push(params);
            return { id: `re_${refunds.length}`, amount: params.amount };
        };

        const signIn = (req, _res, next) => {
            const userId = req.get('x-test-user') || null;
            req.auth = () => ({ userId });
            next();
        };
        request = supertest(createApp({ authenticate: signIn }));

        await Movie.create({
            _id: '550',
            title: 'Fight Club',
            overview: 'Integration test movie.',
            poster_path: '/poster.jpg',
            backdrop_path: '/backdrop.jpg',
            release_date: '1999-10-15',
            genres: [],
            casts: [],
            vote_average: 8.4,
            runtime: 139,
        });
        show = await Show.create({
            movie: '550',
            showDateTime: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000),
            showPrice: 10,
            hall: 'Hall 1',
        });

        closeAll = async () => {
            await mongoose.connection.db.dropDatabase();
            await mongoose.disconnect();
            const redis = getRedisClient();
            if (redis?.isOpen) await redis.quit();
        };
    });

    after(async () => {
        if (closeAll) await closeAll();
    });

    test('guests get 401 and malformed input never reaches the database', async () => {
        const guest = await request.get('/api/booking/my-bookings');
        assert.equal(guest.status, 401);
        assert.equal(guest.body.code, 'AUTHENTICATION_REQUIRED');

        const injected = await request.post('/api/booking/create')
            .set(as('user_a'))
            .send({ showId: { $ne: null }, selectedSeats: ['H1'] });
        assert.equal(injected.status, 400);
        assert.equal(injected.body.code, 'VALIDATION_ERROR');
    });

    test('a booking holds its seats and links a checkout', async () => {
        const res = await book('user_a', ['H1', 'H2']);
        assert.equal(res.status, 201, JSON.stringify(res.body));
        assert.match(res.body.url, /^https:\/\/checkout\.stripe\.test\//);

        const booking = await models.Booking.findById(res.body.bookingId).lean();
        assert.equal(booking.status, 'pending');
        assert.equal(booking.amount, 20);
        assert.equal(booking.checkoutSessionId, sessionIdOf(res.body.url));
        assert.equal(await models.SeatReservation.countDocuments({ booking: booking._id, status: 'held' }), 2);
        const mine = await request.get('/api/booking/my-bookings').set(as('user_a'));
        for (const field of ['paymentLink', 'checkoutSessionId', 'paidCheckoutSessionId', 'user', '__v']) {
            assert.equal(mine.body.bookings[0][field], undefined, field);
        }

        const seatMap = await request.get(`/api/booking/seat/${show._id}`);
        assert.deepEqual(seatMap.body.occupiedSeats, ['H1', 'H2']);
    });

    test('the same seat written differently cannot be sold twice', async () => {
        const res = await book('user_b', ['H01']);
        assert.equal(res.status, 409, JSON.stringify(res.body));
        assert.equal(await models.SeatReservation.countDocuments({ show: show._id, seat: { $in: ['H1', 'H01'] } }), 1);
    });

    test('concurrent bookings for one seat produce exactly one winner', async () => {
        const attempts = await Promise.all(
            Array.from({ length: 8 }, (_, index) => book(`racer_${index}`, ['J5'])),
        );
        const statuses = attempts.map((res) => res.status).sort();
        assert.deepEqual(statuses, [201, 409, 409, 409, 409, 409, 409, 409]);
        assert.equal(await models.SeatReservation.countDocuments({ show: show._id, seat: 'J5' }), 1);
    });

    test('a paid checkout confirms the booking and its seats', async () => {
        const booking = await models.Booking.findOne({ user: 'user_a' }).lean();
        const res = await payCheckout(booking.checkoutSessionId);
        assert.equal(res.status, 200);

        const paid = await models.Booking.findById(booking._id).lean();
        assert.equal(paid.isPaid, true);
        assert.equal(paid.status, 'paid');
        assert.equal(paid.paidCheckoutSessionId, booking.checkoutSessionId);
        assert.equal(await models.SeatReservation.countDocuments({ booking: booking._id, status: 'confirmed' }), 2);
        const updatedShow = await models.Show.findById(show._id).lean();
        assert.equal(updatedShow.occupiedSeats.H1, 'user_a');
        assert.deepEqual(refunds, []);

        const mine = await request.get('/api/booking/my-bookings?limit=5').set(as('user_a'));
        assert.equal(mine.status, 200);
        assert.equal(mine.body.bookings.length, 1);
        assert.equal(mine.body.bookings[0].show.occupiedSeats, undefined);
        assert.equal(mine.body.pagination.totalItems, 1);
    });

    test("one user can neither see nor cancel another user's booking", async () => {
        const booking = await models.Booking.findOne({ user: 'user_a' }).lean();
        const cancel = await request.delete(`/api/booking/${booking._id}`).set(as('user_b'));
        assert.equal(cancel.status, 404);
        const theirs = await request.get('/api/booking/my-bookings').set(as('user_b'));
        assert.equal(theirs.body.bookings.length, 0);
    });

    test('cancelling kills the checkout link, and money paid through it anyway is refunded', async () => {
        const res = await book('user_c', ['C1']);
        const sessionId = sessionIdOf(res.body.url);

        const cancel = await request.delete(`/api/booking/${res.body.bookingId}`).set(as('user_c'));
        assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
        assert.equal(sessions.get(sessionId).status, 'expired');
        const cancelled = await models.Booking.findById(res.body.bookingId).lean();
        assert.equal(cancelled.status, 'cancelled');
        assert.ok(cancelled.cancelledAt instanceof Date);
        assert.equal(cancelled.paymentLink, '');
        assert.equal((await request.get('/api/booking/my-bookings').set(as('user_c'))).body.bookings.length, 0);
        assert.equal((await request.post('/api/booking/pay-now').set(as('user_c')).send({ bookingId: res.body.bookingId })).status, 404);
        assert.equal((await request.post('/api/booking/pay-all').set(as('user_c'))).status, 404);
        assert.equal(await models.SeatReservation.countDocuments({ show: show._id, seat: 'C1' }), 0);

        // A payment Stripe had already accepted arrives after the cancellation.
        const webhook = await payCheckout(sessionId);
        assert.equal(webhook.status, 200);
        assert.deepEqual(refunds.map((refund) => [refund.payment_intent, refund.amount]), [[`pi_${sessionId}`, 1500]]);
        assert.equal(await models.SeatReservation.countDocuments({ show: show._id, seat: 'C1' }), 0);
    });

    test('a booking whose checkout was just paid cannot be cancelled', async () => {
        const res = await book('user_d', ['D1']);
        const sessionId = sessionIdOf(res.body.url);
        sessions.get(sessionId).status = 'complete';

        const cancel = await request.delete(`/api/booking/${res.body.bookingId}`).set(as('user_d'));
        assert.equal(cancel.status, 409);
        assert.match(cancel.body.message, /just been paid/);
        assert.ok(await models.Booking.exists({ _id: res.body.bookingId }));

        await payCheckout(sessionId);
        assert.equal((await models.Booking.findById(res.body.bookingId).lean()).status, 'paid');
    });

    test('paying again kills the old link, and a second payment is refunded', async () => {
        refunds.length = 0;
        const res = await book('user_e', ['E1']);
        const firstSession = sessionIdOf(res.body.url);

        const retry = await request.post('/api/booking/pay-now').set(as('user_e')).send({ bookingId: res.body.bookingId });
        assert.equal(retry.status, 200, JSON.stringify(retry.body));
        const secondSession = sessionIdOf(retry.body.url);
        assert.notEqual(secondSession, firstSession);
        assert.equal(sessions.get(firstSession).status, 'expired');

        await payCheckout(secondSession);
        await payCheckout(firstSession);
        assert.deepEqual(refunds.map((refund) => [refund.payment_intent, refund.amount]), [[`pi_${firstSession}`, 1500]]);
        const booking = await models.Booking.findById(res.body.bookingId).lean();
        assert.equal(booking.paidCheckoutSessionId, secondSession);
    });

    test('a seat whose hold expired goes to the next customer; the late payer is refunded', async () => {
        refunds.length = 0;
        const late = await book('user_f', ['F1']);
        const past = new Date(Date.now() - 60_000);
        await models.Booking.updateOne({ _id: late.body.bookingId }, { holdExpiresAt: past });
        await models.SeatReservation.updateMany({ booking: late.body.bookingId }, { expiresAt: past });
        const pending = await request.get('/api/booking/my-bookings?status=pending').set(as('user_f'));
        const expired = await request.get('/api/booking/my-bookings?status=expired').set(as('user_f'));
        assert.equal(pending.body.pagination.totalItems, 0);
        assert.equal(expired.body.bookings[0].status, 'expired');

        const next = await book('user_g', ['F1']);
        assert.equal(next.status, 201, JSON.stringify(next.body));

        await payCheckout(sessionIdOf(late.body.url));
        assert.equal(refunds.length, 1);
        assert.equal((await models.Booking.findById(late.body.bookingId).lean()).isPaid, false);
        const holder = await models.SeatReservation.findOne({ show: show._id, seat: 'F1' }).lean();
        assert.equal(String(holder.booking), String(next.body.bookingId));
    });

    test('pay-all charges every live booking in one checkout and confirms them together', async () => {
        refunds.length = 0;
        const first = await book('user_i', ['I1']);
        const second = await book('user_i', ['I2', 'I3']);

        const all = await request.post('/api/booking/pay-all').set(as('user_i'));
        assert.equal(all.status, 200, JSON.stringify(all.body));
        assert.deepEqual(all.body.bookingIds.map(String).sort(), [first.body.bookingId, second.body.bookingId].map(String).sort());
        const batchSession = sessionIdOf(all.body.url);
        assert.equal(sessions.get(sessionIdOf(first.body.url)).status, 'expired');
        assert.equal(sessions.get(sessionIdOf(second.body.url)).status, 'expired');
        assert.equal(sessions.get(batchSession).params.line_items[0].price_data.unit_amount, 3000);

        await payCheckout(batchSession);
        const paid = await models.Booking.find({ user: 'user_i' }).lean();
        assert.deepEqual(paid.map((booking) => booking.status), ['paid', 'paid']);
        assert.deepEqual(refunds, []);
    });

    test('one user cannot hold more than five unpaid bookings', async () => {
        for (const seat of ['G1', 'G2', 'G3', 'G4', 'G5']) {
            const res = await book('user_h', [seat]);
            assert.equal(res.status, 201, JSON.stringify(res.body));
        }
        const sixth = await book('user_h', ['G6']);
        assert.equal(sixth.status, 429);
        assert.equal(sixth.body.code, 'TOO_MANY_PENDING_BOOKINGS');
    });

    test('parallel holds across unrelated shows still stop at five', async () => {
        const shows = await models.Show.create(Array.from({ length: 8 }, (_, index) => ({
            movie: '550', showDateTime: show.showDateTime, hall: `quota-${index}`, showPrice: 10,
        })));
        const attempts = await Promise.all(shows.map((item) => book('parallel_quota', ['H1'], item._id)));
        assert.deepEqual(attempts.map((item) => item.status).sort(), [201, 201, 201, 201, 201, 429, 429, 429]);
        assert.equal(await models.Booking.countDocuments({ user: 'parallel_quota', status: 'pending' }), 5);
        assert.equal(await models.SeatReservation.countDocuments({ user: 'parallel_quota', status: 'held' }), 5);
    });

    test('a cancellation racing a new Stripe link prevents its publication and expires it', async () => {
        const original = await book('cancel_race', ['J11']);
        const create = stripe.checkout.sessions.create;
        let unpublished;
        let canceled;
        stripe.checkout.sessions.create = async (params) => {
            unpublished = await create(params);
            canceled = await request.delete(`/api/booking/${original.body.bookingId}`).set(as('cancel_race'));
            return unpublished;
        };
        try {
            const retry = await request.post('/api/booking/pay-now').set(as('cancel_race')).send({ bookingId: original.body.bookingId });
            assert.equal(canceled.status, 200);
            assert.equal(retry.status, 409);
            assert.equal(retry.body.url, undefined);
            assert.equal(sessions.get(unpublished.id).status, 'expired');
            assert.equal((await models.Booking.findById(original.body.bookingId)).status, 'cancelled');
            assert.equal(await models.SeatReservation.countDocuments({ booking: original.body.bookingId }), 0);
        } finally {
            stripe.checkout.sessions.create = create;
        }
    });

    test('a payment committed between cancellation checks and writes preserves the paid seats', async () => {
        const original = await book('payment_race', ['J12']);
        const expire = stripe.checkout.sessions.expire;
        let payment;
        stripe.checkout.sessions.expire = async (id) => {
            payment = await payCheckout(id);
            return { id, status: 'expired' };
        };
        try {
            const cancel = await request.delete(`/api/booking/${original.body.bookingId}`).set(as('payment_race'));
            assert.equal(payment.status, 200);
            assert.equal(cancel.status, 409);
            assert.equal((await models.Booking.findById(original.body.bookingId)).status, 'paid');
            assert.equal(await models.SeatReservation.countDocuments({ booking: original.body.bookingId, status: 'confirmed' }), 1);
        } finally {
            stripe.checkout.sessions.expire = expire;
        }
    });

    test('a checkout outage retains the pending booking and permits an owner retry only', async () => {
        const create = stripe.checkout.sessions.create;
        stripe.checkout.sessions.create = async () => {
            throw Object.assign(new Error('private provider detail'), { type: 'StripeAPIError' });
        };
        let held;
        try {
            held = await book('retry_outage', ['J13']);
        } finally {
            stripe.checkout.sessions.create = create;
        }
        assert.equal(held.status, 502);
        assert.equal(held.body.retryPayment, true);
        assert.doesNotMatch(JSON.stringify(held.body), /private provider detail/);
        const body = { bookingId: held.body.bookingId };
        const retry = (user) => request.post('/api/booking/pay-now').set(as(user)).send(body);
        assert.equal((await retry('not_owner')).status, 404);
        assert.equal((await retry('retry_outage')).status, 200);
        assert.equal(await models.Booking.countDocuments({ user: 'retry_outage' }), 1);
    });

    test('a failed refund is reconciled once and a distinct Stripe event cannot revive the booking', async () => {
        const { default: Settlement } = await import('../models/PaymentSettlement.js');
        const { reconcilePendingRefunds } = await import('../services/stripeSettlementService.js');
        refunds.length = 0;
        const held = await book('refund_retry', ['J14']);
        const checkoutId = sessionIdOf(held.body.url);
        const cancel = await request.delete(`/api/booking/${held.body.bookingId}`).set(as('refund_retry'));
        assert.equal(cancel.status, 200);
        const create = stripe.refunds.create;
        stripe.refunds.create = async () => { throw new Error('Temporary outage'); };
        try {
            assert.equal((await payCheckout(checkoutId)).status, 500);
        } finally {
            stripe.refunds.create = create;
        }
        const pending = await Settlement.findById(checkoutId).lean();
        assert.equal(pending.refundCents, 1000);
        assert.equal(pending.refundSubmittedAt, undefined);
        await Settlement.collection.updateOne({ _id: checkoutId }, { $set: { updatedAt: new Date(Date.now() - 600000) } });
        assert.deepEqual(await reconcilePendingRefunds(stripe), { reviewed: 1 });
        assert.deepEqual(await reconcilePendingRefunds(stripe), { reviewed: 0 });
        assert.equal((await payCheckout(checkoutId)).status, 200);
        assert.equal(refunds.length, 1);
        assert.equal((await models.Booking.findById(held.body.bookingId)).status, 'cancelled');
    });

    test('legacy aliases block sales before migration and dry-run leaves data unchanged', async () => {
        const { migrateShowSeats } = await import('../services/seatMigrationService.js');
        const legacy = await models.Show.create({
            movie: '550', showDateTime: show.showDateTime, hall: 'legacy', showPrice: 10,
            occupiedSeats: { H01: 'past' },
        });
        const expiresAt = new Date(Date.now() + 600000);
        const booking = await models.Booking.create({
            show: legacy._id, user: 'held', bookedSeats: ['H02'], amount: 10, holdExpiresAt: expiresAt,
        });
        const reservation = await models.SeatReservation.create({
            show: legacy._id, user: 'held', booking: booking._id, seat: 'H02', expiresAt,
        });
        for (const seat of ['H1', 'H2']) assert.equal((await book('next', [seat], legacy._id)).status, 409);
        assert.deepEqual((await request.get(`/api/booking/seat/${legacy._id}`)).body.occupiedSeats, ['H1', 'H2']);
        assert.equal(await migrateShowSeats(legacy._id), 3);
        assert.equal((await models.SeatReservation.findById(reservation._id)).seat, 'H02');
        assert.equal(await migrateShowSeats(legacy._id, { apply: true }), 3);
        assert.equal((await models.SeatReservation.findById(reservation._id)).seat, 'H2');
        assert.deepEqual((await models.Booking.findById(booking._id).lean()).bookedSeats, ['H2']);
        assert.deepEqual((await models.Show.findById(legacy._id)).occupiedSeats, { H1: 'past' });
        assert.equal(await migrateShowSeats(legacy._id, { apply: true }), 0);
        await models.Show.updateOne({ _id: legacy._id }, { $set: { occupiedSeats: { H1: 'past', H01: 'conflict' } } });
        await assert.rejects(migrateShowSeats(legacy._id, { apply: true }), /Duplicate occupied seat/);
        assert.deepEqual((await models.Show.findById(legacy._id)).occupiedSeats, { H1: 'past', H01: 'conflict' });
    });
});
