const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3-multiple-ciphers');
const {
  inspectDatabaseFile,
  openNewEncryptedDatabase,
  openExistingEncryptedDatabase,
  migratePlaintextDatabase,
} = require('../database/crypto');
const { migrations } = require('../database/migrations');

const KEY = Buffer.from('11'.repeat(32), 'hex');
const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'latin1');

function txFor(handle) {
  const normalize = (params) => params.map((value) => (value === undefined ? null : value));
  return {
    exec(sql, params = []) {
      const stmt = handle.prepare(sql);
      const columns = stmt.columns().map((column) => column.name);
      const values = stmt.raw().all(...normalize(params));
      return values.length ? [{ columns, values }] : [];
    },
    run(sql, params = []) {
      return { changes: handle.prepare(sql).run(...normalize(params)).changes };
    },
  };
}

function migrationByVersion(version) {
  return migrations.find((migration) => migration.version === version);
}

function tempDbPath(t) {
  const root = path.join(__dirname, '.tmp');
  fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'db-crypto-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'blog.db');
}

function createPlaintextDb(dbPath) {
  const db = new Database(dbPath);
  try {
    db.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE posts (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, body TEXT);
      CREATE INDEX idx_posts_title ON posts(title);
      INSERT INTO schema_migrations VALUES (5, 'private-posts-sharing');
      INSERT INTO posts (title, body) VALUES ('明文标题', '明文正文内容');
    `);
  } finally {
    db.close();
  }
}

test('inspectDatabaseFile distinguishes missing, empty, plaintext and encrypted files', (t) => {
  const dbPath = tempDbPath(t);

  assert.equal(inspectDatabaseFile(dbPath), 'missing');

  fs.writeFileSync(dbPath, Buffer.alloc(0));
  assert.equal(inspectDatabaseFile(dbPath), 'empty');

  fs.rmSync(dbPath);
  createPlaintextDb(dbPath);
  assert.equal(inspectDatabaseFile(dbPath), 'plaintext');

  migratePlaintextDatabase(dbPath, KEY);
  assert.equal(inspectDatabaseFile(dbPath), 'encrypted');
});

test('openNewEncryptedDatabase creates an encrypted database that reopens with the same key', (t) => {
  const dbPath = tempDbPath(t);

  const created = openNewEncryptedDatabase(dbPath, KEY);
  try {
    created.exec('CREATE TABLE notes (body TEXT)');
    created.prepare('INSERT INTO notes (body) VALUES (?)').run('加密内容');
  } finally {
    created.close();
  }

  assert.equal(inspectDatabaseFile(dbPath), 'encrypted');
  assert.notEqual(fs.readFileSync(dbPath).subarray(0, 16).toString('latin1'), SQLITE_HEADER.toString('latin1'));

  const reopened = openExistingEncryptedDatabase(dbPath, KEY);
  try {
    assert.deepEqual(reopened.prepare('SELECT body FROM notes').all(), [{ body: '加密内容' }]);
  } finally {
    reopened.close();
  }
});

test('migratePlaintextDatabase encrypts the file and preserves schema, data, indexes and AUTOINCREMENT sequence', (t) => {
  const dbPath = tempDbPath(t);
  createPlaintextDb(dbPath);
  assert.ok(fs.readFileSync(dbPath).subarray(0, 16).equals(SQLITE_HEADER));

  migratePlaintextDatabase(dbPath, KEY);

  const bytes = fs.readFileSync(dbPath);
  assert.equal(bytes.subarray(0, 16).equals(SQLITE_HEADER), false);
  assert.equal(bytes.includes(Buffer.from('明文标题')), false);
  assert.equal(bytes.includes(Buffer.from('明文正文内容')), false);
  assert.equal(fs.existsSync(`${dbPath}.enc.tmp`), false);
  assert.equal(inspectDatabaseFile(dbPath), 'encrypted');

  const db = openExistingEncryptedDatabase(dbPath, KEY);
  try {
    assert.deepEqual(db.prepare('SELECT * FROM schema_migrations').all(), [
      { version: 5, name: 'private-posts-sharing' },
    ]);
    assert.deepEqual(db.prepare('SELECT id, title, body FROM posts').all(), [
      { id: 1, title: '明文标题', body: '明文正文内容' },
    ]);
    const index = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_posts_title'")
      .get();
    assert.ok(index);

    db.prepare('INSERT INTO posts (title, body) VALUES (?, ?)').run('新文章', '新正文');
    const inserted = db.prepare('SELECT id FROM posts WHERE title = ?').get('新文章');
    assert.equal(inserted.id, 2);
    assert.deepEqual(db.prepare('PRAGMA integrity_check').all(), [{ integrity_check: 'ok' }]);
  } finally {
    db.close();
  }
});

test('migratePlaintextDatabase preserves AUTOINCREMENT history after deleting the highest ID or all rows', (t) => {
  const dbPath = tempDbPath(t);
  const plain = new Database(dbPath);
  try {
    plain.exec(`
      CREATE TABLE posts (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT);
      CREATE TABLE emptied_posts (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT);
      INSERT INTO posts (title) VALUES ('first'), ('second'), ('third');
      DELETE FROM posts WHERE id = 3;
      INSERT INTO emptied_posts (title) VALUES ('only');
      DELETE FROM emptied_posts;
    `);
    assert.deepEqual(
      plain.prepare('SELECT name, seq FROM sqlite_sequence ORDER BY name').all(),
      [
        { name: 'emptied_posts', seq: 1 },
        { name: 'posts', seq: 3 },
      ]
    );
  } finally {
    plain.close();
  }

  migratePlaintextDatabase(dbPath, KEY);

  const encrypted = openExistingEncryptedDatabase(dbPath, KEY);
  try {
    encrypted.prepare('INSERT INTO posts (title) VALUES (?)').run('after-migration');
    assert.equal(
      encrypted.prepare('SELECT id FROM posts WHERE title = ?').get('after-migration').id,
      4
    );

    encrypted.prepare('INSERT INTO emptied_posts (title) VALUES (?)').run('after-migration');
    assert.equal(
      encrypted.prepare('SELECT id FROM emptied_posts WHERE title = ?').get('after-migration').id,
      2
    );
  } finally {
    encrypted.close();
  }
});

test('migrating a v2 plaintext database with post_tags data allows the v3-v5 schema upgrades', (t) => {
  const dbPath = tempDbPath(t);
  const plain = new Database(dbPath);
  try {
    const tx = txFor(plain);
    plain.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    plain.exec('BEGIN');
    migrationByVersion(1).up(tx);
    migrationByVersion(2).up(tx);
    tx.run('INSERT INTO schema_migrations (version, name) VALUES (?, ?), (?, ?)', [
      1,
      'create initial schema',
      2,
      'add view_count to posts',
    ]);
    tx.run('INSERT INTO posts (title, slug, content) VALUES (?, ?, ?)', [
      '有关联标签的文章',
      'linked-post',
      '正文',
    ]);
    tx.run('INSERT INTO tags (name) VALUES (?)', ['tag-a']);
    tx.run('INSERT INTO post_tags (post_id, tag_id) VALUES (?, ?)', [1, 1]);
    plain.exec('COMMIT');
  } finally {
    plain.close();
  }

  migratePlaintextDatabase(dbPath, KEY);

  const encrypted = openExistingEncryptedDatabase(dbPath, KEY);
  try {
    assert.equal(encrypted.pragma('foreign_keys', { simple: true }), 0);
    const tx = txFor(encrypted);
    encrypted.exec('BEGIN IMMEDIATE');
    try {
      for (const version of [3, 4, 5]) {
        migrationByVersion(version).up(tx);
      }
      encrypted.exec('COMMIT');
    } catch (err) {
      try {
        encrypted.exec('ROLLBACK');
      } catch {}
      throw err;
    }

    assert.deepEqual(
      encrypted.prepare('SELECT title, category, is_private FROM posts WHERE id = 1').get(),
      { title: '有关联标签的文章', category: 'article', is_private: 0 }
    );
    assert.deepEqual(encrypted.prepare('SELECT post_id, tag_id FROM post_tags').all(), [
      { post_id: 1, tag_id: 1 },
    ]);
  } finally {
    encrypted.close();
  }
});

test('migratePlaintextDatabase preserves 64-bit integers beyond JavaScript safe integer range', (t) => {
  const dbPath = tempDbPath(t);
  const plain = new Database(dbPath);
  try {
    plain.exec(`
      CREATE TABLE big_numbers (id INTEGER PRIMARY KEY AUTOINCREMENT, value INTEGER NOT NULL);
      INSERT INTO big_numbers (value) VALUES (9007199254740993);
    `);
  } finally {
    plain.close();
  }

  migratePlaintextDatabase(dbPath, KEY);

  const encrypted = openExistingEncryptedDatabase(dbPath, KEY);
  try {
    assert.deepEqual(
      encrypted.prepare('SELECT CAST(id AS TEXT) AS id, CAST(value AS TEXT) AS value FROM big_numbers').all(),
      [{ id: '1', value: '9007199254740993' }]
    );
  } finally {
    encrypted.close();
  }
});

test('openExistingEncryptedDatabase rejects a wrong key without modifying the file', (t) => {
  const dbPath = tempDbPath(t);
  const created = openNewEncryptedDatabase(dbPath, KEY);
  try {
    created.exec('CREATE TABLE notes (body TEXT)');
    created.prepare('INSERT INTO notes (body) VALUES (?)').run('secret');
  } finally {
    created.close();
  }
  const before = fs.readFileSync(dbPath);

  assert.throws(
    () => openExistingEncryptedDatabase(dbPath, Buffer.alloc(32, 9)),
    /无法解密/
  );

  assert.deepEqual(fs.readFileSync(dbPath), before);
});

test('migratePlaintextDatabase keeps the plaintext DB and cleans up the temp file when rename fails', (t) => {
  const dbPath = tempDbPath(t);
  createPlaintextDb(dbPath);
  t.mock.method(fs, 'renameSync', () => {
    throw new Error('rename boom');
  });

  assert.throws(() => migratePlaintextDatabase(dbPath, KEY), /rename boom/);

  assert.ok(fs.readFileSync(dbPath).subarray(0, 16).equals(SQLITE_HEADER));
  assert.equal(fs.existsSync(`${dbPath}.enc.tmp`), false);

  const plain = new Database(dbPath, { readonly: true });
  try {
    assert.equal(plain.prepare('SELECT count(*) AS n FROM posts').get().n, 1);
  } finally {
    plain.close();
  }
});
