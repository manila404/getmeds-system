const errorLog = require('../services/errorLogService');

/**
 * The app's last-resort error handler.
 *
 * Dec 4, 2026: two kinds of error, treated differently.
 *   Below 500 — expected, and worded for the person on screen ("Choose a department", "Not found").
 *               Passed through unchanged, as before.
 *   500 and up — unexpected (a database hiccup, a missing setting, a bug). The person on screen is not
 *               technical, so they get one plain sentence and a reference (ERR-XXXXXX); the real message
 *               and stack are saved in error_logs under that reference for Admin (Administration → Error
 *               log). See services/errorLogService.js.
 */
const APP_CODE = /^[A-Z]+(?:_[A-Z]+)+$/; // e.g. ZOHO_SCOPE_MISSING — not a Postgres '23505' or Node 'ECONNREFUSED'

async function errorHandler(err, req, res, next) {
  const status = err.status || err.statusCode || 500;

  if (status < 500) {
    console.error('[ERROR]', err.message);
    if (res.headersSent) return next(err);
    return res.status(status).json({
      success: false,
      error: {
        code: err.code || 'INTERNAL_ERROR',
        message: err.message || 'An unexpected error occurred',
        ...(process.env.NODE_ENV === 'development' && { stack: err.stack })
      }
    });
  }

  const ref = await errorLog.record(err, req, status);
  if (res.headersSent) return next(err);
  return res.status(status).json({
    success: false,
    error: {
      code: err.code && APP_CODE.test(String(err.code)) ? err.code : 'INTERNAL_ERROR',
      message: errorLog.friendlyMessage(ref),
      ref
    }
  });
}

module.exports = errorHandler;
