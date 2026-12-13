'use strict';
// Admin MCP page: auth, CSRF, token lifecycle and settings redirects.
const path = require('path');
const fs = require('fs');

const TEMP_DIR = path.join(__dirname, '.tmp', 'admin-mcp-' + process.pid);
process.env.FTS_DB_PATH = path.join(TEMP_DIR, 'blog.db');
process.env.MCP_CONFIG_PATH = path.join(TEMP_DIR, 'mcp-config.json');
process.env.MCP_TOKEN_PATH = path.join(TEMP_DIR, 'mcp-tokens.json');
process.env.MCP_AUDIT_DIR = TEMP_DIR;

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');

const ADMIN_PASS = 'admin-test-123';
let server;
let baseUrl;
let cookies = {};
let csrf;

function setCookies(header) {
  if (!header) return;
  for (const line of Array.isArray(header) ? header : [header]) {
    const pair = line.split(';')[0];
    const idx = pair.indexOf('=');
    if (idx > 0) cookies[pair.slice(0, idx)] = pair.slice(idx + 1);
  }
}

async function request(method, urlPath, { form, json, headers = {} } = {}) {
  const res = await fetch(baseUrl + urlPath, {
    method,
    redirect: 'manual',
    headers: {
      Cookie: Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; '),
      ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      ...(json ? { 'Content-Type': 'application/json' } : {}),
      ...headers
    },
    body: form ? new URLSearchParams(form).toString() : (json ? JSON.stringify(json) : undefined)
  });
  setCookies(res.headers.getSetCookie ? res.headers.getSetCookie() : res.headers.get('set-cookie'));
  return res;
}

before(async () => {
  const { initDatabase } = require('../database/init');
  const db = require('../database/db');
  await initDatabase();
  await db.run('UPDATE users SET password_hash = ? WHERE username = ?', [
    await bcrypt.hash(ADMIN_PASS, 4),
    'admin'
  ]);

  const app = require('../app');
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port;
});

after(() => {
  server?.close();
  try {
    fs.rmSync(TEMP_DIR, { recursive: true, force: true });
  } catch (err) {
    // ignore
  }
});

test('MCP page requires login and CSRF', async () => {
  const anonymous = await request('GET', '/admin/mcp');
  assert.equal(anonymous.status, 302);
  assert.equal(anonymous.headers.get('location'), '/admin/login');
  assert.equal(anonymous.headers.get('set-cookie'), null, 'anonymous admin probes must not allocate sessions');

  const loginPage = await request('GET', '/admin/login');
  const loginHtml = await loginPage.text();
  const loginCsrf = loginHtml.match(/name="csrf-token" content="([^"]+)"/)?.[1];
  assert.ok(loginCsrf);

  const login = await request('POST', '/admin/login', {
    form: { username: 'admin', password: ADMIN_PASS, _csrf: loginCsrf }
  });
  assert.equal(login.status, 302);
  assert.equal(login.headers.get('location'), '/admin');

  const page = await request('GET', '/admin/mcp');
  const html = await page.text();
  assert.equal(page.status, 200);
  assert.match(html, /MCP 配置/);
  csrf = html.match(/name="csrf-token" content="([^"]+)"/)?.[1];
  assert.ok(csrf);
});

test('first deployment has no token and cannot enable MCP', async () => {
  const page = await request('GET', '/admin/mcp');
  const html = await page.text();
  assert.ok(!/ftsb_[a-f0-9]{8}_[A-Za-z0-9_-]{20,}/.test(html), 'no token exists on first load');

  const blocked = await request('POST', '/admin/mcp/settings', {
    form: { _csrf: csrf, enabled: 'on', port: 3200, rateMax: 60, rateBurst: 10 }
  });
  assert.equal(blocked.status, 302);
  assert.match(decodeURIComponent(blocked.headers.get('location')), /token/i);
});

test('settings save and token lifecycle work', async () => {
  const noCsrf = await request('POST', '/admin/mcp/settings', {
    form: { port: 3200, rateMax: 60, rateBurst: 10 }
  });
  assert.equal(noCsrf.status, 403);

  const saved = await request('POST', '/admin/mcp/settings', {
    form: { _csrf: csrf, port: 3200, rateMax: 60, rateBurst: 10 }
  });
  assert.equal(saved.status, 302);
  assert.match(saved.headers.get('location'), /\/admin\/mcp\?ok=/);

  const created = await request('POST', '/admin/mcp/tokens', {
    form: { _csrf: csrf, name: 'smoke-test', readonly: 'on' }
  });
  assert.equal(created.status, 302);

  const page = await request('GET', '/admin/mcp');
  const html = await page.text();
  const token = html.match(/ftsb_[a-f0-9]{8}_[A-Za-z0-9_-]{20,}/)?.[0];
  assert.ok(token, 'plaintext token is shown once');
  assert.match(html, /只读|Read-only/);

  // A refresh must not show the token again.
  const refreshed = await request('GET', '/admin/mcp');
  assert.ok(!/ftsb_[a-f0-9]{8}_[A-Za-z0-9_-]{20,}/.test(await refreshed.text()));

  const tokens = require('../mcp/tokens').listTokens();
  const record = tokens.find((t) => t.name === 'smoke-test');
  assert.ok(record);

  const revoked = await request('POST', `/admin/mcp/tokens/${record.id}/revoke`, {
    form: { _csrf: csrf }
  });
  assert.equal(revoked.status, 302);
  assert.ok(require('../mcp/tokens').listTokens().find((t) => t.id === record.id).revokedAt);
});

test('recycle bin page renders', async () => {
  const res = await request('GET', '/admin/trash');
  assert.equal(res.status, 200);
  assert.match(await res.text(), /回收站/);
});
