import express from 'express';
import { z } from 'zod';
import { protectAdmin, requireUser } from '../middleware/auth.js';
import { objectId, paginationQuery, validate } from '../middleware/validate.js';
import { limitPerIp, limitPerUser } from '../services/rateLimitService.js';
import { createReservation } from '../modules/bookings/reserveController.js';
import { listMovies, listShowtimes, movieList, showtimeList } from '../modules/catalog/publicCatalog.js';
import {
    deleteBooking, getOccupiedSeats, getUserBookings, payAllBookings, payNowBooking,
} from '../controllers/bookingController.js';
import { addShow, getCinemas } from '../controllers/showController.js';
import { getAllBookings, getAllShows } from '../controllers/adminController.js';
import {
    bookingIdParam, createBookingSchema, limitBookingWrites, limitSeatAvailability, myBookingsSchema,
} from './bookingRoutes.js';
import { adminBookingsQuery, adminShowsQuery } from './adminRoutes.js';
import { addShowSchema } from './showRoutes.js';
import { buildOpenApi } from './v1OpenApi.js';

const v1Router = express.Router();
const noQuery = z.strictObject({});
const noInput = { body: z.strictObject({}), query: noQuery };
const writes = [requireUser, limitBookingWrites];
const limitMovies = limitPerIp('movie-search', { limit: 30, windowSeconds: 60 });
const limitAdmin = limitPerUser('admin-write', { limit: 20, windowSeconds: 60 });
const adminList = ({ query }) => validate({ query: query.extend(paginationQuery().shape) });

v1Router.post('/bookings', ...writes, validate({ ...createBookingSchema, query: noQuery }), createReservation);
v1Router.get('/me/bookings', requireUser, validate(myBookingsSchema), getUserBookings);
v1Router.post('/bookings/:id/checkout', ...writes, validate({ ...bookingIdParam, ...noInput }), (req, res) => {
    req.body = { bookingId: req.params.id };
    return payNowBooking(req, res);
});
v1Router.post('/checkout/batch', ...writes, validate(noInput), payAllBookings);
v1Router.post('/bookings/:id/cancel', ...writes, validate({ ...bookingIdParam, ...noInput }), deleteBooking);
v1Router.get('/showtimes/:showId/seats', limitSeatAvailability,
    validate({ params: z.strictObject({ showId: objectId }), query: noQuery }), getOccupiedSeats);

v1Router.get('/movies', limitMovies, validate(movieList), listMovies);
v1Router.get('/showtimes', validate(showtimeList), listShowtimes);
v1Router.post('/showtimes', protectAdmin, limitAdmin, validate({ ...addShowSchema, query: noQuery }), addShow);
v1Router.get('/cinemas', validate({ query: noQuery }), getCinemas);

v1Router.use('/admin', protectAdmin);
v1Router.get('/admin/bookings', adminList(adminBookingsQuery), getAllBookings);
v1Router.get('/admin/showtimes', adminList(adminShowsQuery), getAllShows);

const openApi = buildOpenApi(v1Router);
v1Router.get('/openapi.json', (_req, res) => res.json(openApi));

export default v1Router;
