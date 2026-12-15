import { client, tursoCloudClient } from '../db.js';

async function main() {
  console.log('🚀 Running Systemic Precautions Database Schema Migration...');

  // 1. Add subledger_type column to KhataLedger in local.db
  try {
    await client.execute(`ALTER TABLE KhataLedger ADD COLUMN subledger_type TEXT DEFAULT 'PERSONAL'`);
    console.log('✅ Added subledger_type column to local.db KhataLedger');
  } catch (e) {
    if (e.message.includes('duplicate column')) {
      console.log('ℹ️ subledger_type already exists in local.db KhataLedger');
    } else {
      console.warn('Notice on local KhataLedger ALTER:', e.message);
    }
  }

  // 2. Add subledger_type column to KhataLedger in Turso Cloud
  if (tursoCloudClient) {
    try {
      await tursoCloudClient.execute(`ALTER TABLE KhataLedger ADD COLUMN subledger_type TEXT DEFAULT 'PERSONAL'`);
      console.log('✅ Added subledger_type column to Turso Cloud KhataLedger');
    } catch (e) {
      if (e.message.includes('duplicate column')) {
        console.log('ℹ️ subledger_type already exists in Turso Cloud KhataLedger');
      } else {
        console.warn('Notice on Turso Cloud KhataLedger ALTER:', e.message);
      }
    }
  }

  // 3. Create OutboxEvent table in local.db
  await client.execute(`
    CREATE TABLE IF NOT EXISTS OutboxEvent (
      id TEXT PRIMARY KEY,
      topic TEXT NOT NULL,
      entityId TEXT NOT NULL,
      payload TEXT NOT NULL,
      status TEXT DEFAULT 'PENDING',
      attempts INTEGER DEFAULT 0,
      lastError TEXT,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      processedAt DATETIME
    )
  `);
  console.log('✅ Created OutboxEvent table in local.db');

  // 4. Create OutboxEvent table in Turso Cloud
  if (tursoCloudClient) {
    await tursoCloudClient.execute(`
      CREATE TABLE IF NOT EXISTS OutboxEvent (
        id TEXT PRIMARY KEY,
        topic TEXT NOT NULL,
        entityId TEXT NOT NULL,
        payload TEXT NOT NULL,
        status TEXT DEFAULT 'PENDING',
        attempts INTEGER DEFAULT 0,
        lastError TEXT,
        createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
        processedAt DATETIME
      )
    `);
    console.log('✅ Created OutboxEvent table in Turso Cloud');
  }

  // 5. Backfill subledger_type in local.db
  await client.execute(`
    UPDATE KhataLedger 
    SET subledger_type = 'MESS_SHARE'
    WHERE (mess_id IS NOT NULL AND mess_id != '') 
       OR reference LIKE '%Mess Split%' 
       OR reference LIKE '%Mess Settlement%'
  `);
  await client.execute(`
    UPDATE KhataLedger 
    SET subledger_type = 'PERSONAL'
    WHERE subledger_type IS NULL OR subledger_type = ''
  `);
  console.log('✅ Backfilled subledger_type in local.db');

  // 6. Backfill subledger_type in Turso Cloud
  if (tursoCloudClient) {
    await tursoCloudClient.execute(`
      UPDATE KhataLedger 
      SET subledger_type = 'MESS_SHARE'
      WHERE (mess_id IS NOT NULL AND mess_id != '') 
         OR reference LIKE '%Mess Split%' 
         OR reference LIKE '%Mess Settlement%'
    `);
    await tursoCloudClient.execute(`
      UPDATE KhataLedger 
      SET subledger_type = 'PERSONAL'
      WHERE subledger_type IS NULL OR subledger_type = ''
    `);
    console.log('✅ Backfilled subledger_type in Turso Cloud');
  }

  // 7. Verify Ashraf's subledger counts and sums in both DBs
  const checkSql = `
    SELECT subledger_type, COUNT(*) as cnt, ROUND(SUM(amount), 3) as total
    FROM KhataLedger
    WHERE customerId = '9e0649d4-b811-45b2-b2b2-b6bab3a7ed8e'
    GROUP BY subledger_type
  `;
  const lRes = await client.execute(checkSql);
  console.log('Local Ashraf Subledgers:', lRes.rows);

  if (tursoCloudClient) {
    const cRes = await tursoCloudClient.execute(checkSql);
    console.log('Cloud Ashraf Subledgers:', cRes.rows);
  }

  console.log('🎉 Database Schema Migration Completed Successfully!');
}

main().catch(err => {
  console.error('Fatal Migration Error:', err);
  process.exit(1);
});
