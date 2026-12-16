import express from 'express'
import { z } from 'zod';
import { protectAdmin } from '../middleware/auth.js';
import { movieId, paginationQuery, validate } from '../middleware/validate.js';
import { limitPerUser } from '../services/rateLimitService.js';
import {
    getAllBookings,
    getDashboardData,
    getHeroSettings,
    isAdmin,
    getAllShows,
    updateHeroSettings,
    refreshCatalogAction,
    getCatalogRefreshStatusAction,
    randomizeHeroAction,
} from '../controllers/adminController.js';

const adminRouter = express.Router();
// Every admin route needs an admin; checking once here cannot be forgotten on a new route.
adminRouter.use(protectAdmin);

const limitAdminWrites = limitPerUser('admin-write', { limit: 20, windowSeconds: 60 });
// A catalog refresh fetches hundreds of TMDB pages.
const limitCatalogRefresh = limitPerUser('catalog-refresh', { limit: 2, windowSeconds: 60 });
const adminListQuery = paginationQuery({ defaultLimit: 100, maxLimit: 100 }).strict();
const sortOrder = z.enum(['asc', 'desc']).optional();
export const adminBookingsQuery = { query: adminListQuery.extend({
    status: z.enum(['pending', 'paid', 'expired', 'cancelled']).optional(),
    sortBy: z.literal('createdAt').optional(),
    sortOrder,
}) };
export const adminShowsQuery = { query: adminListQuery.extend({
    movieId: movieId.optional(),
    sortBy: z.literal('showDateTime').optional(),
    sortOrder,
}) };
const heroSchema = {
    body: z.strictObject({
        mode: z.enum(['auto', 'manual']),
        movieIds: z.array(movieId).max(20).optional(),
    }),
};
const refreshSchema = { body: z.strictObject({ dryRun: z.boolean().optional() }) };

adminRouter.get('/is-admin', isAdmin)
adminRouter.get('/dashboard', getDashboardData)
adminRouter.get('/hero', getHeroSettings)
adminRouter.put('/hero', limitAdminWrites, validate(heroSchema), updateHeroSettings)
adminRouter.post('/hero/randomize', limitAdminWrites, randomizeHeroAction)
adminRouter.get('/all-shows', validate(adminShowsQuery), getAllShows)
adminRouter.get('/all-bookings', validate(adminBookingsQuery), getAllBookings)
adminRouter.post('/catalog/refresh', limitCatalogRefresh, validate(refreshSchema), refreshCatalogAction)
adminRouter.get('/catalog/refresh/:runId', getCatalogRefreshStatusAction)

export default adminRouter;

