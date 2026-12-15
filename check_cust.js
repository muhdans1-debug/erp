const { createClient } = require('@libsql/client');
require('dotenv').config({ path: './pos-mvp/.env' });

const client = createClient({
  url: process.env.TURSO_DATABASE_URL || 'file:./pos-mvp/data/pos.db',
  authToken: process.env.TURSO_AUTH_TOKEN
});

async function checkCustomers() {
  const res = await client.execute("SELECT id, name, phone, balance FROM Customer WHERE phone IS NOT NULL AND TRIM(phone) != '' LIMIT 15");
  console.log('Sample Customers with Phone:');
  console.log(JSON.stringify(res.rows, null, 2));

  const total = await client.execute("SELECT COUNT(*) as cnt FROM Customer WHERE phone IS NOT NULL AND TRIM(phone) != ''");
  console.log('Total customers with phone:', total.rows[0].cnt);
}
checkCustomers();
