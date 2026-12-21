'use strict';
/**
 * Single-valued content categories. Articles and casual notes share the posts
 * table, so editing, tags, search, RSS and the recycle bin stay unified.
 * Historical rows (and imported notes without a category) default to article.
 */
const CATEGORY_ARTICLE = 'article';
const CATEGORY_NOTE = 'note';

function normalizeCategory(value) {
  if (value === undefined || value === null || value === '') return CATEGORY_ARTICLE;
  const category = String(value).trim().toLowerCase();
  return category === CATEGORY_ARTICLE || category === CATEGORY_NOTE ? category : CATEGORY_ARTICLE;
}

module.exports = {
  CATEGORY_ARTICLE,
  CATEGORY_NOTE,
  normalizeCategory
};
