import db from '../db.js';

async function checkAshraf() {
  const cust = await db.execute({ sql: "SELECT * FROM Customer WHERE name LIKE '%Ashraf%'" });
  console.log('Customer row(s):', cust.rows);
  
  for (const c of cust.rows) {
    console.log('\n======================================================');
    console.log(`CUSTOMER: ${c.name} (ID: ${c.id})`);
    console.log(`Customer table balance column: ${c.balance}`);
    console.log(`Customer table mess_id: ${c.mess_id}`);

    // Memberships
    const memberships = await db.execute({
      sql: `SELECT mm.*, mg.group_name 
            FROM MessMember mm 
            JOIN MessGroup mg ON mm.mess_id = mg.id 
            WHERE mm.customer_id = ?`,
      args: [c.id]
    });
    console.log('\n--- Mess Memberships:');
    console.log(memberships.rows);

    // Ledger breakdown for Ashraf
    const ledgerByMess = await db.execute({
      sql: `SELECT mess_id, subledger_type, type, COUNT(id) as cnt, ROUND(SUM(amount), 3) as total 
            FROM KhataLedger 
            WHERE customerId = ? 
            GROUP BY mess_id, subledger_type, type`,
      args: [c.id]
    });
    console.log('\n--- Ledger Breakdown for Ashraf (Grouped):');
    console.log(ledgerByMess.rows);

    // Direct sum calculations:
    const personalSumRes = await db.execute({
      sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) AS bal 
            FROM KhataLedger 
            WHERE customerId = ? AND (mess_id IS NULL OR mess_id = '') 
              AND type NOT IN ('CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND')
              AND COALESCE(subledger_type, '') NOT IN ('DEPOSIT', 'CASH_ADVANCE')`,
      args: [c.id]
    });
    const messShareSumRes = await db.execute({
      sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) AS bal 
            FROM KhataLedger 
            WHERE customerId = ? AND mess_id IS NOT NULL AND mess_id != ''
              AND type NOT IN ('CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND')
              AND COALESCE(subledger_type, '') NOT IN ('DEPOSIT', 'CASH_ADVANCE')`,
      args: [c.id]
    });
    const totalSumRes = await db.execute({
      sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) AS bal 
            FROM KhataLedger 
            WHERE customerId = ?
              AND type NOT IN ('CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND')
              AND COALESCE(subledger_type, '') NOT IN ('DEPOSIT', 'CASH_ADVANCE')`,
      args: [c.id]
    });

    console.log('\n--- Calculated Ledger Balances:');
    console.log(`Personal Balance: ${personalSumRes.rows[0].bal}`);
    console.log(`Total Mess Share: ${messShareSumRes.rows[0].bal}`);
    console.log(`Total Ledger Balance: ${totalSumRes.rows[0].bal}`);

    // Per-mess share for Ashraf
    for (const m of memberships.rows) {
      const myShareRes = await db.execute({
        sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) AS bal 
              FROM KhataLedger 
              WHERE customerId = ? AND mess_id = ?`,
        args: [c.id, m.mess_id]
      });
      const roomTotalRes = await db.execute({
        sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) AS total, COUNT(DISTINCT customerId) as count 
              FROM KhataLedger 
              WHERE mess_id = ?`,
        args: [m.mess_id]
      });
      const roomMembersRes = await db.execute({
        sql: `SELECT customerId, ROUND(COALESCE(SUM(amount), 0), 3) AS bal 
              FROM KhataLedger 
              WHERE mess_id = ? 
              GROUP BY customerId`,
        args: [m.mess_id]
      });
      console.log(`\nMess Room: "${m.group_name}" (${m.mess_id})`);
      console.log(`  Ashraf's actual share in this room: ${myShareRes.rows[0].bal}`);
      console.log(`  Whole Room Total Debt: ${roomTotalRes.rows[0].total} (Members with debt: ${roomTotalRes.rows[0].count})`);
      console.log(`  Room Member Debts:`, roomMembersRes.rows);
    }

    // All individual ledger entries for Ashraf
    const allEntries = await db.execute({
      sql: `SELECT id, amount, type, reference, timestamp, created_at, mess_id, subledger_type 
            FROM KhataLedger 
            WHERE customerId = ? 
            ORDER BY datetime(COALESCE(created_at, timestamp, '1970-01-01')) ASC`,
      args: [c.id]
    });
    console.log(`\n--- All Individual KhataLedger Entries for Ashraf (${allEntries.rows.length} entries):`);
    allEntries.rows.forEach(r => {
      console.log(`  [${r.timestamp || r.created_at}] Amount: ${r.amount} | Type: ${r.type} | Subledger: ${r.subledger_type} | Mess: ${r.mess_id || 'NONE'} | Ref: ${r.reference}`);
    });
  }

  // Also query the API as Central Payment sees it:
  console.log('\n======================================================');
  console.log('API /khata/ledger vs API /api/customers/:id response:');
  const ashrafCust = cust.rows[0];
  if (ashrafCust) {
    const apiRes = await fetch(`http://127.0.0.1:3000/khata/ledger?sort=highest`, {
      headers: { 'x-pos-client': 'store-pos' }
    });
    const apiData = await apiRes.json();
    const ashrafFromApi = (apiData.customers || []).find(x => x.id === ashrafCust.id);
    console.log('\n--- Ashraf object as returned by /khata/ledger (Central Payment List):');
    console.log({
      name: ashrafFromApi?.name,
      balance: ashrafFromApi?.balance,
      currentBalance: ashrafFromApi?.currentBalance,
      personalBalance: ashrafFromApi?.personalBalance,
      messShare: ashrafFromApi?.messShare,
      messGroupTotal: ashrafFromApi?.messGroupTotal,
      messes: ashrafFromApi?.messes
    });

    const singleRes = await fetch(`http://127.0.0.1:3000/api/customers/${ashrafCust.id}`, {
      headers: { 'x-pos-client': 'store-pos' }
    });
    const singleData = await singleRes.json();
    console.log('\n--- Ashraf object as returned by /api/customers/:id (Single Customer Query):');
    console.log({
      name: singleData?.customer?.name,
      balance: singleData?.customer?.balance,
      currentBalance: singleData?.customer?.currentBalance,
      personalBalance: singleData?.customer?.personalBalance,
      messShare: singleData?.customer?.messShare,
      messGroupTotal: singleData?.customer?.messGroupTotal,
      messes: singleData?.customer?.messes
    });

    // Also check Mess Groups API
    const mgRes = await fetch(`http://127.0.0.1:3000/api/nfc/mess-groups`, {
      headers: { 'x-pos-client': 'store-pos' }
    });
    const mgData = await mgRes.json();
    console.log('\n--- Mess Groups as returned by /api/nfc/mess-groups:');
    for (const g of (mgData?.messGroups || [])) {
      console.log(`Mess: "${g.group_name}" (${g.id}) Total: ${g.totalBalance}, EqualSplit: ${g.equalSplitShare}`);
      for (const m of (g.members || [])) {
        if (m.name?.includes('Ashraf') || m.id === ashrafCust.id) {
          console.log(`   -> Member Ashraf in ${g.group_name}: messShare=${m.messShare}, currentBalance=${m.currentBalance}, spendPercentage=${m.spendPercentage}`);
        }
      }
    }
  }
}

checkAshraf().catch(console.error);
