import mongoose from 'mongoose';
import Booking from '../models/Booking.js';
import SeatReservation from '../models/SeatReservation.js';
import Show from '../models/Show.js';
import { canonicalSeat } from './seatService.js';
import { invalidateSeatAvailability } from './cacheInvalidationService.js';

const change = (_id, fields) => ({ updateOne: { filter: { _id }, update: { $set: fields } } });

/** Never decide which of two claims on a historical seat should win. */
export const planSeatMigration = ({ occupiedSeats = {}, reservations, bookings }) => {
    const occupied = {};
    const inventory = new Set();
    const sold = new Set();
    const reservationWrites = [];
    const bookingWrites = [];
    let changed = false;

    for (const [raw, owner] of Object.entries(occupiedSeats)) {
        const seat = canonicalSeat(raw);
        if (Object.hasOwn(occupied, seat)) throw new Error('Duplicate occupied seat');
        occupied[seat] = owner;
        if (raw !== seat) changed = true;
    }
    for (const row of reservations) {
        const seat = canonicalSeat(row.seat);
        if (inventory.has(seat)) throw new Error('Duplicate reservation');
        if (Object.hasOwn(occupied, seat) && (row.status !== 'confirmed' || occupied[seat] !== row.user)) {
            throw new Error('Conflicting seat owners');
        }
        inventory.add(seat);
        if (seat !== row.seat) reservationWrites.push(change(row._id, { seat }));
    }
    for (const booking of bookings) {
        const seats = booking.bookedSeats.map(canonicalSeat);
        if (new Set(seats).size !== seats.length) throw new Error('Duplicate booked seat');
        if (booking.isPaid) {
            for (const seat of seats) {
                if (sold.has(seat) || (Object.hasOwn(occupied, seat) && occupied[seat] !== booking.user)) {
                    throw new Error('Conflicting paid tickets');
                }
                sold.add(seat);
            }
        }
        if (seats.some((seat, index) => seat !== booking.bookedSeats[index])) {
            bookingWrites.push(change(booking._id, { bookedSeats: seats }));
        }
    }
    return { bookingWrites, reservationWrites, occupiedSeats: changed ? occupied : null };
};

const inspect = async (showId, session) => {
    const show = await Show.findById(showId).select('occupiedSeats movie').session(session).lean();
    if (!show) throw new Error('Missing show');
    const reservations = await SeatReservation.find({ show: showId }).select('seat status user').session(session).lean();
    const bookings = await Booking.find({ show: showId }).select('bookedSeats isPaid user').session(session).lean();
    const plan = planSeatMigration({ occupiedSeats: show.occupiedSeats, reservations, bookings });
    const { bookingWrites, reservationWrites, occupiedSeats } = plan;
    const changed = bookingWrites.length + reservationWrites.length + Number(Boolean(occupiedSeats));
    if (session && changed) {
        // Raw collections preserve timestamps on historical records.
        if (bookingWrites.length) await Booking.collection.bulkWrite(bookingWrites, { session });
        if (reservationWrites.length) await SeatReservation.collection.bulkWrite(reservationWrites, { session });
        if (occupiedSeats) await Show.collection.updateOne({ _id: show._id }, { $set: { occupiedSeats } }, { session });
    }
    return { changed, movieId: show.movie };
};

export const migrateShowSeats = async (showId, { apply = false } = {}) => {
    const result = apply
        ? await mongoose.connection.transaction((session) => inspect(showId, session))
        : await inspect(showId, null);
    if (apply && result.changed) await invalidateSeatAvailability({ showId, movieId: result.movieId });
    return result.changed;
};
