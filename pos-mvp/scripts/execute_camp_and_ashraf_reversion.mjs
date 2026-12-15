import db, { tursoCloudClient } from '../db.js';

const BAD_ENTRY_IDS = [
  'tx_settle_1795455986786_2hxrx',
  'dcde3ea8-1bf4-423b-83b4-ba5ed64cef96',
  '4dfe6d4b-0350-4538-bf38-7e0b87eb0b86',
  'dc501fdc-b6ce-4317-b171-8554e5ead8a8',
  '2caabd9b-50d9-4f1e-a405-7115c75d14d7',
  '3a18534c-0840-4e13-b5a5-5cafb8b81de8',
  'd6020b20-01e4-46c9-a57c-5b539370619a',
  '6a84c2d9-1578-40dd-88dd-e7fa437012da',
  '52174bac-0e46-4ed4-94d7-752f79598d0e'
];

const ASHRAF_ID = '9e0649d4-b811-45b2-b2b2-b6bab3a7ed8e';
const CAMP_MESS_ID = 'mess_1794997840967_gvy8';

async function executeReversion() {
  console.log('=== STARTING REVERSION OF NEGATIVE ENTRIES ===');

  // 1. Delete from local SQLite
  for (const id of BAD_ENTRY_IDS) {
    await db.execute({
      sql: `DELETE FROM KhataLedger WHERE id = ?`,
      args: [id]
    });
    console.log(`[Local SQLite] Deleted entry: ${id}`);
  }

  // 2. Delete from Turso Cloud
  if (tursoCloudClient) {
    for (const id of BAD_ENTRY_IDS) {
      await tursoCloudClient.execute({
        sql: `DELETE FROM KhataLedger WHERE id = ?`,
        args: [id]
      });
      console.log(`[Turso Cloud] Deleted entry: ${id}`);
    }

    // Fix tx_settle_1795370218955_mka0f on Turso Cloud to match local (-0.066 instead of -1.279)
    await tursoCloudClient.execute({
      sql: `UPDATE KhataLedger SET amount = -0.066 WHERE id = 'tx_settle_1795370218955_mka0f'`,
      args: []
    });
    console.log(`[Turso Cloud] Fixed tx_settle_1795370218955_mka0f amount to -0.066`);
  }

  // 3. Recompute Ashraf's balance on local SQLite
  const localSum = await db.execute({
    sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) as bal FROM KhataLedger WHERE customerId = ?`,
    args: [ASHRAF_ID]
  });
  const ashrafBal = Number(localSum.rows[0]?.bal || 0);
  await db.execute({
    sql: `UPDATE Customer SET balance = ? WHERE id = ?`,
    args: [ashrafBal, ASHRAF_ID]
  });
  console.log(`[Local SQLite] Updated Ashraf balance to: ${ashrafBal} BHD`);

  // 4. Recompute Ashraf's balance on Turso Cloud
  if (tursoCloudClient) {
    const cloudSum = await tursoCloudClient.execute({
      sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) as bal FROM KhataLedger WHERE customerId = ?`,
      args: [ASHRAF_ID]
    });
    const cloudAshrafBal = Number(cloudSum.rows[0]?.bal || 0);
    await tursoCloudClient.execute({
      sql: `UPDATE Customer SET balance = ? WHERE id = ?`,
      args: [cloudAshrafBal, ASHRAF_ID]
    });
    console.log(`[Turso Cloud] Updated Ashraf balance to: ${cloudAshrafBal} BHD`);
  }

  // 5. Verify Camp Group balance locally and on Cloud
  const campLocal = await db.execute({
    sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) as bal, COUNT(id) as cnt FROM KhataLedger WHERE mess_id = ?`,
    args: [CAMP_MESS_ID]
  });
  console.log('[Local SQLite] Camp Group balance now:', campLocal.rows[0]);

  if (tursoCloudClient) {
    const campCloud = await tursoCloudClient.execute({
      sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) as bal, COUNT(id) as cnt FROM KhataLedger WHERE mess_id = ?`,
      args: [CAMP_MESS_ID]
    });
    console.log('[Turso Cloud] Camp Group balance now:', campCloud.rows[0]);
  }

  console.log('=== REVERSION COMPLETED SUCCESSFULLY ===');
}

executeReversion().then(() => process.exit(0)).catch(e => {
  console.error('Reversion error:', e);
  process.exit(1);
});
