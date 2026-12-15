import { createClient } from '@libsql/client';
import fs from 'fs';

const envContent = fs.readFileSync('.env', 'utf8');
let authToken = '', url = '';
for (const line of envContent.split('\n')) {
  if (line.startsWith('TURSO_AUTH_TOKEN=')) authToken = line.split('=')[1].trim().replace(/^['"]|['"]$/g, '');
  if (line.startsWith('TURSO_DATABASE_URL=')) url = line.split('=')[1].trim().replace(/^['"]|['"]$/g, '');
}
const client = createClient({ url, authToken });

async function check() {
  const c1 = await client.execute({ 
    sql: 'SELECT * FROM KhataLedger WHERE customerId = ? ORDER BY created_at ASC', 
    args: ['567b3a2f-5beb-4766-bf61-7d237efa830d'] 
  });
  console.log('=== MUHAMMED KALEEM LEDGERS ===');
  console.table(c1.rows.map(r => ({ 
    id: r.id, 
    amount: r.amount, 
    type: r.type, 
    sub: r.subledger_type, 
    ref: r.reference, 
    created: r.created_at 
  })));

  const c2 = await client.execute({ 
    sql: 'SELECT * FROM KhataLedger WHERE customerId = ? ORDER BY created_at ASC', 
    args: ['f8dd6c6f-fa2c-4734-b3d0-d2618639b92c'] 
  });
  console.log('=== MALIK SALAMAN LEDGERS ===');
  console.table(c2.rows.map(r => ({ 
    id: r.id, 
    amount: r.amount, 
    type: r.type, 
    sub: r.subledger_type, 
    ref: r.reference, 
    created: r.created_at 
  })));

  const customers = await client.execute({
    sql: 'SELECT id, name, balance, card_deposit_amount, card_deposit_status FROM Customer WHERE id IN (?, ?)',
    args: ['567b3a2f-5beb-4766-bf61-7d237efa830d', 'f8dd6c6f-fa2c-4734-b3d0-d2618639b92c']
  });
  console.log('=== CUSTOMER RECORDS ===');
  console.table(customers.rows);
}

check().catch(console.error);
