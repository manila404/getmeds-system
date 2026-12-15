'use strict';

const { evaluateLinePrice, MAX_HYDRATE_PER_CLICK } = require('../src/services/customerPriceHistoryService');

describe('customerPriceHistoryService.evaluateLinePrice', () => {
  test('caps on-demand Zoho hydration strictly at 5 SOs per click', () => {
    expect(MAX_HYDRATE_PER_CLICK).toBe(5);
  });

  test('marks ₱0 freebies / promats as freebie with no alert', () => {
    const res = evaluateLinePrice({ currentPrice: 0, listPrice: 500, history: [] });
    expect(res.verdict).toBe('freebie');
    expect(res.needs_attention).toBe(false);
    expect(res.below_list).toBe(false);
  });

  test('flags price lower than customer last order as lower_than_last', () => {
    const res = evaluateLinePrice({
      currentPrice: 410,
      listPrice: 500,
      history: [{ unit_price: 450, order_date: '2026-11-12' }],
    });
    expect(res.verdict).toBe('lower_than_last');
    expect(res.needs_attention).toBe(true);
    expect(res.vs_last_diff).toBe(-40);
    expect(res.below_list).toBe(true);
  });

  test('confirms price matching customer last order (within 5 centavo tolerance)', () => {
    const res = evaluateLinePrice({
      currentPrice: 450.02,
      listPrice: 500,
      history: [{ unit_price: 450, order_date: '2026-11-12' }],
    });
    expect(res.verdict).toBe('matches_last');
    expect(res.needs_attention).toBe(false);
    expect(res.below_list).toBe(true);
  });

  test('reports higher_than_last without triggering alert', () => {
    const res = evaluateLinePrice({
      currentPrice: 470,
      listPrice: 500,
      history: [{ unit_price: 450, order_date: '2026-11-12' }],
    });
    expect(res.verdict).toBe('higher_than_last');
    expect(res.needs_attention).toBe(false);
    expect(res.vs_last_diff).toBe(20);
  });

  test('flags below-list price when customer has no past record of this medicine', () => {
    const res = evaluateLinePrice({
      currentPrice: 50,
      listPrice: 100.2,
      history: [],
    });
    expect(res.verdict).toBe('below_list_no_history');
    expect(res.needs_attention).toBe(true);
    expect(res.below_list).toBe(true);
    expect(res.vs_list_pct).toBe(-50.1);
  });

  test('recognizes at_list and above_list with no alerts', () => {
    const atList = evaluateLinePrice({ currentPrice: 500, listPrice: 500, history: [] });
    expect(atList.verdict).toBe('at_list');
    expect(atList.needs_attention).toBe(false);

    const above = evaluateLinePrice({ currentPrice: 525, listPrice: 500, history: [] });
    expect(above.verdict).toBe('above_list');
    expect(above.needs_attention).toBe(false);
  });

  test('falls back cleanly to no_baseline when list price and history are missing', () => {
    const res = evaluateLinePrice({ currentPrice: 120, listPrice: null, history: [] });
    expect(res.verdict).toBe('no_baseline');
    expect(res.needs_attention).toBe(false);
  });
});
