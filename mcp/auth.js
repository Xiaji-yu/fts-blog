'use strict';
/**
 * Bearer-token authentication for the MCP endpoint.
 *
 * Network access control is deliberately NOT implemented here: Nginx owns
 * allow/deny and the listener only binds to 127.0.0.1. The application's job is
 * token verification, rate limiting, and audit context.
 */
const crypto = require('crypto');
const tokens = require('./tokens');
const rateLimit = require('./rateLimit');

function normalizeIp(ip) {
  if (!ip) return null;
  return String(ip).replace(/^::ffff:/, '');
}

function requestId(req) {
  const supplied = req.headers['x-request-id'];
  if (typeof supplied === 'string' && /^[A-Za-z0-9._:-]{1,100}$/.test(supplied)) {
    return supplied;
  }
  return crypto.randomUUID();
}

function unauthorized(res, message = 'Unauthorized', id = null) {
  res.setHeader('WWW-Authenticate', 'Bearer');
  return res.status(401).json({
    jsonrpc: '2.0',
    id: id === undefined ? null : id,
    error: { code: -32001, message }
  });
}

function bearerAuth(req, res, next) {
  const bodyId = req.body && req.body.id !== undefined ? req.body.id : null;
  const header = req.headers.authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) return unauthorized(res, 'Unauthorized', bodyId);

  const record = tokens.verifyToken(match[1].trim());
  if (!record) {
    // Throttle failed guesses by source IP as well; valid requests are
    // limited per token below.
    const ip = normalizeIp(req.ip || req.socket?.remoteAddress) || 'unknown';
    const failed = rateLimit.allow('authfail:' + ip);
    if (!failed.allowed) {
      res.setHeader('Retry-After', String(failed.retryAfterSeconds));
      return res.status(429).json({
        jsonrpc: '2.0',
        id: bodyId,
        error: { code: -32002, message: 'Too many failed attempts.' }
      });
    }
    return unauthorized(res, 'Unauthorized', bodyId);
  }

  const limit = rateLimit.allow(record.id);
  if (!limit.allowed) {
    res.setHeader('Retry-After', String(limit.retryAfterSeconds));
    return res.status(429).json({
      jsonrpc: '2.0',
      id: bodyId,
      error: { code: -32002, message: 'Too many requests, please slow down.' }
    });
  }

  req.mcpToken = record;
  req.mcpTokenId = record.id;
  req.mcpReadonly = Boolean(record.readonly);
  req.mcpIp = normalizeIp(req.ip || req.socket?.remoteAddress);
  req.mcpViaProxy = Boolean(req.headers['x-forwarded-for']);
  req.mcpRequestId = requestId(req);
  res.setHeader('X-Request-Id', req.mcpRequestId);
  next();
}

module.exports = { bearerAuth, normalizeIp, requestId };
