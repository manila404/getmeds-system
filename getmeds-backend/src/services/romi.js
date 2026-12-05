'use strict';

/**
 * Return on Marketing Investment (Dec 4, 2026) for a Marketing Activity. The ONLY place the numbers are
 * worked out: the detail page, the approval page, the form's live preview and the tests all call this.
 *
 * Projected (from the MKTG form):
 *   net unit price          = selling price × (1 − discount%) ÷ (1 + VAT%)        (VAT taken out: net sales)
 *   expected qty after returns = expected qty × (1 − returns%)
 *   expected revenue        = net unit price × qty after returns
 *   expected COGS           = unit cost × qty after returns                        (cost before VAT)
 *   expected gross profit   = revenue − COGS
 *   net contribution        = Σ gross profit − total fund requested
 *   projected ROMI %        = net contribution ÷ fund × 100
 *   projected ROAS          = Σ revenue ÷ fund
 *
 * Actual (Finance records it after the liquidation):
 *   actual gross profit     = Σ (actual net revenue − unit cost × actual qty)
 *   actual ROMI %           = (actual gross profit − amount actually spent) ÷ amount spent × 100
 *
 * Rules: revenue is never treated as profit; a missing cost, VAT rate, price or quantity is never taken
 * as 0. The ROMI is then "incomplete" and names what is missing. A fund (or spend) of 0 gives N/A.
 * ROMI may be negative. Arithmetic is exact decimal (BigInt in millionths), rounded half away from zero
 * to 2 places only for each line's money and for the final ratios.
 */

const C = require('../constants/marketingActivities');

const SCALE = 1000000n; // millionths
const HUNDRED = 100n * SCALE;

/** A decimal string or number → BigInt millionths, or null. Never goes through a float for strings. */
function dec(v) {
  if (v === null || v === undefined || v === '') return null;
  let s;
  if (typeof v === 'bigint') return v * SCALE;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return null;
    s = Math.abs(v) < 1e-6 && v !== 0 ? v.toFixed(7) : String(v);
    if (/e/i.test(s)) s = v.toFixed(7);
  } else {
    s = String(v).trim().replace(/,/g, '');
  }
  const m = /^([+-])?(\d*)(?:\.(\d*))?$/.exec(s);
  if (!m || (m[2] === '' && !m[3])) return null;
  const frac = (m[3] || '').padEnd(7, '0');
  let n = BigInt(`${m[2] || '0'}${frac.slice(0, 6)}`);
  if (Number(frac[6]) >= 5) n += 1n;
  return m[1] === '-' ? -n : n;
}

/** n ÷ d rounded half away from zero (BigInt). */
function roundDiv(n, d) {
  if (d === 0n) throw new Error('division by zero');
  const neg = (n < 0n) !== (d < 0n);
  const an = n < 0n ? -n : n;
  const ad = d < 0n ? -d : d;
  const q = (an * 2n + ad) / (ad * 2n);
  return neg ? -q : q;
}
const mul = (a, b) => roundDiv(a * b, SCALE);
const div = (a, b) => roundDiv(a * SCALE, b);
/** Round millionths to cents (still in millionths), half away from zero. */
const cents = (a) => roundDiv(a, 10000n) * 10000n;

/** Millionths → "1234.56" (2 places). */
function fmt(a) {
  if (a === null || a === undefined) return null;
  const c = roundDiv(a, 10000n);
  const neg = c < 0n;
  const abs = neg ? -c : c;
  const s = `${abs / 100n}.${String(abs % 100n).padStart(2, '0')}`;
  return neg && abs !== 0n ? `-${s}` : s;
}

const ZERO = 0n;
const pctFactor = (p) => HUNDRED - p; // (100 − p) in millionths, used as ×(1 − p/100)

/**
 * One projected product line. `item` is a stored ROI row (with its snapshot) or a preview row
 * merged with the current product data. Returns money in millionths plus what is missing.
 */
function projectLine(item, returnsPct) {
  const missing = [];
  const price = dec(item.price);
  const qty = dec(item.qty);
  const disc = dec(item.discount_pct ?? 0) ?? ZERO;
  const vat = dec(item.vat_pct);
  const cost = dec(item.unit_cost);
  if (price === null) missing.push('selling price');
  if (qty === null) missing.push('expected quantity');
  if (vat === null) missing.push('VAT rate (pick the product from the list)');
  if (cost === null) missing.push('unit cost');

  let revenue = null;
  let cogs = null;
  let netUnit = null;
  let effQty = null;
  if (qty !== null) effQty = roundDiv(qty * pctFactor(returnsPct), HUNDRED);
  if (price !== null && vat !== null && effQty !== null) {
    // price × (100 − discount) ÷ (100 + VAT): all three in millionths, so the scales cancel.
    netUnit = roundDiv(price * pctFactor(disc), HUNDRED + vat);
    revenue = cents(mul(netUnit, effQty));
  }
  if (cost !== null && effQty !== null && !(C.ROMI_COST_INCLUDES_VAT && vat === null)) {
    const unitCost = C.ROMI_COST_INCLUDES_VAT ? roundDiv(cost * HUNDRED, HUNDRED + vat) : cost;
    cogs = cents(mul(unitCost, effQty));
  }
  return { price, qty, disc, vat, cost, netUnit, effQty, revenue, cogs, missing };
}

/**
 * Projected ROMI. `items`: ROI rows with { product, sku, price, qty, discount_pct, vat_pct, unit_cost,
 * cost_source, cost_as_of }. `fund`: total fund requested. `returnsPct`: expected returns, 0–100.
 */
function projected({ items = [], fund, returnsPct = 0 }) {
  const f = dec(fund) ?? ZERO;
  const r = dec(returnsPct) ?? ZERO;
  const lines = items.map((it) => {
    const l = projectLine(it, r);
    const gp = l.revenue !== null && l.cogs !== null ? l.revenue - l.cogs : null;
    return {
      product: it.product, sku: it.sku || null, product_id: it.product_id || null,
      qty: fmtQty(l.qty), price: fmt(l.price), discount_pct: fmt(l.disc), vat_pct: l.vat === null ? null : fmt(l.vat),
      qty_after_returns: fmtQty(l.effQty), net_unit_price: fmt(l.netUnit),
      expected_revenue: fmt(l.revenue), unit_cost: fmt(l.cost), expected_cogs: fmt(l.cogs), expected_gross_profit: fmt(gp),
      cost_source: it.cost_source || null, cost_as_of: it.cost_as_of || null,
      missing: l.missing, _rev: l.revenue, _cogs: l.cogs
    };
  });
  const revenueKnown = lines.length > 0 && lines.every((l) => l._rev !== null);
  const costKnown = lines.length > 0 && lines.every((l) => l._cogs !== null);
  const totalRevenue = revenueKnown ? lines.reduce((t, l) => t + l._rev, ZERO) : null;
  const totalCogs = costKnown ? lines.reduce((t, l) => t + l._cogs, ZERO) : null;
  const gp = totalRevenue !== null && totalCogs !== null ? totalRevenue - totalCogs : null;
  const net = gp !== null ? gp - f : null;
  const fundZero = f === ZERO;
  const missing = [];
  if (!lines.length) missing.push('No products were entered under expected return.');
  lines.forEach((l, i) => { if (l.missing.length) missing.push(`${l.product || `Product ${i + 1}`}: no ${l.missing.join(', ')}.`); });
  let status = 'ok';
  if (fundZero) status = 'na';
  else if (net === null) status = 'incomplete';
  return {
    kind: 'projected',
    status,
    basis: { price_includes_vat: true, cost_includes_vat: Boolean(C.ROMI_COST_INCLUDES_VAT), returns_pct: fmt(r) },
    fund: fmt(f),
    lines: lines.map(({ _rev, _cogs, ...l }) => l),
    total_revenue: fmt(totalRevenue),
    total_cogs: fmt(totalCogs),
    gross_profit: fmt(gp),
    net_contribution: fmt(net),
    romi_pct: status === 'ok' ? fmt(roundDiv(net * HUNDRED, f)) : null,
    roas: !fundZero && totalRevenue !== null ? fmt(div(totalRevenue, f)) : null,
    missing
  };
}

/**
 * Actual ROMI. `lines`: { product, qty, net_revenue, unit_cost } as Finance recorded them.
 * `spent`: the liquidated amount actually spent.
 */
function actual({ lines = [], spent }) {
  const s = dec(spent);
  const out = lines.map((l) => {
    const qty = dec(l.qty);
    const rev = dec(l.net_revenue);
    const cost = dec(l.unit_cost);
    const missing = [];
    if (qty === null) missing.push('quantity sold');
    if (rev === null) missing.push('net revenue');
    if (cost === null) missing.push('unit cost');
    const cogs = qty !== null && cost !== null ? cents(mul(cost, qty)) : null;
    const gp = rev !== null && cogs !== null ? cents(rev) - cogs : null;
    return {
      product: l.product, sku: l.sku || null, product_id: l.product_id || null, qty: fmtQty(qty), net_revenue: fmt(rev === null ? null : cents(rev)),
      unit_cost: fmt(cost), cogs: fmt(cogs), gross_profit: fmt(gp), cost_source: l.cost_source || null, missing, _gp: gp, _rev: rev, _cogs: cogs
    };
  });
  const known = out.length > 0 && out.every((l) => l._gp !== null);
  const gp = known ? out.reduce((t, l) => t + l._gp, ZERO) : null;
  const rev = out.every((l) => l._rev !== null) && out.length ? out.reduce((t, l) => t + cents(l._rev), ZERO) : null;
  const cogs = known ? out.reduce((t, l) => t + l._cogs, ZERO) : null;
  const missing = [];
  if (s === null) missing.push('The liquidation (amount actually spent) has not been filed.');
  if (!out.length) missing.push('Finance has not recorded the actual sales yet.');
  out.forEach((l, i) => { if (l.missing.length) missing.push(`${l.product || `Product ${i + 1}`}: no ${l.missing.join(', ')}.`); });
  let status = 'ok';
  if (s !== null && s === ZERO) status = 'na';
  else if (s === null || gp === null) status = 'incomplete';
  const net = gp !== null && s !== null ? gp - s : null;
  return {
    kind: 'actual',
    status,
    spent: fmt(s),
    lines: out.map(({ _gp, _rev, _cogs, ...l }) => l),
    total_revenue: fmt(rev),
    total_cogs: fmt(cogs),
    gross_profit: fmt(gp),
    net_contribution: fmt(net),
    romi_pct: status === 'ok' ? fmt(roundDiv(net * HUNDRED, s)) : null,
    roas: s !== null && s !== ZERO && rev !== null ? fmt(div(rev, s)) : null,
    missing
  };
}

function fmtQty(q) {
  if (q === null || q === undefined) return null;
  // Quantities keep up to 4 places, trailing zeros dropped.
  const neg = q < 0n;
  const a = neg ? -q : q;
  const whole = a / SCALE;
  const frac = String(a % SCALE).padStart(6, '0').slice(0, 4).replace(/0+$/, '');
  return `${neg ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
}

/**
 * What a viewer may see. Product cost is confidential (C.COST_ROLES: Finance, Management, Admin):
 *   'full'      everything
 *   'approver'  totals and the ROMI they decide on, but no unit cost, COGS or gross profit
 *   'basic'     net revenue and ROAS only (the requester, a Team Lead)
 */
function forViewer(r, level) {
  if (!r || level === 'full') return r ? { ...r, visibility: 'full' } : r;
  const lines = r.lines.map((l) => {
    const { unit_cost, expected_cogs, expected_gross_profit, cogs, gross_profit, cost_source, cost_as_of, ...rest } = l;
    const missing = (l.missing || []).map((m) => (m === 'unit cost' ? 'product cost' : m));
    return { ...rest, missing };
  });
  const { total_cogs, gross_profit, ...rest } = r; // left out, not sent as null
  const base = { ...rest, lines, visibility: level };
  if (level === 'approver') return base;
  const { net_contribution, ...basic } = base;
  return { ...basic, romi_pct: null, missing: r.missing.map((m) => m.replace('unit cost', 'product cost')) };
}

/**
 * Dec 5, 2026: the expected return the business plans an activity on: the fund requested × 10
 * (constants ROI_TARGET_MULTIPLIER), and that spread over the target attendees (the doctors the
 * activity is for), so each one has an expected figure. Independent of the product ROMI above.
 *   { multiplier, expected_return, attendees, per_attendee }  money as 2-place strings
 */
function target({ fund, attendees, multiplier = 10 }) {
  const f = dec(fund);
  const m = dec(multiplier);
  const expected = f === null || m === null ? null : roundDiv(f * m, SCALE);
  const n = Number.isInteger(Number(attendees)) && Number(attendees) > 0 ? BigInt(Number(attendees)) : null;
  return {
    multiplier: String(multiplier),
    expected_return: fmt(expected),
    attendees: n === null ? null : Number(n),
    per_attendee: expected === null || n === null ? null : fmt(roundDiv(expected, n))
  };
}

module.exports = { projected, actual, forViewer, target, _dec: dec, _fmt: fmt };
