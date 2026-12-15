import db, { tursoCloudClient } from '../db.js';

async function checkAllMesses() {
  console.log('--- LOCAL DB MESS BALANCES ---');
  const localRes = await db.execute(`
    SELECT mg.id, mg.group_name, ROUND(COALESCE(SUM(kl.amount), 0), 3) as balance, COUNT(kl.id) as txCount
    FROM MessGroup mg
    LEFT JOIN KhataLedger kl ON mg.id = kl.mess_id
    GROUP BY mg.id
  `);
  console.table(localRes.rows);

  if (tursoCloudClient) {
    console.log('--- TURSO CLOUD MESS BALANCES ---');
    const cloudRes = await tursoCloudClient.execute(`
      SELECT mg.id, mg.group_name, ROUND(COALESCE(SUM(kl.amount), 0), 3) as balance, COUNT(kl.id) as txCount
      FROM MessGroup mg
      LEFT JOIN KhataLedger kl ON mg.id = kl.mess_id
      GROUP BY mg.id
    `);
    console.table(cloudRes.rows);
  }
}

checkAllMesses().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
