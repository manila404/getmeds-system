'use strict';

/**
 * Local file storage, for development ONLY (Dec 4, 2026).
 *
 * On a laptop without the Supabase storage keys, uploads (payment proofs, customer documents, Marketing
 * Activity receipts) had nowhere to go. With LOCAL_FILE_STORAGE=true, paymentProofStorage.js saves them to a
 * folder on this computer instead, through the same two-step handshake the browser already uses:
 *
 *   1. the API hands out a signed upload URL   → PUT  /api/dev-storage/upload?path=…&exp=…&sig=…
 *   2. the browser PUTs the file there         → saved under LOCAL_FILE_STORAGE_DIR (default .local-storage/)
 *   3. reading back uses a signed link         → GET  /api/dev-storage/file?path=…&exp=…&sig=…
 *
 * Never on in production: isEnabled() is false whenever NODE_ENV=production, whatever the flag says.
 * Links are signed (HMAC with JWT_SECRET) and expire, so a path cannot be guessed or reused later.
 * Paths are checked to stay inside the folder.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');

const isEnabled = () =>
  String(process.env.LOCAL_FILE_STORAGE || '').toLowerCase() === 'true' && process.env.NODE_ENV !== 'production';

const root = () => path.resolve(process.env.LOCAL_FILE_STORAGE_DIR || path.join(__dirname, '..', '..', '.local-storage'));
const baseUrl = () => (process.env.LOCAL_FILE_STORAGE_URL || `http://localhost:${process.env.PORT || 4000}`).replace(/\/+$/, '');
const secret = () => process.env.JWT_SECRET || 'local-file-storage-dev';

const sign = (op, p, exp) => crypto.createHmac('sha256', secret()).update(`${op}\n${p}\n${exp}`).digest('base64url');

function fileFor(storagePath) {
  const p = String(storagePath || '');
  if (!p || p.includes('..') || path.isAbsolute(p) || p.includes('\0')) throw new Error('Invalid storage path.');
  const full = path.resolve(root(), p);
  if (!full.startsWith(root() + path.sep)) throw new Error('Invalid storage path.');
  return full;
}

function signedUrl(op, storagePath, ttlSeconds, extra = {}) {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const params = new URLSearchParams({ path: storagePath, exp: String(exp), sig: sign(op, storagePath, exp), ...extra });
  return `${baseUrl()}/api/dev-storage/${op === 'put' ? 'upload' : 'file'}?${params.toString()}`;
}

const uploadUrl = (storagePath) => signedUrl('put', storagePath, 15 * 60);
const viewUrl = (storagePath, ttlSeconds = 300, { download, fileName } = {}) =>
  signedUrl('get', storagePath, ttlSeconds, download ? { download: '1', name: fileName || path.basename(storagePath) } : {});

function read(storagePath) {
  return fs.promises.readFile(fileFor(storagePath));
}

async function remove(storagePath) {
  try { await fs.promises.unlink(fileFor(storagePath)); return true; } catch { return false; }
}

function verify(op, q) {
  const exp = Number(q.exp);
  if (!q.path || !exp || !q.sig || exp < Math.floor(Date.now() / 1000)) return false;
  const want = Buffer.from(sign(op, q.path, exp));
  const got = Buffer.from(String(q.sig));
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

const TYPES = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.heic': 'image/heic', '.heif': 'image/heif',
  '.pdf': 'application/pdf', '.doc': 'application/msword', '.xls': 'application/vnd.ms-excel',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
};

/** The two endpoints the signed links point at. Mounted by app.js only when isEnabled(). */
function router() {
  const r = express.Router();
  r.put('/upload', express.raw({ type: () => true, limit: '16mb' }), async (req, res) => {
    if (!isEnabled() || !verify('put', req.query)) return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'This upload link is not valid.' } });
    try {
      const full = fileFor(req.query.path);
      await fs.promises.mkdir(path.dirname(full), { recursive: true });
      await fs.promises.writeFile(full, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
      res.json({ success: true });
    } catch (err) {
      res.status(400).json({ success: false, error: { code: 'BAD_PATH', message: 'This upload link is not valid.' } });
    }
  });
  r.get('/file', async (req, res) => {
    if (!isEnabled() || !verify('get', req.query)) return res.status(403).send('This link has expired or is not valid.');
    let full;
    try { full = fileFor(req.query.path); } catch { return res.status(400).send('Not valid.'); }
    if (!fs.existsSync(full)) return res.status(404).send('File not found.');
    res.setHeader('Content-Type', TYPES[path.extname(full).toLowerCase()] || 'application/octet-stream');
    if (req.query.download) res.setHeader('Content-Disposition', `attachment; filename="${String(req.query.name || path.basename(full)).replace(/"/g, '')}"`);
    fs.createReadStream(full).pipe(res);
  });
  return r;
}

module.exports = { isEnabled, uploadUrl, viewUrl, read, remove, router, _root: root, _fileFor: fileFor };
