'use strict';
const express = require('express');
const router = express.Router();
const config = require('../config/loader');
const db = require('../database/db');
const cache = require('../lib/cache');
const viewCounter = require('../lib/viewCounter');
const statsService = require('../services/stats');
const privateAccess = require('../lib/privateAccess');
const privateShares = require('../services/privateShares');
const { generateToken, csrfProtect } = require('../middleware/csrf');
const { unlockLimiter } = require('../middleware/rateLimit');
const { CATEGORY_ARTICLE, CATEGORY_NOTE, normalizeCategory } = require('../lib/categories');
const { postPath } = require('../lib/postPath');

// Absolute site base URL is computed per request (res.locals.baseUrl, set in
// app.js) so feed links follow the host the feed was fetched from.

const POST_SELECT = `p.id, p.title, p.title_en, p.slug, p.content, p.excerpt, p.cover_image,
                        p.published, p.created_at, p.updated_at, p.view_count,
                        GROUP_CONCAT(t.name) as tags, p.category`;

async function fetchPublishedPosts({ tag, limit, offset, search, category }) {
  let sql = `
    SELECT ${POST_SELECT}
    FROM posts p
    LEFT JOIN post_tags pt ON p.id = pt.post_id
    LEFT JOIN tags t ON pt.tag_id = t.id
    WHERE p.published = 1 AND p.deleted_at IS NULL AND p.is_private = 0
  `;
  const params = [];

  if (category !== undefined && category !== null && category !== '') {
    sql += ' AND p.category = ?';
    params.push(category === CATEGORY_NOTE ? CATEGORY_NOTE : CATEGORY_ARTICLE);
  }

  if (tag) {
    sql += ` AND p.id IN (
      SELECT pt2.post_id FROM post_tags pt2 JOIN tags t2 ON t2.id = pt2.tag_id WHERE t2.name = ?
    )`;
    params.push(tag);
  }

  if (search) {
    sql += ` AND (p.title LIKE ? ESCAPE '\\' OR p.excerpt LIKE ? ESCAPE '\\' OR p.content LIKE ? ESCAPE '\\')`;
    const pattern = '%' + escapeLike(search) + '%';
    params.push(pattern, pattern, pattern);
  }

  sql += ` GROUP BY p.id ORDER BY p.created_at DESC`;

  if (limit) {
    sql += ` LIMIT ? OFFSET ?`;
    params.push(limit, offset || 0);
  }

  const result = await db.exec(sql, params);
  if (result.length === 0) return [];
  return result[0].values.map((row) => ({
    id: row[0],
    title: row[1],
    title_en: row[2],
    slug: row[3],
    excerpt: row[5],
    cover_image: row[6],
    created_at: row[8],
    view_count: row[10] !== undefined ? row[10] : 0,
    read_time: Math.max(1, Math.ceil((row[4] ? row[4].length : 0) / (config.site.readingTimeCharsPerMinute || 200))),
    category: row[12] !== undefined ? row[12] : 'article',
    tags: row[11] ? row[11].split(',') : []
  }));
}

/**
 * Aggregate "blueprint library" stats for the homepage status panel.
 * Cached at the route level like the post list itself.
 */
async function fetchSiteStats() {
  return statsService.getSiteStats();
}

/** Most-viewed published posts, used for the "hot drawings" strip. */
async function fetchHotPosts(limit = 3) {
  const result = await db.exec(
    `SELECT id, title, view_count, category
     FROM posts
     WHERE published = 1 AND deleted_at IS NULL AND is_private = 0
     ORDER BY view_count DESC, created_at DESC, id DESC
     LIMIT ?`,
    [limit]
  );
  if (result.length === 0) return [];
  return result[0].values.map((row) => ({
    id: row[0],
    title: row[1],
    view_count: row[2],
    category: row[3] !== undefined ? row[3] : CATEGORY_ARTICLE
  }));
}

async function countPublished({ tag, search, category }) {
  let sql = 'SELECT COUNT(*) FROM posts p WHERE p.published = 1 AND p.deleted_at IS NULL AND p.is_private = 0';
  const params = [];
  if (category !== undefined && category !== null && category !== '') {
    sql += ' AND p.category = ?';
    params.push(category === CATEGORY_NOTE ? CATEGORY_NOTE : CATEGORY_ARTICLE);
  }
  if (tag) {
    sql += ` AND p.id IN (SELECT pt2.post_id FROM post_tags pt2 JOIN tags t2 ON t2.id = pt2.tag_id WHERE t2.name = ?)`;
    params.push(tag);
  }
  if (search) {
    sql += ` AND (p.title LIKE ? ESCAPE '\\' OR p.excerpt LIKE ? ESCAPE '\\' OR p.content LIKE ? ESCAPE '\\')`;
    const pattern = '%' + escapeLike(search) + '%';
    params.push(pattern, pattern, pattern);
  }
  const result = await db.exec(sql, params);
  return result.length > 0 ? result[0].values[0][0] : 0;
}

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, (m) => '\\' + m);
}

function escapeXml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function toRfc822(dateStr) {
  const d = new Date(dateStr);
  return isNaN(d.getTime()) ? new Date().toUTCString() : d.toUTCString();
}

// GET / - Homepage (latest 12 posts + preview, no pagination)
router.get('/', async (req, res) => {
  try {
    const limit = 12;
    const cacheKey = 'homepage:1';

    let data = cache.get(cacheKey);
    if (!data) {
      const [posts, total, stats, hotPosts, latestNotes] = await Promise.all([
        fetchPublishedPosts({ limit, offset: 0, category: CATEGORY_ARTICLE }),
        countPublished({ category: CATEGORY_ARTICLE }),
        fetchSiteStats(),
        fetchHotPosts(3),
        fetchPublishedPosts({ limit: 3, category: CATEGORY_NOTE })
      ]);
      data = { posts, total, stats, hotPosts, latestNotes };
      cache.set(cacheKey, data);
    }

    res.render('index', {
      title: `${config.site.name} · ${config.site.tagline}`,
      posts: data.posts,
      postCount: data.total,
      stats: data.stats,
      hotPosts: data.hotPosts,
      latestNotes: data.latestNotes,
      hasMore: data.total > limit,
      blueprint: config.features.blueprint,
      nMark: config.features.nMark
    });
  } catch (err) {
    console.error('Homepage error:', err);
    res.status(500).send('Server error');
  }
});

// GET /posts - Full archive (all published posts, scrollable list)
router.get('/posts', async (req, res) => {
  try {
    const category = req.query.category;
    if (category !== undefined && category !== '' && !['article', 'note'].includes(String(category))) {
      return res.status(400).send('Invalid category');
    }
    const filtered = category !== undefined && category !== null && category !== '';
    const cacheKey = filtered ? `posts:${normalizeCategory(category)}:all` : 'posts:all';

    let posts = cache.get(cacheKey);
    if (!posts) {
      posts = await fetchPublishedPosts({ category });
      cache.set(cacheKey, posts);
    }

    const stats = await fetchSiteStats();

    res.render('posts', {
      title: filtered ? `${normalizeCategory(category) === CATEGORY_NOTE ? '杂谈 · Notes' : '技术文章 · Articles'} — ${config.site.name}` : `全部图纸 · All Posts — ${config.site.name}`,
      posts,
      postCount: posts.length,
      category,
      stats,
      blueprint: config.features.blueprint,
      nMark: config.features.nMark
    });
  } catch (err) {
    console.error('Posts page error:', err);
    res.status(500).send('Server error');
  }
});

function setPrivateHeaders(res) {
  res.set('Cache-Control', 'no-store');
  res.set('Pragma', 'no-cache');
  res.set('Referrer-Policy', 'no-referrer');
  res.set('X-Robots-Tag', 'noindex, nofollow');
}

function renderLocked(res, { postId, error = null, universalEnabled = false, status = 403 }) {
  res.locals.csrfToken = generateToken(res.req);
  return res.status(status).render('private-locked', {
    title: '私密图纸 · Private Drawing',
    postId,
    error,
    universalEnabled,
    blueprint: config.features.blueprint,
    nMark: config.features.nMark,
    noSplash: true,
    headExtra: '<meta name="robots" content="noindex, nofollow">'
  });
}

function renderShareInvalid(res) {
  return res.status(404).render('share-invalid', {
    title: '分享链接无效 · Invalid Share Link',
    blueprint: config.features.blueprint,
    nMark: config.features.nMark,
    noSplash: true,
    headExtra: '<meta name="robots" content="noindex, nofollow">'
  });
}

const ROUTE_KIND = { post: 'article', notes: 'note', private: 'private' };

// GET /post/:id (technical articles), /notes/:id (casual notes),
// /private/:id (private articles). Type mismatches redirect to the canonical
// route; private responses always carry no-store / no-referrer / noindex.
async function renderPostDetail(req, res, routeKey) {
  try {
    const result = await db.exec('SELECT * FROM posts WHERE id = ? AND published = 1 AND deleted_at IS NULL', [req.params.id]);

    if (result.length === 0 || result[0].values.length === 0) {
      return res.status(404).render('404', {
        title: config.errors['404'].title,
        blueprint: config.features.blueprint,
        nMark: config.features.nMark
      });
    }

    const row = result[0].values[0];
    const postId = row[0];
    const isPrivate = Number(row[14] || 0) === 1;
    const category = row[13] !== undefined ? row[13] : CATEGORY_ARTICLE;
    const kind = isPrivate ? 'private' : (category === CATEGORY_NOTE ? 'note' : 'article');
    const canonicalPath = postPath({ id: postId, category, is_private: isPrivate });

    if (kind !== ROUTE_KIND[routeKey]) {
      if (isPrivate) setPrivateHeaders(res);
      return res.redirect(302, canonicalPath);
    }

    if (isPrivate) setPrivateHeaders(res);

    if (isPrivate && !privateAccess.refreshArticleAccess(req, postId)) {
      const universalEnabled = await privateShares.hasUniversalPassword();
      return renderLocked(res, { postId, universalEnabled });
    }

    const tagsResult = await db.exec(
      'SELECT t.name FROM tags t JOIN post_tags pt ON t.id = pt.tag_id WHERE pt.post_id = ?',
      [row[0]]
    );
    const tags = tagsResult.length > 0 ? tagsResult[0].values.map((t) => t[0]) : [];

    // Reading time (avg chars/min from config)
    const wordCount = row[4] ? row[4].length : 0;
    const readTime = Math.max(1, Math.ceil(wordCount / (config.site.readingTimeCharsPerMinute || 200)));

    // View counter (debounced, batched — not a full-file write per view)
    viewCounter.increment(postId);

    // Previous / next navigation stays within the same content category and
    // never points at private posts. Private posts hide navigation entirely.
    let prevPost = null;
    let nextPost = null;
    if (!isPrivate) {
      const prevResult = await db.exec(
        `SELECT id, title FROM posts
         WHERE published = 1 AND deleted_at IS NULL AND is_private = 0 AND category = ?
           AND (created_at < ? OR (created_at = ? AND id < ?))
         ORDER BY created_at DESC, id DESC LIMIT 1`,
        [category, row[8], row[8], postId]
      );
      const nextResult = await db.exec(
        `SELECT id, title FROM posts
         WHERE published = 1 AND deleted_at IS NULL AND is_private = 0 AND category = ?
           AND (created_at > ? OR (created_at = ? AND id > ?))
         ORDER BY created_at ASC, id ASC LIMIT 1`,
        [category, row[8], row[8], postId]
      );
      prevPost = prevResult.length > 0
        ? { id: prevResult[0].values[0][0], title: prevResult[0].values[0][1], category }
        : null;
      nextPost = nextResult.length > 0
        ? { id: nextResult[0].values[0][0], title: nextResult[0].values[0][1], category }
        : null;
    }

    res.render('post', {
      title: row[1],
      post: {
        id: row[0],
        title: row[1],
        title_en: row[2],
        slug: row[3],
        content: row[4],
        excerpt: row[5],
        cover_image: row[6],
        created_at: row[8],
        updated_at: row[9],
        view_count: row[10] !== undefined ? row[10] : 0,
        category,
        is_private: isPrivate ? 1 : 0,
        tags
      },
      isPrivate,
      readTime,
      prevPost,
      nextPost,
      blueprint: config.features.blueprint,
      nMark: config.features.nMark
    });
  } catch (err) {
    console.error('Post page error:', err);
    res.status(500).send('Server error');
  }
}

// GET /post/:id - Technical articles (legacy URLs for notes/private redirect)
router.get('/post/:id', (req, res) => renderPostDetail(req, res, 'post'));

// GET /notes/:id - Casual notes
router.get('/notes/:id', (req, res) => renderPostDetail(req, res, 'notes'));

// GET /private/:id - Private articles (locked until session unlock)
router.get('/private/:id', (req, res) => renderPostDetail(req, res, 'private'));

// GET /s/:code?token=... - Redeem a private share link
router.get('/s/:code', async (req, res) => {
  setPrivateHeaders(res);
  try {
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    const result = await privateShares.redeemShare({
      code: req.params.code,
      token,
      isUnlocked: (postId) => privateAccess.isArticleUnlocked(req, postId)
    });
    if (!result.ok) return renderShareInvalid(res);
    if (result.charged) privateAccess.grantPostUnlock(req, result.postId);
    return res.redirect(303, '/private/' + result.postId);
  } catch (err) {
    console.error('Share redeem error:', err);
    return renderShareInvalid(res);
  }
});

// POST /private/unlock - Unlock private articles with the universal password
router.post('/private/unlock', (req, res, next) => {
  setPrivateHeaders(res);
  next();
}, unlockLimiter, csrfProtect, async (req, res) => {
  try {
    const postId = parseInt(req.body.postId, 10);
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    if (!Number.isInteger(postId) || postId <= 0) {
      return res.status(404).render('404', {
        title: config.errors['404'].title,
        blueprint: config.features.blueprint,
        nMark: config.features.nMark
      });
    }
    const exists = await db.exec(
      'SELECT id FROM posts WHERE id = ? AND published = 1 AND is_private = 1 AND deleted_at IS NULL',
      [postId]
    );
    if (!exists.length || !exists[0].values.length) {
      return res.status(404).render('404', {
        title: config.errors['404'].title,
        blueprint: config.features.blueprint,
        nMark: config.features.nMark
      });
    }

    const ok = await privateShares.verifyUniversalPassword(password);
    if (!ok) {
      const universalEnabled = await privateShares.hasUniversalPassword();
      return renderLocked(res, {
        postId,
        error: '密码错误或未启用通用密码 · Invalid password',
        universalEnabled
      });
    }

    privateAccess.grantMasterUnlock(req);
    return res.redirect(303, '/private/' + postId);
  } catch (err) {
    console.error('Private unlock error:', err);
    res.status(500).send('Server error');
  }
});

// GET /notes - Casual notes (a lightweight card list, not the drawing drum)
router.get('/notes', async (req, res) => {
  try {
    const cacheKey = 'notes:all';
    let notes = cache.get(cacheKey);
    if (!notes) {
      notes = await fetchPublishedPosts({ category: CATEGORY_NOTE });
      cache.set(cacheKey, notes);
    }
    const total = await countPublished({ category: CATEGORY_NOTE });
    res.render('notes', {
      title: `杂谈 · Notes — ${config.site.name}`,
      notes,
      postCount: total,
      blueprint: config.features.blueprint,
      nMark: config.features.nMark,
      noSplash: true
    });
  } catch (err) {
    console.error('Notes page error:', err);
    res.status(500).send('Server error');
  }
});

// GET /tags - Tag index with post counts
router.get('/tags', async (req, res) => {
  try {
    let tags = cache.get('tags:all');
    if (!tags) {
      const result = await db.exec(
        `SELECT t.name, COUNT(pt.post_id) as post_count
         FROM tags t
         LEFT JOIN post_tags pt ON t.id = pt.tag_id
         LEFT JOIN posts p ON pt.post_id = p.id AND p.published = 1 AND p.deleted_at IS NULL AND p.is_private = 0
         WHERE p.id IS NOT NULL
         GROUP BY t.id
         ORDER BY post_count DESC, t.name`
      );
      tags = result.length > 0 ? result[0].values.map((row) => ({ name: row[0], post_count: row[1] })) : [];
      cache.set('tags:all', tags);
    }
    res.render('tags', {
      title: `标签 · Tags — ${config.site.name}`,
      tags,
      blueprint: config.features.blueprint,
      nMark: config.features.nMark,
      noSplash: true
    });
  } catch (err) {
    console.error('Tags page error:', err);
    res.status(500).send('Server error');
  }
});

// GET /tag/:name - Posts for a tag
router.get('/tag/:name', async (req, res) => {
  try {
    // Express already decodes the route param once; do not decode again.
    const name = req.params.name;
    const [posts, total] = await Promise.all([
      fetchPublishedPosts({ tag: name, limit: 100 }),
      countPublished({ tag: name })
    ]);
    res.render('search', {
      title: `#${name} — ${config.site.name}`,
      heading: `标签 · Tag: #${name}`,
      query: name,
      mode: 'tag',
      posts,
      total,
      blueprint: config.features.blueprint,
      nMark: config.features.nMark,
      noSplash: true
    });
  } catch (err) {
    console.error('Tag page error:', err);
    res.status(500).send('Server error');
  }
});

// GET /search - Full-text-ish search across published posts
router.get('/search', async (req, res) => {
  try {
    const query = String(req.query.q || '').trim();
    if (!query) {
      return res.render('search', {
        title: `搜索 · Search — ${config.site.name}`,
        heading: '搜索 · SEARCH',
        query: '',
        mode: 'search',
        posts: [],
        total: 0,
        blueprint: config.features.blueprint,
        nMark: config.features.nMark,
        noSplash: true
      });
    }
    const [posts, total] = await Promise.all([
      fetchPublishedPosts({ search: query, limit: 50 }),
      countPublished({ search: query })
    ]);
    res.render('search', {
      title: `搜索 "${query}" — ${config.site.name}`,
      heading: `搜索 · Search: "${query}"`,
      query,
      mode: 'search',
      posts,
      total,
      blueprint: config.features.blueprint,
      nMark: config.features.nMark,
      noSplash: true
    });
  } catch (err) {
    console.error('Search error:', err);
    res.status(500).send('Server error');
  }
});

// GET /random - Jump to a random published post (fun way to rediscover content)
router.get('/random', async (req, res) => {
  try {
    const category = req.query.type;
    if (category !== undefined && category !== CATEGORY_ARTICLE && category !== CATEGORY_NOTE) {
      return res.status(400).send('Invalid category');
    }
    const result = await db.exec(
      `SELECT id, category FROM posts WHERE published = 1 AND deleted_at IS NULL AND is_private = 0
       ${category ? 'AND category = ?' : ''} ORDER BY RANDOM() LIMIT 1`,
      category ? [category] : []
    );
    if (result.length === 0 || result[0].values.length === 0) {
      return res.redirect('/');
    }
    const [postId, postCategory] = result[0].values[0];
    res.redirect(postPath({ id: postId, category: postCategory }));
  } catch (err) {
    console.error('Random post error:', err);
    res.redirect('/');
  }
});

// GET /feed.xml - RSS 2.0 feed
router.get('/feed.xml', async (req, res) => {
  try {
    const BASE_URL = res.locals.baseUrl;
    const posts = await fetchPublishedPosts({ limit: 20 });
    const items = posts.map((post) => {
      const description = (post.excerpt || (post.title + ' — ' + (post.title_en || ''))).slice(0, 500);
      const categoryTag = post.category === CATEGORY_NOTE ? '\n    <category>杂谈</category>' : '';
      const path = postPath(post);
      return `
  <item>
    <title>${escapeXml(post.title)}</title>
    <link>${BASE_URL}${path}</link>
    <guid isPermaLink="true">${BASE_URL}${path}</guid>
    <pubDate>${toRfc822(post.created_at)}</pubDate>
    <description>${escapeXml(description)}</description>${categoryTag}
  </item>`;
    }).join('');

    const feed = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>${escapeXml(config.site.name)}</title>
    <link>${BASE_URL}</link>
    <description>${escapeXml(config.site.description || config.site.tagline || '')}</description>
    <atom:link href="${BASE_URL}/feed.xml" rel="self" type="application/rss+xml"/>
    <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>
    ${items}
  </channel>
</rss>`;

    res.type('application/rss+xml; charset=utf-8').send(feed);
  } catch (err) {
    console.error('Feed error:', err);
    res.status(500).send('Server error');
  }
});

// GET /api - API info page
router.get('/api', (req, res) => {
  res.render('api-info', {
    title: config.api.pageTitle,
    blueprint: config.features.blueprint,
    nMark: config.features.nMark,
    noSplash: true
  });
});

module.exports = router;
