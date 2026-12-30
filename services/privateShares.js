'use strict';
/**
 * Private post share links and the superadmin universal password.
 *
 * Share tokens are bcrypt hashes at rest and the full link is returned only
 * on creation/token regeneration. Redemption increments use_count with one
 * conditional UPDATE so concurrent/replayed requests cannot overshoot limits.
 */
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const config = require('../config/loader');
const db = require('../database/db');

const UNIVERSAL_KEY = 'universal_private_password_hash';
const BCRYPT_ROUNDS = config.auth.bcryptRounds || 10;

function validationError(message) {
  const err = new Error(message);
  err.code = 'VALIDATION';
  return err;
}

function toIso(now) {
  return new Date(now).toISOString();
}

function generateShareCode() {
  return crypto.randomBytes(9).toString('base64url');
}

function generateShareToken() {
  return crypto.randomBytes(9).toString('base64url');
}

function normalizeShareToken(token) {
  if (token === undefined || token === null || String(token).trim() === '') {
    return generateShareToken();
  }
  const value = String(token).trim();
  if (value.length < 4 || value.length > 64) {
    throw validationError('分享口令长度需为 4-64 个字符');
  }
  if (Buffer.byteLength(value, 'utf8') > 72) {
    throw validationError('分享口令过长（UTF-8 不能超过 72 字节）');
  }
  return value;
}

function parseExpiresAt(expiresAt, now) {
  if (expiresAt === undefined || expiresAt === null || expiresAt === '') return null;
  const date = expiresAt instanceof Date ? expiresAt : new Date(expiresAt);
  if (Number.isNaN(date.getTime())) throw validationError('过期时间格式无效');
  if (date.getTime() <= now) throw validationError('过期时间必须晚于当前时间');
  return date.toISOString();
}

function parseMaxUses(maxUses) {
  if (maxUses === undefined || maxUses === null || String(maxUses).trim() === '') return null;
  const value = Number(maxUses);
  if (!Number.isInteger(value) || value <= 0) {
    throw validationError('最大次数必须为正整数');
  }
  return value;
}

function sharePath(shareCode, token) {
  return '/s/' + encodeURIComponent(shareCode) + '?token=' + encodeURIComponent(token);
}

const SHARE_COLUMNS = `id, post_id, share_code, token_hash, expires_at, max_uses, use_count,
                       revoked_at, created_at, created_by, last_used_at`;

function rowToShare(row) {
  return {
    id: row[0],
    post_id: row[1],
    share_code: row[2],
    token_hash: row[3],
    expires_at: row[4],
    max_uses: row[5],
    use_count: row[6],
    revoked_at: row[7],
    created_at: row[8],
    created_by: row[9],
    last_used_at: row[10]
  };
}

async function postIsShareable(postId) {
  const result = await db.exec(
    'SELECT id FROM posts WHERE id = ? AND published = 1 AND is_private = 1 AND deleted_at IS NULL',
    [postId]
  );
  return Boolean(result.length && result[0].values.length);
}

async function createUniqueShareCode() {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const code = generateShareCode();
    const existing = await db.exec('SELECT id FROM post_shares WHERE share_code = ?', [code]);
    if (!existing.length || !existing[0].values.length) return code;
  }
  throw new Error('Unable to generate unique share code');
}

async function createShare(postId, { token, expiresAt, maxUses, createdBy } = {}, { now = Date.now() } = {}) {
  const id = parseInt(postId, 10);
  if (!Number.isInteger(id) || id <= 0) throw validationError('文章不存在');
  if (!(await postIsShareable(id))) throw validationError('文章必须先发布并设为私密');

  const expires = parseExpiresAt(expiresAt, now);
  const limit = parseMaxUses(maxUses);
  const plainToken = normalizeShareToken(token);
  const tokenHash = await bcrypt.hash(plainToken, BCRYPT_ROUNDS);
  const shareCode = await createUniqueShareCode();
  const createdAt = toIso(now);

  const shareId = await db.transaction(async (tx) => {
    tx.run(
      `INSERT INTO post_shares
        (post_id, share_code, token_hash, expires_at, max_uses, use_count, created_at, created_by)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
      [id, shareCode, tokenHash, expires, limit, createdAt, createdBy || null]
    );
    return tx.lastInsertRowid();
  });

  return {
    id: shareId,
    postId: id,
    shareCode,
    token: plainToken,
    path: sharePath(shareCode, plainToken),
    expiresAt: expires,
    maxUses: limit,
    createdAt
  };
}

async function getShareById(shareId) {
  const id = parseInt(shareId, 10);
  if (!Number.isInteger(id) || id <= 0) return null;
  const result = await db.exec(`SELECT ${SHARE_COLUMNS} FROM post_shares WHERE id = ?`, [id]);
  if (!result.length || !result[0].values.length) return null;
  return rowToShare(result[0].values[0]);
}

async function listShares(postId, { now = Date.now() } = {}) {
  const id = parseInt(postId, 10);
  if (!Number.isInteger(id) || id <= 0) return [];
  const postResult = await db.exec(
    'SELECT published, is_private, deleted_at FROM posts WHERE id = ?',
    [id]
  );
  const post = postResult.length && postResult[0].values.length ? postResult[0].values[0] : null;
  const postShareable = Boolean(post && post[0] === 1 && post[1] === 1 && post[2] === null);

  const result = await db.exec(
    `SELECT ${SHARE_COLUMNS} FROM post_shares WHERE post_id = ? ORDER BY created_at DESC, id DESC`,
    [id]
  );
  if (!result.length) return [];
  return result[0].values.map((row) => {
    const share = rowToShare(row);
    let status = 'active';
    if (share.revoked_at) status = 'revoked';
    else if (!postShareable) status = 'invalid';
    else if (share.expires_at && Date.parse(share.expires_at) <= now) status = 'expired';
    else if (share.max_uses !== null && share.use_count >= share.max_uses) status = 'exhausted';
    return {
      id: share.id,
      post_id: share.post_id,
      share_code: share.share_code,
      expires_at: share.expires_at,
      max_uses: share.max_uses,
      use_count: share.use_count,
      revoked_at: share.revoked_at,
      created_at: share.created_at,
      created_by: share.created_by,
      last_used_at: share.last_used_at,
      status
    };
  });
}

async function compareToken(token, hash) {
  try {
    return await bcrypt.compare(String(token), String(hash));
  } catch (err) {
    return false;
  }
}

async function redeemShare({ code, token, isUnlocked = () => false, now = Date.now() } = {}) {
  if (typeof code !== 'string' || !code || typeof token !== 'string' || !token) {
    return { ok: false, reason: 'invalid' };
  }
  const result = await db.exec(
    `SELECT s.id, s.post_id, s.token_hash, s.expires_at, s.max_uses, s.use_count, s.revoked_at
     FROM post_shares s
     JOIN posts p ON p.id = s.post_id
     WHERE s.share_code = ? AND p.published = 1 AND p.is_private = 1 AND p.deleted_at IS NULL`,
    [code]
  );
  if (!result.length || !result[0].values.length) return { ok: false, reason: 'invalid' };
  const [shareId, postId, tokenHash, expiresAt, maxUses, useCount, revokedAt] = result[0].values[0];

  if (!(await compareToken(token, tokenHash))) {
    return { ok: false, reason: 'invalid' };
  }

  if (isUnlocked(postId)) {
    return { ok: true, postId, charged: false };
  }

  if (revokedAt) return { ok: false, reason: 'invalid' };
  if (expiresAt && Date.parse(expiresAt) <= now) return { ok: false, reason: 'invalid' };
  if (maxUses !== null && useCount >= maxUses) return { ok: false, reason: 'invalid' };

  const nowIso = toIso(now);
  const update = await db.run(
    `UPDATE post_shares
     SET use_count = use_count + 1, last_used_at = ?
     WHERE id = ?
       AND revoked_at IS NULL
       AND (expires_at IS NULL OR expires_at > ?)
       AND (max_uses IS NULL OR use_count < max_uses)
       AND EXISTS (
         SELECT 1 FROM posts
         WHERE id = ? AND published = 1 AND is_private = 1 AND deleted_at IS NULL
       )`,
    [nowIso, shareId, nowIso, postId]
  );
  if (update.changes !== 1) return { ok: false, reason: 'invalid' };
  return { ok: true, postId, charged: true };
}

async function revokeShare(shareId, { now = Date.now() } = {}) {
  const id = parseInt(shareId, 10);
  if (!Number.isInteger(id) || id <= 0) return false;
  const result = await db.run(
    'UPDATE post_shares SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
    [toIso(now), id]
  );
  return result.changes > 0;
}

async function regenerateShareToken(shareId, { token, now = Date.now() } = {}) {
  const share = await getShareById(shareId);
  if (!share) return { ok: false, reason: 'not-found' };
  if (share.revoked_at) return { ok: false, reason: 'revoked' };

  const plainToken = normalizeShareToken(token);
  const tokenHash = await bcrypt.hash(plainToken, BCRYPT_ROUNDS);
  const result = await db.run(
    'UPDATE post_shares SET token_hash = ? WHERE id = ? AND revoked_at IS NULL',
    [tokenHash, share.id]
  );
  if (result.changes !== 1) return { ok: false, reason: 'revoked' };
  return {
    ok: true,
    postId: share.post_id,
    shareCode: share.share_code,
    token: plainToken,
    path: sharePath(share.share_code, plainToken)
  };
}

async function getUniversalPasswordHash() {
  const result = await db.exec('SELECT value FROM settings WHERE key = ?', [UNIVERSAL_KEY]);
  return result.length && result[0].values.length ? result[0].values[0][0] : null;
}

async function hasUniversalPassword() {
  return Boolean(await getUniversalPasswordHash());
}

async function setUniversalPassword(password, { updatedBy } = {}) {
  const value = password === undefined || password === null ? '' : String(password);
  const minLength = config.auth.minPasswordLength || 6;
  if (value.length < minLength) {
    throw validationError(`通用密码至少需要 ${minLength} 个字符`);
  }
  if (Buffer.byteLength(value, 'utf8') > 72) {
    throw validationError('通用密码过长（UTF-8 不能超过 72 字节）');
  }
  const hash = await bcrypt.hash(value, BCRYPT_ROUNDS);
  await db.run(
    `INSERT OR REPLACE INTO settings (key, value, updated_at, updated_by)
     VALUES (?, ?, ?, ?)`,
    [UNIVERSAL_KEY, hash, toIso(Date.now()), updatedBy || null]
  );
}

async function clearUniversalPassword() {
  const result = await db.run('DELETE FROM settings WHERE key = ?', [UNIVERSAL_KEY]);
  return result.changes > 0;
}

async function verifyUniversalPassword(password) {
  if (typeof password !== 'string' || !password) return false;
  const hash = await getUniversalPasswordHash();
  if (!hash) return false;
  return compareToken(password, hash);
}

module.exports = {
  UNIVERSAL_KEY,
  generateShareCode,
  generateShareToken,
  createShare,
  getShareById,
  listShares,
  redeemShare,
  revokeShare,
  regenerateShareToken,
  getUniversalPasswordHash,
  hasUniversalPassword,
  setUniversalPassword,
  clearUniversalPassword,
  verifyUniversalPassword
};
