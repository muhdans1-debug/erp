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

async function run() {
  console.log('=== ALL MESS GROUPS IN TURSO ===');
  const allGroups = await client.execute('SELECT * FROM MessGroup');
  console.table(allGroups.rows);

  console.log('\n=== SEARCHING FOR 547 ===');
  const g547 = await client.execute("SELECT * FROM MessGroup WHERE id LIKE '%547%' OR group_name LIKE '%547%'");
  console.table(g547.rows);

  const c547 = await client.execute("SELECT id, name, phone, balance, mess_id, card_deposit_amount, card_deposit_status FROM Customer WHERE id LIKE '%547%' OR name LIKE '%547%' OR phone LIKE '%547%' OR mess_id LIKE '%547%'");
  console.log('Customers matching 547:');
  console.table(c547.rows);

  if (g547.rows.length > 0) {
    const groupId = g547.rows[0].id;
    console.log(`\n=== MEMBERS OF GROUP ${groupId} ===`);
    const members = await client.execute({
      sql: `
        SELECT m.id AS member_row_id, m.mess_id, m.customer_id, c.name, c.phone, c.balance, m.role, m.is_active, m.joined_at
        FROM MessMember m
        JOIN Customer c ON m.customer_id = c.id
        WHERE m.mess_id = ?
      `,
      args: [groupId]
    });
    console.table(members.rows);

    console.log(`\n=== KHATALEDGER FOR GROUP ${groupId} ===`);
    const groupLedger = await client.execute({
      sql: `
        SELECT id, customerId, amount, type, reference, running_balance, created_at, mess_id, group_total, member_count, subledger_type
        FROM KhataLedger
        WHERE mess_id = ?
        ORDER BY created_at DESC
        LIMIT 50
      `,
      args: [groupId]
    });
    console.table(groupLedger.rows);

    // Also get ledger entries for each member
    for (const mem of members.rows) {
      console.log(`\n--- Member ${mem.name} (${mem.customer_id}) Ledgers ---`);
      const memLedger = await client.execute({
        sql: `
          SELECT id, amount, type, reference, running_balance, subledger_type, mess_id, created_at
          FROM KhataLedger
          WHERE customerId = ?
          ORDER BY created_at DESC
          LIMIT 20
        `,
        args: [mem.customer_id]
      });
      console.table(memLedger.rows);
    }
  }
}

run().catch(console.error);
