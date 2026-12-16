import { logFailure } from '../core/logger.js';
import { settlePaidCheckout } from '../services/stripeSettlementService.js';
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
                    confirmedBookings = await settlePaidCheckout(stripe, checkout, event.id);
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
        logFailure('stripe-webhook-failed', error, { requestId: req.requestId, status });
        return res.status(status).json({ error: 'Webhook processing failed.' });
    }
};
