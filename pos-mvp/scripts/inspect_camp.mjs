import db from '../db.js';

async function inspectCamp() {
  const camp = await db.execute({ sql: "SELECT * FROM MessGroup WHERE group_name = 'Camp'" });
  if (camp.rows.length === 0) {
    console.log("No group named Camp found");
    return;
  }
  const campGroup = camp.rows[0];
  console.log('Camp group:', campGroup);
  const campId = campGroup.id;
  
  const entries = await db.execute({
    sql: `SELECT l.id, l.customerId, c.name as customerName, l.amount, l.type, l.reference, l.subledger_type, l.timestamp, l.created_at 
          FROM KhataLedger l 
          LEFT JOIN Customer c ON l.customerId = c.id 
          WHERE l.mess_id = ? 
          ORDER BY datetime(COALESCE(l.created_at, l.timestamp)) ASC`,
    args: [campId]
  });

  console.log(`\n--- ALL ${entries.rows.length} ENTRIES FOR CAMP MESS (${campId}) ---`);
  let running = 0;
  for (const e of entries.rows) {
    const amt = Number(e.amount);
    running += amt;
    console.log(`[${e.created_at || e.timestamp}] ${e.customerName || 'Unknown'} | Amount: ${amt > 0 ? '+' + amt.toFixed(3) : amt.toFixed(3)} | Running: ${running.toFixed(3)} | Subledger: ${e.subledger_type} | Ref: ${e.reference}`);
  }

  console.log(`\nFinal Room Debt Balance: ${running.toFixed(3)} BHD`);
}
inspectCamp().catch(console.error);
