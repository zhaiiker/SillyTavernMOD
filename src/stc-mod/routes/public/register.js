/**
 * SillyTavernchat Module - Registration Route
 * Handles user registration by calling the official SillyTavern /api/users/create API internally.
 */
import express from 'express';
import crypto from 'node:crypto';
import storage from 'node-persist';
import { getStcConfig } from '../../config.js';
import { setUserMeta, findUserByEmail, isUserExpired } from '../../user-metadata.js';
import * as invitationService from '../../services/invitation-codes.js';
import { isEmailServiceAvailable, sendVerificationCode } from '../../services/email-service.js';
import { applyTemplate, getTemplateMeta } from '../../services/default-template.js';
import { getDefaultLimitMiB, isStorageLimitEnabled } from '../../services/storage-quota.js';
import { toKey } from '../../../users.js';

export const router = express.Router();

const verificationCodes = new Map();
const VERIFICATION_EXPIRY = 5 * 60 * 1000; // 5 minutes
const VERIFICATION_COOLDOWN_MS = 60 * 1000; // 同邮箱 60 秒冷却
const MAX_VERIFICATION_ATTEMPTS = 5; // 最多尝试 5 次防爆破
const IP_WINDOW_MS = 15 * 60 * 1000; // 同 IP 15 分钟窗口
const IP_MAX_SENDS = 10;
const ipSendHistory = new Map();
const inFlightInviteCodes = new Set();

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SAFE_HANDLE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

function checkIpSendLimit(ip) {
    const now = Date.now();
    const list = (ipSendHistory.get(ip) || []).filter(ts => now - ts < IP_WINDOW_MS);
    if (list.length >= IP_MAX_SENDS) {
        ipSendHistory.set(ip, list);
        return false;
    }
    list.push(now);
    ipSendHistory.set(ip, list);
    return true;
}

function normalizeHandle(name) {
    return name.toLowerCase()
        .replace(/[^a-z0-9-]/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '')
        .substring(0, 32) || 'user';
}

const WEAK_NAMES = ['admin', 'root', 'system', 'test', 'null', 'undefined', 'default', 'default-user'];

// Send email verification code
router.post('/send-verification', async (req, res) => {
    try {
        const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
        const userName = typeof req.body?.userName === 'string' ? req.body.userName.trim() : '';
        if (!email || !userName) {
            return res.status(400).json({ error: '缺少必要参数' });
        }
        if (!EMAIL_RE.test(email) || email.length > 254) {
            return res.status(400).json({ error: '邮箱格式无效' });
        }

        if (!isEmailServiceAvailable()) {
            return res.status(400).json({ error: '邮件服务未启用' });
        }

        const lowerEmail = email.toLowerCase();
        const existingCode = verificationCodes.get(lowerEmail);
        if (existingCode && (Date.now() - existingCode.sentAt < VERIFICATION_COOLDOWN_MS)) {
            return res.status(429).json({ error: '发送过于频繁，请稍后再试' });
        }

        const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
        if (!checkIpSendLimit(clientIp)) {
            return res.status(429).json({ error: '请求过于频繁，请稍后再试' });
        }

        // Check if email already registered
        if (findUserByEmail(email)) {
            return res.status(400).json({ error: '该邮箱已被注册' });
        }

        const code = crypto.randomInt(100000, 1000000).toString();
        verificationCodes.set(lowerEmail, {
            code,
            sentAt: Date.now(),
            expiresAt: Date.now() + VERIFICATION_EXPIRY,
            attempts: 0,
            userName: userName.slice(0, 64),
        });

        const sent = await sendVerificationCode(email, code, userName.slice(0, 64));
        if (!sent) {
            verificationCodes.delete(lowerEmail);
            return res.status(500).json({ error: '验证码发送失败' });
        }

        res.json({ success: true });
    } catch (error) {
        console.error('[STC-MOD] Send verification error:', error);
        res.status(500).json({ error: '服务器错误' });
    }
});

// User registration
router.post('/register', async (req, res) => {
    const inviteCodeRaw = typeof req.body?.inviteCode === 'string' ? req.body.inviteCode.trim() : '';
    const inviteLockKey = inviteCodeRaw ? inviteCodeRaw.toUpperCase() : null;
    try {
        const { name, password, email, verificationCode } = req.body;

        if (!name || typeof name !== 'string' || name.trim().length < 2) {
            return res.status(400).json({ error: '用户名至少需要2个字符' });
        }

        const handle = normalizeHandle(name.trim());
        if (WEAK_NAMES.includes(handle)) {
            return res.status(400).json({ error: '该用户名不可用' });
        }

        // Validate invitation code if enabled
        if (invitationService.isEnabled()) {
            if (!inviteCodeRaw) {
                return res.status(400).json({ error: '需要邀请码' });
            }
            if (inFlightInviteCodes.has(inviteLockKey)) {
                return res.status(409).json({ error: '邀请码正在处理中，请稍后重试' });
            }
            const validation = invitationService.validateInvitationCode(inviteCodeRaw);
            if (!validation.valid) {
                return res.status(400).json({ error: validation.reason });
            }
            inFlightInviteCodes.add(inviteLockKey);
        }

        // Validate email verification if email service is enabled
        const cleanEmail = typeof email === 'string' ? email.trim() : '';
        if (isEmailServiceAvailable() && getStcConfig('email.enabled', false)) {
            if (!cleanEmail || !verificationCode) {
                return res.status(400).json({ error: '需要邮箱验证' });
            }
            const lowerEmail = cleanEmail.toLowerCase();
            const stored = verificationCodes.get(lowerEmail);
            if (!stored || Date.now() > stored.expiresAt) {
                verificationCodes.delete(lowerEmail);
                return res.status(400).json({ error: '验证码无效或已过期' });
            }
            if (stored.code !== String(verificationCode).trim()) {
                stored.attempts = (stored.attempts || 0) + 1;
                if (stored.attempts >= MAX_VERIFICATION_ATTEMPTS) {
                    verificationCodes.delete(lowerEmail);
                }
                return res.status(400).json({ error: '验证码无效或已过期' });
            }
            if (findUserByEmail(cleanEmail)) {
                return res.status(400).json({ error: '该邮箱已被注册' });
            }
            verificationCodes.delete(lowerEmail);
        }

        // Call official SillyTavern user creation API internally
        const { createUser } = await import('./register-helper.js');
        const createResult = await createUser(handle, name.trim(), typeof password === 'string' ? password : '');

        if (!createResult.success) {
            return res.status(400).json({ error: createResult.error || '创建用户失败' });
        }

        const actualHandle = String(createResult.handle);

        // Use invitation code and calculate expiration
        let expiresAt = 0;
        if (invitationService.isEnabled() && inviteCodeRaw) {
            const useResult = invitationService.useInvitationCode(inviteCodeRaw, actualHandle);
            if (useResult.success) {
                expiresAt = useResult.expiresAt ?? 0;
            }
        }

        // Save extended user metadata
        setUserMeta(actualHandle, {
            email: cleanEmail || null,
            expiresAt,
            createdAt: Date.now(),
            lastLoginAt: Date.now(),
            lastActiveAt: Date.now(),
            inviteCodeUsed: inviteCodeRaw || null,
            storageLimitMiB: isStorageLimitEnabled() ? getDefaultLimitMiB() : undefined,
            hasPassword: !!(typeof password === 'string' && password.length > 0),
            registrationMethod: 'local',
        });

        // Apply default template if exists
        if (getTemplateMeta()) {
            try {
                await applyTemplate(actualHandle, { displayName: name.trim() });
            } catch (e) {
                console.error('[STC-MOD] Apply template failed:', e.message);
            }
        }

        res.json({
            success: true,
            handle: actualHandle,
            name: name.trim(),
            expiresAt: expiresAt === 0 ? 0 : expiresAt || undefined,
        });
    } catch (error) {
        console.error('[STC-MOD] Registration error:', error);
        res.status(500).json({ error: '注册失败，请稍后重试' });
    } finally {
        if (inviteLockKey) inFlightInviteCodes.delete(inviteLockKey);
    }
});

// Renew expired user account with new invitation code
router.post('/renew-expired', async (req, res) => {
    try {
        const handle = typeof req.body?.handle === 'string' ? req.body.handle.trim() : '';
        const inviteCode = typeof req.body?.inviteCode === 'string' ? req.body.inviteCode.trim() : '';
        if (!handle || !inviteCode) {
            return res.status(400).json({ error: '缺少必要参数' });
        }

        if (!SAFE_HANDLE_RE.test(handle)) {
            return res.status(400).json({ error: '无效的用户标识' });
        }

        if (!invitationService.isEnabled()) {
            return res.status(400).json({ error: '邀请码系统未启用' });
        }

        // 严格校验目标用户真实存在、非管理员且确实处于已过期状态，防止未授权篡改他人账号有效期
        const existingUser = await storage.getItem(toKey(handle));
        if (!existingUser) {
            return res.status(404).json({ error: '用户不存在' });
        }
        if (existingUser.admin) {
            return res.status(400).json({ error: '管理员账号无需续费' });
        }
        if (!isUserExpired(handle)) {
            return res.status(400).json({ error: '该账号尚未过期，请登录后在账户设置中续费' });
        }

        const validation = invitationService.validateInvitationCode(inviteCode);
        if (!validation.valid) {
            return res.status(400).json({ error: validation.reason });
        }

        const useResult = invitationService.useInvitationCode(inviteCode, handle);
        if (!useResult.success) {
            return res.status(400).json({ error: '邀请码使用失败' });
        }

        res.json({
            success: true,
            expiresAt: useResult.expiresAt ?? 0,
        });
    } catch (error) {
        console.error('[STC-MOD] Renew expired error:', error);
        res.status(500).json({ error: '续费失败' });
    }
});
