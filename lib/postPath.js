'use strict';
/**
 * Canonical public detail path for a post.
 *
 * Privacy takes precedence over category: a private note is served at
 * /private/:id, a public note at /notes/:id, and every other public post at
 * /post/:id.
 */
const { CATEGORY_NOTE } = require('./categories');

function postPath(post) {
  const isPrivate = post && (post.is_private === true || Number(post.is_private) === 1);
  if (isPrivate) return '/private/' + post.id;
  return post && post.category === CATEGORY_NOTE ? '/notes/' + post.id : '/post/' + post.id;
}

module.exports = { postPath };
