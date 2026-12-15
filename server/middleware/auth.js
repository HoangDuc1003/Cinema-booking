import { clerkClient } from '@clerk/express';

// An API answers a missing sign-in with 401 JSON. Clerk's requireAuth() redirects
// to a sign-in page instead, which a fetch follows and reads as a 200.
export const requireUser = (req, res, next) => {
    if (req.auth?.()?.userId) return next();
    return res.status(401).json({ success: false, code: 'AUTHENTICATION_REQUIRED', message: 'Please sign in to continue.' });
};

export const protectAdmin = async (req, res, next) => {
    try {
        const { userId } = req.auth?.() || {};
        if (!userId) {
            return res.status(401).json({ success: false, code: 'AUTHENTICATION_REQUIRED', message: 'Not authorized.' });
        }
        const user = await clerkClient.users.getUser(userId);
        if (user.privateMetadata?.role !== 'admin') {
            return res.status(403).json({ success: false, code: 'ADMIN_REQUIRED', message: 'Not authorized.' });
        }
        return next();
    } catch (error) {
        console.error(JSON.stringify({ event: 'admin-auth-failed', errorCode: error?.code || error?.name || 'AUTH_ERROR' }));
        // Clerk answering 4xx means this user cannot be an admin. Anything else
        // (network, Clerk outage, missing keys) is ours to fix, not the user's.
        const status = Number(error?.status);
        if (status >= 400 && status < 500) {
            return res.status(401).json({ success: false, code: 'AUTHENTICATION_REQUIRED', message: 'Not authorized.' });
        }
        return res.status(503).json({
            success: false,
            code: 'AUTH_UNAVAILABLE',
            message: 'Admin access cannot be checked right now. Please try again.',
        });
    }
};
