// @ts-check
import { createHash } from 'node:crypto';
import { AppError, ErrorCode } from '../../core/errors.js';
import { normalizeSeats } from '../../services/seatService.js';

/** @typedef {import('./contracts.js').Reservation} Reservation */

/**
 * The unique user + key index is written with the hold. A read on retry
 * returns the original booking in its current state, even after cancellation.
 * @param {import('./contracts.js').ReservationPort} repository
 * @param {import('./contracts.js').ReservationRequest} request
 * @returns {Promise<{ created: boolean, data: import('./contracts.js').ReservationDto }>}
 */
export async function reserve(repository, { userId, showId, seats, requestKey }) {
    const key = requestKey && createHash('sha256').update(requestKey).digest('hex');
    const findPrevious = () => key ? repository.findByKey(userId, key) : null;
    let booking = await findPrevious();
    let created = false;
    if (!booking) {
        try {
            ({ booking } = await repository.hold({ userId, showId, seats, requestKey: key }));
            created = true;
        } catch (error) {
            // Another transaction may have committed while this request waited.
            booking = await findPrevious();
            if (!booking) throw error;
        }
    }
    if (!created) {
        let canonical;
        try {
            canonical = normalizeSeats(seats);
        } catch {
            throw new AppError(400, ErrorCode.VALIDATION_ERROR, 'Invalid seat selection.');
        }
        if (String(booking.show) !== showId.toLowerCase() || canonical.join() !== booking.bookedSeats.join()) {
            throw new AppError(409, ErrorCode.IDEMPOTENCY_KEY_REUSED,
                'This idempotency key was already used for a different reservation.');
        }
    }
    return { created, data: toDto(booking) };
}

/** @param {Reservation} booking */
const toDto = (booking) => ({
    bookingId: String(booking._id),
    showId: String(booking.show),
    bookedSeats: booking.bookedSeats,
    // A lapsed hold stays 'pending' in MongoDB until someone else wants the seats.
    status: booking.status === 'pending' && booking.holdExpiresAt <= new Date() ? 'expired' : booking.status,
    amount: booking.amount,
    holdExpiresAt: booking.holdExpiresAt,
});
