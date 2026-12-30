'use strict';
/**
 * Site-wide aggregates, shared by the homepage and the MCP `stats` tool.
 */
const db = require('../database/db');
const { CATEGORY_NOTE } = require('../lib/categories');

async function getSiteStats() {
  const result = await db.exec(`
    SELECT
      (SELECT COUNT(*) FROM posts p WHERE p.published = 1 AND p.deleted_at IS NULL AND p.is_private = 0) AS post_count,
      (SELECT COUNT(*) FROM posts p WHERE p.published = 0 AND p.deleted_at IS NULL AND p.is_private = 0) AS draft_count,
      (SELECT COUNT(*) FROM posts p WHERE p.deleted_at IS NOT NULL AND p.is_private = 0) AS deleted_count,
      (SELECT COUNT(DISTINCT t.id) FROM tags t
         JOIN post_tags pt ON t.id = pt.tag_id
         JOIN posts p ON p.id = pt.post_id
       WHERE p.published = 1 AND p.deleted_at IS NULL AND p.is_private = 0) AS tag_count,
      (SELECT COALESCE(SUM(view_count), 0) FROM posts p WHERE p.published = 1 AND p.deleted_at IS NULL AND p.is_private = 0) AS view_total,
      (SELECT COALESCE(SUM(LENGTH(content)), 0) FROM posts p WHERE p.published = 1 AND p.deleted_at IS NULL AND p.is_private = 0) AS char_total,
      (SELECT COUNT(*) FROM posts p WHERE p.published = 1 AND p.deleted_at IS NULL AND p.is_private = 0 AND p.category = '${CATEGORY_NOTE}') AS note_count,
      (SELECT MAX(updated_at) FROM posts p WHERE p.published = 1 AND p.deleted_at IS NULL AND p.is_private = 0) AS last_updated
  `);
  if (result.length === 0 || result[0].values.length === 0) return null;
  const row = result[0].values[0];
  return {
    postCount: row[0],
    draftCount: row[1],
    deletedCount: row[2],
    tagCount: row[3],
    viewTotal: row[4],
    charTotal: row[5],
    noteCount: row[6] || 0,
    lastUpdated: row[7] || null
  };
}

async function getAdminStats() {
  const result = await db.exec(`
    SELECT
      (SELECT COUNT(*) FROM posts p WHERE p.published = 1 AND p.deleted_at IS NULL) AS post_count,
      (SELECT COUNT(*) FROM posts p WHERE p.published = 0 AND p.deleted_at IS NULL) AS draft_count,
      (SELECT COUNT(*) FROM posts p WHERE p.deleted_at IS NOT NULL) AS deleted_count,
      (SELECT COUNT(*) FROM posts p WHERE p.deleted_at IS NULL AND p.is_private = 1) AS private_count,
      (SELECT COUNT(DISTINCT t.id) FROM tags t
         JOIN post_tags pt ON t.id = pt.tag_id
         JOIN posts p ON p.id = pt.post_id
       WHERE p.deleted_at IS NULL) AS tag_count,
      (SELECT COALESCE(SUM(view_count), 0) FROM posts p WHERE p.published = 1 AND p.deleted_at IS NULL) AS view_total,
      (SELECT COALESCE(SUM(LENGTH(content)), 0) FROM posts p WHERE p.published = 1 AND p.deleted_at IS NULL) AS char_total,
      (SELECT COUNT(*) FROM posts p WHERE p.published = 1 AND p.deleted_at IS NULL AND p.category = '${CATEGORY_NOTE}') AS note_count,
      (SELECT MAX(updated_at) FROM posts p WHERE p.published = 1 AND p.deleted_at IS NULL) AS last_updated
  `);
  if (result.length === 0 || result[0].values.length === 0) return null;
  const row = result[0].values[0];
  return {
    postCount: row[0],
    draftCount: row[1],
    deletedCount: row[2],
    privateCount: row[3],
    tagCount: row[4],
    viewTotal: row[5],
    charTotal: row[6],
    noteCount: row[7] || 0,
    lastUpdated: row[8] || null
  };
}

module.exports = { getSiteStats, getAdminStats };
