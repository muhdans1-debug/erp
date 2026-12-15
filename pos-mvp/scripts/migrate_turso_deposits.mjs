import { createClient } from '@libsql/client';

const url = process.env.TURSO_DATABASE_URL || 'libsql://askar-pos-primary-muhdans1.aws-ap-south-1.turso.io';
const authToken = process.env.TURSO_AUTH_TOKEN || 'eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCJ9.eyJhIjoicnciLCJpYXQiOjE3OTM5MDgyNDAsImlkIjoiMDFhMTg0YjgtMjIwMS03YzJhLThlY2EtZDVkNDcyZjkxZGRlIiwia2lkIjoiQ0cxaFB3c3d5VWgwUlE5dzNZRDZRRmxuYk9rWUNCYklfVWJkSEhXS1hNNCIsInJpZCI6Ijk3MzEwYzA5LTMxYjUtNDNkNi1hY2ViLWNmYWY1MTIzZDRkNSJ9.U5P8GYK31KnUbgtrdvNKwau-ARB17g-Zk3PFBkz_Olu3DV5QQaFFTwbylLPV_LZMDwzwwJr-2lOelcD3IWyjAg';

const client = createClient({ url, authToken });

async function migrate() {
  console.log('🔄 Checking Turso Cloud Customer table schema...');
  const cols = await client.execute('PRAGMA table_info(Customer)');
  const colNames = new Set(cols.rows.map(r => r.name));
  console.log('Existing columns in Turso Customer:', Array.from(colNames));

  const required = [
    { name: 'card_deposit_amount', sql: 'ALTER TABLE Customer ADD COLUMN card_deposit_amount REAL DEFAULT 0.0' },
    { name: 'card_deposit_status', sql: 'ALTER TABLE Customer ADD COLUMN card_deposit_status TEXT DEFAULT "NONE"' },
    { name: 'card_deposit_receipt_no', sql: 'ALTER TABLE Customer ADD COLUMN card_deposit_receipt_no TEXT' },
    { name: 'card_deposit_date', sql: 'ALTER TABLE Customer ADD COLUMN card_deposit_date TEXT' },
    { name: 'card_type', sql: 'ALTER TABLE Customer ADD COLUMN card_type TEXT DEFAULT "PHYSICAL_NFC"' }
  ];

  for (const col of required) {
    if (!colNames.has(col.name)) {
      console.log(`➕ Adding missing column ${col.name} to Turso...`);
      await client.execute(col.sql);
      console.log(`✅ Added ${col.name}`);
    } else {
      console.log(`✅ Column ${col.name} already exists.`);
    }
  }

  // Also check local.db
  console.log('🎉 Turso Cloud Customer schema migration complete.');
}

migrate().catch(e => {
  console.error('Migration error:', e);
  process.exit(1);
});
