/**
 * SillyTavernchat Module - OAuth Configuration (Admin)
 */
import express from 'express';
import { requireAdminMiddleware } from '../../../users.js';
import { getStcConfig, setStcConfig } from '../../config.js';

export const router = express.Router();

router.get('/config', requireAdminMiddleware, (req, res) => {
    const providers = ['github', 'discord', 'linuxdo'];
    const config = {};
    for (const p of providers) {
        config[p] = getStcConfig(`oauth.${p}`, {});
    }
    res.json(config);
});

const ALLOWED_OAUTH_PROVIDERS = new Set(['github', 'discord', 'linuxdo']);

function validateOAuthEndpointUrl(rawUrl) {
    if (!rawUrl) return true; // 允许留空走默认值
    try {
        const parsed = new URL(String(rawUrl));
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
        const host = parsed.hostname.toLowerCase();
        // 禁止云元数据与本机回环地址，防止 SSRF
        if (host === '169.254.169.254' || host === 'metadata.google.internal' || host === '100.100.100.200') {
            return false;
        }
        return true;
    } catch {
        return false;
    }
}

router.post('/config', requireAdminMiddleware, (req, res) => {
    try {
        const { provider, enabled, clientId, clientSecret, callbackUrl, authUrl, tokenUrl, userInfoUrl } = req.body;
        if (!provider || !ALLOWED_OAUTH_PROVIDERS.has(String(provider))) {
            return res.status(400).json({ error: '无效的 provider 参数' });
        }
        for (const [label, u] of [['callbackUrl', callbackUrl], ['authUrl', authUrl], ['tokenUrl', tokenUrl], ['userInfoUrl', userInfoUrl]]) {
            if (u !== undefined && !validateOAuthEndpointUrl(u)) {
                return res.status(400).json({ error: `无效的 ${label} 地址` });
            }
        }

        if (enabled !== undefined) setStcConfig(`oauth.${provider}.enabled`, !!enabled);
        if (clientId !== undefined) setStcConfig(`oauth.${provider}.clientId`, clientId);
        if (clientSecret !== undefined) setStcConfig(`oauth.${provider}.clientSecret`, clientSecret);
        if (callbackUrl !== undefined) setStcConfig(`oauth.${provider}.callbackUrl`, callbackUrl);
        if (authUrl !== undefined) setStcConfig(`oauth.${provider}.authUrl`, authUrl);
        if (tokenUrl !== undefined) setStcConfig(`oauth.${provider}.tokenUrl`, tokenUrl);
        if (userInfoUrl !== undefined) setStcConfig(`oauth.${provider}.userInfoUrl`, userInfoUrl);

        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});
