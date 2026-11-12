'use strict';
/**
 * FTS-BLOG entry point: initialize the database, then serve the app.
 * The Express application itself lives in app.js (importable by tests).
 *
 * The MCP endpoint is a second loopback-only HTTP listener inside this same
 * process. It is disabled by default and never binds to a public interface.
 */
const app = require('./app');
const config = require('./config/loader');
const { initDatabase } = require('./database/init');
const mcpRuntime = require('./mcp/runtime');
const postsService = require('./services/posts');

const PORT = process.env.PORT || config.server.port;

// Never let an unhandled promise rejection silently kill the process.
process.on('unhandledRejection', (reason) => {
  console.error(new Date().toISOString(), '[unhandledRejection]', reason);
});

process.on('uncaughtException', (err) => {
  console.error(new Date().toISOString(), '[uncaughtException]', err);
  console.error(err.stack);
  process.exit(1);
});

async function start() {
  try {
    await initDatabase();
  } catch (err) {
    console.error('Failed to initialize database:', err);
    process.exit(1);
  }

  const httpServer = app.listen(PORT, () => {
    console.log(`
╔═══════════════════════════════════════════╗
║  ${config.author.project}    ║
║  Engineering Blueprint Aesthetic          ║
╠═══════════════════════════════════════════╣
║  Server running on ${config.server.publicUrl}   ║
║                                           ║
║  Public:   ${config.server.publicUrl}          ║
║  Admin:    ${config.server.adminUrl}     ║
║  API:      ${config.server.apiUrl}       ║
╚═══════════════════════════════════════════╝
    `);
  });

  try {
    const purged = await postsService.purgeExpired({
      retentionDays: config.mcp.softDeleteRetentionDays || 30
    });
    if (purged > 0) console.log(`✓ Purged ${purged} expired recycle-bin post(s)`);
  } catch (err) {
    console.error('⚠ Recycle-bin cleanup failed:', err.message);
  }
  const trashTimer = setInterval(async () => {
    try {
      await postsService.purgeExpired({
        retentionDays: config.mcp.softDeleteRetentionDays || 30
      });
    } catch (err) {
      console.error('Recycle-bin cleanup failed:', err.message);
    }
  }, 24 * 60 * 60 * 1000);
  trashTimer.unref();

  try {
    const mcpStatus = await mcpRuntime.start();
    if (mcpStatus.running) {
      console.log(`✓ MCP listening on http://${mcpStatus.host}:${mcpStatus.port}/mcp (${mcpStatus.requests24h} calls in the last 24h)`);
    } else {
      console.log('ℹ MCP disabled. Enable it in /admin/mcp after creating a token.');
    }
  } catch (err) {
    // A broken MCP listener must never take the blog down.
    console.error('⚠ MCP failed to start:', err.message);
  }

  const shutdown = async (signal) => {
    console.log(`\n${signal} received, shutting down...`);
    await new Promise((resolve) => {
      httpServer.close(resolve);
      setTimeout(resolve, 3000).unref();
    });
    try {
      await mcpRuntime.stop();
    } catch (err) {
      console.error('MCP shutdown error:', err.message);
    }
    process.exit(0);
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

start();

module.exports = app;
