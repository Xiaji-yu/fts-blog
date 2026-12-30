const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const KEY_PATTERN = /^[0-9a-fA-F]{64}$/;

function parseKeyHex(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!KEY_PATTERN.test(trimmed)) {
    throw new Error('数据库密钥格式错误：需要 64 位十六进制字符串');
  }
  return Buffer.from(trimmed, 'hex');
}

function defaultKeyPath() {
  return path.join(os.homedir(), '.config', 'fts-blog', 'db.key');
}

function permissionWarning(keyPath) {
  if (process.platform === 'win32') return null;
  const mode = fs.statSync(keyPath).mode & 0o777;
  if ((mode & 0o077) === 0) return null;
  const rendered = mode.toString(8).padStart(4, '0');
  return `密钥文件权限过宽: ${keyPath}（当前 ${rendered}），建议 chmod 600`;
}

function readKeyFile(keyPath) {
  if (!fs.existsSync(keyPath)) {
    throw new Error(`密钥文件不存在: ${keyPath}`);
  }
  const key = parseKeyHex(fs.readFileSync(keyPath, 'utf8'));
  return {
    key,
    source: 'file',
    keyPath,
    warning: permissionWarning(keyPath),
  };
}

function resolveKey({ env = process.env, dbPath, allowGenerate = false } = {}) {
  if (env.FTS_DB_KEY !== undefined) {
    return {
      key: parseKeyHex(env.FTS_DB_KEY),
      source: 'env',
      keyPath: null,
      warning: null,
    };
  }

  if (env.FTS_DB_KEY_FILE !== undefined) {
    if (typeof env.FTS_DB_KEY_FILE !== 'string' || env.FTS_DB_KEY_FILE.trim() === '') {
      throw new Error('FTS_DB_KEY_FILE 不能为空');
    }
    return readKeyFile(path.resolve(env.FTS_DB_KEY_FILE.trim()));
  }

  const implicitPath = env.FTS_DB_PATH
    ? `${path.resolve(env.FTS_DB_PATH)}.key`
    : defaultKeyPath();

  if (fs.existsSync(implicitPath)) {
    return readKeyFile(implicitPath);
  }

  if (!allowGenerate) {
    throw new Error(`数据库解密密钥不存在: ${implicitPath}`);
  }

  fs.mkdirSync(path.dirname(implicitPath), { recursive: true, mode: 0o700 });
  const hex = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(implicitPath, hex, { flag: 'wx', mode: 0o600 });
  return {
    key: Buffer.from(hex, 'hex'),
    source: 'generated',
    keyPath: implicitPath,
    warning: null,
  };
}

module.exports = { parseKeyHex, defaultKeyPath, resolveKey };
