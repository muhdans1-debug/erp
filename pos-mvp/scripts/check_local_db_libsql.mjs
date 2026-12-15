import { createClient } from '@libsql/client';

const client = createClient({ url: 'file:local.db' });

async function checkLocal() {
  const messId = 'mess_mwzdsdtee54s';
  const muhammedId = '567b3a2f-5beb-4766-bf61-7d237efa830d';
  const malikId = 'f8dd6c6f-fa2c-4734-b3d0-d2618639b92c';

  console.log('--- local.db Customers ---');
  const custs = await client.execute({
    sql: 'SELECT id, name, balance FROM Customer WHERE id IN (?, ?)',
    args: [muhammedId, malikId]
  });
  console.table(custs.rows);

  console.log('--- local.db KhataLedger ---');
  const ledgers = await client.execute({
    sql: 'SELECT id, customerId, amount, type, reference, running_balance, subledger_type FROM KhataLedger WHERE customerId IN (?, ?) OR mess_id = ? ORDER BY created_at ASC',
    args: [muhammedId, malikId, messId]
  });
  console.table(ledgers.rows);
}

checkLocal().catch(console.error);
