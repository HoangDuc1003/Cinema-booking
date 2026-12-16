import express from 'express';
import { z } from 'zod';
import { requireUser } from '../middleware/auth.js';
import { movieId, validate } from '../middleware/validate.js';
import { myBookingsSchema } from './bookingRoutes.js';
import { ALLOWED_PROFILE_AVATARS } from '../services/userProfileService.js';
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
const profileIdParam = { params: z.object({ profileId: z.string().trim().min(1).max(64) }) };
const profile = z.strictObject({
    name: z.string().trim().min(1).max(128),
    avatarId: z.enum(ALLOWED_PROFILE_AVATARS),
    isKids: z.boolean().optional(),
});
const profileChanges = profile.partial().refine((body) => Object.keys(body).length > 0);

userRouter.get('/bookings', requireUser, validate(myBookingsSchema), getUserBookings)
userRouter.post('/update-favorite', requireUser, validate({ body: z.object({ movieId }) }), updateFavorite)
userRouter.get('/favorites', requireUser, getFavorites)
userRouter.get('/profiles', requireUser, getProfiles)
userRouter.post('/profiles', requireUser, validate({ body: profile }), createProfile)
userRouter.patch('/profiles/:profileId', requireUser, validate({ ...profileIdParam, body: profileChanges }), updateProfile)
userRouter.delete('/profiles/:profileId', requireUser, validate(profileIdParam), deleteProfile)
userRouter.post('/sync-avatar', requireUser, syncAvatar)

export default userRouter;
