/**
 * SillyTavernchat Module - user privacy vault routes.
 */
import express from 'express';
import { SecretManager } from '../../../endpoints/secrets.js';
import {
    VaultLockedError,
    VaultRequiredError,
    getVaultStatus,
    lockVault,
    unlockVault,
} from '../../services/privacy-vault.js';

export const router = express.Router();

// 防口令暴力破解与并发 scryptSync 阻塞事件循环（每用户 5 分钟最多 10 次失败）
const VAULT_FAIL_WINDOW_MS = 5 * 60 * 1000;
const VAULT_MAX_FAILS = 10;
const vaultUnlockFailures = new Map();

function isVaultUnlockLimited(handle) {
    const now = Date.now();
    const list = (vaultUnlockFailures.get(handle) || []).filter(ts => now - ts < VAULT_FAIL_WINDOW_MS);
    vaultUnlockFailures.set(handle, list);
    return list.length >= VAULT_MAX_FAILS;
}

function recordVaultUnlockFailure(handle) {
    const now = Date.now();
    const list = (vaultUnlockFailures.get(handle) || []).filter(ts => now - ts < VAULT_FAIL_WINDOW_MS);
    list.push(now);
    vaultUnlockFailures.set(handle, list);
}

/**
 * Helper to handle vault errors gracefully and send correct HTTP status codes.
 * Same as the one in secrets.js
 */
function sendVaultError(response, error) {
    if (error instanceof VaultLockedError) {
        return response.status(423).send({ error: true, code: 'VAULT_LOCKED', message: error.message });
    }
    if (error instanceof VaultRequiredError) {
        return response.status(428).send({ error: true, code: 'VAULT_REQUIRED', message: error.message });
    }
    return response.status(500).send({
        error: true,
        message: error.message || 'Internal server error',
    });
}

/**
 * Endpoint to get the current vault status for the logged-in user.
 */
router.post('/status', (request, response) => {
    try {
        const directories = request.user.directories;
        const status = getVaultStatus(directories);
        return response.json(status);
    } catch (error) {
        console.error('[STC-MOD] Vault /status error:', error);
        return sendVaultError(response, error);
    }
});

/**
 * Endpoint to enable the vault for the first time.
 * This also triggers encryption of all existing plaintext API keys.
 */
router.post('/enable', async (request, response) => {
    try {
        const directories = request.user.directories;
        const passphrase = request.body?.passphrase;

        if (!passphrase || typeof passphrase !== 'string' || passphrase.length < 8) {
            return response.status(400).send({ error: true, message: 'Invalid or missing passphrase. Must be at least 8 characters.' });
        }

        const sm = new SecretManager(directories);
        const encryptedCount = await sm.enableVault(passphrase);

        const status = getVaultStatus(directories);
        return response.json({ success: true, status, encryptedCount });
    } catch (error) {
        console.error('[STC-MOD] Vault /enable error:', error);
        return sendVaultError(response, error);
    }
});

/**
 * Endpoint to unlock an existing vault with a passphrase.
 */
router.post('/unlock', (request, response) => {
    try {
        const handle = request.user?.profile?.handle || request.user?.directories?.user || 'unknown';
        if (isVaultUnlockLimited(handle)) {
            return response.status(429).send({ error: true, message: '尝试次数过多，请 5 分钟后再试。' });
        }

        const directories = request.user.directories;
        const passphrase = request.body?.passphrase;

        if (!passphrase || typeof passphrase !== 'string') {
            return response.status(400).send({ error: true, message: 'Invalid or missing passphrase.' });
        }

        try {
            unlockVault(directories, passphrase);
            vaultUnlockFailures.delete(handle);
            const status = getVaultStatus(directories);
            return response.json({ success: true, status });
        } catch (e) {
            if (e.message === 'Invalid passphrase') {
                recordVaultUnlockFailure(handle);
                return response.status(401).send({ error: true, message: 'Incorrect password.' });
            }
            throw e;
        }
    } catch (error) {
        console.error('[STC-MOD] Vault /unlock error:', error);
        return sendVaultError(response, error);
    }
});

/**
 * Endpoint to manually lock the vault immediately.
 */
router.post('/lock', (request, response) => {
    try {
        const directories = request.user.directories;
        lockVault(directories);
        const status = getVaultStatus(directories);
        return response.json({ success: true, status });
    } catch (error) {
        console.error('[STC-MOD] Vault /lock error:', error);
        return sendVaultError(response, error);
    }
});

/**
 * Endpoint to reset (forget password) the vault.
 *
 * This is a destructive action: the vault record is deleted and every
 * vault-encrypted API key in secrets.json is removed. The user must
 * explicitly confirm by sending `{ confirm: 'RESET' }` in the body, so
 * accidental clicks cannot wipe keys.
 *
 * After reset, the user can either:
 *   - re-enable the vault with a new passphrase (and re-enter keys), or
 *   - continue to save keys as plaintext (only if `requireForApiKeys`
 *     is false in config.yaml).
 */
router.post('/reset', (request, response) => {
    try {
        const directories = request.user.directories;
        const confirm = request.body?.confirm;

        if (confirm !== 'RESET') {
            return response.status(400).send({
                error: true,
                message: 'Reset must be confirmed with {"confirm":"RESET"}.',
            });
        }

        const sm = new SecretManager(directories);
        const { existed, removedKeys } = sm.resetVaultAndClearEncryptedKeys();
        const status = getVaultStatus(directories);

        console.log(`[STC-MOD] Vault: User ${directories.user} reset vault (existed=${existed}, removedKeys=${removedKeys}).`);

        return response.json({ success: true, existed, removedKeys, status });
    } catch (error) {
        console.error('[STC-MOD] Vault /reset error:', error);
        return sendVaultError(response, error);
    }
});
