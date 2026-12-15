import db from '../db.js';

async function printTodayEntries() {
  const res = await db.execute({
    sql: `SELECT id, amount, type, reference, timestamp, created_at, mess_id, subledger_type 
          FROM KhataLedger 
          WHERE customerId = '9e0649d4-b811-45b2-b2b2-b6bab3a7ed8e' 
            AND (timestamp LIKE '2026-11-23%' OR created_at LIKE '2026-11-23%')
          ORDER BY datetime(COALESCE(created_at, timestamp)) ASC`
  });
  console.log(`Found ${res.rows.length} entries for Ashraf today:`);
  for (const r of res.rows) {
    console.log(JSON.stringify(r));
  }
}
printTodayEntries();
