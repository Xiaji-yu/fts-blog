const fs = require('fs');
const Database = require('better-sqlite3-multiple-ciphers');

const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'latin1');

function inspectDatabaseFile(dbPath) {
  if (!fs.existsSync(dbPath)) return 'missing';
  if (fs.statSync(dbPath).size === 0) return 'empty';

  const fd = fs.openSync(dbPath, 'r');
  try {
    const header = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, header, 0, 16, 0);
    if (bytesRead === 16 && header.equals(SQLITE_HEADER)) return 'plaintext';
    return 'encrypted';
  } finally {
    fs.closeSync(fd);
  }
}

function applyEncryption(handle, key) {
  handle.pragma("cipher='sqlcipher'");
  handle.pragma('legacy=4');
  handle.key(key);
}

function integrityCheck(handle) {
  const rows = handle.prepare('PRAGMA integrity_check').all();
  return rows.length === 1 && rows[0].integrity_check === 'ok';
}

function openNewEncryptedDatabase(dbPath, key) {
  let handle = null;
  try {
    handle = new Database(dbPath);
    applyEncryption(handle, key);
    handle.prepare('SELECT count(*) AS count FROM sqlite_master').get();
    return handle;
  } catch (err) {
    if (handle) {
      try {
        handle.close();
      } catch {}
    }
    throw new Error(`无法解密数据库：${err.message}`, { cause: err });
  }
}

function openExistingEncryptedDatabase(dbPath, key) {
  let handle = null;
  try {
    handle = new Database(dbPath, { fileMustExist: true });
    applyEncryption(handle, key);
    if (!integrityCheck(handle)) {
      throw new Error('integrity_check failed');
    }
    return handle;
  } catch (err) {
    if (handle) {
      try {
        handle.close();
      } catch {}
    }
    throw new Error('无法解密数据库：密钥错误或文件已损坏', { cause: err });
  }
}

function quoteIdentifier(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function migratePlaintextDatabase(dbPath, key) {
  const tmpPath = `${dbPath}.enc.tmp`;
  let src = null;
  let dest = null;

  fs.rmSync(tmpPath, { force: true });

  try {
    src = new Database(dbPath, { readonly: true });
    dest = new Database(tmpPath);
    applyEncryption(dest, key);

    const objects = src
      .prepare(
        "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'"
      )
      .all();
    const tables = objects.filter((object) => object.type === 'table');

    for (const table of tables) {
      dest.exec(table.sql);
    }

    dest.pragma('foreign_keys = OFF');
    dest.exec('BEGIN IMMEDIATE');
    try {
      for (const table of tables) {
        const quotedTable = quoteIdentifier(table.name);
        const columns = dest
          .prepare(`PRAGMA table_info(${quotedTable})`)
          .all()
          .map((column) => column.name);
        if (columns.length === 0) continue;

        const columnList = columns.map(quoteIdentifier).join(', ');
        const placeholders = columns.map(() => '?').join(', ');
        const select = src.prepare(`SELECT ${columnList} FROM ${quotedTable}`).raw();
        const insert = dest.prepare(
          `INSERT INTO ${quotedTable} (${columnList}) VALUES (${placeholders})`
        );
        for (const row of select.iterate()) {
          insert.run(...row);
        }
      }
      dest.exec('COMMIT');
    } catch (err) {
      try {
        dest.exec('ROLLBACK');
      } catch {}
      throw err;
    }

    for (const type of ['index', 'view', 'trigger']) {
      for (const object of objects) {
        if (object.type === type) dest.exec(object.sql);
      }
    }

    if (!integrityCheck(dest)) {
      throw new Error('迁移后数据库完整性检查失败');
    }

    src.close();
    src = null;
    dest.close();
    dest = null;
    fs.renameSync(tmpPath, dbPath);
  } catch (err) {
    if (src) {
      try {
        src.close();
      } catch {}
      src = null;
    }
    if (dest) {
      try {
        dest.close();
      } catch {}
      dest = null;
    }
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {}
    throw err;
  }
}

module.exports = {
  inspectDatabaseFile,
  openNewEncryptedDatabase,
  openExistingEncryptedDatabase,
  migratePlaintextDatabase,
};
