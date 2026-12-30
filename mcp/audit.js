'use strict';
/**
 * Append-only MCP audit log, one JSONL file per UTC day.
 *
 * Kept out of data/blog.db on purpose: encrypted database writes are synchronous
 * on the main thread, and audit volume must never slow normal blog writes.
 */
const fs = require('fs');
const path = require('path');

const AUDIT_DIR = process.env.MCP_AUDIT_DIR
  ? path.resolve(process.env.MCP_AUDIT_DIR)
  : path.join(__dirname, '..', 'data');

const FILE_PATTERN = /^mcp-audit-(\d{4}-\d{2}-\d{2})\.jsonl$/;

function ensureDir() {
  fs.mkdirSync(AUDIT_DIR, { recursive: true });
}

function dateKey(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function fileFor(date = new Date()) {
  return path.join(AUDIT_DIR, `mcp-audit-${dateKey(date)}.jsonl`);
}

function summarizeArgs(args) {
  const summary = {};
  for (const [key, value] of Object.entries(args || {})) {
    if (/password|token|authorization|secret/i.test(key)) {
      summary[key] = '[redacted]';
    } else if (typeof value === 'string') {
      summary[key] = { type: 'string', length: value.length };
    } else if (Array.isArray(value)) {
      summary[key] = { type: 'array', length: value.length };
    } else if (value && typeof value === 'object') {
      summary[key] = { type: 'object', keys: Object.keys(value).slice(0, 20) };
    } else {
      summary[key] = value;
    }
  }
  return summary;
}

function record(entry) {
  try {
    ensureDir();
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      requestId: entry.requestId || null,
      tokenId: entry.tokenId || null,
      tokenName: entry.tokenName || null,
      ip: entry.ip || null,
      viaProxy: Boolean(entry.viaProxy),
      tool: entry.tool || null,
      readonly: Boolean(entry.readonly),
      args: summarizeArgs(entry.args),
      status: entry.status || 'ok',
      durationMs: entry.durationMs === undefined ? null : entry.durationMs,
      error: entry.error ? String(entry.error).slice(0, 200) : null
    });
    fs.appendFileSync(fileFor(), line + '\n', { mode: 0o600 });
  } catch (err) {
    // Audit failures must not break the request path, but they must be visible.
    console.error('[mcp] audit write failed:', err.message);
  }
}

function listFiles() {
  if (!fs.existsSync(AUDIT_DIR)) return [];
  return fs.readdirSync(AUDIT_DIR)
    .filter((name) => FILE_PATTERN.test(name))
    .sort()
    .reverse();
}

function recent({ limit = 200, tokenId = null, tool = null, days = 7 } = {}) {
  const max = Math.min(1000, Math.max(1, parseInt(limit, 10) || 200));
  const cutoff = Date.now() - Math.max(1, parseInt(days, 10) || 7) * 24 * 60 * 60 * 1000;
  const rows = [];

  for (const name of listFiles()) {
    const date = name.slice('mcp-audit-'.length, -'.jsonl'.length);
    if (new Date(date + 'T00:00:00.000Z').getTime() < cutoff) break;
    const file = path.join(AUDIT_DIR, name);
    let text;
    try {
      text = fs.readFileSync(file, 'utf-8');
    } catch (err) {
      continue;
    }
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch (err) {
        continue;
      }
      if (tokenId && row.tokenId !== tokenId) continue;
      if (tool && row.tool !== tool) continue;
      rows.push(row);
      if (rows.length >= max) return rows;
    }
  }
  return rows;
}

function cleanup(retentionDays = 90) {
  const days = Math.max(1, parseInt(retentionDays, 10) || 90);
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  let removed = 0;
  for (const name of listFiles()) {
    const date = name.slice('mcp-audit-'.length, -'.jsonl'.length);
    if (new Date(date + 'T00:00:00.000Z').getTime() < cutoff) {
      try {
        fs.unlinkSync(path.join(AUDIT_DIR, name));
        removed += 1;
      } catch (err) {
        console.error('[mcp] audit cleanup failed:', err.message);
      }
    }
  }
  return removed;
}

module.exports = {
  AUDIT_DIR,
  fileFor,
  summarizeArgs,
  record,
  recent,
  cleanup
};
