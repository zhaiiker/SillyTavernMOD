/**
 * SillyTavernchat Module - CSRF Exemption
 * Defines which custom paths should skip CSRF protection.
 */

// 仅对未登录的公开写操作接口及无状态修改的轻量心跳豁免 CSRF，
// 其余登录后状态变更接口（论坛、角色卡广场、续费、签到、存储码等）均由 CSRF 中间件保护。
const EXEMPT_PATHS = [
    '/api/stc/users/heartbeat',
    '/api/stc/users/renew-expired',
    '/api/stc/users/register',
    '/api/stc/users/send-verification',
    '/api/stc/oauth/complete-registration',
];

/**
 * Check if a request should skip CSRF protection
 * @param {import('express').Request} req
 * @returns {boolean}
 */
export function shouldSkipCsrf(req) {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
        return false; // GET/HEAD/OPTIONS already bypassed by csrf-sync
    }

    if (EXEMPT_PATHS.includes(req.path)) return true;

    return false;
}
