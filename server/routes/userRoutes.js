import express from 'express';
import { requireUser } from '../middleware/auth.js';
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

userRouter.get('/bookings', requireUser, getUserBookings)
userRouter.post('/update-favorite', requireUser, updateFavorite)
userRouter.get('/favorites', requireUser, getFavorites)
userRouter.get('/profiles', requireUser, getProfiles)
userRouter.post('/profiles', requireUser, createProfile)
userRouter.patch('/profiles/:profileId', requireUser, updateProfile)
userRouter.delete('/profiles/:profileId', requireUser, deleteProfile)
userRouter.post('/sync-avatar', requireUser, syncAvatar)

export default userRouter;
