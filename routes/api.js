'use strict';
const express = require('express');
const router = express.Router();
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const config = require('../config/loader');
const db = require('../database/db');
const { requireAuth } = require('../middleware/auth');
const { generateToken, csrfProtect } = require('../middleware/csrf');
const { loginLimiter, apiLimiter } = require('../middleware/rateLimit');
const postsService = require('../services/posts');
const uploadsService = require('../services/uploads');

const UPLOAD_DIR = uploadsService.UPLOAD_DIR;

// Configure multer for image uploads.
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + crypto.randomBytes(8).toString('hex');
    cb(null, uniqueSuffix + path.extname(file.originalname).toLowerCase());
  }
});

const upload = multer({
  storage,
  fileFilter: (req, file, cb) => {
    const extname = uploadsService.EXT_REGEX.test(path.extname(file.originalname).toLowerCase());
    const mimetype = uploadsService.MIME_REGEX.test(file.mimetype.toLowerCase());
    if (extname && mimetype) return cb(null, true);
    cb(new Error('Only image files are allowed'));
  },
  limits: { fileSize: (config.upload.maxFileSizeMB || 5) * 1024 * 1024 }
});

// Rate limit the whole API generously, then protect mutations with CSRF.
router.use(apiLimiter);

// ===== AUTH ROUTES =====

// POST /api/auth/login (exempt from CSRF; protected by loginLimiter)
router.post('/auth/login', loginLimiter, async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password required' });
    }

    const result = await db.exec('SELECT id, password_hash, role FROM users WHERE username = ?', [username]);

    if (result.length === 0 || result[0].values.length === 0) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const [userId, passwordHash, role] = result[0].values[0];
    const valid = await bcrypt.compare(password, passwordHash);

    if (!valid) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    await new Promise((resolve, reject) => {
      req.session.regenerate((err) => (err ? reject(err) : resolve()));
    });
    req.session.userId = userId;
    req.session.username = username;
    req.session.role = role || 'admin';
    const csrfToken = generateToken(req);

    res.json({ message: 'Login successful', user: { id: userId, username, role: req.session.role }, csrfToken });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/auth/csrf - Obtain a CSRF token for the authenticated session.
// Login already returns a token, so anonymous callers do not need to create
// (and retain) a session just to fetch one.
router.get('/auth/csrf', requireAuth, (req, res) => {
  res.json({ csrfToken: generateToken(req) });
});

// Everything below requires CSRF for non-safe methods.
router.use(csrfProtect);

// POST /api/auth/logout
router.post('/auth/logout', (req, res) => {
  req.session.destroy((err) => {
    if (err) return res.status(500).json({ error: 'Logout failed' });
    res.json({ message: 'Logout successful' });
  });
});

// ===== POST ROUTES =====

function handlePostError(res, err) {
  if (err.code === 'VALIDATION') {
    return res.status(400).json({ error: err.message });
  }
  if (/UNIQUE constraint failed/i.test(err.message || '')) {
    return res.status(409).json({ error: 'Slug 已存在 · A post with this slug already exists' });
  }
  console.error('Post error:', err);
  return res.status(500).json({ error: 'Server error' });
}

// GET /api/posts/deleted - List soft-deleted posts (admin)
router.get('/posts/deleted', requireAuth, async (req, res) => {
  try {
    const data = await postsService.listDeleted({
      page: req.query.page,
      limit: req.query.limit
    });
    res.json(data);
  } catch (err) {
    console.error('List deleted posts error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/posts/id/:id - Get single post by ID (admin)
router.get('/posts/id/:id', requireAuth, async (req, res) => {
  try {
    const post = await postsService.getById(req.params.id, {
      includeDeleted: req.query.includeDeleted === '1'
    });
    if (!post) return res.status(404).json({ error: 'Post not found' });
    res.json(post);
  } catch (err) {
    console.error('Get post by id error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/posts/:id/restore - Restore a soft-deleted post (admin)
router.post('/posts/:id/restore', requireAuth, async (req, res) => {
  try {
    const result = await postsService.restorePost(req.params.id);
    if (!result.ok) {
      if (result.reason === 'slug-conflict') {
        return res.status(409).json({ error: 'Slug 已被占用 · The original slug is already in use' });
      }
      return res.status(404).json({ error: 'Post not found' });
    }
    res.json({ message: 'Post restored' });
  } catch (err) {
    handlePostError(res, err);
  }
});

// DELETE /api/posts/:id/purge - Permanently delete a soft-deleted post (admin)
router.delete('/posts/:id/purge', requireAuth, async (req, res) => {
  try {
    const purged = await postsService.purgePost(req.params.id);
    if (!purged) return res.status(404).json({ error: 'Post not found' });
    res.json({ message: 'Post permanently deleted' });
  } catch (err) {
    handlePostError(res, err);
  }
});

// GET /api/posts - List all published posts (paginated)
router.get('/posts', async (req, res) => {
  try {
    const data = await postsService.listPublished({
      page: req.query.page,
      limit: req.query.limit || config.pagination.defaultLimit,
      category: req.query.category
    });
    res.json(data);
  } catch (err) {
    console.error('List posts error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/posts/:slug - Get single post by slug
router.get('/posts/:slug', async (req, res) => {
  try {
    const post = await postsService.getPublishedBySlug(req.params.slug);
    if (!post) return res.status(404).json({ error: 'Post not found' });
    res.json(post);
  } catch (err) {
    console.error('Get post error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/posts - Create new post (admin)
router.post('/posts', requireAuth, async (req, res) => {
  try {
    const id = await postsService.createPost(req.body);
    res.status(201).json({ message: 'Post created', id });
  } catch (err) {
    handlePostError(res, err);
  }
});

// PUT /api/posts/:id - Update post (admin)
router.put('/posts/:id', requireAuth, async (req, res) => {
  try {
    const postId = await postsService.updatePost(req.params.id, req.body);
    if (!postId) return res.status(404).json({ error: 'Post not found' });
    res.json({ message: 'Post updated' });
  } catch (err) {
    handlePostError(res, err);
  }
});

// DELETE /api/posts/:id - Move post to the recycle bin (admin)
router.delete('/posts/:id', requireAuth, async (req, res) => {
  try {
    const deleted = await postsService.softDeletePost(req.params.id, req.session.username || 'admin');
    if (!deleted) return res.status(404).json({ error: 'Post not found' });
    res.json({ message: 'Post moved to recycle bin' });
  } catch (err) {
    handlePostError(res, err);
  }
});

// ===== TAG ROUTES =====

// GET /api/tags - List all tags (published posts only, with counts)
router.get('/tags', async (req, res) => {
  try {
    res.json({ tags: await postsService.listTags() });
  } catch (err) {
    console.error('List tags error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/tags - Create tag (admin)
router.post('/tags', requireAuth, async (req, res) => {
  try {
    await postsService.createTag(req.body.name);
    res.status(201).json({ message: 'Tag created' });
  } catch (err) {
    if (err.code === 'VALIDATION') return res.status(400).json({ error: err.message });
    console.error('Create tag error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ===== UPLOAD ROUTES =====

// POST /api/upload - Upload image (admin)
router.post('/upload', requireAuth, upload.single('image'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No file uploaded' });
  }
  if (!uploadsService.verifyImageFile(req.file.path)) {
    try {
      fs.unlinkSync(req.file.path);
    } catch (err) {
      console.error('Failed to remove invalid upload:', err.message);
    }
    return res.status(400).json({ error: 'File content is not a valid image' });
  }
  res.json({
    message: 'File uploaded successfully',
    filename: req.file.filename,
    path: '/uploads/' + req.file.filename
  });
});

// GET /api/uploads - List uploaded images (admin)
router.get('/uploads', requireAuth, (req, res) => {
  try {
    res.json({ uploads: uploadsService.listUploads() });
  } catch (err) {
    console.error('List uploads error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/uploads/:filename - Delete an uploaded image (admin)
router.delete('/uploads/:filename', requireAuth, (req, res) => {
  try {
    const deleted = uploadsService.deleteUpload(req.params.filename);
    if (!deleted) return res.status(404).json({ error: 'File not found' });
    res.json({ message: 'File deleted', filename: req.params.filename });
  } catch (err) {
    if (err.code === 'VALIDATION') return res.status(400).json({ error: err.message });
    console.error('Delete upload error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ===== PASSWORD CHANGE =====

// PUT /api/auth/password - Change password (admin)
router.put('/auth/password', requireAuth, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'Current password and new password are required' });
    }

    if (newPassword.length < (config.auth.minPasswordLength || 6)) {
      return res.status(400).json({ error: 'New password must be at least ' + (config.auth.minPasswordLength || 6) + ' characters' });
    }

    const result = await db.exec('SELECT password_hash FROM users WHERE id = ?', [req.session.userId]);

    if (result.length === 0 || result[0].values.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    const [currentHash] = result[0].values[0];
    const valid = await bcrypt.compare(currentPassword, currentHash);

    if (!valid) {
      return res.status(401).json({ error: 'Current password is incorrect' });
    }

    const newHash = await bcrypt.hash(newPassword, config.auth.bcryptRounds || 10);
    await db.run('UPDATE users SET password_hash = ? WHERE id = ?', [newHash, req.session.userId]);

    res.json({ message: 'Password updated successfully' });
  } catch (err) {
    console.error('Change password error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
