'use strict';
const path = require('path');
const fs = require('fs');
const TEMP_DIR = path.join(__dirname, '.tmp', 'private-shares-' + process.pid);
process.env.FTS_DB_PATH = path.join(TEMP_DIR, 'blog.db');

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

let posts;
let shares;
let db;

before(async () => {
  const { initDatabase } = require('../database/init');
  await initDatabase();
  db = require('../database/db');
  posts = require('../services/posts');
  shares = require('../services/privateShares');
});

after(() => {
  try { fs.rmSync(TEMP_DIR, { recursive: true, force: true }); } catch (err) { /* ignore */ }
});

async function makePrivatePost(slug = 'private-share') {
  return posts.createPost({
    title: 'Secret',
    slug,
    content: 'secret content',
    published: true,
    is_private: true
  });
}

test('createShare validates post/options and returns path once', async () => {
  const postId = await makePrivatePost('share-create');
  const created = await shares.createShare(postId, { token: 'pass1234', maxUses: 2 }, { now: 1000 });
  assert.match(created.path, /^\/s\/[^?]+\?token=pass1234$/);
  assert.equal(created.token, 'pass1234');
  assert.equal(created.maxUses, 2);

  const list = await shares.listShares(postId, { now: 1000 });
  assert.equal(list.length, 1);
  assert.equal(list[0].status, 'active');
  assert.equal(list[0].token_hash, undefined);
  assert.equal(list[0].use_count, 0);

  await assert.rejects(shares.createShare(postId, { token: 'abc' }), /4-64/);
  await assert.rejects(shares.createShare(postId, { maxUses: 0 }), /正整数/);
  await assert.rejects(shares.createShare(postId, { expiresAt: new Date(500).toISOString() }, { now: 1000 }), /晚于/);
  const publicId = await posts.createPost({ title: 'Pub', slug: 'share-public', content: 'x', published: true });
  await assert.rejects(shares.createShare(publicId, {}), /发布并设为私密/);
});

test('redeemShare charges once, enforces token/expiry/revocation/max uses', async () => {
  const postId = await makePrivatePost('share-redeem');
  const t0 = 1_000_000;
  const created = await shares.createShare(postId, { token: 'secret-token', maxUses: 1 }, { now: t0 });

  let r = await shares.redeemShare({ code: created.shareCode, token: 'wrong', now: t0 });
  assert.equal(r.ok, false);
  r = await shares.redeemShare({ code: created.shareCode, token: 'secret-token', now: t0 });
  assert.deepEqual(r, { ok: true, postId, charged: true });
  r = await shares.redeemShare({ code: created.shareCode, token: 'secret-token', now: t0 + 1 });
  assert.equal(r.ok, false);

  const exhausted = await shares.listShares(postId, { now: t0 + 1 });
  assert.equal(exhausted[0].status, 'exhausted');
  assert.equal(exhausted[0].use_count, 1);

  const second = await shares.createShare(postId, { token: 'expiring' }, { now: t0 });
  const future = new Date(t0 + 60_000).toISOString();
  await db.run('UPDATE post_shares SET expires_at = ? WHERE id = ?', [future, second.id]);
  r = await shares.redeemShare({ code: second.shareCode, token: 'expiring', now: t0 + 60_000 });
  assert.equal(r.ok, false, 'expires_at <= now is expired');
  r = await shares.redeemShare({ code: second.shareCode, token: 'expiring', now: t0 + 59_999 });
  assert.equal(r.ok, true);

  const third = await shares.createShare(postId, { token: 'revokeme' }, { now: t0 });
  assert.equal(await shares.revokeShare(third.id, { now: t0 }), true);
  assert.equal(await shares.revokeShare(third.id, { now: t0 }), false);
  r = await shares.redeemShare({ code: third.shareCode, token: 'revokeme', now: t0 });
  assert.equal(r.ok, false);
  const list = await shares.listShares(postId, { now: t0 });
  assert.ok(list.some((s) => s.id === third.id && s.status === 'revoked'));
});

test('concurrent redemptions of max_uses=1 allow exactly one success', async () => {
  const postId = await makePrivatePost('share-race');
  const t0 = 2_000_000;
  const created = await shares.createShare(postId, { token: 'race-token', maxUses: 1 }, { now: t0 });
  const results = await Promise.all(
    Array.from({ length: 5 }, () => shares.redeemShare({ code: created.shareCode, token: 'race-token', now: t0 }))
  );
  assert.equal(results.filter((r) => r.ok && r.charged).length, 1);
  assert.equal(results.filter((r) => !r.ok).length, 4);
});

test('already-unlocked session skips use check and does not increment', async () => {
  const postId = await makePrivatePost('share-unlocked');
  const t0 = 3_000_000;
  const created = await shares.createShare(postId, { token: 'unlocked-token', maxUses: 1 }, { now: t0 });
  const first = await shares.redeemShare({ code: created.shareCode, token: 'unlocked-token', now: t0 });
  assert.equal(first.charged, true);
  const again = await shares.redeemShare({
    code: created.shareCode,
    token: 'unlocked-token',
    isUnlocked: () => true,
    now: t0
  });
  assert.deepEqual(again, { ok: true, postId, charged: false });
  const row = await db.exec('SELECT use_count FROM post_shares WHERE id = ?', [created.id]);
  assert.equal(row[0].values[0][0], 1);
  const badToken = await shares.redeemShare({
    code: created.shareCode,
    token: 'wrong',
    isUnlocked: () => true,
    now: t0
  });
  assert.equal(badToken.ok, false);
});

test('regenerate token invalidates old token and keeps code/limits, revoked cannot regenerate', async () => {
  const postId = await makePrivatePost('share-regenerate');
  const t0 = 4_000_000;
  const created = await shares.createShare(postId, { token: 'old-token', maxUses: 5 }, { now: t0 });
  const regen = await shares.regenerateShareToken(created.id, { token: 'new-token', now: t0 });
  assert.equal(regen.ok, true);
  assert.equal(regen.shareCode, created.shareCode);
  assert.equal(regen.path, '/s/' + created.shareCode + '?token=new-token');
  assert.equal((await shares.redeemShare({ code: created.shareCode, token: 'old-token', now: t0 })).ok, false);
  const ok = await shares.redeemShare({ code: created.shareCode, token: 'new-token', now: t0 });
  assert.equal(ok.ok, true);

  await shares.revokeShare(created.id, { now: t0 });
  const revokedRegen = await shares.regenerateShareToken(created.id, { token: 'third-token', now: t0 });
  assert.deepEqual(revokedRegen, { ok: false, reason: 'revoked' });
});

test('link becomes invalid after post is unpublished, public, or soft-deleted', async () => {
  const postId = await makePrivatePost('share-state');
  const t0 = 5_000_000;
  const created = await shares.createShare(postId, { token: 'state-token' }, { now: t0 });
  await posts.updatePost(postId, {
    title: 'Secret', slug: 'share-state', content: 'x', published: false, is_private: true
  });
  assert.equal((await shares.redeemShare({ code: created.shareCode, token: 'state-token', now: t0 })).ok, false);
  await posts.updatePost(postId, {
    title: 'Secret', slug: 'share-state', content: 'x', published: true, is_private: true
  });
  assert.equal((await shares.redeemShare({ code: created.shareCode, token: 'state-token', now: t0 })).ok, true);
  await posts.softDeletePost(postId, 'tester');
  assert.equal((await shares.redeemShare({ code: created.shareCode, token: 'state-token', now: t0 })).ok, false);
  assert.equal((await posts.restorePost(postId)).ok, true);
  const list = await shares.listShares(postId, { now: t0 });
  assert.equal(list[0].status, 'active');
});

test('universal password set, verify, clear, and validation', async () => {
  assert.equal(await shares.hasUniversalPassword(), false);
  await assert.rejects(shares.setUniversalPassword('123'), /至少/);
  await shares.setUniversalPassword('universal-123', { updatedBy: 'admin' });
  assert.equal(await shares.hasUniversalPassword(), true);
  assert.equal(await shares.verifyUniversalPassword('universal-123'), true);
  assert.equal(await shares.verifyUniversalPassword('wrong'), false);
  assert.notEqual(await shares.getUniversalPasswordHash(), 'universal-123');
  await shares.setUniversalPassword('universal-456', { updatedBy: 'admin' });
  assert.equal(await shares.verifyUniversalPassword('universal-123'), false);
  assert.equal(await shares.verifyUniversalPassword('universal-456'), true);
  assert.equal(await shares.clearUniversalPassword(), true);
  assert.equal(await shares.hasUniversalPassword(), false);
  assert.equal(await shares.verifyUniversalPassword('universal-456'), false);
});
