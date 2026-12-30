'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const access = require('../lib/privateAccess');

test('per-post unlock grants access and slides with refresh', () => {
  const req = { session: {} };
  const t0 = 1_000_000;
  assert.equal(access.isArticleUnlocked(req, 7, t0), false);
  access.grantPostUnlock(req, 7, t0);
  assert.equal(access.isPostUnlocked(req, 7, t0 + access.UNLOCK_TTL_MS - 1), true);
  assert.equal(access.refreshArticleAccess(req, 7, t0 + access.UNLOCK_TTL_MS - 1), true);
  assert.equal(access.isPostUnlocked(req, 7, t0 + access.UNLOCK_TTL_MS + 10), true);
  assert.equal(access.isPostUnlocked(req, 7, t0 + 2 * access.UNLOCK_TTL_MS), false);
  assert.equal(access.refreshArticleAccess(req, 7, t0 + 2 * access.UNLOCK_TTL_MS), false);
});

test('master unlock grants all articles and slides', () => {
  const req = { session: {} };
  const t0 = 5_000_000;
  access.grantMasterUnlock(req, t0);
  assert.equal(access.isMasterUnlocked(req, t0), true);
  assert.equal(access.isArticleUnlocked(req, 42, t0 + 1000), true);
  assert.equal(access.refreshArticleAccess(req, 42, t0 + access.UNLOCK_TTL_MS - 1), true);
  assert.equal(access.isMasterUnlocked(req, t0 + access.UNLOCK_TTL_MS), true);
  assert.equal(access.refreshArticleAccess(req, 42, t0 + 2 * access.UNLOCK_TTL_MS), false);
});

test('missing session or expired entries fail closed', () => {
  assert.equal(access.isArticleUnlocked({}, 1), false);
  const req = { session: { privateUnlocks: { 1: 5 }, privateMasterUntil: 5 } };
  assert.equal(access.isArticleUnlocked(req, 1, 10), false);
  access.refreshArticleAccess(req, 1, 10);
  assert.equal(req.session.privateUnlocks['1'], undefined);
  assert.equal(req.session.privateMasterUntil, undefined);
});
