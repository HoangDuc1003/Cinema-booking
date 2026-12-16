// Races and recovery paths of booking and payment, over HTTP against a real
// MongoDB replica set. The race suites run twice, with Redis and with an
// unreachable Redis, because the database alone must keep every invariant.
// Needs the same environment as bookingFlow.integration.test.js.
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

const enabled = process.env.ALLOW_INTEGRATION_TESTS === 'true' && Boolean(process.env.TEST_MONGODB_URI);

describe('booking races and payment recovery', { skip: !enabled }, () => {
    let mongoose;
    let Booking;
    let Movie;
    let SeatReservation;
    let Settlement;
    let Show;
    let request;
    let stripe;
    let redisState;
    let show;
    let counter = 0;
    const sessions = new Map();
    const refunds = new Map(); // by idempotency key, as Stripe stores them

    const next = (prefix) => `${prefix}_${counter += 1}`;
    // A new client IP per request keeps the per-IP limiter out of these tests.
    const send = (req, user) => req.set('x-test-user', user)
        .set('x-forwarded-for', `10.0.${(counter += 1) >> 8 & 255}.${counter & 255}`);
    const book = (user, seats, showId = show._id) => send(request.post('/api/booking/create'), user)
        .send({ showId: String(showId), selectedSeats: seats });
    const payNow = (user, bookingId) => send(request.post('/api/booking/pay-now'), user).send({ bookingId });
    const payAll = (user) => send(request.post('/api/booking/pay-all'), user).send({});
    const cancel = (user, bookingId) => send(request.delete(`/api/booking/${bookingId}`), user);
    const sessionIdOf = (res) => res.body.url.split('/').pop();
    const newShow = (extra = {}) => Show.create({
        movie: '550',
        showDateTime: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000),
        showPrice: 10,
        hall: next('hall'),
        ...extra,
    });

    const deliver = (sessionId, { eventId = next('evt'), type = 'checkout.session.completed', paymentStatus = 'paid' } = {}) => {
        const { params } = sessions.get(sessionId);
        const price = params.line_items[0].price_data;
        const object = type === 'payment_intent.succeeded' ? { id: `pi_${sessionId}`, object: 'payment_intent' } : {
            id: sessionId,
            object: 'checkout.session',
            payment_status: paymentStatus,
            payment_intent: `pi_${sessionId}`,
            amount_total: price.unit_amount,
            currency: price.currency,
            metadata: params.metadata,
        };
        const body = JSON.stringify({ id: eventId, object: 'event', type, data: { object } });
        return request.post('/api/webhooks/stripe')
            .set('content-type', 'application/json')
            .set('stripe-signature', stripe.webhooks.generateTestHeaderString({ payload: body, secret: process.env.STRIPE_WEBHOOK_SECRET }))
            .send(body);
    };
    // The customer pays on Stripe's page; impossible once the link was expired.
    const charge = (sessionId) => {
        const session = sessions.get(sessionId);
        if (session.status !== 'open') return false;
        Object.assign(session, { status: 'complete', paid: true });
        return true;
    };
    const pay = async (sessionId) => {
        assert.equal(charge(sessionId), true, 'checkout was not open');
        const res = await deliver(sessionId);
        assert.equal(res.status, 200, JSON.stringify(res.body));
    };
    const lapse = async (bookingId) => {
        const past = new Date(Date.now() - 1000);
        await Booking.updateOne({ _id: bookingId }, { holdExpiresAt: past });
        await SeatReservation.updateMany({ booking: bookingId }, { expiresAt: past });
    };
    const refundedFor = (sessionId) => [...refunds.values()]
        .filter((refund) => refund.payment_intent === `pi_${sessionId}`)
        .reduce((sum, refund) => sum + refund.amount, 0);

    // What must hold in the database no matter how requests interleave.
    const assertInvariants = async () => {
        const [bookings, reservations, shows] = await Promise.all([
            Booking.find().lean(), SeatReservation.find().lean(), Show.find().lean(),
        ]);
        const showById = new Map(shows.map((item) => [String(item._id), item]));
        const reservedBy = new Map(reservations.map((item) => [`${item.show}:${item.seat}`, item]));
        assert.equal(reservedBy.size, reservations.length, 'one reservation per seat');
        const ownerOf = new Map();
        for (const booking of bookings) {
            assert.equal(booking.isPaid, booking.status === 'paid');
            const own = reservations.filter((item) => String(item.booking) === String(booking._id));
            if (!booking.isPaid) {
                assert.ok(own.every((item) => item.status === 'held'), 'an unpaid booking owns no confirmed seat');
                if (booking.status === 'cancelled') assert.equal(own.length, 0, 'a cancelled booking holds nothing');
                continue;
            }
            for (const seat of booking.bookedSeats) {
                const key = `${booking.show}:${seat}`;
                assert.ok(!ownerOf.has(key), `seat ${key} was sold twice`);
                ownerOf.set(key, booking._id);
                assert.equal(reservedBy.get(key)?.status, 'confirmed');
                assert.equal(String(reservedBy.get(key).booking), String(booking._id));
                assert.equal(showById.get(String(booking.show)).occupiedSeats[seat], booking.user);
            }
        }
        for (const [id, session] of sessions) {
            if (!session.paid) {
                assert.equal(refundedFor(id), 0);
                continue;
            }
            const fulfilled = bookings.filter((booking) => booking.paidCheckoutSessionId === id)
                .reduce((sum, booking) => sum + Math.round(booking.amount * 100), 0);
            const paid = session.params.line_items[0].price_data.unit_amount;
            assert.equal(fulfilled + refundedFor(id), paid, `checkout ${id}: tickets + refunds must equal the payment`);
        }
    };

    before(async () => {
        const uri = new URL(process.env.TEST_MONGODB_URI);
        uri.pathname = `/nitrocine_races_test_${process.pid}_${Date.now()}`;
        Object.assign(process.env, {
            NODE_ENV: 'test',
            MONGODB_URI: uri.toString(),
            REDIS_URL: process.env.TEST_REDIS_URL || '',
            REDIS_KEY_PREFIX: `nitrocine-races-${process.pid}-${Date.now()}`,
            TRUST_PROXY_HOPS: '1',
            STRIPE_SECRET_KEY: 'sk_test_fixture',
            STRIPE_WEBHOOK_SECRET: 'whsec_integration',
            CLIENT_URL: 'http://localhost:5173',
            CLERK_PUBLISHABLE_KEY: 'pk_test_integration',
            CLERK_SECRET_KEY: 'sk_test_fixture',
        });
        const { default: supertest } = await import('supertest');
        ({ default: mongoose } = await import('mongoose'));
        const { default: connectDB } = await import('../configs/db.js');
        const { createApp } = await import('../core/createApp.js');
        const { getStripeClient } = await import('../services/stripeService.js');
        [Movie, Show, Booking, SeatReservation, Settlement] = (await Promise.all([
            import('../models/Movie.js'),
            import('../models/Show.js'),
            import('../models/Booking.js'),
            import('../models/SeatReservation.js'),
            import('../models/PaymentSettlement.js'),
        ])).map((module) => module.default);
        redisState = globalThis.__nitroCineRedisState;

        // Rows as they already exist in production before this version is deployed:
        // the new indexes must build on top of them.
        const existing = await mongoose.createConnection(process.env.MONGODB_URI).asPromise();
        assert.match(existing.db.databaseName, /test/i);
        await existing.collection(Booking.collection.name).insertMany(Array.from({ length: 50 }, (_, index) => ({
            user: 'existing', show: new mongoose.Types.ObjectId(), amount: 10, bookedSeats: ['H1'], isPaid: index % 2 === 0,
            createdAt: new Date(), updatedAt: new Date(),
        })));
        await existing.close();
        await connectDB();
        const unique = (await Booking.collection.indexes()).find((index) => index.name === 'user_1_requestKey_1');
        assert.equal(unique?.unique, true);
        await Booking.deleteMany({ user: 'existing' });
        await Show.init();

        stripe = getStripeClient();
        stripe.checkout.sessions.create = async (params) => {
            const id = next('cs');
            sessions.set(id, { status: 'open', params });
            return { id, url: `https://checkout.stripe.test/${id}` };
        };
        stripe.checkout.sessions.expire = async (id) => {
            await new Promise(setImmediate);
            const session = sessions.get(id);
            if (session?.status !== 'open') throw new Error('Only open sessions can be expired.');
            session.status = 'expired';
            return { id, status: 'expired' };
        };
        stripe.checkout.sessions.retrieve = async (id) => {
            const { status, paid, intentStatus } = sessions.get(id);
            return {
                id,
                status,
                payment_status: paid ? 'paid' : 'unpaid',
                payment_intent: { id: `pi_${id}`, status: intentStatus || (paid ? 'succeeded' : 'processing') },
            };
        };
        stripe.checkout.sessions.list = async ({ payment_intent: intent }) => {
            const id = intent.slice(3);
            const { params, paid } = sessions.get(id);
            const price = params.line_items[0].price_data;
            return { data: [{
                id, payment_status: paid ? 'paid' : 'unpaid', payment_intent: intent,
                amount_total: price.unit_amount, currency: price.currency, metadata: params.metadata,
            }] };
        };
        stripe.refunds.list = async ({ payment_intent: intent }) => ({
            data: [...refunds.values()].filter((refund) => refund.payment_intent === intent),
        });
        stripe.refunds.create = async (params, { idempotencyKey }) => {
            await new Promise(setImmediate);
            if (!refunds.has(idempotencyKey)) refunds.set(idempotencyKey, { ...params, id: next('re'), status: 'succeeded' });
            return refunds.get(idempotencyKey);
        };
        request = supertest(createApp({
            authenticate: (req, _res, proceed) => {
                req.auth = () => ({ userId: req.get('x-test-user') || null });
                proceed();
            },
        }));
        await Movie.create({
            _id: '550', title: 'Fight Club', overview: 'Integration test movie.', poster_path: '/poster.jpg',
            backdrop_path: '/backdrop.jpg', release_date: '1999-10-15', genres: [], casts: [], vote_average: 8.4, runtime: 139,
        });
    });

    beforeEach(async () => { show = await newShow(); });

    after(async () => {
        if (!mongoose) return;
        try {
            await assertInvariants();
        } finally {
            await mongoose.connection.db.dropDatabase();
            await mongoose.disconnect();
            if (redisState?.client?.isOpen) redisState.client.destroy();
        }
    });

    describe('recovery', () => {
        test('a payment made during the hold is honoured even after pay-all labelled the booking expired', async () => {
            const held = await book('late_label', ['H1', 'H2']);
            assert.equal(charge(sessionIdOf(held)), true);
            await lapse(held.body.bookingId);
            // The webhook is delayed; meanwhile the customer presses Pay all.
            assert.equal((await payAll('late_label')).status, 410);
            assert.equal((await Booking.findById(held.body.bookingId)).status, 'expired');

            assert.equal((await deliver(sessionIdOf(held))).status, 200);
            const booking = await Booking.findById(held.body.bookingId).lean();
            assert.equal(booking.status, 'paid');
            assert.equal(refundedFor(sessionIdOf(held)), 0);
        });

        test('an expired booking is refunded when its show was closed meanwhile', async () => {
            const held = await book('late_closed', ['H1']);
            assert.equal(charge(sessionIdOf(held)), true);
            await Booking.updateOne({ _id: held.body.bookingId }, { status: 'expired' });
            await Show.updateOne({ _id: show._id }, { bookingOpen: false, scheduleStatus: 'closed' });
            assert.equal((await deliver(sessionIdOf(held))).status, 200);
            assert.equal((await Booking.findById(held.body.bookingId)).isPaid, false);
            assert.equal(refundedFor(sessionIdOf(held)), 1000);
        });

        test('a customer whose late payment was refunded can still remove the expired booking', async () => {
            const late = await book('refunded_late', ['H1']);
            await lapse(late.body.bookingId);
            assert.equal((await book('took_it', ['H1'])).status, 201);
            await pay(sessionIdOf(late));
            assert.equal(refundedFor(sessionIdOf(late)), 1000);

            const removed = await cancel('refunded_late', late.body.bookingId);
            assert.equal(removed.status, 200, JSON.stringify(removed.body));
        });

        test('a bank debit that fails after checkout does not lock the booking', async () => {
            const held = await book('debit_failed', ['H1']);
            const session = sessions.get(sessionIdOf(held));
            session.status = 'complete';
            session.intentStatus = 'processing';
            assert.equal((await payNow('debit_failed', held.body.bookingId)).body.code, 'PAYMENT_IN_PROGRESS');
            session.intentStatus = 'requires_payment_method';
            const retry = await payNow('debit_failed', held.body.bookingId);
            assert.equal(retry.status, 200, JSON.stringify(retry.body));
            await pay(sessionIdOf(retry));
            assert.equal((await Booking.findById(held.body.bookingId)).status, 'paid');
        });

        test('a Stripe outage refuses a cancellation and keeps the booking payable', async () => {
            const held = await book('cancel_outage', ['H1']);
            const { expire, retrieve } = stripe.checkout.sessions;
            const outage = async () => { throw Object.assign(new Error('private detail'), { type: 'StripeConnectionError' }); };
            Object.assign(stripe.checkout.sessions, { expire: outage, retrieve: outage });
            try {
                const refused = await cancel('cancel_outage', held.body.bookingId);
                assert.equal(refused.status, 502);
                assert.equal(refused.body.code, 'PAYMENT_PROVIDER_UNAVAILABLE');
                assert.doesNotMatch(JSON.stringify(refused.body), /private detail/);
            } finally {
                Object.assign(stripe.checkout.sessions, { expire, retrieve });
            }
            await pay(sessionIdOf(held));
            assert.equal((await Booking.findById(held.body.bookingId)).status, 'paid');
        });

        test('an unreadable legacy seat key blocks neither the seat map nor a payment', async () => {
            await Show.updateOne({ _id: show._id }, { $set: { occupiedSeats: { 'VIP-1': 'old' } } });
            const map = await request.get(`/api/booking/seat/${show._id}`);
            assert.equal(map.status, 200);
            assert.deepEqual(map.body.occupiedSeats, ['VIP-1']);
            const held = await book('legacy_key', ['H1']);
            assert.equal(held.status, 201, JSON.stringify(held.body));
            await pay(sessionIdOf(held));
            assert.equal((await Booking.findById(held.body.bookingId)).status, 'paid');
        });

        test('a batch refunds exactly the booking that lost its seat', async () => {
            const kept = await book('batch_part', ['H1', 'H2']);
            const lost = await book('batch_part', ['C1']);
            const all = await payAll('batch_part');
            await lapse(lost.body.bookingId);
            assert.equal((await book('batch_other', ['C1'])).status, 201);
            await pay(sessionIdOf(all));
            assert.equal((await Booking.findById(kept.body.bookingId)).status, 'paid');
            assert.equal((await Booking.findById(lost.body.bookingId)).isPaid, false);
            assert.equal(refundedFor(sessionIdOf(all)), 1500);
        });

        test('cancelling or paying one booking of a batch leaves the others payable', async () => {
            const held = [];
            for (const seat of ['H1', 'H2', 'H3']) held.push(await book('batch_split', [seat]));
            const all = await payAll('batch_split');
            assert.equal((await cancel('batch_split', held[0].body.bookingId)).status, 200);
            assert.equal(charge(sessionIdOf(all)), false);
            for (const { body } of held.slice(1)) {
                const alone = await payNow('batch_split', body.bookingId);
                assert.equal(alone.status, 200, JSON.stringify(alone.body));
                await pay(sessionIdOf(alone));
                assert.equal((await Booking.findById(body.bookingId)).status, 'paid');
            }
        });
    });

    describe('rows written before this version', () => {
        // Field for field what 8d4a6db stored for a checkout that is open at deploy time.
        const previousVersion = async (user, seat) => {
            const { insertedId } = await Booking.collection.insertOne({
                user, show: show._id, amount: 10, bookedSeats: [seat], isPaid: false, status: 'pending',
                holdExpiresAt: new Date(Date.now() + 600000), createdAt: new Date(), updatedAt: new Date(), __v: 0,
            });
            await SeatReservation.create({
                show: show._id, seat, booking: insertedId, user, status: 'held', expiresAt: new Date(Date.now() + 600000),
            });
            const session = await stripe.checkout.sessions.create({
                line_items: [{ price_data: { currency: 'usd', unit_amount: 1000 } }],
                metadata: { bookingId: String(insertedId), userId: user },
            });
            await Booking.collection.updateOne({ _id: insertedId }, { $set: { paymentLink: session.url, checkoutSessionId: session.id } });
            return { id: insertedId, sessionId: session.id };
        };

        test('a checkout open at deploy time can be paid, replaced or cancelled', async () => {
            const paid = await previousVersion('old_paid', 'H1');
            await pay(paid.sessionId);
            assert.equal((await Booking.findById(paid.id)).status, 'paid');

            const replaced = await previousVersion('old_replaced', 'H2');
            const retry = await payNow('old_replaced', replaced.id);
            assert.equal(retry.status, 200, JSON.stringify(retry.body));
            await pay(sessionIdOf(retry));
            assert.equal((await Booking.findById(replaced.id)).status, 'paid');

            const cancelled = await previousVersion('old_cancelled', 'H3');
            assert.equal((await cancel('old_cancelled', cancelled.id)).status, 200);
            assert.equal(sessions.get(cancelled.sessionId).status, 'expired');
        });

        test('bookings without status, hold or session can be listed and cancelled, and free their seats', async () => {
            await Show.updateOne({ _id: show._id }, { $set: { occupiedSeats: { H1: 'ancient', H2: 'someone' } } });
            const { insertedId } = await Booking.collection.insertOne({
                user: 'ancient', show: show._id, amount: 10, bookedSeats: ['H1'], isPaid: false,
                createdAt: new Date(), updatedAt: new Date(), __v: 0,
            });
            const list = await send(request.get('/api/booking/my-bookings?limit=100'), 'ancient');
            assert.equal(list.body.bookings.length, 1);
            assert.equal((await cancel('ancient', insertedId)).status, 200);
            assert.deepEqual((await Show.findById(show._id).lean()).occupiedSeats, { H2: 'someone' });
        });
    });

    for (const redis of ['Redis available', 'Redis unreachable']) {
        describe(`races with ${redis}`, () => {
            before(() => {
                if (redis !== 'Redis unreachable') return;
                Object.assign(process.env, { REDIS_URL: 'redis://127.0.0.1:1', REDIS_MAX_RECONNECT_ATTEMPTS: '0' });
                redisState.client?.destroy();
                redisState.client = null;
            });

            test('40 customers for one seat: one booking', async () => {
                const results = await Promise.all(Array.from({ length: 40 }, () => book(next('solo'), ['J5'])));
                assert.equal(results.filter((res) => res.status === 201).length, 1);
                assert.deepEqual([...new Set(results.map((res) => res.status))].sort(), [201, 409]);
                assert.equal(await Booking.countDocuments({ show: show._id }), 1);
                assert.equal(await SeatReservation.countDocuments({ show: show._id }), 1);
            });

            test('overlapping seat sets never share a seat and leave no partial hold', async () => {
                const sets = [['H1', 'H2'], ['H2', 'H3'], ['H3', 'H4'], ['H4', 'H1'], ['H1', 'H2', 'H3', 'H4'], ['H02', 'H5']];
                const results = await Promise.all(Array.from({ length: 30 }, (_, index) => book(next('overlap'), sets[index % sets.length])));
                const winners = results.filter((res) => res.status === 201);
                assert.ok(winners.length >= 1);
                assert.ok(results.every((res) => [201, 409].includes(res.status)), JSON.stringify(results.map((res) => res.status)));
                const bookings = await Booking.find({ show: show._id }).lean();
                assert.equal(bookings.length, winners.length);
                const seats = bookings.flatMap((booking) => booking.bookedSeats);
                assert.equal(new Set(seats).size, seats.length);
                assert.equal(await SeatReservation.countDocuments({ show: show._id }), seats.length);
            });

            test('duplicate and distinct events for one checkout settle it once', async () => {
                const good = await book(next('events'), ['H1']);
                const goodId = sessionIdOf(good);
                const late = await book(next('events'), ['C1']);
                const lateId = sessionIdOf(late);
                await lapse(late.body.bookingId);
                assert.equal((await book(next('events'), ['C1'])).status, 201);
                for (const id of [goodId, lateId]) {
                    assert.equal(charge(id), true);
                    const same = next('evt');
                    const events = [
                        ...Array.from({ length: 4 }, () => ({ eventId: same })),
                        ...Array.from({ length: 4 }, () => ({})),
                        ...Array.from({ length: 4 }, () => ({ type: 'payment_intent.succeeded' })),
                    ];
                    const results = await Promise.all(events.map((event) => deliver(id, event)));
                    assert.ok(results.every((res) => [200, 409].includes(res.status)), JSON.stringify(results.map((res) => res.status)));
                    assert.equal(await Settlement.countDocuments({ _id: id }), 1);
                }
                assert.equal((await Booking.findById(good.body.bookingId)).status, 'paid');
                assert.equal(refundedFor(goodId), 0);
                assert.equal(refundedFor(lateId), 1500);
                await assertInvariants();
            });

            test('pay against cancel, pay-now and pay-all: every cent is a ticket or a refund', async () => {
                const outcomes = {};
                for (let round = 0; round < 24; round += 1) {
                    const user = next('payrace');
                    const held = await book(user, [`H${(round % 18) + 1}`], (round % 18 ? show : show = await newShow())._id);
                    assert.equal(held.status, 201, JSON.stringify(held.body));
                    const sessionId = sessionIdOf(held);
                    const rival = [
                        () => cancel(user, held.body.bookingId),
                        () => payNow(user, held.body.bookingId),
                        () => payAll(user),
                    ][round % 3];
                    const settle = async () => {
                        await new Promise((resolve) => setTimeout(resolve, round * 2));
                        return charge(sessionId) ? deliver(sessionId) : null;
                    };
                    const [other, webhook] = await Promise.all([rival(), settle()]);
                    assert.ok([200, 404, 409, 410].includes(other.status), JSON.stringify(other.body));
                    if (webhook) assert.equal(webhook.status, 200);
                    if (other.body.url && charge(sessionIdOf(other))) assert.equal((await deliver(sessionIdOf(other))).status, 200);
                    const { status } = await Booking.findById(held.body.bookingId);
                    outcomes[`${webhook ? 'paid' : 'link dead'} -> ${status}`] = (outcomes[`${webhook ? 'paid' : 'link dead'} -> ${status}`] || 0) + 1;
                }
                console.log(`    ${redis}: ${JSON.stringify(outcomes)}`);
                await assertInvariants();
            });

            test('a payment settling while its booking is cancelled ends as one of the two, never both', async () => {
                const outcomes = {};
                let settleMs = 40;
                for (let round = 0; round < 12; round += 1) {
                    const user = next('settlerace');
                    const held = await book(user, [`H${round + 1}`]);
                    const sessionId = sessionIdOf(held);
                    // Stripe had taken the money although the link could still be expired.
                    sessions.get(sessionId).paid = true;
                    // Sweep the cancellation across the time the webhook needs.
                    const startedAt = performance.now();
                    const [webhook, cancelled] = await Promise.all([
                        deliver(sessionId).then((res) => {
                            settleMs = performance.now() - startedAt;
                            return res;
                        }),
                        new Promise((resolve) => setTimeout(resolve, (settleMs * round) / 12))
                            .then(() => cancel(user, held.body.bookingId)),
                    ]);
                    assert.equal(webhook.status, 200);
                    const { status } = await Booking.findById(held.body.bookingId);
                    assert.equal(cancelled.status, status === 'paid' ? 409 : 200, JSON.stringify(cancelled.body));
                    assert.equal(refundedFor(sessionId), status === 'paid' ? 0 : 1000);
                    outcomes[status] = (outcomes[status] || 0) + 1;
                }
                console.log(`    ${redis}: ${JSON.stringify(outcomes)}`);
                await assertInvariants();
            });
        });
    }
});
