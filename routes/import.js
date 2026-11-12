'use strict';
const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const config = require('../config/loader');
const { requireAuth, requireAuthView } = require('../middleware/auth');
const { csrfProtect } = require('../middleware/csrf');
const importService = require('../services/import');
const statsService = require('../services/stats');

const OBSIDIAN_DIR = path.join(__dirname, '..', config.import.obsidianDir || '经验');

// All non-safe methods require a valid CSRF token.
router.use(csrfProtect);

// GET /admin/import - Import page
router.get('/import', requireAuthView, (req, res) => {
  res.render('admin-import', {
    title: 'Import from Obsidian',
    username: req.session.username,
    blueprint: true,
    nMark: true,
    noSplash: true
  });
});

// POST /admin/import/directory - Scan the configured notes directory
router.post('/import/directory', requireAuth, async (req, res) => {
  try {
    if (!fs.existsSync(OBSIDIAN_DIR)) {
      return res.json({
        success: false,
        imported: 0,
        updated: 0,
        failed: 0,
        details: {
          imported: [],
          updated: [],
          failed: [{ error: `${config.import.obsidianDirLabel || '经验/'} 目录不存在` }]
        }
      });
    }

    const files = fs.readdirSync(OBSIDIAN_DIR)
      .filter((f) => f.endsWith(importService.MD_EXT))
      .sort();

    if (files.length === 0) {
      return res.json({
        success: true,
        imported: 0,
        updated: 0,
        failed: 0,
        details: { imported: [], updated: [], failed: [] }
      });
    }

    const payload = [];
    const failed = [];
    for (const filename of files) {
      const sanitized = path.basename(filename);
      if (sanitized !== filename) {
        failed.push({ filename, error: 'Invalid filename: path traversal detected' });
        continue;
      }
      const filePath = path.join(OBSIDIAN_DIR, sanitized);
      if (!filePath.startsWith(OBSIDIAN_DIR)) {
        failed.push({ filename, error: 'Path traversal detected' });
        continue;
      }
      payload.push({ filename: sanitized, content: fs.readFileSync(filePath, 'utf-8') });
    }

    if (payload.length === 0) {
      return res.json({
        success: true,
        imported: 0,
        updated: 0,
        failed: failed.length,
        details: { imported: [], updated: [], failed }
      });
    }

    const result = await importService.importFiles(payload);
    result.failed += failed.length;
    result.details.failed.push(...failed);
    res.json(result);
  } catch (err) {
    console.error('Directory import failed:', err);
    res.status(500).json({ error: 'Directory import failed' });
  }
});

// POST /admin/import - Process files already parsed by the browser
router.post('/import', requireAuth, async (req, res) => {
  try {
    const { files } = req.body;
    const result = await importService.importFiles(files);
    res.json(result);
  } catch (err) {
    if (err.code === 'VALIDATION') return res.status(400).json({ error: err.message });
    console.error('Import failed:', err);
    res.status(500).json({ error: 'Import failed' });
  }
});

// GET /api/import/status - Import statistics
router.get('/import/status', requireAuth, async (req, res) => {
  try {
    const stats = await statsService.getSiteStats();
    res.json({
      total: stats.postCount + stats.draftCount,
      published: stats.postCount,
      drafts: stats.draftCount
    });
  } catch (err) {
    console.error('Import status error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
