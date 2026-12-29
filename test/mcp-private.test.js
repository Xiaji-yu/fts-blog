'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');

const TEMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fts-mcp-private-'));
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

function rpc(body, bearer = token) {
  return fetch(baseUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: 'Bearer ' + bearer
    },
    body: JSON.stringify(body)
  });
}

async function callTool(name, args = {}, bearer = token) {
  return rpc({
    jsonrpc: '2.0',
    id: Math.floor(Math.random() * 1e6),
    method: 'tools/call',
    params: { name, arguments: args }
  }, bearer);
}

async function toolJson(res) {
  const data = await res.json();
  assert.equal(data.result.isError, undefined, JSON.stringify(data.result));
  return JSON.parse(data.result.content[0].text);
}

before(async () => {
  const { initDatabase } = require('../database/init');
  await initDatabase();
  const tokens = require('../mcp/tokens');
  token = tokens.createToken({ name: 'mcp-private-writer' }).token;
  readonlyToken = tokens.createToken({ name: 'mcp-private-reader', readonly: true }).token;
  const { createApp } = require('../mcp/http');
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/mcp';
});

after(() => {
  server?.close();
  try { fs.rmSync(TEMP_DIR, { recursive: true, force: true }); } catch (err) { /* ignore */ }
});

test('MCP can create, list, read, update, delete and restore private posts', async () => {
  const created = await toolJson(await callTool('create_post', {
    title: 'MCP Private',
    slug: 'mcp-private',
    content: 'MCP SECRET BODY',
    tags: ['private-tag'],
    published: true,
    is_private: true
  }));
  const id = created.id;
  assert.ok(id > 0);

  const all = await toolJson(await callTool('list_posts', { limit: 100 }));
  const summary = all.posts.find((p) => p.id === id);
  assert.ok(summary, 'private post appears in default admin list');
  assert.equal(summary.is_private, 1);
  assert.equal(Object.hasOwn(summary, 'content'), false);

  const onlyPrivate = await toolJson(await callTool('list_posts', { limit: 100, visibility: 'private' }));
  assert.ok(onlyPrivate.posts.some((p) => p.id === id));
  const onlyPublic = await toolJson(await callTool('list_posts', { limit: 100, visibility: 'public' }));
  assert.ok(!onlyPublic.posts.some((p) => p.id === id));

  const bySlug = await callTool('get_post', { slug: 'mcp-private' });
  const data = await bySlug.json();
  assert.equal(data.result.isError, undefined);
  assert.match(data.result.content[0].text, /MCP SECRET BODY/);
  assert.match(data.result.content[0].text, /"is_private": 1/);

  const updated = await toolJson(await callTool('update_post', { id, title: 'MCP Private v2' }));
  assert.equal(updated.message, 'Post updated');
  const afterUpdate = await toolJson(await callTool('get_post_by_id', { id }));
  assert.equal(afterUpdate.is_private, 1, 'omitting is_private preserves privacy');
  assert.equal(afterUpdate.title, 'MCP Private v2');

  const madePublic = await toolJson(await callTool('update_post', { id, is_private: false }));
  assert.equal(madePublic.message, 'Post updated');
  assert.equal((await toolJson(await callTool('get_post_by_id', { id }))).is_private, 0);
  await toolJson(await callTool('update_post', { id, is_private: true }));

  const deleted = await toolJson(await callTool('delete_post', { id }));
  assert.match(deleted.message, /recycle bin/i);
  const afterDelete = await callTool('get_post', { slug: 'mcp-private' });
  assert.equal((await afterDelete.json()).result.isError, true);
  const restored = await toolJson(await callTool('restore_post', { id }));
  assert.equal(restored.message, 'Post restored');
  const afterRestore = await callTool('get_post', { slug: 'mcp-private' });
  assert.equal((await afterRestore.json()).result.isError, undefined);

  const tags = await toolJson(await callTool('list_tags'));
  assert.ok(tags.tags.some((t) => t.name === 'private-tag' && t.post_count >= 1));
  const stats = await toolJson(await callTool('stats'));
  assert.ok(stats.privateCount >= 1);

  // Public service view still hides the private post.
  const postsService = require('../services/posts');
  assert.equal(await postsService.getPublishedBySlug('mcp-private'), null);
});

test('MCP visibility filter supports draft posts', async () => {
  const created = await toolJson(await callTool('create_post', {
    title: 'MCP Draft Private',
    slug: 'mcp-draft-private',
    content: 'draft body',
    published: false,
    is_private: true
  }));
  const drafts = await toolJson(await callTool('list_posts', { limit: 100, visibility: 'draft' }));
  assert.ok(drafts.posts.some((p) => p.id === created.id));
  const pub = await toolJson(await callTool('list_posts', { limit: 100, visibility: 'public' }));
  assert.ok(!pub.posts.some((p) => p.id === created.id));
  const bySlug = await callTool('get_post', { slug: 'mcp-draft-private' });
  assert.match((await bySlug.json()).result.content[0].text, /draft body/);
});

test('readonly token can read private posts but cannot write', async () => {
  const listed = await toolJson(await callTool('list_posts', { limit: 100, visibility: 'private' }, readonlyToken));
  assert.ok(listed.posts.some((p) => p.slug === 'mcp-private'));
  const got = await callTool('get_post', { slug: 'mcp-private' }, readonlyToken);
  assert.match((await got.json()).result.content[0].text, /MCP SECRET BODY/);

  const write = await callTool('update_post', { id: listed.posts[0].id, title: 'hacked' }, readonlyToken);
  assert.equal(write.status, 403);
  assert.match((await write.json()).error.message, /read-only/i);
});

test('MCP resources use the admin view for private posts', async () => {
  const recent = await rpc({
    jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: 'ftsblog://posts/recent' }
  });
  const recentData = JSON.parse((await recent.json()).result.contents[0].text);
  assert.ok(recentData.posts.some((p) => p.slug === 'mcp-private' && p.is_private === 1));

  const post = await rpc({
    jsonrpc: '2.0', id: 2, method: 'resources/read', params: { uri: 'ftsblog://posts/mcp-private' }
  });
  assert.match((await post.json()).result.contents[0].text, /MCP SECRET BODY/);

  const stats = await rpc({
    jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'ftsblog://stats' }
  });
  const statsData = JSON.parse((await stats.json()).result.contents[0].text);
  assert.ok(statsData.privateCount >= 1);
});
