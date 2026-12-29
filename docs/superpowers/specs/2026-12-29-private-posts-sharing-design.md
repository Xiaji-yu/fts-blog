# 私密文章与限时/限次分享设计

日期：2026-12-29
状态：待评审（方案 A）

## 1. 意图与背景

博客需要一种“常态私密”的文章类型。它可以被管理员生成分享链接，发给同事或朋友查看一段时间或看一两遍；过期、次数用完或被撤销后，拿到旧链接的人就不能再访问。管理员自己也可以通过一个通用的私密密码访问所有私密文章。

这里说的“私密”是访问控制，不是数据库层加密：正文仍以明文保存在 SQLite 中，但未解锁前服务端不会把标题、摘要、正文或标签发给浏览器。原因是数据库加密与博客现有的明文存储、图片、搜索、后台编辑都冲突，而对“分享给朋友看一会儿”这个使用场景，阻止访问比防止数据库落盘泄露更关键。

## 2. 目标

- 文章可标记为私密：有不公开、不进入任何公开列表/搜索/RSS/公开 API/MCP 列表的“可分享私密”状态。
- 管理员可为每篇私密文章创建多条互不影响的分享链接：
  - 链接形如 `/s/<shareCode>?token=<password>`，打开即带分享口令。
  - 每条链接可单独设置过期时间、最大访问次数（均可留空表示不限），可撤销、可重置口令。
  - 过期时间或最大次数先到者使链接失效。
- 打开分享链接计一次访问；同一浏览器 15 分钟内继续阅读（刷新、站内跳转）不重复扣次数，也不要求重新输入口令或通用密码。
- 超过 15 分钟未活动后自动重新上锁；再次访问 `/post/:id` 需重新解锁。
- superadmin 可设置、修改、关闭一个通用私密密码；在锁屏页手动输入后 15 分钟内可访问任意私密文章，不消耗任何分享次数，也不出现在 URL 中。
- 普通管理员可以管理文章、生成分享链接，但看不到也改不了通用密码。
- MCP 的密钥（token）只能由 superadmin 创建、配置和撤销；所有 MCP 密钥视为 superadmin 权限，MCP 工具可以对私密文章做增删改查（只读 token 仍保持只读）。
- 私密文章在解锁前只返回通用锁屏页，不泄露标题、正文、摘要、标签或相邻文章。
- 不改变现有草稿/已发布语义：`published=0` 仍是草稿，只有 `published=1 AND is_private=1` 才是可分享的私密文章。

## 3. 非目标

- 不做正文的数据库级别加密。
- 不做用户管理后台（创建/停用普通管理员）；只实现角色区分和权限校验。
- 不保护 `/uploads` 下已上传的静态图片：它们仍然是公开静态资源，知道 URL 即可访问。
- 不提供“分享链接管理/兑换”的 REST API 或 MCP 工具；分享管理只通过管理后台页面。MCP 可以管理文章本身（包括私密文章），但不管理分享链接或通用密码。
- 不保证用户离开页面瞬间就收回已加载到浏览器里的内容；重新上锁在服务端下一次请求时生效。
- 不做多设备绑定、下载控制或防止截图。

## 4. 约束与现状

- 栈：Express + EJS，`sql.js`（单内存数据库、串行队列、写后整库导出），`express-session` 使用内存 `BoundedMemoryStore`；服务重启会清空 session（包括解锁状态），这是可接受的。
- 数据库迁移在 `database/migrations.js` 中按版本追加，需保持幂等。
- `users` 表已有 `role TEXT DEFAULT 'admin'` 列，但从未使用；目前只有一个管理员。
- 公共页面默认不创建 session；`GET /healthz`、匿名 CSRF 接口等测试断言公共请求不 `Set-Cookie`。只有需要解锁/验证的流程才允许创建 session。
- 文章正文和检索入口分散在 `services/posts.js`、`routes/public.js`、`routes/api.js`、`services/stats.js`、`mcp/server.js`。私有过滤要落在共享 service 层和路由查询上，避免漏掉某个入口。
- `middleware/csrf.js` 提供 `attachCsrf`（生成 session token）和 `csrfProtect`（校验 `_csrf` 或 `X-CSRF-Token`）。
- 登录限流在 `middleware/rateLimit.js`（`loginLimiter`）并已用于管理登录；通用密码解锁不能复用该限流器，避免访客猜密码影响管理员登录。
- 现有 token（MCP token）模式：只在创建时显示完整值，库里存哈希，列表只显示元数据。分享口令采用同样的“只显示一次”原则。
- 时间格式：现有 `created_at` 是 SQLite `CURRENT_TIMESTAMP`（`YYYY-MM-DD HH:MM:SS`）。新增的时间比较字段统一使用 ISO 8601 UTC 字符串（`new Date().toISOString()`）并在 JS/参数中传值，避免字符串格式混用导致 SQL 比较错误。

## 5. 方案选择

### 方案 A：独立分享记录（已选）

每篇私密文章对应多条 `post_shares` 记录，每条有独立分享码、口令哈希、过期时间、最大次数、已用次数和撤销状态。链接是 `/s/<code>?token=<password>`。兑换链接校验后写入 session 解锁状态，再重定向到 `/post/:id`。

优点：多条链接互不影响；可单独撤销/过期/限次；扣次可在单条带条件的 `UPDATE` 中原子完成；不暴露文章 URL 结构；后续可扩展。

### 方案 B：直接给文章 URL 挂 token（未选）

`/post/:id?token=...` 只有单一密码，无法支持多条链接、独立撤销和不同过期时间；并发扣次也更容易出错。与用户“多条链接互不影响”的要求不符。

## 6. 数据模型（迁移 v5）

### 6.1 `posts` 表

- 新增列：`is_private INTEGER NOT NULL DEFAULT 0`。
- 含义：
  - `published=1 AND is_private=0`：普通公开文章。
  - `published=1 AND is_private=1`：私密文章，可分享，需要解锁。
  - `published=0`：草稿；即使 `is_private=1` 也不可分享、不可通过分享链接访问。
- 迁移需先检查列是否存在再 `ALTER TABLE`，保证幂等。
- `services/posts.js` 的读取/写入映射需带上 `is_private`（`rowToPost`、admin 列表、`getById`、写入语句）。`normalizeForWrite` 支持 `is_private`（布尔/0/1）。
- **缺省语义（构建者约定）**：
  - 创建文章（`createPost`、`POST /api/posts`、MCP `create_post`）未提供 `is_private` 时默认为 `0`（公开）。
  - 更新文章（`updatePost`、`PUT /api/posts/:id`、MCP `update_post`）在 `is_private` **完全未提供**（`undefined`）时保留原值，绝不能静默把私密文章改成公开；显式传 `false`/`0` 才取消私密，传 `true`/`1` 才设为私密。实现上 `normalizeForWrite` 需能区分 `undefined` 与显式布尔值，`updatePost` 读取现有记录的 `is_private` 作为缺省值。
  - 管理后台编辑器的提交逻辑必须在复选框未勾选时显式发送 `is_private: false`。MCP `update_post` 的 read-merge-write 会先把现有 `is_private` 合并进 patch，再交给 `updatePost`。
- 导出/导入的 `upsertBySlugTx`：已有文章更新时保留原 `is_private`；新导入文章默认 0。

### 6.2 `post_shares` 表

```sql
CREATE TABLE IF NOT EXISTS post_shares (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id INTEGER NOT NULL,
  share_code TEXT NOT NULL UNIQUE,
  token_hash TEXT NOT NULL,
  expires_at TEXT,
  max_uses INTEGER,
  use_count INTEGER NOT NULL DEFAULT 0,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  created_by TEXT,
  last_used_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_post_shares_post_id ON post_shares(post_id);
```

- `share_code`：服务端随机生成，例如 `crypto.randomBytes(9).toString('base64url')`（12 字符，高熵）；插入冲突时重试。
- `token_hash`：分享口令的 bcrypt 哈希（使用 `config.auth.bcryptRounds`）。口令不落明文。自定义口令限制 UTF-8 字节数 ≤ 72（bcrypt 上限）；自动生成使用高熵随机串（如 12 位 base64url）。
- `expires_at`：ISO UTC 字符串或 `NULL`。
- `max_uses`：正整数或 `NULL`（不限）。
- `use_count`：成功兑换次数；只在真正扣次时增加。
- `revoked_at`：撤销时间或 `NULL`。
- `created_at`、`last_used_at`：ISO UTC 字符串。
- `created_by`：管理员用户名（展示/审计用）。

### 6.3 `settings` 表

```sql
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT,
  updated_by TEXT
);
```

- 通用密码哈希存 `key = 'universal_private_password_hash'`，值为 bcrypt 哈希；清除即删除该行。
- 不设值表示未启用通用密码。

### 6.4 角色与清理

- 迁移 v5 将现有用户提升为 superadmin：`UPDATE users SET role = 'superadmin' WHERE role IS NULL OR role = 'admin'`（当前只有一个管理员）。
- `database/init.js` 的 `ensureAdminUser()` 新建管理员时显式插入 `role='superadmin'`，保证全新数据库的第一个管理员也是 superadmin。
- `purgePost` 永久删除文章时同时删除该文章的 `post_shares` 记录（同一事务内，或删除前执行）。软删除不删除 share 记录，但兑换时会因文章不在活跃状态而失效；恢复文章后未过期/未用完的链接可再次生效。

## 7. 角色与权限

- `users.role` 取值：`superadmin`、`admin`。
- 登录（`POST /admin/login` 与 `POST /api/auth/login`）成功后把 `role` 写入 session（`req.session.role`）。
- 新增 `requireSuperadmin` 中间件：仅 `req.session.role === 'superadmin'` 放行；HTML 请求返回 403 页面/文本，API/JSON 请求返回 403 JSON。缺失 role 的旧 session 视为非 superadmin（重新登录即可）。
- 页面与接口：
  - `/admin/settings` 及其提交路由只对 superadmin 开放；普通管理员访问返回 403。
  - 整个 MCP 管理入口只对 superadmin 开放：`GET /admin/mcp`、`POST /admin/mcp/settings`、`POST /admin/mcp/tokens`、`POST /admin/mcp/tokens/revoke-all`、`POST /admin/mcp/tokens/:id/revoke` 均需 superadmin（访问页面用 superadmin 视图中间件/等价校验，非 superadmin 返回 403；API/JSON 返回 403 JSON）。
  - 管理后台导航中的“安全设置/通用密码”和“MCP”链接仅 superadmin 可见。
  - 文章编辑、分享管理对所有已登录管理员开放。
- MCP 侧权限：由于 MCP 密钥只能由 superadmin 创建、启用/配置和禁用，持有有效 MCP 密钥即按 superadmin 权限处理（不再做逐用户/归属校验）；`readonly` 的 token 仍只能调用读工具，不能调用 `WRITE_TOOLS` 中的写工具。MCP 的读权限不再套用公开面过滤：可以读取私密文章和草稿。
- 本版本不提供创建/管理普通管理员的界面；角色字段为后续扩展保留。

## 8. 会话解锁规则

新增小模块（例如 `lib/privateAccess.js`）统一 15 分钟窗口逻辑，常量 `UNLOCK_TTL_MS = 15 * 60 * 1000`；函数接受可注入的 `now` 参数（默认 `Date.now`）以便测试。

session 中保存：

- `req.session.privateUnlocks`：`{ [postId]: expiresAtMs }`，由分享链接打开过的单篇文章解锁。
- `req.session.privateMasterUntil`：通用密码解锁到期时间戳（毫秒）；有效时可访问所有私密文章。

规则：

- 展示私密文章成功一次，就把对应的解锁到期时间续到 `now + 15min`（滑动窗口）。通用解锁命中任意私密文章时续期 `privateMasterUntil`。
- 已过期条目视为不存在，可顺手清理。
- 同一浏览器里，分享链接兑换后设置 `privateUnlocks[postId]`；随后重定向到 `/post/:id`，刷新/站内跳转只检查 session 解锁并续期，不再访问分享记录、不扣次数。
- 超过 15 分钟无请求后解锁失效；再次请求 `/post/:id` 要重新显示锁屏页。若想继续看，需要重新打开分享链接（若链接还有次数且未过期）；通用密码则需要重新输入。
- 已渲染的页面在浏览器里仍保留内容直到刷新或跳转，这是浏览器行为的固有边界，不在服务端可撤销范围内。
- session 使用现有内存 store；服务重启后所有解锁状态丢失，用户重新打开链接或输入通用密码即可。

## 9. 分享链接流程

### 9.1 链接格式与生成

- 完整链接：`<baseUrl>/s/<shareCode>?token=<encodeURIComponent(token)>`。
- 创建时可用字段：
  - 分享口令：留空则服务端自动生成高熵随机口令；也可管理员自定义（4–64 字符，UTF-8 字节数 ≤ 72）。
  - 过期时间：可选日期时间；必须晚于当前时间；表单 `datetime-local` 按时区解析为 UTC ISO 存储。
  - 最大次数：可选正整数；留空表示不限。
- 完整链接只在创建成功或重置口令成功后展示一次（session 一次性 flash，展示后清除）；列表页只显示分享码、状态、过期时间、已用次数等元数据，不显示也不保存明文口令。
- 重置口令：为未撤销的分享记录生成新口令哈希（旧口令立即失效），保留分享码、过期时间、次数设置和已用次数；新链接同样只展示一次。已撤销的记录不可重置，只能新建链接。
- 撤销：设置 `revoked_at`，之后该链接无法兑换；已建立且未过期的 session 解锁最多还会持续 15 分钟。

### 9.2 兑换流程 `GET /s/:code`

路由返回的所有响应（包括重定向和失效页）都带 `Referrer-Policy: no-referrer`、`Cache-Control: no-store`、`X-Robots-Tag: noindex, nofollow`。

1. 读取 `code` 与 query 参数 `token`。缺少 token 或 token 为空 → 失效页。
2. 按 `share_code` 查找记录，并检查对应文章仍为活跃私密文章（`published=1 AND is_private=1 AND deleted_at IS NULL`）；找不到就是通用失效页。
3. 校验口令：`bcrypt.compare(token, token_hash)` 不匹配 → 失效。
   - 无论哪种失败，用户看到的都是同一个通用失效页，不区分原因。
4. **已解锁分支（构建者约定）**：如果当前 session 已经可以访问该文章——包括 `privateUnlocks[postId]` 未过期，**或**通用解锁 `privateMasterUntil` 未过期——则不检查该分享记录的过期/撤销/次数状态，也不扣次数，直接 303 重定向到 `/post/:id`。这样通用密码解锁的用户打开任何分享链接（包括已用完的）都不会消耗分享次数；同一个已解锁 session 在 15 分钟内重开旧链接也不会重复扣次。分享码不存在、文章不再活跃私密或口令不匹配时仍走失效页。
5. 未解锁时校验记录状态：
   - `revoked_at` 非空 → 失效。
   - `expires_at` 非空且 ≤ 当前时间 → 失效。
   - `max_uses` 非空且 `use_count >= max_uses` → 失效。
6. 原子扣次：
   ```sql
   UPDATE post_shares
   SET use_count = use_count + 1, last_used_at = ?
   WHERE id = ?
     AND revoked_at IS NULL
     AND (expires_at IS NULL OR expires_at > ?)
     AND (max_uses IS NULL OR use_count < max_uses)
     AND EXISTS (
       SELECT 1 FROM posts
       WHERE id = ? AND published = 1 AND is_private = 1 AND deleted_at IS NULL
     )
   ```
   参数均为 ISO UTC 时间字符串。`db.run` 返回的 `changes` 为 0 说明在并发/状态变化中已失效 → 通用失效页；为 1 则继续。
7. 扣次成功后设置 `req.session.privateUnlocks[postId] = now + 15min`，返回 **303** 重定向到 `/post/:id`。重定向后地址栏不再保留 `?token=`。
8. 失效页：HTTP 404，只显示通用文案“分享链接无效或已失效”，不显示文章标题或具体失效原因。

安全性说明：分享链接本身是 bearer 凭证，浏览器历史/被分享者手中会保留原始 URL，这是带 token 链接的固有限制；服务端避免把 token 写进页面、日志，并通过 303 重定向减少其在地址栏的暴露。

## 10. 通用密码与锁屏页

### 10.1 设置

- 仅 superadmin：`GET /admin/settings` 显示通用密码是否已设置，以及设置/修改和关闭（清除）表单。
- `POST /admin/settings/universal-password`：校验新密码（建议至少 6 个字符，与现有密码规则一致）、确认输入一致；用 bcrypt 哈希后写入 `settings`。设置新密码覆盖旧密码。
- `POST /admin/settings/universal-password/clear`（或同一表单的 action 字段）：删除该设置，关闭通用密码。
- 以上路由需要登录 + superadmin + CSRF；页面对非 superadmin 返回 403。
- 修改或关闭通用密码不会主动遍历销毁已有 session 的通用解锁，旧解锁最多残留 15 分钟，符合预期。

### 10.2 锁屏页 `GET /post/:id`

- 公开文章和草稿/已删除文章保持现有行为（草稿/不存在返回 404）。
- 活跃私密文章：
  - 已解锁（`privateUnlocks[id]` 未过期或 `privateMasterUntil` 未过期）→ 正常渲染 `post.ejs`，续期 15 分钟；响应带 `Cache-Control: no-store`、`Pragma: no-cache`、`Referrer-Policy: no-referrer`、`X-Robots-Tag: noindex, nofollow`，页面 head 加 `<meta name="robots" content="noindex, nofollow">`。私密文章页面不渲染上一篇/下一篇。
  - 未解锁 → 返回状态 403 的通用锁屏页（新模板，例如 `views/private-locked.ejs`）：不包含文章标题、摘要、标签、正文或封面；文案为通用的“私密图纸/需要密码”之类。页面含通用密码输入表单（POST 到 `/private/unlock`，隐藏 `postId`，字段 `password`），并提供 CSRF token（此处用 `attachCsrf` 创建 session，因为解锁状态必须写入 session；这是公共页面中少数允许创建 session 的例外）。
- 若通用密码未启用，锁屏页仍显示表单但说明未启用，提交会被拒绝（或不显示表单只给出说明——构建者可选择体验更好的呈现，但不得导致 500）。

### 10.3 解锁 `POST /private/unlock`

- 中间件：CSRF 校验（表单 `_csrf`，可用 `csrfProtect` 或等价校验）+ 独立限流器 `unlockLimiter`（新配置，如默认 20 次 / 15 分钟 / IP，配置放 `config/security.rateLimit` 下，缺省回退到默认值；不要复用 `loginLimiter`）。
- 请求体：`postId`、`password`。只对活跃私密文章有意义；无效/不存在 post 不泄露信息，可重定向或返回通用错误。
- 校验通用密码：未设置或 `bcrypt.compare(password, hash)` 失败 → 重新渲染锁屏页（403）并显示通用错误提示，不说明“密码错误”还是“未启用”之外的账号信息。成功 → 设置 `req.session.privateMasterUntil = now + 15min`，303 重定向到 `/post/:id`。
- 通用解锁对所有私密文章有效，不消耗任何分享次数，也不受分享链接过期/撤销影响。
- 失败尝试受 `unlockLimiter` 限制。

### 10.4 防止暴力尝试

- 新增独立限流器：
  - `unlockLimiter`：`POST /private/unlock`（保护通用密码猜测）。
  - 可选但对分享路由也加一个较宽松的 `shareLimiter`（例如 60 次/分钟/IP），避免大量不存在的分享码触发 bcrypt 造成 CPU 消耗。
- 分享码高熵且 token 随机高熵；失效一律返回相同通用页面。

## 11. 公开面隐藏规则

原则：所有不需要解锁就能拿到数据的公开入口都必须排除 `is_private=1` 的文章；管理后台/管理员 API（已认证）可以读取全部文章。

需要修改/确认的位置：

- `services/posts.js`
  - `listPublished`、`getPublishedBySlug`：增加 `is_private = 0`。
  - `listTags`（公开标签及计数）：只统计 `published=1 AND deleted_at IS NULL AND is_private=0` 的文章。
  - `listSummaries`（后台列表）：保留私密文章并返回 `is_private` 字段。
  - `rowToPost` 映射新列；`createPost`/`updatePost` 支持 `is_private`。
  - `listAll` 等后台查询保留全部。
- `routes/public.js`
  - `fetchPublishedPosts`、`countPublished`、`fetchHotPosts` 等 SQL 增加 `p.is_private = 0`。
  - 首页缓存（`homepage:1`）聚合数据因此天然排除私密文章；文章保存/切换私密状态后保持现有缓存失效逻辑，确保更新后缓存刷新。
  - `/tags`、`/tag/:name`、`/search`、`/random`、`/feed.xml` 依赖上述过滤；如有个别直接 SQL 也加过滤。
  - `/post/:id`：查询改为允许取到私密文章（`published=1 AND deleted_at IS NULL`），再按第 10.2 节决定锁屏或渲染；公开文章行为不变。公开文章的 prev/next 查询增加 `is_private=0`；私密文章不计算 prev/next。
  - 浏览量：私密文章解锁后渲染可照常通过 `viewCounter.increment` 计数；公开统计里的 `view_total` 已排除私密文章。
- `services/stats.js`
  - `getSiteStats` 中所有公开统计（post_count、tag_count、view_total、char_total、note_count、last_updated）增加 `is_private = 0`；草稿/回收站计数保持现有语义即可（或同样排除私密草稿，避免公开统计暗示私密文章数量；至少不能包含私密文章正文/浏览量）。
  - 为 MCP 提供管理员视图统计（例如单独函数或参数）：计入所有活跃文章（含私密、草稿）并额外返回私密文章数量 `privateCount`；公共页面继续使用过滤私密后的公开统计。
- `routes/api.js`
  - 公开 `GET /api/posts`、`GET /api/posts/:slug` 通过 service 自动过滤；如有直接 SQL 一并加过滤。
  - 管理员接口 `GET /api/posts/id/:id`、`POST /api/posts`、`PUT /api/posts/:id` 支持/返回 `is_private`；管理员列表/回收站仍可看到私密文章。
  - 标签相关公开接口使用过滤后的 `listTags`。
- `mcp/server.js`（MCP 权限等同 superadmin，详见 11.1 节）
  - `list_posts`、`get_post`、`get_post_by_id`、`list_tags`、`stats`、资源读取都使用管理员视图，能返回私密文章（以及草稿；回收站由 `includeDeleted`/回收站工具处理）。
  - `get_post_by_id` 保持管理员权限并返回 `is_private`。
  - `create_post` / `update_post` 输入 schema 增加可选 `is_private`；`update_post` 的 read-merge-write 合并该字段（未传保留原值）。
  - `delete_post` / `restore_post` 按 id 操作，天然覆盖私密文章；`readonly` token 的所有写工具仍被拒绝。
- `routes/admin.js`：`/admin/mcp` 整组路由改为 superadmin 专属（见第 7 节）。
- 导入：`upsertBySlugTx` 保留已有文章的 `is_private`；新导入默认 `0`。

### 11.1 MCP 工具与资源的具体语义

- `list_posts`：
  - 默认返回所有活跃（未删除）文章的摘要，包括公开、私密和草稿。
  - 输入 schema 增加可选 `visibility`：`'all' | 'public' | 'private' | 'draft'`，默认 `'all'`。`public` = `published=1 AND is_private=0`；`private` = `published=1 AND is_private=1`；`draft` = `published=0`。
  - 摘要中包含 `published` 和 `is_private` 字段；分页、category 过滤保持现有行为。
  - 需要一个不与公开 `listPublished` 混用的管理员列表服务函数（例如 `listForAdmin({ page, limit, category, visibility })`），确保公共调用仍走过滤后的 `listPublished`。
- `get_post`：按 slug 返回活跃文章（不论公开/私密/草稿），包含正文、标签、`is_private`、`published`；不能返回已软删除文章（需要时用 `get_post_by_id` + `includeDeleted`）。
- `get_post_by_id`：已支持管理员读取任意文章（含私密、草稿、回收站），确保返回 `is_private` 与 `published`。
- `create_post`：新增可选 `is_private`（默认 `false`）；可以创建私密文章（包括草稿或已发布私密）。
- `update_post`：新增可选 `is_private`；read-merge-write 合并现有 `is_private`，未传保留原值，显式传 `false` 取消私密；可以修改私密文章的内容、标题、`published`、`is_private` 等。
- `delete_post` / `restore_post`：按 id 操作任意文章（含私密文章），不因私密状态被过滤；软删除后分享链接失效，恢复后按规则恢复。
- `list_tags`：返回管理员视图的标签及计数（包含私密文章）；公共 `/api/tags`、页面标签仍用过滤后的 `listTags`。
- `stats`：返回管理员视图统计（包含私密文章，带 `privateCount`）；公共首页仍用过滤私密后的统计。
- MCP 资源：`ftsblog://posts/recent`、`ftsblog://posts/{slug}`、`ftsblog://tags`、`ftsblog://stats` 与上述工具一致，使用管理员视图（含私密与草稿）；描述文案相应更新，避免说“仅已发布文章”。
- `import_obsidian`：新导入文章默认 `is_private=0`；同 slug 更新已有文章时保留原 `is_private`。

### 11.2 公开面与 MCP 的边界

- 公共 HTTP 页面、`/api/posts`、`/api/posts/:slug`、`/api/tags`、首页统计、RSS：绝不返回私密文章。
- 管理后台与管理员 API（登录后）可看全部文章。
- MCP：任何有效 token（包括只读 token）都按 superadmin 读取全部文章；只有非只读 token 可以调用写工具。

## 12. 管理后台界面

### 12.1 编辑页

- `views/admin-editor.ejs` 在 `published` 旁增加“私密文章 · PRIVATE”复选框（`id="is_private"`，加载时根据 `post.is_private` 选中）。
- 说明文字：私密文章需同时勾选“已发布”；不会出现在公开页面，只能通过分享链接或通用密码访问。
- 提交 JS：像 `published` 一样把复选框转成布尔值，但未勾选时要明确传 `false`（避免 PUT 时字段缺失产生歧义）；保存后仍跳转 `/admin`。

### 12.2 控制面板

- `views/admin-dashboard.ejs` 状态列：未发布显示 `DRAFT`；已发布且私密显示 `PRIVATE`；否则 `PUBLIC`（或沿用 `PUBLISHED`）。
- 私密且已发布的文章行增加“分享”链接到 `/admin/posts/:id/shares`（草稿私密文章可显示提示需先发布，或不显示分享入口）。
- 导航栏：对 superadmin 显示“安全设置”链接（`/admin/settings`）和“MCP”链接（`/admin/mcp`）；非 superadmin 不显示。

### 12.3 分享管理页 `GET /admin/posts/:id/shares`

- 需要登录；页面显示文章标题、当前私密/发布状态和分享记录列表。
- 若文章不是“已发布且私密”，页面提示需先将文章设为已发布+私密；创建路由拒绝（400/重定向提示）。
- 新建表单：
  - 分享口令（可选，留空自动生成）。
  - 过期时间（可选 `datetime-local`）。
  - 最大次数（可选正整数）。
  - 提交到 `POST /admin/posts/:id/shares`（需 CSRF）。
- 创建/重置成功后把完整链接写入 session 一次性 flash，重定向回列表页并展示在醒目区域（带复制按钮）；刷新后不再出现。该页面（以及所有可能展示一次性链接的管理页）必须设置 `Cache-Control: no-store`，避免浏览器缓存或后退缓存保留完整链接。
- 列表列：状态（生效中 / 已过期 / 次数用完 / 已撤销 / 文章状态无效）、分享码（可展示 `/s/<code>` 路径但不含 token）、过期时间、已用 `use_count / max_uses`（无上限显示 ∞）、创建时间、操作。
- 操作：
  - `POST /admin/shares/:shareId/revoke`：撤销。
  - `POST /admin/shares/:shareId/regenerate-token`：重置口令，展示新链接一次。
  - 两个操作都需登录 + CSRF；操作后重定向回对应文章分享页。
- 状态由 `post_shares` 字段 + 当前时间 + 文章状态计算，不在库里单独存枚举。

### 12.4 通用密码设置页 `GET /admin/settings`

- 仅 superadmin 可访问；显示通用密码是否已启用。
- 表单：新密码、确认新密码、保存；单独按钮关闭/清除通用密码。
- 提交路由：`POST /admin/settings/universal-password`、`POST /admin/settings/universal-password/clear`（均需登录 + superadmin + CSRF）。
- 页面禁止缓存（`no-store`）。

## 13. 服务分层与代码组织

- `services/privateShares.js`（新）：分享记录 CRUD/查询、状态计算、随机码/口令生成、bcrypt 哈希与校验、带条件的原子扣次、`listShares`、`revokeShare`、`regenerateToken`、`deleteSharesForPost`（供 purge 使用）、通用密码读写与校验（`getUniversalPasswordHash`、`setUniversalPassword`、`clearUniversalPassword`、`verifyUniversalPassword`）。兑换函数需要接收“session 是否已解锁该文章（含通用解锁）”这一输入，已解锁时跳过分享状态检查与扣次；具体的 session 判断由路由结合 `lib/privateAccess.js` 完成。
- `lib/privateAccess.js`（新）：15 分钟会话解锁逻辑（检查/续期 per-post 与 master、标记解锁、清理过期项），可注入 `now`。
- `middleware/auth.js`：新增 `requireSuperadmin`；登录存储 `role`。
- `middleware/rateLimit.js`：新增 `unlockLimiter`（以及可选的分享限流）。
- `routes/public.js`：`/s/:code` 兑换、`/private/unlock` 解锁、`/post/:id` 私密分支。
- `routes/admin.js`：分享管理页与操作、通用密码设置页与操作、MCP 管理整组路由加 superadmin 校验、dashboard 传 role/私密状态。
- `routes/api.js`、`mcp/server.js`、`services/posts.js`、`services/stats.js`：支持 `is_private` 与公开过滤。
- 模板：`views/private-locked.ejs`、`views/share-invalid.ejs`、`views/admin-shares.ejs`、`views/admin-settings.ejs`；修改 `views/admin-editor.ejs`、`views/admin-dashboard.ejs`、`views/post.ejs`（私密页 noindex/无 prev-next）。

## 14. 安全响应头与缓存

- 中间件或路由级设置（`/s/*`、`/private/unlock`、私密文章的 `/post/:id` 渲染与锁屏、`GET /admin/posts/:id/shares` 及创建/重置后的分享管理页、`/admin/settings`）：
  - `Cache-Control: no-store`（可配 `Pragma: no-cache`）
  - `Referrer-Policy: no-referrer`
  - `X-Robots-Tag: noindex, nofollow`
- 公开文章保持现有全局安全头（`Referrer-Policy: strict-origin-when-cross-origin` 等）。
- 失效页、锁屏页不包含任何文章信息，错误信息统一，不区分记录不存在/已过期/已用完/口令错误。

## 15. 测试计划

使用 `node:test`，每个测试文件隔离 `FTS_DB_PATH` 到 `test/.tmp/...`，`before` 中调用 `initDatabase()`；路由级测试仿照 `test/api.test.js` 启动真实 app 并用 fetch 管理 cookie。需要覆盖：

1. 迁移/权限：
   - v5 迁移幂等；已有用户变为 `superadmin`；新库默认管理员也是 `superadmin`。
   - 登录 session 含 role；非 superadmin 无法 GET/POST 通用密码设置；页面导航对非 superadmin 隐藏。
   - 非 superadmin 无法访问 `/admin/mcp` 及 MCP 设置/创建 token/吊销 token 路由；superadmin 可以。
2. 公开过滤：
   - 私密已发布文章不出现在首页、`/posts`、`/notes`、`/tags`、`/tag/:name`、`/search`、`/random`、`/feed.xml`、公开 API（`/api/posts`、`/api/posts/:slug`）、站点统计。
   - 公开文章的 prev/next 不指向私密文章；私密文章不显示 prev/next。
   - 草稿私密文章同样不可通过分享访问。
3. 锁屏与通用密码：
   - 未解锁访问私密文章返回 403 锁屏页，响应体不含标题、摘要、正文；带 no-store/no-referrer/noindex 头。
   - 通用密码设置/修改/关闭；正确密码解锁后 303 跳转并可查看，session 可看其他私密文章；错误密码失败；被限流（可用小 limit 配置测试）。
   - 15 分钟滑动窗口：用注入 `now` 的 helper 单测；到点后 `/post/:id` 重新锁屏。
4. 分享链接：
   - 创建返回完整链接（仅一次可见），列表不泄露口令；自定义口令和自动口令都能兑换。
   - 兑换成功 `use_count+1` 并 303 到 `/post/:id`；同一 session 再次打开同一链接/刷新不重复扣。
   - `max_uses=1` 第二次（不同 session）失效；`max_uses=N` 生效；过期链接失效；撤销后失效；错误 token 失效；失效统一 404 通用页。
   - 过期和次数同时存在时任一不满足即失效；过期时间边界（等于当前时间视为过期）。
   - 并发兑换同一 `max_uses=1` 链接只有一个成功（原子条件 UPDATE）；可用并行 fetch/服务调用验证。
   - 重置口令后旧口令失效、新口令有效，次数/过期/分享码不变；已撤销不可重置。
   - 已通过通用密码解锁的 session 打开分享链接（包括已用完/已过期的链接）不增加 `use_count`；同一已解锁 session 重开链接不扣次。
   - 文章改为非私密/公开/软删除后分享失效；恢复后按规则可重新生效；purge 删除对应 shares 行。
5. 管理后台：
   - 编辑器可保存 `is_private`（API `POST/PUT`、MCP create/update）；`PUT /api/posts/:id` 不传 `is_private` 时保留原值，显式 `false` 才取消私密；dashboard 显示 PRIVATE 且有分享入口。
   - 分享管理页展示一次性链接的响应带 `Cache-Control: no-store`。
   - 分享页与操作需要登录和 CSRF；创建非法过期时间/次数被拒绝。
6. MCP：
   - MCP 的 `list_posts` 默认返回公开+私密+草稿，`visibility` 过滤正确；`get_post` 能按 slug 读取私密/草稿文章；`get_post_by_id` 返回 `is_private`；`list_tags`/`stats` 及资源均为管理员视图（含私密统计 `privateCount`）。
   - 写 token 的 `create_post`/`update_post` 能创建、修改私密文章，`update_post` 未传 `is_private` 保留原值、显式 `false` 取消私密；`delete_post`/`restore_post` 对私密文章生效。
   - 只读 token 可以读取私密文章，但调用任一写工具仍被拒绝。
   - MCP 公开读取（如 `/api/posts`）仍不泄露私密文章，避免管理员视图与公开面混淆。
7. 安全头：
   - `/s/*`（重定向、失效页）和私密 `/post/:id`（锁屏/解锁）包含 no-store、no-referrer、X-Robots-Tag。
   - 公共页面现有“不创建 session”测试仍通过；只有锁屏页/unlock/分享兑换允许创建 session。

## 16. 留给构建者的决定

- 具体模板样式、错误文案措辞和移动端布局，沿用现有蓝图风格即可。
- `datetime-local` 解析使用服务器本地时区还是固定 UTC 的辅助函数，只需保证 UI 显示与存储一致。
- 分享限流器的具体阈值（默认建议值可调）以及是否对 `/s/:code` 单独加限流。
- 服务函数内部组织与 SQL 写法，只要满足上述状态判断、原子扣次、统一失效页与 15 分钟会话规则。

## 17. 验收标准

- 管理员可以给私密文章生成、查看元数据、撤销、重置多条独立分享链接；链接过期/用完/撤销/口令错误时只看到通用失效页。
- 分享链接首次成功打开计一次；15 分钟内刷新/翻页不重复计次；超过 15 分钟后重新上锁，要再看需重开链接或输通用密码。
- superadmin 能设置/修改/清除通用密码；普通管理员无权限；通用密码解锁不扣分享次数。
- 所有公开读取路径都不泄露私密文章；解锁前拿不到文章内容/标题/摘要。
- MCP 密钥只能由 superadmin 创建/禁用；持有有效 MCP token 时可按管理员视图对私密文章增删改查（只读 token 不能写）。
- 迁移幂等，旧数据继续正常公开显示；现有测试通过，新增测试覆盖上述行为。
