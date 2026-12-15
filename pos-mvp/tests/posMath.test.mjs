import assert from 'assert';
import {
  toFils,
  fromFils,
  roundBhd,
  formatBhd,
  calcLineItem,
  calcCartTotals,
  calcChangeDue,
  calcExpectedDrawerCash,
  calcDrawerVariance,
  calcMessSplit,
  calcProfitAndLoss
} from '../utils/posMath.js';

console.log('🧪 Starting posMath Unit Test Suite...\n');

// 1. Core Fils & BHD Primitives
console.log('--- Test 1: Core Fils & BHD Primitives ---');
assert.strictEqual(toFils(1.5), 1500);
assert.strictEqual(toFils('0.005'), 5);
assert.strictEqual(toFils(0), 0);
assert.strictEqual(toFils(null), 0);
assert.strictEqual(fromFils(1500), 1.500);
assert.strictEqual(fromFils(5), 0.005);
assert.strictEqual(roundBhd(0.1234), 0.123);
assert.strictEqual(roundBhd(0.1236), 0.124);
assert.strictEqual(formatBhd(1.5), '1.500');
assert.strictEqual(formatBhd('0.2'), '0.200');
console.log('✅ Core primitives passed');

// 2. Line Item & Bahrain NBR VAT
console.log('--- Test 2: Line Item & Bahrain NBR VAT ---');
// Standard 10% item: 1.100 BHD gross => 1.000 net, 0.100 vat
const standard1 = calcLineItem(1.100, 1, 10);
assert.strictEqual(standard1.grossTotal, 1.100);
assert.strictEqual(standard1.netAmount, 1.000);
assert.strictEqual(standard1.vatAmount, 0.100);
assert.strictEqual(standard1.netAmount + standard1.vatAmount, standard1.grossTotal);

// Zero-rated 0% item: 0.500 BHD gross => 0.500 net, 0.000 vat
const zeroRated = calcLineItem(0.500, 2, 0);
assert.strictEqual(zeroRated.grossTotal, 1.000);
assert.strictEqual(zeroRated.netAmount, 1.000);
assert.strictEqual(zeroRated.vatAmount, 0.000);

// Scale weighted item: 0.355 kg @ 1.250 BHD/kg => 0.444 BHD
const scaleItem = calcLineItem(1.250, 0.355, 10);
assert.strictEqual(scaleItem.grossTotal, 0.444);
assert.strictEqual(scaleItem.netAmount + scaleItem.vatAmount, scaleItem.grossTotal);
console.log('✅ Line item & tax calculations passed');

// 3. Cart Totals Precision
console.log('--- Test 3: Cart Totals Precision ---');
const cart = [
  { price: 1.100, qty: 1, vatRate: 10 },
  { price: 0.500, qty: 2, vatRate: 0 },
  { price: 1.250, qty: 0.355, vatRate: 10 }
];
const cartTotals = calcCartTotals(cart);
assert.strictEqual(cartTotals.finalTotal, 2.544);
assert.strictEqual(Number((cartTotals.subtotal + cartTotals.totalVat).toFixed(3)), cartTotals.finalTotal);
assert.strictEqual(cartTotals.finalTotalStr, '2.544');
console.log('✅ Cart totals passed');

// 4. Tender & Change Due Calculator
console.log('--- Test 4: Tender & Change Due Calculator ---');
// 10 BD note on 9.900 BD cart => exactly 0.100 BD (No float 0.09999999...)
const changeTest1 = calcChangeDue(10.000, 9.900);
assert.strictEqual(changeTest1.changeDue, 0.100);
assert.strictEqual(changeTest1.changeDueStr, '0.100');
assert.strictEqual(changeTest1.isShort, false);

// Customer hands 2.000 BD on 3.500 BD cart => short 1.500 BD
const shortTest = calcChangeDue(2.000, 3.500);
assert.strictEqual(shortTest.changeDue, 0);
assert.strictEqual(shortTest.isShort, true);
assert.strictEqual(shortTest.shortage, 1.500);
assert.strictEqual(shortTest.shortageStr, '1.500');

// Exact cash
const exactTest = calcChangeDue(5.500, 5.500);
assert.strictEqual(exactTest.changeDue, 0);
assert.strictEqual(exactTest.isShort, false);
console.log('✅ Tender & change calculations passed');

// 5. Shift Drawer & Till Reconciliation (Z-Report)
console.log('--- Test 5: Shift Drawer Reconciliation ---');
const expectedCash = calcExpectedDrawerCash({
  openingFloat: 50.000,
  cashSales: 120.500,
  khataCashIn: 15.200,
  cashRefunds: 2.700,
  cashPayouts: 10.000
});
// 50 + 120.500 + 15.200 - 2.700 - 10.000 = 173.000
assert.strictEqual(expectedCash, 173.000);

// Cashier counts 173.000 => Perfectly balanced
const balanced = calcDrawerVariance(173.000, expectedCash);
assert.strictEqual(balanced.variance, 0.000);
assert.strictEqual(balanced.isBalanced, true);

// Cashier counts 170.000 => Shortage -3.000
const shortVariance = calcDrawerVariance(170.000, expectedCash);
assert.strictEqual(shortVariance.variance, -3.000);
assert.strictEqual(shortVariance.isShortage, true);
console.log('✅ Shift drawer reconciliation passed');

// 6. Khata Mess Group Bill Splitting (Conservation of Fils)
console.log('--- Test 6: Khata Mess Group Bill Splitting ---');
// 10.000 BHD split among 3 members: 3.334 + 3.333 + 3.333 = 10.000
const messSplit3 = calcMessSplit(10.000, 3);
assert.strictEqual(messSplit3.firstMemberShare, 3.334);
assert.strictEqual(messSplit3.baseShare, 3.333);
const sumShares3 = messSplit3.memberShares.reduce((a, b) => a + b, 0);
assert.strictEqual(Number(sumShares3.toFixed(3)), 10.000);

// 1.000 BHD split among 7 members:
const messSplit7 = calcMessSplit(1.000, 7);
const sumShares7 = messSplit7.memberShares.reduce((a, b) => a + b, 0);
assert.strictEqual(Number(sumShares7.toFixed(3)), 1.000);
console.log('✅ Mess bill splitting passed (Conservation of Fils verified)');

// 7. Profit & Loss (P&L) Accounting
console.log('--- Test 7: Profit & Loss Accounting ---');
const pnl = calcProfitAndLoss({
  grossRevenue: 1000.000,
  totalVat: 50.000, // Net Revenue = 950.000
  cogs: 650.000,   // Gross Profit = 300.000
  businessExpenses: 120.000, // Operating Profit = 180.000
  personalWithdrawals: 50.000 // Net Retained = 130.000
});
assert.strictEqual(pnl.netRevenue, 950.000);
assert.strictEqual(pnl.grossProfit, 300.000);
assert.strictEqual(pnl.operatingProfit, 180.000);
assert.strictEqual(pnl.personalWithdrawals, 50.000);
assert.strictEqual(pnl.netRetainedCash, 130.000);
console.log('✅ P&L calculations passed');

console.log('\n🎉 ALL posMath UNIT TESTS PASSED WITH 100% SUCCESS!');
