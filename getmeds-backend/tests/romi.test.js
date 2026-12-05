/**
 * ROMI arithmetic (Dec 4, 2026): services/romi.js. Pure functions, no database.
 */
const romi = require('../src/services/romi');

const line = (o) => ({ product: 'P', price: 800, qty: 500, vat_pct: 0, unit_cost: 500, ...o });

describe('ROMI arithmetic', () => {
  it('matches the worked example: ₱22,500 fund, ₱800 price, ₱500 cost, 500 units', () => {
    const r = romi.projected({ items: [line()], fund: 22500 });
    expect(r.status).toBe('ok');
    expect(r.total_revenue).toBe('400000.00');
    expect(r.total_cogs).toBe('250000.00');
    expect(r.gross_profit).toBe('150000.00');
    expect(r.net_contribution).toBe('127500.00');
    expect(r.romi_pct).toBe('566.67');
    expect(r.roas).toBe('17.78');
  });

  it('never treats revenue as profit: ROMI uses gross profit, ROAS uses revenue', () => {
    const r = romi.projected({ items: [line()], fund: 22500 });
    // (400,000 − 22,500) ÷ 22,500 would be 1,677.78 %; that is NOT the ROMI.
    expect(r.romi_pct).not.toBe('1677.78');
  });

  it('takes VAT out of a VAT-inclusive price, then the discount, then expected returns', () => {
    const vat = romi.projected({ items: [line({ vat_pct: 12 })], fund: 22500 });
    expect(vat.lines[0].net_unit_price).toBe('714.29'); // 800 ÷ 1.12
    expect(vat.total_revenue).toBe('357142.86');
    const disc = romi.projected({ items: [line({ discount_pct: 10 })], fund: 22500 });
    expect(disc.total_revenue).toBe('360000.00');
    const ret = romi.projected({ items: [line()], fund: 22500, returnsPct: 2 });
    expect(ret.lines[0].qty_after_returns).toBe('490');
    expect(ret.total_revenue).toBe('392000.00');
    expect(ret.total_cogs).toBe('245000.00'); // returned goods carry no cost of sale
  });

  it('takes VAT out of the cost too (price and Zoho cost are both VAT-inclusive)', () => {
    const r = romi.projected({ items: [line({ vat_pct: 12 })], fund: 22500 });
    expect(r.total_revenue).toBe('357142.86'); // 800 ÷ 1.12 × 500
    expect(r.total_cogs).toBe('223214.29'); // 500 ÷ 1.12 × 500
    expect(r.gross_profit).toBe('133928.57');
    expect(r.net_contribution).toBe('111428.57');
    expect(r.romi_pct).toBe('495.24');
    // A VAT-exempt product is unaffected: the worked example still gives 566.67 %.
    expect(romi.projected({ items: [line()], fund: 22500 }).romi_pct).toBe('566.67');
  });

  it('adds up several products', () => {
    const r = romi.projected({
      items: [line(), line({ product: 'Q', price: 120, unit_cost: 70, qty: 1000 })], fund: 30000
    });
    expect(r.total_revenue).toBe('520000.00');
    expect(r.total_cogs).toBe('320000.00');
    expect(r.net_contribution).toBe('170000.00');
    expect(r.romi_pct).toBe('566.67');
  });

  it('a missing cost is not 0: the ROMI is incomplete and says which product', () => {
    const r = romi.projected({ items: [line(), line({ product: 'NoCost', unit_cost: null })], fund: 22500 });
    expect(r.status).toBe('incomplete');
    expect(r.romi_pct).toBeNull();
    expect(r.total_cogs).toBeNull();
    expect(r.roas).toBe('35.56'); // revenue is known, so ROAS still shows
    expect(r.missing.join(' ')).toMatch(/NoCost: no unit cost/);
  });

  it('a zero fund gives N/A, not a division by zero', () => {
    const r = romi.projected({ items: [line()], fund: 0 });
    expect(r.status).toBe('na');
    expect(r.romi_pct).toBeNull();
    expect(r.roas).toBeNull();
  });

  it('allows a negative ROMI', () => {
    const r = romi.projected({ items: [line({ qty: 50 })], fund: 22500 });
    expect(r.net_contribution).toBe('-7500.00');
    expect(r.romi_pct).toBe('-33.33');
  });

  it('is exact decimal: no floating-point drift, half away from zero', () => {
    expect(romi._fmt(romi._dec('0.1') + romi._dec('0.2'))).toBe('0.30');
    expect(romi._fmt(romi._dec('1.005'))).toBe('1.01');
    expect(romi._fmt(romi._dec('-1.005'))).toBe('-1.01');
    const r = romi.projected({ items: [line({ price: '0.1', qty: '3', unit_cost: '0.07' })], fund: '0.03' });
    expect(r.total_revenue).toBe('0.30');
    expect(r.total_cogs).toBe('0.21');
    expect(r.romi_pct).toBe('200.00');
  });

  it('actual ROMI: attributable gross profit less what was actually spent', () => {
    const a = romi.actual({ lines: [{ product: 'P', qty: 450, net_revenue: '360000', unit_cost: 500 }], spent: 20000 });
    expect(a.gross_profit).toBe('135000.00');
    expect(a.net_contribution).toBe('115000.00');
    expect(a.romi_pct).toBe('575.00');
    expect(romi.actual({ lines: [{ product: 'P', qty: 1, net_revenue: 1, unit_cost: 1 }], spent: 0 }).status).toBe('na');
    expect(romi.actual({ lines: [], spent: 100 }).status).toBe('incomplete');
  });

  it('hides product cost from anyone not allowed to see it', () => {
    const r = romi.projected({ items: [line()], fund: 22500 });
    const approver = JSON.stringify(romi.forViewer(r, 'approver'));
    expect(approver).not.toMatch(/unit_cost|expected_cogs|expected_gross_profit/);
    expect(romi.forViewer(r, 'approver').romi_pct).toBe('566.67');
    const basic = romi.forViewer(r, 'basic');
    expect(JSON.stringify(basic)).not.toMatch(/unit_cost|expected_cogs/);
    expect(basic.romi_pct).toBeNull();
    expect(basic.net_contribution).toBeUndefined();
    expect(basic.total_cogs).toBeUndefined();
    expect(basic.roas).toBe('17.78');
    expect(romi.forViewer(r, 'full').lines[0].unit_cost).toBe('500.00');
  });
});

// Dec 5, 2026: the planning target: fund requested × 10, and that per target attendee (doctor).
describe('ROI target (fund × 10, per attendee)', () => {
  const { target } = require('../src/services/romi');
  test('MKTG-0002: ₱10,000 for 25 doctors → ₱100,000, ₱4,000 each', () => {
    expect(target({ fund: '10000.00', attendees: 25 })).toEqual({ multiplier: '10', expected_return: '100000.00', attendees: 25, per_attendee: '4000.00' });
  });
  test('rounds each share to the centavo', () => {
    expect(target({ fund: '5444', attendees: 3 }).per_attendee).toBe('18146.67');
  });
  test('no attendees: the total still shows, the share does not', () => {
    const t = target({ fund: 2500, attendees: 0 });
    expect(t.expected_return).toBe('25000.00');
    expect(t.per_attendee).toBeNull();
  });
});
