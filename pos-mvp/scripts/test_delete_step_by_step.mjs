import { createClient } from '@libsql/client';
import fs from 'fs';

const envContent = fs.readFileSync('.env', 'utf8');
let authToken = '', url = '';
for (const line of envContent.split('\n')) {
  if (line.startsWith('TURSO_AUTH_TOKEN=')) authToken = line.split('=')[1].trim().replace(/^['"]|['"]$/g, '');
  if (line.startsWith('TURSO_DATABASE_URL=')) url = line.split('=')[1].trim().replace(/^['"]|['"]$/g, '');
}
const client = createClient({ url, authToken });

async function testDelete() {
  const ids = [
    'OB-MESS-mwzdwv0e-miikk-0',
    'OB-MESS-mwzdwv0l-ls5u4-1',
    'tx_void_1795863856737_3ew62',
    'tx_void_1795863890910_moymt',
    'tx_void_1795866823755_pv340',
    'tx_void_1795895069565_h7wdm'
  ];

  for (const id of ids) {
    const check = await client.execute({ sql: 'SELECT id FROM KhataLedger WHERE id = ?', args: [id] });
    console.log(`Checking ${id}: exists?`, check.rows.length > 0);
    if (check.rows.length > 0) {
      const del = await client.execute({ sql: 'DELETE FROM KhataLedger WHERE id = ?', args: [id] });
      console.log(`Deleted ${id}: rowsAffected =`, del.rowsAffected);
    }
  }

  // Restore opening balance for Muhammed
  const upd1 = await client.execute({
    sql: `UPDATE KhataLedger 
          SET type = 'OPENING_BALANCE', 
              reference = 'Mess Previous Balance: HAK CHAR YAAR (2 members) - Physical Book Migration',
              running_balance = 48.773,
              syncStatus = 'SYNCED'
          WHERE id = 'OB-MESS-mwzdvz95-yxy8s-0'`
  });
  console.log('Restored OB-MESS-mwzdvz95-yxy8s-0: rowsAffected =', upd1.rowsAffected);

  // Update Customer balances
  const c1 = await client.execute({
    sql: `UPDATE Customer SET balance = 52.473, updatedAt = CURRENT_TIMESTAMP WHERE id = '567b3a2f-5beb-4766-bf61-7d237efa830d'`
  });
  console.log('Updated Muhammed balance: rowsAffected =', c1.rowsAffected);

  const c2 = await client.execute({
    sql: `UPDATE Customer SET balance = 51.922, updatedAt = CURRENT_TIMESTAMP WHERE id = 'f8dd6c6f-fa2c-4734-b3d0-d2618639b92c'`
  });
  console.log('Updated Malik balance: rowsAffected =', c2.rowsAffected);
}

testDelete().catch(console.error);
