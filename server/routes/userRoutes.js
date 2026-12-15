import express from 'express';
import { z } from 'zod';
import { requireUser } from '../middleware/auth.js';
import { movieId, validate } from '../middleware/validate.js';
import { myBookingsSchema } from './bookingRoutes.js';
import {
    createProfile,
    deleteProfile,
    getFavorites,
    getProfiles,
    getUserBookings,
    syncAvatar,
    updateFavorite,
    updateProfile,
} from '../controllers/userController.js';

const userRouter = express.Router();
// Profile bodies are checked field by field in userProfileService.
const profileIdParam = { params: z.object({ profileId: z.string().trim().min(1).max(64) }) };

userRouter.get('/bookings', requireUser, validate(myBookingsSchema), getUserBookings)
userRouter.post('/update-favorite', requireUser, validate({ body: z.object({ movieId }) }), updateFavorite)
userRouter.get('/favorites', requireUser, getFavorites)
userRouter.get('/profiles', requireUser, getProfiles)
userRouter.post('/profiles', requireUser, createProfile)
userRouter.patch('/profiles/:profileId', requireUser, validate(profileIdParam), updateProfile)
userRouter.delete('/profiles/:profileId', requireUser, validate(profileIdParam), deleteProfile)
userRouter.post('/sync-avatar', requireUser, syncAvatar)

export default userRouter;
