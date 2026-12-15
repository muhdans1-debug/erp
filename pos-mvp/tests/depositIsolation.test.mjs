import assert from 'assert';

console.log('🧪 Starting Card Deposit Subledger Isolation Test...\n');

// Mock KhataLedger rows
function calculateGroceryBalance(entries) {
  let sumFils = 0;
  for (const entry of entries) {
    const isExcludedType = ['CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND', 'CARD_DEPOSIT_VOID', 'VOIDED'].includes(entry.type);
    const isExcludedSubledger = ['DEPOSIT', 'DEPOSIT_DEFERRED', 'CASH_ADVANCE'].includes(entry.subledger_type || '');
    
    if (!isExcludedType && !isExcludedSubledger) {
      sumFils += Math.round(Number(entry.amount || 0) * 1000);
    }
  }
  return Number((sumFils / 1000).toFixed(3));
}

// Scenario 1: Customer enrolls with deferred deposit (+3.000 BD)
console.log('--- Test 1: Enrollment with Deferred Deposit ---');
let ledger = [
  { id: 'DEP-1', amount: 3.000, type: 'CHARGE', subledger_type: 'DEPOSIT_DEFERRED' }
];
let bal = calculateGroceryBalance(ledger);
assert.strictEqual(bal, 0.000, 'Grocery balance must remain 0.000 when deposit is deferred');
console.log('✅ Deferred deposit does not alter grocery balance: BD', bal.toFixed(3));

// Scenario 2: Customer buys 5.250 BD groceries
console.log('\n--- Test 2: Grocery Purchase ---');
ledger.push({ id: 'INV-1', amount: 5.250, type: 'CHARGE', subledger_type: 'PERSONAL' });
bal = calculateGroceryBalance(ledger);
assert.strictEqual(bal, 5.250, 'Grocery balance must be 5.250 BD');
console.log('✅ Grocery balance tracks purchase: BD', bal.toFixed(3));

// Scenario 3: Customer pays deposit (3.000 BD)
console.log('\n--- Test 3: Settle Card Deposit ---');
ledger.push({ id: 'tx_settle_dep', amount: -3.000, type: 'PAYMENT', subledger_type: 'DEPOSIT' });
bal = calculateGroceryBalance(ledger);
assert.strictEqual(bal, 5.250, 'Grocery balance must NOT be reduced by card deposit payment');
console.log('✅ Grocery balance unaffected by deposit settlement: BD', bal.toFixed(3));

// Scenario 4: Manager voids the deposit payment
console.log('\n--- Test 4: Void Deposit Payment ---');
// In new architecture, voiding deposit payment sets entry to VOIDED and inserts zero-impact CARD_DEPOSIT_VOID
ledger = ledger.map(e => e.id === 'tx_settle_dep' ? { ...e, type: 'VOIDED' } : e);
ledger.push({ id: 'rev_dep', amount: 0.000, type: 'CARD_DEPOSIT_VOID', subledger_type: 'DEPOSIT' });
bal = calculateGroceryBalance(ledger);
assert.strictEqual(bal, 5.250, 'Voiding deposit payment must NOT alter grocery balance');
console.log('✅ Voiding deposit payment does NOT inject credit/debt into grocery tab: BD', bal.toFixed(3));

// Scenario 5: Manager voids the deposit issuance charge (DEP-1)
console.log('\n--- Test 5: Void Deposit Charge ---');
ledger = ledger.map(e => e.id === 'DEP-1' ? { ...e, type: 'VOIDED' } : e);
ledger.push({ id: 'rev_charge', amount: 0.000, type: 'CARD_DEPOSIT_VOID', subledger_type: 'DEPOSIT' });
bal = calculateGroceryBalance(ledger);
assert.strictEqual(bal, 5.250, 'Voiding deposit charge must NOT grant 3.000 BD grocery credit');
console.log('✅ Voiding deposit charge does NOT grant free shopping credit: BD', bal.toFixed(3));

// Scenario 6: Customer pays 5.250 BD for groceries
console.log('\n--- Test 6: Settle Grocery Debt ---');
ledger.push({ id: 'tx_settle_grocery', amount: -5.250, type: 'PAYMENT', subledger_type: 'PERSONAL' });
bal = calculateGroceryBalance(ledger);
assert.strictEqual(bal, 0.000, 'Grocery balance reaches exact 0.000');
console.log('✅ Grocery debt fully cleared: BD', bal.toFixed(3));

console.log('\n🎉 ALL CARD DEPOSIT SUBLEDGER ISOLATION TESTS PASSED 100%!');
