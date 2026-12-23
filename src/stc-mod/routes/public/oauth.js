/**
 * SillyTavernchat Module - OAuth Routes
 * Handles GitHub, Discord, Linux.do OAuth login/registration.
 */
import express from 'express';
import crypto from 'node:crypto';
import storage from 'node-persist';
import { getStcConfig } from '../../config.js';
import { findUserByOAuth, setUserMeta, recordLogin, isUserExpired } from '../../user-metadata.js';
import { createUser } from './register-helper.js';
import * as invitationService from '../../services/invitation-codes.js';
import { getDefaultLimitMiB, isStorageLimitEnabled } from '../../services/storage-quota.js';
import { applyTemplate, getTemplateMeta } from '../../services/default-template.js';
import { toKey, getAccountVersion } from '../../../users.js';

export const router = express.Router();

const ALLOWED_PROVIDERS = new Set(['github', 'discord', 'linuxdo']);
const WEAK_NAMES = new Set(['admin', 'root', 'system', 'test', 'null', 'undefined', 'default', 'default-user']);

const oauthStates = new Map();
const STATE_EXPIRY = 10 * 60 * 1000;

// 服务端保存已通过 OAuth 提供商验证、等待填写邀请码完成注册的临时凭据（一次性、10分钟过期）
const pendingOAuthRegistrations = new Map();
const PENDING_REG_EXPIRY = 10 * 60 * 1000;
const inFlightInviteCodes = new Set();

function getCallbackUrl(req, provider) {
    const configured = getStcConfig(`oauth.${provider}.callbackUrl`, '');
    if (configured) return configured;
    // 使用受 Express trust proxy 控制的 req.protocol / req.get('host')，避免盲信伪造的 X-Forwarded-* 头
    const proto = req.protocol || 'http';
    const host = req.get('host');
    return `${proto}://${host}/api/stc/oauth/${provider}/callback`;
}

function buildSafeOAuthHandle(username, id) {
    let base = (typeof username === 'string' && username.trim() ? username : `user-${id}`)
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '')
        .substring(0, 32);
    if (!base || WEAK_NAMES.has(base)) {
        base = `user-${String(id).replace(/[^a-z0-9]/gi, '').slice(0, 12) || crypto.randomBytes(4).toString('hex')}`;
    }
    return base.substring(0, 32);
}

// Initiate OAuth flow
router.get('/:provider', (req, res) => {
    const { provider } = req.params;
    if (!ALLOWED_PROVIDERS.has(provider)) return res.status(400).json({ error: 'Unknown provider' });
    const config = getStcConfig(`oauth.${provider}`, {});
    if (!config?.enabled) return res.status(404).json({ error: 'OAuth provider not enabled' });

    const state = crypto.randomBytes(16).toString('hex');
    oauthStates.set(state, { provider, createdAt: Date.now() });
    setTimeout(() => oauthStates.delete(state), STATE_EXPIRY).unref?.();

    const callbackUrl = getCallbackUrl(req, provider);
    let authUrl;

    switch (provider) {
        case 'github':
            authUrl = `https://github.com/login/oauth/authorize?client_id=${config.clientId}&redirect_uri=${encodeURIComponent(callbackUrl)}&state=${state}&scope=read:user,user:email`;
            break;
        case 'discord':
            authUrl = `https://discord.com/api/oauth2/authorize?client_id=${config.clientId}&redirect_uri=${encodeURIComponent(callbackUrl)}&response_type=code&scope=identify%20email&state=${state}`;
            break;
        case 'linuxdo':
            authUrl = `${config.authUrl || 'https://connect.linux.do/oauth2/authorize'}?client_id=${config.clientId}&redirect_uri=${encodeURIComponent(callbackUrl)}&response_type=code&state=${state}`;
            break;
        default:
            return res.status(400).json({ error: 'Unknown provider' });
    }

    res.redirect(authUrl);
});

// OAuth callback
router.get('/:provider/callback', async (req, res) => {
    try {
        const { provider } = req.params;
        const { code, state } = req.query;

        if (!provider) {
            return res.status(400).send('缺少 OAuth 提供商参数');
        }

        const providerStr = String(provider);
        if (!ALLOWED_PROVIDERS.has(providerStr)) {
            return res.status(400).send('不支持的 OAuth 提供商');
        }
        const authCode = typeof code === 'string' ? code : '';

        if (!authCode) {
            return res.status(400).send('缺少授权 code');
        }

        const stateRecord = (typeof state === 'string') ? oauthStates.get(state) : null;
        if (!stateRecord || stateRecord.provider !== providerStr || (Date.now() - stateRecord.createdAt > STATE_EXPIRY)) {
            if (typeof state === 'string') oauthStates.delete(state);
            return res.status(400).send('无效的 OAuth 状态参数');
        }
        oauthStates.delete(state);

        const config = getStcConfig(`oauth.${providerStr}`, {});
        if (!config?.enabled) return res.status(404).send('OAuth 提供商未启用');

        const callbackUrl = getCallbackUrl(req, providerStr);
        const tokenData = await exchangeCode(providerStr, config, authCode, callbackUrl);
        const userInfo = await getUserInfo(providerStr, config, tokenData);

        if (!userInfo?.id) return res.status(400).send('无法获取用户信息');

        // Check if user already exists
        const existingHandle = findUserByOAuth(providerStr, String(userInfo.id));

        if (existingHandle) {
            const existingUser = await storage.getItem(toKey(existingHandle));
            if (!existingUser) {
                return res.status(400).send('关联账号不存在，请联系管理员');
            }
            if (!existingUser.enabled) {
                return res.status(403).send('该账号已被禁用');
            }
            if (!existingUser.admin && invitationService.isEnabled() && isUserExpired(existingHandle)) {
                if (req.session) req.session = null;
                return res.redirect(`/login?reason=expired&handle=${encodeURIComponent(existingHandle)}`);
            }
            // Login existing user (records lastLoginAt + lastActiveAt atomically)
            recordLogin(existingHandle);
            if (req.session) {
                req.session.handle = existingHandle;
                req.session.version = getAccountVersion(existingUser);
            }
            return res.redirect('/');
        }

        // New user - check if invitation code is required
        if (invitationService.isEnabled()) {
            // 将经 OAuth 提供商验证后的用户信息保存在服务端，仅向前端下发一次性随机 token 与展示用字段
            const token = crypto.randomBytes(24).toString('hex');
            pendingOAuthRegistrations.set(token, {
                provider: providerStr,
                id: String(userInfo.id),
                username: userInfo.username,
                email: userInfo.email || null,
                avatar: userInfo.avatar || null,
                createdAt: Date.now(),
            });
            setTimeout(() => pendingOAuthRegistrations.delete(token), PENDING_REG_EXPIRY).unref?.();

            const encodedInfo = Buffer.from(JSON.stringify({
                token,
                provider: providerStr,
                username: userInfo.username,
            })).toString('base64');
            return res.redirect(`/register?oauth=${encodeURIComponent(encodedInfo)}`);
        }

        // Create new user directly (generate unguessable random password so official /api/users/login cannot bypass auth)
        const safeUsername = typeof userInfo.username === 'string' && userInfo.username.trim()
            ? userInfo.username.trim()
            : `user-${userInfo.id}`;
        const handle = buildSafeOAuthHandle(safeUsername, userInfo.id);
        const randomPassword = crypto.randomBytes(32).toString('hex');
        const result = await createUser(handle, safeUsername, randomPassword);

        if (!result.success) {
            return res.status(400).send(`创建用户失败: ${result.error}`);
        }

        const userHandle = String(result.handle);

        setUserMeta(userHandle, {
            oauthProvider: providerStr,
            oauthUserId: String(userInfo.id),
            email: userInfo.email || null,
            avatar: userInfo.avatar || null,
            expiresAt: 0,
            createdAt: Date.now(),
            lastLoginAt: Date.now(),
            lastActiveAt: Date.now(),
            storageLimitMiB: isStorageLimitEnabled() ? getDefaultLimitMiB() : undefined,
            hasPassword: false,
            registrationMethod: providerStr,
        });

        if (getTemplateMeta()) {
            try {
                await applyTemplate(userHandle, { displayName: safeUsername });
            } catch {
                // Template application is optional; do not block OAuth login
            }
        }

        const createdUser = await storage.getItem(toKey(userHandle));
        if (req.session) {
            req.session.handle = userHandle;
            if (createdUser) req.session.version = getAccountVersion(createdUser);
        }

        return res.redirect('/');
    } catch (error) {
        console.error('[STC-MOD] OAuth callback error:', error);
        res.status(500).send('OAuth 登录失败，请稍后重试');
    }
});

// Complete OAuth registration with invite code (strictly requires server-issued pending token)
router.post('/complete-registration', async (req, res) => {
    const inviteCodeRaw = typeof req.body?.inviteCode === 'string' ? req.body.inviteCode.trim() : '';
    const inviteLockKey = inviteCodeRaw ? inviteCodeRaw.toUpperCase() : null;
    try {
        const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
        if (!token) {
            return res.status(400).json({ error: '无效的 OAuth 注册会话，请重新通过第三方登录' });
        }

        const pending = pendingOAuthRegistrations.get(token);
        if (!pending || (Date.now() - pending.createdAt > PENDING_REG_EXPIRY)) {
            pendingOAuthRegistrations.delete(token);
            return res.status(400).json({ error: 'OAuth 注册会话已过期，请重新登录' });
        }

        const providerStr = pending.provider;
        const idStr = pending.id;

        if (!ALLOWED_PROVIDERS.has(providerStr) || !getStcConfig(`oauth.${providerStr}.enabled`, false)) {
            pendingOAuthRegistrations.delete(token);
            return res.status(403).json({ error: 'OAuth 提供商未启用' });
        }

        // 防止同一 OAuth 账号重复绑定注册
        if (findUserByOAuth(providerStr, idStr)) {
            pendingOAuthRegistrations.delete(token);
            return res.status(400).json({ error: '该第三方账号已注册，请直接登录' });
        }

        if (invitationService.isEnabled()) {
            if (!inviteCodeRaw) return res.status(400).json({ error: '需要邀请码' });
            if (inFlightInviteCodes.has(inviteLockKey)) {
                return res.status(409).json({ error: '邀请码正在处理中，请稍后重试' });
            }
            const validation = invitationService.validateInvitationCode(inviteCodeRaw);
            if (!validation.valid) return res.status(400).json({ error: validation.reason });
            inFlightInviteCodes.add(inviteLockKey);
        }

        // 消费一次性 OAuth 注册令牌，防止重放
        pendingOAuthRegistrations.delete(token);

        const baseUsername = (typeof pending.username === 'string' && pending.username.trim())
            ? pending.username.trim()
            : `user-${idStr}`;
        const handle = buildSafeOAuthHandle(baseUsername, idStr);
        const randomPassword = crypto.randomBytes(32).toString('hex');
        const result = await createUser(handle, baseUsername, randomPassword);

        if (!result.success) {
            return res.status(400).json({ error: result.error });
        }

        const userHandle = String(result.handle);

        let expiresAt = 0;
        if (invitationService.isEnabled() && inviteCodeRaw) {
            const useResult = invitationService.useInvitationCode(inviteCodeRaw, userHandle);
            if (useResult.success) expiresAt = useResult.expiresAt ?? 0;
        }

        setUserMeta(userHandle, {
            oauthProvider: providerStr,
            oauthUserId: idStr,
            email: pending.email || null,
            avatar: pending.avatar || null,
            expiresAt,
            createdAt: Date.now(),
            lastLoginAt: Date.now(),
            lastActiveAt: Date.now(),
            storageLimitMiB: isStorageLimitEnabled() ? getDefaultLimitMiB() : undefined,
            hasPassword: false,
            registrationMethod: providerStr,
        });

        if (getTemplateMeta()) {
            try {
                await applyTemplate(userHandle, { displayName: baseUsername });
            } catch {
                // Template application is optional; do not block registration
            }
        }

        const createdUser = await storage.getItem(toKey(userHandle));
        if (req.session) {
            req.session.handle = userHandle;
            if (createdUser) req.session.version = getAccountVersion(createdUser);
        }

        res.json({ success: true, handle: userHandle });
    } catch (error) {
        console.error('[STC-MOD] Complete OAuth registration error:', error);
        res.status(500).json({ error: '注册失败' });
    } finally {
        if (inviteLockKey) inFlightInviteCodes.delete(inviteLockKey);
    }
});

// --- Helper functions ---

async function exchangeCode(provider, config, code, callbackUrl) {
    let tokenUrl, body, headers;

    switch (provider) {
        case 'github':
            tokenUrl = 'https://github.com/login/oauth/access_token';
            body = JSON.stringify({ client_id: config.clientId, client_secret: config.clientSecret, code, redirect_uri: callbackUrl });
            headers = { 'Content-Type': 'application/json', 'Accept': 'application/json' };
            break;
        case 'discord':
            tokenUrl = 'https://discord.com/api/oauth2/token';
            body = new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, code, grant_type: 'authorization_code', redirect_uri: callbackUrl }).toString();
            headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
            break;
        case 'linuxdo':
            tokenUrl = config.tokenUrl || 'https://connect.linux.do/oauth2/token';
            body = new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, code, grant_type: 'authorization_code', redirect_uri: callbackUrl }).toString();
            headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
            break;
        default:
            throw new Error('Unknown provider');
    }

    const resp = await fetch(tokenUrl, { method: 'POST', headers, body, signal: AbortSignal.timeout(15000) });
    if (!resp.ok) throw new Error(`Token exchange failed: ${resp.status}`);
    return await resp.json();
}

async function getUserInfo(provider, config, tokenData) {
    const token = tokenData.access_token;
    if (!token) throw new Error('No access token received');

    switch (provider) {
        case 'github': {
            const resp = await fetch('https://api.github.com/user', {
                headers: { 'Authorization': `token ${token}`, 'Accept': 'application/json', 'User-Agent': 'SillyTavern' },
                signal: AbortSignal.timeout(15000),
            });
            const data = await resp.json();
            return { id: data.id, username: data.login, email: data.email, avatar: data.avatar_url };
        }
        case 'discord': {
            const resp = await fetch('https://discord.com/api/users/@me', {
                headers: { 'Authorization': `Bearer ${token}` },
                signal: AbortSignal.timeout(15000),
            });
            const data = await resp.json();
            const avatarUrl = data.avatar ? `https://cdn.discordapp.com/avatars/${data.id}/${data.avatar}.png` : null;
            return { id: data.id, username: data.username, email: data.email, avatar: avatarUrl };
        }
        case 'linuxdo': {
            // Try to decode JWT first
            let userInfo = null;
            try {
                const parts = token.split('.');
                if (parts.length === 3) {
                    const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString());
                    if (payload.username) {
                        userInfo = { id: payload.sub || payload.id, username: payload.username, email: payload.email, avatar: payload.avatar_url };
                    }
                }
            } catch {
                // Fall back to userInfo API when JWT payload is not parseable
            }

            if (!userInfo) {
                const userInfoUrl = config.userInfoUrl || 'https://connect.linux.do/api/user';
                const resp = await fetch(userInfoUrl, {
                    headers: { 'Authorization': `Bearer ${token}`, 'Accept': 'application/json' },
                    signal: AbortSignal.timeout(15000),
                });
                const data = await resp.json();
                const userData = data.user || data;
                userInfo = {
                    id: userData.id || userData.sub,
                    username: userData.username || userData.login || userData.preferred_username || userData.name,
                    email: userData.email,
                    avatar: userData.avatar_url,
                };
            }
            return userInfo;
        }
        default:
            throw new Error('Unknown provider');
    }
}
