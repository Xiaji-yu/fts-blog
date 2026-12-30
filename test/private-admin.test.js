'use strict';
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcrypt');
const TEMP_DIR = path.join(__dirname, '.tmp', 'private-admin-' + process.pid);
process.env.FTS_DB_PATH = path.join(TEMP_DIR, 'blog.db');

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

let server;
let baseUrl;
let db;
let shares;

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

async function req(jar, method, urlPath, { form, json, headers = {}, redirect = 'manual' } = {}) {
  const res = await fetch(baseUrl + urlPath, {
    method,
    redirect,
    headers: {
      ...(jar && Object.keys(jar.cookies).length ? { Cookie: jar.header() } : {}),
      ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      ...(json ? { 'Content-Type': 'application/json' } : {}),
      ...headers
    },
    body: form ? new URLSearchParams(form).toString() : (json ? JSON.stringify(json) : undefined)
  });
  if (jar) jar.setFrom(res);
  return res;
}

async function loginJar(username, password) {
  const jar = makeJar();
  const res = await req(jar, 'POST', '/admin/login', { form: { username, password } });
  assert.equal(res.status, 302);
  const dash = await req(jar, 'GET', '/admin');
  assert.equal(dash.status, 200);
  const html = await dash.text();
  const m = html.match(/<meta name="csrf-token" content="([^"]+)">/);
  assert.ok(m, 'csrf token in dashboard');
  return { jar, csrf: m[1], html };
}

before(async () => {
  const { initDatabase } = require('../database/init');
  await initDatabase();
  db = require('../database/db');
  shares = require('../services/privateShares');
  const hash = await bcrypt.hash('super-pass', 4);
  const adminHash = await bcrypt.hash('regular-pass', 4);
  await db.run('UPDATE users SET password_hash = ? WHERE username = ?', [hash, 'admin']);
  await db.run('INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)', ['editor', adminHash, 'admin']);
  const app = require('../app');
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port;
});

after(() => {
  server?.close();
  try { fs.rmSync(TEMP_DIR, { recursive: true, force: true }); } catch (err) { /* ignore */ }
});

test('regular admin cannot access MCP management or universal password settings', async () => {
  const { jar, csrf, html } = await loginJar('editor', 'regular-pass');
  assert.ok(!html.includes('/admin/mcp'), 'MCP nav link hidden for non-superadmin');
  assert.ok(!html.includes('/admin/settings'), 'settings nav link hidden for non-superadmin');

  for (const urlPath of ['/admin/mcp', '/admin/settings']) {
    const res = await req(jar, 'GET', urlPath);
    assert.equal(res.status, 403, urlPath);
  }
  const createToken = await req(jar, 'POST', '/admin/mcp/tokens', {
    form: { _csrf: csrf, name: 'hacked' }
  });
  assert.equal(createToken.status, 403);
  const setPassword = await req(jar, 'POST', '/admin/settings/universal-password', {
    form: { _csrf: csrf, password: 'new-password', confirmPassword: 'new-password' }
  });
  assert.equal(setPassword.status, 403);
  assert.equal(await shares.hasUniversalPassword(), false);
});

test('superadmin creates private post via API and omission preserves is_private', async () => {
  const { jar, csrf, html } = await loginJar('admin', 'super-pass');
  assert.ok(html.includes('/admin/mcp'));
  assert.ok(html.includes('/admin/settings'));

  const created = await req(jar, 'POST', '/api/posts', {
    headers: { 'X-CSRF-Token': csrf },
    json: { title: 'Admin Secret', slug: 'admin-secret', content: 'Secret body', published: true, is_private: true }
  });
  assert.equal(created.status, 201);
  const { id } = await created.json();

  const updated = await req(jar, 'PUT', '/api/posts/' + id, {
    headers: { 'X-CSRF-Token': csrf },
    json: { title: 'Admin Secret Updated', slug: 'admin-secret', content: 'Secret body', published: true }
  });
  assert.equal(updated.status, 200);
  const got = await req(jar, 'GET', '/api/posts/id/' + id);
  const post = await got.json();
  assert.equal(post.is_private, 1);

  const dash = await req(jar, 'GET', '/admin');
  const dashHtml = await dash.text();
  assert.ok(dashHtml.includes('PRIVATE'));
  assert.ok(dashHtml.includes('/admin/posts/' + id + '/shares'));

  const edit = await req(jar, 'GET', '/admin/edit/' + id);
  const editHtml = await edit.text();
  assert.ok(editHtml.includes('id="is_private"'));
  assert.match(editHtml, /id="is_private" name="is_private" checked/);

  const cleared = await req(jar, 'PUT', '/api/posts/' + id, {
    headers: { 'X-CSRF-Token': csrf },
    json: { title: 'Admin Secret Updated', slug: 'admin-secret', content: 'Secret body', published: true, is_private: false }
  });
  assert.equal(cleared.status, 200);
  assert.equal((await (await req(jar, 'GET', '/api/posts/id/' + id)).json()).is_private, 0);
});

test('share management creates one-time link, regenerates token, and revokes', async () => {
  const { jar, csrf } = await loginJar('admin', 'super-pass');
  const created = await req(jar, 'POST', '/api/posts', {
    headers: { 'X-CSRF-Token': csrf },
    json: { title: 'Share Admin', slug: 'share-admin', content: 'Secret body', published: true, is_private: true }
  });
  const { id } = await created.json();

  const page = await req(jar, 'GET', '/admin/posts/' + id + '/shares');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('cache-control') || '', /no-store/);

  const noCsrf = await req(jar, 'POST', '/admin/posts/' + id + '/shares', {
    form: { token: 'custom-pass', max_uses: '1' }
  });
  assert.equal(noCsrf.status, 403);

  const made = await req(jar, 'POST', '/admin/posts/' + id + '/shares', {
    form: { _csrf: csrf, token: 'custom-pass', max_uses: '1' }
  });
  assert.equal(made.status, 302);
  assert.equal(made.headers.get('location'), '/admin/posts/' + id + '/shares');

  const flashPage = await req(jar, 'GET', '/admin/posts/' + id + '/shares');
  const flashHtml = await flashPage.text();
  assert.ok(flashHtml.includes('id="newShareUrl"'));
  assert.ok(flashHtml.includes('token=custom-pass'));
  assert.ok(flashHtml.includes('/s/'));

  const afterPage = await req(jar, 'GET', '/admin/posts/' + id + '/shares');
  const afterHtml = await afterPage.text();
  assert.ok(!afterHtml.includes('id="newShareUrl"'), 'link flash is shown only once');
  assert.ok(!afterHtml.includes('token=custom-pass'));

  const row = await db.exec('SELECT id, share_code, token_hash FROM post_shares WHERE post_id = ?', [id]);
  const shareId = row[0].values[0][0];
  const shareCode = row[0].values[0][1];
  const tokenHash = row[0].values[0][2];
  assert.notEqual(tokenHash, 'custom-pass');
  assert.ok(afterHtml.includes('/s/' + shareCode));

  const regen = await req(jar, 'POST', '/admin/shares/' + shareId + '/regenerate-token', {
    form: { _csrf: csrf }
  });
  assert.equal(regen.status, 302);
  const regenPage = await req(jar, 'GET', '/admin/posts/' + id + '/shares');
  const regenHtml = await regenPage.text();
  assert.ok(regenHtml.includes('id="newShareUrl"'));
  assert.ok(regenHtml.includes('/s/' + shareCode + '?token='));

  const revoke = await req(jar, 'POST', '/admin/shares/' + shareId + '/revoke', {
    form: { _csrf: csrf }
  });
  assert.equal(revoke.status, 302);
  const revokedPage = await req(jar, 'GET', '/admin/posts/' + id + '/shares');
  assert.ok((await revokedPage.text()).includes('已撤销'));
  assert.equal((await shares.redeemShare({ code: shareCode, token: 'custom-pass' })).ok, false);

  const publicPost = await req(jar, 'POST', '/api/posts', {
    headers: { 'X-CSRF-Token': csrf },
    json: { title: 'Not Private', slug: 'not-private', content: 'Public', published: true }
  });
  const publicId = (await publicPost.json()).id;
  const rejected = await req(jar, 'POST', '/admin/posts/' + publicId + '/shares', {
    form: { _csrf: csrf, token: 'nope-pass' }
  });
  assert.equal(rejected.status, 302);
  assert.match(decodeURIComponent(rejected.headers.get('location') || ''), /error=/);
});

test('superadmin can set and clear universal password through settings page', async () => {
  const { jar, csrf } = await loginJar('admin', 'super-pass');
  const page = await req(jar, 'GET', '/admin/settings');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('cache-control') || '', /no-store/);

  const mismatch = await req(jar, 'POST', '/admin/settings/universal-password', {
    form: { _csrf: csrf, password: 'new-universal', confirmPassword: 'different' }
  });
  assert.equal(mismatch.status, 302);
  assert.match(decodeURIComponent(mismatch.headers.get('location') || ''), /error=/);
  assert.equal(await shares.hasUniversalPassword(), false);

  const saved = await req(jar, 'POST', '/admin/settings/universal-password', {
    form: { _csrf: csrf, password: 'new-universal', confirmPassword: 'new-universal' }
  });
  assert.equal(saved.status, 302);
  assert.equal(await shares.verifyUniversalPassword('new-universal'), true);

  const cleared = await req(jar, 'POST', '/admin/settings/universal-password/clear', {
    form: { _csrf: csrf }
  });
  assert.equal(cleared.status, 302);
  assert.equal(await shares.hasUniversalPassword(), false);
});
