// Native fetch available in Node 24

async function verify() {
  console.log('=== VERIFYING DEPOSIT ISOLATION & BADGES ===\n');

  // 1. Fetch Customers
  const res = await fetch('http://localhost:3000/api/customers');
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);
  const customers = await res.json();
  console.log(`Fetched ${customers.length} customers.`);

  // Test customers
  const mukesh = customers.find(c => c.name.includes('MUKESH RMS'));
  const adeel = customers.find(c => c.name.includes('ADEEL AHMED NASS'));
  const manoj = customers.find(c => c.name.includes('MANOJ NIC'));

  console.log('\n--- 1. Pure Grocery Balance Checks (Card Deposit Must NOT Inflate Balance) ---');
  if (mukesh) {
    console.log(`MUKESH RMS:`);
    console.log(`  Balance: BD ${Number(mukesh.balance).toFixed(3)} (Expected: 15.375)`);
    console.log(`  Card Deposit Amount: BD ${Number(mukesh.card_deposit_amount || 0).toFixed(3)}`);
    console.log(`  Card Deposit Status: ${mukesh.card_deposit_status}`);
    if (Number(mukesh.balance) === 15.375) {
      console.log('  ✅ PASSED: Mukesh grocery balance is pure BD 15.375 (BD 3.000 deposit isolated).');
    } else {
      console.error(`  ❌ FAILED: Mukesh balance is ${mukesh.balance}`);
    }
  }

  if (adeel) {
    console.log(`ADEEL AHMED NASS:`);
    console.log(`  Balance: BD ${Number(adeel.balance).toFixed(3)} (Expected: 23.200)`);
    console.log(`  Card Deposit Amount: BD ${Number(adeel.card_deposit_amount || 0).toFixed(3)}`);
    console.log(`  Card Deposit Status: ${adeel.card_deposit_status}`);
    if (Number(adeel.balance) === 23.200) {
      console.log('  ✅ PASSED: Adeel grocery balance is pure BD 23.200 (BD 3.000 deposit isolated).');
    } else {
      console.error(`  ❌ FAILED: Adeel balance is ${adeel.balance}`);
    }
  }

  if (manoj) {
    console.log(`MANOJ NIC:`);
    console.log(`  Balance: BD ${Number(manoj.balance).toFixed(3)} (Expected: 7.925)`);
    console.log(`  Card Deposit Amount: BD ${Number(manoj.card_deposit_amount || 0).toFixed(3)}`);
    console.log(`  Card Deposit Status: ${manoj.card_deposit_status}`);
    if (Number(manoj.balance) === 7.925) {
      console.log('  ✅ PASSED: Manoj grocery balance is pure BD 7.925 (BD 3.000 deposit isolated).');
    } else {
      console.error(`  ❌ FAILED: Manoj balance is ${manoj.balance}`);
    }
  }

  // 2. Statement & Transaction Ledger Check for Mukesh
  console.log('\n--- 2. Statement / Transaction Ledger Check for Mukesh ---');
  if (mukesh) {
    console.log(`Querying statement for Mukesh (ID: ${mukesh.id})...`);
    const stmtRes = await fetch(`http://localhost:3000/api/customers/${mukesh.id}/statement`, {
      headers: { 'x-pos-client': 'store-pos' }
    });
    console.log(`Status: ${stmtRes.status}`);
    if (stmtRes.ok) {
      const stmtData = await stmtRes.json();
      console.log(`Statement items count: ${stmtData.statement?.length || 0}`);
      
      const depositTx = (stmtData.statement || []).find(tx => 
        tx.type === 'DEPOSIT_DEFERRED' || tx.type === 'CARD_DEPOSIT' || tx.subledger_type === 'DEPOSIT_DEFERRED'
      );

      if (depositTx) {
        console.log(`Deposit Transaction found in Statement:`);
        console.log(`  Type: ${depositTx.type}`);
        console.log(`  Display Amount: BD ${Number(depositTx.displayAmount ?? depositTx.amount ?? 0).toFixed(3)}`);
        console.log(`  Running Balance at this entry: BD ${Number(depositTx.running_balance).toFixed(3)}`);
        console.log(`  Reference: ${depositTx.reference}`);
        console.log('  ✅ PASSED: Card Deposit appears in transaction history as dedicated row!');
      } else {
        console.log('  Transactions in statement:');
        (stmtData.statement || []).slice(0, 5).forEach(tx => console.log(`   - ${tx.type} | BD ${tx.amount} | bal: ${tx.running_balance} | ref: ${tx.reference}`));
      }
    } else {
      console.error(`Statement fetch failed: ${await stmtRes.text()}`);
    }
  }

  console.log('\n=== ALL AUDIT CHECKS COMPLETE ===');
}

verify().catch(console.error);
