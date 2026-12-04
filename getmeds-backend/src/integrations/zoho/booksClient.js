'use strict';

/**
 * Zoho BOOKS client: Manual Journals only. Dec 3, 2026 (Marketing Activities).
 *
 * Everything else in this app talks to Zoho INVENTORY (/inventory/v1). Manual
 * journals exist only in Books (/books/v3/journals), so this is a separate,
 * deliberately small client:
 *
 *   createJournal(payload)              POST /journals
 *   addJournalAttachment(id, file)      POST /journals/{id}/attachment
 *   listAccounts()                      GET  /chartofaccounts (active only, every page)
 *   getJournalFields()                  GET  /settings/fields?entity=journal
 *
 * It reuses what the Inventory adapter already has, rather than a second copy:
 *   - the SAME access token (index.js keeps one app-wide token per refresh token;
 *     a second getter would mint extra tokens and get older ones cancelled);
 *   - the SAME organization allowlist (ZOHO_ALLOWED_ORG_IDS) — fail closed;
 *   - the SAME write lock (zohoWriteLock.js) — the two journal writes are on its list;
 *   - the SAME quota counter (zohoQuotaGuard), since Books and Inventory share the org's daily limit.
 *
 * The token needs Books scopes on top of the Inventory ones:
 *   ZohoBooks.accountants.CREATE, ZohoBooks.accountants.READ (journals, chart of accounts)
 *   ZohoBooks.settings.READ (journal custom-field list; optional, there is a fallback)
 * Without them Zoho answers "You are not authorized to perform this operation";
 * that is turned into a message naming the missing scope.
 *
 * Modes follow ZOHO_MODE like the Inventory adapter: "mock" keeps journals in
 * memory (numbered CA9001, CA9002 …), "live"/"http-mock" make real calls.
 */

const { assertZohoCallAllowed } = require('./zohoWriteLock');

const REQUEST_TIMEOUT_MS = Number(process.env.ZOHO_REQUEST_TIMEOUT_MS) || 30000;

class BooksError extends Error {
  constructor(message, { httpStatus, zohoResponse, missingScope } = {}) {
    super(message);
    this.name = 'BooksError';
    this.httpStatus = httpStatus;
    this.zohoResponse = zohoResponse;
    this.missingScope = Boolean(missingScope);
  }
}

// ─── Mock ───────────────────────────────────────────────────────────────────

/**
 * Dec 4, 2026: local testing can use a COPY of the real chart of accounts, so the journal form shows
 * the same accounts (banks included) as Zoho's New Journal. The copy is a git-ignored file,
 * .local-zoho/books-accounts.json (ids, names, types, codes, currency; no balances), read here only
 * outside tests. Without it the small built-in list below is used, as the tests expect.
 */
const ACCOUNTS_SNAPSHOT = require('path').join(__dirname, '..', '..', '..', '.local-zoho', 'books-accounts.json');
function snapshotAccounts() {
  if (process.env.NODE_ENV === 'test' || process.env.JEST_WORKER_ID) return null;
  try {
    const data = JSON.parse(require('fs').readFileSync(ACCOUNTS_SNAPSHOT, 'utf8'));
    return Array.isArray(data.accounts) && data.accounts.length ? data.accounts.map(toAccount) : null;
  } catch { return null; }
}
/** One shape for an account, live or copied: what the journal form needs to show it as Zoho does. */
function toAccount(a) {
  return {
    account_id: String(a.account_id), account_name: a.account_name, account_type: a.account_type,
    account_code: a.account_code || '', currency_code: a.currency_code || 'PHP',
    parent_account_name: a.parent_account_name || '', depth: Number(a.depth) || 0
  };
}

class MockBooks {
  constructor() { this.journals = new Map(); this.next = 9001; this.mode = 'mock'; }
  async createJournal(payload) {
    const id = `MOCKJ-${this.next}`;
    const journal = { journal_id: id, journal_number: `CA${this.next}`, ...payload, attachments: [] };
    this.next += 1;
    this.journals.set(id, journal);
    return { journal_id: journal.journal_id, journal_number: journal.journal_number, journal_date: payload.journal_date };
  }
  async addJournalAttachment(journalId, file) {
    const j = this.journals.get(journalId);
    if (!j) throw new BooksError(`Mock: journal ${journalId} not found`, { httpStatus: 404 });
    j.attachments.push(file.filename);
    return { ok: true };
  }
  async listAccounts() {
    const copy = snapshotAccounts();
    if (copy) return copy;
    return [
      { account_id: 'MOCK-ACC-ADV', account_name: 'Employee Advance', account_type: 'other_current_asset', account_code: 'OCA-1252' },
      { account_id: 'MOCK-ACC-CASHADV', account_name: 'Employee Cash Advance', account_type: 'cash', account_code: '' },
      { account_id: 'MOCK-ACC-BANK', account_name: 'BDO Current Account', account_type: 'bank', account_code: '' },
      { account_id: 'MOCK-ACC-MKTG', account_name: 'Other selling and marketing expense', account_type: 'expense', account_code: '' },
      { account_id: 'MOCK-ACC-SNM', account_name: 'Selling and Marketing', account_type: 'expense', account_code: 'Exp-553' }
    ];
  }
  async getJournalFields() { return null; } // use the constants
  /** Tests only. */
  _get(journalId) { return this.journals.get(journalId); }
}

// ─── Live ───────────────────────────────────────────────────────────────────

function booksBaseUrl(env = process.env) {
  if (env.ZOHO_BOOKS_API_BASE_URL) return env.ZOHO_BOOKS_API_BASE_URL.replace(/\/+$/, '');
  const inv = env.ZOHO_API_BASE_URL;
  if (inv && /\/inventory\/v1\/?$/.test(inv)) return inv.replace(/\/inventory\/v1\/?$/, '/books/v3');
  return 'https://www.zohoapis.com/books/v3';
}

const isAuthFailure = (status, json) => status === 401 || Number(json && json.code) === 57;

class LiveBooks {
  constructor({ baseUrl, organizationId, allowedOrgIds, getAccessToken, modeLabel = 'live', log = console.log }) {
    if (!organizationId) throw new Error('Zoho Books needs ZOHO_ORG_ID (or ZOHO_BOOKS_ORG_ID).');
    if (!Array.isArray(allowedOrgIds) || !allowedOrgIds.includes(organizationId)) {
      throw new Error(`Zoho Books: organization_id "${organizationId}" is not in ZOHO_ALLOWED_ORG_IDS. Refusing.`);
    }
    if (typeof getAccessToken !== 'function') throw new Error('Zoho Books: no access-token getter.');
    this.baseUrl = baseUrl;
    this.organizationId = organizationId;
    this.allowedOrgIds = allowedOrgIds;
    this.getAccessToken = getAccessToken;
    this.mode = modeLabel;
    this._log = log;
  }

  _url(path, query = {}) {
    const params = new URLSearchParams({ organization_id: this.organizationId, ...query });
    return `${this.baseUrl}${path}?${params.toString()}`;
  }

  /** One call, repeated once with a fresh token if Zoho rejects the token itself (same rule as the Inventory adapter). */
  async _call(method, path, { query, json, form } = {}) {
    if (!this.allowedOrgIds.includes(this.organizationId)) throw new Error('Zoho Books: organization no longer allowed.');
    assertZohoCallAllowed(method, path);
    const quota = require('../../services/zohoQuotaGuard');
    const url = this._url(path, query);
    this._log(`[ZOHO_BOOKS_${this.mode.toUpperCase()}] ${method} ${path} (org=${this.organizationId})`);

    const doFetch = (token) => {
      const headers = { Authorization: `Zoho-oauthtoken ${token}` };
      let body;
      if (form) body = form(); // FormData is single-use: build it per attempt
      else if (json) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
      return fetch(url, { method, headers, body, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    };

    let token = await this.getAccessToken();
    quota.recordCall();
    let resp;
    try { resp = await doFetch(token); } catch (err) { throw new BooksError(`Could not reach Zoho Books: ${err.cause?.code || err.message}`); }
    let data = await resp.clone().json().catch(() => ({}));
    let firstWasAuth = false;
    if (isAuthFailure(resp.status, data)) {
      firstWasAuth = true;
      if (typeof this.getAccessToken.invalidate === 'function') await this.getAccessToken.invalidate(token);
      token = await this.getAccessToken();
      quota.recordCall();
      try { resp = await doFetch(token); } catch (err) { throw new BooksError(`Could not reach Zoho Books: ${err.cause?.code || err.message}`); }
      data = await resp.json().catch(() => ({}));
    }
    if (!resp.ok || (data.code !== undefined && Number(data.code) !== 0)) {
      const authAgain = isAuthFailure(resp.status, data);
      const message = authAgain && firstWasAuth
        ? 'Zoho Books refused this app (no access). The Zoho token needs the Books scopes ' +
          'ZohoBooks.accountants.CREATE and ZohoBooks.accountants.READ — re-authorise the token with them.'
        : `Zoho Books: ${data.message || `HTTP ${resp.status}`}`;
      throw new BooksError(message, { httpStatus: resp.status, zohoResponse: data, missingScope: authAgain && firstWasAuth });
    }
    return data;
  }

  async createJournal(payload) {
    const data = await this._call('POST', '/journals', { json: payload });
    const j = data.journal || {};
    if (!j.journal_id) throw new BooksError('Zoho Books did not return the new journal.', { zohoResponse: data });
    // Dec 4, 2026: Zoho Books gives a manual journal's number (its "Journal#", e.g. CA1234) as
    // entry_number; journal_number is kept as a fallback. Seen live: journal_number was absent, so the
    // number was being lost.
    return { journal_id: String(j.journal_id), journal_number: j.entry_number || j.journal_number || null, journal_date: j.journal_date || payload.journal_date };
  }

  async addJournalAttachment(journalId, { buffer, filename, contentType }) {
    if (!buffer || !buffer.length) throw new BooksError('Empty file.');
    await this._call('POST', `/journals/${journalId}/attachment`, {
      form: () => {
        const fd = new FormData();
        fd.append('attachment', new Blob([buffer], { type: contentType || 'application/octet-stream' }), filename || 'attachment');
        return fd;
      }
    });
    return { ok: true };
  }

  async listAccounts() {
    const out = [];
    for (let page = 1; page <= 20; page++) {
      const data = await this._call('GET', '/chartofaccounts', { query: { filter_by: 'AccountType.Active', page: String(page), per_page: '200' } });
      for (const a of data.chartofaccounts || []) {
        out.push(toAccount(a));
      }
      if (!data.page_context || !data.page_context.has_more_page) break;
    }
    return out;
  }

  /** { cf_department: [...], cf_company: [...], cf_pic: [...], ids: {api_name: field_id} } or null if unreadable. */
  async getJournalFields() {
    const data = await this._call('GET', '/settings/fields', { query: { entity: 'journal' } });
    const fields = data.fields || data.customfields || [];
    const out = { ids: {} };
    for (const f of fields) {
      const api = f.api_name || f.field_name;
      if (!api || f.is_active === false) continue;
      out.ids[api] = String(f.field_id || f.customfield_id || '');
      if (Array.isArray(f.values)) out[api] = f.values.filter((v) => v.is_active !== false).map((v) => v.name);
    }
    return out;
  }
}

// ─── Factory ────────────────────────────────────────────────────────────────

let _instance = null;

function buildBooks(env = process.env) {
  const mode = String(env.ZOHO_MODE || 'mock').toLowerCase();
  if (mode !== 'live' && mode !== 'http-mock') return new MockBooks();
  const zoho = require('./index');
  const inventory = zoho.getZohoAdapter(); // same token getter and allowlist as Inventory
  const organizationId = env.ZOHO_BOOKS_ORG_ID || inventory.organizationId;
  return new LiveBooks({
    baseUrl: mode === 'http-mock' ? (env.ZOHO_BOOKS_API_BASE_URL || 'http://127.0.0.1:4100/books/v3') : booksBaseUrl(env),
    organizationId,
    allowedOrgIds: inventory.allowedOrgIds,
    getAccessToken: inventory.getAccessToken,
    modeLabel: mode
  });
}

function getBooks() {
  if (!_instance) _instance = buildBooks();
  return _instance;
}

module.exports = {
  getBooks,
  BooksError,
  booksBaseUrl,
  _MockBooks: MockBooks,
  _LiveBooks: LiveBooks,
  _resetForTest: () => { _instance = null; },
  _setForTest: (inst) => { _instance = inst; }
};
