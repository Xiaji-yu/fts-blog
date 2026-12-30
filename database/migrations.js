'use strict';
/**
 * Minimal sequential schema migrations backed by a schema_migrations table.
 */
const db = require('./db');

const migrations = [
  {
    version: 1,
    name: 'create initial schema',
    up: (tx) => {
      tx.run(`
        CREATE TABLE IF NOT EXISTS users (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          username TEXT UNIQUE NOT NULL,
          password_hash TEXT NOT NULL,
          role TEXT DEFAULT 'admin',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);
      tx.run(`
        CREATE TABLE IF NOT EXISTS posts (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          title TEXT NOT NULL,
          title_en TEXT,
          slug TEXT UNIQUE NOT NULL,
          content TEXT NOT NULL,
          excerpt TEXT,
          cover_image TEXT,
          published BOOLEAN DEFAULT 0,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);
      tx.run(`
        CREATE TABLE IF NOT EXISTS tags (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT UNIQUE NOT NULL
        )
      `);
      tx.run(`
        CREATE TABLE IF NOT EXISTS post_tags (
          post_id INTEGER REFERENCES posts(id),
          tag_id INTEGER REFERENCES tags(id),
          PRIMARY KEY (post_id, tag_id)
        )
      `);
    }
  },
  {
    version: 2,
    name: 'add view_count to posts',
    up: (tx) => {
      const cols = tx.exec('PRAGMA table_info(posts)');
      const names = cols[0] ? cols[0].values.map((r) => r[1]) : [];
      if (!names.includes('view_count')) {
        tx.run('ALTER TABLE posts ADD COLUMN view_count INTEGER NOT NULL DEFAULT 0');
      }
    }
  },
  {
    version: 3,
    name: 'add soft delete to posts',
    up: (tx) => {
      const cols = tx.exec('PRAGMA table_info(posts)');
      const names = cols[0] ? cols[0].values.map((r) => r[1]) : [];
      if (names.includes('deleted_at')) return;

      // Rebuild the table so slug uniqueness only applies to active posts.
      // A soft-deleted post must not reserve its slug forever.
      tx.run(`
        CREATE TABLE posts_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          title TEXT NOT NULL,
          title_en TEXT,
          slug TEXT NOT NULL,
          content TEXT NOT NULL,
          excerpt TEXT,
          cover_image TEXT,
          published BOOLEAN DEFAULT 0,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          view_count INTEGER NOT NULL DEFAULT 0,
          deleted_at DATETIME,
          deleted_by TEXT
        )
      `);
      tx.run(`
        INSERT INTO posts_new
          (id, title, title_en, slug, content, excerpt, cover_image, published,
           created_at, updated_at, view_count)
        SELECT id, title, title_en, slug, content, excerpt, cover_image, published,
               created_at, updated_at, view_count
        FROM posts
      `);
      tx.run('DROP TABLE posts');
      tx.run('ALTER TABLE posts_new RENAME TO posts');
      tx.run('CREATE UNIQUE INDEX idx_posts_slug_active ON posts(slug) WHERE deleted_at IS NULL');
      tx.run('CREATE INDEX idx_posts_deleted_at ON posts(deleted_at)');
      tx.run("DELETE FROM sqlite_sequence WHERE name = 'posts_new'");
      tx.run("INSERT INTO sqlite_sequence (name, seq) SELECT 'posts', COALESCE(MAX(id), 0) FROM posts WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'posts')");
      tx.run("UPDATE sqlite_sequence SET seq = (SELECT COALESCE(MAX(id), 0) FROM posts) WHERE name = 'posts'");
    }
  },
  {
    version: 4,
    name: 'add category to posts',
    up: (tx) => {
      const cols = tx.exec('PRAGMA table_info(posts)');
      const names = cols[0] ? cols[0].values.map((r) => r[1]) : [];
      if (!names.includes('category')) {
        tx.run("ALTER TABLE posts ADD COLUMN category TEXT NOT NULL DEFAULT 'article'");
      }
      tx.run(`CREATE INDEX IF NOT EXISTS idx_posts_published_category
              ON posts(published, category, created_at) WHERE deleted_at IS NULL`);
    }
  },
  {
    version: 5,
    name: 'add private posts, shares and settings',
    up: (tx) => {
      const cols = tx.exec('PRAGMA table_info(posts)');
      const names = cols[0] ? cols[0].values.map((r) => r[1]) : [];
      if (!names.includes('is_private')) {
        tx.run('ALTER TABLE posts ADD COLUMN is_private INTEGER NOT NULL DEFAULT 0');
      }
      tx.run(`
        CREATE TABLE IF NOT EXISTS post_shares (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          post_id INTEGER NOT NULL,
          share_code TEXT NOT NULL UNIQUE,
          token_hash TEXT NOT NULL,
          expires_at TEXT,
          max_uses INTEGER,
          use_count INTEGER NOT NULL DEFAULT 0,
          revoked_at TEXT,
          created_at TEXT NOT NULL,
          created_by TEXT,
          last_used_at TEXT
        )
      `);
      tx.run('CREATE INDEX IF NOT EXISTS idx_post_shares_post_id ON post_shares(post_id)');
      tx.run(`
        CREATE TABLE IF NOT EXISTS settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at TEXT,
          updated_by TEXT
        )
      `);
      tx.run("UPDATE users SET role = 'superadmin' WHERE role IS NULL OR role = 'admin'");
    }
  }
];

async function migrate() {
  return db.transaction(async (tx) => {
    tx.run(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    const appliedResult = tx.exec('SELECT version FROM schema_migrations');
    const applied = new Set(appliedResult[0] ? appliedResult[0].values.map((r) => r[0]) : []);
    for (const m of migrations) {
      if (applied.has(m.version)) continue;
      await m.up(tx);
      tx.run('INSERT INTO schema_migrations (version, name) VALUES (?, ?)', [m.version, m.name]);
      console.log(`✓ Migration ${m.version} applied: ${m.name}`);
    }
  });
}

module.exports = { migrate, migrations };
