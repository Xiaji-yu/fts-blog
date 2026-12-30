const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { parseKeyHex, resolveKey, defaultKeyPath } = require('../database/key');

const HEX_A = 'ab'.repeat(32);
const HEX_B = 'cd'.repeat(32);

function tempDir(t) {
  const root = path.join(__dirname, '.tmp');
  fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'db-key-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('parseKeyHex trims a 64-char hex key and rejects malformed keys', () => {
  assert.equal(parseKeyHex(`  ${HEX_A}\n`).length, 32);
  assert.throws(() => parseKeyHex('xyz'));
  assert.throws(() => parseKeyHex(HEX_A.slice(0, 63)));
});

test('FTS_DB_KEY takes precedence over FTS_DB_KEY_FILE and the implicit key file', (t) => {
  const dir = tempDir(t);
  const keyFile = path.join(dir, 'explicit.key');
  fs.writeFileSync(keyFile, HEX_B);
  const dbPath = path.join(dir, 'blog.db');
  fs.writeFileSync(`${dbPath}.key`, HEX_B);

  const result = resolveKey({
    env: { FTS_DB_KEY: ` ${HEX_A}\n`, FTS_DB_KEY_FILE: keyFile, FTS_DB_PATH: dbPath },
    dbPath,
  });

  assert.equal(result.source, 'env');
  assert.equal(result.keyPath, null);
  assert.deepEqual(result.key, Buffer.from(HEX_A, 'hex'));
});

test('FTS_DB_KEY_FILE reads an existing file and never generates a missing one', (t) => {
  const dir = tempDir(t);
  const keyFile = path.join(dir, 'explicit.key');
  fs.writeFileSync(keyFile, `${HEX_B}\n`);
  const dbPath = path.join(dir, 'blog.db');

  const existing = resolveKey({ env: { FTS_DB_KEY_FILE: keyFile }, dbPath });
  assert.equal(existing.source, 'file');
  assert.equal(existing.keyPath, path.resolve(keyFile));
  assert.deepEqual(existing.key, Buffer.from(HEX_B, 'hex'));

  const missing = path.join(dir, 'missing.key');
  assert.throws(
    () => resolveKey({ env: { FTS_DB_KEY_FILE: missing }, dbPath, allowGenerate: true }),
    /密钥文件不存在/
  );
  assert.equal(fs.existsSync(missing), false);
});

test('implicit key path derives from FTS_DB_PATH and generates a secure key only when allowed', (t) => {
  const dir = tempDir(t);
  const dbPath = path.join(dir, 'blog.db');
  const keyPath = `${dbPath}.key`;

  assert.throws(
    () => resolveKey({ env: { FTS_DB_PATH: dbPath }, dbPath, allowGenerate: false }),
    /数据库解密密钥不存在/
  );
  assert.equal(fs.existsSync(keyPath), false);

  const generated = resolveKey({ env: { FTS_DB_PATH: dbPath }, dbPath, allowGenerate: true });
  assert.equal(generated.source, 'generated');
  assert.equal(generated.keyPath, keyPath);
  assert.equal(generated.key.length, 32);
  assert.match(fs.readFileSync(keyPath, 'utf8'), /^[0-9a-f]{64}$/);
  assert.equal(fs.statSync(keyPath).mode & 0o077, 0);

  const loaded = resolveKey({ env: { FTS_DB_PATH: dbPath }, dbPath, allowGenerate: false });
  assert.equal(loaded.source, 'file');
  assert.equal(loaded.keyPath, keyPath);
  assert.deepEqual(loaded.key, generated.key);
  assert.equal(loaded.warning, null);

  fs.chmodSync(keyPath, 0o644);
  const loose = resolveKey({ env: { FTS_DB_PATH: dbPath }, dbPath });
  assert.ok(loose.warning);
  assert.match(loose.warning, /chmod 600/);
});

test('defaultKeyPath points to the per-user config directory', () => {
  assert.ok(defaultKeyPath().endsWith(path.join('.config', 'fts-blog', 'db.key')));
});

test('an invalid FTS_DB_KEY throws without creating an implicit key file', (t) => {
  const dir = tempDir(t);
  const dbPath = path.join(dir, 'blog.db');

  assert.throws(
    () => resolveKey({ env: { FTS_DB_KEY: 'not-a-key', FTS_DB_PATH: dbPath }, dbPath, allowGenerate: true }),
    /密钥格式错误/
  );
  assert.equal(fs.existsSync(`${dbPath}.key`), false);
});

test('empty or whitespace explicit key settings fail without falling back or generating keys', (t) => {
  const dir = tempDir(t);
  const keyFile = path.join(dir, 'explicit.key');
  fs.writeFileSync(keyFile, HEX_B);
  const dbPath = path.join(dir, 'blog.db');
  const implicitPath = `${dbPath}.key`;

  for (const value of ['', '   ']) {
    assert.throws(
      () =>
        resolveKey({
          env: { FTS_DB_KEY: value, FTS_DB_KEY_FILE: keyFile, FTS_DB_PATH: dbPath },
          dbPath,
          allowGenerate: true,
        }),
      /密钥格式错误/
    );
    assert.equal(fs.existsSync(implicitPath), false);

    assert.throws(
      () =>
        resolveKey({
          env: { FTS_DB_KEY_FILE: value, FTS_DB_PATH: dbPath },
          dbPath,
          allowGenerate: true,
        }),
      /FTS_DB_KEY_FILE/
    );
    assert.equal(fs.existsSync(implicitPath), false);
  }

  fs.writeFileSync(implicitPath, HEX_B);
  assert.throws(
    () =>
      resolveKey({
        env: { FTS_DB_KEY: '', FTS_DB_PATH: dbPath },
        dbPath,
        allowGenerate: true,
      }),
    /密钥格式错误/
  );
  assert.throws(
    () =>
      resolveKey({
        env: { FTS_DB_KEY_FILE: '   ', FTS_DB_PATH: dbPath },
        dbPath,
        allowGenerate: true,
      }),
    /FTS_DB_KEY_FILE/
  );
  assert.equal(fs.readFileSync(implicitPath, 'utf8'), HEX_B);
});
