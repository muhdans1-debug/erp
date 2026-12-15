// Test Deferred Payday Card Deposit End-to-End Lifecycle
import assert from 'node:assert/strict';

const API_BASE = (process.env.AUDIT_BASE_URL || 'http://localhost:3000').replace(/\/$/, '');

async function runTest() {
  console.log('🧪 Starting Deferred Payday Card Deposit Test...\n');

  const testName = `Payday Test Worker ${Date.now().toString().slice(-4)}`;
  const testCardUid = `TEST-${Date.now().toString().slice(-6)}`;

  // 1. Create customer with deferred payday deposit (3.000 BHD)
  console.log('1️⃣ Enrolling customer with Physical NFC card & Deferred Payday Deposit (3.000 BHD)...');
  const createRes = await fetch(`${API_BASE}/api/customers`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-pos-client': 'store-pos'
    },
    body: JSON.stringify({
      name: testName,
      cardUid: testCardUid,
      previousBalance: 0,
      card_deposit_amount: 3.000,
      card_type: 'PHYSICAL_NFC',
      payday_day_of_month: 28,
      deposit_payment_mode: 'DEFERRED_PAYDAY'
    })
  });

  const createData = await createRes.json();
  assert.equal(createRes.ok, true, `Customer creation failed: ${JSON.stringify(createData)}`);
  const customerId = createData.id || createData.customer?.id;
  assert.ok(customerId, 'Expected valid customer ID');
  console.log(`✅ Customer enrolled with ID: ${customerId}`);

  // 2. Fetch customer statement and verify initial deferred state
  console.log('2️⃣ Verifying customer initial ledger and deferred deposit status...');
  const detailRes = await fetch(`${API_BASE}/api/customers/${customerId}`, {
    headers: { 'x-pos-client': 'store-pos' }
  });
  const detailData = await detailRes.json();

  assert.equal(Number(detailData.card_deposit_amount), 3.000, 'Expected card_deposit_amount to be 3.000');
  assert.equal(detailData.card_deposit_status, 'DEFERRED_PAYDAY', 'Expected card_deposit_status to be DEFERRED_PAYDAY');
  assert.equal(Number(detailData.balance || 0), 0.000, 'Expected isolated grocery balance to remain 0.000');
  assert.equal(Number(detailData.depositInCredit || 0), 3.000, 'Expected depositInCredit to be 3.000 BHD owed on payday');
  console.log(`✅ Verified isolated grocery balance: BD ${Number(detailData.balance).toFixed(3)}, Deposit in credit: BD ${Number(detailData.depositInCredit || 0).toFixed(3)}, Status: ${detailData.card_deposit_status}`);

  // Check statement entries
  const stmtRes = await fetch(`${API_BASE}/api/customers/${customerId}/statement`, {
    headers: { 'x-pos-client': 'store-pos' }
  });
  const stmtData = await stmtRes.json();
  const txs = Array.isArray(stmtData.statement) ? stmtData.statement : [];
  const depositTx = txs.find(t => t.subledger_type === 'DEPOSIT_DEFERRED' || (t.reference && t.reference.includes('Security Deposit')));
  assert.ok(depositTx, `Expected to find DEPOSIT_DEFERRED entry in statement. Found: ${JSON.stringify(txs)}`);
  assert.equal(Number(depositTx.amount), 3.000, 'Expected deposit charge amount to be 3.000');
  console.log(`✅ Verified statement entry: "${depositTx.reference}" for BD ${Number(depositTx.amount).toFixed(3)}`);

  // 3. Customer makes grocery purchases during the month (5.500 BHD)
  console.log('\n3️⃣ Adding monthly grocery purchase of 5.500 BHD via checkout...');
  const saleRes = await fetch(`${API_BASE}/api/sales`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-pos-client': 'store-pos'
    },
    body: JSON.stringify({
      customerId,
      paymentType: 'CREDIT',
      total: 5.500,
      items: [
        {
          name: 'Basmati Rice 5kg',
          qty: 1,
          quantity: 1,
          price: 3.500,
          sellingPrice: 3.500,
          priceAtSale: 3.500,
          vatRateAtSale: 0
        },
        {
          name: 'Cooking Oil 1.5L',
          qty: 1,
          quantity: 1,
          price: 2.000,
          sellingPrice: 2.000,
          priceAtSale: 2.000,
          vatRateAtSale: 0
        }
      ]
    })
  });
  const saleData = await saleRes.json();
  assert.equal(saleRes.ok, true, `Sale failed: ${JSON.stringify(saleData)}`);

  const afterChargeRes = await fetch(`${API_BASE}/api/customers/${customerId}`, {
    headers: { 'x-pos-client': 'store-pos' }
  });
  const afterChargeData = await afterChargeRes.json();
  const groceryBalBeforePayday = Number(afterChargeData.currentBalance || afterChargeData.balance || 0);
  const depositDueBeforePayday = Number(afterChargeData.depositInCredit || 0);
  const totalDueBeforePayday = Number((groceryBalBeforePayday + depositDueBeforePayday).toFixed(3));
  assert.equal(groceryBalBeforePayday, 5.500, `Expected grocery balance to be 5.500 BHD, got ${groceryBalBeforePayday}`);
  assert.equal(totalDueBeforePayday, 8.500, `Expected total payable due to be 8.500 BHD (3.000 card deposit + 5.500 groceries), got ${totalDueBeforePayday}`);
  console.log(`✅ Total payable before payday: BD ${totalDueBeforePayday.toFixed(3)} (3.000 deposit + 5.500 groceries)`);

  // 4. Payday arrives! Customer settles full tab of 8.500 BHD
  console.log('\n4️⃣ Payday Settlement! Customer settles complete bill of 8.500 BHD...');
  const settleRes = await fetch(`${API_BASE}/api/customers/${customerId}/settle`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      amount: 8.500,
      settleAmount: 8.500,
      paymentMethod: 'CASH',
      notes: 'Payday Bill Settlement (Groceries + Physical NFC Card Deposit)'
    })
  });
  const settleData = await settleRes.json();
  assert.equal(settleRes.ok, true, `Settlement failed: ${JSON.stringify(settleData)}`);
  console.log(`✅ Settlement successful! Paid: BD 8.500`);

  // 5. Verify post-settlement state: Balance is 0.000 and status automatically transitions to 'HELD'
  console.log('\n5️⃣ Verifying post-payday state and automatic deposit transition to HELD...');
  const postSettleRes = await fetch(`${API_BASE}/api/customers/${customerId}`, {
    headers: { 'x-pos-client': 'store-pos' }
  });
  const postSettleData = await postSettleRes.json();

  assert.equal(Number(postSettleData.currentBalance || postSettleData.balance), 0.000, 'Expected balance to be 0.000 after payday settlement');
  assert.equal(postSettleData.card_deposit_status, 'HELD', 'Expected card_deposit_status to transition automatically to HELD');
  assert.equal(Number(postSettleData.card_deposit_amount), 3.000, 'Expected deposit amount to remain 3.000 safely held in trust');
  console.log(`✅ Post-settlement balance: BD ${Number(postSettleData.balance).toFixed(3)}`);
  console.log(`✅ Card deposit status: ${postSettleData.card_deposit_status} (Held in Custodial Trust)`);

  // 6. Month 2: Customer buys groceries again (e.g. 4.000 BHD)
  console.log('\n6️⃣ Month 2 Grocery cycle: Customer buys 4.000 BHD of groceries...');
  const m2SaleRes = await fetch(`${API_BASE}/api/sales`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-pos-client': 'store-pos'
    },
    body: JSON.stringify({
      customerId,
      paymentType: 'CREDIT',
      total: 4.000,
      items: [
        {
          name: 'Fresh Chicken 1kg',
          qty: 2,
          quantity: 2,
          price: 2.000,
          sellingPrice: 2.000,
          priceAtSale: 2.000,
          vatRateAtSale: 0
        }
      ]
    })
  });
  assert.equal(m2SaleRes.ok, true);

  const m2Res = await fetch(`${API_BASE}/api/customers/${customerId}`, {
    headers: { 'x-pos-client': 'store-pos' }
  });
  const m2Data = await m2Res.json();
  assert.equal(Number(m2Data.balance), 4.000, `Expected month 2 balance to strictly be 4.000 (card deposit is NOT charged again), got ${m2Data.balance}`);
  assert.equal(m2Data.card_deposit_status, 'HELD', 'Expected deposit to remain HELD');
  console.log(`✅ Month 2 balance: BD ${Number(m2Data.balance).toFixed(3)} — Card deposit was NOT charged again!`);

  console.log('\n🎉 ALL DEFERRED PAYDAY DEPOSIT TESTS PASSED WITH 100% SUCCESS!');
}

runTest().catch(err => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
