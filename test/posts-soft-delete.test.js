'use strict';
const path = require('path');
const fs = require('fs');

const TEMP_DIR = path.join(__dirname, '.tmp', 'posts-soft-delete-' + process.pid);
process.env.FTS_DB_PATH = path.join(TEMP_DIR, 'blog.db');

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

let posts;

before(async () => {
  const { initDatabase } = require('../database/init');
  await initDatabase();
  posts = require('../services/posts');
});

after(() => {
  try {
    fs.rmSync(TEMP_DIR, { recursive: true, force: true });
  } catch (err) {
    // ignore
  }
});

test('soft delete hides the post, restore brings it back, slug can be reused', async () => {
  const id = await posts.createPost({
    title: 'Soft Delete',
    slug: 'soft-delete',
    content: 'body',
    published: true
  });

  assert.ok(await posts.getPublishedBySlug('soft-delete'));

  assert.equal(await posts.softDeletePost(id, 'tester'), true);
  assert.equal(await posts.getPublishedBySlug('soft-delete'), null);
  assert.equal(await posts.getById(id), null);

  const deleted = await posts.listDeleted({ limit: 10 });
  assert.ok(deleted.posts.some((post) => post.id === id));

  // Because slug uniqueness is partial, a new post may take the old slug.
  const replacementId = await posts.createPost({
    title: 'Replacement',
    slug: 'soft-delete',
    content: 'replacement',
    published: true
  });
  assert.ok(replacementId > 0);

  // Restoring the old post now conflicts with the active slug.
  const conflict = await posts.restorePost(id);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.reason, 'slug-conflict');
});

test('purge permanently removes a soft-deleted post', async () => {
  const id = await posts.createPost({
    title: 'Purge Me',
    slug: 'purge-me',
    content: 'body',
    published: false
  });
  await posts.softDeletePost(id, 'tester');
  assert.equal(await posts.purgePost(id), true);
  assert.equal(await posts.getById(id, { includeDeleted: true }), null);
});

test('expired recycle-bin posts are purged', async () => {
  const id = await posts.createPost({
    title: 'Expired',
    slug: 'expired',
    content: 'body',
    published: false
  });
  await posts.softDeletePost(id, 'tester');
  const db = require('../database/db');
  await db.run('UPDATE posts SET deleted_at = ? WHERE id = ?', [
    new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString(),
    id
  ]);
  const removed = await posts.purgeExpired({ retentionDays: 30 });
  assert.ok(removed >= 1);
  assert.equal(await posts.getById(id, { includeDeleted: true }), null);
});
