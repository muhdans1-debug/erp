import assert from 'node:assert/strict';
import { calculateProportionalMessAllocation } from '../services/khataAllocationService.js';

console.log('--- STARTING PROPORTIONAL ALLOCATION UNIT TESTS ---');

// Test 1: Ashraf Scenario (Lkjh: 0.300 BD, Camp: 0.167 BD, Total: 0.467 BD)
// Paying 25% (quarter): 0.467 * 0.25 = 0.11675 -> 0.117 BD
const ashrafMesses = [
  { id: 'mess_camp', name: 'Camp', bal: 0.167 },
  { id: 'mess_lkjh', name: 'Lkjh', bal: 0.300 }
];

const quarterResult = calculateProportionalMessAllocation(0.117, ashrafMesses);
console.log('Quarter Allocation Result:', quarterResult);

assert.equal(quarterResult.totalAllocated, 0.117, 'Total allocated must equal 0.117');
assert.equal(quarterResult.allocations['mess_lkjh'], 0.075, 'Lkjh should receive 0.075 BD');
assert.equal(quarterResult.allocations['mess_camp'], 0.042, 'Camp should receive 0.042 BD');
assert.equal(quarterResult.surplusToPersonal, 0, 'Surplus to personal should be 0');
assert.equal(quarterResult.remainingDebt['mess_lkjh'], 0.225, 'Lkjh remaining should be 0.225 BD');
assert.equal(quarterResult.remainingDebt['mess_camp'], 0.125, 'Camp remaining should be 0.125 BD');
console.log('✅ Test 1 Passed: 25% Quarter payment divided proportionally without drift');

// Test 2: Overpayment Scenario (Paying 1.000 BD on 0.467 BD total debt)
const overResult = calculateProportionalMessAllocation(1.000, ashrafMesses);
console.log('Overpayment Result:', overResult);

assert.equal(overResult.totalAllocated, 0.467, 'Total allocated to mess should be capped at 0.467');
assert.equal(overResult.allocations['mess_lkjh'], 0.300, 'Lkjh fully cleared to 0.300');
assert.equal(overResult.allocations['mess_camp'], 0.167, 'Camp fully cleared to 0.167');
assert.equal(overResult.remainingDebt['mess_lkjh'], 0, 'Lkjh remaining should be 0');
assert.equal(overResult.remainingDebt['mess_camp'], 0, 'Camp remaining should be 0');
assert.equal(overResult.surplusToPersonal, 0.533, 'Surplus of 0.533 BD must route to personal advance');
console.log('✅ Test 2 Passed: Overpayment clears rooms to 0.000 and routes surplus to personal');

// Test 3: Zero or Negative Edge Cases
const zeroResult = calculateProportionalMessAllocation(0, ashrafMesses);
assert.equal(zeroResult.totalAllocated, 0);
assert.equal(zeroResult.surplusToPersonal, 0);
assert.equal(zeroResult.remainingDebt['mess_camp'], 0.167);
assert.equal(zeroResult.remainingDebt['mess_lkjh'], 0.300);

const emptyResult = calculateProportionalMessAllocation(5.000, []);
assert.equal(emptyResult.totalAllocated, 0);
assert.equal(emptyResult.surplusToPersonal, 5.000);
console.log('✅ Test 3 Passed: Zero & empty edge cases handled safely');

// Test 4: 3-Room Complex Split (Room 1: 10.000, Room 2: 20.000, Room 3: 30.000, Total: 60.000)
// Paying 15.000 BD (25%)
const threeMesses = [
  { id: 'r1', bal: 10.000 },
  { id: 'r2', bal: 20.000 },
  { id: 'r3', bal: 30.000 }
];
const threeResult = calculateProportionalMessAllocation(15.000, threeMesses);
assert.equal(threeResult.allocations['r1'], 2.500);
assert.equal(threeResult.allocations['r2'], 5.000);
assert.equal(threeResult.allocations['r3'], 7.500);
assert.equal(threeResult.totalAllocated, 15.000);
console.log('✅ Test 4 Passed: 3-room complex proportional split verified');

console.log('=============================================');
console.log('🎉 ALL PROPORTIONAL ALLOCATION TESTS PASSED!');
console.log('=============================================');
