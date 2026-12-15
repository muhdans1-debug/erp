import assert from 'node:assert/strict';
import { db } from '../db.js';
import { calculateProportionalMessAllocation } from '../services/khataAllocationService.js';
import { getCustomerWithBalanceById, fetchMessGroupDetails } from '../routes/khata.js';

console.log('========================================================');
console.log('🚀 RUNNING END-TO-END SMART ALLOCATION & SAFEGUARD SUITE');
console.log('========================================================\n');

// Part 1: Verify current clean state of Ashraf and Camp group
console.log('--- Step 1: Checking Live Ashraf and Camp / Lkjh Groups ---');
const ashrafId = '9e0649d4-b811-45b2-b2b2-b6bab3a7ed8e';
const ashraf = await getCustomerWithBalanceById(ashrafId);
console.log(`Ashraf Name: ${ashraf?.name}`);
console.log(`Ashraf Total Balance: ${ashraf?.currentBalance} BD`);
console.log(`Ashraf Personal Balance: ${ashraf?.personalBalance} BD`);
console.log(`Ashraf Mess Share Total: ${ashraf?.messShare} BD`);
console.log(`Ashraf Messes:`, ashraf?.messes?.map(m => ({ id: m.id, name: m.name, myShare: m.myShare })));

assert.ok(ashraf, 'Ashraf must exist');
assert.equal(ashraf.personalBalance, 30.75, 'Ashraf personal balance must be 30.750 BD');
assert.equal(ashraf.currentBalance, Number((ashraf.personalBalance + ashraf.messShare).toFixed(3)), 'Ashraf total must equal personal + messShare');

const campGroup = await fetchMessGroupDetails('mess_1794997840967_gvy8');
console.log(`Camp Group Name: ${campGroup?.name}`);
console.log(`Camp Total Balance: ${campGroup?.totalBalance} BD`);
console.log(`Camp Members:`, campGroup?.members?.map(m => ({ name: m.name, messShare: m.messShare })));

assert.ok(campGroup, 'Camp group must exist');
assert.ok(campGroup.totalBalance > 0, 'Camp total balance must be strictly positive (NO negative numbers!)');

const lkjhGroup = await fetchMessGroupDetails('mess_1794929075211_1d2j');
console.log(`Lkjh Group Name: ${lkjhGroup?.name}`);
console.log(`Lkjh Total Balance: ${lkjhGroup?.totalBalance} BD`);
assert.ok(lkjhGroup, 'Lkjh group must exist');
assert.ok(lkjhGroup.totalBalance > 0, 'Lkjh total balance must be strictly positive');
console.log('✅ Step 1 Verified: Live data is clean, positive, and accurate.\n');


// Part 2: End-to-end multi-account smart settlement simulation on isolated test account
console.log('--- Step 2: Setting up Isolated Test Customer & Mess Accounts ---');
const testCustId = `test_sim_${Date.now()}`;
const campId = 'mess_1794997840967_gvy8';
const lkjhId = 'mess_1794929075211_1d2j';

// Insert test customer
await db.execute({
  sql: `INSERT INTO Customer (id, tenantId, name, phone, is_active, credit_limit)
        VALUES (?, 'tenant_askar_01', 'Simulation Test Customer', '99990000', 1, 100.0)`,
  args: [testCustId]
});

// Setup Initial Debt:
// Personal: 30.000 BD
// Camp Mess Share: 0.167 BD
// Lkjh Mess Share: 0.300 BD
// Total: 30.467 BD
await db.execute({
  sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, timestamp, created_at, subledger_type, mess_id)
        VALUES (?, 'tenant_askar_01', ?, 30.000, 'CHARGE', 'Initial Personal Debt', datetime('now'), datetime('now'), 'PERSONAL', NULL)`,
  args: [`tx_p_${Date.now()}`, testCustId]
});

await db.execute({
  sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, timestamp, created_at, subledger_type, mess_id)
        VALUES (?, 'tenant_askar_01', ?, 0.167, 'CHARGE', 'Initial Camp Debt', datetime('now'), datetime('now'), 'MESS_SHARE', ?)`,
  args: [`tx_m1_${Date.now()}`, testCustId, campId]
});

await db.execute({
  sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, timestamp, created_at, subledger_type, mess_id)
        VALUES (?, 'tenant_askar_01', ?, 0.300, 'CHARGE', 'Initial Lkjh Debt', datetime('now'), datetime('now'), 'MESS_SHARE', ?)`,
  args: [`tx_m2_${Date.now()}`, testCustId, lkjhId]
});

let simCust = await getCustomerWithBalanceById(testCustId);
console.log(`Initial Sim Customer: Personal = ${simCust.personalBalance}, MessShare = ${simCust.messShare}, Total = ${simCust.currentBalance}`);
assert.equal(simCust.personalBalance, 30.000);
assert.equal(simCust.messShare, 0.467);
assert.equal(simCust.currentBalance, 30.467);
console.log('✅ Test account setup complete.\n');


// --- Test Scenario A: Paying 25% (0.117 BD) towards Mess Share (Multi-Mess Proportional Division) ---
console.log('--- Step 3: Scenario A - 25% Quarter Payment on Mess Share (0.117 BD) ---');
{
  const settleAmount = 0.117;
  // Mode 2B simulation via calculateProportionalMessAllocation
  const mDebtRes = await db.execute({
    sql: `SELECT mess_id, ROUND(COALESCE(SUM(amount), 0), 3) AS bal 
          FROM KhataLedger 
          WHERE customerId = ? AND mess_id IS NOT NULL AND mess_id != '' 
          GROUP BY mess_id HAVING bal > 0 ORDER BY bal DESC`,
    args: [testCustId]
  });
  const activeMesses = mDebtRes.rows.map(r => ({ mess_id: r.mess_id, bal: Number(r.bal) }));
  const propRes = calculateProportionalMessAllocation(settleAmount, activeMesses.map(m => ({ id: m.mess_id, bal: m.bal })));

  console.log('Allocation computed:', propRes.allocations);
  assert.equal(propRes.allocations[lkjhId], 0.075, 'Lkjh gets 0.075 BD');
  assert.equal(propRes.allocations[campId], 0.042, 'Camp gets 0.042 BD');
  assert.equal(propRes.surplusToPersonal, 0, 'No surplus to personal');

  // Insert ledger entries
  for (const m of activeMesses) {
    const pay = propRes.allocations[m.mess_id] || 0;
    if (pay > 0) {
      await db.execute({
        sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, timestamp, created_at, subledger_type, mess_id)
              VALUES (?, 'tenant_askar_01', ?, ?, 'PAYMENT', 'Mess Share Settle', datetime('now'), datetime('now'), 'MESS_SHARE', ?)`,
        args: [`tx_settle_${Date.now()}_${m.mess_id.slice(-4)}`, testCustId, -pay, m.mess_id]
      });
    }
  }

  simCust = await getCustomerWithBalanceById(testCustId);
  console.log(`After 25% payment: Personal = ${simCust.personalBalance}, MessShare = ${simCust.messShare}, Total = ${simCust.currentBalance}`);
  assert.equal(simCust.personalBalance, 30.000, 'Personal tab MUST be untouched');
  assert.equal(simCust.messShare, 0.350, 'Mess share reduced from 0.467 to 0.350 (0.467 - 0.117)');
  assert.equal(simCust.currentBalance, 30.350, 'Total balance is 30.350 BD');

  const campShare = simCust.messes.find(m => m.id === campId)?.myShare;
  const lkjhShare = simCust.messes.find(m => m.id === lkjhId)?.myShare;
  console.log(`New Camp Share: ${campShare} BD, New Lkjh Share: ${lkjhShare} BD`);
  assert.equal(campShare, 0.125, 'Camp share should be exactly 0.125 BD (0.167 - 0.042)');
  assert.equal(lkjhShare, 0.225, 'Lkjh share should be exactly 0.225 BD (0.300 - 0.075)');
  console.log('✅ Scenario A Verified: Exact proportional split without any account drift!\n');
}


// --- Test Scenario B: Targeted Single-Room Payment (0.050 BD to Camp specifically) ---
console.log('--- Step 4: Scenario B - Targeted Payment to Camp only (0.050 BD) ---');
{
  const settleAmount = 0.050;
  await db.execute({
    sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, timestamp, created_at, subledger_type, mess_id)
          VALUES (?, 'tenant_askar_01', ?, ?, 'PAYMENT', 'Camp Targeted Settle', datetime('now'), datetime('now'), 'MESS_SHARE', ?)`,
    args: [`tx_settle_${Date.now()}_camp`, testCustId, -settleAmount, campId]
  });

  simCust = await getCustomerWithBalanceById(testCustId);
  const campShare = simCust.messes.find(m => m.id === campId)?.myShare;
  const lkjhShare = simCust.messes.find(m => m.id === lkjhId)?.myShare;
  console.log(`After Camp-targeted payment: Camp = ${campShare}, Lkjh = ${lkjhShare}, Personal = ${simCust.personalBalance}`);
  assert.equal(campShare, 0.075, 'Camp share reduced from 0.125 to 0.075 BD');
  assert.equal(lkjhShare, 0.225, 'Lkjh share remained untouched at 0.225 BD');
  assert.equal(simCust.personalBalance, 30.000, 'Personal tab remained untouched at 30.000 BD');
  console.log('✅ Scenario B Verified: Targeted single-room payment touches only the specified room!\n');
}


// --- Test Scenario C: Overpayment Safeguard (Paying 1.000 BD when Mess Debt is only 0.300 BD) ---
console.log('--- Step 5: Scenario C - Overpayment Safeguard (Paying 1.000 BD on 0.300 BD Mess Debt) ---');
{
  // Total remaining mess debt is Camp (0.075) + Lkjh (0.225) = 0.300 BD.
  // Paying 1.000 BD towards Mess.
  // SAFEGUARD RULE: Mess rooms are capped at their exact debt (0.075 and 0.225).
  // Neither mess room can EVER go negative!
  // Remaining surplus (0.700 BD) MUST be credited to Personal Tab advance credit (subledger_type: PERSONAL, mess_id: NULL).
  const settleAmount = 1.000;
  const activeMesses = [
    { id: lkjhId, bal: 0.225 },
    { id: campId, bal: 0.075 }
  ];
  const propRes = calculateProportionalMessAllocation(settleAmount, activeMesses);
  console.log('Overpayment allocation result:', propRes);

  assert.equal(propRes.totalAllocated, 0.300, 'Total allocated to messes capped at exactly 0.300 BD');
  assert.equal(propRes.allocations[lkjhId], 0.225, 'Lkjh cleared to 0');
  assert.equal(propRes.allocations[campId], 0.075, 'Camp cleared to 0');
  assert.equal(propRes.remainingDebt[lkjhId], 0, 'Lkjh remaining is 0');
  assert.equal(propRes.remainingDebt[campId], 0, 'Camp remaining is 0');
  assert.equal(propRes.surplusToPersonal, 0.700, 'Surplus 0.700 BD routed to personal advance credit');

  // Insert ledger entries matching Mode 2B
  await db.execute({
    sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, timestamp, created_at, subledger_type, mess_id)
          VALUES (?, 'tenant_askar_01', ?, ?, 'PAYMENT', 'Lkjh Clear', datetime('now'), datetime('now'), 'MESS_SHARE', ?)`,
    args: [`tx_settle_${Date.now()}_lkjh_clear`, testCustId, -0.225, lkjhId]
  });

  await db.execute({
    sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, timestamp, created_at, subledger_type, mess_id)
          VALUES (?, 'tenant_askar_01', ?, ?, 'PAYMENT', 'Camp Clear', datetime('now'), datetime('now'), 'MESS_SHARE', ?)`,
    args: [`tx_settle_${Date.now()}_camp_clear`, testCustId, -0.075, campId]
  });

  await db.execute({
    sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, timestamp, created_at, subledger_type, mess_id)
          VALUES (?, 'tenant_askar_01', ?, ?, 'PAYMENT', 'Surplus to Personal Advance', datetime('now'), datetime('now'), 'PERSONAL', NULL)`,
    args: [`tx_settle_${Date.now()}_surplus`, testCustId, -0.700]
  });

  simCust = await getCustomerWithBalanceById(testCustId);
  const campShare = simCust.messes.find(m => m.id === campId)?.myShare;
  const lkjhShare = simCust.messes.find(m => m.id === lkjhId)?.myShare;
  console.log(`After Overpayment: Camp = ${campShare}, Lkjh = ${lkjhShare}, Personal = ${simCust.personalBalance}, Total = ${simCust.currentBalance}`);

  assert.equal(campShare, 0, 'Camp share is 0.000 BD (NOT negative!)');
  assert.equal(lkjhShare, 0, 'Lkjh share is 0.000 BD (NOT negative!)');
  assert.equal(simCust.messShare, 0, 'Total mess share is 0.000 BD');
  assert.equal(simCust.personalBalance, 29.300, 'Personal tab balance decreased from 30.000 to 29.300 BD from surplus credit');
  assert.equal(simCust.currentBalance, 29.300, 'Total balance is 29.300 BD');
  console.log('✅ Scenario C Verified: Strict safeguard against negative numbers on mess accounts fully confirmed!\n');
}


// --- Test Scenario D: Personal Tab Settlement ---
console.log('--- Step 6: Scenario D - Personal Tab Payment (9.300 BD) ---');
{
  const settleAmount = 9.300;
  await db.execute({
    sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, timestamp, created_at, subledger_type, mess_id)
          VALUES (?, 'tenant_askar_01', ?, ?, 'PAYMENT', 'Personal Tab Settle', datetime('now'), datetime('now'), 'PERSONAL', NULL)`,
    args: [`tx_settle_${Date.now()}_p`, testCustId, -settleAmount]
  });

  simCust = await getCustomerWithBalanceById(testCustId);
  console.log(`After Personal Payment: Personal = ${simCust.personalBalance}, MessShare = ${simCust.messShare}, Total = ${simCust.currentBalance}`);
  assert.equal(simCust.personalBalance, 20.000, 'Personal tab reduced to 20.000 BD');
  assert.equal(simCust.messShare, 0, 'Mess share remains 0');
  assert.equal(simCust.currentBalance, 20.000, 'Total balance is 20.000 BD');
  console.log('✅ Scenario D Verified: Pure personal settlement cleanly updates personal tab!\n');
}


// --- Cleanup Test Customer ---
console.log('--- Step 7: Cleaning up test simulation data ---');
await db.execute({
  sql: 'DELETE FROM KhataLedger WHERE customerId = ?',
  args: [testCustId]
});
await db.execute({
  sql: 'DELETE FROM Customer WHERE id = ?',
  args: [testCustId]
});
console.log('✅ Cleaned up temporary test data.\n');

console.log('========================================================');
console.log('🎉 ALL INTEGRATION & SMART ALLOCATION TESTS PASSED 100%!');
console.log('========================================================');
process.exit(0);
