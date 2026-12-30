'use strict';
/**
 * MCP domain surface: tools, resources and prompts.
 *
 * Every handler receives the authenticated Express request via closure so it
 * can check the read-only flag, audit the call, and attach the client IP.
 */
const { McpServer, ResourceTemplate } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { z } = require('zod');
const config = require('../config/loader');
const postsService = require('../services/posts');
const uploadsService = require('../services/uploads');
const statsService = require('../services/stats');
const { CATEGORY_ARTICLE, CATEGORY_NOTE } = require('../lib/categories');
const importService = require('../services/import');
const audit = require('./audit');

const WRITE_TOOLS = new Set([
  'create_post',
  'update_post',
  'delete_post',
  'restore_post',
  'create_tag',
  'upload_image',
  'delete_upload',
  'import_obsidian'
]);

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false
};

function postSummary(post) {
  const { content, ...summary } = post;
  return summary;
}

function textResult(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return { content: [{ type: 'text', text }] };
}

function errorResult(err) {
  return {
    content: [{ type: 'text', text: err && err.message ? err.message : 'Request failed' }],
    isError: true
  };
}

function notFound(message = 'Not found') {
  const err = new Error(message);
  err.code = 'NOT_FOUND';
  return err;
}

function wrapTool(req, name, handler) {
  return async (args = {}) => {
    const started = Date.now();
    try {
      if (req.mcpReadonly && WRITE_TOOLS.has(name)) {
        const err = new Error('This token is read-only');
        err.code = 'FORBIDDEN';
        throw err;
      }
      const result = await handler(args);
      audit.record({
        requestId: req.mcpRequestId,
        tokenId: req.mcpTokenId,
        tokenName: req.mcpToken && req.mcpToken.name,
        ip: req.mcpIp,
        viaProxy: req.mcpViaProxy,
        tool: name,
        readonly: req.mcpReadonly,
        args,
        status: 'ok',
        durationMs: Date.now() - started
      });
      return textResult(result);
    } catch (err) {
      audit.record({
        requestId: req.mcpRequestId,
        tokenId: req.mcpTokenId,
        tokenName: req.mcpToken && req.mcpToken.name,
        ip: req.mcpIp,
        viaProxy: req.mcpViaProxy,
        tool: name,
        readonly: req.mcpReadonly,
        args,
        status: 'error',
        durationMs: Date.now() - started,
        error: err.message
      });
      return errorResult(err);
    }
  };
}

function buildServer(req) {
  const server = new McpServer(
    { name: 'fts-blog', version: '1.0.0' },
    {
      instructions: [
        'FTS-BLOG MCP server. Tools operate on a blueprint-style Markdown blog.',
        'Writes require a non-read-only token. Deletes move posts to a 30-day recycle bin; use restore_post to undo.',
        'Prefer create_post/update_post with Markdown content. import_obsidian accepts one Markdown document with optional frontmatter.',
        'Upload images with base64 data; the server validates extension, MIME and magic bytes.'
      ].join(' ')
    }
  );

  // ---------- Posts ----------
  server.registerTool('list_posts', {
    description: 'List post summaries with pagination (superadmin view: public, private and draft posts; filter with visibility). Use get_post or get_post_by_id to read Markdown content.',
    inputSchema: {
      page: z.number().int().min(1).optional().describe('Page number, default 1'),
      limit: z.number().int().min(1).max(100).optional().describe('Page size, default 10'),
      category: z.enum([CATEGORY_ARTICLE, CATEGORY_NOTE]).optional().describe('Filter by category'),
      visibility: z.enum(['all', 'public', 'private', 'draft']).optional().describe('all (default), public, private or draft')
    },
    annotations: READ_ONLY_ANNOTATIONS
  }, wrapTool(req, 'list_posts', async ({ page, limit, category, visibility }) => {
    const result = await postsService.listForAdmin({
      page,
      limit: limit || config.pagination.defaultLimit,
      category,
      visibility
    });
    return {
      ...result,
      posts: result.posts.map(postSummary)
    };
  }));

  server.registerTool('get_post', {
    description: 'Get an active post by slug (public, private or draft), including Markdown content and tags.',
    inputSchema: {
      slug: z.string().min(1).describe('Post slug')
    },
    annotations: READ_ONLY_ANNOTATIONS
  }, wrapTool(req, 'get_post', async ({ slug }) => {
    const post = await postsService.getActiveBySlug(slug);
    if (!post) throw notFound('Post not found');
    return post;
  }));

  server.registerTool('get_post_by_id', {
    description: 'Get a post by numeric ID. Admin token required; set includeDeleted to inspect the recycle bin.',
    inputSchema: {
      id: z.number().int().positive(),
      includeDeleted: z.boolean().optional()
    },
    annotations: READ_ONLY_ANNOTATIONS
  }, wrapTool(req, 'get_post_by_id', async ({ id, includeDeleted }) => {
    const post = await postsService.getById(id, { includeDeleted: Boolean(includeDeleted) });
    if (!post) throw notFound('Post not found');
    return post;
  }));

  server.registerTool('create_post', {
    description: 'Create a post. slug allows lowercase letters, digits, hyphens and CJK characters. Set is_private=true for a private post (published=true makes it shareable).',
    inputSchema: {
      title: z.string().min(1).max(200),
      slug: z.string().min(1),
      content: z.string().min(1).describe('Markdown content'),
      title_en: z.string().optional(),
      excerpt: z.string().optional(),
      tags: z.array(z.string()).optional(),
      category: z.enum([CATEGORY_ARTICLE, CATEGORY_NOTE]).optional().describe('article (default) or note'),
      published: z.boolean().optional(),
      is_private: z.boolean().optional().describe('Private post (hidden from public pages, reachable by share link/universal password)')
    }
  }, wrapTool(req, 'create_post', async (args) => {
    const id = await postsService.createPost(args, {
      maxContentBytes: config.mcp.maxContentBytes
    });
    return { id, message: 'Post created' };
  }));

  server.registerTool('update_post', {
    description: 'Update a post by ID. Omitted fields keep their current value (the service does a read-merge-write).',
    inputSchema: {
      id: z.number().int().positive(),
      title: z.string().min(1).max(200).optional(),
      slug: z.string().min(1).optional(),
      content: z.string().min(1).optional(),
      title_en: z.string().optional(),
      excerpt: z.string().optional(),
      tags: z.array(z.string()).optional(),
      category: z.enum([CATEGORY_ARTICLE, CATEGORY_NOTE]).optional().describe('article (default) or note'),
      published: z.boolean().optional(),
      is_private: z.boolean().optional().describe('Set false to make public; omit to keep current privacy')
    }
  }, wrapTool(req, 'update_post', async ({ id, ...patch }) => {
    const existing = await postsService.getById(id);
    if (!existing) throw notFound('Post not found');
    const merged = {
      title: patch.title !== undefined ? patch.title : existing.title,
      slug: patch.slug !== undefined ? patch.slug : existing.slug,
      content: patch.content !== undefined ? patch.content : existing.content,
      title_en: patch.title_en !== undefined ? patch.title_en : existing.title_en,
      excerpt: patch.excerpt !== undefined ? patch.excerpt : existing.excerpt,
      tags: patch.tags !== undefined ? patch.tags : existing.tags,
      published: patch.published !== undefined ? patch.published : Boolean(existing.published),
      category: patch.category !== undefined ? patch.category : existing.category,
      is_private: patch.is_private !== undefined ? patch.is_private : Boolean(existing.is_private)
    };
    const updated = await postsService.updatePost(id, merged, {
      maxContentBytes: config.mcp.maxContentBytes
    });
    if (!updated) throw notFound('Post not found');
    return { id, message: 'Post updated' };
  }));

  server.registerTool('delete_post', {
    description: 'Move a post to the recycle bin (soft delete). Use restore_post to undo.',
    inputSchema: {
      id: z.number().int().positive()
    }
  }, wrapTool(req, 'delete_post', async ({ id }) => {
    const existing = await postsService.getById(id, { includeDeleted: true });
    if (!existing) throw notFound('Post not found');
    if (existing.deleted_at) {
      return { id, message: 'Post is already in the recycle bin' };
    }
    const deleted = await postsService.softDeletePost(id, req.mcpTokenId || 'mcp');
    if (!deleted) throw notFound('Post not found');
    return { id, message: 'Post moved to recycle bin' };
  }));

  server.registerTool('restore_post', {
    description: 'Restore a soft-deleted post. Fails if another active post now uses the same slug.',
    inputSchema: {
      id: z.number().int().positive()
    }
  }, wrapTool(req, 'restore_post', async ({ id }) => {
    const result = await postsService.restorePost(id);
    if (!result.ok) {
      if (result.reason === 'slug-conflict') {
        throw new Error('The original slug is already used by another active post');
      }
      throw notFound('Deleted post not found');
    }
    return { id, message: 'Post restored' };
  }));

  // ---------- Tags ----------
  server.registerTool('list_tags', {
    description: 'List tags with post counts (superadmin view includes private and draft posts).',
    inputSchema: {},
    annotations: READ_ONLY_ANNOTATIONS
  }, wrapTool(req, 'list_tags', async () => {
    return { tags: await postsService.listAdminTags() };
  }));

  server.registerTool('create_tag', {
    description: 'Create a tag if it does not already exist.',
    inputSchema: {
      name: z.string().min(1).max(100)
    }
  }, wrapTool(req, 'create_tag', async ({ name }) => {
    const tag = await postsService.createTag(name);
    return { name: tag, message: 'Tag created' };
  }));

  // ---------- Uploads ----------
  server.registerTool('upload_image', {
    description: 'Upload an image as base64. Max 5 MB decoded; jpeg/png/gif/webp only.',
    inputSchema: {
      filename: z.string().min(1).max(255).describe('Original filename including extension'),
      data: z.string().min(1).describe('Base64 data, optionally a data: URI'),
      alt: z.string().max(200).optional()
    }
  }, wrapTool(req, 'upload_image', async (args) => {
    return uploadsService.saveBase64Image(args);
  }));

  server.registerTool('list_uploads', {
    description: 'List uploaded images.',
    inputSchema: {},
    annotations: READ_ONLY_ANNOTATIONS
  }, wrapTool(req, 'list_uploads', async () => {
    return { uploads: uploadsService.listUploads() };
  }));

  server.registerTool('delete_upload', {
    description: 'Delete an uploaded image by filename. The blog admin UI is the only way to purge posts permanently.',
    inputSchema: {
      filename: z.string().min(1).max(255)
    }
  }, wrapTool(req, 'delete_upload', async ({ filename }) => {
    const deleted = uploadsService.deleteUpload(filename);
    if (!deleted) throw notFound('File not found');
    return { filename, message: 'File deleted' };
  }));

  // ---------- Stats / import ----------
  server.registerTool('stats', {
    description: 'Site statistics (superadmin view): published posts including private, drafts, recycle bin, private count, tags, views, characters and last update.',
    inputSchema: {},
    annotations: READ_ONLY_ANNOTATIONS
  }, wrapTool(req, 'stats', async () => {
    return statsService.getAdminStats();
  }));

  server.registerTool('import_obsidian', {
    description: 'Import one Obsidian Markdown document (frontmatter, wiki links, image embeds and callouts are converted). Same filename upserts an existing post by slug.',
    inputSchema: {
      filename: z.string().min(1).max(255).describe('Original .md filename; its basename becomes the slug'),
      content: z.string().min(1).describe('Raw Markdown, optionally with YAML frontmatter'),
      frontmatter: z.record(z.any()).optional().describe('Optional frontmatter overrides')
    }
  }, wrapTool(req, 'import_obsidian', async ({ filename, content, frontmatter }) => {
    const slugMap = await importService.buildSlugMap();
    const result = await importService.importMarkdownFile({
      filename,
      content,
      frontmatter,
      slugMap,
      maxContentBytes: config.mcp.maxContentBytes
    });
    postsService.invalidatePublicCache();
    return {
      id: result.postId,
      slug: result.slug,
      title: result.title,
      updated: result.updated
    };
  }));

  // ---------- Resources ----------
  server.registerResource('recent-posts', 'ftsblog://posts/recent', {
    title: 'Recent posts',
    description: 'The latest 20 active posts as JSON (superadmin view includes private and draft posts)',
    mimeType: 'application/json'
  }, async (uri) => {
    const result = await postsService.listForAdmin({ page: 1, limit: 20 });
    const data = {
      ...result,
      posts: result.posts.map(postSummary)
    };
    return {
      contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }]
    };
  });

  server.registerResource('tags', 'ftsblog://tags', {
    title: 'Tags',
    description: 'All tags with post counts (superadmin view includes private and draft posts)',
    mimeType: 'application/json'
  }, async (uri) => {
    return {
      contents: [{
        uri: uri.href,
        mimeType: 'application/json',
        text: JSON.stringify({ tags: await postsService.listAdminTags() }, null, 2)
      }]
    };
  });

  server.registerResource('stats', 'ftsblog://stats', {
    title: 'Site statistics',
    description: 'Admin view: counts including private posts, drafts and recycle bin, aggregate views',
    mimeType: 'application/json'
  }, async (uri) => {
    return {
      contents: [{
        uri: uri.href,
        mimeType: 'application/json',
        text: JSON.stringify(await statsService.getAdminStats(), null, 2)
      }]
    };
  });

  server.registerResource(
    'post',
    new ResourceTemplate('ftsblog://posts/{slug}', { list: undefined }),
    {
      title: 'Post by slug',
      description: 'Markdown content of one active post (superadmin view includes private and draft posts)',
      mimeType: 'text/markdown'
    },
    async (uri, variables) => {
      const post = await postsService.getActiveBySlug(String(variables.slug));
      if (!post) throw notFound('Post not found');
      return {
        contents: [{
          uri: uri.href,
          mimeType: 'text/markdown',
          text: post.content
        }]
      };
    }
  );

  // ---------- Prompts ----------
  server.registerPrompt('write-post', {
    description: 'Draft a blog post in the site Markdown style',
    argsSchema: {
      topic: z.string().describe('What the post should be about'),
      tone: z.string().optional().describe('e.g. tutorial, note, opinion'),
      length: z.string().optional().describe('e.g. short, medium, long')
    }
  }, ({ topic, tone, length }) => ({
    messages: [{
      role: 'user',
      content: {
        type: 'text',
        text: [
          `Write a Markdown blog post about: ${topic}`,
          `Tone: ${tone || 'technical note'}. Length: ${length || 'medium'}.`,
          'Include a level-2 heading structure, fenced code blocks where useful, and a short excerpt.',
          'When the draft is ready, call create_post with title, slug, content, tags and published=false for review.'
        ].join('\n')
      }
    }]
  }));

  server.registerPrompt('import-obsidian', {
    description: 'Convert an Obsidian note into the blog format',
    argsSchema: {
      filename: z.string().describe('Original .md filename')
    }
  }, ({ filename }) => ({
    messages: [{
      role: 'user',
      content: {
        type: 'text',
        text: `Read the Obsidian note "${filename}" and call import_obsidian with its raw Markdown and frontmatter. Do not pre-convert wiki links or callouts; the server handles that.`
      }
    }]
  }));

  server.registerPrompt('seo-review', {
    description: 'Review a post title, slug and excerpt for clarity and searchability',
    argsSchema: {
      slug: z.string().describe('Post slug to review')
    }
  }, ({ slug }) => ({
    messages: [{
      role: 'user',
      content: {
        type: 'text',
        text: `Call get_post for slug "${slug}", then review its title, slug, excerpt and headings. Suggest concrete improvements in Chinese, and only call update_post after the user approves.`
      }
    }]
  }));

  return server;
}

module.exports = { buildServer, WRITE_TOOLS };
