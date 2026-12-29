'use strict';
// Database layer tests — runs against an isolated temp DB file.
const path = require('path');
const fs = require('fs');

// Own subdirectory: node --test runs files in parallel, so this file must not
// share its temp dir with api.test.js (each after() removes its own dir).
process.env.FTS_DB_PATH = path.join(__dirname, '.tmp', 'db', 'test-' + process.pid + '.db');

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const db = require('../database/db');
const { migrate } = require('../database/migrations');

before(async () => {
  await migrate();
});

after(() => {
  try {
    fs.rmSync(path.dirname(process.env.FTS_DB_PATH), { recursive: true, force: true });
  } catch (err) {
    // ignore cleanup errors
  }
});

test('migrations are idempotent', async () => {
  await migrate(); // second run must be a no-op
  const result = await db.exec('SELECT version FROM schema_migrations ORDER BY version');
  assert.ok(result[0].values.length >= 2);
});

test('run() persists rows and exec() reads them back', async () => {
  await db.run('INSERT INTO tags (name) VALUES (?)', ['db-test-tag']);
  const result = await db.exec('SELECT id, name FROM tags WHERE name = ?', ['db-test-tag']);
  assert.equal(result[0].values.length, 1);
  assert.equal(result[0].values[0][1], 'db-test-tag');
});

test('posts table has view_count column (migration v2)', async () => {
  const cols = await db.exec('PRAGMA table_info(posts)');
  const names = cols[0].values.map((r) => r[1]);
  assert.ok(names.includes('view_count'));
});

test('transaction rolls back on error', async () => {
  await assert.rejects(
    db.transaction(async (tx) => {
      tx.run('INSERT INTO tags (name) VALUES (?)', ['ghost-tag']);
      throw new Error('boom');
    }),
    /boom/
  );
  const result = await db.exec('SELECT COUNT(*) AS c FROM tags WHERE name = ?', ['ghost-tag']);
  assert.equal(result[0].values[0][0], 0);
});

test('transaction commits on success', async () => {
  await db.transaction(async (tx) => {
    tx.run('INSERT INTO tags (name) VALUES (?)', ['commit-tag']);
  });
  const result = await db.exec('SELECT COUNT(*) AS c FROM tags WHERE name = ?', ['commit-tag']);
  assert.equal(result[0].values[0][0], 1);
});

test('run() returns changes count', async () => {
  const { changes } = await db.run('UPDATE tags SET name = name WHERE name = ?', ['commit-tag']);
  assert.equal(typeof changes, 'number');
});

test('database file is encrypted at rest', async () => {
  const marker = 'encrypted-marker-' + process.pid + '-secret';
  await db.run('INSERT INTO tags (name) VALUES (?)', [marker]);
  const bytes = fs.readFileSync(process.env.FTS_DB_PATH);
  assert.notEqual(bytes.subarray(0, 16).toString('latin1'), 'SQLite format 3\0');
  assert.equal(bytes.includes(Buffer.from(marker)), false);
});

test('exec() returns an empty array for queries with no rows', async () => {
  const result = await db.exec('SELECT id FROM tags WHERE name = ?', ['no-such-tag']);
  assert.deepEqual(result, []);
});

test('exec() and run() normalize undefined params to null', async () => {
  const execResult = await db.exec('SELECT ? AS value', [undefined]);
  assert.deepEqual(execResult, [{ columns: ['value'], values: [[null]] }]);
  const info = await db.run('UPDATE tags SET name = ? WHERE id = -1', [undefined]);
  assert.equal(info.changes, 0);
});

test('await inside transaction blocks queued operations until commit', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let txFinished = false;
  const txPromise = db.transaction(async (tx) => {
    tx.run('INSERT INTO tags (name) VALUES (?)', ['tx-await-tag']);
    await gate;
    tx.run('INSERT INTO tags (name) VALUES (?)', ['tx-await-tag-2']);
    txFinished = true;
  });
  const readPromise = db.exec('SELECT COUNT(*) AS c FROM tags WHERE name = ?', ['tx-await-tag']);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(txFinished, false);
  release();
  const result = await readPromise;
  assert.equal(txFinished, true);
  assert.equal(result[0].values[0][0], 1);
  await txPromise;
});
