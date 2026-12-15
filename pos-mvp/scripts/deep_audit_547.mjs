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
  const messId = 'mess_mwugsqlzkdm9';
  console.log(`=== DEEP DIVE AUDIT FOR 547 MESS (${messId}) ===\n`);

  // 1. Group info
  const g = await client.execute({ sql: 'SELECT * FROM MessGroup WHERE id = ?', args: [messId] });
  console.log('Group Info:', g.rows[0]);

  // 2. Members in MessMember table
  const members = await client.execute({
    sql: `SELECT m.*, c.name, c.phone, c.balance, c.nfcCardId 
          FROM MessMember m 
          JOIN Customer c ON m.customer_id = c.id 
          WHERE m.mess_id = ?`,
    args: [messId]
  });
  console.log('\n--- ACTIVE MEMBERS IN MessMember TABLE ---');
  console.table(members.rows);

  // 3. Check if there are any other members linked via Customer.mess_id
  const custWithMessId = await client.execute({
    sql: `SELECT id, name, phone, balance, mess_id FROM Customer WHERE mess_id = ?`,
    args: [messId]
  });
  console.log('\n--- CUSTOMERS WITH Customer.mess_id = 547 MESS ---');
  console.table(custWithMessId.rows);

  // 4. Sum of mess_id in KhataLedger
  const groupTotalRes = await client.execute({
    sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) as total_debt, COUNT(*) as tx_count 
          FROM KhataLedger 
          WHERE mess_id = ?`,
    args: [messId]
  });
  const totalMessDebt = Number(groupTotalRes.rows[0].total_debt);
  console.log(`\nTotal Group Debt in KhataLedger (WHERE mess_id = '${messId}'): BD ${totalMessDebt}`);

  // 5. Member breakdown in KhataLedger WHERE mess_id = ?
  const memberSplits = await client.execute({
    sql: `SELECT kl.customerId, c.name, 
                 ROUND(COALESCE(SUM(CASE WHEN kl.type = 'CHARGE' OR kl.type = 'OPENING_BALANCE' THEN kl.amount ELSE 0 END), 0), 3) as total_charges,
                 ROUND(COALESCE(SUM(CASE WHEN kl.type = 'PAYMENT' THEN kl.amount ELSE 0 END), 0), 3) as total_payments,
                 ROUND(COALESCE(SUM(kl.amount), 0), 3) as net_mess_share,
                 c.balance as customer_total_balance
          FROM KhataLedger kl
          LEFT JOIN Customer c ON kl.customerId = c.id
          WHERE kl.mess_id = ?
          GROUP BY kl.customerId`,
    args: [messId]
  });
  console.log('\n--- KHATALEDGER BREAKDOWN BY MEMBER (WHERE mess_id = 547 MESS) ---');
  console.table(memberSplits.rows);

  // 6. Detailed Ledger for 547 MESS with Shopper identification
  const allTxs = await client.execute({
    sql: `SELECT kl.id, kl.customerId, c.name as member_charged, kl.amount, kl.type, kl.reference, kl.subledger_type, kl.group_total, kl.member_count, kl.created_at
          FROM KhataLedger kl
          LEFT JOIN Customer c ON kl.customerId = c.id
          WHERE kl.mess_id = ?
          ORDER BY datetime(COALESCE(kl.created_at, kl.timestamp, '1970-01-01')) ASC`,
    args: [messId]
  });
  console.log('\n--- ALL TRANSACTIONS RECORDED FOR 547 MESS ---');
  console.table(allTxs.rows);

  // 7. Check Customer.balance vs KhataLedger for both members
  for (const m of members.rows) {
    console.log(`\n======================================================`);
    console.log(`MEMBER AUDIT: ${m.name} (${m.customer_id})`);
    console.log(`Customer.balance column: BD ${m.balance}`);
    
    const allPersonalTxs = await client.execute({
      sql: `SELECT id, amount, type, reference, subledger_type, mess_id, created_at, running_balance
            FROM KhataLedger
            WHERE customerId = ?
            ORDER BY datetime(COALESCE(created_at, timestamp, '1970-01-01')) ASC`,
      args: [m.customer_id]
    });
    console.log(`Total ledger entries for ${m.name}: ${allPersonalTxs.rows.length}`);
    let sumPersonal = 0;
    let sumMess = 0;
    for (const tx of allPersonalTxs.rows) {
      const amt = Number(tx.amount || 0);
      if (tx.mess_id === messId || tx.subledger_type === 'MESS_SHARE') {
        sumMess += amt;
      } else {
        sumPersonal += amt;
      }
    }
    console.log(`Sum of Mess entries: BD ${sumMess.toFixed(3)}`);
    console.log(`Sum of Personal entries: BD ${sumPersonal.toFixed(3)}`);
    console.log(`Total Calculated Sum: BD ${(sumMess + sumPersonal).toFixed(3)}`);
    console.table(allPersonalTxs.rows);
  }
}

run().catch(console.error);
