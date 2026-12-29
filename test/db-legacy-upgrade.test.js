'use strict';
// Historical plaintext database upgrade test — uses its own temp DB directory.
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3-multiple-ciphers');

const dbDir = path.join(__dirname, '.tmp', 'db-legacy-' + process.pid);
process.env.FTS_DB_PATH = path.join(dbDir, 'blog.db');

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const db = require('../database/db');
const { migrate } = require('../database/migrations');

function createLegacyPlaintextDatabase() {
  fs.mkdirSync(dbDir, { recursive: true });
  const legacy = new Database(process.env.FTS_DB_PATH);
  try {
    legacy.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT DEFAULT 'admin',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE posts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        title_en TEXT,
        slug TEXT UNIQUE NOT NULL,
        content TEXT NOT NULL,
        excerpt TEXT,
        cover_image TEXT,
        published BOOLEAN DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE tags (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT UNIQUE NOT NULL
      );
      CREATE TABLE post_tags (
        post_id INTEGER REFERENCES posts(id),
        tag_id INTEGER REFERENCES tags(id),
        PRIMARY KEY (post_id, tag_id)
      );
      INSERT INTO schema_migrations (version, name) VALUES
        (1, 'create initial schema'),
        (2, 'add view_count to posts');
      ALTER TABLE posts ADD COLUMN view_count INTEGER NOT NULL DEFAULT 0;
      INSERT INTO posts (title, slug, content, published)
        VALUES ('Legacy post', 'legacy-post', 'Legacy body', 1);
      INSERT INTO tags (name) VALUES ('legacy-tag');
      INSERT INTO post_tags (post_id, tag_id) VALUES (1, 1);
    `);
  } finally {
    legacy.close();
  }
}

createLegacyPlaintextDatabase();

after(() => {
  try {
    fs.rmSync(dbDir, { recursive: true, force: true });
  } catch {}
});

test('a legacy plaintext database with foreign-key references upgrades to encrypted and applies migrations', async () => {
  await migrate();

  const bytes = fs.readFileSync(process.env.FTS_DB_PATH);
  assert.notEqual(bytes.subarray(0, 16).toString('latin1'), 'SQLite format 3\0');
  assert.equal(fs.existsSync(`${process.env.FTS_DB_PATH}.key`), true);

  const posts = await db.exec('SELECT id, title, deleted_at FROM posts WHERE slug = ?', ['legacy-post']);
  assert.deepEqual(posts[0].values, [[1, 'Legacy post', null]]);
  const links = await db.exec('SELECT post_id, tag_id FROM post_tags');
  assert.deepEqual(links[0].values, [[1, 1]]);
  const versions = await db.exec('SELECT version FROM schema_migrations ORDER BY version');
  assert.deepEqual(versions[0].values.map((row) => row[0]), [1, 2, 3, 4, 5]);

  await db.run('INSERT INTO posts (title, slug, content) VALUES (?, ?, ?)', ['Next', 'next-post', 'Body']);
  const next = await db.exec('SELECT id FROM posts WHERE slug = ?', ['next-post']);
  assert.deepEqual(next[0].values, [[2]]);
});
