import mongoose from 'mongoose';
import Show from '../models/Show.js';
import Booking from '../models/Booking.js';
import SeatReservation from '../models/SeatReservation.js';
import { migrateShowSeats } from '../services/seatMigrationService.js';
import { getRedisClient } from '../configs/redis.js';

const main = async () => {
    const args = process.argv.slice(2);
    if (!process.env.MONGODB_URI || args.some((arg) => arg !== '--apply')) {
        console.error('Set MONGODB_URI explicitly and use npm run migrate:seat-aliases [-- --apply].');
        process.exitCode = 1;
        return;
    }
    const apply = args.includes('--apply');
    await mongoose.connect(process.env.MONGODB_URI, {
        autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 5000,
    });
    // Include orphaned bookings and reservations in the report.
    const projectShow = [{ $project: { _id: '$show' } }];
    const shows = Show.collection.aggregate([
        { $project: { _id: 1 } },
        { $unionWith: { coll: Booking.collection.name, pipeline: projectShow } },
        { $unionWith: { coll: SeatReservation.collection.name, pipeline: projectShow } },
        { $group: { _id: '$_id' } },
    ], { allowDiskUse: true });
    const report = { apply, scanned: 0, changedDocuments: 0, skippedShows: 0 };
    for await (const { _id } of shows) {
        report.scanned += 1;
        try {
            report.changedDocuments += await migrateShowSeats(_id, { apply });
        } catch (error) {
            console.error(JSON.stringify({ event: 'seat-migration-skipped', showId: _id, errorType: error.name }));
            report.skippedShows += 1;
        }
    }
    console.info(JSON.stringify(report));
    if (report.skippedShows) process.exitCode = 1;
};

try {
    await main();
} catch (error) {
    console.error(JSON.stringify({ event: 'seat-migration-failed', errorType: error.name }));
    process.exitCode = 1;
} finally {
    if (getRedisClient()?.isOpen) await getRedisClient().quit();
    await mongoose.disconnect();
}
