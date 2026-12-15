'use strict';

const { evaluateLinePrice, MAX_HYDRATE_PER_CLICK } = require('../src/services/customerPriceHistoryService');

describe('customerPriceHistoryService.evaluateLinePrice', () => {
  test('caps on-demand Zoho hydration strictly at 5 SOs per click', () => {
    expect(MAX_HYDRATE_PER_CLICK).toBe(5);
  });

  test('marks ₱0 freebies / promats as freebie with no alert', () => {
    const res = evaluateLinePrice({ currentPrice: 0, history: [] });
    expect(res.verdict).toBe('freebie');
    expect(res.needs_attention).toBe(false);
  });

  test('flags price lower than customer last order as lower_than_last', () => {
    const res = evaluateLinePrice({
      currentPrice: 410,
      history: [{ unit_price: 450, order_date: '2026-11-12' }],
    });
    expect(res.verdict).toBe('lower_than_last');
    expect(res.needs_attention).toBe(true);
    expect(res.vs_last_diff).toBe(-40);
  });

  test('confirms price matching customer last order (within 5 centavo tolerance)', () => {
    const res = evaluateLinePrice({
      currentPrice: 450.02,
      history: [{ unit_price: 450, order_date: '2026-11-12' }],
    });
    expect(res.verdict).toBe('matches_last');
    expect(res.needs_attention).toBe(false);
  });

  test('reports higher_than_last without triggering alert', () => {
    const res = evaluateLinePrice({
      currentPrice: 470,
      history: [{ unit_price: 450, order_date: '2026-11-12' }],
    });
    expect(res.verdict).toBe('higher_than_last');
    expect(res.needs_attention).toBe(false);
    expect(res.vs_last_diff).toBe(20);
  });

  test('marks item with no prior customer order as first_time_item with no false alert', () => {
    const res = evaluateLinePrice({
      currentPrice: 50,
      history: [],
    });
    expect(res.verdict).toBe('first_time_item');
    expect(res.needs_attention).toBe(false);
    expect(res.last_price).toBeNull();
  });
});
