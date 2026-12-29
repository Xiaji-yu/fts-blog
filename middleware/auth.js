const bcrypt = require('bcrypt');

// Middleware to check if user is authenticated
function requireAuth(req, res, next) {
  if (req.session && req.session.userId) {
    return next();
  }
  res.status(401).json({ error: 'Unauthorized' });
}

// Middleware to render admin pages with auth check
function requireAuthView(req, res, next) {
  if (req.session && req.session.userId) {
    return next();
  }
  res.redirect('/admin/login');
}

// API/JSON superadmin guard: missing login -> 401, wrong role -> 403.
function requireSuperadmin(req, res, next) {
  if (!req.session || !req.session.userId) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  if (req.session.role !== 'superadmin') {
    return res.status(403).json({ error: 'Superadmin access required' });
  }
  next();
}

// HTML admin page superadmin guard.
function requireSuperadminView(req, res, next) {
  if (!req.session || !req.session.userId) {
    return res.redirect('/admin/login');
  }
  if (req.session.role !== 'superadmin') {
    return res.status(403).send('Forbidden · Superadmin access required');
  }
  next();
}

module.exports = { requireAuth, requireAuthView, requireSuperadmin, requireSuperadminView };
