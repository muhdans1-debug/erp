import { createClient } from '@libsql/client';
import fs from 'fs';
import path from 'path';

const envPath = fs.existsSync('.env') ? '.env' : fs.existsSync('pos-mvp/.env') ? 'pos-mvp/.env' : path.resolve('../.env');
const envContent = fs.readFileSync(envPath, 'utf8');
let authToken = '';
let url = 'libsql://askar-pos-primary-muhdans1.aws-ap-south-1.turso.io';
for (const line of envContent.split('\n')) {
  if (line.startsWith('TURSO_AUTH_TOKEN=')) authToken = line.split('=')[1].trim().replace(/^['"]|['"]$/g, '');
  if (line.startsWith('TURSO_DATABASE_URL=')) url = line.split('=')[1].trim().replace(/^['"]|['"]$/g, '');
}

const client = createClient({ url, authToken });

async function executeOptionB() {
  const messId = 'mess_mwugsqlzkdm9';
  const harpreetId = 'deea3c6f-ffa9-4e68-b843-c52a36e7c145';
  const fazilId = '7eeb47f9-6c53-468f-97ff-eff858a4f472';
  const aliId = '5cf1457d-0e45-4feb-846e-8ece192aa954';
  const tenantId = 'tenant_askar_01';

  console.log('=== EXECUTING OPTION B: REBALANCE 547 MESS DEBT ===\n');

  // Check current balances before mutation
  const beforeFazil = (await client.execute({ sql: 'SELECT name, balance FROM Customer WHERE id = ?', args: [fazilId] })).rows[0];
  const beforeAli = (await client.execute({ sql: 'SELECT name, balance FROM Customer WHERE id = ?', args: [aliId] })).rows[0];
  const beforeHarpreet = (await client.execute({ sql: 'SELECT name, balance FROM Customer WHERE id = ?', args: [harpreetId] })).rows[0];

  console.log('--- BEFORE REBALANCE ---');
  console.log(`FAZIL NIC:      BD ${beforeFazil.balance}`);
  console.log(`ALI NIC:        BD ${beforeAli.balance}`);
  console.log(`Harpreet Singh: BD ${beforeHarpreet.balance}\n`);

  const nowIso = new Date().toISOString();
  const batchTs = Date.now();

  const statements = [
    // 1. Offset Harpreet's 0.333 BD mess debt in 547 MESS
    {
      sql: `INSERT INTO KhataLedger (
              id, tenantId, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, mess_id, subledger_type
            ) VALUES (
              ?, ?, ?, -0.333, 'MESS_DEPARTURE_OFFSET', 
              'Mess Departure Clearance: Absorbed by 2 roommates (547 MESS)',
              (SELECT ROUND(COALESCE(SUM(amount), 0) - 0.333, 3) FROM KhataLedger WHERE customerId = ?),
              'SYNCED', ?, ?, ?, 'MESS_SHARE'
            )`,
      args: [`dep_off_${batchTs}_harpreet`, tenantId, harpreetId, harpreetId, nowIso, nowIso, messId]
    },
    // 2. Reallocate +0.167 BD to FAZIL NIC
    {
      sql: `INSERT INTO KhataLedger (
              id, tenantId, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, mess_id, subledger_type
            ) VALUES (
              ?, ?, ?, 0.167, 'MESS_REALLOCATION',
              'Roommate Departure Share: Absorbed 1/2 of Harpreet Singh (0.167 BD) from 547 MESS',
              (SELECT ROUND(COALESCE(SUM(amount), 0) + 0.167, 3) FROM KhataLedger WHERE customerId = ?),
              'SYNCED', ?, ?, ?, 'MESS_SHARE'
            )`,
      args: [`dep_abs_${batchTs}_fazil`, tenantId, fazilId, fazilId, nowIso, nowIso, messId]
    },
    // 3. Reallocate +0.166 BD to ALI NIC
    {
      sql: `INSERT INTO KhataLedger (
              id, tenantId, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, mess_id, subledger_type
            ) VALUES (
              ?, ?, ?, 0.166, 'MESS_REALLOCATION',
              'Roommate Departure Share: Absorbed 1/2 of Harpreet Singh (0.166 BD) from 547 MESS',
              (SELECT ROUND(COALESCE(SUM(amount), 0) + 0.166, 3) FROM KhataLedger WHERE customerId = ?),
              'SYNCED', ?, ?, ?, 'MESS_SHARE'
            )`,
      args: [`dep_abs_${batchTs}_ali`, tenantId, aliId, aliId, nowIso, nowIso, messId]
    },
    // 4. Update Customer balances
    {
      sql: `UPDATE Customer SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?), updatedAt = ? WHERE id = ?`,
      args: [harpreetId, nowIso, harpreetId]
    },
    {
      sql: `UPDATE Customer SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?), updatedAt = ? WHERE id = ?`,
      args: [fazilId, nowIso, fazilId]
    },
    {
      sql: `UPDATE Customer SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?), updatedAt = ? WHERE id = ?`,
      args: [aliId, nowIso, aliId]
    }
  ];

  console.log('Executing atomic batch in Turso...');
  await client.batch(statements, 'write');
  console.log('>> Batch executed successfully!\n');

  // Verify balances after mutation
  const afterFazil = (await client.execute({ sql: 'SELECT name, balance FROM Customer WHERE id = ?', args: [fazilId] })).rows[0];
  const afterAli = (await client.execute({ sql: 'SELECT name, balance FROM Customer WHERE id = ?', args: [aliId] })).rows[0];
  const afterHarpreet = (await client.execute({ sql: 'SELECT name, balance FROM Customer WHERE id = ?', args: [harpreetId] })).rows[0];

  // Check mess shares
  const fazilMessShare = (await client.execute({ sql: 'SELECT ROUND(COALESCE(SUM(amount), 0), 3) as share FROM KhataLedger WHERE customerId = ? AND mess_id = ?', args: [fazilId, messId] })).rows[0].share;
  const aliMessShare = (await client.execute({ sql: 'SELECT ROUND(COALESCE(SUM(amount), 0), 3) as share FROM KhataLedger WHERE customerId = ? AND mess_id = ?', args: [aliId, messId] })).rows[0].share;
  const harpreetMessShare = (await client.execute({ sql: 'SELECT ROUND(COALESCE(SUM(amount), 0), 3) as share FROM KhataLedger WHERE customerId = ? AND mess_id = ?', args: [harpreetId, messId] })).rows[0].share;

  console.log('--- AFTER REBALANCE ---');
  console.log(`FAZIL NIC:`);
  console.log(`  - 547 Mess Share:  BD ${fazilMessShare} (Equal Split: BD 5.975) -> Parity: ${Number(fazilMessShare) === 5.975 ? 'PERFECT MATCH ✅' : 'MISMATCH ❌'}`);
  console.log(`  - Total Card Bal:  BD ${afterFazil.balance} (Personal BD 2.650 + Mess BD 5.975)`);
  console.log(`\nALI NIC:`);
  console.log(`  - 547 Mess Share:  BD ${aliMessShare} (Equal Split: BD 5.975) -> Parity: ${Number(aliMessShare) === 5.975 ? 'PERFECT MATCH ✅' : 'MISMATCH ❌'}`);
  console.log(`  - Total Card Bal:  BD ${afterAli.balance} (Personal BD 3.750 + Mess BD 5.975)`);
  console.log(`\nHarpreet Singh:`);
  console.log(`  - 547 Mess Share:  BD ${harpreetMessShare} -> Parity: ${Number(harpreetMessShare) === 0 ? 'CLEARED ✅' : 'UNCLEARED ❌'}`);
  console.log(`  - Total Card Bal:  BD ${afterHarpreet.balance}`);

  const total547 = (await client.execute({ sql: 'SELECT ROUND(COALESCE(SUM(amount), 0), 3) as total FROM KhataLedger WHERE mess_id = ?', args: [messId] })).rows[0].total;
  console.log(`\nTotal Group Debt in 547 MESS: BD ${total547} (Expected: BD 11.950) -> ${Number(total547) === 11.950 ? 'INVARIANT PRESERVED ✅' : 'CORRUPTED ❌'}`);
}

executeOptionB().catch(console.error);
