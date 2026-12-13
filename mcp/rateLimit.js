'use strict';
/**
 * Per-token token bucket. Single-process deployment, so in-memory state is
 * enough; a future multi-replica setup would need a shared store.
 *
 * Bucket keys include source IPs for failed authentication, so an attacker can
 * create arbitrarily many keys. Expired buckets are swept periodically and the
 * map has a hard cap with least-recently-used eviction.
 */

const DEFAULT_MAX_BUCKETS = 10000;

let config = {
  windowMs: 60000,
  max: 60,
  burst: 10
};

const buckets = new Map();
let cleanupTimer = null;

function positiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

const maxBuckets = positiveInt(process.env.MCP_RATE_LIMIT_MAX_BUCKETS, DEFAULT_MAX_BUCKETS);

function fullRefillMs() {
  const capacity = config.max + config.burst;
  return Math.max(1000, config.windowMs * capacity / config.max);
}

function prune(now = Date.now()) {
  const cutoff = now - fullRefillMs();
  let removed = 0;
  for (const [key, bucket] of buckets) {
    if (bucket.updatedAt <= cutoff) {
      buckets.delete(key);
      removed++;
    }
  }
  return removed;
}

function evictOldest() {
  const oldest = buckets.keys().next().value;
  if (oldest !== undefined) buckets.delete(oldest);
}

function scheduleCleanup() {
  if (cleanupTimer) clearInterval(cleanupTimer);
  cleanupTimer = setInterval(() => prune(), Math.max(1000, Math.min(config.windowMs, 60000)));
  cleanupTimer.unref?.();
}

function configure(next) {
  config = {
    windowMs: Math.max(1000, Number(next.windowMs) || 60000),
    max: Math.max(1, Number(next.max) || 60),
    burst: Math.max(0, Number(next.burst) || 0)
  };
  prune();
  scheduleCleanup();
}

function allow(key) {
  const now = Date.now();
  const capacity = config.max + config.burst;
  const refillPerMs = config.max / config.windowMs;

  if (!buckets.has(key) && buckets.size >= maxBuckets) {
    prune(now);
    while (!buckets.has(key) && buckets.size >= maxBuckets) evictOldest();
  }

  let bucket = buckets.get(key);
  if (!bucket) {
    bucket = { tokens: capacity, updatedAt: now };
  }

  bucket.tokens = Math.min(capacity, bucket.tokens + (now - bucket.updatedAt) * refillPerMs);
  bucket.updatedAt = now;

  // Refresh insertion order so eviction removes least-recently-used keys.
  buckets.delete(key);
  buckets.set(key, bucket);

  if (bucket.tokens < 1) {
    const retryAfterMs = Math.ceil((1 - bucket.tokens) / refillPerMs);
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
      remaining: 0
    };
  }

  bucket.tokens -= 1;
  return {
    allowed: true,
    retryAfterSeconds: 0,
    remaining: Math.floor(bucket.tokens)
  };
}

function reset() {
  buckets.clear();
}

function size() {
  return buckets.size;
}

scheduleCleanup();

module.exports = { configure, allow, reset, prune, size };
