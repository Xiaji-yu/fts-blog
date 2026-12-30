'use strict';
/**
 * Obsidian import domain layer.
 *
 * Used by the admin import endpoints and by the MCP `import_obsidian` tool so
 * frontmatter handling, wiki links and upsert semantics stay identical.
 */
const path = require('path');
const config = require('../config/loader');
const db = require('../database/db');
const cache = require('../lib/cache');
const { slugify } = require('../lib/slug');
const { normalizeYamlValue, parseFrontmatter, convertObsidianSyntax } = require('../lib/obsidian');
const posts = require('./posts');
const { normalizeCategory } = require('../lib/categories');

const MD_EXT = config.import.fileExtension || '.md';

function slugFromFilename(filename) {
  return slugify(path.basename(String(filename || ''), MD_EXT));
}

function tagListFrom(tags) {
  return Array.isArray(tags)
    ? tags.map((t) => String(t).trim()).filter(Boolean)
    : String(tags || '').split(',').map((t) => String(t).trim()).filter(Boolean);
}

async function buildSlugMap() {
  const result = await db.exec(
    `SELECT slug, id, category, is_private FROM posts WHERE slug IS NOT NULL AND slug != '' AND ${posts.ACTIVE}`
  );
  const map = {};
  for (const row of result[0]?.values || []) {
    map[row[0]] = { id: row[1], category: row[2], is_private: row[3] };
  }
  return map;
}

function sanitizeImportError(message) {
  if (/UNIQUE constraint failed/i.test(message || '')) {
    return 'unique constraint conflict（数据冲突，未处理该文件）';
  }
  return String(message || 'Unknown error').slice(0, 200);
}

/**
 * Parse one Markdown document and upsert it by filename-derived slug.
 * `slugMap` is mutated so later files in the same batch can resolve links.
 */
async function importMarkdownFile({
  filename,
  content,
  frontmatter: providedFrontmatter,
  slugMap,
  maxContentBytes
}) {
  if (!filename || typeof filename !== 'string') {
    const err = new Error('filename is required');
    err.code = 'VALIDATION';
    throw err;
  }
  const base = path.basename(filename);
  if (base !== filename) {
    const err = new Error('Invalid filename: path traversal detected');
    err.code = 'VALIDATION';
    throw err;
  }

  const { frontmatter: parsedFrontmatter, content: markdownContent } = parseFrontmatter(content || '');
  const mergedFrontmatter = { ...parsedFrontmatter, ...(providedFrontmatter || {}) };

  const normalized = {};
  for (const [key, value] of Object.entries(mergedFrontmatter)) {
    normalized[key] = normalizeYamlValue(value);
  }

  const title = normalized.title || path.basename(filename, MD_EXT);
  const titleEn = normalized.title_en || '';
  const slug = slugFromFilename(filename);

  const excerptMatch = markdownContent.match(/^(.+?)(?:\n\n|$)/s);
  const excerpt = excerptMatch
    ? excerptMatch[1].substring(0, config.import.excerptMaxLength || 200)
    : '';

  const convertedContent = convertObsidianSyntax(markdownContent, slugMap);
  if (maxContentBytes && Buffer.byteLength(convertedContent, 'utf8') > maxContentBytes) {
    const err = new Error('内容过大 · Content exceeds the size limit');
    err.code = 'VALIDATION';
    throw err;
  }

  const upsert = await db.transaction(async (tx) => {
    return posts.upsertBySlugTx(tx, {
      title,
      titleEn,
      slug,
      content: convertedContent,
      excerpt,
      tags: tagListFrom(normalized.tags),
      category: normalizeCategory(normalized.category)
    });
  });

  slugMap[slug] = {
    id: upsert.postId,
    category: upsert.category,
    is_private: upsert.is_private
  };
  return { ...upsert, filename, title, slug };
}

async function importFiles(files) {
  if (!Array.isArray(files) || files.length === 0) {
    const err = new Error('No files provided');
    err.code = 'VALIDATION';
    throw err;
  }

  const slugMap = await buildSlugMap();
  const result = { imported: [], updated: [], failed: [] };

  for (const file of files) {
    try {
      const upsert = await importMarkdownFile({
        filename: file.filename,
        content: file.content,
        frontmatter: file.frontmatter,
        slugMap
      });
      const entry = { filename: upsert.filename, title: upsert.title, slug: upsert.slug };
      if (upsert.updated) result.updated.push(entry);
      else result.imported.push(entry);
    } catch (err) {
      result.failed.push({
        filename: file && file.filename,
        error: sanitizeImportError(err.message)
      });
    }
  }

  cache.invalidateAll();
  return {
    success: true,
    imported: result.imported.length,
    updated: result.updated.length,
    failed: result.failed.length,
    details: result
  };
}

module.exports = {
  MD_EXT,
  slugFromFilename,
  tagListFrom,
  buildSlugMap,
  sanitizeImportError,
  importMarkdownFile,
  importFiles
};
