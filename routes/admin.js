'use strict';
const express = require('express');
const router = express.Router();
const bcrypt = require('bcrypt');
const config = require('../config/loader');
const db = require('../database/db');
const { requireAuth, requireAuthView, requireSuperadminView } = require('../middleware/auth');
const { generateToken, attachCsrf, csrfProtect } = require('../middleware/csrf');
const { loginLimiter } = require('../middleware/rateLimit');
const postsService = require('../services/posts');
const privateShares = require('../services/privateShares');
const mcpRuntime = require('../mcp/runtime');
const mcpTokens = require('../mcp/tokens');
const mcpAudit = require('../mcp/audit');

// Only authenticated admin pages and the login page need a CSRF token.
// Anonymous probes of /admin/* must not allocate persistent sessions.
router.use((req, res, next) => {
  if ((req.session && req.session.userId) || req.path === '/login') {
    return attachCsrf(req, res, next);
  }
  next();
});

// Decode HTML entities back to raw text
function decodeHtmlEntities(text) {
  if (!text) return text;
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

// GET /admin/login
router.get('/login', (req, res) => {
  if (req.session && req.session.userId) {
    return res.redirect('/admin');
  }
  res.render('admin-login', {
    title: config.admin.loginTitle || 'Admin Login',
    blueprint: config.features.blueprint,
    nMark: config.features.nMark,
    noSplash: true
  });
});

// POST /admin/login (exempt from CSRF; protected by loginLimiter)
router.post('/login', loginLimiter, async (req, res) => {
  try {
    const { username, password } = req.body;
    const renderError = (error) => res.render('admin-login', {
      title: config.admin.loginTitle || 'Admin Login',
      error,
      blueprint: config.features.blueprint,
      nMark: config.features.nMark,
      noSplash: true
    });

    if (!username || !password) {
      return renderError('Username and password required');
    }

    const result = await db.exec('SELECT id, password_hash, role FROM users WHERE username = ?', [username]);

    if (result.length === 0 || result[0].values.length === 0) {
      return renderError('Invalid credentials');
    }

    const [userId, passwordHash, role] = result[0].values[0];
    const valid = await bcrypt.compare(password, passwordHash);

    if (!valid) {
      return renderError('Invalid credentials');
    }

    // Regenerate the session and rotate the CSRF token on successful login
    // (defeats session fixation).
    await new Promise((resolve, reject) => {
      req.session.regenerate((err) => (err ? reject(err) : resolve()));
    });
    req.session.userId = userId;
    req.session.username = username;
    req.session.role = role || 'admin';
    generateToken(req);

    res.redirect('/admin');
  } catch (err) {
    console.error('Admin login error:', err);
    res.render('admin-login', {
      title: config.admin.loginTitle || 'Admin Login',
      error: 'Server error',
      blueprint: config.features.blueprint,
      nMark: config.features.nMark,
      noSplash: true
    });
  }
});

// Everything below requires a valid CSRF token for non-safe methods.
router.use(csrfProtect);

function publicMcpUrl(req) {
  if (config.site && config.site.url) {
    return String(config.site.url).replace(/\/+$/, '') + '/mcp';
  }
  return `${req.protocol}://${req.get('host')}/mcp`;
}

// GET /admin - Dashboard
router.get('/', requireAuthView, async (req, res) => {
  try {
    const posts = await postsService.listSummaries();
    const deleted = await postsService.listDeleted({ limit: 1 });

    res.render('admin-dashboard', {
      title: config.admin.dashboardTitle || 'Admin Dashboard',
      posts,
      trashCount: deleted.total,
      username: req.session.username,
      role: req.session.role || 'admin',
      blueprint: config.features.blueprint,
      nMark: config.features.nMark,
      noSplash: true
    });
  } catch (err) {
    console.error('Dashboard error:', err);
    res.status(500).send('Server error');
  }
});

// GET /admin/mcp - MCP configuration page (superadmin only)
router.get('/mcp', requireSuperadminView, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const newToken = req.session.mcpNewToken || null;
  delete req.session.mcpNewToken;
  const mcpConfig = mcpRuntime.getConfig();
  const status = mcpRuntime.getStatus();
  const publicUrl = publicMcpUrl(req);
  const placeholder = 'ftsb_xxxxxxxx_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';

  res.render('admin-mcp', {
    title: 'MCP 配置 · MCP Settings',
    status,
    mcpConfig,
    tokens: mcpTokens.listTokens(),
    auditRows: mcpAudit.recent({ limit: mcpConfig.audit.pageSize, days: 7 }),
    newToken,
    publicUrl,
    placeholder,
    snippets: {
      opencode: JSON.stringify({
        $schema: 'https://opencode.ai/config.json',
        mcp: {
          servers: {
            ftsb: {
              type: 'remote',
              url: publicUrl,
              oauth: false,
              headers: { Authorization: 'Bearer ' + (newToken ? newToken.token : placeholder) }
            }
          }
        }
      }, null, 2),
      cursor: JSON.stringify({
        mcpServers: {
          ftsb: {
            url: publicUrl,
            headers: { Authorization: 'Bearer ' + (newToken ? newToken.token : placeholder) }
          }
        }
      }, null, 2),
      claude: `npx -y mcp-remote ${publicUrl} --header "Authorization: Bearer ${newToken ? newToken.token : placeholder}"`
    },
    message: req.query.ok || null,
    error: req.query.error || null,
    username: req.session.username,
    blueprint: config.features.blueprint,
    nMark: config.features.nMark,
    noSplash: true
  });
});

// POST /admin/mcp/settings - Toggle MCP / change port and rate limit
router.post('/mcp/settings', requireSuperadminView, async (req, res) => {
  try {
    const enabled = req.body.enabled === 'on' || req.body.enabled === 'true';
    if (enabled && !mcpTokens.hasActiveTokens()) {
      throw new Error('请先在下方生成至少一个 token，再启用 MCP');
    }
    const port = parseInt(req.body.port, 10);
    await mcpRuntime.update({
      enabled,
      port,
      rateLimit: {
        max: parseInt(req.body.rateMax, 10),
        burst: parseInt(req.body.rateBurst, 10)
      }
    });
    res.redirect('/admin/mcp?ok=' + encodeURIComponent('配置已保存 · Settings saved'));
  } catch (err) {
    res.redirect('/admin/mcp?error=' + encodeURIComponent(err.message));
  }
});

// POST /admin/mcp/tokens - Create a token (plaintext shown once)
router.post('/mcp/tokens', requireSuperadminView, (req, res) => {
  try {
    const fallbackName = 'client-' + new Date().toISOString().slice(0, 10);
    const created = mcpTokens.createToken({
      name: String(req.body.name || '').trim() || fallbackName,
      readonly: req.body.readonly === 'on' || req.body.readonly === 'true'
    });
    req.session.mcpNewToken = {
      token: created.token,
      name: created.record.name,
      readonly: created.record.readonly
    };
    res.redirect('/admin/mcp');
  } catch (err) {
    res.redirect('/admin/mcp?error=' + encodeURIComponent(err.message));
  }
});

// POST /admin/mcp/tokens/revoke-all - Kill switch
router.post('/mcp/tokens/revoke-all', requireSuperadminView, (req, res) => {
  const count = mcpTokens.revokeAll();
  res.redirect('/admin/mcp?ok=' + encodeURIComponent(`已吊销 ${count} 个 token`));
});

// POST /admin/mcp/tokens/:id/revoke
router.post('/mcp/tokens/:id/revoke', requireSuperadminView, (req, res) => {
  const revoked = mcpTokens.revokeToken(req.params.id);
  res.redirect('/admin/mcp?ok=' + encodeURIComponent(revoked ? 'Token 已吊销' : 'Token 不存在或已吊销'));
});

// GET /admin/trash - Soft-deleted posts
router.get('/trash', requireAuthView, async (req, res) => {
  try {
    const data = await postsService.listDeleted({
      page: req.query.page,
      limit: 50
    });
    res.render('admin-trash', {
      title: '回收站 · Recycle Bin',
      ...data,
      username: req.session.username,
      role: req.session.role || 'admin',
      blueprint: config.features.blueprint,
      nMark: config.features.nMark,
      noSplash: true,
      message: req.query.ok || null,
      error: req.query.error || null
    });
  } catch (err) {
    console.error('Trash error:', err);
    res.status(500).send('Server error');
  }
});

// POST /admin/trash/:id/restore
router.post('/trash/:id/restore', requireAuthView, async (req, res) => {
  try {
    const result = await postsService.restorePost(req.params.id);
    if (!result.ok) {
      const message = result.reason === 'slug-conflict'
        ? 'Slug 已被占用，无法恢复'
        : '文章不存在';
      return res.redirect('/admin/trash?error=' + encodeURIComponent(message));
    }
    res.redirect('/admin/trash?ok=' + encodeURIComponent('已恢复 · Restored'));
  } catch (err) {
    res.redirect('/admin/trash?error=' + encodeURIComponent(err.message));
  }
});

// POST /admin/trash/:id/purge - Permanent delete
router.post('/trash/:id/purge', requireAuthView, async (req, res) => {
  try {
    const purged = await postsService.purgePost(req.params.id);
    res.redirect('/admin/trash?ok=' + encodeURIComponent(purged ? '已彻底删除' : '文章不存在'));
  } catch (err) {
    res.redirect('/admin/trash?error=' + encodeURIComponent(err.message));
  }
});

// GET /admin/new - New post editor
router.get('/new', requireAuthView, (req, res) => {
  res.render('admin-editor', {
    title: config.admin.editor.titleNew || 'New Post',
    post: null,
    category: req.query.category === 'note' ? 'note' : 'article',
    username: req.session.username,
    blueprint: config.features.blueprint,
    nMark: config.features.nMark,
    noSplash: true
  });
});

// GET /admin/edit/:id - Edit post
router.get('/edit/:id', requireAuthView, async (req, res) => {
  try {
    const post = await postsService.getById(req.params.id);
    if (!post) {
      return res.status(404).send('Post not found');
    }

    res.render('admin-editor', {
      title: config.admin.editor.titleEdit || 'Edit Post',
      post: {
        id: post.id,
        title: post.title,
        title_en: post.title_en,
        slug: post.slug,
        content: post.content,
        excerpt: post.excerpt,
        cover_image: post.cover_image,
        published: post.published,
        is_private: post.is_private,
        category: post.category,
        tags: (post.tags || []).join(', ')
      },
      username: req.session.username,
      blueprint: config.features.blueprint,
      nMark: config.features.nMark,
      noSplash: true
    });
  } catch (err) {
    console.error('Edit post error:', err);
    res.status(500).send('Server error');
  }
});

// POST /admin/preview - Preview post (JSON API: unauthenticated gets 401, not a redirect)
router.post('/preview', requireAuth, (req, res) => {
  const body = req.body;

  let tagList = [];
  if (body.tags) {
    tagList = Array.isArray(body.tags)
      ? body.tags.map((t) => String(t).trim()).filter(Boolean)
      : String(body.tags).split(',').map((t) => String(t).trim()).filter(Boolean);
  }

  const published = body.published === 'on' || body.published === true || body.published === 'true';

  res.render('admin-preview', {
    title: (config.admin.previewTitlePrefix || 'Preview · ') + (body.title || '未命名'),
    post: {
      title: body.title || '未命名标题',
      title_en: body.title_en || '',
      slug: body.slug || '',
      content: decodeHtmlEntities(body.content) || '',
      excerpt: body.excerpt || '',
      tags: tagList,
      category: body.category,
      published,
      created_at: new Date().toISOString()
    },
    username: req.session.username,
    blueprint: config.features.blueprint,
    nMark: config.features.nMark,
    noSplash: true
  });
});

// ---------- Private share management ----------

function parseExpiresInput(value) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    const err = new Error('过期时间格式无效');
    err.code = 'VALIDATION';
    throw err;
  }
  return date.toISOString();
}

// GET /admin/posts/:id/shares - Share links for a private post
router.get('/posts/:id/shares', requireAuthView, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const post = await postsService.getById(req.params.id);
    if (!post) return res.status(404).send('Post not found');
    const list = await privateShares.listShares(post.id);
    const flash = req.session.shareLinkFlash || null;
    delete req.session.shareLinkFlash;
    res.render('admin-shares', {
      title: '分享管理 · Private Share',
      post,
      shares: list,
      shareable: Boolean(post.published && post.is_private),
      shareUrl: flash ? (res.locals.baseUrl + flash.path) : null,
      username: req.session.username,
      role: req.session.role || 'admin',
      blueprint: config.features.blueprint,
      nMark: config.features.nMark,
      noSplash: true,
      message: req.query.ok || null,
      error: req.query.error || null
    });
  } catch (err) {
    console.error('Shares page error:', err);
    res.status(500).send('Server error');
  }
});

// POST /admin/posts/:id/shares - Create a share link
router.post('/posts/:id/shares', requireAuthView, async (req, res) => {
  let target = '/admin/posts/' + encodeURIComponent(req.params.id) + '/shares';
  try {
    const post = await postsService.getById(req.params.id);
    if (!post) return res.status(404).send('Post not found');
    target = '/admin/posts/' + post.id + '/shares';
    if (!post.published || !post.is_private) {
      return res.redirect(target + '?error=' + encodeURIComponent('请先发布并设为私密文章'));
    }
    const created = await privateShares.createShare(post.id, {
      token: req.body.token,
      expiresAt: parseExpiresInput(req.body.expires_at),
      maxUses: req.body.max_uses,
      createdBy: req.session.username
    });
    req.session.shareLinkFlash = { path: created.path };
    return res.redirect(target);
  } catch (err) {
    const message = err && err.message ? err.message : '创建分享链接失败';
    return res.redirect(target + '?error=' + encodeURIComponent(message));
  }
});

// POST /admin/shares/:shareId/revoke - Revoke a share link
router.post('/shares/:shareId/revoke', requireAuthView, async (req, res) => {
  try {
    const share = await privateShares.getShareById(req.params.shareId);
    if (!share) return res.redirect('/admin?error=' + encodeURIComponent('分享链接不存在'));
    const ok = await privateShares.revokeShare(share.id);
    const target = '/admin/posts/' + share.post_id + '/shares';
    return res.redirect(target + (ok
      ? '?ok=' + encodeURIComponent('分享链接已撤销')
      : '?error=' + encodeURIComponent('分享链接已撤销或不存在')));
  } catch (err) {
    console.error('Revoke share error:', err);
    return res.redirect('/admin?error=' + encodeURIComponent('撤销失败'));
  }
});

// POST /admin/shares/:shareId/regenerate-token - Issue a new token for a share
router.post('/shares/:shareId/regenerate-token', requireAuthView, async (req, res) => {
  try {
    const share = await privateShares.getShareById(req.params.shareId);
    if (!share) return res.redirect('/admin?error=' + encodeURIComponent('分享链接不存在'));
    const target = '/admin/posts/' + share.post_id + '/shares';
    const result = await privateShares.regenerateShareToken(share.id);
    if (!result.ok) {
      const message = result.reason === 'revoked' ? '已撤销的链接不可重置口令' : '分享链接不存在';
      return res.redirect(target + '?error=' + encodeURIComponent(message));
    }
    req.session.shareLinkFlash = { path: result.path };
    return res.redirect(target);
  } catch (err) {
    console.error('Regenerate share token error:', err);
    return res.redirect('/admin?error=' + encodeURIComponent('重置口令失败'));
  }
});

// ---------- Universal private password settings (superadmin only) ----------

router.get('/settings', requireSuperadminView, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const universalEnabled = await privateShares.hasUniversalPassword();
    res.render('admin-settings', {
      title: '安全设置 · Private Access Settings',
      universalEnabled,
      message: req.query.ok || null,
      error: req.query.error || null,
      username: req.session.username,
      role: req.session.role || 'admin',
      blueprint: config.features.blueprint,
      nMark: config.features.nMark,
      noSplash: true
    });
  } catch (err) {
    console.error('Settings page error:', err);
    res.status(500).send('Server error');
  }
});

router.post('/settings/universal-password', requireSuperadminView, async (req, res) => {
  try {
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const confirm = typeof req.body.confirmPassword === 'string' ? req.body.confirmPassword : '';
    if (password !== confirm) throw new Error('两次输入的密码不一致');
    await privateShares.setUniversalPassword(password, { updatedBy: req.session.username });
    res.redirect('/admin/settings?ok=' + encodeURIComponent('通用密码已保存'));
  } catch (err) {
    res.redirect('/admin/settings?error=' + encodeURIComponent(err.message || '保存失败'));
  }
});

router.post('/settings/universal-password/clear', requireSuperadminView, async (req, res) => {
  try {
    await privateShares.clearUniversalPassword();
    res.redirect('/admin/settings?ok=' + encodeURIComponent('通用密码已关闭'));
  } catch (err) {
    res.redirect('/admin/settings?error=' + encodeURIComponent('关闭失败'));
  }
});

// POST /admin/logout
router.post('/logout', (req, res) => {
  req.session.destroy((err) => {
    res.redirect('/admin/login');
  });
});

module.exports = router;
