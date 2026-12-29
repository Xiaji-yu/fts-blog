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

const KEY = Buffer.from('11'.repeat(32), 'hex');
const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'latin1');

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
