import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractInvoiceSeq,
  advanceInvoiceSequenceAtLeast
} from '../../services/invoiceSequence.js';

test('extractInvoiceSeq parses terminal-prefixed sequences and rejects timestamps/unprefixed legacy IDs', () => {
  assert.equal(extractInvoiceSeq('INV-T1-007548'), 7548);
  assert.equal(extractInvoiceSeq('INV-STOR-000148'), 148);
  assert.equal(extractInvoiceSeq('INV-T2-000067'), 67);
  assert.equal(extractInvoiceSeq('INV-1796872970542'), 0);
  assert.equal(extractInvoiceSeq('INV-726955'), 0);
  assert.equal(extractInvoiceSeq('INV-ADJ-20261211-636C'), 0);
  assert.equal(extractInvoiceSeq('INV-1796872970542', 7549), 7549);
});

test('advanceInvoiceSequenceAtLeast issues MAX(current_seq, excluded.current_seq) upsert for valid sequences', async () => {
  const executed = [];
  const mockExecutor = {
    async execute(stmt) {
      executed.push(stmt);
      return { rows: [] };
    }
  };

  assert.equal(await advanceInvoiceSequenceAtLeast(0, 'T1', mockExecutor), 0);
  assert.equal(executed.length, 0);

  const res = await advanceInvoiceSequenceAtLeast(7548, 'T1', mockExecutor);
  assert.equal(res, 7548);
  assert.equal(executed.length, 1);
  assert.match(executed[0].sql, /MAX\(current_seq,\s*excluded\.current_seq\)/i);
  assert.deepEqual(executed[0].args, ['Sale_T1', 7548]);
});
