/**
 * STC-MOD 自适应背景视频 / 图片加载器
 * - PC 端使用随机视频 API（https://t.alcy.cc/acg），移动端使用随机图片 API（https://t.alcy.cc/moemp）
 * - 通过 HEAD 请求解析 302 重定向后的真实直链，并在 localStorage 中缓存 30 分钟，
 *   在首页 / 登录页 / 注册页切换或刷新时复用同一视频/图片，直接命中浏览器缓存，避免重复流量消耗。
 */
(function () {
    const BG_TTL_MS = 30 * 60 * 1000; // 30 分钟内保持同一个背景视频/图片
    const RESOLVE_TIMEOUT_MS = 6000;
    const isMobile = window.matchMedia('(max-width:1023px)').matches ||
        /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent);

    const apiUrl = isMobile ? 'https://t.alcy.cc/moemp' : 'https://t.alcy.cc/acg';
    const cacheKey = isMobile ? 'stc_bg_cache_img_v1' : 'stc_bg_cache_video_v1';
    const timeKey = 'stc_bg_video_time_v1';

    function readCachedUrl() {
        try {
            const raw = localStorage.getItem(cacheKey);
            if (!raw) return null;
            const data = JSON.parse(raw);
            if (data && typeof data.url === 'string' && data.expiresAt > Date.now()) {
                return data.url;
            }
            localStorage.removeItem(cacheKey);
        } catch { /* ignore storage errors */ }
        return null;
    }

    function writeCachedUrl(url) {
        try {
            localStorage.setItem(cacheKey, JSON.stringify({
                url,
                expiresAt: Date.now() + BG_TTL_MS,
            }));
        } catch { /* ignore storage errors */ }
    }

    function clearCachedUrl() {
        try { localStorage.removeItem(cacheKey); } catch { /* ignore */ }
    }

    function savePlaybackTime(url, time) {
        if (isMobile || !url || !Number.isFinite(time) || time <= 0) return;
        try {
            sessionStorage.setItem(timeKey, JSON.stringify({ url, time, savedAt: Date.now() }));
        } catch { /* ignore */ }
    }

    function readPlaybackTime(url) {
        if (isMobile || !url) return 0;
        try {
            const raw = sessionStorage.getItem(timeKey);
            if (!raw) return 0;
            const data = JSON.parse(raw);
            if (data && data.url === url && Number.isFinite(data.time) && (Date.now() - data.savedAt < BG_TTL_MS)) {
                return data.time;
            }
        } catch { /* ignore */ }
        return 0;
    }

    function applyFallbackGradient() {
        const ov = document.getElementById('stc-bg-overlay');
        if (ov) {
            ov.style.background = 'radial-gradient(ellipse at top,#1c2028 0%,#0b0d11 65%,#060709 100%)';
        }
    }

    /** @type {HTMLImageElement | null} */
    const imgEl = isMobile ? document.createElement('img') : null;
    /** @type {HTMLVideoElement | null} */
    const videoEl = isMobile ? null : document.createElement('video');
    /** @type {HTMLImageElement | HTMLVideoElement} */
    const el = imgEl || /** @type {HTMLVideoElement} */ (videoEl);
    el.id = 'stc-bg-video';

    if (imgEl) {
        imgEl.alt = '';
    } else if (videoEl) {
        videoEl.autoplay = true;
        videoEl.muted = true;
        videoEl.loop = true;
        videoEl.preload = 'auto';
        videoEl.setAttribute('playsinline', '');
    }

    let currentUrl = '';
    let usedCache = false;
    let retried = false;

    /** @param {string} url */
    function setMediaSrc(url) {
        currentUrl = url;
        el.src = url;
        if (videoEl) {
            videoEl.load();
            videoEl.play().catch(() => { /* ignore autoplay restriction */ });
        }
    }

    if (videoEl) {
        // 跨页切换（首页 / 登录 / 注册）时无缝恢复视频播放进度
        videoEl.addEventListener('loadedmetadata', () => {
            const savedTime = readPlaybackTime(currentUrl);
            if (savedTime > 0 && videoEl.duration && savedTime < videoEl.duration - 0.5) {
                try { videoEl.currentTime = savedTime; } catch { /* ignore */ }
            }
        });

        const persistTime = () => savePlaybackTime(currentUrl, videoEl.currentTime);
        window.addEventListener('pagehide', persistTime);
        window.addEventListener('beforeunload', persistTime);

        // 切回标签页时自动恢复播放，避免浏览器后台暂停后静止
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden && videoEl.paused && videoEl.src) {
                videoEl.play().catch(() => { /* ignore */ });
            }
        });
    }

    el.addEventListener('error', function () {
        // 如果缓存直链失效，自动清缓存并回退一次随机 API
        if (usedCache && !retried) {
            retried = true;
            usedCache = false;
            clearCachedUrl();
            setMediaSrc(apiUrl);
            return;
        }
        applyFallbackGradient();
    });

    if (document.currentScript) {
        document.currentScript.insertAdjacentElement('beforebegin', el);
    } else {
        document.body.prepend(el);
    }

    const cached = readCachedUrl();
    if (cached) {
        usedCache = true;
        setMediaSrc(cached);
        return;
    }

    async function resolveDirectUrl() {
        const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout
            ? AbortSignal.timeout(RESOLVE_TIMEOUT_MS)
            : undefined;

        // 优先用 HEAD 请求解析 302 直链（不下载正文）
        try {
            const resp = await fetch(apiUrl, { method: 'HEAD', redirect: 'follow', cache: 'no-store', signal });
            if (resp && resp.ok && resp.url && resp.url !== apiUrl) {
                return resp.url;
            }
        } catch { /* fallback to Range GET */ }

        // 部分节点禁用 HEAD（405）时，使用 1 字节 Range GET 解析 302 直链
        try {
            const resp = await fetch(apiUrl, {
                method: 'GET',
                headers: { Range: 'bytes=0-0' },
                redirect: 'follow',
                cache: 'no-store',
                signal,
            });
            if (resp && (resp.ok || resp.status === 206) && resp.url && resp.url !== apiUrl) {
                return resp.url;
            }
        } catch { /* ignore CORS/network errors */ }

        return apiUrl;
    }

    resolveDirectUrl().then((finalUrl) => {
        if (finalUrl !== apiUrl) {
            writeCachedUrl(finalUrl);
        }
        setMediaSrc(finalUrl);
    });
})();
