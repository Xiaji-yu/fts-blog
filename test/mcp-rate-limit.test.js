'use strict';
process.env.MCP_RATE_LIMIT_MAX_BUCKETS = '10';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const limiter = require('../mcp/rateLimit');

beforeEach(() => {
  limiter.reset();
  limiter.configure({ windowMs: 60000, max: 60, burst: 10 });
});

test('fully refilled idle buckets are pruned', () => {
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    limiter.configure({ windowMs: 1000, max: 1, burst: 0 });
    assert.equal(limiter.allow('idle').allowed, true);
    assert.equal(limiter.size(), 1);

    now += 1001;
    assert.equal(limiter.prune(), 1);
    assert.equal(limiter.size(), 0);
  } finally {
    Date.now = realNow;
  }
});

test('bucket map stays bounded and evicts least-recently-used keys', () => {
  limiter.configure({ windowMs: 60000, max: 1, burst: 0 });
  for (let i = 0; i < 10; i++) assert.equal(limiter.allow('key-' + i).allowed, true);
  assert.equal(limiter.size(), 10);

  // Refresh key-0, then force one eviction. key-1 is now the oldest.
  assert.equal(limiter.allow('key-0').allowed, false);
  assert.equal(limiter.allow('new-key').allowed, true);
  assert.equal(limiter.size(), 10);

  assert.equal(limiter.allow('key-0').allowed, false, 'recently used key survives');
  assert.equal(limiter.allow('key-1').allowed, true, 'oldest key was evicted');
});
