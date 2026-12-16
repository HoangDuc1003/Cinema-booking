import { createHash } from 'node:crypto';
import { clerkClient } from '@clerk/express';
import { ErrorCode } from '../core/errors.js';
import { logFailure } from '../core/logger.js';
import { sendFailure } from '../core/response.js';

// Clerk verifies the signature, expiry and authorized parties. Its middleware
// also recognizes machine tokens. Our user resources require a session, with
// explicit issuer and audience checks when the deployment pins those claims.
const userSession = (req) => {
    const auth = req.auth?.();
    if (!auth?.userId || (auth.tokenType && auth.tokenType !== 'session_token')) return null;
    const { issuer, audience } = req.app?.locals?.clerkSession || {};
    if (issuer && auth.sessionClaims?.iss !== issuer) return null;
    if (audience && ![auth.sessionClaims?.aud].flat().includes(audience)) return null;
    return auth;
};

const unauthorized = (req, res) => sendFailure(res, 401, {
    code: ErrorCode.AUTHENTICATION_REQUIRED,
    message: 'Please sign in to continue.',
    requestId: req.requestId,
});

// Clerk's requireAuth redirects to a sign-in page, which fetch sees as a 200.
export const requireUser = (req, res, next) => userSession(req) ? next() : unauthorized(req, res);

const loadAdminAccess = async (auth, write) => {
    // Admin writes also check revocation with Clerk. Reads only need the fresh
    // role check. Keep the provider wait bounded in either case.
    let timer;
    const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Admin check timed out')), 5000);
        timer.unref();
    });
    try {
        return await Promise.race([
            Promise.all([
                clerkClient.users.getUser(auth.userId),
                write && auth.sessionId ? clerkClient.sessions.getSession(auth.sessionId) : null,
            ]),
            deadline,
        ]);
    } finally {
        clearTimeout(timer);
    }
};

export const protectAdmin = async (req, res, next) => {
    const auth = userSession(req);
    if (!auth) return unauthorized(req, res);
    const write = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    if (write && auth.tokenType === 'session_token' && !auth.sessionId) return unauthorized(req, res);
    try {
        const [user, session] = await loadAdminAccess(auth, write);
        if (write && auth.sessionId && (session?.status !== 'active' || session.userId !== auth.userId)) {
            return unauthorized(req, res);
        }
        if (user.banned || user.locked || user.privateMetadata?.role !== 'admin') {
            return sendFailure(res, 403, {
                code: ErrorCode.ADMIN_REQUIRED,
                message: 'Not authorized.',
                requestId: req.requestId,
            });
        }
    } catch (error) {
        // A missing user/session invalidates the login. Service credentials,
        // provider quotas and network failures must not log out the customer.
        if (Number(error?.status) === 404) return unauthorized(req, res);
        logFailure('admin-auth-failed', error, { requestId: req.requestId });
        return sendFailure(res, 503, {
            code: ErrorCode.AUTH_UNAVAILABLE,
            message: 'Admin access cannot be checked right now. Please try again.',
            requestId: req.requestId,
        });
    }
    if (write) req.adminActor = createHash('sha256').update(auth.userId).digest('hex').slice(0, 16);
    return next();
};
