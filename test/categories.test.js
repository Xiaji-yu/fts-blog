'use strict';
const path = require('path');
const fs = require('fs');

const TEMP_DIR = path.join(__dirname, '.tmp', 'categories-' + process.pid);
process.env.FTS_DB_PATH = path.join(TEMP_DIR, 'blog.db');

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const db = require('../database/db');
const posts = require('../services/posts');

before(async () => {
  const { initDatabase } = require('../database/init');
  await initDatabase();
});

after(async () => {
  await require('../lib/viewCounter').flush();
  fs.rmSync(TEMP_DIR, { recursive: true, force: true });
});

test('category defaults to article and can be changed', async () => {
  const id = await posts.createPost({
    title: '默认分类', slug: 'default-category', content: 'body', published: true
  });
  assert.equal((await posts.getById(id)).category, 'article');

  await posts.updatePost(id, {
    title: '默认分类', slug: 'default-category', content: 'body', published: true, category: 'note'
  });
  assert.equal((await posts.getById(id)).category, 'note');
});

test('listPublished filters by category and counts correctly', async () => {
  const a = await posts.createPost({ title: 'A', slug: 'cat-a', content: 'a', published: true, category: 'article' });
  const n = await posts.createPost({ title: 'N', slug: 'cat-n', content: 'n', published: true, category: 'note' });
  const draft = await posts.createPost({ title: 'D', slug: 'cat-d', content: 'd', published: false, category: 'note' });

  const notes = await posts.listPublished({ category: 'note', limit: 100 });
  assert.ok(notes.posts.some((p) => p.id === n));
  assert.ok(!notes.posts.some((p) => p.id === a || p.id === draft));
  assert.equal(notes.pagination.total, notes.posts.length);

  const all = await posts.listPublished({ limit: 100 });
  assert.ok(all.posts.some((p) => p.id === a));
  assert.ok(all.posts.some((p) => p.id === n));
  assert.ok(!all.posts.some((p) => p.id === draft));

  await assert.rejects(
    posts.createPost({ title: 'bad', slug: 'cat-bad', content: 'x', category: 'invalid' }),
    /Category must be/
  );
});

test('deleted posts disappear from category lists', async () => {
  const id = await posts.createPost({ title: 'X', slug: 'cat-x', content: 'x', published: true, category: 'note' });
  await posts.softDeletePost(id, 'test');
  const notes = await posts.listPublished({ category: 'note', limit: 100 });
  assert.ok(!notes.posts.some((p) => p.id === id));
});

test('frontmatter category imports as note and updates in place', async () => {
  const importService = require('../services/import');
  const slugMap = await importService.buildSlugMap();
  const first = await importService.importMarkdownFile({
    filename: 'category-import.md',
    content: '---\ncategory: note\ntitle: 导入杂谈\n---\n\n第一版\n',
    slugMap
  });
  assert.equal((await posts.getById(first.postId)).category, 'note');

  const second = await importService.importMarkdownFile({
    filename: 'category-import.md',
    content: '---\ncategory: article\ntitle: 导入杂谈\n---\n\n第二版\n',
    slugMap
  });
  assert.equal(second.postId, first.postId);
  assert.equal((await posts.getById(first.postId)).category, 'article');
});
