# FTS-BLOG · 工程蓝图博客系统

**Frontend Test Suite - Blog** | Engineering Blueprint Aesthetic

一个基于工程蓝图/技术图纸风格的博客系统，支持从 Obsidian 笔记库直接导入文章。
内置「蓝图 / 纸墨」双主题，可一键切换。

## ✨ 功能亮点

- **双主题**：工程蓝图（默认）与纸墨风格，选择保存在浏览器，首屏无闪烁
- **Obsidian 导入**：frontmatter、Wiki 链接、图片嵌入、Callout、表格一次转换
- **完整后台**：文章 CRUD、Markdown 实时预览、图片上传与图片库、密码修改
- **站内体验**：首页统计面板、热门图纸、搜索、随机跳转、文章 TOC、阅读进度
- **安全**：bcrypt + session + CSRF + 登录/API 限流 + DOMPurify
- **MCP**：可选的 Streamable HTTP MCP Server，让 agent 管理文章、图片和 Obsidian 导入
- **回收站**：删除是软删除，30 天内可恢复，后台可彻底删除
- **零构建**：EJS 服务端渲染，`git pull` + `npm ci` + `pm2 reload` 即可上线
- **一键部署**：`scripts/deploy.sh` 自动拉代码、装依赖、跑测试、重启、健康检查

## 📦 环境要求

- Node.js **>= 22**（见 `package.json` 的 `engines`）
- npm
- 生产环境建议使用 PM2 托管
- 可选：Nginx / Caddy 等反向代理

## 🚀 快速开始

### 本地开发

```bash
# 安装依赖
npm install

# 可选：创建个人配置（不提交到仓库）
cp config.example.json config.json

# 运行测试
npm test

# 启动服务器（前台运行）
npm start
# 或开发模式（nodemon 自动重启）
npm run dev
```

访问：

| 地址 | 说明 |
|---|---|
| http://localhost:3000 | 主页 |
| http://localhost:3000/admin | 管理后台 |
| http://localhost:3000/api | API 文档 |
| http://localhost:3000/healthz | 健康检查 |

> 首次启动会自动创建管理员并打印随机密码，见下方「管理员凭证」。

## 🚢 生产部署（PM2）

### 首次部署

```bash
# 1. 拉取代码
git clone git@github.com:Xiaji-yu/fts-blog.git /var/www/fts-blog
cd /var/www/fts-blog

# 2. 安装生产依赖
npm ci --omit=dev

# 3. 个人配置（可选；不创建则使用内置默认值）
cp config.example.json config.json
# 编辑 config.json：站点名、域名、备案号、端口、TRUST_PROXY 等

# 4. 用 PM2 启动（ecosystem 会把 NODE_ENV 设为 production）
pm2 start ecosystem.config.js

# 5. 保存进程列表并设置开机自启
pm2 save
pm2 startup    # 按输出的提示执行一次
```

首次启动时管理员的随机密码会打印在日志里：

```bash
# 进程名默认是 blog；用 APP_NAME 启动过的话换成实际名字，如 fts-blog
pm2 logs blog --lines 50 --nostream
# ✓ Admin user created (username: admin, password: admin-xxxxxxxxxxxx)
```

登录后请立即在后台修改密码。

> PM2 进程名默认是 `blog`（`ecosystem.config.js`）。如果部署时用
> `APP_NAME=fts-blog pm2 start ecosystem.config.js`，进程名就是 `fts-blog`。

### 日常更新：一键部署

```bash
cd /var/www/fts-blog
bash scripts/deploy.sh
```

脚本按顺序执行，任一步失败立即退出：

1. 检查运行用户（禁止 root / sudo）和 PM2、Node
2. 自动从 `pm2 jlist` 找到 `pm_cwd` 指向本仓库的进程
3. `git pull --ff-only`（工作区有未提交改动会拒绝）
4. `npm ci --omit=dev`
5. `npm test`
6. `pm2 reload <进程名> --update-env`
7. 轮询 `/healthz`，成功后 `pm2 save`

> `pm2 reload --update-env` 会把脚本里的 `TRUST_PROXY=1` 写进进程环境；
> 健康检查成功后再 `pm2 save`，服务器重启后环境仍然有效。

### 脚本参数

| 用法 | 作用 |
|---|---|
| `bash scripts/deploy.sh` | 自动识别 PM2 进程并更新 |
| `APP_NAME=fts-blog bash scripts/deploy.sh` | 手动指定 PM2 服务名 |
| `PORT=3000 bash scripts/deploy.sh` | 覆盖健康检查端口 |
| `HEALTH_URL=http://127.0.0.1:3000/healthz bash scripts/deploy.sh` | 完全自定义健康检查地址 |
| `SKIP_TESTS=1 bash scripts/deploy.sh` | 跳过测试直接上线 |
| `ALLOW_DIRTY=1 bash scripts/deploy.sh` | 允许带未提交改动部署 |
| `TRUST_PROXY=0 bash scripts/deploy.sh` | 关闭 trust proxy（直连、无反向代理时） |

端口解析优先级：`PORT` 环境变量 → PM2 进程的 `env.PORT` → `config.json` 的
`server.port` → `3000`。

### 启用 nginx gzip（可选）

如果 nginx 反代本服务，希望压缩 JS/CSS/JSON（mermaid 包约 3.5 MB，gzip 后约 1 MB），
在 HTTPS server 块中加入：

```nginx
gzip on;
gzip_vary on;
gzip_min_length 1024;
gzip_proxied any;
gzip_comp_level 6;
gzip_types text/css application/javascript text/javascript application/json application/xml image/svg+xml;
```

`gzip_proxied any;` 不能省，否则经反代的响应不会被压缩。改完执行
`sudo nginx -t && sudo systemctl reload nginx` 生效。

### 部署故障排查

**脚本提示「PM2 里没有 xxx，但端口 3000 已被占用」**

说明端口被占，但占用者不是当前用户的 PM2 进程。先确认：

```bash
pm2 ls
ss -ltnp | grep :3000
```

- 如果服务在 PM2 里但名字不同：`APP_NAME=<真实名字> bash scripts/deploy.sh`
- 如果服务由 systemd 管理：`systemctl status <服务名>`，部署时改用
  `systemctl restart <服务名>`
- 如果服务是直接 `node server.js` 起的：建议迁移到 PM2，便于统一更新

**日志出现 `ERR_ERL_UNEXPECTED_X_FORWARDED_FOR`**

Express 收到 `X-Forwarded-For` 但没有开 trust proxy。确认反向代理存在后执行：

```bash
TRUST_PROXY=1 pm2 reload <进程名> --update-env
pm2 save
```

也可以永久写进 `config.json`：

```json
{ "server": { "trustProxy": 1 } }
```

**健康检查失败**

```bash
curl -v http://127.0.0.1:3000/healthz
pm2 logs <进程名> --lines 50 --nostream
```

常见原因：端口与 `PORT` 不一致、数据库文件权限、依赖未安装完整。

**回滚**

脚本不会自动回滚。需要回滚时：

```bash
git log --oneline -5
git checkout <上一个可用提交>
bash scripts/deploy.sh
```

### 反向代理示例（Nginx）

```nginx
server {
    listen 443 ssl http2;
    server_name blog.example.com;

    # fonts.css 里有几十 KB 的 unicode-range，gzip 后只有几 KB。
    gzip on;
    gzip_comp_level 5;
    gzip_min_length 1024;
    gzip_types text/css application/javascript application/json application/xml image/svg+xml;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

有反向代理时保持 `TRUST_PROXY=1`，限流才能按真实客户端 IP 计数。

### 备份

需要备份的有（都不在 git 里）：

- `config.json`：站点配置
- `data/`：加密 SQLite 数据库（默认 `data/blog.db`）、session secret
- `uploads/`：上传的图片
- 数据库密钥：默认 `~/.config/fts-blog/db.key`，或自定义的 `FTS_DB_KEY` / `FTS_DB_KEY_FILE`

加密数据库与密钥必须**分开保存**，不要放进同一个归档。直接复制正在写入的数据库文件不保证一致，建议先停止服务再备份：

```bash
# 1. 停止写入（进程名以实际 PM2 名称为准）
pm2 stop blog

# 2. 归档配置、数据库与上传目录；排除所有 .key 文件
tar czf fts-blog-backup-$(date +%F).tar.gz --exclude='*.key' config.json data uploads

# 3. 确认归档中不包含密钥文件
if tar tzf fts-blog-backup-$(date +%F).tar.gz | grep -qE '\.key$'; then
  echo '错误：归档包含密钥文件'; exit 1
fi

# 4. 把密钥单独备份到另一处安全位置（目录需已存在）
install -m 600 ~/.config/fts-blog/db.key /path/to/separate-secure-backup/db.key

# 5. 恢复服务
pm2 start blog
```

- 使用自定义 `FTS_DB_PATH` 时，把命令中的 `data` 换成实际数据库路径所在的文件或目录；隐式密钥位于 `<数据库路径>.key`，若落在 `data/` 内会被 `--exclude='*.key'` 排除。
- 使用 `FTS_DB_KEY_FILE` 且密钥文件不以 `.key` 结尾、或位于 `data/` 内时，额外用 `--exclude` 排除实际密钥路径（或把密钥移出 `data/`），并把第 4 步的源路径换成该文件。
- 详细说明见下方「数据库加密」。

## ⚙️ 个性化配置

所有可定制项都在 `config.json` 中。配置加载器（`config/loader.js`）内置完整默认值，
`config.json` 只需覆盖想改的项。

```bash
cp config.example.json config.json
```

### 配置段说明

| 段 | 用途 |
|---|---|
| `site` | 站点名称、描述、图号前缀、阅读速度、`url`（RSS/OG 规范地址；不设置时按请求的域名/协议自动推导） |
| `author` | 署名、项目名、版本号 |
| `blueprint` | 蓝图前缀、所有 UI 标签文本 |
| `admin` | 管理后台标题、按钮文案、表单标签 |
| `api` | API 文档页面标题、基础 URL |
| `footer` | 公网安备/ICP 备案号及链接 |
| `errors` | 404 等错误页面的文案 |
| `server` | 端口、内外网 URL、`trustProxy`（代理跳数）、请求体大小限制 |
| `database` | 数据库路径、保存超时 |
| `auth` | 默认用户名、密码策略、bcrypt 轮数 |
| `session` | 会话过期时间、cookie 安全选项（`cookieSecure` 可强制 HTTPS cookie）、内存会话上限与清理间隔 |
| `security` | 登录/API 速率限制 |
| `upload` | 上传目录、大小限制、允许的文件类型 |
| `import` | Obsidian 笔记目录（默认 `经验`）、callout 图标映射 |
| `mcp` | MCP 开关、端口、限流、审计保留天数、软删除保留天数 |
| `features` | `nMark`、DOMPurify 等开关 |
| `pagination` | 文章列表默认每页数量 |

> `config.json` 已加入 `.gitignore`，不会提交到仓库；`config.example.json` 是模板。

### 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `config.server.port`（3000） | 监听端口，优先级高于配置文件 |
| `TRUST_PROXY` | 生产脚本注入 `1` | 反向代理跳数；直连时设为 `0` |
| `SESSION_SECRET` | 自动生成到 `data/.session-secret` | 会话签名密钥，跨重启保持登录态 |
| `NODE_ENV` | `production`（ecosystem） | 生产环境会启用 Secure cookie 等行为 |
| `FTS_DB_PATH` | `config.database.path` | 覆盖数据库文件路径（测试也用它隔离临时库） |
| `FTS_DB_KEY` | 自动密钥文件 | 数据库密钥（64 位 hex），优先级最高；不会打印到日志 |
| `FTS_DB_KEY_FILE` | 未设置（使用隐式密钥路径） | 密钥文件路径（内容为 64 位 hex）；显式指定但文件缺失会启动失败 |

## 🔐 数据库加密

数据库使用 SQLCipher 4 兼容的页面级透明加密（驱动：`better-sqlite3-multiple-ciphers`），密钥为 32 字节（64 位十六进制）。

- **默认密钥**：保存在 `~/.config/fts-blog/db.key`，首次创建数据库时自动生成（父目录 `0700`、密钥文件 `0600`）。设置了 `FTS_DB_PATH` 时，隐式密钥文件位于 `<数据库路径>.key`。
- **显式密钥**：可用 `FTS_DB_KEY` 直接提供 64 位 hex，或用 `FTS_DB_KEY_FILE` 指定密钥文件。显式变量存在但值为空/非法、或文件缺失时会直接拒绝启动，不会回退或自动生成新密钥。
- **旧库迁移**：首次启动检测到旧的明文 SQLite 数据库时，会自动迁移为加密库，校验完整性后原子替换，成功后不保留明文备份；迁移失败时保留原明文库并清理临时文件。
- **密钥丢失不可恢复**：没有密钥无法解密数据库。已有加密库但隐式密钥缺失时，服务会拒绝启动且不会生成新的 `.key` 文件，避免误覆盖。
- **备份与保密**：加密数据库与密钥必须分开保存；停服备份（或使用一致性的 SQLite 备份方式）并确认归档中不包含密钥。密钥丢失后备份也无法恢复。不要提交密钥文件（`.gitignore` 已包含 `*.key`）。
- **手动生成密钥**：`openssl rand -hex 32`

## 🔐 管理员凭证

- **用户名**：`config.json` → `auth.defaultUsername`（默认 `admin`）
- **密码**：首次启动时自动生成随机密码，格式为 `{密码前缀}-{随机6字节hex}`，
  打印在启动日志里；请登录后立即修改

如果忘记了密码，可以在服务器上执行：

```bash
pm2 logs <进程名> --lines 100 --nostream | grep "Admin user created"
```

密码只在首次创建时打印，之后无法从日志找回；必要时可清空 `users` 表重新初始化
（会丢失后台账号，不影响文章）。

## 📝 Obsidian 导入功能

### 使用方法

1. 登录管理后台：http://localhost:3000/admin
2. 点击「📥 导入 Obsidian」
3. 拖拽或选择 `.md` 文件，或点击「扫描经验目录」导入 `经验/` 下的全部笔记
4. 点击「开始导入」

笔记目录可以在 `config.json` 的 `import.obsidianDir` 中修改。

### 支持的 Obsidian 语法

- ✅ YAML frontmatter（title、date、tags 等）
- ✅ Wiki 链接 `[[Link]]` → `[Link](/post/:id)`（杂谈 `/notes/:id`、私密 `/private/:id`）
- ✅ 图片嵌入 `![[image.png]]` → `/uploads/...`
- ✅ Callout 语法 `> [!note]` → 引用块
- ✅ 标签自动提取
- ✅ frontmatter `category: note` 可将导入内容归入杂谈（缺省为技术文章）
- ✅ 表格单元格管道符自动转义
- ✅ 批量导入（同名文件视为更新：按 slug 匹配已有文章，刷新内容与 `updated_at`，保留 `created_at`、发布状态和浏览量）

## 🔌 路由 / API 端点

### 公开页面

| 路径 | 说明 |
|---|---|
| `/` | 首页（分页 + 状态面板 + 热门图纸 + 站内搜索） |
| `/posts` | 全部文章归档（鼓轮列表，可用 `?category=article|note` 筛选） |
| `/notes` | 杂谈列表（卡片视图） |
| `/post/:id` | 技术文章页（阅读时长、浏览量、TOC、上一篇/下一篇） |
| `/notes/:id` | 杂谈文章页；旧 `/post/:id` 会 302 到规范路径 |
| `/private/:id` | 私密文章页（未解锁显示锁屏；旧 `/post/:id` 302 到此） |
| `/private/unlock` | POST 通用密码解锁入口 |
| `/s/:code?token=` | 兑换私密分享链接（成功后跳 `/private/:id`） |
| `/random` | 随机跳转到一篇已发布文章（`?type=note` 只随机杂谈） |
| `/tags` | 标签索引 |
| `/tag/:name` | 标签归档 |
| `/search?q=` | 站内搜索 |
| `/feed.xml` | RSS 2.0 订阅 |
| `/healthz` | 健康检查（`{ ok, uptime, ts }`） |
| `/api` | API 文档页 |
| `/admin/mcp` | MCP 配置页（token、开关、限流、审计） |
| `/admin/trash` | 回收站（软删除文章） |

### 公开 API

- `GET /api/posts` — 已发布文章列表（分页，可选 `?category=article|note`）
- `GET /api/posts/:slug` — 按 slug 获取文章
- `GET /api/tags` — 所有标签（含文章数）
- `GET /api/auth/csrf` — 获取当前会话的 CSRF Token

### 管理 API（需要登录 + CSRF Token）

- `POST /api/auth/login` — 登录（限流保护，无需 CSRF）
- `POST /api/auth/logout` — 登出
- `PUT /api/auth/password` — 修改密码
- `GET /api/posts/id/:id` — 按 ID 获取文章
- `GET /api/posts/deleted` — 回收站列表
- `POST /api/posts` / `PUT /api/posts/:id` / `DELETE /api/posts/:id` — 文章 CRUD（DELETE 为软删除）
- `POST /api/posts/:id/restore` — 从回收站恢复
- `DELETE /api/posts/:id/purge` — 彻底删除（仅回收站中的文章）
- `POST /api/tags` — 创建标签
- `POST /api/upload` — 上传图片
- `GET /api/uploads` — 图片列表
- `DELETE /api/uploads/:filename` — 删除图片
- `GET /admin/import/status` — 导入统计（管理端页面）

> 除登录外的所有写操作都要求 CSRF Token：表单以 `_csrf` 字段提交，
> fetch 请求以 `X-CSRF-Token` 请求头发送（从 `<meta name="csrf-token">` 获取）。
> 编程方式调用 API 时，令牌来自 `POST /api/auth/login` 响应中的 `csrfToken` 字段，
> 或 `GET /api/auth/csrf`。登录接口受速率限制保护，无需 CSRF。

## 🤖 MCP Server（可选）

项目内置一个 **Streamable HTTP MCP Server**，让 agent 直接管理文章、标签、图片和 Obsidian 导入。

- 与博客**同一个 Node 进程**，共享数据库、缓存和领域层
- 只监听 `127.0.0.1:3100`，公网入口统一由 Nginx 的 `/mcp` 转发
- 默认**关闭**；在后台 `/admin/mcp` 一键启用
- 认证只使用 Bearer token；IP/域名限制交给 Nginx，应用不参与
- 每次调用写入 `data/mcp-audit-YYYY-MM-DD.jsonl`，默认保留 90 天
- 删除文章是**软删除**，进入回收站，30 天后自动彻底删除

### 1. 在后台生成 token

首次部署时 token 列表为空，**不会自动生成**。

1. 登录 `/admin/mcp`
2. 在「访问令牌」里填写名称（可留空），选择是否只读，点击「生成 Token」
3. 立刻复制弹出的 token（形如 `ftsb_a1b2c3d4_...`），**明文只显示一次**
4. 在同一个页面可以随时吊销单个 token 或「吊销全部 Token」

没有有效 token 时，MCP 无法启用；即使被旧配置开启，所有请求也会返回 401。

### 2. 启用

在 `/admin/mcp` 勾选「启用 MCP」，确认端口 `3100`，保存。启动日志会出现：

```text
✓ MCP listening on http://127.0.0.1:3100/mcp
```

MCP 默认关闭，升级代码不会自动开启。

### 3. Nginx

```nginx
# 同一域名下的 /mcp，精确匹配到 MCP 端口
location = /mcp {
    proxy_pass http://127.0.0.1:3100;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
    proxy_read_timeout 3600s;
    client_max_body_size 10m;
}

# 可选：网络层白名单，应用不再做 IP 校验
# allow 203.0.113.7;
# allow 198.51.100.0/24;
# deny all;
```

> 没有 Nginx 时，只能本机访问 `http://127.0.0.1:3100/mcp`。
> 不要用 `-p 0.0.0.0:3100:3100` 直接把 MCP 端口暴露到公网。

### 4. 客户端配置

OpenCode（`opencode.json`）：

```jsonc
{
  "mcp": {
    "servers": {
      "ftsb": {
        "type": "remote",
        "url": "https://blog.example.com/mcp",
        "oauth": false,
        "headers": { "Authorization": "Bearer ftsb_xxxxxxxx_..." }
      }
    }
  }
}
```

Cursor（`mcp.json`）：

```json
{
  "mcpServers": {
    "ftsb": {
      "url": "https://blog.example.com/mcp",
      "headers": { "Authorization": "Bearer ftsb_xxxxxxxx_..." }
    }
  }
}
```

Claude Desktop 用 `mcp-remote` 代理：

```bash
npx -y mcp-remote https://blog.example.com/mcp \
  --header "Authorization: Bearer ftsb_xxxxxxxx_..."
```

`/admin/mcp` 会根据 `site.url` 生成可直接复制的片段。

### 5. 可用工具

| 工具 | 说明 |
|---|---|
| `list_posts` / `get_post` / `get_post_by_id` | `list_posts` 返回文章摘要（可按 `category` 筛选）；后两者读取完整文章 |
| `create_post` / `update_post` | 创建、更新（Markdown，支持 `category`） |
| `delete_post` / `restore_post` | 软删除、恢复 |
| `list_tags` / `create_tag` | 标签 |
| `upload_image` / `list_uploads` / `delete_upload` | 图片（base64，5 MB 上限） |
| `stats` | 文章、草稿、回收站、浏览、字数统计 |
| `import_obsidian` | 导入单篇 Obsidian Markdown |

同时暴露 resources：`ftsblog://posts/recent`、`ftsblog://posts/{slug}`、`ftsblog://tags`、`ftsblog://stats`；prompts：`write-post`、`import-obsidian`、`seo-review`。

### 6. 安全模型

- token 等同于管理员权限。只读 token 会拒绝所有写工具。
- token 只存 SHA-256 哈希；吊销后下一次请求立即生效。
- 审计记录 token 前缀、工具、参数摘要、客户端 IP、耗时，不记录正文和完整 token。
- 泄露处置：`/admin/mcp` 吊销 token → 查审计 → 重新生成。详见 `SECURITY.md`。
- 公网务必启用 HTTPS；Nginx 的 `allow/deny` 是应用层之外的第二道边界。

## 🎨 设计特点

- **双主题切换**：导航栏右侧的「纸墨 / 蓝图」按钮，管理后台固定在右上角。
  选择保存在 `localStorage`（键名 `fts-theme`），并在首屏绘制前应用，刷新不闪烁。
  - **蓝图（默认）**：深海军蓝背景 + 青色网格线，工程图纸气质
  - **纸墨**：米白纸面 + 墨黑细线，与 `xiaji-home` / `dashboard` / `Moments`
    共用同一套色板（`#f5f4f1` / `#111` / `#cbc9c3`）；蓝色光晕、扫描线、
    鼠标光晕关闭，背景换成极淡墨点阵
- **技术规格块**：图号/比例等元数据标注
- **罗盘「N」标记**：右上角固定定位
- **双语标题**：中文 + 英文等宽字体
- **中文宋体按需加载**：屏显臻宋（瘦金风格）按常用度切成 woff2 分片，
  首屏只下载实际用到的分片（通常几百 KB，而不是 1.8MB 整包），
  `<head>` 里 preload 最常用的两片，不会出现「先系统字体、
  几秒后再变成自定义字体」
- **卡片系统**：带技术注释的博客文章卡片（含阅读时长、浏览量）
- **代码高亮**：服务端 marked + highlight.js；蓝图用 GitHub Dark，
  纸墨用 GitHub Light，随主题自动切换
- **Mermaid 图表**：```` ```mermaid ```` 代码块按需加载 Mermaid 客户端渲染，
  随纸墨/蓝图主题重绘，无图表的页面不加载 3.5 MB 的包
- **顶部导航**：全站公开页导航（首页/归档/杂谈/标签/搜索/RSS），当前页高亮
- **首页状态面板**：技术文章数、标签数、总浏览、总字数、最后更新
- **热门图纸**：按浏览量排序的 Top 3 速览条
- **杂谈模块**：文章表内的单值分类 `category`（`article` 技术文章 / `note` 杂谈）。旧文章自动归入技术文章；后台、API、MCP 和 Obsidian frontmatter 均可指定分类
- **首页搜索 + 随机图纸**：快速检索与随机发现（`/random`）
- **阅读进度条 + 回到顶部**：全局滚动辅助（尊重 `prefers-reduced-motion`）
- **趣味细节**：首页标语打字机效果、蓝图扫描线扫过标题区

### 主题实现

配色以 RGB 通道变量定义在 `public/css/style.css` 的 `:root` 中，纸墨主题在
`public/css/theme-paper.css` 里用 `html[data-theme="paper"]` 覆盖：

```css
html[data-theme="paper"] {
  --bg: #f5f4f1;
  --tint-rgb: 17, 17, 17;
  --accent: #111111;
  /* ... */
}
```

增加第三套主题只需：

1. 新建 `public/css/theme-xxx.css`，覆盖 `html[data-theme="xxx"]` 下的变量
2. 在 `views/partials/header.ejs` 中引入该文件
3. 在 `public/js/main.js` 的 `initTheme()` 里扩展切换逻辑
   （当前是 `blueprint ↔ paper` 二选一，可改成按数组循环）

### 字体

`public/fonts/屏显臻宋-瘦金风格.ttf` 是 3.2MB 的全量字体。直接引用时，
浏览器要等 HTML → CSS → 布局都完成才知道字体地址，再下载整包，配合
`font-display: swap` 就会出现「默认字体先显示、几秒后换成自定义字体」。

现在由 `scripts/build-font.py` 按字符常用度切成多个 woff2，并生成：

- `public/css/fonts.css`：每个分片一个 `@font-face` + `unicode-range`
- `public/fonts/pxzs/*.woff2`：带内容 hash 的分片文件
- `public/fonts/pxzs/manifest.json`：`app.js` 读取后 preload 最常用的两片

浏览器只下载页面实际用到的片（实测首页/文章页各命中 5 片、约 490KB，
而整包 woff2 是 1.8MB），其余分片和缓存命中都不会产生请求。分片产物
已提交到仓库，普通部署不需要 Python 环境。

换字体或调整分片后重新生成（需要 Python 3 + `fonttools` + `brotli`）：

```bash
python3 -m pip install fonttools brotli
python3 scripts/build-font.py          # 默认 500 字一片
python3 scripts/build-font.py --prune  # 顺便清理旧分片
```

## 🛠 技术栈

- **后端**：Node.js + Express
- **数据库**：SQLite（SQLCipher 页面级加密，`better-sqlite3-multiple-ciphers`），密钥管理 `database/key.js`，连接与明文迁移 `database/crypto.js`，统一数据访问层 `database/db.js`（串行操作 + 事务回滚）
- **迁移**：顺序迁移 `database/migrations.js`（`schema_migrations` 表）
- **前端**：HTML/CSS/JS + EJS 模板，无常规构建步骤（字体分片为预生成产物）
- **认证**：bcrypt + express-session + CSRF + 登录限流
- **Markdown**：marked + highlight.js + DOMPurify（XSS 净化）+ Mermaid（按需加载）
- **测试**：Node 内置 test runner（`npm test`）

## 📁 项目结构

```text
fts-blog/
├── server.js                  # 入口：初始化数据库 + 启动监听
├── app.js                     # Express 应用装配（可被测试直接导入）
├── ecosystem.config.js        # PM2 生产配置（支持 APP_NAME 覆盖进程名）
├── package.json               # 依赖配置
├── config.json                # 个性化配置（不提交到仓库）
├── config.example.json        # 配置模板
├── config/
│   └── loader.js              # 配置加载器（内置默认值 + 深度合并）
├── database/
│   ├── db.js                  # 统一数据访问层（加密连接 + 串行操作 + 事务）
│   ├── key.js                 # 数据库密钥解析/生成（FTS_DB_KEY / 密钥文件）
│   ├── crypto.js              # SQLCipher 加密连接、文件检查与明文库迁移
│   ├── migrations.js          # 顺序数据库迁移
│   ├── init.js                # 初始化：迁移 + 管理员 + 种子数据
│   └── seed.js                # 示例文章种子
├── lib/
│   ├── obsidian.js            # Obsidian 语法转换（可单测）
│   ├── slug.js                # slug 生成与校验
│   ├── viewCounter.js         # 浏览量统计
│   └── cache.js               # 内存 TTL 缓存
├── middleware/
│   ├── auth.js                # 认证中间件
│   ├── csrf.js                # CSRF 防护
│   └── rateLimit.js           # 登录/API 限流
├── services/                  # 领域层（HTTP API 与 MCP 共用）
│   ├── posts.js               # 文章 CRUD、软删除、恢复
│   ├── uploads.js             # 图片校验与存储
│   ├── import.js              # Obsidian 导入
│   └── stats.js               # 站点统计
├── mcp/                       # MCP Server（同进程，仅监听 127.0.0.1）
│   ├── http.js                # Streamable HTTP 传输
│   ├── server.js              # tools / resources / prompts
│   ├── runtime.js             # 启停、端口热更新、回滚
│   ├── auth.js                # Bearer 认证
│   ├── tokens.js              # token 哈希存储
│   ├── rateLimit.js           # 每 token 令牌桶
│   ├── audit.js               # JSONL 审计
│   └── config.js              # data/mcp-config.json
├── routes/
│   ├── api.js                 # REST API + 上传 + 图片库
│   ├── admin.js               # 管理页面
│   ├── public.js              # 公开页面 + RSS + 搜索 + 标签
│   └── import.js              # Obsidian 导入
├── scripts/
│   ├── deploy.sh              # 生产一键更新（pull + npm ci + 测试 + reload + 健康检查）
│   ├── build-font.py          # 把全量 TTF 切成按常用度排序的 woff2 分片
│   └── font-slice-ranges.txt  # 分片用的常用度 unicode-range 数据
├── public/
│   ├── css/
│   │   ├── style.css          # 基础 + 蓝图主题（默认）
│   │   ├── fonts.css          # 字体分片 @font-face（build-font.py 生成）
│   │   └── theme-paper.css    # 纸墨主题（变量覆盖 + 组件适配）
│   ├── fonts/
│   │   └── pxzs/              # 按需加载的 woff2 分片 + manifest.json
│   └── js/
│       └── main.js            # 主题切换、滚动、TOC、灯箱、复制代码等
├── views/
│   ├── index.ejs              # 主页（分页）
│   ├── post.ejs               # 文章页（TOC/上下篇/浏览量）
│   ├── tags.ejs               # 标签索引
│   ├── search.ejs             # 搜索/标签归档
│   ├── 404.ejs                # 404 页面
│   ├── api-info.ejs           # API 文档
│   ├── admin-*.ejs            # 管理后台（登录/仪表盘/编辑器/导入/预览）
│   └── partials/
│       ├── header.ejs         # 头部（主题、OG/RSS/CSRF meta、高亮样式）
│       └── footer.ejs         # 底部（备案 + 标签/搜索/RSS 链接）
├── uploads/                   # 图片上传目录（不提交）
├── data/                      # SQLCipher 加密数据库 + session secret（不提交）
├── 经验/                       # Obsidian 笔记源目录
├── examples/                  # 导入示例文件
└── test/                      # node:test 自动化测试
```

## 🧪 测试

```bash
npm test
```

- `test/obsidian.test.js` — frontmatter 解析与 Obsidian 语法转换
- `test/db.test.js` — 数据层（迁移幂等、读写、事务回滚/提交、密文落盘）
- `test/db-key.test.js` — 密钥解析、优先级、自动生成与权限检查
- `test/db-crypto.test.js` — 加密连接、明文迁移、错误密钥与迁移失败保护
- `test/api.test.js` — 端到端（登录、CSRF、文章 CRUD、RSS、搜索、限流、健康检查）
- `test/posts-soft-delete.test.js` — 软删除、恢复、slug 复用、回收站清理
- `test/mcp.test.js` — MCP 认证、协议、工具、resources/prompts、审计、限流
- `test/admin-mcp.test.js` — MCP 配置页、CSRF、token 生命周期
- `test/slug.test.js` — slug 生成与校验规则

测试使用独立的临时数据库（`test/.tmp/`），不影响 `data/blog.db`。

## 📝 许可证

MIT
