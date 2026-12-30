# SQLCipher 数据库加密实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 FTS-BLOG 的明文 `sql.js` 数据库替换为 SQLCipher 4 兼容的页面级加密 SQLite，支持密钥管理、旧明文库自动迁移，且业务层零改动。

**Architecture:** 新增 `database/key.js` 负责密钥解析/生成，`database/crypto.js` 负责检查文件、打开加密连接与明文库迁移；`database/db.js` 保持原有 `{ exec, run, transaction, databasePath }` 接口，内部改用 `better-sqlite3-multiple-ciphers` 同步连接与显式 SQL 事务。所有业务 SQL、路由、API、MCP 不变。

**Tech Stack:** Node.js >=22, `better-sqlite3-multiple-ciphers@^13.2.0`, `cipher='sqlcipher'`, `legacy=4`, 32-byte raw key, `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-29-sqlcipher-database-encryption-design.md`

## Global Constraints

- 不修改任何业务 SQL、表结构、迁移、服务层、路由、API 或 MCP 的业务逻辑。
- `database/db.js` 对外保持：`exec(sql, params) -> Promise<[{ columns, values }]>`、`run(sql, params) -> Promise<{ changes }>`、`transaction(fn)` 的 `tx.exec/run/lastInsertRowid`、`databasePath()`。
- 密钥：64 位十六进制字符串转换为 32 字节 `Buffer`；绝不拼入 SQL 字符串，绝不打印到日志，绝不写入仓库/config。
- 显式密钥来源（`FTS_DB_KEY` / `FTS_DB_KEY_FILE`）缺失或格式错误时直接报错，不自动生成；已有加密库但隐式默认密钥缺失时拒绝启动且不写新密钥。
- 旧明文库迁移必须成功校验后才能原子替换原文件，迁移失败保留原明文库且清理临时文件；成功后不保留明文备份。
- 不启用 WAL；不改变 `data/` 目录中已有示例库文件本身（运行/测试时按需加密临时库）。
- 密钥生成文件权限 `0600`、父目录 `0700`，文件以 `flags: 'wx'` 创建。
- 新测试使用 `path.join(__dirname, '.tmp', ...)` 或独立临时目录隔离，并在 `after()` 清理。

## Review Focus

- **执行结果形状兼容：** `exec()` 对 `SELECT`、`PRAGMA table_info`、空结果集返回的 `columns/values` 与 sql.js 一致；绑定参数中的 `undefined` 归一化为 `null`，否则旧调用会抛错。
- **异步事务回滚：** `db.transaction(async fn)` 内的 `await`（如 bcrypt、migration）不能让其他队列操作插入事务；抛错必须真正 `ROLLBACK`。
- **明文迁移完整性：** 带 `AUTOINCREMENT`、索引、多表、数据的明文库迁移后主键序列、索引、数据全部保留；`rename` 失败时原明文库仍在且 `.enc.tmp` 被清理。
- **密钥故障安全：** 错误密钥、丢失密钥、非法密钥不得改写密文库；已有加密库丢失默认密钥时不得生成新 `.key` 文件。
- **密文落盘：** 集成测试写入长文本后，数据库文件头不是 `SQLite format 3\0`，且文件字节不包含明文标题/标签。

---

### Task 1: 引入加密驱动并实现密钥模块

**Files:**
- Modify: `package.json`、`package-lock.json`
- Create: `database/key.js`
- Test: `test/db-key.test.js`

**Interfaces:**
- Consumes: 无（独立模块）。
- Produces:
  - `parseKeyHex(raw: string) -> Buffer`：trim 后校验 `/^[0-9a-fA-F]{64}$/`，否则抛错；返回 32 字节 `Buffer`。
  - `defaultKeyPath() -> string`：`path.join(os.homedir(), '.config', 'fts-blog', 'db.key')`。
  - `resolveKey({ env = process.env, dbPath, allowGenerate = false } = {}) -> { key: Buffer, source: 'env'|'file'|'generated', keyPath: string|null, warning: string|null }`。
    - `env.FTS_DB_KEY` 非空时优先，`keyPath: null`；非法抛错。
    - 否则 `env.FTS_DB_KEY_FILE` 非空时：路径 `path.resolve`，不存在直接抛 `密钥文件不存在: <path>`，不生成；读取后 `parseKeyHex`；`keyPath` 为该路径。
    - 否则隐式路径：`env.FTS_DB_PATH ? path.resolve(env.FTS_DB_PATH) + '.key' : defaultKeyPath()`；存在则读取为 `source:'file'`；不存在时仅 `allowGenerate === true` 才生成（`fs.mkdirSync(dir,{recursive:true,mode:0o700})`，`fs.writeFileSync(keyPath, hex, { flag:'wx', mode:0o600 })`，`source:'generated'`），否则抛 `数据库解密密钥不存在: <path>`。
    - 已存在/读取的密钥文件在 POSIX 上若 `stat.mode & 0o077 !== 0`，返回 `warning` 字符串（不抛错）。
- 环境要求：`package.json` 的 `engines.node` 改为 `>=22`。

- [ ] **Step 1: 安装驱动并更新 engines**

Run:
```bash
npm install better-sqlite3-multiple-ciphers@^13.2.0 --save
```
然后把 `package.json` 中 `"engines": { "node": ">=20.19.0" }` 改为 `">=22"`。此时保留 `sql.js` 依赖，后续 Task 3 再移除。

- [ ] **Step 2: 编写失败测试 `test/db-key.test.js`**

包含（每个测试用独立 `fs.mkdtempSync(path.join(__dirname, '.tmp', 'db-key-'))`，`after` 清理）：
```js
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseKeyHex, resolveKey, defaultKeyPath } = require('../database/key');

const HEX_A = 'ab'.repeat(32);
const HEX_B = 'cd'.repeat(32);
const HEX_C = 'ef'.repeat(32);
```
- `parseKeyHex('  ' + HEX_A + '\n').length === 32`；`parseKeyHex('xyz')` 与 63 位 hex 抛错。
- `FTS_DB_KEY` 优先于 `FTS_DB_KEY_FILE` 和默认文件，返回值 `source === 'env'`、`keyPath === null`。
- `FTS_DB_KEY_FILE` 指向已有文件返回其内容；指向不存在文件时即使 `allowGenerate:true` 也抛错且不创建文件。
- 隐式路径在 `env.FTS_DB_PATH = dbPath` 时为 `${dbPath}.key`；`allowGenerate:false` 且缺失时抛错不写文件；`allowGenerate:true` 时创建文件，内容为 64 位 hex，`fs.statSync(keyPath).mode & 0o077 === 0`，再次 `resolveKey` 得到相同 key、`source === 'file'` 且 `warning === null`；权限放宽为 `0o644` 后得到非空 `warning`。
- `defaultKeyPath()` 以 `path.join('.config', 'fts-blog', 'db.key')` 结尾。
- 非法 `FTS_DB_KEY` 抛错且不创建隐式 `.key`。

- [ ] **Step 3: 运行测试确认失败**

Run: `node --test test/db-key.test.js`
Expected: FAIL（`Cannot find module '../database/key'`）。

- [ ] **Step 4: 实现 `database/key.js`**

按 Interfaces 实现，仅使用 `fs`、`os`、`path`、`crypto`。不要 `console.log` 密钥；warning 文本包含密钥路径和 `chmod 600`。

- [ ] **Step 5: 运行测试确认通过**

Run: `node --test test/db-key.test.js`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add -- package.json package-lock.json database/key.js test/db-key.test.js
git commit -m "feat: add SQLCipher driver and database key management"
```

---

### Task 2: 实现加密连接与明文库迁移模块

**Files:**
- Create: `database/crypto.js`
- Test: `test/db-crypto.test.js`

**Interfaces:**
- Consumes: `better-sqlite3-multiple-ciphers`、Node `fs`。
- Produces:
  - `inspectDatabaseFile(dbPath) -> 'missing'|'empty'|'plaintext'|'encrypted'`：不存在 `missing`；大小 0 `empty`；前 16 字节等于 `SQLite format 3\0` 为 `plaintext`；其余 `encrypted`（读取文件头用 `fs.openSync`/`readSync`/`closeSync`，不要整文件读入）。
  - `openNewEncryptedDatabase(dbPath, key: Buffer) -> Database`：创建/打开文件，先设置 `cipher='sqlcipher'`、`legacy=4`，再 `handle.key(key)`；失败关闭并抛出带 `无法解密数据库` 的错误。
  - `openExistingEncryptedDatabase(dbPath, key: Buffer) -> Database`：同样配置密钥后执行 `PRAGMA integrity_check`，结果必须为 `ok`；任何错误关闭连接并抛 `Error('无法解密数据库：密钥错误或文件已损坏')`（可带原因）。
  - `migratePlaintextDatabase(dbPath, key: Buffer) -> void`：原子迁移旧明文库，见步骤 4。

- [ ] **Step 1: 编写失败测试 `test/db-crypto.test.js`**

使用临时目录（`test/.tmp/db-crypto-<mkdtemp>`），`after` 清理。辅助函数 `createPlaintextDb(dbPath)` 用 `new Database(dbPath)`（不设密钥）创建：
```sql
CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE posts (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, body TEXT);
CREATE INDEX idx_posts_title ON posts(title);
INSERT INTO schema_migrations VALUES (5, 'private-posts-sharing');
INSERT INTO posts (title, body) VALUES ('明文标题', '明文正文内容');
```
测试断言：
- `inspectDatabaseFile` 依次识别缺失、空文件、该明文库为 `plaintext`，迁移后为 `encrypted`。
- 明文迁移：
  - 迁移前文件头是 SQLite 明文头；迁移后前 16 字节不等于 `SQLite format 3\0`，`fs.readFileSync(dbPath).includes(Buffer.from('明文标题')) === false`，`fs.existsSync(dbPath + '.enc.tmp') === false`。
  - `openExistingEncryptedDatabase(dbPath, key)` 能读到 `schema_migrations` 与 `posts` 数据；`idx_posts_title` 仍在；再插入一条不带 id 的 post 得到 `id === 2`（AUTOINCREMENT 保留）；`PRAGMA integrity_check` 为 `ok`。
- 错误密钥：`assert.throws(() => openExistingEncryptedDatabase(dbPath, Buffer.alloc(32, 9)), /无法解密/)`，且文件前后字节一致。
- 迁移失败保留原文：用 `mock.method(fs, 'renameSync', () => { throw new Error('rename boom'); })` 后调用 `migratePlaintextDatabase` 断言抛错、原文件仍为明文头且可被无密钥连接读取、`.enc.tmp` 已清理（`crypto.js` 中必须通过 `fs.renameSync(...)` 动态调用以便 mock）。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/db-crypto.test.js`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现检查与打开函数**

按 Interfaces 实现 `inspectDatabaseFile`、`openNewEncryptedDatabase`、`openExistingEncryptedDatabase`。配置顺序固定为 `cipher='sqlcipher'` → `legacy=4` → `key(keyBuffer)`，之后才执行校验查询。

- [ ] **Step 4: 实现 `migratePlaintextDatabase`**

流程：
1. 删除可能残留的 `dbPath + '.enc.tmp'`（仅该临时文件）。
2. `src = new Database(dbPath, { readonly: true })`；`dest = new Database(tmpPath)`；对 `dest` 配置加密与密钥。
3. 查询 `sqlite_master` 中 `sql IS NOT NULL AND name NOT LIKE 'sqlite_%'` 的对象，先创建所有 `type='table'` 的表（标识符用 `"` 转义），收集表名。
4. `dest.pragma('foreign_keys = OFF')` 后 `BEGIN IMMEDIATE`，逐表复制：用 `PRAGMA table_info(<quoted table>)` 取列名（使用 `table_info` 返回的列），`SELECT * FROM <quoted table>`，预编译 `INSERT INTO <quoted table> (<quoted columns>) VALUES (?,...)` 逐行插入；失败时 `ROLLBACK` 并抛出。
5. `COMMIT` 后再创建索引、视图、触发器（按 `type` 顺序）。
6. `PRAGMA integrity_check` 必须为 `ok`。
7. 关闭 `src`、`dest`，`fs.renameSync(tmpPath, dbPath)` 原子替换。
8. 任一步失败：关闭已打开连接、`fs.rmSync(tmpPath, { force: true })`、重新抛出；原文件不动。

- [ ] **Step 5: 运行测试确认通过**

Run: `node --test test/db-crypto.test.js`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add -- database/crypto.js test/db-crypto.test.js
git commit -m "feat: add SQLCipher connection and plaintext migration helpers"
```

---

### Task 3: 替换数据库层并移除 sql.js

**Files:**
- Modify: `database/db.js`
- Modify: `package.json`、`package-lock.json`（移除 `sql.js`）
- Modify: `test/db.test.js`
- Test: 现有全部测试 + 新增断言

**Interfaces:**
- Consumes: `resolveKey`（`database/key.js`）、`inspectDatabaseFile` / `openNewEncryptedDatabase` / `openExistingEncryptedDatabase` / `migratePlaintextDatabase`（`database/crypto.js`）。
- Produces: 原有 `{ exec, run, transaction, databasePath }` 接口，行为与形状保持；启动日志在生成密钥时输出 `✓ Generated database encryption key at <path>`（不打印密钥），有权限 warning 时 `console.warn('⚠ ' + warning)`。

- [ ] **Step 1: 编写失败集成断言**

在 `test/db.test.js` 末尾新增：
```js
test('database file is encrypted at rest', async () => {
  const marker = 'encrypted-marker-' + process.pid + '-secret';
  await db.run('INSERT INTO tags (name) VALUES (?)', [marker]);
  const bytes = fs.readFileSync(process.env.FTS_DB_PATH);
  assert.notEqual(bytes.subarray(0, 16).toString('latin1'), 'SQLite format 3\0');
  assert.equal(bytes.includes(Buffer.from(marker)), false);
});
```
Run: `node --test test/db.test.js`
Expected: FAIL（当前 sql.js 文件头为明文）。

- [ ] **Step 2: 重写 `database/db.js`**

实现要点：
- 删除 `sql.js`、`SQL`、`persist()` 和整库导出逻辑。
- `ensureDb()` 改为同步（队列内调用）：
  1. `fs.mkdirSync(path.dirname(DB_PATH), { recursive: true })`。
  2. `const state = inspectDatabaseFile(DB_PATH)`。
  3. `const allowGenerate = state === 'missing' || state === 'empty' || state === 'plaintext'`。
  4. `const keyInfo = resolveKey({ env: process.env, dbPath: DB_PATH, allowGenerate })`。
  5. 按契约输出生成日志/warning。
  6. 状态分支：`missing`/`empty` → `openNewEncryptedDatabase(DB_PATH, keyInfo.key)`；`plaintext` → `migratePlaintextDatabase(DB_PATH, keyInfo.key)` 后 `openExistingEncryptedDatabase(DB_PATH, keyInfo.key)`；`encrypted` → `openExistingEncryptedDatabase(DB_PATH, keyInfo.key)`。
- 保留 `enqueue`/`drain` 队列；所有操作仍串行。
- 辅助函数 `normalizeParams(params = [])`：`params.map(v => v === undefined ? null : v)`。
- 辅助函数 `execWithHandle(handle, sql, params)`：
  ```js
  const stmt = handle.prepare(sql);
  const columns = stmt.columns().map((c) => c.name);
  const values = stmt.raw().all(...normalizeParams(params));
  return [{ columns, values }];
  ```
- `exec`: 队列内执行并返回上述结果。
- `run`: 队列内 `handle.prepare(sql).run(...normalizeParams(params))`，返回 `{ changes: info.changes }`。
- `transaction(fn)`: 队列内执行 `handle.exec('BEGIN IMMEDIATE')`；`tx = { exec: (sql, params=[]) => execWithHandle(handle, sql, params), run: (sql, params=[]) => { const info = handle.prepare(sql).run(...normalizeParams(params)); return { changes: info.changes }; }, lastInsertRowid: () => handle.prepare('SELECT last_insert_rowid() AS id').raw().get()[0] }`；`await fn(tx)` 成功后 `handle.exec('COMMIT')`，异常时尝试 `handle.exec('ROLLBACK')` 后重新抛出。
- 不额外开启 WAL；不添加业务层查询相关代码。

- [ ] **Step 3: 运行数据库层测试**

Run: `node --test test/db.test.js test/db-key.test.js test/db-crypto.test.js`
Expected: 全部 PASS（含事务回滚、提交、`PRAGMA table_info(posts)`、加密落盘断言）。

- [ ] **Step 4: 移除 sql.js 并跑全量测试**

Run:
```bash
npm uninstall sql.js
npm test
```
Expected: `sql.js` 从 `package.json` 依赖中消失；全部现有 107+ 项测试通过。

- [ ] **Step 5: 提交**

```bash
git add -- database/db.js package.json package-lock.json test/db.test.js
git commit -m "feat: switch database layer to SQLCipher encryption"
```

---

### Task 4: 更新文档、忽略规则与注释，完成最终验证

**Files:**
- Modify: `README.md`
- Modify: `.gitignore`
- Modify: `mcp/tokens.js`、`mcp/audit.js`（仅更新已过时的 sql.js 注释）
- Modify: `database/seed.js`（仅把示例正文中的 sql.js 字样更新为 SQLCipher，如测试不受影响）
- 验证: 全量测试 + 手工落盘检查

**Interfaces:**
- Consumes: 前 3 个任务的模块与行为。
- Produces: 用户可操作文档与加密库/密钥说明。

- [ ] **Step 1: 更新 README**

- Node 版本要求从 `>= 20.19.0` 改为 `>= 22`。
- 环境变量表新增：
  - `FTS_DB_KEY`：64 位 hex 的数据库密钥，优先级最高。
  - `FTS_DB_KEY_FILE`：密钥文件路径（文件内为 64 位 hex）；显式指定缺失会启动失败。
- 新增“🔐 数据库加密”小节，说明：默认密钥路径 `~/.config/fts-blog/db.key`（自动生成、0600）；首次启动自动把旧明文库迁移为 SQLCipher 4 加密库且不保留明文备份；密钥丢失无法恢复；备份时必须把加密库与密钥分开保存；不要提交密钥；可用 `openssl rand -hex 32` 手动生成；已有加密库但默认密钥缺失时拒绝启动且不生成新密钥。
- 更新技术栈与项目结构：SQLite (SQLCipher / `better-sqlite3-multiple-ciphers`)，加入 `database/key.js`、`database/crypto.js`；README 中其它 `sql.js` 技术描述同步更新（历史设计文档不改）。

- [ ] **Step 2: 更新 `.gitignore` 与过时注释**

- `.gitignore` 增加 `*.key`（防止自定义密钥文件误提交）。
- 更新 `mcp/tokens.js` 顶部“sql.js allows only one process”注释为 SQLite 单进程写入说明。
- 更新 `mcp/audit.js` 顶部“sql.js rewrites the whole database on write”注释为加密数据库写入说明。
- `database/seed.js` 示例正文中 `SQLite (sql.js)` 改为 `SQLite (SQLCipher 加密)`（不改变其它示例内容）。

- [ ] **Step 3: 全量测试**

Run: `npm test`
Expected: 所有测试通过，无未处理错误。

- [ ] **Step 4: 手工验证密文落盘**

用临时路径执行一次应用初始化并写入测试标记，检查文件头和内容：
```bash
tmpdir=$(mktemp -d /tmp/fts-sqlcipher-smoke-XXXXXX)
FTS_DB_PATH="$tmpdir/smoke.db" node -e "
const { initDatabase } = require('./database/init');
const db = require('./database/db');
(async () => {
  await initDatabase();
  await db.run(\"INSERT INTO tags (name) VALUES (?)\", ['SMOKE-PLAINTEXT-MARKER']);
  console.log('path:', process.env.FTS_DB_PATH);
})();
"
node -e "
const fs = require('fs');
const p = process.argv[1];
const b = fs.readFileSync(p);
console.log('headerHex:', b.subarray(0, 16).toString('hex'));
console.log('containsMarker:', b.includes(Buffer.from('SMOKE-PLAINTEXT-MARKER')));
"
```
手工检查：`headerHex` 不等于 `53514c69746520666f726d6174203300`（`SQLite format 3\0`），`containsMarker` 为 `false`，且同目录存在生成的 `smoke.db.key`；随后删除临时目录。

- [ ] **Step 5: 检查工作区并提交**

Run: `git status --short && git diff --stat`
Expected: 只有预期文档/注释变更，无 `.key` 或数据库文件被跟踪。

```bash
git add -- README.md .gitignore mcp/tokens.js mcp/audit.js database/seed.js
git commit -m "docs: document SQLCipher database encryption and key management"
```
