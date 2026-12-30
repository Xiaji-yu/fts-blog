'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { postPath } = require('../lib/postPath');

test('postPath: public articles use /post/:id', () => {
  assert.equal(postPath({ id: 7, category: 'article', is_private: 0 }), '/post/7');
  assert.equal(postPath({ id: 7 }), '/post/7');
});

test('postPath: public notes use /notes/:id', () => {
  assert.equal(postPath({ id: 8, category: 'note', is_private: 0 }), '/notes/8');
});

test('postPath: private posts always use /private/:id, including private notes', () => {
  assert.equal(postPath({ id: 9, category: 'article', is_private: 1 }), '/private/9');
  assert.equal(postPath({ id: 10, category: 'note', is_private: 1 }), '/private/10');
  assert.equal(postPath({ id: 11, category: 'article', is_private: true }), '/private/11');
});
