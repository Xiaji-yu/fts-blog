'use strict';
const path = require('path');
const fs = require('fs');
const TEMP_DIR = path.join(__dirname, '.tmp', 'post-routes-' + process.pid);
process.env.FTS_DB_PATH = path.join(TEMP_DIR, 'blog.db');

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

let server;
let baseUrl;
let articleId;
let noteId;
let note2Id;
let privateId;
let draftId;

async function get(urlPath) {
  return fetch(baseUrl + urlPath, { redirect: 'manual' });
}

before(async () => {
  const { initDatabase } = require('../database/init');
  await initDatabase();
  const posts = require('../services/posts');
  articleId = await posts.createPost({
    title: 'ROUTING ARTICLE',
    slug: 'routing-article',
    content: 'ROUTING ARTICLE BODY',
    excerpt: 'ROUTING ARTICLE EXCERPT',
    published: true,
    category: 'article',
    tags: ['routing-tag']
  });
  noteId = await posts.createPost({
    title: 'ROUTING NOTE ONE',
    slug: 'routing-note-one',
    content: 'ROUTING NOTE BODY',
    excerpt: 'ROUTING NOTE EXCERPT',
    published: true,
    category: 'note',
    tags: ['routing-tag']
  });
  note2Id = await posts.createPost({
    title: 'ROUTING NOTE TWO',
    slug: 'routing-note-two',
    content: 'ROUTING NOTE TWO BODY',
    excerpt: 'ROUTING NOTE TWO EXCERPT',
    published: true,
    category: 'note'
  });
  privateId = await posts.createPost({
    title: 'ROUTING PRIVATE',
    slug: 'routing-private',
    content: 'ROUTING PRIVATE BODY',
    excerpt: 'ROUTING PRIVATE EXCERPT',
    published: true,
    category: 'note',
    is_private: true
  });
  draftId = await posts.createPost({
    title: 'ROUTING DRAFT',
    slug: 'routing-draft',
    content: 'ROUTING DRAFT BODY',
    excerpt: 'ROUTING DRAFT EXCERPT',
    category: 'article',
    published: false
  });
  const app = require('../app');
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port;
});

after(() => {
  server?.close();
  try { fs.rmSync(TEMP_DIR, { recursive: true, force: true }); } catch (err) { /* ignore */ }
});

test('canonical detail routes for articles, notes and private posts', async () => {
  const article = await get('/post/' + articleId);
  assert.equal(article.status, 200);
  const articleHtml = await article.text();
  assert.ok(articleHtml.includes('ROUTING ARTICLE BODY'));
  assert.ok(articleHtml.includes('og:url" content="' + baseUrl + '/post/' + articleId + '"'));

  const note = await get('/notes/' + noteId);
  assert.equal(note.status, 200);
  const noteHtml = await note.text();
  assert.ok(noteHtml.includes('ROUTING NOTE BODY'));
  assert.ok(noteHtml.includes('og:url" content="' + baseUrl + '/notes/' + noteId + '"'));

  // Private notes still live under /private/:id and stay locked without a session.
  const priv = await get('/private/' + privateId);
  assert.equal(priv.status, 403);
  assert.match(priv.headers.get('cache-control') || '', /no-store/);
  assert.equal(priv.headers.get('referrer-policy'), 'no-referrer');
  assert.ok(!(await priv.text()).includes('ROUTING PRIVATE BODY'));
});

test('legacy and mismatched detail paths redirect to canonical URLs', async () => {
  const cases = [
    ['/post/' + noteId, '/notes/' + noteId],
    ['/notes/' + articleId, '/post/' + articleId],
    ['/private/' + articleId, '/post/' + articleId],
    ['/private/' + noteId, '/notes/' + noteId],
    ['/post/' + privateId, '/private/' + privateId],
    ['/notes/' + privateId, '/private/' + privateId]
  ];
  for (const [from, to] of cases) {
    const res = await get(from);
    assert.equal(res.status, 302, from);
    assert.equal(res.headers.get('location'), to, from);
  }

  const privateRedirect = await get('/post/' + privateId);
  assert.match(privateRedirect.headers.get('cache-control') || '', /no-store/);
  assert.equal(privateRedirect.headers.get('referrer-policy'), 'no-referrer');
  assert.match(privateRedirect.headers.get('x-robots-tag') || '', /noindex/);
});

test('lists, search, tags and RSS emit canonical detail links', async () => {
  const noteHref = 'href="/notes/' + noteId + '"';
  const articleHref = 'href="/post/' + articleId + '"';

  const home = await (await get('/')).text();
  assert.ok(home.includes(noteHref), 'homepage note link canonical');
  assert.ok(home.includes(articleHref), 'homepage article link canonical');
  assert.ok(!home.includes('href="/post/' + noteId + '"'));

  const notes = await (await get('/notes')).text();
  assert.ok(notes.includes(noteHref));
  assert.ok(!notes.includes('href="/post/' + noteId + '"'));

  const archive = await (await get('/posts')).text();
  assert.ok(archive.includes(noteHref));
  assert.ok(archive.includes(articleHref));

  const search = await (await get('/search?q=ROUTING')).text();
  assert.ok(search.includes(noteHref));
  assert.ok(search.includes(articleHref));

  const tag = await (await get('/tag/routing-tag')).text();
  assert.ok(tag.includes(noteHref));
  assert.ok(tag.includes(articleHref));

  const feed = await (await get('/feed.xml')).text();
  assert.ok(feed.includes(baseUrl + '/notes/' + noteId));
  assert.ok(feed.includes(baseUrl + '/post/' + articleId));
  assert.ok(!feed.includes(baseUrl + '/post/' + noteId));
});

test('random?type=note redirects to a canonical note URL', async () => {
  const res = await get('/random?type=note');
  assert.equal(res.status, 302);
  assert.match(res.headers.get('location') || '', /^\/notes\/\d+$/);
});

test('previous/next links use the canonical detail path', async () => {
  const html = await (await get('/notes/' + noteId)).text();
  assert.ok(html.includes('href="/notes/' + note2Id + '"'), 'next note link uses /notes');
  assert.ok(!html.includes('href="/post/' + note2Id + '"'));
});

test('draft and missing posts return 404 on every detail route', async () => {
  for (const prefix of ['/post/', '/notes/', '/private/']) {
    for (const id of [draftId, 999999]) {
      const res = await get(prefix + id);
      assert.equal(res.status, 404, prefix + id);
    }
  }
});
