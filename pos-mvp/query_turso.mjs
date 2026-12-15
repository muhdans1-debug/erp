import { createClient } from '@libsql/client';

const url = 'libsql://askar-pos-primary-muhdans1.aws-ap-south-1.turso.io';
const authToken = 'eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCJ9.eyJhIjoicnciLCJpYXQiOjE3OTM5MDgyNDAsImlkIjoiMDFhMTg0YjgtMjIwMS03YzJhLThlY2EtZDVkNDcyZjkxZGRlIiwia2lkIjoiQ0cxaFB3c3d5VWgwUlE5dzNZRDZRRmxuYk9rWUNCYklfVWJkSEhXS1hNNCIsInJpZCI6Ijk3MzEwYzA5LTMxYjUtNDNkNi1hY2ViLWNmYWY1MTIzZDRkNSJ9.U5P8GYK31KnUbgtrdvNKwau-ARB17g-Zk3PFBkz_Olu3DV5QQaFFTwbylLPV_LZMDwzwwJr-2lOelcD3IWyjAg';

const client = createClient({ url, authToken });

async function run() {
  const esa = await client.execute("SELECT * FROM Customer WHERE LOWER(name) LIKE '%esa%'");
  console.log('ESA IN TURSO:');
  console.log(JSON.stringify(esa.rows, null, 2));

  const cols = await client.execute('PRAGMA table_info(Customer)');
  console.log('CUSTOMER COLUMNS IN TURSO:', cols.rows.map(r => r.name));

  const ledgers = await client.execute("SELECT * FROM KhataLedger WHERE customerId = 'd71e71a5-de45-46b8-884b-da94b4e9d0e4'");
  console.log('LEDGERS FOR ESA:', ledgers.rows);
}

run().catch(console.error);
