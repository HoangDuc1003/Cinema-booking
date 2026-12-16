import express from 'express';
import { z } from 'zod';
import { createBooking, getOccupiedSeats, getUserBookings, payNowBooking, deleteBooking, payAllBookings } from '../controllers/bookingController.js';
import { requireUser } from '../middleware/auth.js';
import { objectId, paginationQuery, validate } from '../middleware/validate.js';
import { limitPerIp, limitPerUser } from '../services/rateLimitService.js';

const bookingRouter = express.Router();
// Each write may lock a show and call Stripe, so one user gets a few a minute.
export const limitBookingWrites = limitPerUser('booking-write', { limit: 10, windowSeconds: 60 });
// The seat page polls every five seconds, and one address can serve many customers.
export const limitSeatAvailability = limitPerIp('seat-availability', { limit: 300, windowSeconds: 60 });

export const createBookingSchema = {
    body: z.strictObject({
        showId: objectId,
        // Shape only; normalizeSeats checks each seat against the real hall layout.
        selectedSeats: z.array(z.string().trim().min(2).max(4)).min(1).max(8),
    }),
};
const bookingIdBody = { body: z.strictObject({ bookingId: objectId }) };
export const bookingIdParam = { params: z.strictObject({ id: objectId }) };
export const myBookingsSchema = {
    query: paginationQuery({ defaultLimit: 20, maxLimit: 100 }).extend({
        status: z.enum(['pending', 'paid', 'expired']).optional(),
        sortBy: z.literal('createdAt').optional(),
        sortOrder: z.enum(['asc', 'desc']).optional(),
    }).strict(),
};

bookingRouter.post('/create', requireUser, limitBookingWrites, validate(createBookingSchema), createBooking);
bookingRouter.post('/pay-now', requireUser, limitBookingWrites, validate(bookingIdBody), payNowBooking);
bookingRouter.post('/pay-all', requireUser, limitBookingWrites, validate({ body: z.strictObject({}) }), payAllBookings);
bookingRouter.delete('/:id', requireUser, limitBookingWrites, validate(bookingIdParam), deleteBooking);
bookingRouter.get('/seat/:showId', limitSeatAvailability, validate({ params: z.object({ showId: objectId }) }), getOccupiedSeats);
bookingRouter.get('/my-bookings', requireUser, validate(myBookingsSchema), getUserBookings);

export default bookingRouter;
