# SillyTavernchat (STC-MOD) 修改文档

> 本文件记录在官方 SillyTavern 基础上进行的二次开发，
> 以便后续官方版本升级时快速定位和维护这些修改点。
>
> **当前上游基线**：SillyTavern **1.20.1**（upstream tag / commit `591f1ebe607ef8939317be695b4c6235b98ae4fc`）。
> **最近同步**：2026-12-23，合并 `upstream/release`（`Merge upstream SillyTavern 1.20.1`）并完成 `src/stc-mod/` 全量安全加固。

## 架构概述

所有二次开发功能以 **Sidecar Module**（外挂模块）方式实现，集中在 `src/stc-mod/` 目录中。
对官方核心代码的修改仍集中在少量核心文件（`src/server-main.js`、`src/endpoints/secrets.js`、`public/scripts/secrets.js`）：其中 `src/server-main.js` 包含 **7 个 STC-MOD 钩子点**、**1 处 Cookie 条件配置**，以及 **1 处静态资源缓存策略调整**。

## 核心文件修改

### `src/server-main.js`

> **升级排查**：在仓库根目录执行 `rg "\[STC-MOD\]" src/server-main.js` 可列出全部注入点（当前共 **8 处 `[STC-MOD]` 功能标记 / 7 个挂钩 + Cookie 条件配置 + 1 处静态缓存替换**）。
> 下列行号基于 **SillyTavern 1.20.1 + 当前 MOD** 的 `src/server-main.js`（文件总行数 **548**）；合并上游后行号会漂移，以 `[STC-MOD]` 注释与相邻官方代码锚点为准。

| 钩子编号 | 行号（当前） | 官方锚点（插入位置） | 修改内容 | 目的 |
|---------|------------|---------------------|---------|------|
| **A** | **69–77** | `import { UPLOADS_DIRECTORY } from './constants.js';` 之后、`// Routers` 之前 | 动态 `import('./stc-mod/index.js')` → `stcMod` | 加载 Sidecar 模块 |
| **G** | **168–171** | `app.use(accessLoggerMiddleware());` 之后、会话配置之前 | `stcMod.configureTrustProxy(app)` | 反代：`deployment.trustProxy` → Express `trust proxy`（须在 session/CSRF 之前） |
| **B** | **211–214** | `csrfSync` 的 `skipCsrfProtection` 回调内 | `return stcMod?.shouldSkipCsrf?.(req) ?? false;` | STC 未登录公开 API 及心跳的最小 CSRF 豁免（上游 1.20.1 已移除 `proxyBypass`） |
| **C** | **238–239** | CSRF 中间件注册完毕之后、`app.get('/', ...)` **之前** | `stcMod.setupPublicRoutes(app)` | 欢迎页 / 登录页 / 注册页等路由覆盖与存储配额拦截 |
| **F** | **271–283** | 官方 `webpackMiddleware` / `userCssMiddleware` 之后的静态资源中间件 | 为 `public/` 静态资源增加 `maxAge` / `Cache-Control` | 降低 VPS 重复下载 JS/CSS |
| **D** | **288–289** | `app.use('/api/users', usersPublicRouter)` 之后、`requireLoginMiddleware` **之前** | `stcMod.setupPublicApi(app)` | 无需登录的 STC 公开 API |
| **H** | **294–297** | `app.use(requireLoginMiddleware);` 之后、`setupPrivateEndpoints(app)` **之前** | `app.use(stcMod.expirationCheckMiddleware)` | 全局账号过期拦截，防止过期用户绕过限制直接调用官方核心 API |
| **E** | **330–331** | `setupPrivateEndpoints(app)` 之后 | `stcMod.setupPrivateRoutes(app)` | 需登录的 STC 私有 API |

#### `src/server-main.js` 注入代码全文（便于 diff / 合并上游）

**钩子 A — 第 69–77 行**

```javascript
// [STC-MOD] SillyTavernchat sidecar module loader
let stcMod = null;
try {
    // @ts-expect-error STC-MOD sidecar has no type declarations
    stcMod = await import('./stc-mod/index.js');
    console.log('[STC-MOD] SillyTavernchat module loaded.');
} catch (e) {
    if (e.code !== 'ERR_MODULE_NOT_FOUND') console.error('[STC-MOD] Load error:', e.message);
}
```

**钩子 G — 第 168–171 行**（⚠ 必须在 `cookieSession` 之前）

```javascript
// [STC-MOD] Trust reverse proxy before session / CSRF (see deployment.trustProxy in config.yaml)
if (stcMod?.configureTrustProxy) {
    stcMod.configureTrustProxy(app);
}
```

Sidecar 实现：`src/stc-mod/middleware/trust-proxy.js`；配置项：`config.yaml` → `deployment.trustProxy`。该值必须按实际网络拓扑显式配置，默认 `false`；不会再基于环境变量或请求头自动探测。

**同时替换 cookieSession 配置（第 173–186 行）**：

```javascript
const stcCookieSessionOptions = {
    name: getCookieSessionName(),
    sameSite: 'lax',
    httpOnly: true,
    maxAge: getSessionCookieAge(),
    secret: getCookieSecret(globalThis.DATA_ROOT),
};
if (app.locals.stcTrustProxyEnabled) {
    stcCookieSessionOptions.secure = 'auto';
}
app.use(cookieSession(stcCookieSessionOptions));
```

仅在 Sidecar 已启用可信反代时设置 `secure: 'auto'`，避免本地明文 HTTP 会话 Cookie 被浏览器丢弃。

**钩子 B — 第 211–214 行**（在 `csrfSync` 配置对象内）

```javascript
        skipCsrfProtection: (req) => {
            // [STC-MOD] Custom CSRF exemption
            return stcMod?.shouldSkipCsrf?.(req) ?? false;
        },
```

（上游 1.20.1 已移除原 `proxyBypass`，此处仅保留 STC-MOD 最小白名单豁免。）

**钩子 C — 第 238–239 行**

```javascript
// [STC-MOD] Public routes and page overrides (must be BEFORE official / and /login routes)
if (stcMod?.setupPublicRoutes) await stcMod.setupPublicRoutes(app);
```

**改动 F — 第 271–283 行**（替换官方空配置的 `express.static`）

```javascript
app.use(express.static(path.join(serverDirectory, 'public'), {
    maxAge: '1d',
    etag: true,
    lastModified: true,
    setHeaders: (res, filePath) => {
        if (/\.(js|css|woff|woff2|ttf|svg|png|jpg|jpeg|gif|ico)$/i.test(filePath)) {
            res.setHeader('Cache-Control', 'public, max-age=86400, must-revalidate');
        }
        if (/\.html$/i.test(filePath)) {
            res.setHeader('Cache-Control', 'public, max-age=3600, must-revalidate');
        }
    },
}));
```

**钩子 D — 第 288–289 行**

```javascript
// [STC-MOD] Additional public API routes (no auth required)
if (stcMod?.setupPublicApi) await stcMod.setupPublicApi(app);
```

**钩子 H — 第 294–297 行**（⚠ 必须在 `requireLoginMiddleware` 之后、`setupPrivateEndpoints` 之前）

```javascript
// [STC-MOD] Enforce account expiration across all authenticated APIs
if (stcMod?.expirationCheckMiddleware) {
    app.use(stcMod.expirationCheckMiddleware);
}
```

**钩子 E — 第 330–331 行**

```javascript
// [STC-MOD] Private routes (requires authentication)
if (stcMod?.setupPrivateRoutes) await stcMod.setupPrivateRoutes(app);
```

#### 合并上游时的推荐顺序

1. `rg "\[STC-MOD\]" src/server-main.js` — 若为空则整段按上表重新插入。  
2. 先恢复 **钩子 A**（后续钩子依赖 `stcMod`）。  
3. 在 **`cookieSession` 前** 插入 **钩子 G**（易漏，且不宜放到 `setupPublicRoutes` 里）。  
4. 恢复 **B → C → F → D → H → E**（C 仍在 `app.get('/')` 之前；H 紧跟 `requireLoginMiddleware` 之后）。  
5. 启动后确认日志：`[STC-MOD] SillyTavernchat module loaded.`；若启用反代则另有 `Express trust proxy enabled:`。

> ⚠ **升级注意**：钩子 C 的位置至关重要——必须插入在 `app.get('/', ...)` **之前**，而非仅在 `app.get('/login', ...)` 之前。若顺序错误，未登录用户访问 `/` 时会被官方路由直接跳转到 `/login`，欢迎页永远不会显示。

### `src/endpoints/secrets.js`

新增 **STC-MOD API 密钥保险箱**适配层：在用户启用保险箱后，将 `secrets.json` 中的 API key `value` 字段以 AES-256-GCM 加密落盘；解锁后服务端仅在内存中短期持有派生密钥（TTL 可配置）。

设计约束（最低侵入）：
- **不改**各模型后端：仍通过官方 `readSecret()` 获取密钥；保险箱逻辑只接入 `secrets.js` 的读写层。
- 只加密用户 API key，不加密官方内部字段（例如 `csrfSecret`），避免破坏登录与 CSRF 流程。
- 前端提示与弹窗当前为 **简体中文硬编码**（为避免修改官方语言包文件）。

### `public/scripts/secrets.js`

配合服务端保险箱接口，在前端新增以下逻辑（**STC-MOD 代码块，约第 340–534 行**）：
- 维护前端的 `secret_vault_state`（是否启用、是否解锁）。
- 拦截 `writeSecret()`：保存新 API key 时，如保险箱未启用则引导设置密码；如已锁定则引导输入密码。
- 新增 `maybeOfferVaultMigration()`：当检测到用户有明文 key 且未启用保险箱时，主动弹出迁移提示。
- 在 `initSecrets()` 初始化阶段，读取状态并提示用户当前是否处于锁定状态。

**反代 / 保存失败的可读错误提示**不在此文件实现，而在 **`stc-admin-panel` 的全局 `fetch` 拦截器**（见下文），以避免继续扩大对官方前端的侵入。

所有新增的前端提示/弹窗为简体中文硬编码，避免了对上游 `public/locales/*.json` 多语言文件的修改。

### 具体代码差异

#### `src/endpoints/secrets.js` 后端接口注入
在核心逻辑中引入 STC-MOD API 密钥保险箱（`src/stc-mod/services/privacy-vault.js`）的方法；以下位置基于 1.20.1 合并结果：
- **`writeSecret`（约第 340–353 行）**：兼容上游 1.20.1 新增的 `{ activate = true }` 选项；写入 API key 前拦截检测，状态合规时加密 `value` 后落盘，要求启用保险箱但尚未启用时抛出 `VaultRequiredError`。
- **`readSecret`（约第 420–450 行）**：检测密文并通过保险箱解密；锁定时抛出 `VaultLockedError`。
- **`getSecretState`（约第 518–548 行）**：加密 Key 在前端显示为 `*******`，并带 `encrypted: true` 标识，绝不返回密文负载。
- **`enableVault` / `resetVaultAndClearEncryptedKeys`**：由私有保险箱路由调用，分别用于批量加密已有 key，以及在确认不可恢复时清除保险箱与加密条目。
- **`/write`、`/read`、`/view`、`/find`（约第 701–811 行）**：捕获保险箱异常并通过 `sendVaultError` 返回 423 Locked 或 428 Precondition Required，同时保留上游路由校验与错误处理。

#### `public/scripts/secrets.js` 前端拦截注入
在前端增加相关的交互和校验代码（以下位置基于 1.20.1 合并结果）：
- **API 密钥保险箱模块（第 352–541 行）**：`STC-MOD` 代码块包含 `readSecretVaultStatus`、`askVaultPassphrase`、`enableSecretVault`、`unlockSecretVault`、`ensureSecretVaultReadyForWrite`、`retrySecretWriteAfterVaultAction`、`maybeOfferVaultMigration`。
- **`writeSecret` 拦截（第 577 行起）**：调用 `/api/secrets/write` 前执行 `ensureSecretVaultReadyForWrite()`；收到保险箱错误后以 `retrySecretWriteAfterVaultAction()` 引导用户。
- **`readSecretState`（第 649 行起）**：成功加载秘密状态后调用 `maybeOfferVaultMigration()`。
- **`initSecrets`（第 1421 行起）**：进入界面时读取保险箱状态；锁定状态显示 toast。

#### `public/scripts/extensions/third-party/stc-admin-panel/index.js` 悬浮用户面板集成

**全局 fetch 拦截（约第 24–120 行，`installStcFetchGuards`）**  
在原有 **507 存储配额** 提示基础上，增加对以下失败请求的 toast（不修改官方 `secrets.js`）：
- `POST /api/secrets/write`（跳过 423/428，由官方 `secrets.js` 触发解锁/启用流程；对其余状态如 **403** 提示反代 + `deployment.trustProxy`）
- `POST /api/stc/privacy-vault/enable`
- `POST /api/stc/privacy-vault/unlock`

在 STC Admin Panel 扩展的"我的账户"悬浮面板中新增功能卡片：

**API 密钥保险箱** 卡片：
- 展示当前状态徽章（未启用 / 已锁定 / 已解锁）。
- 按当前状态动态渲染操作按钮：`启用保险箱` / `解锁` / `立即锁定`。
- 在保险箱已启用（无论是否解锁）时额外显示"忘记密码 / 重置保险箱"入口，需二次输入 `RESET` 字样才能提交，调用 `POST /api/stc/privacy-vault/reset`。
- 所有与保险箱相关的交互都集中在该面板内，不影响官方 `public/scripts/secrets.js` 中既有的启用 / 解锁 / 写入拦截逻辑。

**密码安全** 卡片（新增）：
- 展示当前密码状态徽章（未设置 / 已设置）。
- OAuth 用户显示注册来源（GitHub/Discord/LinuxDO）并提示可设置密码用于用户名密码登录。
- 动态渲染操作按钮：`设置密码`（未设置时）/ `修改密码`（已设置时）。
- 设置/修改密码通过弹窗输入，要求至少 8 位字符。
- 修改密码时需验证当前密码。
- 成功后提示用户可使用用户名和刚设置的密码登录。

**密码提醒 Toast**（新增）：
- OAuth 用户首次登录后，若未设置密码，延迟 3 秒显示温馨提示 Toast。
- 每天每个会话只提示一次（使用 sessionStorage 防重）。
- 提供"立即设置"按钮（打开用户面板）和"稍后提醒"按钮。
- 15 秒后自动消失。

#### 钩子 A - 模块加载（第 68–76 行）

插入位置：`import { UPLOADS_DIRECTORY } from './constants.js';` 之后，`// Routers` 注释之前。

```javascript
// [STC-MOD] SillyTavernchat sidecar module loader
let stcMod = null;
try {
    // @ts-expect-error STC-MOD sidecar has no type declarations
    stcMod = await import('./stc-mod/index.js');
    console.log('[STC-MOD] SillyTavernchat module loaded.');
} catch (e) {
    if (e.code !== 'ERR_MODULE_NOT_FOUND') console.error('[STC-MOD] Load error:', e.message);
}
```

#### 钩子 G - 反代 trust proxy（第 166–169 行）

插入位置：`app.use(cookieSession({...}))` **之前**（须在会话与 CSRF 中间件之前）。完整说明见上文 **`src/server-main.js` 注入代码全文**。

#### 钩子 B - CSRF 豁免（第 203–205 行）

插入位置：`csrfSync({...})` 配置对象的 `skipCsrfProtection` 函数体内，紧接 `proxyBypass` 之后。

```javascript
skipCsrfProtection: (req) => {
    const proxyBypass = cliArgs.enableCorsProxy ? /^\/proxy\//.test(req.path) : false;
    // [STC-MOD] Custom CSRF exemption
    const stcBypass = stcMod?.shouldSkipCsrf?.(req) ?? false;
    return proxyBypass || stcBypass;
},
```

#### 钩子 C - 公开页面路由（第 230–231 行）

⚠ **插入位置：`// Static files` 注释和 `app.get('/', ...)` 之前。**

```javascript
// [STC-MOD] Public routes and page overrides (must be BEFORE official / and /login routes)
if (stcMod?.setupPublicRoutes) await stcMod.setupPublicRoutes(app);

// Static files
// Host index page
app.get('/', cacheBuster.middleware, (request, response) => {
    // ... 官方代码不变 ...
});
```

#### 钩子 D - 公开 API 路由（第 280–281 行）

插入位置：`app.use('/api/users', usersPublicRouter)` 之后、`app.use(requireLoginMiddleware)` 之前。

```javascript
// [STC-MOD] Additional public API routes (no auth required)
if (stcMod?.setupPublicApi) await stcMod.setupPublicApi(app);
```

#### 钩子 E - 私有 API 路由（第 316–317 行）

插入位置：`setupPrivateEndpoints(app)` 调用之后（已登录区域内）。

```javascript
// [STC-MOD] Private routes (requires authentication)
if (stcMod?.setupPrivateRoutes) await stcMod.setupPrivateRoutes(app);
```

#### 改动 F - 静态资源缓存策略（第 263–275 行）

替换位置：官方前端静态文件托管语句 `app.use(express.static(path.join(serverDirectory, 'public'), {}));`。

```javascript
app.use(express.static(path.join(serverDirectory, 'public'), {
    maxAge: '1d',
    etag: true,
    lastModified: true,
    setHeaders: (res, filePath) => {
        if (/\.(js|css|woff|woff2|ttf|svg|png|jpg|jpeg|gif|ico)$/i.test(filePath)) {
            res.setHeader('Cache-Control', 'public, max-age=86400, must-revalidate');
        }
        if (/\.html$/i.test(filePath)) {
            res.setHeader('Cache-Control', 'public, max-age=3600, must-revalidate');
        }
    },
}));
```

目的：
- JS、CSS、字体、图标、图片缓存 1 天，减少登录后主界面重复下载大量静态资源。
- HTML 缓存 1 小时并保留协商缓存，避免页面文件长期陈旧。
- 不改变路由顺序，不影响 STC-MOD 页面覆盖、登录鉴权和 API 行为。

## 新增依赖

在 `package.json` 中新增以下依赖（已写入）：

| 包名 | 用途 | 可选 |
|------|------|------|
| `nodemailer` | 邮件服务（注册验证、密码恢复、用户通知） | 是（不安装则邮件功能自动禁用） |
| `yaml` | 读写 config.yaml 配置文件 | 是（官方若已引入则无需重复安装） |

> `node-persist`（node-persist）为官方已有依赖，STC-MOD 在 `user-extend.js` 中直接复用，**无需额外安装**。

## 依赖的官方 `src/users.js` 导出接口

升级时需确认以下接口在新版 `users.js` 中仍然存在且签名未变：

| 导出名称 | 使用文件 | 用途 |
|---------|---------|------|
| `requireAdminMiddleware` | 所有 `private/` 路由 | 鉴权：仅管理员可访问 |
| `requireLoginMiddleware` | `index.js` 注册 | 鉴权：登录用户才可访问私有路由 |
| `getAllUserHandles` | `user-extend.js`、`scheduled-tasks.js` | 获取所有用户 handle 列表 |
| `getUserDirectories` | `user-extend.js` | 获取用户数据目录路径（用于清理数据） |
| `toKey` | `user-extend.js`、`oauth.js`、`register.js`、`set-password.js` | 将 handle 转换为 node-persist 存储 key |
| `setSessionUser` | `oauth.js`、`set-password.js` | 写入官方 1.20.1 会话字段（`handle` / `version` / `touch`，兼容空闲会话超时） |
| `endAllUserSessions` | `set-password.js` | 递增 `sessionEpoch`，修改密码后使其他设备会话失效 |
| `getPasswordSalt` | `register-helper.js` | 生成密码盐 |
| `getPasswordHash` | `register-helper.js` | 生成密码哈希 |
| `ensurePublicDirectoriesExist` | `register-helper.js` | 确保用户公共目录存在 |
| `shouldRedirectToLogin` | 官方 `server-main.js`（参考） | 判断是否需要跳转登录 |

## 新增目录结构

```
src/stc-mod/
├── index.js                         # 模块入口（6个导出项：含全局过期中间件）
├── config.js                        # 配置系统（读写 config.yaml，防原型污染）
├── user-metadata.js                 # 扩展用户数据存储
├── middleware/
│   ├── csrf-exemption.js            # CSRF 最小豁免规则
│   ├── trust-proxy.js               # 反代 trust proxy 配置
│   ├── storage-enforce.js           # 存储配额写入拦截中间件
│   └── expiration-check.js          # 全局用户过期检查中间件
├── routes/
│   ├── public/
│   │   ├── register.js              # 用户注册
│   │   ├── register-helper.js       # 注册辅助（调用官方用户创建）
│   │   ├── oauth.js                 # OAuth 第三方登录
│   │   ├── invitation-status.js     # 邀请码状态
│   │   ├── announcements-public.js  # 登录页公告
│   │   ├── email-status.js          # 邮件服务状态
│   │   └── public-config.js         # 公开配置（功能开关）
│   └── private/
│       ├── invitation-codes.js      # 邀请码管理（管理员）
│       ├── user-extend.js           # 用户扩展（续费、存储、签到）
│       ├── announcements.js         # 公告管理（管理员）
│       ├── email-config.js          # 邮件配置（管理员）
│       ├── oauth-config.js          # OAuth 配置（管理员）
│       ├── forum.js                 # 社区论坛
│       ├── public-characters.js     # 公共角色卡库
│       ├── system-load.js           # 系统监控（管理员）
│       ├── user-storage.js          # 存储空间管理（管理员）
│       ├── privacy-vault.js         # API 密钥保险箱（用户）
│       ├── set-password.js          # 密码管理（用户）
│       ├── default-config.js        # 默认模板管理（管理员）
│       └── scheduled-tasks.js       # 定时任务（管理员）
├── services/
│   ├── email-service.js             # 邮件服务
│   ├── invitation-codes.js          # 邀请码逻辑
│   ├── system-monitor.js            # 系统监控
│   ├── storage-quota.js             # 存储配额
│   ├── privacy-vault.js             # API 密钥保险箱（用户口令加密）
│   └── default-template.js          # 默认用户模板
└── public/
    ├── login.html                   # 自定义登录页（含 OAuth 按钮）
    ├── register.html                # 注册页
    ├── welcome.html                 # 欢迎页
    ├── forum.html                   # 论坛页
    └── public-characters.html       # 角色卡库页
```

## 数据存储

所有外挂模块数据存储在 `data/stc-mod/` 目录中，**不修改**官方用户数据结构：

| 文件/目录 | 内容 |
|-----------|------|
| `user-metadata.json` | 扩展用户字段（OAuth ID、邮箱、过期时间、存储限额、密码状态等） |
| `invitation-codes.json` | 邀请码数据 |
| `storage-codes.json` | 存储激活码数据 |
| `announcements/` | 公告数据 |
| `forum_data/` | 论坛帖子和图片 |
| `public_characters/` | 公共角色卡索引和文件 |
| `default-template/` | 新用户默认配置模板 |
| `privacy-vaults/` | API 密钥保险箱元数据（不含明文密钥） |
| `system-monitor-history.json` | 系统监控历史 |

## 配置项

在 `config.yaml` 中添加的配置项（首次启动时自动写入默认值）：

```yaml
enableInvitationCodes: false    # 启用邀请码系统
enableForum: false              # 启用论坛
enablePublicCharacters: false   # 启用公共角色卡库
purchaseLink: ''                # 续费购买链接

oauth:
  github:
    enabled: false
    clientId: ''
    clientSecret: ''
    callbackUrl: ''
  discord:
    enabled: false
    clientId: ''
    clientSecret: ''
    callbackUrl: ''
  linuxdo:
    enabled: false
    clientId: ''
    clientSecret: ''
    callbackUrl: ''

email:
  enabled: false
  smtp:
    host: ''
    port: 587
    secure: false
    user: ''
    password: ''
  from: ''
  fromName: 'SillyTavern'

userStorage:
  enabled: false
  defaultLimitMiB: 500
  dailyCheckInMiB: 0

privacy:
  secretsVault:
    requireForApiKeys: true          # 是否强制保存 API key 前启用保险箱
    unlockTtlMinutes: 1440           # 保险箱解锁后服务端内存密钥保留时间 (24小时)

deployment:
  trustProxy: false                  # false = 不信任反代（默认）；1 = 单层；2 = 双层；'cloudflare' = 仅信任 CF IP 段；true = 信任全部
```

**手动配置（无自动探测）**：
- `deployment.trustProxy` 仅从 `config.yaml` 读取，需按实际拓扑手动设置。
- 旧版的环境变量探测（`HTTP_X_FORWARDED_*` / `CF_RAY` / `CF_CONNECTING_IP`）在 Node/Express 中**从不生效**（这些是 CGI/PHP 约定，不会进入 `process.env`），已移除。
- 运行时按 `X-Forwarded-*` 请求头探测也已移除：它可被直连容器的伪造头触发，让应用信任伪造来源 IP。
- 启动日志：设为非 `false` 时显示 `[STC-MOD] Express trust proxy enabled (config): <值>`；`'cloudflare'` 模式显示 `... (cloudflare): trusting Cloudflare IP ranges + CF-Connecting-IP`。
- `'cloudflare'` 模式：仅信任 [Cloudflare 公布 IP 段](https://www.cloudflare.com/ips/)，并用 `CF-Connecting-IP` 取真实访客 IP。
- Cookie `secure: 'auto'` 仅在 `trustProxy` 为非 `false` 时联动开启，避免本地 HTTP 下会话 Cookie 被丢弃。

## 部署与性能相关默认配置

为降低中国网络环境下登录后主界面黑屏或长时间等待的概率，默认配置中调整了以下项目：

```yaml
cacheBuster:
  enabled: false

extensions:
  autoUpdate: false
  models:
    autoDownload: false

enableDownloadableTokenizers: false
```

说明：
- `cacheBuster.enabled: false`：避免启动或首次加载时强制清理浏览器端 JS/CSS 缓存。
- `extensions.autoUpdate: false`：避免登录后主界面初始化阶段自动访问 GitHub 更新第三方扩展。
- `extensions.models.autoDownload: false`：避免自动从 HuggingFace 下载 transformers 模型。
- `enableDownloadableTokenizers: false`：避免缺失 tokenizer 时自动访问 GitHub 下载，改为使用本地 fallback。

> 运行中的 VPS 如果已经生成根目录 `config.yaml`，升级默认配置不会自动覆盖该文件。需要手动确认运行配置中的上述开关也为 `false`。

## API 路由汇总

### 公开 API（无需认证）

| 方法 | 路径 | 功能 |
|------|------|------|
| GET | `/api/stc/public-config/public-pages` | 获取功能开关状态 |
| GET | `/api/stc/invitation-codes/status` | 邀请码系统状态 |
| GET | `/api/stc/announcements/login/current` | 登录页公告 |
| GET | `/api/stc/email/status` | 邮件服务状态 |
| POST | `/api/stc/users/register` | 用户注册 |
| POST | `/api/stc/users/send-verification` | 发送邮箱验证码 |
| POST | `/api/stc/users/renew-expired` | 过期用户续费 |
| GET | `/api/stc/oauth/:provider` | 发起 OAuth 登录 |
| GET | `/api/stc/oauth/:provider/callback` | OAuth 回调 |
| POST | `/api/stc/oauth/complete-registration` | 完成 OAuth 注册（带邀请码） |

### 私有 API（需认证）

| 方法 | 路径 | 功能 |
|------|------|------|
| GET | `/api/stc/users/me-ext` | 获取当前用户扩展信息 |
| POST | `/api/stc/users/renew` | 续费（使用邀请码） |
| POST | `/api/stc/users/heartbeat` | 心跳（更新在线时间） |
| GET | `/api/stc/users/storage` | 获取存储信息 |
| POST | `/api/stc/users/check-in` | 每日签到 |
| POST | `/api/stc/users/use-storage-code` | 使用存储激活码 |
| GET | `/api/stc/users/password-status` | 检查当前用户密码状态 |
| POST | `/api/stc/users/set-password` | 设置/修改密码（首次设置或修改） |
| POST | `/api/stc/users/verify-password` | 验证当前密码 |
| GET | `/api/stc/announcements/current` | 获取当前公告 |

### 管理员 API

| 方法 | 路径 | 功能 |
|------|------|------|
| POST | `/api/stc/invitation-codes/create` | 创建邀请码 |
| GET | `/api/stc/invitation-codes/list` | 列出所有邀请码 |
| POST | `/api/stc/invitation-codes/delete` | 删除邀请码 |
| GET/POST | `/api/stc/email-config/config` | 获取/设置邮件配置 |
| POST | `/api/stc/email-config/test` | 测试邮件发送 |
| GET/POST | `/api/stc/oauth-config/config` | 获取/设置 OAuth 配置 |
| GET | `/api/stc/system-load/current` | 当前系统负载 |
| GET | `/api/stc/system-load/history` | 系统负载历史 |
| GET/POST | `/api/stc/user-storage/config` | 存储配额配置 |
| POST | `/api/stc/user-storage/generate-codes` | 创建存储激活码 |
| POST | `/api/stc/user-storage/delete-code` | 删除存储激活码 |
| GET | `/api/stc/users/all-meta` | 所有用户扩展元数据 |
| GET | `/api/stc/users/expiration-list` | 用户过期列表 |
| POST | `/api/stc/users/delete-inactive` | 彻底删除长期未登录用户（账号+数据目录+元数据），支持 `dryRun` 预览、`minStorageMB` 存储过滤、`sendEmailNotice` 通知 |
| POST | `/api/stc/users/warn-inactive` | 向未登录用户发送提醒邮件（不删除），支持 `minStorageMB` 存储过滤 |
| GET | `/api/stc/announcements/list` | 所有公告列表 |
| POST | `/api/stc/announcements/create` | 创建公告 |
| PUT | `/api/stc/announcements/:id` | 更新公告 |
| POST | `/api/stc/announcements/delete` | 删除公告 |
| GET | `/api/stc/scheduled-tasks/storage-analysis` | 用户存储分析（按用户统计聊天/角色卡/备份等） |
| POST | `/api/stc/scheduled-tasks/clean-backups` | 立即清理备份文件（指定用户或全部） |
| GET/POST | `/api/stc/scheduled-tasks/config` | 获取/保存定时清理配置 |
| GET/POST | `/api/stc/default-config/template` | 获取/保存新用户默认配置模板 |
| POST | `/api/stc/privacy-vault/status` | 当前用户 API 密钥保险箱状态 |
| POST | `/api/stc/privacy-vault/enable` | 启用保险箱并加密已有 API key |
| POST | `/api/stc/privacy-vault/unlock` | 解锁保险箱以使用已加密 API key |
| POST | `/api/stc/privacy-vault/lock` | 立即锁定保险箱 |
| POST | `/api/stc/privacy-vault/reset` | 重置保险箱（忘记密码时使用；需 `{confirm:"RESET"}`，会清空已加密密钥） |

## 安全加固记录（2026-12-23）

针对 `src/stc-mod/` 的静态安全审计结果，已完成以下全量加固（不影响现有功能）：

1. **OAuth 注册与回调认证加固（`routes/public/oauth.js`、`public/register.html`）**：
   - `POST /api/stc/oauth/complete-registration` 改为强制校验服务端颁发的一次性随机令牌（`pendingOAuthRegistrations`，10 分钟过期），完全忽略客户端伪造的身份字段；校验对应 provider 已启用且未重复绑定。
   - 回调校验 `state` 与 `provider` 一致；已有用户登录校验账号存在、未被禁用、未过期并同步写入 `req.session.version`；回调 URL 改用受 `trust proxy` 控制的 `req.protocol` / `req.get('host')`。
2. **未登录续费与永久账号保护（`routes/public/register.js`、`user-metadata.js`、`routes/private/user-extend.js`）**：
   - `POST /api/stc/users/renew-expired` 强制校验目标用户存在、非管理员且确已过期；`extendExpiration` 禁止限时激活码将永久账号（`expiresAt === 0`）降级。
3. **全局过期拦截（`index.js`、`server-main.js`、`middleware/expiration-check.js`）**：
   - 在 `requireLoginMiddleware` 之后全局挂载 `expirationCheckMiddleware`（放行 `/api/users/logout`），封堵过期用户直接访问官方核心 API 的绕过路径。
4. **CSRF 防护收紧（`middleware/csrf-exemption.js`、`public/public-characters.html`）**：
   - 移除论坛、公共角色卡、签到、续费、存储码等登录后写操作的 CSRF 豁免，并为 `public-characters.html` 全部写请求补齐 `x-csrf-token` 头。
5. **XSS 防护（`public/login.html`、`public/forum.html`、`routes/private/forum.js`、`services/email-service.js`）**：
   - 修复登录页过期参数 `handle` 反射型 XSS；对论坛富文本实施服务端 + 前端双端 HTML 安全消毒；对邮件模板中的 `userName` 做 HTML 转义。
6. **文件上传与路径穿越防护（`routes/private/forum.js`、`routes/private/public-characters.js`、`middleware/storage-enforce.js`）**：
   - 论坛图片上传实行 `png/jpg/gif/webp` MIME 白名单 + 二进制魔数校验，禁止 SVG 上传；图片与角色卡文件读取/评论删除增加文件名/ID 校验、目录边界校验与 `X-Content-Type-Options: nosniff`；公共角色卡导入纳入存储配额拦截。
7. **防爆破、防竞态与防原型污染（`config.js`、`user-metadata.js`、`routes/public/register.js`、`routes/private/*`）**：
   - 邮箱验证码增加同邮箱冷却、同 IP 限流与错误次数上限；注册与 OAuth 消费邀请码增加并发锁；`config.js`/`user-metadata.js` 拦截 `__proto__`/`constructor`/`prototype`；管理接口统一校验 `provider` 白名单及用户 `handle` 合法性。
8. **与官方接口配合边界加固（`index.js`、`routes/public/oauth.js`、`routes/private/set-password.js`、`routes/private/privacy-vault.js`、`routes/private/public-characters.js`、`services/default-template.js`）**：
   - **封堵 OAuth 账号官方免密登录接管**：OAuth 新建账号写入 32 字节不可猜测随机密码哈希，同时在官方 `POST /api/users/login` 前置拦截未设本地密码的存量 OAuth 账号；`set-password.js` 结合 `meta.hasPassword === false` 保持 OAuth 用户首次免旧密码设密的完整体验，并对旧密码校验加入 5 分钟 10 次限流与 `timingSafeEqual`。
   - **隐私金库防爆破与防事件循环阻塞 DoS**：`/api/stc/privacy-vault/unlock` 增加每用户 5 分钟 10 次失败限流（防口令爆破与并发 `scryptSync` 卡死主线程）。
   - **防磁盘耗尽 / 魔数校验 / SSRF / 模板脱敏**：公共角色卡上传限制 20MB 并校验 PNG 魔数、改用直接依赖 `yaml.parse`；论坛帖子与评论限制内容上限；OAuth 外部 `fetch` 增加 15s 超时并禁止云元数据地址；默认模板复制 `secrets.json` 时自动剔除 `csrfSecret` 与他人保险箱密文。

## 升级指南

当官方 SillyTavern 发布新版本时：

### 必须操作

1. **拉取官方更新**：正常合并/覆盖官方代码
2. **恢复 `src/server-main.js` 全部 STC 注入点**（7 钩子 + 改动 F）：
   - 运行 `rg "\[STC-MOD\]" src/server-main.js`，当前应有 **8 行**注释/标记
   - 若被上游覆盖，按上文 **「`src/server-main.js` 注入代码全文」** 与行号表逐一插回
   - **特别注意钩子 G**：必须在 `app.use(cookieSession(` **之前**，不可挪到 `setupPublicRoutes`
   - **特别注意钩子 C**：必须在 `app.get('/', ...)` 之前，不能只放在 `/login` 之前
   - **特别注意钩子 H**：必须在 `app.use(requireLoginMiddleware)` 之后、`setupPrivateEndpoints(app)` 之前

3. **恢复静态资源缓存策略**：
   - 检查 `app.use(express.static(path.join(serverDirectory, 'public'), ...))`
   - 若被上游覆盖为空配置 `{}`，按「改动 F - 静态资源缓存策略」恢复缓存头配置

4. **同步部署默认配置**：
   - 确认 `cacheBuster.enabled: false`
   - 确认 `extensions.autoUpdate: false`
   - 确认 `extensions.models.autoDownload: false`
   - 确认 `enableDownloadableTokenizers: false`

5. **保留目录**（升级时不要删除）：
   - `src/stc-mod/` — 全部外挂模块代码
   - `public/scripts/extensions/third-party/stc-admin-panel/` — 管理面板前端扩展
   - `data/stc-mod/` — 所有运行时数据（用户元数据、公告、邀请码等）

### 需要验证的兼容性

| 检查项 | 说明 |
|--------|------|
| `src/users.js` 导出接口 | 见上方「依赖的官方导出接口」表格，逐一确认签名未变 |
| `node-persist` API | `storage.removeItem(key)` 接口是否变更 |
| `cookie-session` 中的 `req.session.handle` | STC-MOD 用此字段判断登录态 |
| `req.user.profile.handle` | 私有路由用此获取当前用户 handle |
| `csrfSync` 配置结构 | `skipCsrfProtection` 回调参数是否变更 |
| `express.static` 调用位置 | 静态资源缓存策略应仍位于 `webpackMiddleware` 之后、公开 API 路由之前 |

### 快速验证步骤

```bash
# 启动后观察控制台，应出现：
# [STC-MOD] SillyTavernchat module loaded.
# [STC-MOD] Public routes registered.
# [STC-MOD] Public API routes registered.
# [STC-MOD] Private API routes registered.

# 若出现 [STC-MOD] Load error: ... 则说明模块加载失败，需排查
```

访问测试：
- `GET /` → 未登录应显示欢迎页（`welcome.html`），已登录应显示主界面
- `GET /login` → 应显示自定义登录页（含 OAuth 按钮）
- `GET /register` → 应显示注册页
- `GET /api/stc/public-config/public-pages` → 应返回 JSON（无需登录）

## 延迟功能

以下功能因侵入性过高暂缓实现，将在后续版本中考虑：

- **聊天文件分段存储优化**：需要深度修改核心数据读写逻辑，与非侵入式架构冲突
