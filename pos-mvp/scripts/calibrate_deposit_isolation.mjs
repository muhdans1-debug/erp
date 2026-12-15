import { createClient } from '@libsql/client';

async function main() {
  console.log('🚀 Starting Database Calibration & Card Deposit Isolation...');
  const db = createClient({ url: 'file:pos-mvp/local.db' });

  // 1. Find all deposit entries in KhataLedger with non-zero amount
  const depEntriesRes = await db.execute(`
    SELECT id, customerId, amount, type, reference, subledger_type
    FROM KhataLedger
    WHERE (subledger_type IN ('DEPOSIT', 'DEPOSIT_DEFERRED') 
           OR type IN ('CARD_DEPOSIT', 'CARD_DEPOSIT_REFUND')
           OR reference LIKE '%Card Security Deposit%'
           OR reference LIKE '%Physical Card Security Deposit%')
      AND amount != 0
  `);

  console.log(`Found ${depEntriesRes.rows.length} deposit ledger entries with non-zero amount:`);
  for (const row of depEntriesRes.rows) {
    console.log(`  - Entry ${row.id} (Cust: ${row.customerId}): amount=${row.amount}, type=${row.type}, subledger_type=${row.subledger_type}`);
    // Update amount to 0.000 to strictly isolate from credit debt
    const newSubledger = (row.subledger_type === 'PERSONAL' || !row.subledger_type) ? 'DEPOSIT_DEFERRED' : row.subledger_type;
    await db.execute({
      sql: `UPDATE KhataLedger SET amount = 0, subledger_type = ? WHERE id = ?`,
      args: [newSubledger, row.id]
    });
  }

  // 2. Recalculate each customer's balance strictly based on non-deposit ledger items
  const customersRes = await db.execute(`SELECT id, name, balance, card_deposit_amount, card_deposit_status FROM Customer`);
  console.log(`\nRecalculating pure grocery balances for ${customersRes.rows.length} customers...`);

  let updatedCount = 0;
  for (const c of customersRes.rows) {
    const balRes = await db.execute({
      sql: `
        SELECT ROUND(COALESCE(SUM(
          CASE 
            WHEN type NOT IN ('CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND')
                 AND COALESCE(subledger_type, '') NOT IN ('DEPOSIT', 'DEPOSIT_DEFERRED', 'CASH_ADVANCE')
            THEN amount 
            ELSE 0 
          END
        ), 0), 3) AS pureBalance
        FROM KhataLedger
        WHERE customerId = ?
      `,
      args: [c.id]
    });

    const pureBal = Number(balRes.rows[0]?.pureBalance || 0);
    const oldBal = Number(c.balance || 0);

    if (Math.abs(pureBal - oldBal) > 0.001) {
      console.log(`  * ${c.name} (${c.id}): Old Balance = BD ${oldBal.toFixed(3)} -> New Pure Grocery Balance = BD ${pureBal.toFixed(3)}`);
      await db.execute({
        sql: `UPDATE Customer SET balance = ? WHERE id = ?`,
        args: [pureBal, c.id]
      });
      updatedCount++;
    }
  }

  console.log(`\nUpdated ${updatedCount} customer balances.`);

  // 3. Verification check for Mukesh and Adeel
  const checkRes = await db.execute(`
    SELECT id, name, balance, card_deposit_amount, card_deposit_status
    FROM Customer
    WHERE name IN ('MUKESH RMS', 'ADEEL AHMED NASS')
  `);

  console.log('\n✅ Verification of Key Customer Balances:');
  for (const r of checkRes.rows) {
    console.log(`  - ${r.name}: Balance = BD ${Number(r.balance).toFixed(3)}, Deposit = BD ${Number(r.card_deposit_amount).toFixed(3)} [${r.card_deposit_status}]`);
  }
}

main().catch(err => {
  console.error('Migration failed:', err);
  process.exit(1);
});
