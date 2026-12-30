'use strict';
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcrypt');
const TEMP_DIR = path.join(__dirname, '.tmp', 'private-routes-' + process.pid);
process.env.FTS_DB_PATH = path.join(TEMP_DIR, 'blog.db');

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

let server;
let baseUrl;
let posts;
let shares;
let db;
let privateId;
let secondPrivateId;

function makeJar() {
  const cookies = {};
  return {
    cookies,
    header() { return Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; '); },
    setFrom(res) {
      const list = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
      for (const line of list || []) {
        const pair = line.split(';')[0];
        const idx = pair.indexOf('=');
        if (idx > 0) cookies[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
      }
    }
  };
}

async function req(jar, method, urlPath, { form, redirect = 'manual' } = {}) {
  const res = await fetch(baseUrl + urlPath, {
    method,
    redirect,
    headers: {
      ...(jar && Object.keys(jar.cookies).length ? { Cookie: jar.header() } : {}),
      ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {})
    },
    body: form ? new URLSearchParams(form).toString() : undefined
  });
  if (jar) jar.setFrom(res);
  return res;
}

function csrfFromHtml(html) {
  const m = html.match(/<meta name="csrf-token" content="([^"]+)">/);
  assert.ok(m, 'csrf meta tag present');
  return m[1];
}

before(async () => {
  const { initDatabase } = require('../database/init');
  await initDatabase();
  db = require('../database/db');
  await db.run('UPDATE users SET password_hash = ? WHERE username = ?', [await bcrypt.hash('test-pass', 4), 'admin']);
  posts = require('../services/posts');
  shares = require('../services/privateShares');
  privateId = await posts.createPost({
    title: 'TOP SECRET TITLE',
    slug: 'hidden-private',
    content: 'TOP SECRET CONTENT',
    excerpt: 'TOP SECRET EXCERPT',
    published: true,
    is_private: true,
    category: 'article',
    tags: ['secret-tag']
  });
  secondPrivateId = await posts.createPost({
    title: 'SECOND SECRET',
    slug: 'second-private',
    content: 'SECOND SECRET CONTENT',
    published: true,
    is_private: true,
    category: 'note'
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

test('public pages, search, feed, tags and public API hide private posts', async () => {
  const jar = makeJar();
  for (const urlPath of ['/', '/posts', '/notes', '/tags', '/search?q=TOP+SECRET', '/feed.xml', '/api/posts', '/api/tags']) {
    const res = await req(jar, 'GET', urlPath);
    assert.equal(res.status, 200, urlPath);
    const text = await res.text();
    assert.ok(!text.includes('TOP SECRET TITLE'), urlPath + ' leaks title');
    assert.ok(!text.includes('TOP SECRET CONTENT'), urlPath + ' leaks content');
    assert.ok(!text.includes('secret-tag'), urlPath + ' leaks tag');
  }
  const bySlug = await req(jar, 'GET', '/api/posts/hidden-private');
  assert.equal(bySlug.status, 404);
  const home = await req(makeJar(), 'GET', '/');
  assert.equal(home.headers.get('set-cookie'), null, 'public homepage must not allocate sessions');
});

test('locked private post returns 403 lock page with security headers and no content', async () => {
  const jar = makeJar();
  const res = await req(jar, 'GET', '/private/' + privateId);
  assert.equal(res.status, 403);
  assert.match(res.headers.get('cache-control') || '', /no-store/);
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  assert.match(res.headers.get('x-robots-tag') || '', /noindex/);
  const html = await res.text();
  assert.ok(!html.includes('TOP SECRET TITLE'));
  assert.ok(!html.includes('TOP SECRET CONTENT'));
  assert.ok(!html.includes('TOP SECRET EXCERPT'));
  assert.ok(html.includes('私密图纸'));
});

test('universal password unlocks private posts and does not expose password in URL', async () => {
  await shares.setUniversalPassword('universal-pass', { updatedBy: 'admin' });
  const jar = makeJar();
  const locked = await req(jar, 'GET', '/private/' + privateId);
  assert.equal(locked.status, 403);
  const html = await locked.text();
  assert.ok(html.includes('action="/private/unlock"'));
  const csrf = csrfFromHtml(html);

  const wrong = await req(jar, 'POST', '/private/unlock', {
    form: { _csrf: csrf, postId: String(privateId), password: 'wrong-pass' }
  });
  assert.equal(wrong.status, 403);
  const wrongHtml = await wrong.text();
  assert.ok(!wrongHtml.includes('TOP SECRET CONTENT'));
  const csrfAfter = csrfFromHtml(wrongHtml);

  const ok = await req(jar, 'POST', '/private/unlock', {
    form: { _csrf: csrfAfter, postId: String(privateId), password: 'universal-pass' }
  });
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.get('location'), '/private/' + privateId);

  const view = await req(jar, 'GET', '/private/' + privateId);
  assert.equal(view.status, 200);
  assert.match(view.headers.get('cache-control') || '', /no-store/);
  assert.equal(view.headers.get('referrer-policy'), 'no-referrer');
  const viewHtml = await view.text();
  assert.ok(viewHtml.includes('TOP SECRET CONTENT'));
  assert.ok(viewHtml.includes('robots'));
  assert.ok(!viewHtml.includes('上一篇'));
  assert.ok(!viewHtml.includes('下一篇'));

  const other = await req(jar, 'GET', '/private/' + secondPrivateId);
  assert.equal(other.status, 200);
  assert.ok((await other.text()).includes('SECOND SECRET CONTENT'));
});

test('share link redemption charges once, refreshes without recharging, and is generic on failure', async () => {
  const created = await shares.createShare(privateId, { token: 'sharepass', maxUses: 1 });
  const badJar = makeJar();
  const bad = await req(badJar, 'GET', '/s/' + created.shareCode + '?token=wrong');
  assert.equal(bad.status, 404);
  assert.match(bad.headers.get('cache-control') || '', /no-store/);
  assert.equal(bad.headers.get('referrer-policy'), 'no-referrer');
  const badHtml = await bad.text();
  assert.ok(!badHtml.includes('TOP SECRET TITLE'));
  assert.ok(!badHtml.includes('TOP SECRET CONTENT'));

  const jar = makeJar();
  const redeem = await req(jar, 'GET', '/s/' + created.shareCode + '?token=sharepass');
  assert.equal(redeem.status, 303);
  assert.equal(redeem.headers.get('location'), '/private/' + privateId);
  const firstList = await shares.listShares(privateId);
  const firstShare = firstList.find((s) => s.id === created.id);
  assert.equal(firstShare.use_count, 1);

  const view = await req(jar, 'GET', '/private/' + privateId);
  assert.equal(view.status, 200);
  assert.ok((await view.text()).includes('TOP SECRET CONTENT'));

  const again = await req(jar, 'GET', '/s/' + created.shareCode + '?token=sharepass');
  assert.equal(again.status, 303);
  const secondList = await shares.listShares(privateId);
  assert.equal(secondList.find((s) => s.id === created.id).use_count, 1, 'already-unlocked session must not recharge');

  const fresh = await req(makeJar(), 'GET', '/s/' + created.shareCode + '?token=sharepass');
  assert.equal(fresh.status, 404, 'exhausted link rejected for a fresh session');
});

test('private notes also stay on /private and legacy paths redirect there', async () => {
  const canonical = await req(makeJar(), 'GET', '/private/' + secondPrivateId);
  assert.equal(canonical.status, 403);
  assert.match(canonical.headers.get('cache-control') || '', /no-store/);

  for (const legacyPath of ['/post/' + secondPrivateId, '/notes/' + secondPrivateId]) {
    const legacy = await req(makeJar(), 'GET', legacyPath);
    assert.equal(legacy.status, 302, legacyPath);
    assert.equal(legacy.headers.get('location'), '/private/' + secondPrivateId);
    assert.equal(legacy.headers.get('referrer-policy'), 'no-referrer');
  }
});

test('revoked and expired share links return the generic invalid page', async () => {
  const revoked = await shares.createShare(privateId, { token: 'revokepass', maxUses: 5 });
  await shares.revokeShare(revoked.id);
  const r1 = await req(makeJar(), 'GET', '/s/' + revoked.shareCode + '?token=revokepass');
  assert.equal(r1.status, 404);

  const expired = await shares.createShare(privateId, { token: 'expirepass', maxUses: 5 });
  await db.run('UPDATE post_shares SET expires_at = ? WHERE id = ?', [
    new Date(Date.now() - 1000).toISOString(), expired.id
  ]);
  const r2 = await req(makeJar(), 'GET', '/s/' + expired.shareCode + '?token=expirepass');
  assert.equal(r2.status, 404);
});
