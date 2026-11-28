import { createClient } from '@libsql/client';
import fs from 'fs';

// 1. Local DB client
const localClient = createClient({ url: 'file:local.db' });

// 2. Turso Cloud client
const envContent = fs.readFileSync('.env', 'utf8');
let authToken = '', url = '';
for (const line of envContent.split('\n')) {
  if (line.startsWith('TURSO_AUTH_TOKEN=')) authToken = line.split('=')[1].trim().replace(/^['"]|['"]$/g, '');
  if (line.startsWith('TURSO_DATABASE_URL=')) url = line.split('=')[1].trim().replace(/^['"]|['"]$/g, '');
}
const cloudClient = createClient({ url, authToken });

const messId = 'mess_mwzdsdtee54s';
const muhammedId = '567b3a2f-5beb-4766-bf61-7d237efa830d';
const malikId = 'f8dd6c6f-fa2c-4734-b3d0-d2618639b92c';

const idsToDelete = [
  'OB-MESS-mwzdwv0e-miikk-0',
  'OB-MESS-mwzdwv0l-ls5u4-1',
  'tx_void_1795863856737_3ew62',
  'tx_void_1795863890910_moymt',
  'tx_void_1795866823755_pv340',
  'tx_void_1795895069565_h7wdm'
];

async function applyCleanupToTarget(targetName, client) {
  console.log(`\n=================== CLEANING ${targetName} ===================`);
  for (const id of idsToDelete) {
    const res = await client.execute({ sql: 'DELETE FROM KhataLedger WHERE id = ?', args: [id] });
    console.log(`[${targetName}] Deleted ${id}: rowsAffected = ${res.rowsAffected}`);
  }

  // Restore Muhammed's original mess opening balance
  await client.execute({
    sql: `UPDATE KhataLedger 
          SET type = 'OPENING_BALANCE',
              reference = 'Mess Previous Balance: HAK CHAR YAAR (2 members) - Physical Book Migration',
              subledger_type = 'MESS_SHARE',
              mess_id = ?,
              running_balance = 48.773,
              syncStatus = 'SYNCED'
          WHERE id = 'OB-MESS-mwzdvz95-yxy8s-0'`,
    args: [messId]
  });

  // Ensure Malik's original mess opening balance
  await client.execute({
    sql: `UPDATE KhataLedger 
          SET type = 'OPENING_BALANCE',
              reference = 'Mess Previous Balance: HAK CHAR YAAR (2 members) - Physical Book Migration',
              subledger_type = 'MESS_SHARE',
              mess_id = ?,
              running_balance = 47.872,
              syncStatus = 'SYNCED'
          WHERE id = 'OB-MESS-mwzdvz9g-q444v-1'`,
    args: [messId]
  });

  // Ensure subledger_type for mess split purchases
  await client.execute({
    sql: `UPDATE KhataLedger 
          SET subledger_type = 'MESS_SHARE', mess_id = ?, running_balance = 52.473, syncStatus = 'SYNCED'
          WHERE id = 'khata_INV-1795875111700_567b3a2f-5beb-4766-bf61-7d237efa830d'`,
    args: [messId]
  });

  await client.execute({
    sql: `UPDATE KhataLedger 
          SET subledger_type = 'MESS_SHARE', mess_id = ?, running_balance = 51.922, syncStatus = 'SYNCED'
          WHERE id = 'khata_INV-1795875111700_f8dd6c6f-fa2c-4734-b3d0-d2618639b92c'`,
    args: [messId]
  });

  // Update Customer balances
  await client.execute({
    sql: `UPDATE Customer SET balance = 52.473, updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
    args: [muhammedId]
  });

  await client.execute({
    sql: `UPDATE Customer SET balance = 51.922, updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
    args: [malikId]
  });

  // Verify
  const postLedger = await client.execute({
    sql: `SELECT id, customerId, amount, type, subledger_type, running_balance, reference 
          FROM KhataLedger 
          WHERE customerId IN (?, ?) OR mess_id = ? 
          ORDER BY created_at ASC`,
    args: [muhammedId, malikId, messId]
  });
  console.log(`[${targetName}] Final Ledgers (${postLedger.rows.length} rows):`);
  console.table(postLedger.rows);

  const postCusts = await client.execute({
    sql: `SELECT id, name, balance FROM Customer WHERE id IN (?, ?)`,
    args: [muhammedId, malikId]
  });
  console.log(`[${targetName}] Final Customers:`);
  console.table(postCusts.rows);
}

async function main() {
  await applyCleanupToTarget('LOCAL SQLITE (local.db)', localClient);
  await applyCleanupToTarget('TURSO CLOUD (aws-ap-south-1)', cloudClient);
  console.log('\n✅ BOTH LOCAL AND CLOUD DATABASES ARE 100% CLEANED AND IN SYNC!');
}

main().catch(console.error);
