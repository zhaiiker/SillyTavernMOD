/**
 * SillyTavernchat Module - User Expiration Check Middleware
 * Checks if the logged-in user's account has expired.
 * Must be registered AFTER setUserDataMiddleware.
 */
import { isUserExpired, getUserMeta } from '../user-metadata.js';
import { getStcConfig } from '../config.js';

/**
 * Express middleware that checks user account expiration.
 * If invitation codes are enabled and the user is expired, returns 401.
 */
export function expirationCheckMiddleware(req, res, next) {
    // Only check if invitation codes (subscription) system is enabled
    if (!getStcConfig('enableInvitationCodes', false)) {
        return next();
    }

    // Skip for unauthenticated requests
    if (!req.user?.profile?.handle) {
        return next();
    }

    // 允许已过期用户正常调用登出接口
    if (req.path === '/api/users/logout') {
        return next();
    }

    const handle = req.user.profile.handle;

    // Skip for admin users
    if (req.user.profile.admin) {
        return next();
    }

    if (isUserExpired(handle)) {
        const meta = getUserMeta(handle);
        const purchaseLink = getStcConfig('purchaseLink', '');

        // Clear session to force re-login
        if (req.session) {
            req.session = null;
        }

        return res.status(401).json({
            error: true,
            expired: true,
            message: '您的账户已过期，请续费后继续使用',
            purchaseLink: purchaseLink || undefined,
            expiresAt: meta?.expiresAt,
        });
    }

    // Attach extended metadata to request for downstream use
    req.stcUserMeta = getUserMeta(handle);
    next();
}
