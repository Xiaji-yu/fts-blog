'use strict';
// End-to-end MCP tests against an isolated DB, token store and audit dir.
const path = require('path');
const fs = require('fs');
const os = require('os');

const TEMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fts-mcp-test-'));
process.env.FTS_DB_PATH = path.join(TEMP_DIR, 'blog.db');
process.env.MCP_CONFIG_PATH = path.join(TEMP_DIR, 'mcp-config.json');
process.env.MCP_TOKEN_PATH = path.join(TEMP_DIR, 'mcp-tokens.json');
process.env.MCP_AUDIT_DIR = TEMP_DIR;

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

let server;
let baseUrl;
let token;
let readonlyToken;
let audit;

function rpc(body, bearer = token, headers = {}) {
  return fetch(baseUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: 'Bearer ' + bearer,
      ...headers
    },
    body: JSON.stringify(body)
  });
}

async function callTool(name, args = {}, bearer = token) {
  const res = await rpc({
    jsonrpc: '2.0',
    id: Math.floor(Math.random() * 1e6),
    method: 'tools/call',
    params: { name, arguments: args }
  }, bearer);
  return res;
}

before(async () => {
  const { initDatabase } = require('../database/init');
  await initDatabase();
  const tokens = require('../mcp/tokens');
  token = tokens.createToken({ name: 'test-writer' }).token;
  readonlyToken = tokens.createToken({ name: 'test-reader', readonly: true }).token;
  audit = require('../mcp/audit');

  const { createApp } = require('../mcp/http');
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/mcp';
});

after(() => {
  server?.close();
  try {
    fs.rmSync(TEMP_DIR, { recursive: true, force: true });
  } catch (err) {
    // ignore
  }
});

test('unauthenticated requests are rejected', async () => {
  const res = await fetch(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  });
  assert.equal(res.status, 401);
  assert.match(res.headers.get('www-authenticate') || '', /Bearer/);

  const getRes = await fetch(baseUrl, { headers: { Authorization: 'Bearer ' + token } });
  assert.equal(getRes.status, 405);
});

test('initialize and tools/list work with a bearer token', async () => {
  const init = await rpc({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' }
    }
  });
  assert.equal(init.status, 200);
  const initData = await init.json();
  assert.equal(initData.result.serverInfo.name, 'fts-blog');

  const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const data = await list.json();
  const names = data.result.tools.map((tool) => tool.name);
  for (const expected of ['list_posts', 'create_post', 'delete_post', 'restore_post', 'stats', 'import_obsidian']) {
    assert.ok(names.includes(expected), 'tool ' + expected + ' is registered');
  }
  const byName = new Map(data.result.tools.map((tool) => [tool.name, tool]));
  for (const name of ['list_posts', 'get_post', 'get_post_by_id', 'list_tags', 'list_uploads', 'stats']) {
    assert.equal(byName.get(name).annotations.readOnlyHint, true, name + ' is marked read-only');
  }
  assert.notEqual(byName.get('create_post').annotations?.readOnlyHint, true);
});

test('create, read, update, soft delete and restore', async () => {
  const created = await callTool('create_post', {
    title: 'MCP 测试',
    slug: 'mcp-test',
    content: '# Hello\n\nBody',
    tags: ['mcp'],
    published: true
  });
  const createdData = await created.json();
  assert.equal(createdData.result.isError, undefined);
  const createdId = JSON.parse(createdData.result.content[0].text).id;
  assert.ok(createdId > 0);

  const listed = await callTool('list_posts', { limit: 100 });
  const listedBody = JSON.parse((await listed.json()).result.content[0].text);
  const summary = listedBody.posts.find((post) => post.id === createdId);
  assert.ok(summary, 'created post appears in list_posts');
  assert.equal(summary.title, 'MCP 测试');
  assert.equal(Object.hasOwn(summary, 'content'), false, 'list_posts omits Markdown content');

  const got = await callTool('get_post', { slug: 'mcp-test' });
  const gotData = await got.json();
  assert.match(gotData.result.content[0].text, /# Hello/);

  const updated = await callTool('update_post', { id: createdId, title: 'MCP 测试 v2' });
  assert.equal(updated.status, 200);
  const detail = await callTool('get_post_by_id', { id: createdId });
  assert.match((await detail.json()).result.content[0].text, /MCP 测试 v2/);

  const deleted = await callTool('delete_post', { id: createdId });
  assert.equal(deleted.status, 200);
  const afterDelete = await callTool('get_post', { slug: 'mcp-test' });
  assert.equal((await afterDelete.json()).result.isError, true);

  const restored = await callTool('restore_post', { id: createdId });
  assert.equal(restored.status, 200);
  const afterRestore = await callTool('get_post', { slug: 'mcp-test' });
  assert.equal((await afterRestore.json()).result.isError, undefined);
});

test('MCP posts support note categories and category filtering', async () => {
  const created = await callTool('create_post', {
    title: 'MCP 杂谈',
    slug: 'mcp-note-category',
    content: '# Note\n\nBody',
    category: 'note',
    published: true
  });
  const createdData = await created.json();
  assert.equal(createdData.result.isError, undefined);
  const id = JSON.parse(createdData.result.content[0].text).id;

  const listed = await callTool('list_posts', { category: 'note', limit: 100 });
  const listedBody = JSON.parse((await listed.json()).result.content[0].text);
  assert.ok(listedBody.posts.some((post) => post.id === id));

  const invalid = await callTool('list_posts', { category: 'invalid' });
  assert.equal((await invalid.json()).result.isError, true);

  const updated = await callTool('update_post', { id, category: 'article' });
  assert.equal((await updated.json()).result.isError, undefined);
  const detail = await callTool('get_post_by_id', { id });
  assert.match((await detail.json()).result.content[0].text, /"category": "article"/);

  const deleted = await callTool('delete_post', { id });
  assert.equal((await deleted.json()).result.isError, undefined);
});

test('read-only tokens cannot write', async () => {
  const res = await callTool('create_post', {
    title: 'Nope',
    slug: 'nope',
    content: 'nope'
  }, readonlyToken);
  assert.equal(res.status, 403);
  const data = await res.json();
  assert.match(data.error.message, /read-only/i);
});

test('resources and prompts are exposed', async () => {
  const resources = await rpc({ jsonrpc: '2.0', id: 10, method: 'resources/list', params: {} });
  const resourceData = await resources.json();
  assert.ok(resourceData.result.resources.some((r) => r.uri === 'ftsblog://stats'));

  const read = await rpc({
    jsonrpc: '2.0',
    id: 11,
    method: 'resources/read',
    params: { uri: 'ftsblog://stats' }
  });
  const readData = await read.json();
  assert.match(readData.result.contents[0].text, /postCount/);

  const recent = await rpc({
    jsonrpc: '2.0',
    id: 13,
    method: 'resources/read',
    params: { uri: 'ftsblog://posts/recent' }
  });
  const recentData = JSON.parse((await recent.json()).result.contents[0].text);
  assert.ok(recentData.posts.length > 0);
  assert.ok(recentData.posts.every((post) => !Object.hasOwn(post, 'content')));

  const prompts = await rpc({ jsonrpc: '2.0', id: 12, method: 'prompts/list', params: {} });
  const promptData = await prompts.json();
  assert.ok(promptData.result.prompts.some((p) => p.name === 'write-post'));
});

test('import_obsidian converts a note and upserts by slug', async () => {
  const note = '---\ntitle: Imported Note\ntags: [imported]\n---\n\n# Imported\n\nSee [[mcp-test]].';
  const first = await callTool('import_obsidian', { filename: 'imported-note.md', content: note });
  const firstData = await first.json();
  const firstBody = JSON.parse(firstData.result.content[0].text);
  assert.equal(firstBody.updated, false);
  assert.equal(firstBody.slug, 'imported-note');

  const second = await callTool('import_obsidian', { filename: 'imported-note.md', content: note });
  const secondBody = JSON.parse((await second.json()).result.content[0].text);
  assert.equal(secondBody.updated, true);
  assert.equal(secondBody.id, firstBody.id);
});

test('audit log records summaries, never content', async () => {
  const rows = audit.recent({ limit: 50, days: 1 });
  assert.ok(rows.length > 0);
  const createRow = rows.find((row) => row.tool === 'create_post');
  assert.ok(createRow);
  assert.equal(createRow.args.content.type, 'string');
  const raw = fs.readFileSync(audit.fileFor(), 'utf-8');
  assert.ok(!raw.includes('MCP 测试'), 'audit must not contain post content');
  assert.ok(!raw.includes(token), 'audit must not contain the plaintext token');
});

test('per-token rate limit returns 429', async () => {
  const rateLimit = require('../mcp/rateLimit');
  rateLimit.reset();
  rateLimit.configure({ windowMs: 60000, max: 1, burst: 0 });
  const first = await rpc({ jsonrpc: '2.0', id: 20, method: 'tools/list', params: {} });
  assert.equal(first.status, 200);
  const second = await rpc({ jsonrpc: '2.0', id: 21, method: 'tools/list', params: {} });
  assert.equal(second.status, 429);
  assert.ok(second.headers.get('retry-after'));
  rateLimit.configure({ windowMs: 60000, max: 60, burst: 10 });
  rateLimit.reset();
});
