'use strict';
/**
 * Stateless Streamable HTTP transport for the MCP server.
 *
 * Public traffic always arrives through Nginx on the same domain (/mcp).
 * This listener binds to 127.0.0.1 only and never implements an IP allowlist:
 * network access control belongs to Nginx, authentication belongs to tokens.
 */
const express = require('express');
const config = require('../config/loader');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { bearerAuth } = require('./auth');
const { buildServer, WRITE_TOOLS } = require('./server');
const audit = require('./audit');

function jsonRpcError(res, status, code, message, id = null) {
  return res.status(status).json({
    jsonrpc: '2.0',
    id,
    error: { code, message }
  });
}

function readonlyGuard(req, res, next) {
  if (!req.mcpReadonly) return next();
  const body = req.body;
  const tool = body && body.method === 'tools/call' && body.params
    ? body.params.name
    : null;
  if (tool && WRITE_TOOLS.has(tool)) {
    audit.record({
      requestId: req.mcpRequestId,
      tokenId: req.mcpTokenId,
      tokenName: req.mcpToken && req.mcpToken.name,
      ip: req.mcpIp,
      viaProxy: req.mcpViaProxy,
      tool,
      readonly: true,
      args: body.params && body.params.arguments,
      status: 'error',
      error: 'read-only token'
    });
    return jsonRpcError(res, 403, -32003, 'This token is read-only', body.id === undefined ? null : body.id);
  }
  next();
}

function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });
  // The listener is loopback-only, so trusting one local reverse proxy hop is
  // safe and gives audit/rate-limit the real client IP when Nginx is in front.
  const hops = Number(process.env.TRUST_PROXY ?? 1);
  app.set('trust proxy', Number.isInteger(hops) && hops >= 0 ? hops : 1);

  app.use(express.json({
    limit: config.mcp.maxBodyBytes || 10 * 1024 * 1024,
    type: ['application/json', 'application/*+json']
  }));

  app.get('/healthz', (req, res) => {
    res.json({ ok: true });
  });

  app.post('/mcp', bearerAuth, readonlyGuard, async (req, res) => {
    const server = buildServer(req);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    });

    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      try {
        await transport.close();
      } catch (err) {
        // ignore transport teardown errors
      }
      try {
        await server.close();
      } catch (err) {
        // ignore server teardown errors
      }
    };
    res.on('close', close);

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error('[mcp] request failed:', err.message);
      if (!res.headersSent) {
        jsonRpcError(res, 500, -32603, 'Internal error');
      } else {
        res.destroy();
      }
    } finally {
      // A JSON response is complete once handleRequest resolves.
      if (res.writableEnded) await close();
    }
  });

  // Stateless mode has no server-initiated SSE stream and no session to delete.
  app.get('/mcp', (req, res) => {
    res.setHeader('Allow', 'POST');
    jsonRpcError(res, 405, -32000, 'Method not allowed');
  });
  app.delete('/mcp', (req, res) => {
    res.setHeader('Allow', 'POST');
    jsonRpcError(res, 405, -32000, 'Method not allowed');
  });

  app.use((req, res) => {
    jsonRpcError(res, 404, -32000, 'Not found');
  });

  // Keep internals out of responses, including JSON parse errors.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err.type === 'entity.too.large' ? 413 : 400;
    console.error('[mcp] HTTP error:', err.message);
    jsonRpcError(res, status, -32700, status === 413 ? 'Request body too large' : 'Invalid request body');
  });

  return app;
}

module.exports = { createApp, readonlyGuard };
