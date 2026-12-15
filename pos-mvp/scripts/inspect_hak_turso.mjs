import { createClient } from '@libsql/client';

const url = 'libsql://askar-pos-primary-muhdans1.aws-ap-south-1.turso.io';
const authToken = 'eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCJ9.eyJhIjoicnciLCJpYXQiOjE3OTM5MDgyNDAsImlkIjoiMDFhMTg0YjgtMjIwMS03YzJhLThlY2EtZDVkNDcyZjkxZGRlIiwia2lkIjoiQ0cxaFB3c3d5VWgwUlE5dzNZRDZRRmxuYk9rWUNCYklfVWJkSEhXS1hNNCIsInJpZCI6Ijk3MzEwYzA5LTMxYjUtNDNkNi1hY2ViLWNmYWY1MTIzZDRkNSJ9.U5P8GYK31KnUbgtrdvNKwau-ARB17g-Zk3PFBkz_Olu3DV5QQaFFTwbylLPV_LZMDwzwwJr-2lOelcD3IWyjAg';

const client = createClient({ url, authToken });

async function run() {
  const messId = 'mess_mwzdsdtee54s';
  const res = await client.execute({
    sql: `SELECT id, customerId, amount, type, reference, running_balance, subledger_type, mess_id, created_at 
          FROM KhataLedger 
          WHERE mess_id = ? OR LOWER(reference) LIKE '%hak%' 
          ORDER BY created_at ASC`,
    args: [messId]
  });
  console.log('ALL ROWS FOR HAK CHAR YAAR:');
  console.table(res.rows);

  const custs = await client.execute({
    sql: `SELECT id, name, balance FROM Customer WHERE id IN ('567b3a2f-5beb-4766-bf61-7d237efa830d', 'f8dd6c6f-fa2c-4734-b3d0-d2618639b92c')`
  });
  console.log('\nCUSTOMERS TABLE:');
  console.table(custs.rows);
}
run().catch(console.error);
