import db from '../db.js';

async function auditAshrafDetailed() {
  const cId = '9e0649d4-b811-45b2-b2b2-b6bab3a7ed8e';
  
  // Get all entries up to 20:45 today (before the test payments started)
  const legitimateRes = await db.execute({
    sql: `SELECT id, amount, type, reference, created_at, mess_id, subledger_type 
          FROM KhataLedger 
          WHERE customerId = ? 
            AND created_at < '2026-11-23T20:45:00'
          ORDER BY datetime(created_at) ASC`,
    args: [cId]
  });

  let pDebt = 0;
  let campDebt = 0;
  let lkjhDebt = 0;
  let otherMessDebt = 0;

  for (const r of legitimateRes.rows) {
    const amt = Number(r.amount);
    if (!r.mess_id || r.mess_id === '') {
      pDebt += amt;
    } else if (r.mess_id === 'mess_1794997840967_gvy8') {
      campDebt += amt;
    } else if (r.mess_id === 'mess_1794929075211_1d2j') {
      lkjhDebt += amt;
    } else {
      otherMessDebt += amt;
    }
  }

  console.log('--- ASHRAF STATE BEFORE 20:45 TEST PAYMENTS ---');
  console.log(`Personal Debt: ${pDebt.toFixed(3)} BHD`);
  console.log(`Camp Mess Share Debt: ${campDebt.toFixed(3)} BHD`);
  console.log(`Lkjh Mess Share Debt: ${lkjhDebt.toFixed(3)} BHD`);
  console.log(`Other Mess Share Debt: ${otherMessDebt.toFixed(3)} BHD`);
  console.log(`Total Mess Share: ${(campDebt + lkjhDebt + otherMessDebt).toFixed(3)} BHD`);
  console.log(`Total Outstanding: ${(pDebt + campDebt + lkjhDebt + otherMessDebt).toFixed(3)} BHD`);

  // Now check the entries added between 20:45 and 21:20:
  const testRes = await db.execute({
    sql: `SELECT id, amount, type, reference, created_at, mess_id, subledger_type 
          FROM KhataLedger 
          WHERE customerId = ? 
            AND created_at >= '2026-11-23T20:45:00'
          ORDER BY datetime(created_at) ASC`,
    args: [cId]
  });

  console.log('\n--- ENTRIES ADDED TONIGHT (20:45 - 21:20) ---');
  for (const r of testRes.rows) {
    console.log(`ID: ${r.id} | Amt: ${r.amount} | Type: ${r.type} | Subledger: ${r.subledger_type} | Mess: ${r.mess_id} | Ref: ${r.reference}`);
  }
}
auditAshrafDetailed();
