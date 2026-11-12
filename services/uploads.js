'use strict';
/**
 * Upload domain layer, shared by the multipart HTTP route and the MCP
 * base64 upload tool. Extension, MIME and magic-byte checks live here.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config/loader');

const UPLOAD_DIR = path.join(__dirname, '..', config.upload.directory || 'uploads');
const MAX_UPLOAD_BYTES = (config.upload.maxFileSizeMB || 5) * 1024 * 1024;

if (!fs.existsSync(UPLOAD_DIR)) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

const allowedTypes = config.upload.allowedTypes.join('|');
const EXT_REGEX = new RegExp(`^\\.(${allowedTypes})$`, 'i');
const MIME_REGEX = new RegExp(`^image/(${allowedTypes})$`, 'i');

const IMAGE_SIGNATURES = [
  { format: 'jpeg', test: (b) => b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF },
  { format: 'png', test: (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47 },
  { format: 'gif', test: (b) => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 },
  {
    format: 'webp',
    test: (b) => b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50
  }
];

function verifyImageFile(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, buf, 0, 16, 0);
    return IMAGE_SIGNATURES.some((sig) => sig.test(buf.subarray(0, bytesRead)));
  } finally {
    fs.closeSync(fd);
  }
}

function deleteFile(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

/**
 * Decode and persist a base64 image from an MCP client.
 * Returns { filename, path, size }.
 */
function saveBase64Image({ filename, data, alt }) {
  if (!filename || typeof filename !== 'string') {
    const err = new Error('filename is required');
    err.code = 'VALIDATION';
    throw err;
  }
  const base = path.basename(filename);
  if (base !== filename) {
    const err = new Error('Invalid filename');
    err.code = 'VALIDATION';
    throw err;
  }
  if (!EXT_REGEX.test(path.extname(base).toLowerCase())) {
    const err = new Error('Only image files are allowed');
    err.code = 'VALIDATION';
    throw err;
  }
  if (!data || typeof data !== 'string') {
    const err = new Error('data (base64) is required');
    err.code = 'VALIDATION';
    throw err;
  }

  const raw = data.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '');
  const buffer = Buffer.from(raw, 'base64');
  if (buffer.length === 0) {
    const err = new Error('File content is empty or invalid base64');
    err.code = 'VALIDATION';
    throw err;
  }
  if (buffer.length > MAX_UPLOAD_BYTES) {
    const err = new Error(`File exceeds the ${config.upload.maxFileSizeMB || 5} MB limit`);
    err.code = 'PAYLOAD_TOO_LARGE';
    throw err;
  }

  const suffix = Date.now() + '-' + crypto.randomBytes(8).toString('hex');
  const storedName = suffix + path.extname(base).toLowerCase();
  const finalPath = path.join(UPLOAD_DIR, storedName);
  const tmpPath = finalPath + '.tmp';

  fs.writeFileSync(tmpPath, buffer, { mode: 0o644 });
  try {
    if (!verifyImageFile(tmpPath)) {
      const err = new Error('File content is not a valid image');
      err.code = 'VALIDATION';
      throw err;
    }
    fs.renameSync(tmpPath, finalPath);
  } catch (err) {
    deleteFile(tmpPath);
    throw err;
  }

  return {
    filename: storedName,
    path: '/uploads/' + storedName,
    size: buffer.length,
    alt: alt ? String(alt).slice(0, 200) : null
  };
}

function listUploads() {
  return fs.readdirSync(UPLOAD_DIR)
    .filter((f) => EXT_REGEX.test(path.extname(f).toLowerCase()))
    .map((name) => {
      const stat = fs.statSync(path.join(UPLOAD_DIR, name));
      return {
        name,
        size: stat.size,
        mtime: stat.mtime.toISOString(),
        url: '/uploads/' + name
      };
    })
    .sort((a, b) => b.mtime.localeCompare(a.mtime));
}

function deleteUpload(filename) {
  const name = path.basename(String(filename || ''));
  if (!name || name !== filename) {
    const err = new Error('Invalid filename');
    err.code = 'VALIDATION';
    throw err;
  }
  if (!EXT_REGEX.test(path.extname(name).toLowerCase())) {
    const err = new Error('Invalid filename');
    err.code = 'VALIDATION';
    throw err;
  }
  const filePath = path.join(UPLOAD_DIR, name);
  if (!filePath.startsWith(UPLOAD_DIR)) {
    const err = new Error('Invalid filename');
    err.code = 'VALIDATION';
    throw err;
  }
  if (!fs.existsSync(filePath)) return false;
  fs.unlinkSync(filePath);
  return true;
}

module.exports = {
  UPLOAD_DIR,
  MAX_UPLOAD_BYTES,
  EXT_REGEX,
  MIME_REGEX,
  IMAGE_SIGNATURES,
  verifyImageFile,
  saveBase64Image,
  listUploads,
  deleteUpload
};
