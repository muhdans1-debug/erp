// Non-destructive verification of backend posMath mathematical invariants
import assert from 'assert';
import { toFils, fromFils, roundBhd, calcLineItem, calcCartTotals } from '../../utils/posMath.js';

console.log('🔢 Verifying posMath 3-decimal BHD & Fils Invariants...');

// 1. Floating-point drift prevention (0.1 + 0.2 BHD)
assert.strictEqual(fromFils(toFils(0.1) + toFils(0.2)), 0.3);
assert.strictEqual(roundBhd(1.0055), 1.006);
assert.strictEqual(toFils('12.345'), 12345);
assert.strictEqual(toFils(null), 0);

// 2. Conservation of Fils & Tax-Inclusive Reverse VAT (10%)
for (const gross of [0.050, 0.100, 0.150, 0.250, 0.900, 1.100, 3.750, 19.995]) {
  const line10 = calcLineItem(gross, 1, 10);
  assert.strictEqual(
    line10.netFils + line10.vatFils,
    line10.grossTotalFils,
    `Fils conservation violated on 10% VAT item BD ${gross}`
  );

  const line0 = calcLineItem(gross, 1, 0);
  assert.strictEqual(line0.vatFils, 0, `0% VAT item should have 0 vatFils (got ${line0.vatFils})`);
  assert.strictEqual(line0.netFils, line0.grossTotalFils);
}

// 3. Multi-item mixed VAT cart aggregation
const mixedCart = [
  { id: 'a', name: 'Biscuits', price: 0.050, qty: 2, vatRate: 10 },
  { id: 'b', name: 'BANANA', price: 0.900, qty: 1.5, vatRate: 0 },
  { id: 'c', name: 'Cake 100', price: 0.100, originalPrice: 0.150, qty: 1, vatRate: 10 },
];
const totals = calcCartTotals(mixedCart);
assert.strictEqual(totals.finalTotalStr, '1.550', `Expected mixed cart total 1.550, got ${totals.finalTotalStr}`);
assert.strictEqual(
  toFils(totals.subtotal) + toFils(totals.totalVat),
  toFils(totals.finalTotal),
  'Cart subtotal + totalVat must equal finalTotal in integer fils'
);
assert.strictEqual(totals.totalSavingsStr, '0.050');

console.log('✅ All posMath BHD/Fils invariants verified (0 discrepancies).');
