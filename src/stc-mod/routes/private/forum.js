/**
 * SillyTavernchat Module - Forum API
 * Community forum with posts, comments, likes.
 */
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { requireAdminMiddleware } from '../../../users.js';
import { getStcDataDir } from '../../config.js';

export const router = express.Router();

function getForumDir() {
    const dir = path.join(getStcDataDir(), 'forum_data');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    return dir;
}

function getImagesDir() {
    const dir = path.join(getForumDir(), 'images');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    return dir;
}

function loadPosts() {
    const filePath = path.join(getForumDir(), 'posts.json');
    if (!fs.existsSync(filePath)) return [];
    try {
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
        return [];
    }
}

function savePosts(posts) {
    fs.writeFileSync(path.join(getForumDir(), 'posts.json'), JSON.stringify(posts, null, 2), 'utf8');
}

// List posts
router.get('/posts', (req, res) => {
    const category = String(req.query.category || '');
    const page  = parseInt(String(req.query.page  || '1'),  10);
    const limit = parseInt(String(req.query.limit || '20'), 10);
    let posts = loadPosts().filter(p => !p.deleted);
    if (category) posts = posts.filter(p => p.category === category);
    posts.sort((a, b) => b.createdAt - a.createdAt);
    const start = (page - 1) * limit;
    const paged = posts.slice(start, start + limit);
    res.json({ posts: paged, total: posts.length, page, limit });
});

// Get single post
router.get('/posts/:id', (req, res) => {
    const posts = loadPosts();
    const post = posts.find(p => p.id === req.params.id && !p.deleted);
    if (!post) return res.status(404).json({ error: '帖子不存在' });
    post.views = (post.views || 0) + 1;
    savePosts(posts);
    res.json(post);
});

const ALLOWED_IMAGE_MIMES = new Map([
    ['image/png', 'png'],
    ['image/jpeg', 'jpg'],
    ['image/jpg', 'jpg'],
    ['image/gif', 'gif'],
    ['image/webp', 'webp'],
]);

const SAFE_IMAGE_FILENAME_RE = /^[a-f0-9-]{8,64}\.(png|jpg|gif|webp)$/i;

/**
 * 校验图片二进制魔数，防止伪造 MIME 上传恶意文件
 * @param {Buffer} buf
 * @param {string} ext
 */
function hasValidImageSignature(buf, ext) {
    if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
    switch (ext) {
        case 'png':
            return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47;
        case 'jpg':
            return buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF;
        case 'gif':
            return buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a';
        case 'webp':
            return buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP';
        default:
            return false;
    }
}

/**
 * 服务端消毒论坛富文本 HTML，保留正常排版与图片标签，移除脚本、事件处理器与危险协议
 * @param {string} html
 */
function sanitizeForumHtml(html) {
    let clean = String(html || '');
    // 移除成对的危险标签及其内容
    clean = clean.replace(/<\s*(script|iframe|object|embed|svg|math|style|form|textarea|title|noscript)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '');
    // 移除自闭合或残缺的危险标签
    clean = clean.replace(/<\s*\/?\s*(script|iframe|object|embed|svg|math|style|form|input|button|select|option|link|meta|base|frame|frameset|applet)[^>]*>/gi, '');
    // 移除所有 on* 内联事件属性（如 onclick / onerror / onload）
    clean = clean.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
    // 移除 srcdoc 属性
    clean = clean.replace(/\s+srcdoc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
    // 过滤 href/src 中的危险协议（javascript:, vbscript:, data:text/html, data:image/svg 等）
    clean = clean.replace(/\s+(href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi, (match, attr, q1, q2, q3) => {
        const rawUrl = (q1 ?? q2 ?? q3 ?? '').trim();
        const normalized = rawUrl.replace(/[\u0000-\u0020]+/g, '').toLowerCase();
        const isSafeHttp = normalized.startsWith('http://') || normalized.startsWith('https://') || normalized.startsWith('/');
        const isSafeMail = attr.toLowerCase() === 'href' && normalized.startsWith('mailto:');
        const isSafeDataImg = attr.toLowerCase() === 'src' && /^data:image\/(png|jpeg|jpg|gif|webp);base64,/i.test(normalized);
        if (isSafeHttp || isSafeMail || isSafeDataImg) {
            return ` ${attr}="${rawUrl.replace(/"/g, '&quot;')}"`;
        }
        return '';
    });
    return clean;
}

function isPathWithinDir(baseDir, targetPath) {
    const resolvedBase = path.resolve(baseDir);
    const resolvedTarget = path.resolve(targetPath);
    const rel = path.relative(resolvedBase, resolvedTarget);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// Create post
router.post('/posts', (req, res) => {
    try {
        const { title, content, category, tags } = req.body;
        if (!title || !content) return res.status(400).json({ error: '标题和内容不能为空' });
        if (String(content).length > 200 * 1024) return res.status(413).json({ error: '帖子内容过长（上限 200KB）' });
        const safeContent = sanitizeForumHtml(content);
        if (!safeContent.trim()) return res.status(400).json({ error: '内容无效' });
        const posts = loadPosts();
        const post = {
            id: crypto.randomUUID(),
            title: String(title).trim().slice(0, 200),
            content: safeContent,
            category: category || 'general',
            tags: Array.isArray(tags) ? tags.map(t => String(t).trim()).filter(Boolean).slice(0, 20) : [],
            author: req.user.profile.handle,
            authorName: req.user.profile.name,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            views: 0,
            likes: [],
            comments: [],
            closed: false,
            deleted: false,
        };
        posts.push(post);
        savePosts(posts);
        res.json({ success: true, post });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Add comment
router.post('/posts/:id/comments', (req, res) => {
    try {
        const { content } = req.body;
        if (!content) return res.status(400).json({ error: '评论内容不能为空' });
        if (String(content).length > 10 * 1024) return res.status(413).json({ error: '评论内容过长' });
        const posts = loadPosts();
        const post = posts.find(p => p.id === req.params.id && !p.deleted);
        if (!post) return res.status(404).json({ error: '帖子不存在' });
        if (post.closed) return res.status(403).json({ error: '帖子已关闭' });
        const comment = {
            id: crypto.randomUUID(),
            content,
            author: req.user.profile.handle,
            authorName: req.user.profile.name,
            createdAt: Date.now(),
        };
        post.comments.push(comment);
        savePosts(posts);
        res.json({ success: true, comment });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Like/unlike post
router.post('/posts/:id/like', (req, res) => {
    const posts = loadPosts();
    const post = posts.find(p => p.id === req.params.id && !p.deleted);
    if (!post) return res.status(404).json({ error: '帖子不存在' });
    const handle = req.user.profile.handle;
    const idx = post.likes.indexOf(handle);
    if (idx >= 0) {
        post.likes.splice(idx, 1);
    } else {
        post.likes.push(handle);
    }
    savePosts(posts);
    res.json({ success: true, liked: idx < 0, count: post.likes.length });
});

// Admin: close/delete post
router.post('/posts/:id/close', requireAdminMiddleware, (req, res) => {
    const posts = loadPosts();
    const post = posts.find(p => p.id === req.params.id);
    if (!post) return res.status(404).json({ error: '帖子不存在' });
    post.closed = !post.closed;
    savePosts(posts);
    res.json({ success: true, closed: post.closed });
});

router.post('/posts/:id/delete', (req, res) => {
    const posts = loadPosts();
    const post = posts.find(p => p.id === req.params.id);
    if (!post) return res.status(404).json({ error: '帖子不存在' });
    const handle = req.user.profile.handle;
    const isAdmin = req.user.profile.admin;
    if (post.author !== handle && !isAdmin) return res.status(403).json({ error: '无权限' });
    post.deleted = true;
    savePosts(posts);
    res.json({ success: true });
});

// Delete comment (author or admin)
router.post('/posts/:id/comments/:commentId/delete', (req, res) => {
    const posts = loadPosts();
    const post = posts.find(p => p.id === req.params.id && !p.deleted);
    if (!post) return res.status(404).json({ error: '帖子不存在' });
    const handle = req.user.profile.handle;
    const isAdmin = req.user.profile.admin;
    const idx = post.comments.findIndex(c => c.id === req.params.commentId);
    if (idx < 0) return res.status(404).json({ error: '评论不存在' });
    if (post.comments[idx].author !== handle && !isAdmin) return res.status(403).json({ error: '无权限' });
    // Soft delete: mark as deleted and remove replies
    post.comments[idx].deleted = true;
    post.comments[idx].content = '[已删除]';
    savePosts(posts);
    res.json({ success: true });
});

// Add comment (with optional parentId for replies)
router.post('/posts/:id/comments/:commentId/reply', (req, res) => {
    try {
        const { content } = req.body;
        if (!content) return res.status(400).json({ error: '回复内容不能为空' });
        const posts = loadPosts();
        const post = posts.find(p => p.id === req.params.id && !p.deleted);
        if (!post) return res.status(404).json({ error: '帖子不存在' });
        if (post.closed) return res.status(403).json({ error: '帖子已关闭' });
        const parent = post.comments.find(c => c.id === req.params.commentId);
        if (!parent) return res.status(404).json({ error: '父评论不存在' });
        const comment = {
            id: crypto.randomUUID(),
            content,
            parentId: req.params.commentId,
            author: req.user.profile.handle,
            authorName: req.user.profile.name,
            createdAt: Date.now(),
        };
        post.comments.push(comment);
        savePosts(posts);
        res.json({ success: true, comment });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Image upload for forum (base64 JSON, strict MIME & magic bytes whitelist)
router.post('/upload-image', express.json({ limit: '12mb' }), (req, res) => {
    try {
        const { image } = req.body;
        if (!image || typeof image !== 'string' || !image.startsWith('data:image/')) {
            return res.status(400).json({ error: '无效的图片数据' });
        }
        const commaIdx = image.indexOf(',');
        if (commaIdx === -1) {
            return res.status(400).json({ error: '无效的图片数据格式' });
        }
        const header = image.slice(0, commaIdx);
        const b64data = image.slice(commaIdx + 1);
        const mimeMatch = header.match(/^data:(image\/[a-z0-9.+-]+);base64$/i);
        if (!mimeMatch) {
            return res.status(400).json({ error: '仅支持 base64 编码的图片' });
        }
        const mime = mimeMatch[1].toLowerCase();
        const ext = ALLOWED_IMAGE_MIMES.get(mime);
        if (!ext) {
            return res.status(400).json({ error: '不支持的图片格式（仅支持 PNG / JPG / GIF / WEBP）' });
        }
        const buffer = Buffer.from(b64data, 'base64');
        if (buffer.length > 8 * 1024 * 1024) return res.status(413).json({ error: '图片大小不能超过 8MB' });
        if (!hasValidImageSignature(buffer, ext)) {
            return res.status(400).json({ error: '图片内容与声明格式不符' });
        }
        const name = `${crypto.randomUUID()}.${ext}`;
        const dir = getImagesDir();
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, name), buffer);
        res.json({ success: true, url: `/api/stc/forum/images/${name}` });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Serve forum images (strict filename & path traversal guard)
router.get('/images/:filename', (req, res) => {
    const filename = String(req.params.filename || '');
    if (!SAFE_IMAGE_FILENAME_RE.test(filename)) {
        return res.sendStatus(400);
    }
    const imagesDir = getImagesDir();
    const filePath = path.resolve(imagesDir, filename);
    if (!isPathWithinDir(imagesDir, filePath)) {
        return res.sendStatus(403);
    }
    if (!fs.existsSync(filePath)) return res.sendStatus(404);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', 'inline');
    res.sendFile(filePath);
});
