'use strict';

const { slugify } = require('./slug');

/**
 * Build the stable in-page anchor used by Markdown headings.
 *
 * The `heading-` prefix keeps generated IDs away from page-level IDs such as
 * `postContent` and `tocNav`. The slug rules deliberately match post slugs so
 * Chinese headings remain readable in URLs.
 */
function headingAnchor(value) {
  const text = String(value || '').replace(/<[^>]*>/g, '').trim();
  return `heading-${slugify(text) || 'section'}`;
}

/**
 * Create a per-document heading ID generator. Repeated heading text receives
 * `-2`, `-3`, ... suffixes, matching common Markdown renderer behaviour.
 */
function createHeadingIdGenerator() {
  const counts = new Map();

  return function nextHeadingId(value) {
    const base = headingAnchor(value);
    const count = (counts.get(base) || 0) + 1;
    counts.set(base, count);
    return count === 1 ? base : `${base}-${count}`;
  };
}

module.exports = { headingAnchor, createHeadingIdGenerator };
