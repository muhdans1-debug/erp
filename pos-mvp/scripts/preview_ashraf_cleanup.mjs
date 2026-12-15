import db from '../db.js';

async function previewCleanup() {
  const customerId = '9e0649d4-b811-45b2-b2b2-b6bab3a7ed8e';
  const campMessId = 'mess_1794997840967_gvy8';

  console.log('--- PREVIEWING CURRENT ASHRAF LEDGER ---');
  const ashrafRows = await db.execute({
    sql: `SELECT id, amount, type, reference, created_at, mess_id, subledger_type 
          FROM KhataLedger 
          WHERE customerId = ? 
          ORDER BY created_at DESC 
          LIMIT 15`,
    args: [customerId]
  });
  console.table(ashrafRows.rows);

  console.log('--- PREVIEWING CAMP LEDGER ---');
  const campRows = await db.execute({
    sql: `SELECT id, customerId, amount, type, reference, created_at, subledger_type 
          FROM KhataLedger 
          WHERE mess_id = ? 
          ORDER BY created_at DESC 
          LIMIT 10`,
    args: [campMessId]
  });
  console.table(campRows.rows);

  // Calculate clean balance without tonight's test entries
  const cleanCalc = await db.execute({
    sql: `SELECT 
            ROUND(COALESCE(SUM(amount), 0), 3) as total,
            ROUND(COALESCE(SUM(CASE WHEN mess_id IS NULL OR mess_id = '' THEN amount ELSE 0 END), 0), 3) as personal,
            ROUND(COALESCE(SUM(CASE WHEN mess_id = ? THEN amount ELSE 0 END), 0), 3) as campShare,
            ROUND(COALESCE(SUM(CASE WHEN mess_id = 'mess_1794929075211_1d2j' THEN amount ELSE 0 END), 0), 3) as lkjhShare
          FROM KhataLedger 
          WHERE customerId = ? 
            AND id NOT IN (
              'tx_settle_1795455986786_2hxrx',
              'dcde3ea8-1bf4-423b-83b4-ba5ed64cef96',
              '4dfe6d4b-0350-4538-bf38-7e0b87eb0b86',
              'dc501fdc-b6ce-4317-b171-8554e5ead8a8',
              '2caabd9b-50d9-4f1e-a405-7115c75d14d7',
              '3a18534c-0840-4e13-b5a5-5cafb8b81de8',
              'd6020b20-01e4-46c9-a57c-5b539370619a',
              '6a84c2d9-1578-40dd-88dd-e7fa437012da',
              '52174bac-0e46-4ed4-94d7-752f79598d0e'
            )`,
    args: [campMessId, customerId]
  });
  console.log('Clean calculated state for Ashraf without test payments:', cleanCalc.rows[0]);

  const cleanCampCalc = await db.execute({
    sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) as campTotal 
          FROM KhataLedger 
          WHERE mess_id = ? 
            AND id NOT IN (
              '2caabd9b-50d9-4f1e-a405-7115c75d14d7',
              '3a18534c-0840-4e13-b5a5-5cafb8b81de8'
            )`,
    args: [campMessId]
  });
  console.log('Clean Camp total group balance without test payments:', cleanCampCalc.rows[0]);
}

previewCleanup().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
