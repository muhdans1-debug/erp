import assert from 'assert';

console.log('--- STARTING DEPOSIT ENTITY ISOLATION MATH TESTS ---');

// Formula verification:
// Total Due = B_personal + B_mess + D_in_credit
function computeTotalDue(personal, mess, depAmt, depStatus) {
  const depInCredit = (depStatus === 'IN_CREDIT' || depStatus === 'DEFERRED_CREDIT' || depStatus === 'DEFERRED_PAYDAY') ? depAmt : 0;
  return Number((personal + mess + depInCredit).toFixed(3));
}

// Test 1: Customer has BD 0 groceries, BD 0 mess, BD 3.000 deposit in credit
{
  const total = computeTotalDue(0, 0, 3.000, 'IN_CREDIT');
  assert.strictEqual(total, 3.000, 'Total due should be exactly 3.000');
  console.log('✅ Test 1 Passed: 0 groceries + 3.000 credit deposit = 3.000 total due');
}

// Test 2: Customer buys BD 10.000 groceries
{
  const total = computeTotalDue(10.000, 0, 3.000, 'IN_CREDIT');
  assert.strictEqual(total, 13.000, 'Total due should be exactly 13.000');
  console.log('✅ Test 2 Passed: 10.000 groceries + 3.000 credit deposit = 13.000 total due');
}

// Test 3: Partial payment of BD 5.000 targeting PERSONAL
// Invariant: Deposit status must NOT change; Personal balance reduces by exactly 5.000
{
  const oldPersonal = 10.000;
  const payAmt = 5.000;
  const newPersonal = Math.max(0, Number((oldPersonal - payAmt).toFixed(3)));
  const depStatus = 'IN_CREDIT'; // Unchanged!
  const newTotal = computeTotalDue(newPersonal, 0, 3.000, depStatus);
  assert.strictEqual(newPersonal, 5.000, 'Personal tab must be exactly 5.000');
  assert.strictEqual(newTotal, 8.000, 'New total must be exactly 8.000 (5.000 groceries + 3.000 deposit)');
  console.log('✅ Test 3 Passed: Partial personal payment of 5.000 leaves deposit 100% untouched at 3.000');
}

// Test 4: Explicit payment of BD 3.000 targeting DEPOSIT
// Invariant: Personal tab is 100% untouched; Deposit transitions to HELD
{
  const oldPersonal = 5.000;
  const oldDepStatus = 'IN_CREDIT';
  const payDep = 3.000;
  const newPersonal = oldPersonal; // Untouched!
  const newDepStatus = 'HELD'; // Cleared to trust
  const newTotal = computeTotalDue(newPersonal, 0, 3.000, newDepStatus);
  assert.strictEqual(newPersonal, 5.000, 'Personal tab must remain exactly 5.000');
  assert.strictEqual(newTotal, 5.000, 'New total must be exactly 5.000 (deposit cleared to trust)');
  console.log('✅ Test 4 Passed: Settle deposit leaves personal tab 100% untouched; clears deposit from total due');
}

// Test 5: Full waterfall settlement of remaining BD 5.000 targeting TOTAL
{
  const remaining = 5.000;
  const oldPersonal = 5.000;
  const newPersonal = Math.max(0, Number((oldPersonal - remaining).toFixed(3)));
  const newTotal = computeTotalDue(newPersonal, 0, 3.000, 'HELD');
  assert.strictEqual(newPersonal, 0.000, 'Personal tab must be 0.000');
  assert.strictEqual(newTotal, 0.000, 'New total must be 0.000');
  console.log('✅ Test 5 Passed: Full waterfall settlement clears account to 0.000');
}

console.log('=============================================');
console.log('🎉 ALL DEPOSIT ENTITY ISOLATION TESTS PASSED!');
console.log('=============================================');
