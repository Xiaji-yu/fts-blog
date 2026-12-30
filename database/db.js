'use strict';
/**
 * Centralized database access layer backed by SQLCipher-encrypted SQLite
 * (better-sqlite3-multiple-ciphers).
 *
 * - Single encrypted database handle, opened lazily on first queued operation.
 * - All operations serialized through a queue to keep transaction boundaries
 *   and connection setup ordered.
 * - Plaintext databases are migrated atomically before being opened.
 */
const fs = require('fs');
const path = require('path');
const config = require('../config/loader');
const { resolveKey } = require('./key');
const {
  inspectDatabaseFile,
  openNewEncryptedDatabase,
  openExistingEncryptedDatabase,
  migratePlaintextDatabase,
} = require('./crypto');

const DB_PATH = process.env.FTS_DB_PATH
  ? path.resolve(process.env.FTS_DB_PATH)
  : path.join(__dirname, '..', config.database.path);

let db = null;
const opQueue = [];
let processing = false;

function databasePath() {
  return DB_PATH;
}

function ensureDb() {
  if (db) return db;

  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const state = inspectDatabaseFile(DB_PATH);
  const allowGenerate = state === 'missing' || state === 'empty' || state === 'plaintext';
  const keyInfo = resolveKey({ env: process.env, dbPath: DB_PATH, allowGenerate });

  if (keyInfo.source === 'generated') {
    console.log(`✓ Generated database encryption key at ${keyInfo.keyPath}`);
  }
  if (keyInfo.warning) {
    console.warn('⚠ ' + keyInfo.warning);
  }

  if (state === 'missing' || state === 'empty') {
    db = openNewEncryptedDatabase(DB_PATH, keyInfo.key);
  } else if (state === 'plaintext') {
    migratePlaintextDatabase(DB_PATH, keyInfo.key);
    db = openExistingEncryptedDatabase(DB_PATH, keyInfo.key);
  } else {
    db = openExistingEncryptedDatabase(DB_PATH, keyInfo.key);
  }
  return db;
}

function enqueue(task) {
  return new Promise((resolve, reject) => {
    opQueue.push({ task, resolve, reject });
    drain();
  });
}

async function drain() {
  if (processing) return;
  processing = true;
  try {
    while (opQueue.length) {
      const { task, resolve, reject } = opQueue.shift();
      try {
        resolve(await task());
      } catch (err) {
        reject(err);
      }
    }
  } finally {
    processing = false;
  }
}

function normalizeParams(params = []) {
  return params.map((value) => (value === undefined ? null : value));
}

function execWithHandle(handle, sql, params) {
  const stmt = handle.prepare(sql);
  const columns = stmt.columns().map((column) => column.name);
  const values = stmt.raw().all(...normalizeParams(params));
  return values.length ? [{ columns, values }] : [];
}

/**
 * Read-only query. Returns the same [{ columns, values }] shape as sql.js exec.
 */
async function exec(sql, params = []) {
  return enqueue(async () => {
    const handle = ensureDb();
    return execWithHandle(handle, sql, params);
  });
}

/**
 * Write query.
 */
async function run(sql, params = []) {
  return enqueue(async () => {
    const handle = ensureDb();
    const info = handle.prepare(sql).run(...normalizeParams(params));
    return { changes: info.changes };
  });
}

/**
 * Run a group of statements atomically.
 * fn receives a tx object with exec/run/lastInsertRowid. On success the
 * transaction commits; on error it rolls back and re-throws.
 */
async function transaction(fn) {
  return enqueue(async () => {
    const handle = ensureDb();
    const tx = {
      exec: (sql, params = []) => execWithHandle(handle, sql, params),
      run: (sql, params = []) => {
        const info = handle.prepare(sql).run(...normalizeParams(params));
        return { changes: info.changes };
      },
      lastInsertRowid: () => handle.prepare('SELECT last_insert_rowid() AS id').raw().get()[0],
    };

    handle.exec('BEGIN IMMEDIATE');
    try {
      const result = await fn(tx);
      handle.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        handle.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  });
}

module.exports = { exec, run, transaction, databasePath };
