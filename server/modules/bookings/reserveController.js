// @ts-check
import Booking from '../../models/Booking.js';
import { BookingConflictError } from '../../services/bookingConflictService.js';
import { LockBusyError } from '../../services/lockService.js';
import { holdSeats } from '../../services/bookingService.js';
import { AppError, ErrorCode } from '../../core/errors.js';
import { sendSuccess } from '../../core/response.js';
import { reserve } from './reserve.js';

/** @type {import('./contracts.js').ReservationPort} */
const reservations = {
    hold: holdSeats,
    findByKey: (userId, requestKey) => Booking.findOne({ user: userId, requestKey })
        .select('show bookedSeats status amount holdExpiresAt').lean().exec(),
};

/**
 * @param {import('../../core/contracts.js').ApiRequest<{ showId: string, selectedSeats: string[] }> & { auth(): { userId: string } }} req
 * @param {import('../../core/contracts.js').TypedResponse<import('./contracts.js').ReservationDto>} res
 */
export const createReservation = async (req, res) => {
    const requestKey = req.get('Idempotency-Key');
    if (requestKey !== undefined && !/^[A-Za-z0-9._:-]{1,128}$/.test(requestKey)) {
        throw new AppError(400, ErrorCode.VALIDATION_ERROR, 'Invalid Idempotency-Key.');
    }
    try {
        const { created, data } = await reserve(reservations, {
            userId: req.auth().userId,
            showId: req.body.showId,
            seats: req.body.selectedSeats,
            requestKey,
        });
        return sendSuccess(res, created ? 201 : 200, data);
    } catch (error) {
        if (error instanceof BookingConflictError) {
            throw new AppError(409, error.code, error.message, error.bookingId
                ? { existingBookingId: error.bookingId, holdExpiresAt: error.holdExpiresAt } : undefined);
        }
        if (error instanceof LockBusyError) throw new AppError(409, ErrorCode.BOOKING_BUSY, 'Please retry shortly.');
        throw error;
    }
};
