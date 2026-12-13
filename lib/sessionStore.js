'use strict';
/**
 * Bounded in-memory session store for single-process deployments.
 *
 * express-session's default MemoryStore only removes an expired session when
 * that exact session ID is requested again. Anonymous visitors and bots rarely
 * return with the same cookie, so the default store grows forever.
 *
 * This store keeps the same API but adds:
 * - periodic expiration sweeping;
 * - a hard session-count limit with oldest-first eviction.
 *
 * It is intentionally process-local. Multi-replica deployments should use a
 * shared store such as Redis or a database.
 */
const { MemoryStore } = require('express-session');

const DEFAULT_MAX_SESSIONS = 10000;
const DEFAULT_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

function positiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function defer(callback, error, value) {
  setImmediate(() => {
    if (typeof callback === 'function') callback(error, value);
  });
}

class BoundedMemoryStore extends MemoryStore {
  constructor(options = {}) {
    super();
    this.maxSessions = positiveInt(options.maxSessions, DEFAULT_MAX_SESSIONS);
    this.sweepIntervalMs = positiveInt(options.sweepIntervalMs, DEFAULT_SWEEP_INTERVAL_MS);
    this.entries = new Map();
    this.sweepTimer = setInterval(() => this.sweep(), this.sweepIntervalMs);
    this.sweepTimer.unref?.();
  }

  expiresAt(session) {
    const expires = session && session.cookie && session.cookie.expires;
    if (expires) {
      const timestamp = new Date(expires).getTime();
      if (Number.isFinite(timestamp)) return timestamp;
    }
    const maxAge = session && session.cookie && session.cookie.maxAge;
    if (Number.isFinite(maxAge) && maxAge > 0) return Date.now() + maxAge;
    return Date.now() + DEFAULT_TTL_MS;
  }

  get(sessionId, callback) {
    const entry = this.entries.get(sessionId);
    if (!entry) return defer(callback, null, null);
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(sessionId);
      return defer(callback, null, null);
    }
    try {
      defer(callback, null, JSON.parse(entry.data));
    } catch (err) {
      this.entries.delete(sessionId);
      defer(callback, err);
    }
  }

  set(sessionId, session, callback) {
    const data = JSON.stringify(session);
    // Refresh insertion order so the eviction order is least-recently-written.
    this.entries.delete(sessionId);
    this.entries.set(sessionId, { data, expiresAt: this.expiresAt(session) });
    while (this.entries.size > this.maxSessions) {
      const oldest = this.entries.keys().next().value;
      this.entries.delete(oldest);
    }
    defer(callback, null);
  }

  touch(sessionId, session, callback) {
    const entry = this.entries.get(sessionId);
    if (!entry || entry.expiresAt <= Date.now()) {
      this.entries.delete(sessionId);
      return defer(callback, null);
    }
    entry.expiresAt = this.expiresAt(session);
    this.entries.delete(sessionId);
    this.entries.set(sessionId, entry);
    defer(callback, null);
  }

  destroy(sessionId, callback) {
    this.entries.delete(sessionId);
    defer(callback, null);
  }

  all(callback) {
    this.sweep();
    const sessions = Object.create(null);
    for (const [sessionId, entry] of this.entries) {
      sessions[sessionId] = JSON.parse(entry.data);
    }
    defer(callback, null, sessions);
  }

  length(callback) {
    this.sweep();
    defer(callback, null, this.entries.size);
  }

  clear(callback) {
    this.entries.clear();
    defer(callback, null);
  }

  sweep(now = Date.now()) {
    let removed = 0;
    for (const [sessionId, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.entries.delete(sessionId);
        removed++;
      }
    }
    return removed;
  }

  size() {
    return this.entries.size;
  }

  close() {
    clearInterval(this.sweepTimer);
    this.sweepTimer = null;
  }
}

module.exports = { BoundedMemoryStore };
