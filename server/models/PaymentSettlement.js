import mongoose from 'mongoose';

// Stripe may deliver several event IDs for one paid Checkout Session.
// Its _id pins the outcome even after Redis evicts an event or a seat is resold.
const paymentSettlementSchema = new mongoose.Schema({
    _id: { type: String, required: true },
    eventId: { type: String, required: true },
    paymentIntent: String,
    refundCents: { type: Number, required: true, min: 0 },
    unfulfilled: [{ _id: false, bookingId: String, reason: String }],
    refundSubmittedAt: Date,
    refundAttemptedAt: Date,
}, { timestamps: true, versionKey: false });

paymentSettlementSchema.index({ refundSubmittedAt: 1, updatedAt: 1 }, {
    partialFilterExpression: { refundCents: { $gt: 0 } },
});

export default mongoose.model('PaymentSettlement', paymentSettlementSchema);
