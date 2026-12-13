'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { BoundedMemoryStore } = require('../lib/sessionStore');

function call(store, method, ...args) {
  return new Promise((resolve, reject) => {
    store[method](...args, (err, value) => (err ? reject(err) : resolve(value)));
  });
}

function session(expires) {
  return { cookie: { expires }, userId: 1 };
}

test('expired sessions are swept without being requested again', async (t) => {
  const store = new BoundedMemoryStore({ sweepIntervalMs: 60000 });
  t.after(() => store.close());

  await call(store, 'set', 'expired', session(new Date(Date.now() - 1000)));
  await call(store, 'set', 'active', session(new Date(Date.now() + 60000)));
  assert.equal(store.size(), 2);

  assert.equal(store.sweep(), 1);
  assert.equal(store.size(), 1);
  assert.equal(await call(store, 'get', 'expired'), null);
  assert.equal((await call(store, 'get', 'active')).userId, 1);
});

test('session count is capped and the oldest session is evicted', async (t) => {
  const store = new BoundedMemoryStore({ maxSessions: 2, sweepIntervalMs: 60000 });
  t.after(() => store.close());

  const expires = new Date(Date.now() + 60000);
  await call(store, 'set', 'first', session(expires));
  await call(store, 'set', 'second', session(expires));
  await call(store, 'set', 'third', session(expires));

  assert.equal(store.size(), 2);
  assert.equal(await call(store, 'get', 'first'), null);
  assert.equal((await call(store, 'get', 'second')).userId, 1);
  assert.equal((await call(store, 'get', 'third')).userId, 1);
  assert.equal(await call(store, 'length'), 2);
});
