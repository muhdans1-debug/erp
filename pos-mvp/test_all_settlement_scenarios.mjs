import { createClient } from '@libsql/client';

const API_BASE = 'http://127.0.0.1:3000';
const db = createClient({ url: 'file:pos-mvp/local.db' });

async function runScenarioTests() {
  console.log('=== STARTING KHATA SETTLEMENT SCENARIOS TEST SUITE ===\n');

  const testCustA = 'cust_test_scenario_a';
  const testCustB = 'cust_test_scenario_b';
  const testMessAlpha = 'mess_test_alpha';
  const testMessBeta = 'mess_test_beta';

  try {
    // 0. Clean previous test runs
    await db.execute({ sql: `DELETE FROM KhataLedger WHERE customerId IN (?, ?)`, args: [testCustA, testCustB] });
    await db.execute({ sql: `DELETE FROM MessMember WHERE mess_id IN (?, ?)`, args: [testMessAlpha, testMessBeta] });
    await db.execute({ sql: `DELETE FROM MessGroup WHERE id IN (?, ?)`, args: [testMessAlpha, testMessBeta] });
    await db.execute({ sql: `DELETE FROM Customer WHERE id IN (?, ?)`, args: [testCustA, testCustB] });

    // 1. Create Test Customers
    await db.execute({
      sql: `INSERT INTO Customer (id, name, phone, balance, credit_limit, tenantId)
            VALUES (?, 'Test Ashraf Scenario A', '97333000001', 0, 50, 'tenant_askar_01')`,
      args: [testCustA]
    });
    await db.execute({
      sql: `INSERT INTO Customer (id, name, phone, balance, credit_limit, tenantId)
            VALUES (?, 'Test Member Scenario B', '97333000002', 0, 50, 'tenant_askar_01')`,
      args: [testCustB]
    });

    // 2. Create Test Mess Groups
    await db.execute({
      sql: `INSERT INTO MessGroup (id, group_name, tenantId)
            VALUES (?, 'Test Camp Alpha', 'tenant_askar_01')`,
      args: [testMessAlpha]
    });
    await db.execute({
      sql: `INSERT INTO MessGroup (id, group_name, tenantId)
            VALUES (?, 'Test Camp Beta', 'tenant_askar_01')`,
      args: [testMessBeta]
    });

    // 3. Add Memberships
    await db.execute({
      sql: `INSERT INTO MessMember (mess_id, customer_id, role, is_active) VALUES (?, ?, 'LEADER', 1)`,
      args: [testMessAlpha, testCustA]
    });
    await db.execute({
      sql: `INSERT INTO MessMember (mess_id, customer_id, role, is_active) VALUES (?, ?, 'MEMBER', 1)`,
      args: [testMessAlpha, testCustB]
    });
    await db.execute({
      sql: `INSERT INTO MessMember (mess_id, customer_id, role, is_active) VALUES (?, ?, 'MEMBER', 1)`,
      args: [testMessBeta, testCustA]
    });

    // Initial Debts:
    // Customer A: Personal = 10.000, Mess Alpha = 2.000, Mess Beta = 3.000. Total = 15.000
    // Customer B: Mess Alpha = 4.000.
    const now = new Date().toISOString();
    await db.execute({
      sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, timestamp, created_at, tenantId, mess_id, subledger_type)
            VALUES ('init_1', ?, 10.000, 'CHARGE', 'Personal Grocery', ?, ?, 'tenant_askar_01', NULL, 'PERSONAL')`,
      args: [testCustA, now, now]
    });
    await db.execute({
      sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, timestamp, created_at, tenantId, mess_id, subledger_type)
            VALUES ('init_2', ?, 2.000, 'CHARGE', 'Mess Alpha Grocery', ?, ?, 'tenant_askar_01', ?, 'MESS_SHARE')`,
      args: [testCustA, now, now, testMessAlpha]
    });
    await db.execute({
      sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, timestamp, created_at, tenantId, mess_id, subledger_type)
            VALUES ('init_3', ?, 3.000, 'CHARGE', 'Mess Beta Grocery', ?, ?, 'tenant_askar_01', ?, 'MESS_SHARE')`,
      args: [testCustA, now, now, testMessBeta]
    });
    await db.execute({
      sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, timestamp, created_at, tenantId, mess_id, subledger_type)
            VALUES ('init_4', ?, 4.000, 'CHARGE', 'Mess Alpha Grocery', ?, ?, 'tenant_askar_01', ?, 'MESS_SHARE')`,
      args: [testCustB, now, now, testMessAlpha]
    });

    await db.execute({ sql: `UPDATE Customer SET balance = 15.000 WHERE id = ?`, args: [testCustA] });
    await db.execute({ sql: `UPDATE Customer SET balance = 4.000 WHERE id = ?`, args: [testCustB] });

    console.log('✅ Initial State Configured:');
    console.log('   Customer A: Personal = 10.000, Mess Alpha = 2.000, Mess Beta = 3.000 | Total = 15.000 BHD');
    console.log('   Customer B: Mess Alpha = 4.000 BHD\n');

    // -------------------------------------------------------------------------
    // SCENARIO 1: Pure Personal Payment
    // Customer A pays 5.000 BHD towards PERSONAL tab
    // Expected: Personal becomes 5.000; Mess Alpha = 2.000 (UNTOUCHED); Mess Beta = 3.000 (UNTOUCHED); Total = 10.000
    // -------------------------------------------------------------------------
    console.log('--- SCENARIO 1: Pure Personal Payment (5.000 BHD) ---');
    const res1 = await fetch(`${API_BASE}/api/customers/${testCustA}/settle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: 5.000, target: 'PERSONAL', paymentMethod: 'CASH' })
    });
    const data1 = await res1.json();
    console.log('Response 1:', { success: data1.success, newBalance: data1.newBalance });

    const custA_p1 = await getBalances(testCustA);
    console.log(`State 1: Personal=${custA_p1.personal}, MessAlpha=${custA_p1.messAlpha}, MessBeta=${custA_p1.messBeta}, Total=${custA_p1.total}`);
    assert(custA_p1.personal === 5.000, 'Scenario 1 FAIL: Personal tab not reduced to 5.000');
    assert(custA_p1.messAlpha === 2.000, 'Scenario 1 FAIL: Mess Alpha was touched');
    assert(custA_p1.messBeta === 3.000, 'Scenario 1 FAIL: Mess Beta was touched');
    assert(custA_p1.total === 10.000, 'Scenario 1 FAIL: Total balance not 10.000');
    console.log('>>> SCENARIO 1 PASSED! ✅\n');

    // -------------------------------------------------------------------------
    // SCENARIO 2: Specific Mess Room Settlement with Capped Overflow
    // Customer A pays 3.500 BHD towards Mess Alpha (where debt is only 2.000)
    // Expected:
    //   - Mess Alpha gets 2.000 -> balance becomes 0.000 (NEVER negative!)
    //   - Excess 1.500 cascades to Mess Beta (debt 3.000 -> 1.500)
    //   - Personal tab remains 5.000 (UNTOUCHED)
    //   - Total becomes 6.500
    // -------------------------------------------------------------------------
    console.log('--- SCENARIO 2: Specific Mess Settlement with Overflow (3.500 BHD to Alpha) ---');
    const res2 = await fetch(`${API_BASE}/api/customers/${testCustA}/settle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: 3.500, target: 'MESS', mess_id: testMessAlpha, paymentMethod: 'CASH' })
    });
    const data2 = await res2.json();
    console.log('Response 2:', { success: data2.success, newBalance: data2.newBalance });

    const custA_p2 = await getBalances(testCustA);
    console.log(`State 2: Personal=${custA_p2.personal}, MessAlpha=${custA_p2.messAlpha}, MessBeta=${custA_p2.messBeta}, Total=${custA_p2.total}`);
    assert(custA_p2.messAlpha === 0.000, 'Scenario 2 FAIL: Mess Alpha not capped at 0.000 (Went negative!)');
    assert(custA_p2.messBeta === 1.500, 'Scenario 2 FAIL: Mess Beta did not receive cascading overflow 1.500');
    assert(custA_p2.personal === 5.000, 'Scenario 2 FAIL: Personal tab was touched during mess payment');
    assert(custA_p2.total === 6.500, 'Scenario 2 FAIL: Total balance not 6.500');
    console.log('>>> SCENARIO 2 PASSED! ✅\n');

    // -------------------------------------------------------------------------
    // SCENARIO 3: Multi-Mess Combined Settlement with Surplus Store Credit
    // Customer A pays 2.000 BHD with target: 'MESS' (no mess_id specified).
    // Active mess debts remaining: Alpha = 0, Beta = 1.500. Total Mess Debt = 1.500.
    // Expected:
    //   - Beta gets 1.500 -> becomes 0.000
    //   - Surplus 0.500 beyond all mess debts routes to Personal tab as Advance Store Credit (-0.500)
    //   - Personal tab becomes 5.000 - 0.500 = 4.500
    //   - All messes remain 0.000 (No mess ever negative!)
    //   - Total becomes 4.500
    // -------------------------------------------------------------------------
    console.log('--- SCENARIO 3: Multi-Mess General Settlement with Surplus (2.000 BHD) ---');
    const res3 = await fetch(`${API_BASE}/api/customers/${testCustA}/settle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: 2.000, target: 'MESS', paymentMethod: 'CASH' })
    });
    const data3 = await res3.json();
    console.log('Response 3:', { success: data3.success, newBalance: data3.newBalance });

    const custA_p3 = await getBalances(testCustA);
    console.log(`State 3: Personal=${custA_p3.personal}, MessAlpha=${custA_p3.messAlpha}, MessBeta=${custA_p3.messBeta}, Total=${custA_p3.total}`);
    assert(custA_p3.messAlpha === 0.000, 'Scenario 3 FAIL: Mess Alpha not 0.000');
    assert(custA_p3.messBeta === 0.000, 'Scenario 3 FAIL: Mess Beta not 0.000');
    assert(custA_p3.personal === 4.500, 'Scenario 3 FAIL: Personal tab did not receive 0.500 advance credit');
    assert(custA_p3.total === 4.500, 'Scenario 3 FAIL: Total balance not 4.500');
    console.log('>>> SCENARIO 3 PASSED! ✅\n');

    // -------------------------------------------------------------------------
    // SCENARIO 4: Full Mess Room Communal Settlement by One Person
    // Let's add new communal debt to Mess Alpha:
    //   Customer A owes 1.000 in Alpha
    //   Customer B owes 4.000 in Alpha
    //   Total Alpha Room Debt = 5.000 BHD
    // Customer A pays 6.000 BHD to clear Mess Alpha room (target: 'MESS_GROUP', mess_id: testMessAlpha)
    // Expected:
    //   - Customer A Alpha share: 1.000 -> 0.000
    //   - Customer B Alpha share: 4.000 -> 0.000
    //   - Room Alpha Total = 0.000
    //   - Excess 1.000 beyond room debt: credited to Customer A Personal Tab as Advance Store Credit!
    //   - Customer A Personal tab: 4.500 - 1.000 = 3.500
    //   - Customer B Total becomes 0.000
    // -------------------------------------------------------------------------
    console.log('--- SCENARIO 4: Full Mess Room Communal Settlement by One Person (6.000 BHD) ---');
    const now4 = new Date().toISOString();
    await db.execute({
      sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, timestamp, created_at, tenantId, mess_id, subledger_type)
            VALUES ('comm_1', ?, 1.000, 'CHARGE', 'Communal Rice', ?, ?, 'tenant_askar_01', ?, 'MESS_SHARE')`,
      args: [testCustA, now4, now4, testMessAlpha]
    });
    await db.execute({
      sql: `UPDATE Customer SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?) WHERE id = ?`,
      args: [testCustA, testCustA]
    });

    const res4 = await fetch(`${API_BASE}/api/customers/${testCustA}/settle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: 6.000, target: 'MESS_GROUP', mess_id: testMessAlpha, paymentMethod: 'CASH' })
    });
    const data4 = await res4.json();
    console.log('Response 4:', { success: data4.success, isMess: data4.isMess, message: data4.message });

    const custA_p4 = await getBalances(testCustA);
    const custB_p4 = await getBalances(testCustB);
    const alphaRoomTotal = await getRoomTotal(testMessAlpha);

    console.log(`State 4 Customer A: Personal=${custA_p4.personal}, MessAlpha=${custA_p4.messAlpha}, Total=${custA_p4.total}`);
    console.log(`State 4 Customer B: Total=${custB_p4.total}`);
    console.log(`State 4 Room Alpha Total: ${alphaRoomTotal} BHD`);

    assert(custA_p4.messAlpha === 0.000, 'Scenario 4 FAIL: Customer A mess alpha not 0.000');
    assert(custB_p4.total === 0.000, 'Scenario 4 FAIL: Customer B debt not cleared to 0.000');
    assert(alphaRoomTotal === 0.000, 'Scenario 4 FAIL: Room Alpha total not 0.000');
    assert(custA_p4.personal === 3.500, 'Scenario 4 FAIL: Excess 1.000 not credited to Customer A personal tab');
    assert(custA_p4.total === 3.500, 'Scenario 4 FAIL: Customer A total balance not 3.500');
    console.log('>>> SCENARIO 4 PASSED! ✅\n');

    // -------------------------------------------------------------------------
    // SCENARIO 5: Grand Total Waterfall Settlement (Personal first, then Mess shares, then Advance Credit)
    // Setup Customer A:
    //   Add 1.500 to Mess Beta.
    //   Current state: Personal = 3.500, Mess Beta = 1.500. Total = 5.000 BHD.
    // Customer A pays 6.500 BHD with target: 'TOTAL'
    // Expected:
    //   - Personal debt (3.500) cleared first -> 0.000
    //   - Mess Beta debt (1.500) cleared second -> 0.000 (NEVER negative!)
    //   - Remainder 1.500 goes to Personal Tab as Advance Store Credit (-1.500)
    //   - Mess Beta remains 0.000
    //   - Customer A Total balance = -1.500 BHD (Store Credit)
    // -------------------------------------------------------------------------
    console.log('--- SCENARIO 5: Grand Total Waterfall Settlement (6.500 BHD with 1.500 Advance Credit) ---');
    const now5 = new Date().toISOString();
    await db.execute({
      sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, timestamp, created_at, tenantId, mess_id, subledger_type)
            VALUES ('comm_beta_1', ?, 1.500, 'CHARGE', 'Beta Oil', ?, ?, 'tenant_askar_01', ?, 'MESS_SHARE')`,
      args: [testCustA, now5, now5, testMessBeta]
    });
    await db.execute({
      sql: `UPDATE Customer SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?) WHERE id = ?`,
      args: [testCustA, testCustA]
    });

    const res5 = await fetch(`${API_BASE}/api/customers/${testCustA}/settle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: 6.500, target: 'TOTAL', paymentMethod: 'CASH' })
    });
    const data5 = await res5.json();
    console.log('Response 5:', { success: data5.success, newBalance: data5.newBalance });

    const custA_p5 = await getBalances(testCustA);
    console.log(`State 5: Personal=${custA_p5.personal}, MessAlpha=${custA_p5.messAlpha}, MessBeta=${custA_p5.messBeta}, Total=${custA_p5.total}`);
    assert(custA_p5.messAlpha === 0.000, 'Scenario 5 FAIL: Mess Alpha not 0.000');
    assert(custA_p5.messBeta === 0.000, 'Scenario 5 FAIL: Mess Beta not 0.000');
    assert(custA_p5.personal === -1.500, 'Scenario 5 FAIL: Personal tab not -1.500 advance store credit');
    assert(custA_p5.total === -1.500, 'Scenario 5 FAIL: Total balance not -1.500');
    console.log('>>> SCENARIO 5 PASSED! ✅\n');

    console.log('=================================================================');
    console.log('🎉 ALL 5 PAYMENT SCENARIOS VERIFIED SUCCESSFULLY WITH 100% ACCURACY!');
    console.log('   - Invariant S_mess >= 0.000 holds across all conditions');
    console.log('   - Waterfall allocation correctly prioritizes debts');
    console.log('   - Full room clearance protects payer and all members');
    console.log('   - Overpayment correctly transforms into Personal Advance Store Credit');
    console.log('=================================================================\n');

  } catch (err) {
    console.error('❌ TEST SUITE FAILED:', err);
    process.exit(1);
  } finally {
    // Cleanup test fixtures
    await db.execute({ sql: `DELETE FROM KhataLedger WHERE customerId IN (?, ?)`, args: [testCustA, testCustB] });
    await db.execute({ sql: `DELETE FROM MessMember WHERE mess_id IN (?, ?)`, args: [testMessAlpha, testMessBeta] });
    await db.execute({ sql: `DELETE FROM MessGroup WHERE id IN (?, ?)`, args: [testMessAlpha, testMessBeta] });
    await db.execute({ sql: `DELETE FROM Customer WHERE id IN (?, ?)`, args: [testCustA, testCustB] });
    console.log('🧹 Test fixtures cleaned up from local database.');
  }
}

async function getBalances(customerId) {
  const pRes = await db.execute({
    sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) AS bal FROM KhataLedger WHERE customerId = ? AND (mess_id IS NULL OR mess_id = '')`,
    args: [customerId]
  });
  const mAlphaRes = await db.execute({
    sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) AS bal FROM KhataLedger WHERE customerId = ? AND mess_id = 'mess_test_alpha'`,
    args: [customerId]
  });
  const mBetaRes = await db.execute({
    sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) AS bal FROM KhataLedger WHERE customerId = ? AND mess_id = 'mess_test_beta'`,
    args: [customerId]
  });
  const totRes = await db.execute({
    sql: `SELECT balance FROM Customer WHERE id = ?`,
    args: [customerId]
  });

  return {
    personal: Number(pRes.rows?.[0]?.bal ?? 0),
    messAlpha: Number(mAlphaRes.rows?.[0]?.bal ?? 0),
    messBeta: Number(mBetaRes.rows?.[0]?.bal ?? 0),
    total: Number(totRes.rows?.[0]?.balance ?? 0)
  };
}

async function getRoomTotal(messId) {
  const rRes = await db.execute({
    sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) AS bal FROM KhataLedger WHERE mess_id = ?`,
    args: [messId]
  });
  return Number(rRes.rows?.[0]?.bal ?? 0);
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

runScenarioTests();
