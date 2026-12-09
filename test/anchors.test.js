'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { headingAnchor, createHeadingIdGenerator } = require('../lib/anchors');

test('headingAnchor: produces readable CJK-safe anchors', () => {
  assert.equal(headingAnchor('1. Git 快速开始'), 'heading-1-git-快速开始');
  assert.equal(headingAnchor('5.6 .gitignore 详解'), 'heading-5-6-gitignore-详解');
  assert.equal(headingAnchor('<code>reset</code> 的三种模式'), 'heading-reset-的三种模式');
  assert.equal(headingAnchor(''), 'heading-section');
});

test('createHeadingIdGenerator: suffixes duplicate headings per document', () => {
  const next = createHeadingIdGenerator();
  assert.equal(next('重复'), 'heading-重复');
  assert.equal(next('重复'), 'heading-重复-2');
  assert.equal(next('其他'), 'heading-其他');
  assert.equal(next('重复'), 'heading-重复-3');
});
