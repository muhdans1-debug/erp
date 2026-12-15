import { createClient } from '@libsql/client';
import fs from 'fs';

const envContent = fs.readFileSync('.env', 'utf8');
let authToken = '', url = '';
for (const line of envContent.split('\n')) {
  if (line.startsWith('TURSO_AUTH_TOKEN=')) authToken = line.split('=')[1].trim().replace(/^['"]|['"]$/g, '');
  if (line.startsWith('TURSO_DATABASE_URL=')) url = line.split('=')[1].trim().replace(/^['"]|['"]$/g, '');
}
const client = createClient({ url, authToken });

async function run() {
  const messGroup = await client.execute({
    sql: `SELECT * FROM MessGroup WHERE group_name LIKE '%hak%' OR id = 'mess_mwzdsdtee54s'`
  });
  console.log('MESS GROUP:');
  console.table(messGroup.rows);

  const members = await client.execute({
    sql: `SELECT mm.*, c.name, c.balance, c.phone 
          FROM MessMember mm 
          JOIN Customer c ON mm.customer_id = c.id 
          WHERE mm.mess_id = 'mess_mwzdsdtee54s'`
  });
  console.log('MESS MEMBERS:');
  console.table(members.rows);

  const sales = await client.execute({
    sql: `SELECT id, invoiceNo, total, totalAmount, paymentType, status, customerId, createdAt 
          FROM Sale 
          WHERE customerId IN ('567b3a2f-5beb-4766-bf61-7d237efa830d', 'f8dd6c6f-fa2c-4734-b3d0-d2618639b92c') 
             OR id LIKE '%INV-1795875111700%' 
             OR invoiceNo LIKE '%1795875111700%'
          ORDER BY createdAt DESC LIMIT 20`
  });
  console.log('SALES:');
  console.log(JSON.stringify(sales.rows, null, 2));

  const allLedgers = await client.execute({
    sql: `SELECT id, customerId, amount, type, reference, running_balance, subledger_type, mess_id, created_at 
          FROM KhataLedger 
          WHERE customerId IN ('567b3a2f-5beb-4766-bf61-7d237efa830d', 'f8dd6c6f-fa2c-4734-b3d0-d2618639b92c') 
             OR mess_id = 'mess_mwzdsdtee54s'
          ORDER BY created_at ASC`
  });
  console.log('ALL LEDGERS FOR HAK CHAR YAAR:');
  for (const row of allLedgers.rows) {
    console.log(JSON.stringify(row));
  }
}

run().catch(console.error);
