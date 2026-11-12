'use strict';
/**
 * Per-token token bucket. Single-process deployment, so in-memory state is
 * enough; a future multi-replica setup would need a shared store.
 */

let config = {
  windowMs: 60000,
  max: 60,
  burst: 10
};

const buckets = new Map();

function configure(next) {
  config = {
    windowMs: Math.max(1000, Number(next.windowMs) || 60000),
    max: Math.max(1, Number(next.max) || 60),
    burst: Math.max(0, Number(next.burst) || 0)
  };
}

function allow(key) {
  const now = Date.now();
  const capacity = config.max + config.burst;
  const refillPerMs = config.max / config.windowMs;

  let bucket = buckets.get(key);
  if (!bucket) {
    bucket = { tokens: capacity, updatedAt: now };
    buckets.set(key, bucket);
  }

  bucket.tokens = Math.min(capacity, bucket.tokens + (now - bucket.updatedAt) * refillPerMs);
  bucket.updatedAt = now;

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

module.exports = { configure, allow, reset };
