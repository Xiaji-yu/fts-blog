'use strict';
/**
 * MCP runtime configuration.
 *
 * `config.json` provides the shipped defaults; `data/mcp-config.json` stores
 * admin overrides (written by /admin/mcp). It deliberately contains no
 * domain/IP fields: Nginx owns public routing and network access control.
 */
const fs = require('fs');
const path = require('path');
const config = require('../config/loader');

const DATA_DIR = path.join(__dirname, '..', 'data');
const CONFIG_PATH = process.env.MCP_CONFIG_PATH
  ? path.resolve(process.env.MCP_CONFIG_PATH)
  : path.join(DATA_DIR, 'mcp-config.json');

function defaults() {
  return {
    enabled: Boolean(config.mcp && config.mcp.enabled),
    port: Number(config.mcp && config.mcp.port) || 3100,
    rateLimit: {
      windowMs: Number(config.mcp?.rateLimit?.windowMs) || 60000,
      max: Number(config.mcp?.rateLimit?.max) || 60,
      burst: Number(config.mcp?.rateLimit?.burst) || 10
    },
    audit: {
      retentionDays: Number(config.mcp?.audit?.retentionDays) || 90,
      pageSize: Number(config.mcp?.audit?.pageSize) || 200
    },
    updatedAt: null
  };
}

function merge(base, patch) {
  const result = { ...base };
  for (const key of Object.keys(patch || {})) {
    if (patch[key] && typeof patch[key] === 'object' && !Array.isArray(patch[key])) {
      result[key] = merge(base[key] || {}, patch[key]);
    } else {
      result[key] = patch[key];
    }
  }
  return result;
}

function normalize(input) {
  const cfg = merge(defaults(), input || {});
  cfg.enabled = Boolean(cfg.enabled);
  cfg.port = parseInt(cfg.port, 10);
  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) {
    const err = new Error('MCP 端口必须是 1-65535 之间的整数');
    err.code = 'VALIDATION';
    throw err;
  }
  cfg.rateLimit.windowMs = Math.max(1000, parseInt(cfg.rateLimit.windowMs, 10) || 60000);
  cfg.rateLimit.max = Math.min(10000, Math.max(1, parseInt(cfg.rateLimit.max, 10) || 60));
  cfg.rateLimit.burst = Math.min(1000, Math.max(0, parseInt(cfg.rateLimit.burst, 10) || 0));
  cfg.audit.retentionDays = Math.min(3650, Math.max(1, parseInt(cfg.audit.retentionDays, 10) || 90));
  cfg.audit.pageSize = Math.min(1000, Math.max(10, parseInt(cfg.audit.pageSize, 10) || 200));
  return cfg;
}

function load() {
  if (!fs.existsSync(CONFIG_PATH)) return normalize({});
  try {
    return normalize(JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8')));
  } catch (err) {
    console.error('[mcp] Failed to read', CONFIG_PATH + ':', err.message);
    return normalize({});
  }
}

function save(input) {
  const cfg = normalize(input);
  cfg.updatedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  const tmp = CONFIG_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_PATH);
  return cfg;
}

module.exports = {
  CONFIG_PATH,
  DATA_DIR,
  defaults,
  normalize,
  load,
  save
};
