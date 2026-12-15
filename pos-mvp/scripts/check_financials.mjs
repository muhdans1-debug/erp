import { createClient } from '@libsql/client';
import dotenv from 'dotenv';
dotenv.config({ path: 'pos-mvp/.env' });

const localClient = createClient({ url: 'file:pos-mvp/local.db' });
const cloudClient = createClient({
  url: process.env.TURSO_DATABASE_URL || 'file:pos-mvp/local.db',
  authToken: process.env.TURSO_AUTH_TOKEN
});

async function main() {
  console.log('=== LOCAL DB PAYMENTS ===');
  const localPays = await localClient.execute("SELECT * FROM KhataLedger WHERE type = 'PAYMENT' OR amount < 0");
  console.table(localPays.rows);

  console.log('=== CLOUD TURSO PAYMENTS ===');
  const cloudPays = await cloudClient.execute("SELECT * FROM KhataLedger WHERE type = 'PAYMENT' OR amount < 0");
  console.table(cloudPays.rows);

  console.log('=== ALL LOCAL LEDGER FOR ALI ===');
  const aliLocal = await localClient.execute("SELECT id, amount, type, reference, running_balance, mess_id, created_at FROM KhataLedger WHERE customerId = '5cf1457d-0e45-4feb-846e-8ece192aa954'");
  console.table(aliLocal.rows);

  console.log('=== ALL CLOUD LEDGER FOR ALI ===');
  const aliCloud = await cloudClient.execute("SELECT id, amount, type, reference, running_balance, mess_id, created_at FROM KhataLedger WHERE customerId = '5cf1457d-0e45-4feb-846e-8ece192aa954'");
  console.table(aliCloud.rows);
}

main().catch(console.error);
