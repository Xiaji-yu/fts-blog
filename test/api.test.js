'use strict';
// End-to-end API test — boots the real app against an isolated temp DB.
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcrypt');
const cache = require('../lib/cache');

// Isolated per-file directory: node --test runs test files in parallel, so
// each file must own its temp dir (see db.test.js for its own).
process.env.FTS_DB_PATH = path.join(__dirname, '.tmp', 'api', 'test-' + process.pid + '.db');

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const ADMIN_USER = 'admin';
const ADMIN_PASS = 'test-pass-123';

let server;
let baseUrl;
let cookies = {};

function setCookies(setCookieHeader) {
  if (!setCookieHeader) return;
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  for (const line of list) {
    const pair = line.split(';')[0];
    const idx = pair.indexOf('=');
    if (idx === -1) continue;
    cookies[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
  }
}

function cookieHeader() {
  return Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
}

async function request(method, urlPath, { json, headers = {}, form } = {}) {
  const res = await fetch(baseUrl + urlPath, {
    method,
    headers: {
      'Cookie': cookieHeader(),
      ...(json ? { 'Content-Type': 'application/json' } : {}),
      ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      ...headers
    },
    body: json ? JSON.stringify(json) : (form ? new URLSearchParams(form).toString() : undefined)
  });
  setCookies(res.headers.getSetCookie ? res.headers.getSetCookie() : res.headers.get('set-cookie'));
  return res;
}

async function getCsrfFrom(urlPath) {
  const res = await request('GET', urlPath);
  const html = await res.text();
  const m = html.match(/<meta name="csrf-token" content="([^"]+)">/);
  assert.ok(m, 'csrf meta tag found on ' + urlPath);
  return m[1];
}

before(async () => {
  const { initDatabase } = require('../database/init');
  const db = require('../database/db');
  await initDatabase();
  // Set a known password for the seeded admin user (faster bcrypt rounds).
  await db.run('UPDATE users SET password_hash = ? WHERE username = ?', [await bcrypt.hash(ADMIN_PASS, 4), ADMIN_USER]);

  const app = require('../app');
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port;
});

after(() => {
  server?.close();
  try {
    fs.rmSync(path.dirname(process.env.FTS_DB_PATH), { recursive: true, force: true });
  } catch (err) {
    // ignore cleanup errors
  }
});

test('healthz responds ok without creating a session', async () => {
  const res = await request('GET', '/healthz');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('set-cookie'), null, 'health checks must not allocate sessions');
  const data = await res.json();
  assert.equal(data.ok, true);
});

test('anonymous CSRF endpoint does not create a session', async () => {
  const res = await request('GET', '/api/auth/csrf');
  assert.equal(res.status, 401);
  assert.equal(res.headers.get('set-cookie'), null);
});

test('public endpoints respond', async () => {
  const home = await request('GET', '/');
  assert.equal(home.status, 200);
  assert.equal(home.headers.get('set-cookie'), null, 'public pages must not allocate sessions');
  const html = await home.text();
  assert.match(html, /夏祭|FTS/);

  const feed = await request('GET', '/feed.xml');
  assert.equal(feed.status, 200);
  const feedText = await feed.text();
  assert.match(feedText, /<rss version="2\.0"/);
  assert.match(feedText, /<item>/);

  const tags = await request('GET', '/tags');
  assert.equal(tags.status, 200);

  const search = await request('GET', '/search?q=SQLite');
  assert.equal(search.status, 200);
  const searchText = await search.text();
  assert.match(searchText, /SQLite/);
});

test('og:url and RSS links derive from the request host, not hardcoded localhost', async () => {
  const postRes = await request('GET', '/post/1');
  assert.equal(postRes.status, 200);
  const html = await postRes.text();
  assert.ok(
    html.includes(`<meta property="og:url" content="${baseUrl}/post/1">`),
    'og:url uses the request origin, got: ' + (html.match(/<meta property="og:url" content="([^"]+)"/) || [])[1]
  );
  assert.ok(!html.includes('localhost:3000'), 'no hardcoded localhost base URL leaks into the page');

  const feed = await request('GET', '/feed.xml');
  assert.equal(feed.status, 200);
  const feedText = await feed.text();
  assert.ok(feedText.includes(`<link>${baseUrl}/post/`), 'RSS item links use the request origin');
  assert.ok(feedText.includes(`<atom:link href="${baseUrl}/feed.xml"`), 'RSS self link uses the request origin');
});

test('explicit config.site.url overrides the request-derived base URL', async () => {
  const configLoader = require('../config/loader');
  configLoader.site.url = 'https://blog.example.com';
  try {
    const feed = await request('GET', '/feed.xml');
    const feedText = await feed.text();
    assert.ok(feedText.includes('<link>https://blog.example.com</link>'), 'configured site.url wins over request host');
  } finally {
    configLoader.site.url = null;
  }
});

test('homepage shows nav, status panel, hot strip and post grid', async () => {
  const res = await request('GET', '/');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /nav-links/, 'top navigation rendered');
  assert.match(html, /href="\/admin\/login"[^>]*>HOME</, 'top nav carries the admin login entry after RSS');
  assert.match(html, /status-panel/, 'stats panel rendered');
  assert.match(html, /hot-section/, 'hot drawings strip rendered');
  assert.match(html, /post-grid/, 'card grid rendered');
  assert.match(html, /查看更多|VIEW ALL POSTS/, 'view-all button rendered');
});

test('homepage shows "view all" when more than 12 posts', async () => {
  // Seed enough posts to exceed the homepage limit of 12.
  const db = require('../database/db');
  const baseTime = new Date().toISOString();
  for (let i = 0; i < 10; i++) {
    await db.run(
      `INSERT INTO posts (title, slug, content, published, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?)`,
      [`Extra Post ${i}`, `extra-post-${i}`, `content ${i}`, baseTime, baseTime]
    );
  }
  cache.invalidateAll();

  const res = await request('GET', '/');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /查看更多|VIEW ALL POSTS/, 'view-all button rendered when over limit');
  assert.match(html, /post-grid/, 'card grid rendered');
  assert.match(html, /card-title/, 'card titles rendered');
});

test('/posts archive lists all published posts grouped by year', async () => {
  const res = await request('GET', '/posts');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /全部图纸|ALL POSTS/, 'archive title rendered');
  assert.match(html, /archive-index/, 'archive index rendered');
  assert.match(html, /class="archive-year"/, 'year sections rendered');
  assert.match(html, /class="archive-list"/, 'archive list rendered');
  const itemCount = (html.match(/class="archive-row"/g) || []).length;
  assert.ok(itemCount >= 3, 'multiple archive rows rendered, got ' + itemCount);
});

test('notes page and homepage only expose published casual notes', async () => {
  const db = require('../database/db');
  const now = new Date().toISOString();
  await db.run(
    `INSERT INTO posts (title, slug, content, excerpt, category, published, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'note', 1, ?, ?)`,
    ['公开杂谈', 'public-note-category', '杂谈正文', '一条公开杂谈', now, now]
  );
  await db.run(
    `INSERT INTO posts (title, slug, content, category, published, created_at, updated_at)
     VALUES (?, ?, ?, 'note', 0, ?, ?)`,
    ['草稿杂谈', 'draft-note-category', '不可见', now, now]
  );
  cache.invalidateAll();

  const notesRes = await request('GET', '/notes');
  assert.equal(notesRes.status, 200);
  const notesHtml = await notesRes.text();
  assert.match(notesHtml, /公开杂谈/);
  assert.doesNotMatch(notesHtml, /草稿杂谈/);

  const home = await request('GET', '/');
  const homeHtml = await home.text();
  assert.match(homeHtml, /最近杂谈/);
  assert.match(homeHtml, /公开杂谈/);
  assert.doesNotMatch(homeHtml, /草稿杂谈/);

  const feed = await request('GET', '/feed.xml');
  const feedText = await feed.text();
  assert.match(feedText, /<category>杂谈<\/category>/);

  await db.run('DELETE FROM posts WHERE slug IN (?, ?)', ['public-note-category', 'draft-note-category']);
  cache.invalidateAll();
});

test('random redirects to a published post (or home when none)', async () => {
  const res = await request('GET', '/random');
  assert.equal(res.status, 200); // 302 followed to the target post
  assert.match(res.url, /\/post\/\d+$/, 'landed on a post page, got: ' + res.url);
  const html = await res.text();
  assert.match(html, /hljs|title-block/, 'post page rendered');
});

test('Markdown headings expose stable IDs for in-page TOC links', async () => {
  const db = require('../database/db');
  const now = new Date().toISOString();
  const content = [
    '## 目录',
    '',
    '- [1. Git 快速开始](#heading-1-git-快速开始)',
    '',
    '## 1. Git 快速开始',
    '',
    '正文',
    '',
    '## 重复',
    '',
    '## 重复',
    ''
  ].join('\n');

  await db.run(
    `INSERT INTO posts (title, slug, content, published, created_at, updated_at)
     VALUES (?, ?, ?, 1, ?, ?)`,
    ['TOC 测试', 'toc-anchor-test', content, now, now]
  );
  cache.invalidateAll();

  const inserted = await db.exec('SELECT id FROM posts WHERE slug = ?', ['toc-anchor-test']);
  const id = inserted[0].values[0][0];
  const res = await request('GET', '/post/' + id);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /href="#heading-1-git-(?:%E5%BF%AB%E9%80%9F%E5%BC%80%E5%A7%8B|快速开始)"/);
  assert.match(html, /<h2 id="heading-1-git-快速开始">/);
  assert.match(html, /<h2 id="heading-重复">/);
  assert.match(html, /<h2 id="heading-重复-2">/);
});

test('login then CSRF-protected post creation works end to end', async () => {
  const tokenBeforeLogin = await getCsrfFrom('/admin/login');

  const loginRes = await request('POST', '/api/auth/login', { json: { username: ADMIN_USER, password: ADMIN_PASS } });
  assert.equal(loginRes.status, 200);
  const loginData = await loginRes.json();
  assert.ok(loginData.csrfToken, 'login response includes csrfToken');
  assert.notEqual(loginData.csrfToken, tokenBeforeLogin, 'csrf token rotates on login (session regenerated)');

  // Mutation without CSRF token must be rejected.
  const noCsrf = await request('POST', '/api/posts', {
    json: { title: 'x', slug: 'x', content: 'x' }
  });
  assert.equal(noCsrf.status, 403);

  // /api/auth/csrf returns the same token for the authenticated session.
  const csrfRes = await request('GET', '/api/auth/csrf');
  assert.equal(csrfRes.status, 200);
  const csrfData = await csrfRes.json();
  assert.equal(csrfData.csrfToken, loginData.csrfToken);

  // Admin pages render with the rotated token too.
  const tokenOnAdmin = await getCsrfFrom('/admin');
  assert.equal(tokenOnAdmin, loginData.csrfToken);

  const createRes = await request('POST', '/api/posts', {
    json: { title: '测试文章', title_en: 'Test Post', slug: 'test-post', content: '## 正文\n\n代码块:\n\n```js\nconst a = 1;\n```\n\n```mermaid\ngraph TD;\n  A-->B;\n```', excerpt: '摘要', tags: ['测试', 'Node.js'], published: true },
    headers: { 'X-CSRF-Token': loginData.csrfToken }
  });
  assert.equal(createRes.status, 201);
  const { id } = await createRes.json();

  // Duplicate slug returns 409, not a leaked 500.
  const dupRes = await request('POST', '/api/posts', {
    json: { title: '重复', slug: 'test-post', content: 'x' },
    headers: { 'X-CSRF-Token': loginData.csrfToken }
  });
  assert.equal(dupRes.status, 409);

  // Listed and searchable
  const list = await request('GET', '/api/posts');
  const listData = await list.json();
  assert.ok(listData.posts.some((p) => p.id === id));

  const searchRes = await request('GET', '/search?q=' + encodeURIComponent('测试文章'));
  const searchText = await searchRes.text();
  assert.match(searchText, /测试文章/);

  // Rendered post page contains highlighted code
  const postRes = await request('GET', '/post/' + id);
  assert.equal(postRes.status, 200);
  const postText = await postRes.text();
  assert.match(postText, /hljs/);
  // Mermaid fences stay inert source for the client-side renderer.
  assert.match(postText, /<div class="mermaid">/);
  assert.match(postText, /graph TD/);

  // view_count incremented (flush the debounced counter first)
  const viewCounter = require('../lib/viewCounter');
  await viewCounter.flush();
  const detail = await request('GET', '/api/posts/test-post');
  const detailData = await detail.json();
  assert.ok(detailData.view_count >= 1);

  // Tag page reachable (tag name with % must not 500 — double-decode fix)
  const tagRes = await request('GET', '/tag/' + encodeURIComponent('测试'));
  assert.equal(tagRes.status, 200);

  // Delete
  const delRes = await request('DELETE', '/api/posts/' + id, { headers: { 'X-CSRF-Token': loginData.csrfToken } });
  assert.equal(delRes.status, 200);

  // Logout with CSRF
  const logoutRes = await request('POST', '/api/auth/logout', { headers: { 'X-CSRF-Token': loginData.csrfToken } });
  assert.equal(logoutRes.status, 200);
});

test('messy slugs are normalized before save, never rejected for characters', async () => {
  const loginRes = await request('POST', '/api/auth/login', { json: { username: ADMIN_USER, password: ADMIN_PASS } });
  assert.equal(loginRes.status, 200);
  const { csrfToken } = await loginRes.json();

  // Create with a messy slug — must be normalized, not rejected.
  const createRes = await request('POST', '/api/posts', {
    json: { title: '归一化测试', slug: '  My Post!! 测试  ', content: 'x', published: true },
    headers: { 'X-CSRF-Token': csrfToken }
  });
  assert.equal(createRes.status, 201, 'create with messy slug succeeds, got: ' + createRes.status);
  const { id } = await createRes.json();

  // Stored slug is the normalized one (CJK chars are kept, junk becomes '-').
  const detail = await request('GET', '/api/posts/id/' + id, { headers: { 'X-CSRF-Token': csrfToken } });
  const data = await detail.json();
  assert.equal(data.slug, 'my-post-测试');
  assert.equal((await request('GET', '/api/posts/' + encodeURIComponent('my-post-测试'))).status, 200);

  // Editing with an untouched normalized slug keeps working.
  const putRes = await request('PUT', '/api/posts/' + id, {
    json: { title: '归一化测试 v2', slug: 'my-post-测试', content: 'x', published: true },
    headers: { 'X-CSRF-Token': csrfToken }
  });
  assert.equal(putRes.status, 200);

  const delRes = await request('DELETE', '/api/posts/' + id, { headers: { 'X-CSRF-Token': csrfToken } });
  assert.equal(delRes.status, 200);

  await request('POST', '/api/auth/logout', { headers: { 'X-CSRF-Token': csrfToken } });
});

test('importing a file with an existing filename updates the post in place', async () => {
  await getCsrfFrom('/admin/login');
  const loginRes = await request('POST', '/api/auth/login', { json: { username: ADMIN_USER, password: ADMIN_PASS } });
  assert.equal(loginRes.status, 200);
  const { csrfToken } = await loginRes.json();
  const csrfHeaders = { 'X-CSRF-Token': csrfToken };

  const importPost = (content) => request('POST', '/admin/import', {
    json: { files: [{ filename: 'import-update-e2e.md', content, frontmatter: {} }] },
    headers: csrfHeaders
  });

  // First upload creates the post.
  const md1 = '---\ntitle: 导入更新测试\ntags: [导入测试]\n---\n\n第一版内容\n';
  const first = await importPost(md1);
  assert.equal(first.status, 200);
  const firstData = await first.json();
  assert.equal(firstData.success, true);
  assert.equal(firstData.imported, 1, 'first upload imports');
  assert.equal(firstData.updated, 0, 'first upload is not an update');

  const detail1 = await request('GET', '/api/posts/import-update-e2e');
  assert.equal(detail1.status, 200);
  const d1 = await detail1.json();

  // Re-upload the SAME filename with new content — must update, not skip/duplicate.
  await new Promise((resolve) => setTimeout(resolve, 20));
  const md2 = '---\ntitle: 导入更新测试\ntags: [导入测试, 第二版]\n---\n\n第二版内容\n';
  const second = await importPost(md2);
  assert.equal(second.status, 200);
  const secondData = await second.json();
  assert.equal(secondData.imported, 0, 'same-name upload is not a new import');
  assert.equal(secondData.updated, 1, 'same-name upload counts as an update');
  assert.equal(secondData.details.updated[0].slug, 'import-update-e2e');

  const detail2 = await request('GET', '/api/posts/import-update-e2e');
  const d2 = await detail2.json();
  assert.equal(d2.id, d1.id, 'post id preserved (no duplicate row)');
  assert.equal(d2.created_at, d1.created_at, 'created_at preserved on update');
  assert.notEqual(d2.updated_at, d1.updated_at, 'updated_at refreshed on update');
  assert.ok(d2.content.includes('第二版内容'), 'content replaced');
  assert.ok(d2.tags.includes('第二版'), 'new tag linked');

  // No duplicate slug rows were created.
  const db = require('../database/db');
  const dup = await db.exec('SELECT COUNT(*) FROM posts WHERE slug = ?', ['import-update-e2e']);
  assert.equal(dup[0].values[0][0], 1);

  // Detail page shows 日期 plus 修改日期 (updated > created).
  const page = await request('GET', '/post/' + d2.id);
  assert.equal(page.status, 200);
  const pageText = await page.text();
  assert.match(pageText, /修改日期/);
  assert.match(pageText, /日期<\/span> <strong>/);

  // The page view above left a pending view increment; flush it so shutdown
  // has nothing pending (the temp db dir is removed in after()).
  await require('../lib/viewCounter').flush();

  // Cleanup
  const delRes = await request('DELETE', '/api/posts/' + d2.id, { headers: csrfHeaders });
  assert.equal(delRes.status, 200);
  await request('POST', '/api/auth/logout', { headers: csrfHeaders });
});

test('login rate limiter rejects rapid attempts', async () => {
  // Exhaust the per-window budget, then verify a 429.
  let lastStatus = 0;
  for (let i = 0; i < 30; i++) {
    const res = await request('POST', '/api/auth/login', { json: { username: 'admin', password: 'wrong' } });
    lastStatus = res.status;
    if (lastStatus === 429) break;
  }
  assert.equal(lastStatus, 429);
});
