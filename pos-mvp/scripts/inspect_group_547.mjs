import { createClient } from '@libsql/client';
import fs from 'fs';
import path from 'path';

const envPath = fs.existsSync('.env') ? '.env' : fs.existsSync('pos-mvp/.env') ? 'pos-mvp/.env' : path.resolve('../.env');
const envContent = fs.readFileSync(envPath, 'utf8');
let authToken = '';
let url = 'libsql://askar-pos-primary-muhdans1.aws-ap-south-1.turso.io';
for (const line of envContent.split('\n')) {
  if (line.startsWith('TURSO_AUTH_TOKEN=')) {
    authToken = line.split('=')[1].trim().replace(/^['"]|['"]$/g, '');
  }
  if (line.startsWith('TURSO_DATABASE_URL=')) {
    url = line.split('=')[1].trim().replace(/^['"]|['"]$/g, '');
  }
}

const client = createClient({ url, authToken });

async function run() {
  console.log('=== 1. SEARCH FOR "547" IN TURSO ===');
  
  // Check MessGroups
  try {
    const mg = await client.execute("SELECT * FROM MessGroups WHERE id LIKE '%547%' OR name LIKE '%547%'");
    console.log('MessGroups matching 547:');
    console.table(mg.rows);
  } catch (e) {
    console.log('MessGroups 547 err:', e.message);
  }

  // All MessGroups
  try {
    const allMg = await client.execute("SELECT * FROM MessGroups");
    console.log('\nAll MessGroups in Turso:');
    console.table(allMg.rows);
  } catch (e) {
    console.log('All MessGroups err:', e.message);
  }

  // Check Customers matching 547 or mess
  try {
    const cust = await client.execute("SELECT id, name, phone, balance, mess_id, subledger_type FROM Customers WHERE id LIKE '%547%' OR name LIKE '%547%' OR phone LIKE '%547%' OR mess_id LIKE '%547%'");
    console.log('\nCustomers matching 547:');
    console.table(cust.rows);
  } catch (e) {
    console.log('Customers 547 err:', e.message);
  }

  // All MessMembers
  try {
    const mm = await client.execute(`
      SELECT m.mess_id, g.name AS group_name, m.customer_id, c.name AS customer_name, c.phone, m.is_active, c.balance
      FROM MessMembers m
      JOIN MessGroups g ON m.mess_id = g.id
      JOIN Customers c ON m.customer_id = c.id
      ORDER BY m.mess_id, m.customer_id
    `);
    console.log('\nAll MessMembers in Turso:');
    console.table(mm.rows);
  } catch (e) {
    console.log('MessMembers err:', e.message);
  }

  // Check Invoices or Ledger for 547
  try {
    const ledger547 = await client.execute("SELECT * FROM KhataLedger WHERE id LIKE '%547%' OR customerId LIKE '%547%' OR description LIKE '%547%' LIMIT 20");
    console.log('\nKhataLedger matching 547:', ledger547.rows);
  } catch (e) {
    console.log('KhataLedger 547 err:', e.message);
  }
}

run().catch(console.error);
