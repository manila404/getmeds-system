const ZohoAdapter = require('./ZohoAdapter');
const { findSalesperson, SalespersonNotFoundError } = require('./salespersonName');
const { assertZohoCallAllowed } = require('./zohoWriteLock');
const { invoiceFieldsFromSo, invoiceLineFieldsFromSo } = require('./invoiceFromSalesOrder');
const zohoQuotaGuard = require('../../services/zohoQuotaGuard');

// Sep 2, 2026 — network resilience, added after a Full Resync died with the
// famously unhelpful "fetch failed". See _request below for why retries are
// GET-only.
const REQUEST_TIMEOUT_MS = Number(process.env.ZOHO_REQUEST_TIMEOUT_MS) || 30000;
const RETRY_ATTEMPTS = Math.max(1, Number(process.env.ZOHO_REQUEST_RETRIES) || 3);
const RETRY_BASE_MS = Number(process.env.ZOHO_REQUEST_RETRY_BASE_MS) || 800;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Nov 13, 2026: did Zoho reject the access token itself? HTTP 401, or Zoho's code 57 ("You
 * are not authorized to perform this operation"), which it also sends for a cancelled token.
 * Reads a clone, so the caller can still read the body. See LiveZohoAdapter._fetchAuthed.
 */
async function isTokenRejection(resp) {
  if (!resp || resp.ok) return false;
  if (resp.status === 401) return true;
  if (![400, 403].includes(resp.status)) return false;
  const json = await resp.clone().json().catch(() => ({}));
  return Number(json.code) === 57;
}

// Oct 15, 2026: customers whose withholding-tax (TDS) flag was already switched on by this
// process, so a customer ordering many times is only touched once per server start.
const tdsEnsured = new Set();

/**
 * Today's date in the Philippines, as YYYY-MM-DD — comparable directly
 * against expected_shipment_date, which is stored the same way. Manila is
 * UTC+8 all year, no daylight saving, so a fixed offset is exact rather
 * than an approximation (same technique as dispatch.controller.js's
 * manilaTodayStartIso).
 */
function manilaTodayDateString(now = new Date()) {
  const MANILA_OFFSET_MS = 8 * 60 * 60 * 1000;
  return new Date(now.getTime() + MANILA_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * Turn undici's opaque `TypeError: fetch failed` into something that names
 * the actual problem.
 *
 * Node's fetch reports every transport-level failure — DNS, TLS, refused
 * connection, timeout, proxy — with the same three words, and puts the real
 * reason on `err.cause`. Reporting only the wrapper is why "Full Resync
 * failed: fetch failed" tells nobody anything; the cause underneath says
 * ENOTFOUND, or ConnectTimeoutError, or a certificate error, and each of
 * those has a completely different fix.
 */
function describeNetworkError(err, url, method) {
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
    const e = new Error(
      `Zoho did not respond within ${REQUEST_TIMEOUT_MS / 1000}s (${method} ${new URL(url).pathname}). ` +
        'Raise ZOHO_REQUEST_TIMEOUT_MS if the org is simply slow.'
    );
    e.cause = err;
    return e;
  }

  const cause = err?.cause;
  const code = cause?.code || err?.code;
  const detail = [code, cause?.message].filter(Boolean).join(': ') || err?.message || 'unknown network error';

  const hints = {
    ENOTFOUND: 'DNS could not resolve the host — check ZOHO_API_BASE_URL, and that this machine is online.',
    EAI_AGAIN: 'DNS lookup failed temporarily — usually no internet, or a VPN/proxy in the way.',
    ECONNREFUSED: 'The connection was refused — wrong host/port, or something is blocking outbound HTTPS.',
    ECONNRESET: 'The connection was reset mid-request — often a corporate proxy or firewall interfering.',
    UND_ERR_CONNECT_TIMEOUT: 'Could not establish a connection in time — network, VPN, or firewall.',
    UND_ERR_HEADERS_TIMEOUT: 'Zoho accepted the connection but sent no response in time.',
    CERT_HAS_EXPIRED: 'TLS certificate rejected — usually a proxy doing HTTPS interception.',
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'TLS chain could not be verified — usually a proxy doing HTTPS interception.'
  };

  const e = new Error(
    `Could not reach Zoho (${method} ${new URL(url).host}): ${detail}` +
      (hints[code] ? ` — ${hints[code]}` : '')
  );
  e.cause = err;
  e.networkCode = code || null;
  return e;
}

/**
 * LiveZohoAdapter — makes real HTTP calls, using the built-in global
 * `fetch` (Node 18+, no new dependency added to package.json).
 *
 * "Live" is a loaded word here on purpose: this class doesn't know or care
 * whether `baseUrl` points at the real Zoho API, an isolated test/sandbox
 * Zoho organization, or the local mock-server/ in this same repo — it just
 * makes the HTTP calls the ZohoAdapter contract promises. That's what lets
 * the SAME code path be exercised safely in "http-mock" mode (baseUrl =
 * http://127.0.0.1:4100, a fake org) and later, deliberately, in a real
 * mode (baseUrl = https://www.zohoapis.com/inventory/v1, a real org) —
 * see index.js for how mode selects baseUrl and org id.
 *
 * Guardrails baked into this class (in addition to the factory's checks in
 * index.js, so there's no single point of failure):
 *  - organizationId is validated against `allowedOrgIds` on every single
 *    call, not just at construction — a config that mutates at runtime
 *    can't silently widen scope.
 *  - No delete/void/write-off methods exist here at all (see ZohoAdapter.js
 *    for why) — there is no code path in this class that can issue a
 *    destructive Zoho call.
 *  - As of Aug 27, 2026, this class ALSO has no confirm/pack/ship/payment/
 *    comment/item-write/contact-write method — `createSalesOrder` is the
 *    only request this class ever POSTs to Zoho. It requires the caller to
 *    already know the Zoho contact id (`zoho_customer_id`) and, per line
 *    item, the Zoho item id if one exists (`zoho_item_id`) — this class
 *    never searches for or creates either. An order for a customer that
 *    isn't already mapped to a Zoho contact fails loudly instead of
 *    silently creating one.
 *  - Every outbound request is logged (method, path, org id) before it is
 *    sent, satisfying the project's audit-trail requirement independently
 *    of whatever the caller logs.
 */
class LiveZohoAdapter extends ZohoAdapter {
  constructor({
    baseUrl,
    organizationId,
    allowedOrgIds,
    getAccessToken,
    modeLabel = 'live',
    log = console.log
  }) {
    super();
    if (!baseUrl) throw new Error('LiveZohoAdapter requires baseUrl');
    if (!organizationId) throw new Error('LiveZohoAdapter requires organizationId');
    if (!Array.isArray(allowedOrgIds) || allowedOrgIds.length === 0) {
      throw new Error('LiveZohoAdapter requires a non-empty allowedOrgIds allowlist');
    }
    if (!allowedOrgIds.includes(organizationId)) {
      throw new Error(
        `Refusing to construct LiveZohoAdapter: organization_id "${organizationId}" is not in ` +
          `ZOHO_ALLOWED_ORG_IDS (${allowedOrgIds.join(', ')}). This is a fail-closed safety check — ` +
          `add the org id to the allowlist only after you've confirmed it is the intended test/sandbox org.`
      );
    }
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.organizationId = organizationId;
    this.allowedOrgIds = allowedOrgIds;
    this.getAccessToken = getAccessToken || (async () => {
      throw new Error(
        'No getAccessToken() provided to LiveZohoAdapter — set ZOHO_CLIENT_ID/SECRET/REFRESH_TOKEN ' +
          'and wire up OAuth token refresh before using live mode.'
      );
    });
    this._modeLabel = modeLabel;
    this._log = log;
    this._inFlightGets = new Map();
  }

  get mode() {
    return this._modeLabel;
  }

  _assertOrgAllowed() {
    if (!this.allowedOrgIds.includes(this.organizationId)) {
      throw new Error(`organization_id "${this.organizationId}" is no longer in the allowlist — aborting call.`);
    }
  }

  /** The Zoho write lock (see zohoWriteLock.js): no deletes ever, and only approved writes. */
  _assertCallAllowed(method, path) {
    try {
      assertZohoCallAllowed(method, path);
    } catch (err) {
      this._log(`[ZOHO_${this._modeLabel.toUpperCase()}] BLOCKED ${method} ${path} (org=${this.organizationId}): ${err.message}`);
      throw err;
    }
  }

  /**
   * Nov 13, 2026: one call to Zoho with the current access token, repeated ONCE with a fresh
   * token when Zoho rejects the token itself (HTTP 401, or code 57 "You are not authorized to
   * perform this operation").
   *
   * Why: every server instance and job takes access tokens from the same refresh token, and
   * Zoho keeps only a limited number active per refresh token, cancelling the oldest. An
   * instance still holding a cancelled token failed every Zoho call it made — 41 creates and
   * confirms since Oct 1 (GM-20261113-0044 failed, then the same create worked 41 seconds
   * later). A rejected call was not applied, so repeating it is safe, even for a POST.
   * `doFetch(token)` must build a fresh request each time.
   */
  async _fetchAuthed(doFetch) {
    let token = await this.getAccessToken();
    let resp = await doFetch(token);
    if (await isTokenRejection(resp)) {
      this._log(`[ZOHO_${this._modeLabel.toUpperCase()}] access token rejected (HTTP ${resp.status}) — retrying once with a fresh token`);
      if (typeof this.getAccessToken.invalidate === 'function') await this.getAccessToken.invalidate(token);
      token = await this.getAccessToken();
      resp = await doFetch(token);
    }
    return resp;
  }

  async _request(method, path, { query = {}, body } = {}) {
    this._assertOrgAllowed();
    this._assertCallAllowed(method, path);
    const params = new URLSearchParams({ organization_id: this.organizationId, ...query });
    const url = `${this.baseUrl}${path}?${params.toString()}`;

    // Coalesce identical concurrent GET requests in flight so parallel UI/service
    // calls against the same Zoho resource make one outbound HTTP call instead of N.
    if (method === 'GET') {
      const existing = this._inFlightGets.get(url);
      if (existing) return existing;
      const promise = this._executeRequest(method, path, url, body).finally(() => {
        this._inFlightGets.delete(url);
      });
      this._inFlightGets.set(url, promise);
      return promise;
    }

    return this._executeRequest(method, path, url, body);
  }

  async _executeRequest(method, path, url, body) {
    this._log(`[ZOHO_${this._modeLabel.toUpperCase()}] ${method} ${path} (org=${this.organizationId})`);

    // Sep 2, 2026: retries, but ONLY for GET.
    //
    // A Full Resync is ~475 sequential page requests against a 95k-contact
    // org. One transient blip anywhere in that sequence used to abort the
    // whole job and throw away every page already fetched, which is how
    // "Full Resync failed: fetch failed" happens on a connection that is
    // basically fine.
    //
    // POST is deliberately NOT retried. `createSalesOrder` is the only POST
    // this class makes, and a network error tells you nothing about whether
    // Zoho received it — retrying could put a SECOND real Sales Order in the
    // company's org. A failed create belongs in zohoRetryService's outbox,
    // where the payload is rebuilt and a human decides, not in a silent
    // loop here.
    const retryable = method === 'GET';
    const attempts = retryable ? RETRY_ATTEMPTS : 1;
    let lastError = null;

    for (let attempt = 1; attempt <= attempts; attempt++) {
      zohoQuotaGuard.recordCall();
      let resp;
      try {
        resp = await this._fetchAuthed((token) => fetch(url, {
          method,
          headers: {
            Authorization: `Zoho-oauthtoken ${token}`,
            'Content-Type': 'application/json'
          },
          body: body ? JSON.stringify(body) : undefined,
          // Without this a stalled connection hangs until Node's own
          // default gives up, with the job sitting at "running" throughout.
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        }));
      } catch (err) {
        // `fetch failed` is undici's generic wrapper and says nothing on its
        // own — the real reason (ENOTFOUND, ECONNRESET, ConnectTimeoutError,
        // a TLS failure, a proxy refusing) is on err.cause. Unwrapping it
        // here is the difference between an unactionable message and one
        // that names what to fix.
        lastError = describeNetworkError(err, url, method);
        if (attempt < attempts) {
          const wait = RETRY_BASE_MS * attempt;
          this._log(`[ZOHO_${this._modeLabel.toUpperCase()}] ${method} ${path} failed (${lastError.message}) — retry ${attempt}/${attempts - 1} in ${wait}ms`);
          await sleep(wait);
          continue;
        }
        throw lastError;
      }

      const json = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        // 429 (rate limited) and 5xx are worth another go on a GET — EXCEPT daily
        // organization rate-limit exhaustion, which will fail identically all day
        // and only burns more failing requests if retried.
        const isRateLimit = resp.status === 429 || /maximum call rate limit|rate limit/i.test(json.message || '');
        const isDailyLimit = /maximum call rate limit|10,000|daily/i.test(json.message || '');
        const worthRetrying = retryable && !isDailyLimit && (resp.status === 429 || resp.status >= 500);
        const err = new Error(json.message || `Zoho API error (HTTP ${resp.status})`);
        err.zohoResponse = json;
        err.httpStatus = resp.status;
        err.isRateLimit = isRateLimit;
        err.isDailyLimit = isDailyLimit;

        if (isDailyLimit) {
          zohoQuotaGuard.tripDailyLimit(err.message).catch(() => {});
        }

        if (worthRetrying && attempt < attempts) {
          const wait = RETRY_BASE_MS * attempt * (resp.status === 429 ? 4 : 1);
          this._log(`[ZOHO_${this._modeLabel.toUpperCase()}] ${method} ${path} HTTP ${resp.status} — retry ${attempt}/${attempts - 1} in ${wait}ms`);
          await sleep(wait);
          lastError = err;
          continue;
        }
        throw err;
      }
      zohoQuotaGuard.clearDailyLimit().catch(() => {});
      return json;
    }

    throw lastError || new Error(`Zoho request failed: ${method} ${path}`);
  }

  /**
   * Create a Sales Order in Zoho — the only write this class ever performs.
   * Requires an already-known Zoho contact id (`orderData.zoho_customer_id`)
   * — this class never calls GET/POST /contacts to look one up or create
   * one. Line items that already carry a `zoho_item_id` (populated only by
   * a prior read via listItems, never by a write) are linked to that Zoho
   * item; an unmapped line item is still sent (name/rate/quantity), just
   * without an `item_id`, rather than silently creating a Zoho item for it.
   * No confirm/submit call follows — the SO is left exactly as Zoho's API
   * creates it, which is Draft status.
   */
  async createSalesOrder(orderData) {
    const contactId = orderData.zoho_customer_id;
    if (!contactId) {
      throw new Error(
        'createSalesOrder requires an existing Zoho contact id (zoho_customer_id) — this adapter never ' +
          'creates or searches for Zoho contacts. Sync customers from Zoho first (customers.controller.js) ' +
          'and only submit orders for a customer that is already mapped to a Zoho contact.'
      );
    }

    // Nov 14, 2026: each line's own tax is sent on CREATE too, not only on an edit. Without it Zoho
    // applied the item's default tax, so a line the MedRep set to "No Tax" became VAT 12% in Zoho
    // (and the line sync then copied that back over the order): GM-20261113-0044 went from
    // ₱910,000 to ₱1,019,200 the moment its Sales Order was created.
    const body = await this._buildSalesOrderBody(orderData, { sendLineTax: true });
    body.customer_id = contactId;
    body.date = new Date().toISOString().slice(0, 10);

    let result;
    try {
      result = await this._request('POST', '/salesorders', { body });
    } catch (err) {
      // Oct 2, 2026: Zoho's wording ("selected a contact of the correct contact
      // type (customer/vendor)") does not say what is wrong. It means the
      // contact is typed vendor in Zoho. Keep Zoho's own sentence (the UI keys
      // on "contact type") and put the cause and the fix in front of it.
      if (/correct contact type/i.test(err.message || '')) {
        err.message =
          'The customer on this order is a vendor in Zoho, and Zoho only accepts Sales Orders for customers. ' +
          'Management can use "Fix customer link" on the order. Zoho said: ' + err.message;
      }
      throw err;
    }
    // Oct 15, 2026: every order's customer gets the TDS tag. Zoho shows "Tax deducted?" when a
    // payment is recorded only for a customer with is_tds_registered on, and an older customer
    // (created before the app set it) has it off, so Finance could not record the withholding.
    // Best-effort and after the order exists: a refusal is only logged, never fails the order.
    // Only this one flag is sent.
    await this._ensureCustomerTds(contactId);

    return { code: 0, message: 'Sales order created successfully', salesorder: result.salesorder };
  }

  async _ensureCustomerTds(contactId) {
    if (!contactId || tdsEnsured.has(String(contactId))) return;
    try {
      await this._request('PUT', `/contacts/${contactId}`, { body: { is_tds_registered: true } });
      tdsEnsured.add(String(contactId));
    } catch (err) {
      this._log(`[ZOHO_${this._modeLabel.toUpperCase()}] could not turn on TDS for contact ${contactId}: ${err.message}`);
    }
  }

  /**
   * Sep 19, 2026: see ZohoAdapter.js's header note on why this exists.
   * Same body as createSalesOrder, built the same way (_buildSalesOrderBody
   * below), so the two can never quietly drift on what a field means — the
   * only differences are the HTTP verb/path and that `date` (when the
   * order was originally raised) is deliberately left untouched here: an
   * edit is not a new order, and overwriting it with today's date would
   * misdate every Sales Order the moment it was ever corrected.
   */
  async updateSalesOrder(salesorderId, orderData) {
    if (!salesorderId) throw new Error('updateSalesOrder requires an existing Zoho Sales Order id');
    const contactId = orderData.zoho_customer_id;
    if (!contactId) {
      throw new Error('updateSalesOrder requires an existing Zoho contact id (zoho_customer_id)');
    }

    const body = await this._buildSalesOrderBody(orderData, { sendLineTax: true });
    body.customer_id = contactId;

    const result = await this._request('PUT', `/salesorders/${salesorderId}`, { body });
    return { code: 0, message: 'Sales order updated successfully', salesorder: result.salesorder };
  }

  /**
   * Everything createSalesOrder and updateSalesOrder share — every field
   * except `customer_id` (set by each caller, since only createSalesOrder's
   * even requires it up front) and `date` (createSalesOrder's own concern —
   * see updateSalesOrder's note on why an edit must never touch it).
   */
  async _buildSalesOrderBody(orderData, { sendLineTax = false } = {}) {
    const lineItems = (orderData.items || []).map((item) => {
      const li = {
        name: item.name,
        quantity: item.quantity,
        rate: item.unit_price ?? item.rate ?? item.price ?? 0
      };
      // item_id is included ONLY when the local product is already mapped
      // to a Zoho item (populated exclusively by the read-only inventory
      // pull — see inventory.controller.js's syncPullStock). This class
      // never creates, edits, or activates a Zoho item, so an unmapped
      // product is sent as a plain named line rather than auto-created.
      if (item.zoho_item_id) li.item_id = item.zoho_item_id;
      // Oct 9, 2026: the warehouse Management chose at approval. Absent -> Zoho uses the
      // main warehouse, exactly as before this existed.
      // A line's own warehouse (Edit Items) wins over the order's.
      const lineWarehouse = item.fulfil_warehouse_id || orderData.warehouse_id;
      if (lineWarehouse) li.warehouse_id = lineWarehouse;
      // Oct 2, 2026: the VAT chosen on an edited line used to stay local — Zoho
      // took each line's tax from the item, so changing "VAT 12%" to "No Tax"
      // here never reached the Sales Order. On an EDIT only, the line's own tax
      // is sent. The app's presets map to this org's Zoho taxes: 12% -> "Vat",
      // 0% -> "No Tax" (Zoho has no Zero-Rated/Exempt tax). Any other percent is
      // left to Zoho, as before. Override the ids with ZOHO_TAX_ID_VAT12 /
      // ZOHO_TAX_ID_NONE if the org's taxes ever change.
      if (sendLineTax && item.tax_percent !== undefined && item.tax_percent !== null && item.tax_percent !== '') {
        const pct = Number(item.tax_percent);
        if (pct === 12) li.tax_id = process.env.ZOHO_TAX_ID_VAT12 || '2254168000000078097';
        else if (pct === 0) li.tax_id = process.env.ZOHO_TAX_ID_NONE || '2254168000001813001';
      }
      return li;
    });

    // A TestGM- prefixed id (see orderIdService.js) means this order was
    // created while the single-TEST-customer safety gate was on — i.e. a
    // deliberate live test against the real company Zoho org. Flag it as
    // unmistakably as possible in the one place every Finance/Dispatch
    // person looks: the Sales Order's own notes, not just its reference
    // number, so nobody confirms/packs/ships it thinking it's real.
    const isTestOrder = /^TestGM-/i.test(orderData.getmeds_order_id || '');
    const notes = isTestOrder
      ? `TEST — DO NOT FULFILL. Order No.: ${orderData.getmeds_order_id}`
      : `Order No.: ${orderData.getmeds_order_id}`;

    const body = {
      // customer_id and date are each caller's own concern — see this
      // method's header note.
      reference_number: orderData.getmeds_order_id,
      notes,
      line_items: lineItems
    };

    // Sep 14, 2026: Zoho's "Item Tax Preference" for the order, sent only when
    // the order states one. Zoho applies each line's tax from the ITEM itself
    // (this app mirrors that tax rather than sending its own), so this flag is
    // the one thing that decides whether the VAT sits inside the rate or goes
    // on top. Left out when unknown, so Zoho does what it has always done
    // here: VAT inside the rate.
    if (typeof orderData.is_inclusive_tax === 'boolean') body.is_inclusive_tax = orderData.is_inclusive_tax;

    // Sep 8, 2026: Delivery Method and Terms — plain top-level fields Zoho's
    // Sales Order create API already accepts; they were simply never set
    // here before, so nothing this app collected on the order form ever
    // reached Zoho even after orders.controller.js started sending them in
    // orderData. Omitted (left alone in Zoho) rather than sent as an empty
    // string when not provided, same convention as the custom fields below.
    if (orderData.delivery_method) body.delivery_method = orderData.delivery_method;
    if (orderData.terms) body.terms = orderData.terms;

    // Sep 8, 2026 (2): Payment Terms. Confirmed live (SO-67174, this org)
    // that Zoho's real Sales Order fields are `payment_terms` — an integer
    // day-count — and `payment_terms_label` — the display string — sent
    // TOGETHER; editing "Payment Terms" directly in Zoho's UI to "30 days"
    // produced exactly payment_terms:30, payment_terms_label:"30 days" on
    // the object. This app only ever collects one free-text value (Net 15 /
    // 30 days / 45 Day / BPO WALLET / 60 Day / DSWD/PCSO / custom typed
    // text), so the day-count is derived by pulling the first number out of
    // whatever was typed or picked — covers every preset above that has one.
    // A term with no day count at all (BPO WALLET, DSWD/PCSO, or other
    // custom text with no digits) sends 0: a harmless placeholder for the
    // numeric field, while `payment_terms_label` still carries the exact
    // text through to Zoho's own Sales Order screen, same as a human typing
    // a custom label there would produce.
    if (orderData.payment_terms) {
      const paymentTermsLabel = String(orderData.payment_terms).trim();
      const dayMatch = paymentTermsLabel.match(/(\d+)/);
      body.payment_terms = dayMatch ? parseInt(dayMatch[1], 10) : 0;
      body.payment_terms_label = paymentTermsLabel;
    }

    // Aug 30, 2026: this Zoho org has "Salesperson" configured as a
    // mandatory field on every Sales Order — Zoho rejects creation with
    // "Salesperson cannot be empty" otherwise (confirmed live, see the
    // ZOHO_SYNC_FAILED audit entries on TestGM-20260830-0001).
    //
    // Sep 2, 2026 (2): the rest of what used to be written here was WRONG,
    // and the correction is why this sends an id instead of a name.
    //
    // It said Zoho matches by name and rejects a name it does not recognise,
    // so sending one was safe: worst case a failed order. It does not reject
    // it. It CREATES it. Reading GET /salespersons on this org turns up
    // "TEST | Juan dela Cruz" and "TEST | Aaron Manila", both with ids in the
    // recent range, neither typed by a human — this app made them by sending
    // names during testing. So `createSalesOrder` was never the only write
    // this adapter performed; it was quietly appending to a list the whole
    // company uses, and the pre-check on the order form was guarding against
    // a rejection that never happens.
    //
    // Resolving to a salesperson_id closes it. An unmatched name throws here
    // rather than travelling to Zoho, so the failure is loud, local, and
    // fixable — and no typo can add another row. The TestGM- "TEST | MEDREP"
    // fallback is gone for the same reason: it was one more unmatched name
    // waiting to be created.
    const salespersonName = (orderData.salesperson_name || '').trim();
    if (!salespersonName) {
      throw new SalespersonNotFoundError(null);
    }
    const salespersonId = await this._resolveSalespersonId(salespersonName);
    if (!salespersonId) {
      throw new SalespersonNotFoundError(salespersonName);
    }
    body.salesperson_id = salespersonId;

    // Aug 30, 2026 (3): "Doctor Name" and "Source" — confirmed live (via
    // ZohoInventory_get_sales_order on an existing real Sales Order in this
    // exact org) that both are already configured as custom fields here,
    // with these exact customfield_ids:
    //   cf_doctor_name (string)   -> 2254168001890600053
    //   cf_source      (dropdown) -> 2254168001929089177, whose existing
    //     option labels already match this app's Source dropdown 1:1 (e.g.
    //     "Patient order referred by doctor"), so sending the plain label
    //     as `value` resolves to the matching option rather than needing
    //     its `selected_option_id`.
    // Aug 30, 2026 (4): "Invoicing From" — same discovery, same org: this is
    // NOT a second Zoho organization (as ZOHO_SALES_ORDER_FIELD_MAPPING.md
    // originally assumed) — it's just another already-configured custom
    // field here:
    //   cf_invoicing_from (dropdown) -> 2254168001900812580, options
    //     "2mg Incorporated" / "Getmeds Philippines Inc." matching this
    //     app's own Invoicing From dropdown 1:1.
    // Only sent when the order actually has a value — an empty/omitted
    // custom field is simply left blank in Zoho rather than overwritten
    // with an empty string.
    const customFields = [];
    if (orderData.doctor_name) {
      customFields.push({ customfield_id: '2254168001890600053', value: orderData.doctor_name });
    }
    if (orderData.order_source) {
      customFields.push({ customfield_id: '2254168001929089177', value: orderData.order_source });
    }
    if (orderData.invoicing_from) {
      customFields.push({ customfield_id: '2254168001900812580', value: orderData.invoicing_from });
    }
    // Sep 18, 2026: the Sales Order's own PDF Template — until now never sent,
    // so Zoho fell back to whatever this org's own default template is
    // configured as, regardless of Invoicing From. Confirmed live via
    // GET /salesorders/templates on this exact org — six templates exist;
    // these are the only two that matter for the two Invoicing From values
    // this app ever sends (see ALLOWED_INVOICING_FROM, orders.controller.js):
    //   "2MG Template"      -> 2254168001903121678
    //   "Standard Template" -> 2254168000000019003
    // Omitted (Zoho's own default applies) for an order with no Invoicing
    // From, or a value neither of these two — same "don't guess" rule every
    // other optional field here follows.
    const TEMPLATE_ID_BY_INVOICING_FROM = {
      '2mg Incorporated': '2254168001903121678',
      'Getmeds Philippines Inc.': '2254168000000019003'
    };
    if (TEMPLATE_ID_BY_INVOICING_FROM[orderData.invoicing_from]) {
      body.template_id = TEMPLATE_ID_BY_INVOICING_FROM[orderData.invoicing_from];
    }
    // Sep 2, 2026: "Division" and "Sub-division" — the two custom fields
    // sitting directly under Salesperson on this org's Sales Order screen.
    //
    // Sep 7, 2026: the Division id below was WRONG — '2254168002003349004'
    // does not exist anywhere in this org's actual custom-field list (Sales
    // Order module), confirmed live via Zoho_Books list_custom_fields
    // (entity=salesorder, 60 fields returned, that id is not among them).
    // Every order with a Division value was failing Zoho sync with "One or
    // more custom field(s) does not exist" and queuing for a retry that
    // could never succeed, since the id itself was never going to start
    // existing. The real field is api_name `cf_division_1` (label
    // "Division", field_id 2254168002004367051) — the "_1" suffix suggests
    // an earlier `cf_division` field was deleted and recreated in Zoho at
    // some point after this was first wired, silently invalidating the id
    // this file had. Sub-division's id was re-checked the same way and IS
    // correct (field_id 2254168002003349006, api_name cf_sub_division,
    // present and active) — only Division's was stale:
    //   cf_division_1   (text) -> 2254168002004367051
    //   cf_sub_division (text) -> 2254168002003349006
    // Both plain text, so the value goes across as typed.
    //
    // These come from the ordering MedRep's own account (users.division /
    // users.sub_division, collected at sign-up) — the same row the
    // Salesperson string is generated from, so the three always describe one
    // person. Sub-division is optional and simply omitted when blank, like
    // every other custom field here: an omitted field is left alone in Zoho
    // rather than overwritten with an empty string.
    if (orderData.division) {
      customFields.push({ customfield_id: '2254168002004367051', value: orderData.division });
    }
    if (orderData.sub_division) {
      customFields.push({ customfield_id: '2254168002003349006', value: orderData.sub_division });
    }
    // Sep 14, 2026: "Headquarter" — read from this org via Zoho_Books
    // list_custom_fields (entity=salesorder) the day it was wired:
    //   cf_head_quarter (text, active, optional) -> 2254168002004671156
    // Omitted when blank, like every custom field here.
    if (orderData.headquarter) {
      customFields.push({ customfield_id: '2254168002004671156', value: orderData.headquarter });
    }
    // Sep 8, 2026 (3): "GM Lead ID" — confirmed live via Zoho_Books
    // list_custom_fields (entity=salesorder) that this org already has
    // cf_gm_lead_id configured (field_id 2254168000497964391, plain text,
    // not mandatory). Carries the identity of whichever admin/management
    // account created this order on someone's behalf — the same value the
    // order form's "Admin" field shows, previously never sent to Zoho at
    // all (see orders.controller.js's gmLeadId note). Blank/omitted for an
    // order a MedRep created themselves, same "don't send an empty
    // overwrite" convention as every other custom field here.
    if (orderData.gm_lead_id) {
      customFields.push({ customfield_id: '2254168000497964391', value: orderData.gm_lead_id });
    }
    if (customFields.length) {
      body.custom_fields = customFields;
    }

    // Sep 9, 2026: Expected Shipment Date. `shipment_date` is a standard
    // top-level Sales Order field in Zoho Books — it is even returned by the
    // List Sales Orders endpoint — so no custom field is involved. Omitted
    // entirely when blank, the same convention as every optional field here:
    // an omitted field leaves Zoho's own default alone rather than writing an
    // empty string over it.
    //
    // Sep 19, 2026: also omitted when it has already passed. Management
    // asked for this directly — an order can sit as a draft for days (a
    // customer held for Zoho, an approval waiting on someone), and by the
    // time it is finally raised the date the MedRep picked at intake is
    // behind today. Sending it anyway is what was blocking the Sales Order
    // from being created at all. Rather than guess a replacement date
    // (today? tomorrow? neither is what anyone actually meant), this leaves
    // the field out — Zoho's own default applies, same as an order that
    // never had one. What the MedRep originally entered is untouched in
    // this app's own record (orders.intake_expected_shipment_date); only
    // what gets sent to Zoho is adjusted.
    if (orderData.expected_shipment_date && orderData.expected_shipment_date >= manilaTodayDateString()) {
      body.shipment_date = orderData.expected_shipment_date;
    }

    return body;
  }

  async getSalesOrder(salesorderId) {
    const result = await this._request('GET', `/salesorders/${salesorderId}`);
    return { code: 0, message: 'success', salesorder: result.salesorder };
  }

  /** Read-only: GET /creditnotes filtered by number and/or the invoice number it references. Oct 23, 2026. */
  async findCreditNotes({ creditnote_number, reference_number } = {}) {
    if (!creditnote_number && !reference_number) throw new Error('findCreditNotes needs a credit note number or an invoice number');
    const query = { per_page: '25', sort_column: 'date', sort_order: 'D' };
    if (creditnote_number) query.creditnote_number = String(creditnote_number).trim();
    if (reference_number) query.reference_number = String(reference_number).trim();
    const result = await this._request('GET', '/creditnotes', { query });
    return { code: 0, message: 'success', creditnotes: result.creditnotes || [] };
  }

  /** Read-only: GET /invoices/{id}. Oct 22, 2026, for the refund flow's "is it void / is a payment still on it" checks. */
  async getInvoice(invoiceId) {
    if (!invoiceId) throw new Error('getInvoice requires a Zoho invoice id');
    const result = await this._request('GET', `/invoices/${invoiceId}`);
    return { code: 0, message: 'success', invoice: result.invoice };
  }

  /**
   * One page, newest first. Sorted by created_time descending and capped by
   * per_page, so exactly one HTTP GET leaves this process however large the
   * org's Sales Order history is.
   */
  async listRecentSalesOrders(limit = 5) {
    const perPage = Math.max(1, Math.min(200, Number(limit) || 5));
    const result = await this._request('GET', '/salesorders', {
      query: { sort_column: 'created_time', sort_order: 'D', page: 1, per_page: perPage }
    });
    return { code: 0, message: 'success', salesorders: (result.salesorders || []).slice(0, perPage) };
  }

  /**
   * Every Sales Order in the org.
   *
   * Sep 9, 2026: this used to be a single un-paginated GET — one page, so at
   * most 200 Sales Orders however many the org actually has, with nothing to
   * say the rest existed. That is the same bug _paginatedList was written for
   * on Aug 27 for contacts and items (see its doc comment); listSalesOrders
   * simply never got the same treatment, because until the bulk import
   * arrived its only caller was a demo script that read five.
   *
   * Now it goes through the same walk as contacts and items, which also gets
   * it the stable created_time ordering, the onPage progress callback and the
   * sinceWatermark Quick Sync mode for free.
   */
  async listSalesOrders(params = {}, opts = {}) {
    const { records: salesorders, truncated, newWatermark, stoppedEarly } = await this._paginatedList(
      '/salesorders',
      'salesorders',
      params,
      opts
    );
    return { code: 0, message: 'success', salesorders, truncated, newWatermark, stoppedEarly };
  }

  async findSalesOrdersByReference(referenceNumber, { salesorderNumber = null } = {}) {
    const cleanRef = String(referenceNumber || '').trim();
    const cleanSoNum = String(salesorderNumber || '').trim();
    const matches = [];
    const seen = new Set();

    if (cleanSoNum) {
      const byNum = await this._request('GET', '/salesorders', {
        query: { salesorder_number: cleanSoNum, per_page: '10' }
      });
      for (const so of byNum.salesorders || []) {
        const num = String(so.salesorder_number || '').trim().toUpperCase();
        const status = String(so.status || '').trim().toLowerCase();
        if (num === cleanSoNum.toUpperCase() && !['void', 'cancelled'].includes(status) && !seen.has(so.salesorder_id)) {
          seen.add(so.salesorder_id);
          matches.push(so);
        }
      }
    }

    if (!matches.length && cleanRef) {
      const result = await this._request('GET', '/salesorders', {
        query: { reference_number: cleanRef, per_page: '25' }
      });
      for (const so of result.salesorders || []) {
        const ref = String(so.reference_number || '').trim().toUpperCase();
        const status = String(so.status || '').trim().toLowerCase();
        if (ref === cleanRef.toUpperCase() && !['void', 'cancelled'].includes(status) && !seen.has(so.salesorder_id)) {
          seen.add(so.salesorder_id);
          matches.push(so);
        }
      }
    }

    return { code: 0, message: 'success', salesorders: matches };
  }

  /**
   * GET /salesorders/{id}/comments — Zoho's own "Comments & History" log for
   * one Sales Order. See ZohoAdapter.listSalesOrderComments for why this
   * exists and why it is still not a write.
   *
   * Not run through _paginatedList: this is one order's history, tens of
   * entries at the very most, and Zoho returns it whole.
   */
  async listSalesOrderComments(salesorderId) {
    const result = await this._request('GET', `/salesorders/${salesorderId}/comments`);
    return { code: 0, message: 'success', comments: result.comments || [] };
  }

  /**
   * Zoho's list endpoints (Items, Contacts, ...) page results — capped at
   * 200 records per page by default, with a `page_context.has_more_page`
   * flag on the response telling you whether to fetch another page. Aug 27,
   * 2026: listItems/listContacts previously only ever fetched page 1, so a
   * real org with more than ~200 items or contacts had everything past that
   * cutoff silently missing from every sync — this is why a 200-count would
   * show up looking suspiciously exact. This helper loops until Zoho says
   * there's nothing more, for any list-shaped GET. Tolerant of a response
   * with no page_context at all (the local mock-server/ never includes
   * one) — that's treated as "one page, done," so mock/http-mock mode
   * behaves exactly as before.
   *
   * Aug 27, 2026 (2): a real org's contacts/items are being actively edited
   * by staff while a sync is in flight (confirmed — Subir reported a
   * specific customer just merged/updated in Zoho moments before a sync,
   * missing from the result). If Zoho's default list order is driven by a
   * mutable field (most "recently active first" views sort by
   * last-modified), a record edited mid-fetch can jump between pages and
   * end up skipped by a page-by-page walk. Sorting explicitly by
   * `created_time` ascending — a field that never changes on an edit or a
   * contact merge — makes the page boundaries stable for the whole walk
   * regardless of what happens in Zoho while it's running. A caller-passed
   * `sort_column`/`sort_order` in `params` still wins (spread after the
   * default), so this is purely a safer default, not a forced behavior.
   * Records are also de-duplicated by their id field on the way out, as a
   * second line of defense against any residual page drift.
   *
   * Aug 28, 2026: the guard below used to stop at 100 iterations (200 *
   * 100 = 20,000 records), written as "just a backstop, not a real
   * ceiling" — but Getmeds' real Zoho org now has more contacts than that,
   * so the "backstop" was silently firing for real on every sync, capping
   * the pull at exactly 20,000 with no warning anywhere (the same
   * "suspiciously round number" symptom this file's Aug 27 fix was written
   * to catch, just one order of magnitude bigger). Confirmed directly:
   * `customers.zoho_contact_id`-tagged rows in the local DB cluster into
   * exactly two `last_synced_at` groups, 15,885 and 20,000 — real
   * customers Subir could see in Zoho (e.g. "Ma. Isabel Mahinay" and
   * several other real "Isabel"-named clients) simply sort past position
   * 20,000 in created_time order and were never fetched by either run.
   * Raised the cap by 10x (2,000,000 records) so it's a true backstop
   * again relative to this org's actual size, and this now also reports
   * whether the cap was hit — `truncated: true` — so a sync that
   * genuinely runs out of guard iterations tells the caller instead of
   * quietly handing back a partial list that looks complete.
   *
   * Aug 28, 2026 (2): added two purely additive, opt-in things behind a new
   * `opts` argument (default `{}`) so every existing call — including the
   * two above with no third argument at all — keeps its exact current
   * behavior (full walk, created_time ascending, no callback):
   *
   *  - `opts.onPage({ processed, page, hasMorePages })`, invoked once per
   *    page fetched, purely for progress reporting (see services/
   *    syncJobs.js). A throwing callback is swallowed — a bug in progress
   *    reporting must never break the underlying sync.
   *  - `opts.sinceWatermark` (a string, e.g. a prior `last_modified_time`)
   *    switches this into "Quick Sync" mode: pages are fetched sorted by
   *    `opts.watermarkField` (default `last_modified_time`) DESCENDING
   *    instead of `created_time` ascending, and the walk stops the moment
   *    it reaches a record at or before that watermark — everything newer
   *    is by definition on earlier pages already collected. This also
   *    naturally catches edits/merges to EXISTING contacts (e.g. the Aug 27
   *    "Ma. Isabel Mahinay" merge), not just brand-new ones, since an edit
   *    bumps last_modified_time.
   *
   * Regardless of mode, this now also tracks and returns `newWatermark` —
   * the maximum `watermarkField` value seen across every record actually
   * returned — so the caller can persist it (services/syncState.js) as the
   * starting point for the NEXT Quick Sync. A caller-passed
   * `sort_column`/`sort_order` in `params` still wins over either default
   * (spread after it), same as before.
   */
  async _paginatedList(path, resultKey, params = {}, opts = {}) {
    const perPage = 200;
    let page = 1;
    let all = [];
    let truncated = false;
    let stoppedEarly = false;
    let newWatermark = null;
    const watermarkField = opts.watermarkField || 'last_modified_time';
    const sinceWatermark = opts.sinceWatermark || null;

    const defaultSort = sinceWatermark
      ? { sort_column: watermarkField, sort_order: 'D' }
      : { sort_column: 'created_time', sort_order: 'A' };

    // Safety cap, not a real expected ceiling (200 * 10,000 = 2,000,000
    // records) — just a backstop against looping forever if a future API
    // response shape reports has_more_page=true without ever actually
    // terminating. See the note above for why this was raised from 100.
    const MAX_ITERATIONS = 10000;
    for (let guard = 0; guard < MAX_ITERATIONS; guard++) {
      const result = await this._request('GET', path, {
        query: { ...defaultSort, ...params, page, per_page: perPage }
      });
      const pageRecords = result[resultKey] || [];

      for (const record of pageRecords) {
        const wm = record[watermarkField];
        if (wm && (!newWatermark || wm > newWatermark)) newWatermark = wm;

        if (sinceWatermark && wm && wm <= sinceWatermark) {
          // Sorted descending by watermarkField, so everything from this
          // record on (rest of this page, and every later page) is already
          // reflected locally — stop collecting here (the inner loop only;
          // onPage below still fires once for this final, partial page so
          // a quick sync that stops on page 1 still reports its progress
          // instead of jumping straight from 0% to done).
          stoppedEarly = true;
          break;
        }
        all.push(record);
      }

      if (opts.onPage) {
        try {
          opts.onPage({
            processed: all.length,
            page,
            hasMorePages: result.page_context?.has_more_page ?? result.has_more_page ?? false
          });
        } catch (_) {
          // Progress reporting must never take down the actual sync.
        }
      }

      if (stoppedEarly) break;

      const hasMore = result.page_context?.has_more_page ?? result.has_more_page ?? false;
      if (!hasMore) break;
      if (guard === MAX_ITERATIONS - 1) {
        truncated = true;
        this._log(
          `[ZOHO_${this._modeLabel.toUpperCase()}] _paginatedList(${path}) hit its ${MAX_ITERATIONS}-page safety ` +
            `cap (${MAX_ITERATIONS * perPage} records) while Zoho still reports more pages — stopping early. ` +
            'This should only ever happen if Zoho is stuck reporting has_more_page=true forever; if this is a ' +
            'real, growing org, raise MAX_ITERATIONS again.'
        );
      }
      page += 1;
    }

    const seen = new Set();
    const deduped = [];
    for (const record of all) {
      // Sep 9, 2026: salesorder_id added when listSalesOrders started
      // going through this walk — without it every Sales Order fell to the
      // `record.id` fallback, which Zoho's Sales Order objects do not have,
      // so the de-duplication silently did nothing for them.
      const id = record.contact_id || record.item_id || record.salesorder_id || record.id;
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      deduped.push(record);
    }
    return { records: deduped, truncated, newWatermark, stoppedEarly };
  }

  async listContacts(params = {}, opts = {}) {
    const { records: contacts, truncated, newWatermark, stoppedEarly } = await this._paginatedList(
      '/contacts',
      'contacts',
      params,
      opts
    );
    return { code: 0, message: 'success', contacts, truncated, newWatermark, stoppedEarly };
  }

  async listItems(params = {}, opts = {}) {
    const { records: items, truncated, newWatermark, stoppedEarly } = await this._paginatedList(
      '/items',
      'items',
      params,
      opts
    );
    return { code: 0, message: 'success', items, truncated, newWatermark, stoppedEarly };
  }

  /**
   * Read-only: GET /items/{item_id} — single item detail. Used specifically
   * to pull the per-warehouse stock breakdown from item.warehouses, which the
   * bulk listItems call does not include. Fetched on-demand (not during sync)
   * to avoid ~3,400 extra API calls per sync run.
   */
  async getItemWarehouses(zohoItemId) {
    const result = await this._request('GET', `/items/${zohoItemId}`);
    return { code: 0, message: 'success', warehouses: result.item?.warehouses || [] };
  }

  /**
   * Read-only: GET /items/batches?item_id={item_id} — batch tracking detail for
   * a specific item: batch_id, batch_in_id, batch_number, manufactured_date,
   * expiry_date, balance_quantity, and associated_warehouses[] per-warehouse stock.
   * Confirmed live on org 714292728 (/items/{id}/batches returns HTTP 404).
   */
  async getItemBatches(zohoItemId) {
    const result = await this._request('GET', '/items/batches', { query: { item_id: zohoItemId } });
    return { code: 0, message: 'success', batches: result.batches || [] };
  }

  /**
   * Read-only: GET /contacts/{contact_id} — Zoho's "Get a Contact" detail
   * call, which (unlike List Contacts) includes billing_address. See
   * customers.controller.js's getZohoAddress for why this is fetched
   * per-customer on selection rather than for every contact during the
   * bulk sync-from-zoho pull.
   */
  async getContact(contactId) {
    const result = await this._request('GET', `/contacts/${contactId}`);
    return { code: 0, message: 'success', contact: result.contact };
  }

  /**
   * Read-only: GET /salespersons — the org's configured Salespersons.
   *
   * Sep 2, 2026. Not run through _paginatedList: Zoho returns the whole
   * Salesperson list in one response (there are tens of these, not the
   * ~95k contacts that made pagination necessary), so walking pages here
   * would be machinery with nothing to do.
   *
   * A plain GET. This adapter has no method that creates a Salesperson,
   * and this one does not become that by accident.
   *
   * Sep 2, 2026 (2): this endpoint answers under `data`, NOT `salespersons`.
   * Every other list endpoint in this API names its array after the resource
   * (`contacts`, `items`, `salesorders`), so `result.salespersons` looked
   * right and was verified against MockZohoAdapter, which returns exactly
   * that shape. The result was a bug no test could see: live returned `[]`
   * for an org with a populated list, and because an empty list is a
   * perfectly valid answer, nothing threw. Every name checked against it came
   * back `exists: false`.
   *
   * Both keys are read, and the mock's shape stays valid — but the ordering
   * matters: `data` is what the real API sends.
   */
  /**
   * A name -> salesperson_id lookup against the live list, cached briefly.
   *
   * Same TTL knob as services/salespersonService (ZOHO_SALESPERSON_CACHE_MS):
   * the list changes when somebody edits it in Zoho, which is rarely, and a
   * burst of order submissions should not mean a burst of identical reads.
   * Per-adapter and in-memory, so it dies with the process.
   */
  async _resolveSalespersonId(name) {
    const ttl = Number(process.env.ZOHO_SALESPERSON_CACHE_MS) || 5 * 60 * 1000;
    const now = Date.now();
    if (!this._salespersonCache || now - this._salespersonCache.fetchedAt > ttl) {
      const { salespersons } = await this.listSalespersons();
      this._salespersonCache = { salespersons, fetchedAt: now };
    }
    const match = findSalesperson(this._salespersonCache.salespersons, name);
    return match ? match.salesperson_id : null;
  }

  async listSalespersons() {
    const result = await this._request('GET', '/salespersons');
    const salespersons = result.data || result.salespersons || [];
    return { code: 0, message: 'success', salespersons };
  }

  /**
   * Write EXACTLY ONE custom field — `cf_tin` — on an existing Zoho
   * contact. See ZohoAdapter.js's Sep 8, 2026 note for why this narrow
   * exception to the create-only policy exists.
   *
   * `customfield_id` 2254168001928321297 is the TIN field on this exact
   * org, confirmed live via Zoho_Books list_custom_fields (entity=contact):
   * api_name `cf_tin`, label "TIN", data_type string. The request body
   * below carries `custom_fields` with only that one entry — Zoho's Update
   * a Contact API only touches the fields present in the body, so nothing
   * else about the contact (name, address, type, ...) is ever sent or
   * changed by this call.
   */
  async updateContactTin(contactId, tin) {
    if (!contactId) throw new Error('updateContactTin requires a Zoho contact id');
    const value = String(tin || '').trim();
    if (!value) throw new Error('updateContactTin requires a non-empty tin value');

    const body = {
      custom_fields: [{ customfield_id: '2254168001928321297', value }]
    };
    const result = await this._request('PUT', `/contacts/${contactId}`, { body });
    return { code: 0, message: 'Contact TIN updated successfully', contact: result.contact };
  }

  /**
   * Update an existing contact's details. See ZohoAdapter.js's Sep 14, 2026
   * note. Zoho's Update a Contact only changes what the body carries, so a
   * field this does not send is left exactly as it is.
   *
   * Custom field ids are the ones createContact below documents, read from
   * this org. `contact_persons` is never sent: in an update, Zoho reads an
   * entry without an id as a NEW person, so sending one would add duplicates.
   */
  async updateContact(contactId, fields = {}) {
    if (!contactId) throw new Error('updateContact requires a Zoho contact id');
    const CUSTOM_FIELD_IDS = {
      license_owner: '2254168001901791559',
      lto_license_number: '2254168001901791563',
      lto_type: '2254168001901791567',
      license_issuance_date: '2254168001901791571',
      license_expiry_date: '2254168001901791611',
      contact_number: '2254168001908082659',
      tin: '2254168001928321297'
    };
    const f = fields || {};
    const has = (v) => v !== undefined && v !== null && String(v).trim() !== '';

    const body = {};
    for (const key of ['contact_name', 'company_name', 'email', 'phone']) {
      if (has(f[key])) body[key] = String(f[key]).trim();
    }
    if (f.billing_address) body.billing_address = f.billing_address;
    if (f.shipping_address) body.shipping_address = f.shipping_address;
    const customFields = [];
    for (const [key, id] of Object.entries(CUSTOM_FIELD_IDS)) {
      if (has(f.custom?.[key])) customFields.push({ customfield_id: id, value: String(f.custom[key]).trim() });
    }
    if (customFields.length) body.custom_fields = customFields;

    if (!Object.keys(body).length) return { code: 0, message: 'Nothing to update', contact: null };
    const result = await this._request('PUT', `/contacts/${contactId}`, { body });
    return { code: 0, message: 'Contact updated successfully', contact: result.contact };
  }

  /**
   * Create a new contact (customer) in Zoho. See ZohoAdapter.js's Sep 11,
   * 2026 note for why this create-only exception exists.
   *
   * ── THE CUSTOM FIELD IDS ARE NOT GUESSES ──────────────────────────────
   *
   * Every id below was read from this exact org via Zoho_Books
   * list_custom_fields (entity=contact) on Sep 11, 2026. That matters here
   * more than usual: a wrong customfield_id on a Sales Order once made
   * every order fail to sync (see commit 81677be, the Division field), and
   * the failure mode is not a helpful error -- Zoho accepts the write and
   * puts the value somewhere nobody is looking, or rejects it with a
   * message that names an internal id rather than a field.
   *
   *   cf_license_owner         2254168001901791559  string
   *   cf_lto_license_number    2254168001901791563  string, UNIQUE in Zoho
   *   cf_lto_type              2254168001901791567  string
   *   cf_license_issuance_date 2254168001901791571  date (yyyy-mm-dd)
   *   cf_license_expiry_date   2254168001901791611  date (yyyy-mm-dd)
   *   cf_is_doctor             2254168001901843447  check_box (boolean)
   *   cf_contact_number        2254168001908082659  phone, MANDATORY
   *   cf_tin                   2254168001928321297  string
   *
   * `cf_custom_id` is deliberately absent: it is an autonumber field Zoho
   * generates itself (GC095238 and so on), and sending a value for it is
   * either ignored or an error depending on Zoho's mood.
   *
   * Empty custom fields are OMITTED rather than sent as "". Zoho treats an
   * empty string as a value for a unique field, so sending a blank
   * cf_lto_license_number on two contacts would collide on the second one
   * -- a duplicate error about a field nobody filled in.
   */
  async createContact(customer) {
    const c = customer || {};
    const displayName = String(c.display_name || '').trim();
    if (!displayName) throw new Error('createContact requires a display_name');
    // Mandatory in this org's Zoho configuration, so failing here gives a
    // better message than Zoho's will.
    const contactNumber = String(c.contact_number || '').trim();
    if (!contactNumber) throw new Error('createContact requires a contact_number');

    const customFields = [];
    const add = (id, value) => {
      if (value === undefined || value === null || value === '') return;
      customFields.push({ customfield_id: id, value });
    };

    add('2254168001901791559', c.license_owner);
    add('2254168001901791563', c.lto_license_number);
    add('2254168001901791567', c.lto_type);
    add('2254168001901791571', c.license_issuance_date);
    add('2254168001901791611', c.license_expiry_date);
    add('2254168001908082659', contactNumber);
    add('2254168001928321297', c.tin);
    // A checkbox is sent only when ticked: false is Zoho's own default, and
    // omitting it keeps the body to what the form actually said.
    if (c.is_doctor) customFields.push({ customfield_id: '2254168001901843447', value: true });

    const address = (a) => {
      if (!a) return undefined;
      const out = {
        attention: a.attention || undefined,
        address: a.address || undefined,
        street2: a.street2 || undefined,
        city: a.city || undefined,
        state: a.state || undefined,
        zip: a.zip || undefined,
        country: a.country || undefined,
        phone: a.phone || undefined
      };
      return Object.values(out).some(Boolean) ? out : undefined;
    };

    const body = {
      contact_name: displayName,
      // Confirmed with the business (Sep 11, 2026): customers raised from the
      // order form are businesses. It is also the sub-type whose TIN rule
      // updateContactTin exists for, so defaulting the other way would create
      // contacts that then fail at their first Sales Order.
      customer_sub_type: c.customer_sub_type === 'individual' ? 'individual' : 'business',
      contact_type: 'customer'
    };

    // Oct 8, 2026: Zoho refuses the whole contact for an email it cannot parse
    // ("Invalid value passed for Email Address"), and reps type "n/A" when a business
    // has none. Anything that is not an email is left out, so the customer is still
    // created, without one.
    const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(c.email || '').trim()) ? String(c.email).trim() : null;

    if (c.company_name) body.company_name = c.company_name;
    if (email) body.email = email;
    if (c.phone) body.phone = c.phone;

    // Zoho's "Primary Contact" is the first entry in contact_persons.
    if (c.first_name || c.last_name || email) {
      body.contact_persons = [
        {
          salutation: c.salutation || undefined,
          first_name: c.first_name || undefined,
          last_name: c.last_name || undefined,
          email: email || undefined,
          phone: c.phone || undefined,
          is_primary_contact: true
        }
      ];
    }

    const billing = address(c.billing_address);
    const shipping = address(c.shipping_address) || billing;
    if (billing) body.billing_address = billing;
    if (shipping) body.shipping_address = shipping;

    if (customFields.length) body.custom_fields = customFields;

    const result = await this._request('POST', '/contacts', { body });

    // Oct 9, 2026: withholding tax (TDS). Zoho shows "Tax deducted?" when a payment is
    // recorded only for a customer with is_tds_registered on. A customer someone sets up by
    // hand has it on; one created through the API comes in with it off, so the option was
    // missing (THE MEDICAL CITY - TMC, and 210 others). Turned on right after creation, as a
    // separate best-effort call: if Zoho refuses or ignores it the customer is still created,
    // and only a warning is logged. The create request above is deliberately left unchanged.
    const contactId = result?.contact?.contact_id;
    if (contactId) {
      try {
        await this._request('PUT', `/contacts/${contactId}`, { body: { is_tds_registered: true } });
      } catch (err) {
        this._log(`[ZOHO_${this._modeLabel.toUpperCase()}] could not turn on TDS for new contact ${contactId}: ${err.message}`);
      }
    }
    return { code: 0, message: 'Contact created successfully', contact: result.contact };
  }

  /**
   * Add ONE file to an existing Zoho Sales Order's "Attach File(s)"
   * section. See ZohoAdapter.js's Sep 8, 2026 (2) note for why this narrow,
   * add-only exception exists.
   *
   * POST /salesorders/{salesorder_id}/attachment, multipart/form-data with
   * field name "attachment" — Zoho's Sales Order attachment endpoint isn't
   * fully documented publicly, but this exact path/field-name shape is
   * confirmed against Zoho's documented Invoice attachment endpoint
   * (POST /invoices/{invoice_id}/attachment), and Zoho's attachment API is
   * consistent across Books/Inventory modules. NOT yet confirmed live
   * against an image file on THIS org — do that before relying on this in
   * production (see the doc this shipped with for the exact test to run).
   *
   * Bypasses this._request() deliberately: that helper always sends
   * Content-Type: application/json, which is wrong for a multipart upload
   * — fetch needs to set its own boundary header from the FormData body.
   */
  /**
   * Nov 26, 2026: attach one file to a customer (contact) in Zoho — the
   * paperclip on the customer's own page. Same multipart shape as
   * addSalesOrderAttachment. Verified live: POST /contacts/{id}/attachment on
   * the Inventory API exists (an empty upload answers 33003 "Attachment not
   * found."); the Books v3 API refuses our token for it.
   */
  async addContactAttachment(contactId, file) {
    if (!contactId) throw new Error('addContactAttachment requires a Zoho contact id');
    const { buffer, filename, contentType } = file || {};
    if (!buffer || !buffer.length) throw new Error('addContactAttachment requires non-empty file data');

    this._assertOrgAllowed();
    this._assertCallAllowed('POST', `/contacts/${contactId}/attachment`);
    const params = new URLSearchParams({ organization_id: this.organizationId });
    const url = `${this.baseUrl}/contacts/${contactId}/attachment?${params.toString()}`;
    this._log(
      `[ZOHO_${this._modeLabel.toUpperCase()}] POST /contacts/${contactId}/attachment ` +
        `(org=${this.organizationId}, file=${filename || 'attachment'})`
    );

    let resp;
    try {
      resp = await this._fetchAuthed((token) => {
        const form = new FormData();
        form.append('attachment', new Blob([buffer], { type: contentType || 'application/octet-stream' }), filename || 'attachment');
        return fetch(url, {
          method: 'POST',
          headers: { Authorization: `Zoho-oauthtoken ${token}` },
          body: form,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        });
      });
    } catch (err) {
      throw describeNetworkError(err, url, 'POST');
    }
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok || (json.code !== undefined && Number(json.code) !== 0)) {
      const err = new Error(json.message || `Zoho API error (HTTP ${resp.status})`);
      err.zohoResponse = json;
      err.httpStatus = resp.status;
      throw err;
    }
    const documents = Array.isArray(json.documents) ? json.documents : (json.document ? [json.document] : []);
    const wantedName = filename || 'attachment';
    const document = [...documents].reverse().find((d) => d.file_name === wantedName) || documents[documents.length - 1] || null;
    return { code: 0, message: json.message || 'Attachment added successfully', document, documents };
  }

  async addSalesOrderAttachment(salesorderId, file) {
    if (!salesorderId) throw new Error('addSalesOrderAttachment requires a Zoho Sales Order id');
    const { buffer, filename, contentType } = file || {};
    if (!buffer || !buffer.length) throw new Error('addSalesOrderAttachment requires non-empty file data');

    this._assertOrgAllowed();
    this._assertCallAllowed('POST', `/salesorders/${salesorderId}/attachment`);
    const params = new URLSearchParams({ organization_id: this.organizationId });
    const url = `${this.baseUrl}/salesorders/${salesorderId}/attachment?${params.toString()}`;

    const form = new FormData();
    form.append(
      'attachment',
      new Blob([buffer], { type: contentType || 'application/octet-stream' }),
      filename || 'attachment'
    );

    this._log(
      `[ZOHO_${this._modeLabel.toUpperCase()}] POST /salesorders/${salesorderId}/attachment ` +
        `(org=${this.organizationId}, file=${filename || 'attachment'})`
    );

    let resp;
    try {
      resp = await this._fetchAuthed((token) => fetch(url, {
        method: 'POST',
        // No Content-Type here on purpose — fetch derives the multipart
        // boundary from the FormData body itself; setting it manually
        // would break the boundary and Zoho would reject the upload.
        headers: { Authorization: `Zoho-oauthtoken ${token}` },
        body: form,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      }));
    } catch (err) {
      // Not retried, same reasoning as createSalesOrder's POST: a network
      // error here doesn't say whether Zoho received the file, and this is
      // a soft-gated best-effort call from the caller's side anyway (see
      // paymentProof.controller.js) — a human can just re-open the order
      // and the local attachment is never lost either way.
      throw describeNetworkError(err, url, 'POST');
    }

    const json = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const err = new Error(json.message || `Zoho API error (HTTP ${resp.status})`);
      err.zohoResponse = json;
      err.httpStatus = resp.status;
      throw err;
    }
    // Sep 22, 2026: confirmed live — Zoho's real response is
    // { code, message, documents: [...] } (every attachment now on the
    // Sales Order, PLURAL array), not a singular `document`. The original
    // Sep 8 version of this method assumed the latter (`json.document`,
    // which is always undefined) and nothing broke because nothing had
    // ever read `.document_id` off it until getSalesOrderAttachment below
    // needed a real one. Matched by filename rather than "last in the
    // array" — safer if Zoho ever reorders or two uploads race.
    const documents = Array.isArray(json.documents) ? json.documents : (json.document ? [json.document] : []);
    const wantedName = filename || 'attachment';
    const document = [...documents].reverse().find((d) => d.file_name === wantedName) || documents[documents.length - 1] || null;
    return { code: 0, message: json.message || 'Attachment added successfully', document, documents };
  }

  /**
   * See ZohoAdapter.js's Sep 22, 2026 note on this method. Verified live
   * against the real org: GET /salesorders/{id}/attachment?document_id=...
   * returns the raw file, not JSON — the response's own Content-Type and
   * Content-Disposition headers are Zoho's answer for what it is and what
   * it was called, so those are trusted over anything stored locally.
   */
  async getSalesOrderAttachment(salesorderId, documentId) {
    if (!salesorderId) throw new Error('getSalesOrderAttachment requires a Zoho Sales Order id');
    if (!documentId) throw new Error('getSalesOrderAttachment requires a document_id');

    this._assertOrgAllowed();
    this._assertCallAllowed('GET', `/salesorders/${salesorderId}/attachment`);
    const params = new URLSearchParams({ organization_id: this.organizationId, document_id: documentId });
    const url = `${this.baseUrl}/salesorders/${salesorderId}/attachment?${params.toString()}`;

    this._log(`[ZOHO_${this._modeLabel.toUpperCase()}] GET /salesorders/${salesorderId}/attachment (org=${this.organizationId}, document_id=${documentId})`);

    let resp;
    try {
      resp = await this._fetchAuthed((token) => fetch(url, {
        headers: { Authorization: `Zoho-oauthtoken ${token}` },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      }));
    } catch (err) {
      throw describeNetworkError(err, url, 'GET');
    }

    const contentType = resp.headers.get('content-type') || '';
    if (!resp.ok || contentType.includes('application/json')) {
      // An error comes back as JSON even though a success is raw bytes —
      // same asymmetry as every other Zoho endpoint in this file.
      const json = await resp.json().catch(() => ({}));
      const err = new Error(json.message || `Zoho API error (HTTP ${resp.status})`);
      err.zohoResponse = json;
      err.httpStatus = resp.status;
      throw err;
    }

    const buffer = Buffer.from(await resp.arrayBuffer());
    // Content-Disposition looks like: attachment; filename="name.ext" —
    // pulled out rather than trusted from our own stored file_name, since
    // this is meant to be read FROM Zoho, not merely echo what we already
    // believed.
    const disposition = resp.headers.get('content-disposition') || '';
    const nameMatch = disposition.match(/filename\*?=(?:UTF-8''|")?([^";]+)"?/i);
    const fileName = nameMatch ? decodeURIComponent(nameMatch[1]) : null;

    return { buffer, contentType: contentType || 'application/octet-stream', fileName };
  }

  // ─── Sep 12, 2026: the Dispatch writes (see ZohoAdapter.js) ──────────────
  //
  // Every one is a single POST through _request, so none is ever retried: a
  // network error on a POST does not say whether Zoho made the change, and a
  // blind retry could raise a second invoice or package. The caller,
  // workflowV2Service, re-reads the Sales Order before its next attempt and
  // adopts whatever the first attempt did make.
  //
  // Confirming the Sales Order is confirmSalesOrder, below — the one Finance's
  // Verify uses, and the one Dispatch falls back on if that confirm failed.
  //
  // Needs ZohoInventory.invoices, .packages and .shipmentorders (CREATE and
  // READ) on the refresh token, alongside .salesorders.

  async createInvoiceFromSalesOrder(salesorder, opts = {}) {
    const batchMap = opts.batchesBySoLineItemId || {};
    const lineItems = (salesorder.line_items || [])
      .map((li) => {
        const linePicks = Array.isArray(batchMap[String(li.line_item_id)])
          ? batchMap[String(li.line_item_id)]
          : [];
        const warehouseId = linePicks[0]?.warehouse_id || li.warehouse_id || opts.warehouseId || null;
        const out = {
          salesorder_item_id: li.line_item_id,
          item_id: li.item_id,
          name: li.name,
          rate: li.rate,
          quantity: Number(li.quantity || 0) - Number(li.quantity_invoiced || 0)
        };
        // Nov 28, 2026: the SO line's tax, discount, unit and description.
        Object.assign(out, invoiceLineFieldsFromSo(li, out.quantity));
        if (warehouseId) out.warehouse_id = warehouseId;
        if (linePicks.length) {
          out.batches = linePicks.map((p) => ({
            ...(p.zoho_batch_id || p.batch_id ? { batch_id: p.zoho_batch_id || p.batch_id } : {}),
            ...(p.zoho_batch_in_id || p.batch_in_id ? { batch_in_id: p.zoho_batch_in_id || p.batch_in_id } : {}),
            batch_number: p.batch_number,
            out_quantity: Number(p.quantity ?? p.out_quantity),
            ...(p.warehouse_id || warehouseId ? { warehouse_id: p.warehouse_id || warehouseId } : {})
          }));
        }
        return out;
      })
      .filter((li) => li.quantity > 0)
      // Zoho rejects `item_id: undefined` just as it rejects a bad id, so an
      // unmapped line goes without it — the same rule createSalesOrder uses.
      .map((li) => (li.item_id ? li : (({ item_id, ...rest }) => rest)(li)));
    if (!lineItems.length) {
      throw new Error(`Sales Order ${salesorder.salesorder_number} has nothing left to invoice.`);
    }

    // Zoho UI's "Convert to Invoice" sets reference_number to the Sales Order number (SO-...),
    // which kpiService & kpiScorecardService use to join zoho_invoices to orders.zoho_so_number.
    const body = {
      // Nov 28, 2026: payment terms, tax preference, terms and notes come from
      // the Sales Order. Without them Zoho used the customer's defaults, which
      // is how a "Net 15" SO got a "Paid" invoice. See invoiceFromSalesOrder.js.
      ...invoiceFieldsFromSo(salesorder),
      customer_id: salesorder.customer_id,
      reference_number: salesorder.salesorder_number || salesorder.reference_number,
      date: opts.date,
      line_items: lineItems
    };
    const query = {};
    if (opts.invoiceNumber) {
      body.invoice_number = String(opts.invoiceNumber).trim();
      query.ignore_auto_number_generation = 'true';
    }
    // Invoice module custom field IDs confirmed live on org 714292728 (distinct from SO field IDs).
    const INVOICE_TEMPLATE_ID_BY_INVOICING_FROM = {
      '2mg Incorporated': '2254168000013830593', // 2MG  Invoice
      'Getmeds Philippines Inc.': '2254168000000017001' // Standard Getmeds Template
    };
    const soCustomFieldVal = (apiName) => salesorder?.custom_field_hash?.[apiName]
      || (Array.isArray(salesorder?.custom_fields)
        ? salesorder.custom_fields.find((c) => c.api_name === apiName)?.value
        : null)
      || null;
    const effectiveDoctorName = opts.doctorName || soCustomFieldVal('cf_doctor_name');
    const effectiveInvoicingFrom = opts.invoicingFrom || soCustomFieldVal('cf_invoicing_from');
    const effectiveOrderSource = opts.orderSource || soCustomFieldVal('cf_source');

    if (effectiveInvoicingFrom && INVOICE_TEMPLATE_ID_BY_INVOICING_FROM[effectiveInvoicingFrom]) {
      body.template_id = INVOICE_TEMPLATE_ID_BY_INVOICING_FROM[effectiveInvoicingFrom];
    }

    const customFields = [];
    if (effectiveDoctorName) customFields.push({ customfield_id: '2254168001890600049', value: effectiveDoctorName });
    if (effectiveInvoicingFrom) customFields.push({ customfield_id: '2254168001900812588', value: effectiveInvoicingFrom });
    if (effectiveOrderSource) customFields.push({ customfield_id: '2254168001929089197', value: effectiveOrderSource });
    if (customFields.length) body.custom_fields = customFields;

    if (salesorder.salesperson_id) body.salesperson_id = salesorder.salesperson_id;
    if (!body.date) delete body.date;

    const result = await this._request('POST', '/invoices', { query, body });
    // Dec 14, 2026: Zoho fills the invoice address from the customer record.
    // Many customers have none saved, so the invoice printed a blank Ship To
    // (2MG-SI000005134) although the order had a delivery address.
    const invoice = await this._fillInvoiceAddress(result.invoice, salesorder, opts.deliveryAddress);
    return { code: 0, message: result.message || 'Invoice created', invoice };
  }

  /**
   * Dec 14, 2026: give a just-created invoice a billing and shipping address
   * when Zoho left them blank — the Sales Order's address if it has one, else
   * the order's delivery address. Only this invoice changes; the customer
   * record is not touched. Soft: a failure here never fails the invoice.
   */
  async _fillInvoiceAddress(invoice, salesorder, deliveryAddress) {
    if (!invoice || !invoice.invoice_id) return invoice;
    const text = (a) => (a ? [a.address, a.street2, a.city, a.state, a.zip] : [])
      .map((v) => String(v || '').trim()).filter(Boolean).join(', ');
    const fill = text(salesorder && salesorder.shipping_address) || text(salesorder && salesorder.billing_address)
      || String(deliveryAddress || '').trim();
    if (!fill) return invoice;
    const out = { ...invoice };
    for (const kind of ['billing', 'shipping']) {
      if (text(invoice[`${kind}_address`])) continue;
      try {
        await this._request('PUT', `/invoices/${invoice.invoice_id}/address/${kind}`, { body: { address: fill.slice(0, 500) } });
        out[`${kind}_address`] = { ...(invoice[`${kind}_address`] || {}), address: fill };
      } catch (err) {
        console.warn(`[ZOHO_LIVE] invoice ${invoice.invoice_number || invoice.invoice_id}: could not set the ${kind} address: ${err.message}`);
      }
    }
    return out;
  }

  async markInvoiceSent(invoiceId) {
    const result = await this._request('POST', `/invoices/${invoiceId}/status/sent`);
    return { code: 0, message: result.message || 'Invoice marked as sent' };
  }

  // Active dropdown values on Package custom field `cf_carrier` (customfield_id 2254168000007192994).
  _mapPackageCarrier(deliveryMethod) {
    const raw = String(deliveryMethod || '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (!raw) return null;
    const map = {
      lalamove: 'Lalamove',
      'own rider / company vehicle': 'Inhouse',
      'own rider': 'Inhouse',
      'company vehicle': 'Inhouse',
      inhouse: 'Inhouse',
      'in-house': 'Inhouse',
      'in house': 'Inhouse',
      'customer pick-up': 'Inhouse',
      'customer pickup': 'Inhouse',
      'office pick-up': 'Inhouse',
      'office pickup': 'Inhouse',
      'pick-up': 'Inhouse',
      pickup: 'Inhouse',
      'walk-in': 'Inhouse',
      'lbc express': 'LBC',
      lbc: 'LBC',
      'grab express': 'Grab',
      grabexpress: 'Grab',
      grab: 'Grab',
      'j&t express': 'J & T',
      'j&t': 'J & T',
      'j & t': 'J & T',
      jrs: 'JRS',
      'jrs express': 'JRS',
      ninjavan: 'NinjaVAN',
      'ninja van': 'NinjaVAN',
      'ninjavan same day': 'NinjaVAN Same Day',
      'payo shippemnt': 'Payo Shippemnt',
      'ai express': 'AI Express',
      borzo: 'Borzo',
      'tik tok': 'Tik tok',
      'air asia': 'Aircargo\u00a0(AirAsia)',
      airasia: 'Aircargo\u00a0(AirAsia)',
      'aircargo (airasia)': 'Aircargo\u00a0(AirAsia)',
      'victory liner': 'Victory Liner',
      'idona cargo': 'Idona Cargo',
      partas: 'Partas',
      'pal cargo': 'PAL Cargo',
      'ap cargo': 'AP Cargo',
      'daily overland': 'Daily Overland',
      'bicol isarog': 'Bicol Isarog',
      krmc: 'KRMC',
      'ao freight': 'AO freight'
    };
    return map[raw] || null;
  }

  async createPackageForSalesOrder(salesorder, opts = {}) {
    const batchMap = opts.batchesBySoLineItemId || {};
    const skipBatchesWhenInvoiced = Boolean(opts.skipBatchesForInvoicedLines);
    const lineItems = (salesorder.line_items || [])
      .map((li) => {
        const alreadyInvoiced = Boolean(li.is_invoiced) || (
          Number(li.quantity || 0) > 0 && Number(li.quantity_invoiced || 0) >= Number(li.quantity || 0)
        );
        const linePicks = (!skipBatchesWhenInvoiced || !alreadyInvoiced) && Array.isArray(batchMap[String(li.line_item_id)])
          ? batchMap[String(li.line_item_id)]
          : [];
        const warehouseId = linePicks[0]?.warehouse_id || li.warehouse_id || opts.warehouseId || null;
        const out = {
          so_line_item_id: li.line_item_id,
          quantity: Number(li.quantity || 0) - Number(li.quantity_packed || 0)
        };
        if (warehouseId) out.warehouse_id = warehouseId;
        if (linePicks.length) {
          out.batches = linePicks.map((p) => ({
            ...(p.zoho_batch_id || p.batch_id ? { batch_id: p.zoho_batch_id || p.batch_id } : {}),
            ...(p.zoho_batch_in_id || p.batch_in_id ? { batch_in_id: p.zoho_batch_in_id || p.batch_in_id } : {}),
            batch_number: p.batch_number,
            out_quantity: Number(p.quantity ?? p.out_quantity),
            ...(p.warehouse_id || warehouseId ? { warehouse_id: p.warehouse_id || warehouseId } : {})
          }));
        }
        return out;
      })
      .filter((li) => li.quantity > 0);
    if (!lineItems.length) {
      throw new Error(`Sales Order ${salesorder.salesorder_number} has nothing left to pack.`);
    }

    const body = { line_items: lineItems };
    if (opts.date) body.date = opts.date;
    const mappedCarrier = opts.carrier ? this._mapPackageCarrier(opts.carrier) : null;
    if (mappedCarrier) {
      body.custom_fields = [{ customfield_id: '2254168000007192994', value: mappedCarrier }];
    }
    const result = await this._request('POST', '/packages', {
      query: { salesorder_id: salesorder.salesorder_id },
      body
    });
    return { code: 0, message: result.message || 'Package created', package: result.package };
  }

  _formatTrackingForZoho(trackingNumber) {
    const clean = String(trackingNumber || '').trim();
    if (!clean) return { trackingNumber: '', notes: null };
    if (clean.length < 100) return { trackingNumber: clean, notes: null };

    let shortRef = '';
    const tokenMatch = clean.match(/[?&](PH[A-Za-z0-9_-]{6,})/i);
    if (tokenMatch) {
      shortRef = tokenMatch[1].slice(0, 99);
    } else {
      shortRef = /^https?:\/\//i.test(clean)
        ? 'Tracking link (see notes)'
        : clean.slice(0, 99);
    }
    return { trackingNumber: shortRef, notes: `Tracking link: ${clean}` };
  }

  async createShipmentForPackage({ salesorderId, packageId, shipmentNumber, date, deliveryMethod, trackingNumber }) {
    const formatted = this._formatTrackingForZoho(trackingNumber);
    const body = {
      date,
      delivery_method: String(deliveryMethod || '').trim(),
      tracking_number: formatted.trackingNumber
    };
    if (formatted.notes) body.notes = formatted.notes;
    if (String(shipmentNumber || '').trim()) {
      body.shipment_number = String(shipmentNumber).trim();
    }
    const result = await this._request('POST', '/shipmentorders', {
      query: { package_ids: packageId, salesorder_id: salesorderId },
      body
    });
    return { code: 0, message: result.message || 'Shipment created', shipmentorder: result.shipmentorder || result.shipment_order };
  }

  async updateShipmentTracking(shipmentId, { deliveryMethod, trackingNumber, shipmentNumber, date } = {}) {
    if (!shipmentId) throw new Error('updateShipmentTracking requires a Zoho shipment id');
    let existing = null;
    if (!shipmentNumber || !date || !deliveryMethod) {
      const res = await this._request('GET', `/shipmentorders/${shipmentId}`);
      existing = res.shipmentorder || res.shipment_order || null;
    }
    const cleanMethod = String(deliveryMethod || existing?.delivery_method || existing?.carrier || '').trim();
    const rawTracking = String(trackingNumber ?? existing?.tracking_number ?? '').trim();
    const formatted = this._formatTrackingForZoho(rawTracking);
    const resolvedDate = date || existing?.date;
    const resolvedNumber = String(shipmentNumber || existing?.shipment_number || '').trim();
    const body = {
      ...(resolvedNumber ? { shipment_number: resolvedNumber } : {}),
      ...(resolvedDate ? { date: resolvedDate } : {}),
      ...(cleanMethod ? { delivery_method: cleanMethod } : {}),
      tracking_number: formatted.trackingNumber,
      ...(formatted.notes ? { notes: formatted.notes } : {})
    };
    const result = await this._request('PUT', `/shipmentorders/${shipmentId}`, { body });
    return { code: 0, message: result.message || 'Shipment updated', shipmentorder: result.shipmentorder || result.shipment_order };
  }

  async listTransferOrders(params = {}) {
    const query = {
      per_page: String(Math.min(Math.max(Number(params.per_page) || 50, 1), 200)),
      page: String(Math.max(Number(params.page) || 1, 1)),
      sort_column: params.sort_column || 'date',
      sort_order: params.sort_order || 'D'
    };
    const result = await this._request('GET', '/transferorders', { query });
    return {
      code: 0,
      message: 'success',
      transfer_orders: result.transfer_orders || result.transferorders || []
    };
  }

  async getTransferOrder(transferOrderId) {
    if (!transferOrderId) throw new Error('getTransferOrder requires a Zoho transfer order id');
    const result = await this._request('GET', `/transferorders/${transferOrderId}`);
    return {
      code: 0,
      message: 'success',
      transfer_order: result.transfer_order || result.transferorder || null
    };
  }

  async listWarehouses() {
    const result = await this._request('GET', '/settings/warehouses');
    return {
      code: 0,
      message: 'success',
      warehouses: result.warehouses || []
    };
  }

  async markShipmentDelivered(shipmentId) {
    const result = await this._request('POST', `/shipmentorders/${shipmentId}/status/delivered`);
    return { code: 0, message: result.message || 'Shipment marked as delivered' };
  }

  /**
   * Draft -> Confirmed on an existing Sales Order.
   *
   * Sep 12, 2026. See ZohoAdapter.confirmSalesOrder for why this is allowed
   * at all. Zoho's endpoint takes no body: the status is in the path.
   *
   * Already-confirmed is treated as SUCCESS, not failure. Somebody may well
   * have confirmed it in Zoho Books a minute earlier, and the caller's intent
   * -- "this order should be confirmed" -- is satisfied either way. Reporting
   * a failure there would put a sync error on an order that is in exactly the
   * state everyone wanted.
   */
  async confirmSalesOrder(salesorderId) {
    if (!salesorderId) throw new Error('confirmSalesOrder requires a Zoho Sales Order id');

    this._assertOrgAllowed();
    this._assertCallAllowed('POST', `/salesorders/${salesorderId}/status/confirmed`);
    const params = new URLSearchParams({ organization_id: this.organizationId });
    const url = `${this.baseUrl}/salesorders/${salesorderId}/status/confirmed?${params.toString()}`;

    this._log(
      `[ZOHO_${this._modeLabel.toUpperCase()}] POST /salesorders/${salesorderId}/status/confirmed ` +
        `(org=${this.organizationId})`
    );

    let resp;
    try {
      resp = await this._fetchAuthed((token) => fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Zoho-oauthtoken ${token}`,
          'Content-Type': 'application/json'
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      }));
    } catch (err) {
      // Not retried here, same reasoning as createSalesOrder's POST: a network
      // error does not say whether Zoho applied the change, and confirming
      // twice is not free of consequence the way a read is. The caller queues
      // a retry that re-reads the order's status first.
      throw describeNetworkError(err, url, 'POST');
    }

    const json = await resp.json().catch(() => ({}));

    if (!resp.ok) {
      // Zoho answers an already-confirmed order with a 400 whose message says
      // so. That is the outcome we wanted, reached by somebody else.
      const already = /already.*(confirmed|been confirmed)/i.test(String(json.message || ''));
      if (already) {
        return { code: 0, message: 'Sales Order was already confirmed in Zoho', alreadyConfirmed: true };
      }
      const err = new Error(json.message || `Zoho API error (HTTP ${resp.status})`);
      err.zohoResponse = json;
      err.httpStatus = resp.status;
      throw err;
    }

    return { code: 0, message: json.message || 'Sales Order confirmed' };
  }

  /**
   * Dec 21, 2026: POST /salesorders/{id}/status/void — see ZohoAdapter.voidSalesOrder. Passes the
   * write lock's approved list like every other write. Not retried (same reasoning as confirm);
   * an "already void" answer is the outcome we wanted.
   */
  async voidSalesOrder(salesorderId) {
    if (!salesorderId) throw new Error('voidSalesOrder requires a Zoho Sales Order id');
    try {
      const json = await this._request('POST', `/salesorders/${salesorderId}/status/void`);
      return { code: 0, message: (json && json.message) || 'Sales Order voided' };
    } catch (err) {
      const msg = String((err.zohoResponse && err.zohoResponse.message) || err.message || '');
      if (/already.*void/i.test(msg)) return { code: 0, message: 'Sales Order was already void in Zoho', alreadyVoid: true };
      throw err;
    }
  }
}

module.exports = LiveZohoAdapter;
