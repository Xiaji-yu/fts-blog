'use strict';
/**
 * Post domain layer.
 *
 * Both the HTTP API and the MCP server call these functions so validation,
 * slug normalization, soft-delete rules and cache invalidation can never
 * drift apart. Routes should not talk to the posts table directly.
 */
const db = require('../database/db');
const cache = require('../lib/cache');
const { SLUG_PATTERN, slugify } = require('../lib/slug');
const { normalizeCategory } = require('../lib/categories');

const ACTIVE = 'deleted_at IS NULL';
const DELETED = 'deleted_at IS NOT NULL';

function invalidatePublicCache() {
  cache.invalidateAll();
}

function normalizePublished(value) {
  return value === 'on' || value === true || value === 'true' ? 1 : 0;
}

function normalizePrivate(value) {
  if (value === undefined) return undefined;
  if (value === null) return 0;
  return value === 'on' || value === true || value === 'true' || value === 1 || value === '1' ? 1 : 0;
}

function normalizeTags(tags) {
  if (!tags) return [];
  const list = Array.isArray(tags) ? tags : String(tags).split(',');
  return list.map((t) => String(t).trim()).filter(Boolean);
}

function validatePostInput({ title, slug, content, maxContentBytes }) {
  if (!title || !String(title).trim()) return '标题不能为空 · Title is required';
  if (!slug || !String(slug).trim()) return 'Slug 不能为空 · Slug is required';
  if (!SLUG_PATTERN.test(slug)) {
    return 'Slug 仅允许小写字母、数字、连字符和中文 · Lowercase letters, numbers, hyphens and CJK only';
  }
  if (!content || !String(content).trim()) return '内容不能为空 · Content is required';
  if (String(title).length > 200) return '标题过长 · Title too long';
  if (maxContentBytes && Buffer.byteLength(String(content), 'utf8') > maxContentBytes) {
    return '内容过大 · Content exceeds the size limit';
  }
  return null;
}

function requireCategory(value) {
  const category = String(value).trim().toLowerCase();
  if (category !== 'article' && category !== 'note') {
    const err = new Error('分类只能是 article 或 note · Category must be article or note');
    err.code = 'VALIDATION';
    throw err;
  }
  return category;
}

function rowToPost(row) {
  return {
    id: row[0],
    title: row[1],
    title_en: row[2],
    slug: row[3],
    content: row[4],
    excerpt: row[5],
    cover_image: row[6],
    published: row[7],
    category: row[13] !== undefined ? row[13] : 'article',
    is_private: row[14] !== undefined ? row[14] : 0,
    created_at: row[8],
    updated_at: row[9],
    view_count: row[10] !== undefined ? row[10] : 0,
    deleted_at: row[11] !== undefined ? row[11] : null,
    deleted_by: row[12] !== undefined ? row[12] : null
  };
}

function normalizeForWrite(input = {}) {
  return {
    title: input.title,
    titleEn: input.title_en || input.titleEn || null,
    slug: slugify(input.slug),
    content: input.content,
    excerpt: input.excerpt || null,
    category: input.category === undefined || input.category === null || input.category === ''
      ? 'article'
      : requireCategory(input.category),
    published: normalizePublished(input.published),
    isPrivate: normalizePrivate(input.is_private !== undefined ? input.is_private : input.isPrivate),
    tags: normalizeTags(input.tags)
  };
}

async function insertTags(tx, postId, tags) {
  for (const tagName of tags) {
    const tagResult = tx.exec('SELECT id FROM tags WHERE name = ?', [tagName]);
    let tagId;
    if (tagResult.length === 0 || tagResult[0].values.length === 0) {
      tx.run('INSERT INTO tags (name) VALUES (?)', [tagName]);
      tagId = tx.lastInsertRowid();
    } else {
      tagId = tagResult[0].values[0][0];
    }
    tx.run('INSERT OR IGNORE INTO post_tags (post_id, tag_id) VALUES (?, ?)', [postId, tagId]);
  }
}

async function getTagsForPost(postId) {
  const result = await db.exec(
    'SELECT t.name FROM tags t JOIN post_tags pt ON t.id = pt.tag_id WHERE pt.post_id = ? ORDER BY t.name',
    [postId]
  );
  return result.length > 0 ? result[0].values.map((t) => t[0]) : [];
}

async function listPublished({ page = 1, limit = 10, category } = {}) {
  const safePage = Math.max(1, parseInt(page, 10) || 1);
  const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 10));
  const offset = (safePage - 1) * safeLimit;
  const where = ['p.published = 1 AND p.' + ACTIVE, 'p.is_private = 0'];
  const params = [];
  if (category !== undefined && category !== null && category !== '') {
    where.push('p.category = ?');
    params.push(requireCategory(category));
  }

  const result = await db.exec(
    `SELECT p.*, GROUP_CONCAT(t.name) AS tags
     FROM posts p
     LEFT JOIN post_tags pt ON p.id = pt.post_id
     LEFT JOIN tags t ON pt.tag_id = t.id
     WHERE ${where.join(' AND ')}
     GROUP BY p.id
     ORDER BY p.created_at DESC, p.id DESC
     LIMIT ? OFFSET ?`,
    [...params, safeLimit, offset]
  );
  const posts = result.length > 0 ? result[0].values.map((row) => {
    const post = rowToPost(row);
    post.tags = row[15] ? String(row[15]).split(',').filter(Boolean) : [];
    return post;
  }) : [];

  const countWhere = category === undefined || category === null || category === ''
    ? `published = 1 AND is_private = 0 AND ${ACTIVE}`
    : 'published = 1 AND is_private = 0 AND deleted_at IS NULL AND category = ?';
  const countParams = category === undefined || category === null || category === ''
    ? []
    : [requireCategory(category)];
  const countResult = await db.exec(`SELECT COUNT(*) FROM posts WHERE ${countWhere}`, countParams);
  const total = countResult.length > 0 ? countResult[0].values[0][0] : 0;

  return {
    posts,
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      pages: Math.ceil(total / safeLimit)
    }
  };
}

const VISIBILITIES = new Set(['all', 'public', 'private', 'draft']);

async function listForAdmin({ page = 1, limit = 10, category, visibility = 'all' } = {}) {
  const safePage = Math.max(1, parseInt(page, 10) || 1);
  const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 10));
  const offset = (safePage - 1) * safeLimit;
  const vis = visibility === undefined || visibility === null || visibility === '' ? 'all' : String(visibility);
  if (!VISIBILITIES.has(vis)) {
    const err = new Error('visibility 只能是 all、public、private 或 draft');
    err.code = 'VALIDATION';
    throw err;
  }

  const where = [`p.${ACTIVE}`];
  const params = [];
  if (category !== undefined && category !== null && category !== '') {
    where.push('p.category = ?');
    params.push(requireCategory(category));
  }
  if (vis === 'public') where.push('p.published = 1 AND p.is_private = 0');
  else if (vis === 'private') where.push('p.published = 1 AND p.is_private = 1');
  else if (vis === 'draft') where.push('p.published = 0');

  const result = await db.exec(
    `SELECT p.*, GROUP_CONCAT(t.name) AS tags
     FROM posts p
     LEFT JOIN post_tags pt ON p.id = pt.post_id
     LEFT JOIN tags t ON pt.tag_id = t.id
     WHERE ${where.join(' AND ')}
     GROUP BY p.id
     ORDER BY p.created_at DESC, p.id DESC
     LIMIT ? OFFSET ?`,
    [...params, safeLimit, offset]
  );
  const posts = result.length > 0 ? result[0].values.map((row) => {
    const post = rowToPost(row);
    post.tags = row[15] ? String(row[15]).split(',').filter(Boolean) : [];
    return post;
  }) : [];

  const countResult = await db.exec(
    `SELECT COUNT(*) FROM posts p WHERE ${where.join(' AND ')}`,
    params
  );
  const total = countResult.length > 0 ? countResult[0].values[0][0] : 0;
  return {
    posts,
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      pages: Math.ceil(total / safeLimit)
    }
  };
}

async function getPublishedBySlug(slug) {
  const result = await db.exec(
    `SELECT * FROM posts WHERE slug = ? AND published = 1 AND is_private = 0 AND ${ACTIVE}`,
    [slug]
  );
  if (result.length === 0 || result[0].values.length === 0) return null;
  const post = rowToPost(result[0].values[0]);
  post.tags = await getTagsForPost(post.id);
  return post;
}

async function getActiveBySlug(slug) {
  const result = await db.exec(
    `SELECT * FROM posts WHERE slug = ? AND ${ACTIVE}`,
    [slug]
  );
  if (result.length === 0 || result[0].values.length === 0) return null;
  const post = rowToPost(result[0].values[0]);
  post.tags = await getTagsForPost(post.id);
  return post;
}

async function getById(id, { includeDeleted = false } = {}) {
  const where = includeDeleted ? 'id = ?' : `id = ? AND ${ACTIVE}`;
  const result = await db.exec(`SELECT * FROM posts WHERE ${where}`, [id]);
  if (result.length === 0 || result[0].values.length === 0) return null;
  const post = rowToPost(result[0].values[0]);
  post.tags = await getTagsForPost(post.id);
  return post;
}

async function listAll({ includeDeleted = false } = {}) {
  const where = includeDeleted ? '1 = 1' : ACTIVE;
  const result = await db.exec(`SELECT * FROM posts WHERE ${where} ORDER BY created_at DESC, id DESC`);
  return result.length > 0 ? result[0].values.map(rowToPost) : [];
}

async function listSummaries() {
  const result = await db.exec(
    `SELECT id, title, title_en, slug, published, category, is_private, created_at, updated_at
     FROM posts WHERE ${ACTIVE}
     ORDER BY created_at DESC, id DESC`
  );
  return result.length > 0 ? result[0].values.map((row) => ({
    id: row[0],
    title: row[1],
    title_en: row[2],
    slug: row[3],
    published: row[4],
    category: row[5] !== undefined ? row[5] : 'article',
    is_private: row[6] !== undefined ? row[6] : 0,
    created_at: row[7],
    updated_at: row[8]
  })) : [];
}

async function listDeleted({ page = 1, limit = 50 } = {}) {
  const safePage = Math.max(1, parseInt(page, 10) || 1);
  const safeLimit = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
  const offset = (safePage - 1) * safeLimit;
  const result = await db.exec(
    `SELECT * FROM posts WHERE ${DELETED} ORDER BY deleted_at DESC, id DESC LIMIT ? OFFSET ?`,
    [safeLimit, offset]
  );
  const countResult = await db.exec(`SELECT COUNT(*) FROM posts WHERE ${DELETED}`);
  return {
    posts: result.length > 0 ? result[0].values.map(rowToPost) : [],
    total: countResult.length > 0 ? countResult[0].values[0][0] : 0,
    page: safePage,
    limit: safeLimit
  };
}

async function createPost(input = {}, { maxContentBytes } = {}) {
  const normalized = normalizeForWrite(input);
  const validationError = validatePostInput({ ...normalized, maxContentBytes });
  if (validationError) {
    const err = new Error(validationError);
    err.code = 'VALIDATION';
    throw err;
  }

  const now = new Date().toISOString();
  const isPrivate = normalized.isPrivate === undefined ? 0 : normalized.isPrivate;
  const postId = await db.transaction(async (tx) => {
    tx.run(
      `INSERT INTO posts (title, title_en, slug, content, excerpt, category, published, is_private, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [normalized.title, normalized.titleEn, normalized.slug, normalized.content,
        normalized.excerpt, normalized.category, normalized.published, isPrivate, now, now]
    );
    const id = tx.lastInsertRowid();
    await insertTags(tx, id, normalized.tags);
    return id;
  });

  invalidatePublicCache();
  return postId;
}

async function updatePost(id, input = {}, { maxContentBytes } = {}) {
  const postId = parseInt(id, 10);
  if (!Number.isInteger(postId) || postId <= 0) return null;

  const normalized = normalizeForWrite(input);
  const validationError = validatePostInput({ ...normalized, maxContentBytes });
  if (validationError) {
    const err = new Error(validationError);
    err.code = 'VALIDATION';
    throw err;
  }

  const existing = await db.exec(`SELECT id, is_private FROM posts WHERE id = ? AND ${ACTIVE}`, [postId]);
  if (!existing.length || !existing[0].values.length) return null;
  const existingPrivate = existing[0].values[0][1] !== undefined ? existing[0].values[0][1] : 0;
  const isPrivate = normalized.isPrivate === undefined ? existingPrivate : normalized.isPrivate;

  const now = new Date().toISOString();
  await db.transaction(async (tx) => {
    tx.run(
      `UPDATE posts
       SET title = ?, title_en = ?, slug = ?, content = ?, excerpt = ?, category = ?, published = ?, is_private = ?, updated_at = ?
       WHERE id = ?`,
      [normalized.title, normalized.titleEn, normalized.slug, normalized.content,
        normalized.excerpt, normalized.category, normalized.published, isPrivate, now, postId]
    );
    tx.run('DELETE FROM post_tags WHERE post_id = ?', [postId]);
    await insertTags(tx, postId, normalized.tags);
  });

  invalidatePublicCache();
  return postId;
}

async function softDeletePost(id, deletedBy = 'admin') {
  const postId = parseInt(id, 10);
  if (!Number.isInteger(postId) || postId <= 0) return false;
  const now = new Date().toISOString();
  const result = await db.run(
    `UPDATE posts SET deleted_at = ?, deleted_by = ? WHERE id = ? AND ${ACTIVE}`,
    [now, String(deletedBy).slice(0, 100), postId]
  );
  if (result.changes > 0) invalidatePublicCache();
  return result.changes > 0;
}

async function restorePost(id) {
  const postId = parseInt(id, 10);
  if (!Number.isInteger(postId) || postId <= 0) return { ok: false, reason: 'not-found' };
  try {
    const result = await db.run(
      `UPDATE posts SET deleted_at = NULL, deleted_by = NULL WHERE id = ? AND ${DELETED}`,
      [postId]
    );
    if (result.changes === 0) return { ok: false, reason: 'not-found' };
    invalidatePublicCache();
    return { ok: true };
  } catch (err) {
    if (/UNIQUE constraint failed/i.test(err.message || '')) {
      return { ok: false, reason: 'slug-conflict' };
    }
    throw err;
  }
}

async function purgePost(id) {
  const postId = parseInt(id, 10);
  if (!Number.isInteger(postId) || postId <= 0) return false;
  const existing = await db.exec(`SELECT id FROM posts WHERE id = ? AND ${DELETED}`, [postId]);
  if (!existing.length || !existing[0].values.length) return false;
  await db.transaction(async (tx) => {
    tx.run('DELETE FROM post_shares WHERE post_id = ?', [postId]);
    tx.run('DELETE FROM post_tags WHERE post_id = ?', [postId]);
    tx.run('DELETE FROM posts WHERE id = ?', [postId]);
  });
  invalidatePublicCache();
  return true;
}

async function purgeExpired({ retentionDays = 30 } = {}) {
  const days = Math.max(1, parseInt(retentionDays, 10) || 30);
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const result = await db.exec(
    `SELECT id FROM posts WHERE ${DELETED} AND deleted_at < ?`,
    [cutoff]
  );
  const ids = result.length > 0 ? result[0].values.map((row) => row[0]) : [];
  if (ids.length === 0) return 0;
  await db.transaction(async (tx) => {
    for (const id of ids) {
      tx.run('DELETE FROM post_shares WHERE post_id = ?', [id]);
      tx.run('DELETE FROM post_tags WHERE post_id = ?', [id]);
      tx.run('DELETE FROM posts WHERE id = ?', [id]);
    }
  });
  invalidatePublicCache();
  return ids.length;
}

/**
 * Import/upsert by slug. Only active posts are considered existing, so an
 * import can recreate a post whose previous incarnation was soft-deleted.
 * Must be called inside an existing transaction.
 */
function upsertBySlugTx(tx, input = {}) {
  const normalized = normalizeForWrite(input);
  const existing = tx.exec(`SELECT id, is_private FROM posts WHERE slug = ? AND ${ACTIVE}`, [normalized.slug]);
  const now = new Date().toISOString();

  if (existing.length > 0 && existing[0].values.length > 0) {
    const postId = existing[0].values[0][0];
    const isPrivate = Number(existing[0].values[0][1] || 0);
    tx.run(
      'UPDATE posts SET title = ?, title_en = ?, content = ?, excerpt = ?, category = ?, updated_at = ? WHERE id = ?',
      [normalized.title, normalized.titleEn, normalized.content, normalized.excerpt, normalized.category, now, postId]
    );
    tx.run('DELETE FROM post_tags WHERE post_id = ?', [postId]);
    insertTags(tx, postId, normalized.tags);
    return { postId, updated: true, category: normalized.category, is_private: isPrivate };
  }

  tx.run(
    `INSERT INTO posts (title, title_en, slug, content, excerpt, category, published, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    [normalized.title, normalized.titleEn, normalized.slug, normalized.content,
      normalized.excerpt, normalized.category, now, now]
  );
  const postId = tx.lastInsertRowid();
  insertTags(tx, postId, normalized.tags);
  return { postId, updated: false, category: normalized.category, is_private: 0 };
}

async function listTags() {
  const result = await db.exec(
    `SELECT t.id, t.name, COUNT(pt.post_id) AS post_count
     FROM tags t
     LEFT JOIN post_tags pt ON t.id = pt.tag_id
     LEFT JOIN posts p ON pt.post_id = p.id AND p.published = 1 AND p.is_private = 0 AND p.${ACTIVE}
     WHERE p.id IS NOT NULL
     GROUP BY t.id
     ORDER BY post_count DESC, t.name`
  );
  return result.length > 0
    ? result[0].values.map((row) => ({ id: row[0], name: row[1], post_count: row[2] }))
    : [];
}

async function listAdminTags() {
  const result = await db.exec(
    `SELECT t.id, t.name, COUNT(pt.post_id) AS post_count
     FROM tags t
     LEFT JOIN post_tags pt ON t.id = pt.tag_id
     LEFT JOIN posts p ON pt.post_id = p.id AND p.${ACTIVE}
     WHERE p.id IS NOT NULL
     GROUP BY t.id
     ORDER BY post_count DESC, t.name`
  );
  return result.length > 0
    ? result[0].values.map((row) => ({ id: row[0], name: row[1], post_count: row[2] }))
    : [];
}

async function createTag(name) {
  const value = String(name || '').trim();
  if (!value) {
    const err = new Error('Tag name is required');
    err.code = 'VALIDATION';
    throw err;
  }
  await db.run('INSERT OR IGNORE INTO tags (name) VALUES (?)', [value]);
  invalidatePublicCache();
  return value;
}

module.exports = {
  ACTIVE,
  DELETED,
  invalidatePublicCache,
  normalizePublished,
  normalizePrivate,
  normalizeTags,
  validatePostInput,
  rowToPost,
  insertTags,
  getTagsForPost,
  listPublished,
  listForAdmin,
  getPublishedBySlug,
  getActiveBySlug,
  getById,
  listAll,
  listSummaries,
  listDeleted,
  createPost,
  updatePost,
  softDeletePost,
  restorePost,
  purgePost,
  purgeExpired,
  upsertBySlugTx,
  listTags,
  listAdminTags,
  createTag
};
