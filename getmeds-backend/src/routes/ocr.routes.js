'use strict';

/**
 * Scan to fill (Dec 9, 2026): see services/ocrService.js.
 *   GET  /api/ocr/status                     { enabled, profiles }
 *   POST /api/ocr/scan?profile=receipt       the file itself as the body (Content-Type = its type,
 *                                            X-File-Name = its name); returns status + fields
 *   GET  /api/ocr/scan/:id                   the same, for a scan still being read
 */
const express = require('express');
const { requireAuth } = require('../middleware/auth');
const ocr = require('../services/ocrService');

const router = express.Router();
router.use(requireAuth);

const wrap = (fn) => async (req, res, next) => {
  try {
    res.json({ success: true, data: await fn(req) });
  } catch (err) {
    if (err instanceof ocr.OcrError) return res.status(err.status).json({ success: false, error: { code: err.code, message: err.message } });
    return next(err);
  }
};

router.get('/status', (req, res) => res.json({ success: true, data: { enabled: ocr.isEnabled(), profiles: ocr.PROFILES } }));
router.post('/scan', express.raw({ type: () => true, limit: '16mb' }), wrap((req) => ocr.scan(req.user, {
  buffer: Buffer.isBuffer(req.body) ? req.body : null,
  mime: req.headers['content-type'],
  fileName: decodeURIComponent(String(req.headers['x-file-name'] || 'document')),
  profile: String(req.query.profile || '')
})));
router.get('/scan/:id', wrap((req) => ocr.result(req.user, req.params.id)));

module.exports = router;
