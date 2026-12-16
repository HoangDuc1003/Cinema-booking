import { Inngest, NonRetriableError } from 'inngest';
import connectDB from '../configs/db.js';
import User from '../models/User.js';
import { reconcilePendingRefunds } from '../services/stripeSettlementService.js';
import { logFailure } from '../core/logger.js';
import { getISOWeekKey, refreshWeeklyCatalog, rotateActiveCatalogSlot } from '../services/catalogRefreshService.js';
import { isShowtimeGenerationEnabled, syncNowPlayingShows } from '../services/nowPlayingShowSyncService.js';


// Gracefully handle missing Inngest keys (avoids crashing on Vercel)
let inngest;
let functions = [];

const executeCatalogRefresh = async (options) => {
    try {
        return await refreshWeeklyCatalog(options);
    } catch (error) {
        if (error?.transient) throw error;
        return { success: false, permanent: true, errorCode: error?.code || 'CATALOG_REFRESH_FAILED' };
    }
};

// The ID goes into a MongoDB filter, where an object would be an operator.
const requireClerkUserId = ({ id }) => {
    if (typeof id !== 'string' || !id) throw new NonRetriableError('The Clerk event has no valid user ID.');
    return id;
};

try {
    // Create Inngest client
    inngest = new Inngest({ id: "Cinema-booking" });

    const reconcileRefunds = inngest.createFunction(
        {
            id: 'reconcile-booking-refunds',
            triggers: [{ cron: '*/10 * * * *' }],
            concurrency: { limit: 1 },
            retries: 1,
        },
        async ({ step }) => step.run('retry-pending-refunds', async () => {
            await connectDB();
            return reconcilePendingRefunds();
        }),
    );

    // Background job: Weekly catalog refresh
    const weeklyCatalogRefresh = inngest.createFunction(
        {
            id: "weekly-catalog-refresh",
            triggers: [{ cron: "TZ=Asia/Ho_Chi_Minh 0 3 * * 1" }],
            retries: 3,
            concurrency: { limit: 1, key: '"catalog-refresh"', scope: 'env' },
        },
        async ({ event, step }) => {
            await connectDB();
            const scheduledAt = new Date(event?.ts || Date.now());
            const runId = `cron:${getISOWeekKey(scheduledAt)}:${scheduledAt.toISOString()}`;
            return step.run('refresh-weekly-catalog', () => executeCatalogRefresh({
                source: 'cron',
                runId,
                requestedBy: 'inngest-cron',
                now: scheduledAt,
            }));
        }
    );

    const requestedCatalogRefresh = inngest.createFunction(
        {
            id: 'requested-catalog-refresh',
            retries: 3,
            concurrency: { limit: 1, key: '"catalog-refresh"', scope: 'env' },
            triggers: [{ event: 'catalog/refresh.requested' }],
        },
        async ({ event, step }) => {
            await connectDB();
            const { runId, dryRun, requestedBy } = event.data;
            return step.run('refresh-requested-catalog', () => executeCatalogRefresh({
                source: 'admin',
                runId,
                dryRun: Boolean(dryRun),
                requestedBy,
            }));
        },
    );

    // Background job: Rotate active catalog slot
    const rotateActiveCatalogSlotJob = inngest.createFunction(
        { id: "rotate-active-catalog-slot", triggers: [{ cron: "TZ=Asia/Ho_Chi_Minh 0 8,20 * * *" }] },
        async ({ event }) => {
            await connectDB();
            const scheduledAt = new Date(event?.ts || Date.now());
            try {
                const result = await rotateActiveCatalogSlot(scheduledAt);
                console.info(JSON.stringify({
                    event: 'catalog-slot-rotation',
                    jobId: 'rotate-active-catalog-slot',
                    scheduledAt: scheduledAt.toISOString(),
                    ...result,
                }));
                return { success: true, ...result };
            } catch (error) {
                console.error(JSON.stringify({
                    event: 'catalog-slot-rotation-failed',
                    jobId: 'rotate-active-catalog-slot',
                    scheduledAt: scheduledAt.toISOString(),
                    errorCode: error?.code || error?.name || 'UNKNOWN',
                }));
                throw error;
            }
        }
    );

    const syncVnNowPlayingShows = inngest.createFunction(
        {
            id: 'sync-vn-now-playing-shows',
            triggers: [{ cron: 'TZ=Asia/Ho_Chi_Minh 5 0,12 * * *' }],
            retries: 3,
            concurrency: { limit: 1, key: '"vn-now-playing-shows"', scope: 'env' },
        },
        async ({ event, step }) => {
            if (!isShowtimeGenerationEnabled()) return { skipped: true };
            await connectDB();
            const scheduledAt = new Date(event?.ts || Date.now());
            return step.run('sync-vn-now-playing-shows', () => syncNowPlayingShows({
                now: scheduledAt,
                requestedBy: 'inngest-cron',
            }));
        },
    );

    // Sync user creation from Clerk to MongoDB
    const syncUserCreation = inngest.createFunction(
        {
            id: 'sync-user-from-clerk',
            triggers: [{ event: 'clerk/user.created' }]
        },
        async ({ event }) => {
            const id = requireClerkUserId(event.data);
            await connectDB();

            const { first_name, last_name, email_addresses, image_url } = event.data;

            const userData = {
                _id: id,
                email: email_addresses?.[0]?.email_address || '',
                name: `${first_name || ''} ${last_name || ''}`.trim() || 'User',
                image: image_url || ''
            };

            await User.create(userData);
            return { success: true, userId: id };
        }
    );

    // Delete user from MongoDB when deleted in Clerk
    const syncUserDeletion = inngest.createFunction(
        {
            id: 'delete-user-with-clerk',
            triggers: [{ event: 'clerk/user.deleted' }]
        },
        async ({ event }) => {
            const id = requireClerkUserId(event.data);
            await connectDB();

            const result = await User.findByIdAndDelete(id);
            return { success: true, deleted: !!result, userId: id };
        }
    );

    // Update user in MongoDB when updated in Clerk
    const syncUserUpdation = inngest.createFunction(
        {
            id: 'update-user-from-clerk',
            triggers: [{ event: 'clerk/user.updated' }]
        },
        async ({ event }) => {
            const id = requireClerkUserId(event.data);
            await connectDB();

            const { first_name, last_name, email_addresses, image_url } = event.data;

            const userData = {
                email: email_addresses?.[0]?.email_address || '',
                name: `${first_name || ''} ${last_name || ''}`.trim() || 'User',
                image: image_url || ''
            };

            await User.findByIdAndUpdate(id, userData);
            return { success: true, userId: id };
        }
    );

    // Export all functions for the Inngest serve handler
    functions = [
        reconcileRefunds,
        syncUserCreation,
        syncUserDeletion,
        syncUserUpdation,
        weeklyCatalogRefresh,
        requestedCatalogRefresh,
        rotateActiveCatalogSlotJob,
        syncVnNowPlayingShows,
    ];
} catch (error) {
    logFailure('inngest-init-failed', error);
    // Create a minimal dummy client so the serve() handler doesn't crash
    inngest = { id: 'Cinema-booking' };
}

export { inngest, functions };
