import db from '../db.js';

async function runTests() {
  console.log('--- STARTING 4-SCENARIO SETTLEMENT INVARIANT TESTS ---');

  const testId1 = `test_c1_${Date.now()}`;
  const testId2 = `test_c2_${Date.now()}`;
  const testMess1 = `test_m1_${Date.now()}`;
  const testMess2 = `test_m2_${Date.now()}`;
  const nowIso = new Date().toISOString();

  try {
    // Setup Test Data
    // Create Mess Groups
    await db.execute({
      sql: `INSERT INTO MessGroup (id, group_name, tenantId, createdAt) VALUES (?, 'Test Camp Alpha', 'tenant_askar_01', ?)`,
      args: [testMess1, nowIso]
    });
    await db.execute({
      sql: `INSERT INTO MessGroup (id, group_name, tenantId, createdAt) VALUES (?, 'Test Camp Beta', 'tenant_askar_01', ?)`,
      args: [testMess2, nowIso]
    });

    // Create Test Customer 1 (Multi-mess + Personal)
    await db.execute({
      sql: `INSERT INTO Customer (id, name, phone, balance, tenantId, is_active, createdAt) VALUES (?, 'Test Multi-Mess User', '99990001', 35.000, 'tenant_askar_01', 1, ?)`,
      args: [testId1, nowIso]
    });
    // Create Test Customer 2 (Room member in Alpha)
    await db.execute({
      sql: `INSERT INTO Customer (id, name, phone, balance, tenantId, is_active, createdAt) VALUES (?, 'Test Room Member', '99990002', 20.000, 'tenant_askar_01', 1, ?)`,
      args: [testId2, nowIso]
    });

    // Link Memberships
    await db.execute({
      sql: `INSERT INTO MessMember (id, mess_id, customer_id, is_active, joined_at) VALUES (?, ?, ?, 1, ?)`,
      args: [`mm_1_${Date.now()}`, testMess1, testId1, nowIso]
    });
    await db.execute({
      sql: `INSERT INTO MessMember (id, mess_id, customer_id, is_active, joined_at) VALUES (?, ?, ?, 1, ?)`,
      args: [`mm_2_${Date.now()}`, testMess2, testId1, nowIso]
    });
    await db.execute({
      sql: `INSERT INTO MessMember (id, mess_id, customer_id, is_active, joined_at) VALUES (?, ?, ?, 1, ?)`,
      args: [`mm_3_${Date.now()}`, testMess1, testId2, nowIso]
    });

    // Seed Ledgers
    // Test Customer 1:
    // - Personal Debt: 15.000
    // - Mess 1 (Alpha) Share: 10.000
    // - Mess 2 (Beta) Share: 10.000
    // Total Debt: 35.000
    await db.execute({
      sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, timestamp, created_at, tenantId, mess_id, subledger_type)
            VALUES (?, ?, 15.000, 'CHARGE', 'Personal Grocery', ?, ?, 'tenant_askar_01', NULL, 'PERSONAL')`,
      args: [`tx_p1_${Date.now()}`, testId1, nowIso, nowIso]
    });
    await db.execute({
      sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, timestamp, created_at, tenantId, mess_id, subledger_type)
            VALUES (?, ?, 10.000, 'CHARGE', 'Mess 1 Grocery', ?, ?, 'tenant_askar_01', ?, 'MESS_SHARE')`,
      args: [`tx_m1_${Date.now()}`, testId1, nowIso, nowIso, testMess1]
    });
    await db.execute({
      sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, timestamp, created_at, tenantId, mess_id, subledger_type)
            VALUES (?, ?, 10.000, 'CHARGE', 'Mess 2 Grocery', ?, ?, 'tenant_askar_01', ?, 'MESS_SHARE')`,
      args: [`tx_m2_${Date.now()}`, testId1, nowIso, nowIso, testMess2]
    });

    // Test Customer 2:
    // - Personal Debt: 8.000
    // - Mess 1 (Alpha) Share: 12.000
    // Total Debt: 20.000
    await db.execute({
      sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, timestamp, created_at, tenantId, mess_id, subledger_type)
            VALUES (?, ?, 8.000, 'CHARGE', 'Personal Snack', ?, ?, 'tenant_askar_01', NULL, 'PERSONAL')`,
      args: [`tx_p2_${Date.now()}`, testId2, nowIso, nowIso]
    });
    await db.execute({
      sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, timestamp, created_at, tenantId, mess_id, subledger_type)
            VALUES (?, ?, 12.000, 'CHARGE', 'Mess 1 Rice & Oil', ?, ?, 'tenant_askar_01', ?, 'MESS_SHARE')`,
      args: [`tx_m3_${Date.now()}`, testId2, nowIso, nowIso, testMess1]
    });

    console.log('✅ Test environment seeded.');

    // Helper to query customer subledger balances
    const getBalances = async (custId) => {
      const pRes = await db.execute({
        sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) AS bal FROM KhataLedger WHERE customerId = ? AND (mess_id IS NULL OR mess_id = '') AND (subledger_type = 'PERSONAL' OR subledger_type IS NULL)`,
        args: [custId]
      });
      const m1Res = await db.execute({
        sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) AS bal FROM KhataLedger WHERE customerId = ? AND mess_id = ?`,
        args: [custId, testMess1]
      });
      const m2Res = await db.execute({
        sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) AS bal FROM KhataLedger WHERE customerId = ? AND mess_id = ?`,
        args: [custId, testMess2]
      });
      const totRes = await db.execute({
        sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) AS bal FROM KhataLedger WHERE customerId = ?`,
        args: [custId]
      });
      return {
        personal: Number(pRes.rows[0]?.bal || 0),
        mess1: Number(m1Res.rows[0]?.bal || 0),
        mess2: Number(m2Res.rows[0]?.bal || 0),
        total: Number(totRes.rows[0]?.bal || 0)
      };
    };

    let b1 = await getBalances(testId1);
    console.log('Initial Balances Cust 1:', b1);
    if (b1.personal !== 15 || b1.mess1 !== 10 || b1.mess2 !== 10 || b1.total !== 35) {
      throw new Error(`Initial balances mismatch: ${JSON.stringify(b1)}`);
    }

    // SCENARIO 1: Pure Personal Settlement (Paying 5.000 to PERSONAL)
    console.log('\n--- SCENARIO 1: Testing Pure Personal Settlement ---');
    const res1 = await fetch(`http://127.0.0.1:3000/api/customers/${testId1}/settle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount: 5.000,
        paymentMethod: 'CASH',
        paymentTarget: 'PERSONAL',
        target: 'PERSONAL'
      })
    });
    const d1 = await res1.json();
    if (!d1.success) throw new Error(`Scenario 1 failed: ${JSON.stringify(d1)}`);

    b1 = await getBalances(testId1);
    console.log('Post-Personal Settlement Balances Cust 1:', b1);
    if (b1.personal !== 10.000) throw new Error(`Personal debt should be 10.000, got ${b1.personal}`);
    if (b1.mess1 !== 10.000) throw new Error(`Mess 1 debt should be 10.000, got ${b1.mess1}`);
    if (b1.mess2 !== 10.000) throw new Error(`Mess 2 debt should be 10.000, got ${b1.mess2}`);
    if (b1.total !== 30.000) throw new Error(`Total debt should be 30.000, got ${b1.total}`);
    console.log('✅ SCENARIO 1 PASSED: Only personal balance decreased. Mess shares 100% untouched.');

    // SCENARIO 2: Single Mess Share Settlement (Paying 6.000 specifically to Mess 1 / Alpha)
    console.log('\n--- SCENARIO 2: Testing Single Mess Share Settlement ---');
    const res2 = await fetch(`http://127.0.0.1:3000/api/customers/${testId1}/settle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount: 6.000,
        paymentMethod: 'CASH',
        paymentTarget: 'MESS',
        target: 'MESS',
        messId: testMess1
      })
    });
    const d2 = await res2.json();
    if (!d2.success) throw new Error(`Scenario 2 failed: ${JSON.stringify(d2)}`);

    b1 = await getBalances(testId1);
    console.log('Post-Mess 1 Settlement Balances Cust 1:', b1);
    if (b1.personal !== 10.000) throw new Error(`Personal debt should remain 10.000, got ${b1.personal}`);
    if (b1.mess1 !== 4.000) throw new Error(`Mess 1 debt should be 4.000, got ${b1.mess1}`);
    if (b1.mess2 !== 10.000) throw new Error(`Mess 2 debt should remain 10.000, got ${b1.mess2}`);
    if (b1.total !== 24.000) throw new Error(`Total debt should be 24.000, got ${b1.total}`);
    console.log('✅ SCENARIO 2 PASSED: Only target mess share decreased. Personal and other mess 100% untouched.');

    // SCENARIO 3: Multi-Mess Share Settlement (Paying 10.000 to "My Mess Share", targeting ALL_MESSES)
    // Remaining debts: Mess 1 = 4.000, Mess 2 = 10.000.
    // 10.000 should clear Mess 1 (4.000) and reduce Mess 2 by 6.000 (leaving 4.000).
    // Personal balance (10.000) must have 0.000 deduction!
    console.log('\n--- SCENARIO 3: Testing Multi-Mess Share Division (Ashraf scenario) ---');
    const res3 = await fetch(`http://127.0.0.1:3000/api/customers/${testId1}/settle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount: 10.000,
        paymentMethod: 'CASH',
        paymentTarget: 'MESS',
        target: 'MESS',
        messId: 'ALL_MESSES'
      })
    });
    const d3 = await res3.json();
    if (!d3.success) throw new Error(`Scenario 3 failed: ${JSON.stringify(d3)}`);

    b1 = await getBalances(testId1);
    console.log('Post-Multi-Mess Settlement Balances Cust 1:', b1);
    if (b1.personal !== 10.000) throw new Error(`Personal debt MUST remain 10.000, got ${b1.personal}`);
    if (b1.mess1 + b1.mess2 !== 4.000) throw new Error(`Remaining mess debt combined should be 4.000, got ${b1.mess1 + b1.mess2}`);
    if (b1.total !== 14.000) throw new Error(`Total debt should be 14.000, got ${b1.total}`);
    console.log('✅ SCENARIO 3 PASSED: Multi-mess payment divided across messes; personal balance 100% untouched!');

    // SCENARIO 3B: Complete Clearance of Remaining Mess Debt (4.000)
    console.log('\n--- SCENARIO 3B: Testing Complete Clearance of All Mess Debt ---');
    const res3b = await fetch(`http://127.0.0.1:3000/api/customers/${testId1}/settle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount: 4.000,
        paymentMethod: 'CASH',
        paymentTarget: 'MESS',
        target: 'MESS',
        messId: 'ALL_MESSES'
      })
    });
    const d3b = await res3b.json();
    if (!d3b.success) throw new Error(`Scenario 3B failed: ${JSON.stringify(d3b)}`);

    b1 = await getBalances(testId1);
    console.log('Post-Full Mess Share Clearance Balances Cust 1:', b1);
    if (b1.personal !== 10.000) throw new Error(`Personal debt MUST remain 10.000, got ${b1.personal}`);
    if (b1.mess1 !== 0.000 || b1.mess2 !== 0.000) throw new Error(`Both mess debts should be 0.000, got m1=${b1.mess1}, m2=${b1.mess2}`);
    if (b1.total !== 10.000) throw new Error(`Total debt should equal personal debt (10.000), got ${b1.total}`);
    console.log('✅ SCENARIO 3B PASSED: Both mess shares 100% cleared to 0.000; personal balance 100% preserved!');

    // SCENARIO 4: Full Mess Room Settlement (Paying the communal room debt for Mess 1)
    // Cust 2 currently has: Personal = 8.000, Mess 1 = 12.000.
    // Mess 1 has remaining total: Cust 1 (0 or 4) + Cust 2 (12.000).
    console.log('\n--- SCENARIO 4: Testing Full Mess Room Settlement ---');
    const m1GroupRes = await db.execute({
      sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) AS bal FROM KhataLedger WHERE mess_id = ?`,
      args: [testMess1]
    });
    const m1TotalDebt = Number(m1GroupRes.rows[0]?.bal || 0);
    console.log(`Mess 1 Total Group Debt before room settlement: BD ${m1TotalDebt}`);

    const res4 = await fetch(`http://127.0.0.1:3000/api/customers/${testMess1}/settle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount: m1TotalDebt,
        paymentMethod: 'CASH',
        paymentTarget: 'MESS_GROUP',
        target: 'MESS_GROUP',
        messId: testMess1
      })
    });
    const d4 = await res4.json();
    if (!d4.success) throw new Error(`Scenario 4 failed: ${JSON.stringify(d4)}`);

    // Verify Cust 2: Mess 1 debt cleared to 0.000, Personal debt (8.000) 100% untouched!
    const b2 = await getBalances(testId2);
    console.log('Post-Room Settlement Balances Cust 2:', b2);
    if (b2.personal !== 8.000) throw new Error(`Customer 2 Personal debt MUST remain 8.000, got ${b2.personal}`);
    if (b2.mess1 !== 0.000) throw new Error(`Customer 2 Mess 1 debt should be 0.000, got ${b2.mess1}`);
    if (b2.total !== 8.000) throw new Error(`Customer 2 Total debt should be 8.000, got ${b2.total}`);

    const m1FinalRes = await db.execute({
      sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) AS bal FROM KhataLedger WHERE mess_id = ?`,
      args: [testMess1]
    });
    const m1FinalDebt = Number(m1FinalRes.rows[0]?.bal || 0);
    if (m1FinalDebt !== 0.000) throw new Error(`Mess 1 final debt should be 0.000, got ${m1FinalDebt}`);
    console.log('✅ SCENARIO 4 PASSED: Room debt cleared for all members; all personal tabs 100% untouched!');

    console.log('\n=============================================');
    console.log('🎉 ALL 4 PAYMENT MATH SCENARIOS PASSED WITH STRICT INVARIANTS ENFORCED!');
    console.log('=============================================');
  } finally {
    // Cleanup test data cleanly
    console.log('\nCleaning up test artifacts...');
    await db.execute({ sql: `DELETE FROM KhataLedger WHERE customerId IN (?, ?)`, args: [testId1, testId2] });
    await db.execute({ sql: `DELETE FROM MessMember WHERE mess_id IN (?, ?) OR customer_id IN (?, ?)`, args: [testMess1, testMess2, testId1, testId2] });
    await db.execute({ sql: `DELETE FROM MessGroup WHERE id IN (?, ?)`, args: [testMess1, testMess2] });
    await db.execute({ sql: `DELETE FROM Customer WHERE id IN (?, ?)`, args: [testId1, testId2] });
    console.log('✅ Test cleanup completed successfully.');
  }
}

runTests().catch(err => {
  console.error('❌ TEST FAILED:', err);
  process.exit(1);
});
