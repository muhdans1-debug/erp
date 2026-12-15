import { createClient } from '@libsql/client';
import dotenv from 'dotenv';
dotenv.config({ path: 'pos-mvp/.env' });

const localClient = createClient({ url: 'file:pos-mvp/local.db' });
const cloudClient = createClient({
  url: process.env.TURSO_DATABASE_URL || 'file:pos-mvp/local.db',
  authToken: process.env.TURSO_AUTH_TOKEN
});

async function reconcileDb(client, name) {
  console.log(`🔧 Reconciling ${name}...`);
  try {
    await client.execute("PRAGMA busy_timeout = 10000;");
    await client.execute("PRAGMA journal_mode = WAL;");
  } catch {}

  // 1. Fix null created_at by backfilling from timestamp
  await client.execute(`
    UPDATE KhataLedger 
    SET created_at = COALESCE(timestamp, datetime('now')) 
    WHERE created_at IS NULL OR created_at = ''
  `);

  // 2. Fetch all customers with ledger entries
  const custRes = await client.execute("SELECT DISTINCT customerId FROM KhataLedger WHERE customerId IS NOT NULL");
  for (const row of custRes.rows) {
    const custId = row.customerId;
    const entriesRes = await client.execute({
      sql: `SELECT id, amount, type, subledger_type, reference, created_at, timestamp 
            FROM KhataLedger 
            WHERE customerId = ? 
            ORDER BY datetime(COALESCE(created_at, timestamp, '1970-01-01')) ASC, rowid ASC`,
      args: [custId]
    });

    let running = 0;
    const batchUpdates = [];
    for (const entry of entriesRes.rows) {
      const isDepositEntry = entry.subledger_type === 'DEPOSIT' || 
                             entry.subledger_type === 'DEPOSIT_DEFERRED' || 
                             entry.type === 'CARD_DEPOSIT' || 
                             entry.type === 'CARD_REFUND' || 
                             entry.type === 'CARD_DEPOSIT_REFUND' || 
                             entry.type === 'DEPOSIT_DEFERRED' ||
                             (entry.reference && entry.reference.toLowerCase().includes('card security deposit'));
      const amt = Number(entry.amount || 0);
      if (!isDepositEntry) {
        running += amt;
      }
      batchUpdates.push({
        sql: "UPDATE KhataLedger SET running_balance = ? WHERE id = ?",
        args: [Number(running.toFixed(3)), entry.id]
      });
    }

    const finalBalance = Number(running.toFixed(3));
    batchUpdates.push({
      sql: "UPDATE Customer SET balance = ? WHERE id = ?",
      args: [finalBalance, custId]
    });

    if (batchUpdates.length > 0) {
      await client.batch(batchUpdates);
    }
  }
  console.log(`✅ ${name} reconciled successfully!`);
}

async function main() {
  await reconcileDb(localClient, 'Local SQLite');
  if (process.env.TURSO_DATABASE_URL) {
    await reconcileDb(cloudClient, 'Turso Cloud');
  }
}

main().catch(console.error);
