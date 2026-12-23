/**
 * SillyTavernchat Module - Password Management Routes
 * Allows OAuth users to set a password for username/password login.
 */
import express from 'express';
import crypto from 'node:crypto';
import storage from 'node-persist';
import { toKey, getPasswordSalt, getPasswordHash, setSessionUser, endAllUserSessions } from '../../../users.js';
import { getUserMeta, setUserMeta } from '../../user-metadata.js';

export const router = express.Router();

const PASSWORD_FAIL_WINDOW_MS = 5 * 60 * 1000;
const PASSWORD_MAX_FAILS = 10;
const passwordFailures = new Map();

function isPasswordRateLimited(handle) {
    const now = Date.now();
    const list = (passwordFailures.get(handle) || []).filter(ts => now - ts < PASSWORD_FAIL_WINDOW_MS);
    passwordFailures.set(handle, list);
    return list.length >= PASSWORD_MAX_FAILS;
}

function recordPasswordFailure(handle) {
    const now = Date.now();
    const list = (passwordFailures.get(handle) || []).filter(ts => now - ts < PASSWORD_FAIL_WINDOW_MS);
    list.push(now);
    passwordFailures.set(handle, list);
}

function clearPasswordFailures(handle) {
    passwordFailures.delete(handle);
}

function safeHashEqual(a, b) {
    const bufA = Buffer.from(String(a ?? ''), 'utf8');
    const bufB = Buffer.from(String(b ?? ''), 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

function hasUserLocalPassword(user, meta) {
    if (!user?.password || user.password.length === 0) return false;
    // OAuth 新建账号写入的是随机不可猜测哈希，但用户尚未设置自己的本地密码
    if (meta?.oauthProvider && meta.hasPassword === false) return false;
    return true;
}

/**
 * Check current user's password status
 * GET /api/stc/users/password-status
 */
router.get('/password-status', async (request, response) => {
    try {
        const handle = request.user?.profile?.handle;
        if (!handle) {
            return response.status(401).send({ error: 'Not authenticated' });
        }

        // Get user from official storage
        const user = await storage.getItem(toKey(handle));
        if (!user) {
            return response.status(404).send({ error: 'User not found' });
        }

        // Check metadata for registration method
        const meta = getUserMeta(handle) || {};
        const hasPassword = hasUserLocalPassword(user, meta);

        return response.json({
            hasPassword,
            registrationMethod: meta.oauthProvider || 'local',
        });
    } catch (error) {
        console.error('[STC-MOD] Password status check error:', error);
        return response.status(500).send({ error: 'Internal server error' });
    }
});

/**
 * Set or update password for current user
 * POST /api/stc/users/set-password
 * Body: { password: string, oldPassword?: string }
 */
router.post('/set-password', async (request, response) => {
    try {
        const handle = request.user?.profile?.handle;
        if (!handle) {
            return response.status(401).send({ error: 'Not authenticated' });
        }

        const { password, oldPassword } = request.body;

        // Validate new password
        if (!password || typeof password !== 'string') {
            return response.status(400).send({
                success: false,
                error: '请提供新密码',
            });
        }

        if (password.length < 8) {
            return response.status(400).send({
                success: false,
                error: '密码长度至少需要 8 个字符',
            });
        }

        // Get user from official storage
        const user = await storage.getItem(toKey(handle));
        if (!user) {
            return response.status(404).send({
                success: false,
                error: '用户不存在',
            });
        }

        const meta = getUserMeta(handle) || {};

        // If user already has a local password, verify old password with rate limit
        const hasExistingPassword = hasUserLocalPassword(user, meta);
        if (hasExistingPassword) {
            if (isPasswordRateLimited(handle)) {
                return response.status(429).send({
                    success: false,
                    error: '密码尝试次数过多，请 5 分钟后再试',
                });
            }
            if (!oldPassword) {
                return response.status(400).send({
                    success: false,
                    error: '修改密码需要提供当前密码',
                });
            }

            // Verify old password
            const oldHash = getPasswordHash(oldPassword, user.salt);
            if (!safeHashEqual(oldHash, user.password)) {
                recordPasswordFailure(handle);
                return response.status(401).send({
                    success: false,
                    error: '当前密码不正确',
                });
            }
            clearPasswordFailures(handle);
        }

        // Generate new salt and hash
        const newSalt = getPasswordSalt();
        const newHash = getPasswordHash(password, newSalt);

        // Update user in official storage and revoke sessions on other devices (matches 1.20.1)
        user.password = newHash;
        user.salt = newSalt;
        endAllUserSessions(user);
        await storage.setItem(toKey(handle), user);

        // Keep current session valid after password/salt/sessionEpoch change
        if (request.session && request.session.handle === handle) {
            setSessionUser(request.session, user);
        }

        // Update metadata to mark password as set
        setUserMeta(handle, {
            hasPassword: true,
            passwordSetAt: Date.now(),
            registrationMethod: meta.oauthProvider || meta.registrationMethod || 'local',
        }, { immediate: true });

        console.info(`[STC-MOD] Password ${hasExistingPassword ? 'updated' : 'set'} for user:`, handle);

        return response.json({
            success: true,
            message: hasExistingPassword ? '密码修改成功' : '密码设置成功',
        });
    } catch (error) {
        console.error('[STC-MOD] Set password error:', error);
        return response.status(500).send({
            success: false,
            error: '服务器错误，请稍后重试',
        });
    }
});

/**
 * Verify password for current user (used when changing password)
 * POST /api/stc/users/verify-password
 * Body: { password: string }
 */
router.post('/verify-password', async (request, response) => {
    try {
        const handle = request.user?.profile?.handle;
        if (!handle) {
            return response.status(401).send({ error: 'Not authenticated' });
        }

        if (isPasswordRateLimited(handle)) {
            return response.status(429).send({
                success: false,
                error: '密码尝试次数过多，请 5 分钟后再试',
            });
        }

        const { password } = request.body;

        if (!password) {
            return response.status(400).send({
                success: false,
                error: '请提供密码',
            });
        }

        // Get user from official storage
        const user = await storage.getItem(toKey(handle));
        if (!user) {
            return response.status(404).send({
                success: false,
                error: '用户不存在',
            });
        }

        const meta = getUserMeta(handle) || {};

        // Check if user has a local password
        if (!hasUserLocalPassword(user, meta)) {
            return response.status(400).send({
                success: false,
                error: '账户未设置密码',
            });
        }

        // Verify password
        const hash = getPasswordHash(password, user.salt);
        const isValid = safeHashEqual(hash, user.password);
        if (!isValid) {
            recordPasswordFailure(handle);
        } else {
            clearPasswordFailures(handle);
        }

        return response.json({
            success: true,
            valid: isValid,
        });
    } catch (error) {
        console.error('[STC-MOD] Verify password error:', error);
        return response.status(500).send({
            success: false,
            error: '服务器错误，请稍后重试',
        });
    }
});
