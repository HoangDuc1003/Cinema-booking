import express from 'express';
import { createBooking, getOccupiedSeats, getUserBookings, payNowBooking, deleteBooking, payAllBookings } from '../controllers/bookingController.js';
import { requireUser } from '../middleware/auth.js';
import { limitPerUser } from '../services/rateLimitService.js';

const bookingRouter = express.Router();
// Each write may lock a show and call Stripe, so one user gets a few a minute.
const limitBookingWrites = limitPerUser('booking-write', { limit: 10, windowSeconds: 60 });

bookingRouter.post('/create', requireUser, limitBookingWrites, createBooking);
bookingRouter.post('/pay-now', requireUser, limitBookingWrites, payNowBooking);
bookingRouter.post('/pay-all', requireUser, limitBookingWrites, payAllBookings);
bookingRouter.delete('/:id', requireUser, limitBookingWrites, deleteBooking);
bookingRouter.get('/seat/:showId', getOccupiedSeats);
bookingRouter.get('/my-bookings', requireUser, getUserBookings);

export default bookingRouter;
