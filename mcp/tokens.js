'use strict';
/**
 * MCP bearer-token store.
 *
 * Tokens are hashed at rest and stored in a separate JSON file so the CLI can
 * manage them while the blog process is running (SQLite allows only one process
 * to write the database file at a time, so tokens must not live in data/blog.db).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TOKEN_PATH = process.env.MCP_TOKEN_PATH
  ? path.resolve(process.env.MCP_TOKEN_PATH)
  : path.join(__dirname, '..', 'data', 'mcp-tokens.json');

const TOUCH_INTERVAL_MS = 5 * 60 * 1000;
const TOKEN_PATTERN = /^ftsb_([a-f0-9]{8})_([A-Za-z0-9_-]{20,})$/;

let cache = null;
let cacheMtime = 0;

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function emptyStore() {
  return { version: 1, tokens: [] };
}

function readStore() {
  if (!fs.existsSync(TOKEN_PATH)) {
    cache = emptyStore();
    cacheMtime = 0;
    return cache;
  }
  const stat = fs.statSync(TOKEN_PATH);
  if (cache && stat.mtimeMs === cacheMtime) return cache;

  try {
    const parsed = JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf-8'));
    if (!parsed || !Array.isArray(parsed.tokens)) throw new Error('invalid token store');
    cache = { version: 1, tokens: parsed.tokens };
  } catch (err) {
    console.error('[mcp] Failed to read', TOKEN_PATH + ':', err.message);
    cache = emptyStore();
  }
  cacheMtime = stat.mtimeMs;
  return cache;
}

function writeStore(store) {
  fs.mkdirSync(path.dirname(TOKEN_PATH), { recursive: true });
  const tmp = TOKEN_PATH + '.tmp';
  const payload = JSON.stringify({ version: 1, tokens: store.tokens }, null, 2) + '\n';
  fs.writeFileSync(tmp, payload, { mode: 0o600 });
  fs.renameSync(tmp, TOKEN_PATH);
  cache = store;
  try {
    cacheMtime = fs.statSync(TOKEN_PATH).mtimeMs;
  } catch (err) {
    cacheMtime = 0;
  }
}

function newId() {
  return crypto.randomBytes(4).toString('hex');
}

function createToken({ name, readonly = false } = {}) {
  const id = newId();
  const secret = crypto.randomBytes(32).toString('base64url');
  const token = `ftsb_${id}_${secret}`;
  const store = readStore();
  const record = {
    id,
    name: String(name || 'client').slice(0, 80),
    hash: hashToken(token),
    readonly: Boolean(readonly),
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
    revokedAt: null
  };
  store.tokens.push(record);
  writeStore(store);
  return { token, record: publicRecord(record) };
}

function publicRecord(record) {
  return {
    id: record.id,
    prefix: `ftsb_${record.id}`,
    name: record.name,
    readonly: Boolean(record.readonly),
    createdAt: record.createdAt,
    lastUsedAt: record.lastUsedAt || null,
    revokedAt: record.revokedAt || null
  };
}

function listTokens() {
  return readStore().tokens
    .slice()
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .map(publicRecord);
}

function getToken(id) {
  const record = readStore().tokens.find((t) => t.id === id);
  return record ? publicRecord(record) : null;
}

function verifyToken(token) {
  if (typeof token !== 'string') return null;
  const match = TOKEN_PATTERN.exec(token);
  if (!match) return null;
  const id = match[1];
  const record = readStore().tokens.find((t) => t.id === id);
  if (!record || record.revokedAt) return null;
  const expected = Buffer.from(record.hash, 'hex');
  const actual = Buffer.from(hashToken(token), 'hex');
  if (expected.length !== actual.length) return null;
  if (!crypto.timingSafeEqual(expected, actual)) return null;
  touch(record);
  return publicRecord(record);
}

function touch(record) {
  const now = Date.now();
  const last = record.lastUsedAt ? new Date(record.lastUsedAt).getTime() : 0;
  if (now - last < TOUCH_INTERVAL_MS) return;
  record.lastUsedAt = new Date(now).toISOString();
  try {
    writeStore(cache || readStore());
  } catch (err) {
    console.error('[mcp] Failed to persist token lastUsedAt:', err.message);
  }
}

function revokeToken(id) {
  const store = readStore();
  const record = store.tokens.find((t) => t.id === id);
  if (!record || record.revokedAt) return false;
  record.revokedAt = new Date().toISOString();
  writeStore(store);
  return true;
}

function revokeAll() {
  const store = readStore();
  const now = new Date().toISOString();
  let count = 0;
  for (const token of store.tokens) {
    if (!token.revokedAt) {
      token.revokedAt = now;
      count += 1;
    }
  }
  if (count > 0) writeStore(store);
  return count;
}

function hasActiveTokens() {
  return readStore().tokens.some((t) => !t.revokedAt);
}

module.exports = {
  TOKEN_PATH,
  hashToken,
  createToken,
  listTokens,
  getToken,
  verifyToken,
  revokeToken,
  revokeAll,
  hasActiveTokens
};
