import assert from 'node:assert/strict';
import test from 'node:test';
import { functions } from '../inngest/index.js';

test('Clerk user events with a missing or operator-shaped ID never reach the database', async () => {
    for (const jobId of ['sync-user-from-clerk', 'update-user-from-clerk', 'delete-user-with-clerk']) {
        const job = functions.find((fn) => fn.opts.id === jobId);
        for (const id of [{ $ne: null }, undefined, '']) {
            await assert.rejects(job.fn({ event: { data: { id } } }), /valid user ID/);
        }
    }
});

test('catalog refresh and slot rotation jobs are registered with production schedules', () => {
    const byId = new Map(functions.map((fn) => [fn.opts?.id, fn]));
    // Check the actual SDK registration. An unused opts.cron property silently registers no trigger.
    const triggers = (id) => byId.get(id).getConfig({ baseUrl: new URL('https://example.test/api/inngest') })[0].triggers;
    assert.deepEqual(triggers('weekly-catalog-refresh'), [{ cron: 'TZ=Asia/Ho_Chi_Minh 0 3 * * 1' }]);
    assert.deepEqual(triggers('rotate-active-catalog-slot'), [{ cron: 'TZ=Asia/Ho_Chi_Minh 0 8,20 * * *' }]);
    assert.deepEqual(triggers('sync-vn-now-playing-shows'), [{ cron: 'TZ=Asia/Ho_Chi_Minh 5 0,12 * * *' }]);
    assert.deepEqual(triggers('reconcile-booking-refunds'), [{ cron: '*/10 * * * *' }]);
    assert.ok(byId.get('weekly-catalog-refresh'));
    assert.ok(byId.get('rotate-active-catalog-slot'));
    assert.ok(byId.get('sync-vn-now-playing-shows'));
    // The Hero is poster-only: no native-video ingestion or rotation jobs remain.
    for (const removed of [
        'hero-media-requested',
        'hero-media-ingest',
        'hero-media-verify',
        'hero-pool-reconcile',
        'enrich-catalog-hero-videos',
        'daily-native-hero-rotation-refresh',
        'reconcile-hero-assets',
    ]) {
        assert.equal(byId.has(removed), false, `${removed} should no longer be registered`);
    }
});
