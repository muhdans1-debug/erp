import db from '../db.js';

async function checkBeforeToday() {
  const res = await db.execute({
    sql: `SELECT id, amount, type, reference, timestamp, created_at, mess_id, subledger_type 
          FROM KhataLedger 
          WHERE customerId = '9e0649d4-b811-45b2-b2b2-b6bab3a7ed8e' 
            AND created_at < '2026-11-23'
          ORDER BY datetime(COALESCE(created_at, timestamp)) ASC`
  });
  console.log(`Found ${res.rows.length} entries for Ashraf before today:`);
  let pSum = 0;
  let mSum = 0;
  for (const r of res.rows) {
    const amt = Number(r.amount);
    if (r.mess_id) mSum += amt;
    else pSum += amt;
    console.log(`[${r.created_at}] Amount: ${r.amount} | Subledger: ${r.subledger_type} | Mess: ${r.mess_id} | Ref: ${r.reference}`);
  }
  console.log(`\nBalance before today: Personal: ${pSum.toFixed(3)}, Mess: ${mSum.toFixed(3)}, Total: ${(pSum + mSum).toFixed(3)}`);
}
checkBeforeToday();
