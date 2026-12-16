export interface ReservationRequest {
    userId: string;
    showId: string;
    seats: string[];
    requestKey?: string;
}

// Keep persistence IDs opaque. The HTTP boundary serializes them as strings.
export interface Reservation {
    _id: { toString(): string };
    show: { toString(): string };
    bookedSeats: string[];
    holdExpiresAt: Date;
    status: string;
    amount: number;
}

export interface ReservationPort {
    findByKey(userId: string, requestKey: string): Promise<Reservation | null>;
    hold(input: ReservationRequest): Promise<{ booking: Reservation }>;
}

export type ReservationDto = Pick<Reservation, 'amount' | 'status' | 'holdExpiresAt' | 'bookedSeats'> & {
    bookingId: string;
    showId: string;
};
