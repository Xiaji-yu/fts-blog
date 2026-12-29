'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseFrontmatter, convertObsidianSyntax, escapeTablePipes, normalizeYamlValue } = require('../lib/obsidian');

test('parseFrontmatter: extracts YAML fields and strips the block', () => {
  const input = '---\ntitle: 我的笔记\ndate: 2026-08-18\ntags: [技术, 前端]\n---\n\n# 正文\n';
  const { frontmatter, content } = parseFrontmatter(input);
  assert.equal(frontmatter.title, '我的笔记');
  assert.deepEqual(frontmatter.tags, ['技术', '前端']);
  assert.match(content, /# 正文/);
});

test('parseFrontmatter: no frontmatter returns content unchanged', () => {
  const input = '# 没有 frontmatter 的文章\n\n正文内容';
  const { frontmatter, content } = parseFrontmatter(input);
  assert.deepEqual(frontmatter, {});
  assert.equal(content, input);
});

test('parseFrontmatter: BOM is stripped', () => {
  const input = '\uFEFF---\ntitle: BOM\n---\n正文';
  const { frontmatter, content } = parseFrontmatter(input);
  assert.equal(frontmatter.title, 'BOM');
  assert.equal(content, '正文');
});

test('parseFrontmatter: invalid YAML falls back to empty frontmatter', () => {
  const input = '---\ntitle: [unclosed\n---\n正文';
  const { frontmatter, content } = parseFrontmatter(input);
  assert.deepEqual(frontmatter, {});
  assert.equal(content, '正文');
});

test('convertObsidianSyntax: wiki links map to /post/:id via slugToIdMap', () => {
  const out = convertObsidianSyntax('[[另一篇笔记]] 和 [[笔记|别名]]', { '另一篇笔记': 42 });
  assert.equal(out, '[另一篇笔记](/post/42) 和 [别名](/post/笔记)');
});

test('convertObsidianSyntax: wiki link map entries carry category and privacy for canonical paths', () => {
  const map = {
    'note-slug': { id: 8, category: 'note', is_private: 0 },
    'private-slug': { id: 9, category: 'article', is_private: 1 }
  };
  const out = convertObsidianSyntax('[[note-slug]] 和 [[private-slug#小节]]', map);
  assert.equal(out, '[note-slug](/notes/8) 和 [private-slug#小节](/private/9#heading-小节)');
});

test('convertObsidianSyntax: same-note heading links become in-page anchors', () => {
  const out = convertObsidianSyntax('[[#1. Git 快速开始]] 和 [[#配置|别名]]');
  assert.equal(out, '[#1. Git 快速开始](#heading-1-git-快速开始) 和 [别名](#heading-配置)');
});

test('convertObsidianSyntax: cross-note heading links keep the post and add an anchor', () => {
  const out = convertObsidianSyntax('[[另一篇笔记#安装步骤]]', { '另一篇笔记': 42 });
  assert.equal(out, '[另一篇笔记#安装步骤](/post/42#heading-安装步骤)');
});

test('convertObsidianSyntax: image embeds become /uploads references', () => {
  const out = convertObsidianSyntax('![[diagram.png]] 和 ![[notes.pdf]]');
  assert.match(out, /!\[diagram\.png\]\(\/uploads\/diagram\.png\)/);
  assert.match(out, /\[notes\.pdf\]\(\/uploads\/notes\.pdf\)/);
});

test('convertObsidianSyntax: callout becomes blockquote with icon', () => {
  const out = convertObsidianSyntax('> [!warning] 注意\n> 这是一条警告');
  assert.match(out, /^> ⚠️ \*\*WARNING\*\* 注意\n> 这是一条警告/);
});

test('convertObsidianSyntax: table pipes are escaped', () => {
  const out = convertObsidianSyntax('| 名称 | 值 |\n| --- | --- |\n| a|b | c |');
  assert.ok(out.includes('a\\|b'));
});

test('convertObsidianSyntax: multi-column separator rows are not escaped', () => {
  const out = convertObsidianSyntax('| a | b | c |\n|------|------|------|\n| 1 | 2 | 3 |');
  assert.ok(out.includes('|------|------|------|'));
  assert.ok(!out.includes('\\|'));
});

test('convertObsidianSyntax: real 4-column report table renders as table', () => {
  const md = `| 场景 | 根因一（端口丢失） | 根因二（域名信任） | 影响 |
|------|------------------|------------------|------|
| 内网 IP 直连 | ✓ | ✗ | 403 |
| 域名访问 | ✓ | ✓ | 403 |`;
  const out = convertObsidianSyntax(md);
  assert.ok(out.includes('|------|------------------|------------------|------|'));
  assert.ok(!out.includes('\\|'));
});

test('escapeTablePipes: preserves already-escaped pipes', () => {
  assert.equal(escapeTablePipes('| a\\|b | c |'), '| a\\|b | c |');
});

test('convertObsidianSyntax: wiki links inside table cells are converted', () => {
  const out = convertObsidianSyntax('| 笔记 | 链接 |\n|---|---|\n| [[Some Note]] | b |');
  assert.ok(out.includes('[Some Note](/post/some-note)'), 'wiki link converted to markdown link');
  assert.ok(!out.includes('[[Some Note]]'), 'no raw wiki syntax left');
});

test('convertObsidianSyntax: alias pipe in table cell is consumed, not escaped', () => {
  const out = convertObsidianSyntax('| 链接 | 值 |\n|---|---|\n| [[Link|Alias]] | 1 |');
  assert.ok(out.includes('[Alias](/post/link)'), 'alias link converted');
  assert.ok(!out.includes('\\|'), 'no escaped pipes left behind');
});

test('convertObsidianSyntax: embeds inside table cells are converted', () => {
  const out = convertObsidianSyntax('| 图 | 说明 |\n|---|---|\n| ![[img.png]] | 示例 |');
  assert.ok(out.includes('![img.png](/uploads/img.png)'), 'embed converted to image reference');
});

test('convertObsidianSyntax: table conversion is idempotent (client+server double run)', () => {
  const once = convertObsidianSyntax('| [[Note]] | a|b |\n|---|---|\n| 1 | 2 |');
  const twice = convertObsidianSyntax(once);
  assert.equal(once, twice, 'double conversion must not change output');
});

test('normalizeYamlValue: converts Date instances to ISO strings', () => {
  const d = new Date('2026-01-02T03:04:05Z');
  assert.equal(normalizeYamlValue(d), '2026-01-02T03:04:05.000Z');
  assert.equal(normalizeYamlValue('plain'), 'plain');
});
