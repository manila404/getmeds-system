'use strict';

jest.mock('../src/db/database', () => ({ prepare: jest.fn() }));
jest.mock('../src/integrations/zoho', () => ({}));
jest.mock('../src/services/auditService', () => ({ logEvent: jest.fn() }));

const { groupItemsByInvoicingFrom } = require('../src/services/orderSplitService');

describe('groupItemsByInvoicingFrom — 0-item primary guard', () => {
  test('promotes the sole item entity to primary when 100% of items override the header entity', () => {
    const items = [
      { id: 1, name: 'GemGet 1G', invoicing_from: 'Getmeds Philippines Inc.' },
      { id: 2, name: 'GemGet 200mg', invoicing_from: 'Getmeds Philippines Inc.' },
    ];
    const grouped = groupItemsByInvoicingFrom(items, '2mg Incorporated');
    expect(grouped.primaryItems).toHaveLength(2);
    expect(grouped.splitItems).toBeNull();
    expect(grouped.splitInvoicingFrom).toBeNull();
    expect(grouped.primaryInvoicingFrom).toBe('Getmeds Philippines Inc.');
  });

  test('still splits normally when both entities have items', () => {
    const items = [
      { id: 1, name: 'Item A', invoicing_from: '2mg Incorporated' },
      { id: 2, name: 'Item B', invoicing_from: 'Getmeds Philippines Inc.' },
    ];
    const grouped = groupItemsByInvoicingFrom(items, '2mg Incorporated');
    expect(grouped.primaryItems).toHaveLength(1);
    expect(grouped.splitItems).toHaveLength(1);
    expect(grouped.splitInvoicingFrom).toBe('Getmeds Philippines Inc.');
    expect(grouped.primaryInvoicingFrom).toBe('2mg Incorporated');
  });
});
