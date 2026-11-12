'use strict';
/**
 * MCP process lifecycle inside the blog process.
 *
 * The listener is always 127.0.0.1. Enabling/disabling and port changes from
 * the admin page are applied at runtime; a failed port change restores the
 * previous listener and leaves the saved config untouched.
 */
const http = require('http');
const configStore = require('./config');
const rateLimit = require('./rateLimit');
const audit = require('./audit');
const { createApp } = require('./http');

const state = {
  server: null,
  port: null,
  startedAt: null,
  lastError: null,
  config: configStore.load()
};

let cleanupTimer = null;

function configureRateLimit(cfg) {
  rateLimit.configure(cfg.rateLimit);
}

function applyConfigToApp() {
  const app = createApp();
  return http.createServer(app);
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

function close(server) {
  return new Promise((resolve) => {
    if (!server) return resolve();
    server.close(() => resolve());
    // Do not wait forever for keep-alive sockets.
    setTimeout(() => {
      try {
        server.closeAllConnections?.();
      } catch (err) {
        // ignore
      }
      resolve();
    }, 3000).unref();
  });
}

async function start(cfg = state.config) {
  state.config = cfg;
  audit.cleanup(cfg.audit.retentionDays);
  if (!cfg.enabled) return getStatus();
  if (state.server) return getStatus();
  configureRateLimit(cfg);
  const server = applyConfigToApp();
  try {
    await listen(server, cfg.port);
  } catch (err) {
    state.lastError = err.message;
    throw err;
  }
  state.server = server;
  state.port = cfg.port;
  state.startedAt = new Date().toISOString();
  state.lastError = null;
  state.config = cfg;

  if (cleanupTimer) clearInterval(cleanupTimer);
  cleanupTimer = setInterval(() => {
    audit.cleanup(state.config.audit.retentionDays);
  }, 24 * 60 * 60 * 1000);
  cleanupTimer.unref?.();

  return getStatus();
}

async function stop() {
  if (cleanupTimer) {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
  }
  const server = state.server;
  state.server = null;
  state.port = null;
  state.startedAt = null;
  state.lastError = null;
  await close(server);
  return getStatus();
}

async function apply(nextConfig) {
  const wasRunning = Boolean(state.server);
  const oldPort = state.port;
  const previousConfig = state.config;

  if (wasRunning && (!nextConfig.enabled || nextConfig.port !== oldPort)) {
    await stop();
  }

  if (nextConfig.enabled) {
    try {
      configureRateLimit(nextConfig);
      await start(nextConfig);
    } catch (err) {
      // Roll back to the previous listener so a bad port never takes MCP down.
      if (wasRunning && oldPort) {
        try {
          await start({ ...previousConfig, enabled: true, port: oldPort });
        } catch (restartErr) {
          console.error('[mcp] rollback failed:', restartErr.message);
          state.config = previousConfig;
        }
      } else {
        state.config = previousConfig;
      }
      throw err;
    }
  } else {
    configureRateLimit(nextConfig);
  }

  state.config = nextConfig;
  return getStatus();
}

async function update(patch) {
  const current = configStore.load();
  const next = configStore.normalize({
    ...current,
    ...patch,
    rateLimit: { ...current.rateLimit, ...(patch.rateLimit || {}) },
    audit: { ...current.audit, ...(patch.audit || {}) }
  });

  await apply(next);
  // Persist only after the new listener is healthy.
  const saved = configStore.save(next);
  state.config = saved;
  return saved;
}

function getConfig() {
  return { ...state.config };
}

function getStatus() {
  const recent = audit.recent({ limit: 1000, days: 1 });
  const errors = recent.filter((row) => row.status === 'error').length;
  return {
    enabled: Boolean(state.config.enabled),
    running: Boolean(state.server),
    host: '127.0.0.1',
    port: state.port,
    startedAt: state.startedAt,
    lastError: state.lastError,
    requests24h: recent.length,
    errors24h: errors
  };
}

module.exports = {
  start,
  stop,
  update,
  apply,
  getStatus,
  getConfig
};
