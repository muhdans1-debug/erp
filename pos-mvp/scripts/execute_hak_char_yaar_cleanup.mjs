import { createClient } from '@libsql/client';
import fs from 'fs';

const envContent = fs.readFileSync('.env', 'utf8');
let authToken = '', url = '';
for (const line of envContent.split('\n')) {
  if (line.startsWith('TURSO_AUTH_TOKEN=')) authToken = line.split('=')[1].trim().replace(/^['"]|['"]$/g, '');
  if (line.startsWith('TURSO_DATABASE_URL=')) url = line.split('=')[1].trim().replace(/^['"]|['"]$/g, '');
}
const client = createClient({ url, authToken });

async function executeCleanup() {
  const messId = 'mess_mwzdsdtee54s';
  const muhammedId = '567b3a2f-5beb-4766-bf61-7d237efa830d';
  const malikId = 'f8dd6c6f-fa2c-4734-b3d0-d2618639b92c';

  console.log('--- Step 1: Taking Full Pre-Cleanup Backup ---');
  const preLedger = await client.execute({
    sql: `SELECT * FROM KhataLedger WHERE customerId IN (?, ?) OR mess_id = ? ORDER BY created_at ASC`,
    args: [muhammedId, malikId, messId]
  });
  const preCustomers = await client.execute({
    sql: `SELECT * FROM Customer WHERE id IN (?, ?)`,
    args: [muhammedId, malikId]
  });

  fs.writeFileSync('scripts/hak_char_yaar_pre_cleanup_backup_live.json', JSON.stringify({
    timestamp: new Date().toISOString(),
    customers: preCustomers.rows,
    ledgers: preLedger.rows
  }, null, 2));
  console.log(`Saved backup of ${preLedger.rows.length} ledger rows and 2 customer rows.`);

  console.log('--- Step 2: Executing Atomic Cleanup Transaction ---');
  const deleteIds = [
    'OB-MESS-mwzdwv0e-miikk-0',      // Duplicate Muhammed +47.873
    'OB-MESS-mwzdwv0l-ls5u4-1',      // Duplicate Malik +47.872
    'tx_void_1795863856737_3ew62',   // Void reversal 1
    'tx_void_1795863890910_moymt',   // Void reversal Malik
    'tx_void_1795866823755_pv340',   // Void reversal 2
    'tx_void_1795895069565_h7wdm'    // Void reversal 3
  ];

  const batch = [
    // 1. Delete duplicate and accidental void reversal rows
    {
      sql: `DELETE FROM KhataLedger WHERE id IN (?, ?, ?, ?, ?, ?)`,
      args: deleteIds
    },
    // 2. Restore the original opening balance row for Muhammed kaleem
    {
      sql: `UPDATE KhataLedger 
            SET type = 'OPENING_BALANCE', 
                reference = 'Mess Previous Balance: HAK CHAR YAAR (2 members) - Physical Book Migration',
                running_balance = 48.773,
                syncStatus = 'SYNCED'
            WHERE id = ?`,
      args: ['OB-MESS-mwzdvz95-yxy8s-0']
    },
    // 3. Update running balances for Muhammed kaleem
    {
      sql: `UPDATE KhataLedger SET running_balance = 51.773 WHERE id = 'DEP-1795804677565-bbedb9'`,
      args: []
    },
    {
      sql: `UPDATE KhataLedger SET running_balance = 52.473 WHERE id = 'khata_INV-1795875111700_567b3a2f-5beb-4766-bf61-7d237efa830d'`,
      args: []
    },
    // 4. Update running balances for Malik salaman
    {
      sql: `UPDATE KhataLedger SET running_balance = 47.872 WHERE id = 'OB-MESS-mwzdvz9g-q444v-1'`,
      args: []
    },
    {
      sql: `UPDATE KhataLedger SET running_balance = 50.872 WHERE id = 'DEP-1795804406980-c702a8'`,
      args: []
    },
    {
      sql: `UPDATE KhataLedger SET running_balance = 51.222 WHERE id = 'tx_inv_INV-1795804439612'`,
      args: []
    },
    {
      sql: `UPDATE KhataLedger SET running_balance = 51.922 WHERE id = 'khata_INV-1795875111700_f8dd6c6f-fa2c-4734-b3d0-d2618639b92c'`,
      args: []
    },
    // 5. Update Customer balances directly
    {
      sql: `UPDATE Customer SET balance = 52.473, updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
      args: [muhammedId]
    },
    {
      sql: `UPDATE Customer SET balance = 51.922, updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
      args: [malikId]
    }
  ];

  await client.batch(batch, 'write');
  console.log('Batch executed successfully!');

  console.log('--- Step 3: Verifying Post-Cleanup State ---');
  const postLedger = await client.execute({
    sql: `SELECT id, customerId, amount, type, subledger_type, running_balance, reference 
          FROM KhataLedger 
          WHERE customerId IN (?, ?) OR mess_id = ? 
          ORDER BY created_at ASC`,
    args: [muhammedId, malikId, messId]
  });
  console.log('Post-cleanup KhataLedger entries:');
  console.table(postLedger.rows);

  const postCusts = await client.execute({
    sql: `SELECT id, name, balance FROM Customer WHERE id IN (?, ?)`,
    args: [muhammedId, malikId]
  });
  console.log('Post-cleanup Customer records:');
  console.table(postCusts.rows);

  const messTotal = await client.execute({
    sql: `SELECT ROUND(SUM(amount), 3) as messDebt FROM KhataLedger WHERE mess_id = ?`,
    args: [messId]
  });
  console.log('Mess Group Total Communal Debt:', messTotal.rows[0]);
}

executeCleanup().catch(console.error);
