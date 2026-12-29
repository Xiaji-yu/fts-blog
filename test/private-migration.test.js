'use strict';
const path = require('path');
const fs = require('fs');
const TEMP_DIR = path.join(__dirname, '.tmp', 'private-migration-' + process.pid);
process.env.FTS_DB_PATH = path.join(TEMP_DIR, 'blog.db');

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

let db;
let posts;
let stats;

before(async () => {
  const { initDatabase } = require('../database/init');
  await initDatabase();
  db = require('../database/db');
  posts = require('../services/posts');
  stats = require('../services/stats');
});

after(() => {
  try { fs.rmSync(TEMP_DIR, { recursive: true, force: true }); } catch (err) { /* ignore */ }
});

test('migration v5 creates schema and promotes existing admin to superadmin', async () => {
  const cols = await db.exec('PRAGMA table_info(posts)');
  const names = cols[0].values.map((r) => r[1]);
  assert.ok(names.includes('is_private'));

  const tables = await db.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('post_shares', 'settings') ORDER BY name");
  assert.deepEqual(tables[0].values.map((r) => r[0]), ['post_shares', 'settings']);

  const users = await db.exec('SELECT username, role FROM users');
  assert.equal(users[0].values[0][0], 'admin');
  assert.equal(users[0].values[0][1], 'superadmin');
});

test('private post is hidden from public services, admin views can read it', async () => {
  const id = await posts.createPost({
    title: 'Private One',
    slug: 'private-one',
    content: 'secret body',
    published: true,
    is_private: true,
    tags: ['secret-tag'],
    category: 'note'
  });
  const publicId = await posts.createPost({
    title: 'Public One',
    slug: 'public-one',
    content: 'public body',
    published: true,
    tags: ['public-tag']
  });

  assert.equal(await posts.getPublishedBySlug('private-one'), null);
  assert.ok(await posts.getPublishedBySlug('public-one'));
  const listed = await posts.listPublished({ limit: 100 });
  assert.ok(listed.posts.some((p) => p.id === publicId));
  assert.ok(!listed.posts.some((p) => p.id === id));
  assert.equal(listed.pagination.total, listed.posts.length);

  const tags = await posts.listTags();
  assert.ok(tags.some((t) => t.name === 'public-tag'));
  assert.ok(!tags.some((t) => t.name === 'secret-tag'));
  const allTags = await posts.listAdminTags();
  assert.ok(allTags.some((t) => t.name === 'secret-tag'));

  const siteStats = await stats.getSiteStats();
  const adminStats = await stats.getAdminStats();
  assert.equal(siteStats.postCount, adminStats.postCount - 1);
  assert.equal(adminStats.privateCount, 1);

  const adminPost = await posts.getById(id);
  assert.equal(adminPost.is_private, 1);
  const bySlug = await posts.getActiveBySlug('private-one');
  assert.equal(bySlug.id, id);

  const adminList = await posts.listForAdmin({ visibility: 'private' });
  assert.deepEqual(adminList.posts.map((p) => p.id), [id]);
  const publicList = await posts.listForAdmin({ visibility: 'public' });
  assert.ok(publicList.posts.some((p) => p.id === publicId));
  assert.ok(!publicList.posts.some((p) => p.id === id));
  const allList = await posts.listForAdmin({ visibility: 'all' });
  assert.ok(allList.posts.some((p) => p.id === id));
  assert.ok(allList.posts.some((p) => p.id === publicId));
});

test('update preserves is_private when omitted and clears only when explicit false', async () => {
  const id = await posts.createPost({
    title: 'Private Update',
    slug: 'private-update',
    content: 'body',
    published: true,
    is_private: true
  });

  await posts.updatePost(id, {
    title: 'Private Update 2',
    slug: 'private-update',
    content: 'body',
    published: true
  });
  assert.equal((await posts.getById(id)).is_private, 1);

  await posts.updatePost(id, {
    title: 'Private Update 3',
    slug: 'private-update',
    content: 'body',
    published: true,
    is_private: false
  });
  assert.equal((await posts.getById(id)).is_private, 0);
});

test('purge deletes share rows for the post', async () => {
  const id = await posts.createPost({
    title: 'Purge Shares',
    slug: 'purge-shares',
    content: 'body',
    published: true,
    is_private: true
  });
  await db.run(
    `INSERT INTO post_shares (post_id, share_code, token_hash, created_at, created_by)
     VALUES (?, ?, ?, ?, ?)`,
    [id, 'purge-code', 'hash', new Date().toISOString(), 'tester']
  );
  await posts.softDeletePost(id, 'tester');
  assert.equal(await posts.purgePost(id), true);
  const remaining = await db.exec('SELECT COUNT(*) FROM post_shares WHERE post_id = ?', [id]);
  assert.equal(remaining[0].values[0][0], 0);
});
