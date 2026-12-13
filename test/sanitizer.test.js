'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const jsdom = require('jsdom');

test('markdown sanitizer rebuilds the shared jsdom window periodically', () => {
  const OriginalJSDOM = jsdom.JSDOM;
  let closeCount = 0;

  class CountingJSDOM extends OriginalJSDOM {
    constructor(...args) {
      super(...args);
      const originalClose = this.window.close;
      this.window.close = (...closeArgs) => {
        closeCount += 1;
        return originalClose.apply(this.window, closeArgs);
      };
    }
  }

  jsdom.JSDOM = CountingJSDOM;
  try {
    const app = require('../app');
    const parse = app.locals.marked.parse;

    for (let i = 0; i < 50; i += 1) {
      parse('# Heading');
    }
    assert.equal(closeCount, 0, 'window is reused within the bounded batch');

    const output = parse('# Heading <script>alert(1)</script>');
    assert.equal(closeCount, 1, 'window is rebuilt at the batch boundary');
    assert.match(output, /heading-heading/);
    assert.doesNotMatch(output, /<script>/i);
  } finally {
    jsdom.JSDOM = OriginalJSDOM;
  }
});
