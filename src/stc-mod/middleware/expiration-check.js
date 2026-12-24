/**
 * SillyTavernchat Module - User Expiration Check Middleware
 * Checks if the logged-in user's account has expired.
 * Must be registered AFTER setUserDataMiddleware.
 */
import { isUserExpired, getUserMeta } from '../user-metadata.js';
import { getStcConfig } from '../config.js';
import { lockVault } from '../services/privacy-vault.js';

/**
 * Express middleware that checks user account expiration and locks vault on logout/expiry.
 * If invitation codes are enabled and the user is expired, returns 401.
 */
export function expirationCheckMiddleware(req, res, next) {
    // 用户退出登录时立即锁定隐私金库，避免新会话继承旧解锁状态
    if (req.method === 'POST' && req.path === '/api/users/logout' && req.user?.directories) {
        try {
            lockVault(req.user.directories);
        } catch { /* ignore */ }
        return next();
    }

    // Only check if invitation codes (subscription) system is enabled
    if (!getStcConfig('enableInvitationCodes', false)) {
        return next();
    }

    // Skip for unauthenticated requests
    if (!req.user?.profile?.handle) {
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

        // Clear vault cache and session to force re-login
        if (req.user?.directories) {
            try { lockVault(req.user.directories); } catch { /* ignore */ }
        }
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
