'use strict';

jest.mock('../src/db/pg', () => ({
  init: jest.fn().mockResolvedValue(undefined),
  close: jest.fn().mockResolvedValue(undefined),
  prepare: jest.fn(() => ({
    get: jest.fn().mockResolvedValue(null),
    all: jest.fn().mockResolvedValue([]),
    run: jest.fn().mockResolvedValue({}),
  })),
}));
jest.mock('../src/db/database', () => ({
  init: jest.fn().mockResolvedValue(undefined),
  close: jest.fn().mockResolvedValue(undefined),
  prepare: jest.fn(() => ({
    get: jest.fn().mockResolvedValue(null),
    all: jest.fn().mockResolvedValue([]),
    run: jest.fn().mockResolvedValue({}),
  })),
}));

const { mapZohoInvoiceBatchError } = require('../src/services/deliveryReceiptService');
const { DispatchBatchError } = require('../src/services/dispatchBatchService');

describe('mapZohoInvoiceBatchError', () => {
  test('maps Zoho missing-batch error to a 422 DispatchBatchError naming the item', () => {
    const err = new Error('The batch number cannot be left empty for item "Anti D 300mcg/ml". Please enter a valid input.');
    const mapped = mapZohoInvoiceBatchError(err);
    expect(mapped).toBeInstanceOf(DispatchBatchError);
    expect(mapped.status).toBe(422);
    expect(mapped.code).toBe('BATCH_REQUIRED');
    expect(mapped.message).toContain('Anti D 300mcg/ml');
    expect(mapped.message).toContain('Pick Batches');
  });

  test('maps Zoho batch stock/quantity rejection to 422 BATCH_INVALID', () => {
    const err = new Error('The batch quantity exceeds the available batch stock.');
    const mapped = mapZohoInvoiceBatchError(err);
    expect(mapped).toBeInstanceOf(DispatchBatchError);
    expect(mapped.status).toBe(422);
    expect(mapped.code).toBe('BATCH_INVALID');
  });

  test('returns null for unrelated Zoho errors so they keep normal error handling', () => {
    const err = new Error('Zoho rate limit exceeded');
    expect(mapZohoInvoiceBatchError(err)).toBeNull();
  });
});
