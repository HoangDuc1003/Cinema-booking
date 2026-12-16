import mongoose from "mongoose";

const bookingSchema = new mongoose.Schema ({
    user : {type: String , required:true,ref:'User'},
    show : {type: mongoose.Schema.Types.ObjectId , required:true,ref:'Show'},
    amount : {type: Number , required:true},
    bookedSeats : [{type: String , required:true}],
    isPaid : {type: Boolean , default:false},
    status: {type: String, enum: ['pending', 'paid', 'expired', 'cancelled'], default: 'pending', index: true},
    cancelledAt: {type: Date},
    requestKey: { type: String, select: false },
    holdExpiresAt: {type: Date, required: true, index: true},
    paymentLink : {type: String},
    // The open checkout, expired before a new one is made or the booking is cancelled.
    checkoutSessionId: {type: String},
    // Which checkout paid it, so a second paid checkout is recognised and refunded.
    paidCheckoutSessionId: {type: String},
},{timestamps:true})

bookingSchema.index({ user: 1, isPaid: 1, createdAt: -1 });
bookingSchema.index({ user: 1, requestKey: 1 }, {
    unique: true,
    partialFilterExpression: { requestKey: { $type: 'string' } },
});
bookingSchema.index({ user: 1, status: 1, holdExpiresAt: 1 });
bookingSchema.index({ user: 1, createdAt: -1, _id: -1 });
bookingSchema.index({ user: 1, status: 1, createdAt: -1, _id: -1 });
bookingSchema.index({ createdAt: -1, _id: -1 });
bookingSchema.index({ status: 1, createdAt: -1, _id: -1 });
bookingSchema.index({ show: 1, status: 1 });

const Booking = mongoose.model("Booking",bookingSchema);

export default Booking;
