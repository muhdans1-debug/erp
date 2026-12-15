import { createClient } from '@libsql/client';

const url = process.env.TURSO_DATABASE_URL || 'libsql://askar-pos-primary-muhdans1.aws-ap-south-1.turso.io';
const authToken = process.env.TURSO_AUTH_TOKEN || 'eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCJ9.eyJhIjoicnciLCJpYXQiOjE3OTM5MDgyNDAsImlkIjoiMDFhMTg0YjgtMjIwMS03YzJhLThlY2EtZDVkNDcyZjkxZGRlIiwia2lkIjoiQ0cxaFB3c3d5VWgwUlE5dzNZRDZRRmxuYk9rWUNCYklfVWJkSEhXS1hNNCIsInJpZCI6Ijk3MzEwYzA5LTMxYjUtNDNkNi1hY2ViLWNmYWY1MTIzZDRkNSJ9.U5P8GYK31KnUbgtrdvNKwau-ARB17g-Zk3PFBkz_Olu3DV5QQaFFTwbylLPV_LZMDwzwwJr-2lOelcD3IWyjAg';

const client = createClient({ url, authToken });

async function applyDepositToEsa() {
  console.log('🔍 Locating Customer Esa in Turso Cloud...');
  const res = await client.execute("SELECT id, name, balance FROM Customer WHERE LOWER(name) LIKE '%esa%' LIMIT 1");
  if (!res.rows || res.rows.length === 0) {
    console.error('❌ Customer Esa not found!');
    process.exit(1);
  }

  const esa = res.rows[0];
  console.log('👤 Found Customer:', esa);

  const receiptNo = `DEP-${Date.now().toString().slice(-6)}`;
  const now = new Date().toISOString();
  const depAmount = 3.000;
  const newBal = Number(esa.balance || 0) + depAmount;

  console.log(`💳 Charging BD ${depAmount.toFixed(3)} deposit in credit to ${esa.name}...`);
  const ledgerId = `DEP-${Date.now()}-esa`;

  await client.batch([
    {
      sql: `UPDATE Customer SET card_deposit_amount = ?, card_deposit_status = 'IN_CREDIT', 
            card_deposit_receipt_no = ?, card_deposit_date = ?, balance = ?, updatedAt = CURRENT_TIMESTAMP 
            WHERE id = ?`,
      args: [depAmount, receiptNo, now, newBal, esa.id]
    },
    {
      sql: `INSERT OR REPLACE INTO KhataLedger (id, tenantId, customerId, amount, type, running_balance, reference, syncStatus, timestamp, created_at, subledger_type)
            VALUES (?, 'tenant_askar_01', ?, ?, 'CHARGE', ?, ?, 'SYNCED', ?, ?, 'DEPOSIT_DEFERRED')`,
      args: [ledgerId, esa.id, depAmount, newBal, `Physical Card Security Deposit (${receiptNo}) - Charged to Credit Tab`, now, now]
    }
  ], 'write');

  console.log('✅ Applied successfully!');
  const check = await client.execute({
    sql: "SELECT id, name, balance, card_deposit_amount, card_deposit_status, card_deposit_receipt_no FROM Customer WHERE id = ?",
    args: [esa.id]
  });
  console.log('📊 Verified Updated Record in Cloud:');
  console.log(JSON.stringify(check.rows[0], null, 2));
}

applyDepositToEsa().catch(e => {
  console.error('Error applying deposit to Esa:', e);
  process.exit(1);
});
