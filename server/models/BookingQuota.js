import mongoose from 'mongoose';

// Each user's booking transactions write the same row before reading their
// live holds, so concurrent attempts on different shows cannot both take slot 5.
// This is a write fence, not a counter to decrement on expiry or cancellation.
const bookingQuotaSchema = new mongoose.Schema({
    _id: { type: String, required: true },
    revision: { type: Number, default: 0 },
}, { versionKey: false });

export default mongoose.model('BookingQuota', bookingQuotaSchema);
