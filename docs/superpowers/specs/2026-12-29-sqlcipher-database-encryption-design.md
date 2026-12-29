# SQLCipher 数据库加密设计

## 意图与目标

给 FTS-BLOG 的 SQLite 数据库增加静态加密（encryption at rest）：数据库文件落盘后，文件内容、表结构、文章标题/正文、密码哈希等都不再以明文 SQLite 页面保存。目标是在不改变任何业务 SQL、API、MCP 或页面行为的前提下，把现有数据层从明文 `sql.js` 切换到 SQLCipher 兼容的加密 SQLite。

用户已明确选择：**先不迁 PostgreSQL，按推荐的 SQLCipher 页面级透明加密方案实现**。

## 非目标

- 不迁 PostgreSQL，不改数据库方言与 schema。
- 不做字段级/应用层加密，不改变搜索、标签、全文查询方式。
- 不加密 `uploads/` 图片、MCP 审计日志或 `data/.session-secret`。
- 不实现后台密钥轮换 UI 或多用户密钥管理。
- 不做数据库备份系统；但文档会说明加密库与密钥必须分开备份。

## 威胁模型与边界

保护的是数据库文件本身：磁盘/备份/快照泄露、误把 `data/blog.db` 或备份文件发给别人时，没有密钥无法读取。

不防：已取得运行服务器 root 权限或能读取进程内存/密钥文件的攻击者；也不加密运行时进程内存和 SQL 查询结果。密钥文件与加密库放在同一台机器是必要的可用性设计，密钥默认放在仓库和数据目录之外。

## 方案比较

1. **SQLCipher 兼容页面级加密（选用）**：使用 `better-sqlite3-multiple-ciphers@13.2.0`，设置 `cipher='sqlcipher'`、`legacy=4`，用 32 字节随机密钥打开/创建数据库。整个 SQLite 文件透明加密，所有现有 SQL、索引、事务、MCP 与服务层保持原样，只需替换数据库驱动与增加密钥/迁移逻辑。
2. **SQLite3MultipleCiphers 默认 sqleet 算法**：同样可用，但不选用；显式使用 SQLCipher 4 兼容配置，便于以后用 SQLCipher 生态工具（如 sqlcipher CLI / DB Browser）打开或核验。
3. **LUKS/文件系统加密**：不选用；需要管理员配置块设备/挂载，密钥与部署环境绑定，仓库自身无法保证备份文件加密。
4. **应用层字段加密**：不选用；会失去 SQL 查询、标签统计、排序、迁移简单性，并需要改造所有读写路径和 MCP。

## 技术选型与依赖变化

- 新增生产依赖 `better-sqlite3-multiple-ciphers@^13.2.0`，移除 `sql.js`。
- 该版本自带各平台预编译二进制，无安装脚本，避免 npm 12 默认阻止 install script 的问题。
- 该包要求 Node.js `>=22`；同步把 `package.json` 的 `engines.node` 与 README 要求提升为 `>=22`。
- 保留现有 `database/db.js` 对外接口：`exec(sql, params)` 返回 `[{ columns, values }]`、`run(sql, params)` 返回 `{ changes }`、`transaction(fn)` 提供 `tx.exec/run/lastInsertRowid`、`databasePath()`。业务层不需要改 SQL。

## 密钥管理

- 密钥格式：32 字节随机密钥的 64 位十六进制字符串，数据库连接时转为 `Buffer` 传入驱动；不把密钥拼进 SQL 字符串。
- 解析优先级：
  1. 环境变量 `FTS_DB_KEY`：64 位 hex。
  2. 环境变量 `FTS_DB_KEY_FILE`：指向密钥文件，读取并 trim 后校验 64 位 hex。
  3. 当设置了 `FTS_DB_PATH`（测试/自定义库路径）且未显式提供密钥时，使用 `${FTS_DB_PATH}.key`（与测试临时目录一起隔离、清理）。
  4. 生产默认路径：`~/.config/fts-blog/db.key`（`os.homedir()`），位于仓库和 `data/` 之外。
- 自动生成规则（安全默认）：
  - 显式配置密钥来源（设置了 `FTS_DB_KEY` 或 `FTS_DB_KEY_FILE`）时，缺失或格式错误直接启动失败，**绝不自动生成**，避免配置路径写错时悄悄产生一把无法解密旧库的新密钥。
  - 使用隐式默认密钥路径且文件不存在时，仅在数据库文件不存在/为空，或数据库是待首次加密的明文库（升级场景）时自动生成。
  - 已有加密数据库但隐式默认密钥文件丢失时，直接拒绝启动并明确提示密钥文件缺失，**不写入新密钥文件**，加密库保持原样。
  - 生成方式：`crypto.randomBytes(32).toString('hex')`，父目录 `0700`，文件以 `wx`、`0600` 创建（避免覆盖/并发覆盖），启动日志只打印路径，不打印密钥。已存在的密钥文件若同组/其他用户可读，打印安全警告但不阻止启动。
- 环境变量或文件存在但格式不是 64 位 hex 时，启动失败并给出明确错误，不自动覆盖。
- 密钥不写入 `config.json`、数据库、日志或 API 响应；`.gitignore` 补充忽略 `*.key`，防止自定义路径误提交。
- 文档说明：密钥丢失无法恢复数据；备份加密库时必须单独保管密钥；生产环境若运行用户可能变化，建议显式设置 `FTS_DB_KEY_FILE` 到固定绝对路径。

## 打开数据库、加密与旧明文库迁移

新增两个聚焦模块：

- `database/key.js`：解析/加载/生成密钥，导出可测试的函数（接收 `env`、`dbPath` 参数，便于用临时目录测试）。
- `database/crypto.js`：判断明文库、打开加密连接、明文库转加密库的迁移与校验。

`database/db.js` 首次 `ensureDb()` 时调用密钥与 crypto 模块。启动流程：

1. 确保数据库目录存在。
2. 检查数据库文件状态：不存在/空文件、明文头 `SQLite format 3\0`，或已有加密文件。
3. 按上节规则解析密钥；只有不存在/空库或待迁移明文库允许在隐式默认路径自动生成密钥，显式配置缺失或已有加密库找不到默认密钥都直接失败。
4. 若数据库文件不存在或长度为 0：直接用 SQLCipher 配置打开新连接（先设 `cipher='sqlcipher'`、`legacy=4`、`key`，再执行任何 SQL），之后由 migration 创建 schema，创建出的文件即为密文。
5. 若现有文件头是 SQLite 明文头 `SQLite format 3\0`：执行一次性迁移：
   - 用只读连接打开明文库。
   - 在 `${DB_PATH}.enc.tmp` 创建加密连接，设置 SQLCipher 配置与密钥。
   - 读取 `sqlite_master` 中所有用户表、索引、触发器和视图的 SQL，按表/索引/触发器/视图顺序在加密库重建 schema。
   - 在单个事务中逐表复制所有数据行；不手工建 `sqlite_sequence`，让 `AUTOINCREMENT` 在插入显式 id 时自动维护。
   - 关闭前对加密临时库执行 `PRAGMA integrity_check` 并确认结果为 `ok`；失败则删除临时文件、保留原明文库并抛出错误（fail closed，不静默以明文继续启动）。
   - 关闭两个连接后，用 `fs.renameSync(tmp, DB_PATH)` 原子替换原明文文件；原明文不再保留备份。之后按加密库重新打开。
6. 若现有文件不是明文头：按加密库打开并主动执行一次校验查询（如 `PRAGMA integrity_check` 或读取 `sqlite_master`）。密钥错误/损坏时抛出明确错误“无法解密数据库：密钥错误或文件已损坏”，不修改文件。
7. 迁移只在数据库层首次打开时执行一次；之后每次启动按加密库打开。

不启用 WAL，保持默认 journal 模式，避免长期存在额外的 `-wal/-shm` 文件和备份遗漏问题。

## 数据层适配

- `db.js` 仍用串行队列 `enqueue` 序列化所有操作；驱动本身同步，但事务回调仍可能 `await`（如 bcrypt 哈希、migration 的 `await m.up(tx)`）。
- `transaction(fn)` 在队列任务内显式执行 `BEGIN IMMEDIATE`，构造同步 `tx.run/tx.exec/tx.lastInsertRowid`，等待 `fn(tx)` 成功后 `COMMIT`，异常则 `ROLLBACK` 并重新抛出。因为整个事务任务占用队列，其他数据库操作不会插入事务中间。
- `tx.run`/`run` 返回驱动 `{ changes }`；`lastInsertRowid` 返回 SQLite `last_insert_rowid()`。
- `exec` 用预编译语句执行并把结果转换为原有 `[{ columns: [...], values: [[...]] }]` 形状；绑定参数中的 `undefined` 归一化为 `null`，保持与 sql.js 的容错一致。
- 不再有整库导出和临时文件替换；每次写入由 SQLite 直接持久化到加密数据库文件。原 `persist()` 逻辑删除。
- 事务回滚由 SQLite `ROLLBACK` 完成，不再导出内存快照。

## 测试计划

新增 `test/db-crypto.test.js`，覆盖：

1. 新建数据库文件不包含 SQLite 明文头，也不包含插入的标题/正文/标签明文；同密钥重新打开能读出数据。
2. 错误密钥打开加密库失败且文件未被改写；错误信息可识别为解密失败。
3. 密钥解析优先级：`FTS_DB_KEY`、`FTS_DB_KEY_FILE`、`FTS_DB_PATH + .key` 默认；新库自动生成文件权限为 `0600`、再次加载得到同一密钥；非法格式报错；显式指定的密钥文件缺失报错且不落盘；已有加密库但隐式默认密钥缺失时拒绝启动且不生成新密钥。
4. 明文数据库迁移：构造带 AUTOINCREMENT、索引、数据和 `schema_migrations` 的明文库，迁移后文件为密文、原明文内容不可见、索引/数据完整、`integrity_check` 通过、临时文件已清理；迁移失败时原明文库保留。
5. 数据库层接口回归：`exec` 返回 `columns/values` 形状、`run().changes`、事务提交与回滚、`lastInsertRowid`。

现有 `npm test` 全部 107 项测试必须继续通过；测试数据库通过 `FTS_DB_PATH` 隔离，密钥文件自动落在同一临时目录。

## 文档更新

- README：环境变量表加入 `FTS_DB_KEY`、`FTS_DB_KEY_FILE` 和默认密钥路径；新增“数据库加密与备份”说明（首次启动自动加密旧明文库、密钥生成与权限、密钥备份/丢失后果、不要提交或随库备份密钥）；技术栈从 sql.js 改为 SQLCipher 加密 SQLite；Node 版本要求改为 `>=22`。
- `docs/superpowers/specs/...` 本设计文档。
- 不修改生产进程配置模板来硬编码密钥。

## 验收标准

- 用临时数据库启动并写入文章后，`file` 头部不是 SQLite 明文格式，`strings` 搜不到文章标题/正文；用同密钥通过应用能正常读取，用错误密钥不能打开。
- 现有明文 `blog.db` 首次启动自动转换为加密文件，数据、索引、迁移记录完整，迁移后原明文文件路径上只剩密文。
- 全部现有测试与新增加密测试通过。
- 仓库中不存在密钥文件、`sql.js` 依赖或明文数据库文件的意外提交。
