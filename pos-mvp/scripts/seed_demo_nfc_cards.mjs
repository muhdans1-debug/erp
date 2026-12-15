import { createClient } from '@libsql/client';

const db = createClient({ url: 'file:pos-mvp/local.db' });

async function seed() {
  console.log('Seeding demo NFC cardholders with 3-tier debt aging...');

  const now = Date.now();
  const dayMs = 86400000;

  const demoCustomers = [
    {
      id: 'demo-cust-current-01',
      name: 'Salman Al-Khalifa',
      phone: '+97339001122',
      cardUid: 'CARD-CURRENT-01',
      creditLimit: 50.0,
      balance: 8.500,
      ageDays: 10,
      reference: 'INV-CUR-1001'
    },
    {
      id: 'demo-cust-warning-01',
      name: 'Deepak Sharma',
      phone: '+97338002233',
      cardUid: 'CARD-WARNING-01',
      creditLimit: 40.0,
      balance: 18.250,
      ageDays: 45,
      reference: 'INV-WARN-2001'
    },
    {
      id: 'demo-cust-delinquent-01',
      name: 'Tariq Mansoor',
      phone: '+97337003344',
      cardUid: 'CARD-DELINQUENT-01',
      creditLimit: 30.0,
      balance: 32.750,
      ageDays: 75,
      reference: 'INV-DELINQ-3001'
    }
  ];

  for (const c of demoCustomers) {
    const invDateIso = new Date(now - c.ageDays * dayMs).toISOString();

    // 1. Upsert Customer
    await db.execute({
      sql: `INSERT OR REPLACE INTO Customer 
            (id, tenantId, name, phone, cardUid, nfcCardId, credit_limit, balance, is_active, createdAt, updatedAt)
            VALUES (?, 'tenant_askar_01', ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      args: [c.id, c.name, c.phone, c.cardUid, c.cardUid, c.creditLimit, c.balance, invDateIso, invDateIso]
    });

    // 2. Clear old demo ledger for clean test
    await db.execute({
      sql: 'DELETE FROM KhataLedger WHERE customerId = ?',
      args: [c.id]
    });

    // 3. Insert Invoice Charge with exact timestamp
    const txId = `tx_${c.id}_charge`;
    await db.execute({
      sql: `INSERT INTO KhataLedger 
            (id, tenantId, customerId, type, amount, reference, subledger_type, timestamp, created_at, running_balance)
            VALUES (?, 'tenant_askar_01', ?, 'CHARGE', ?, ?, 'PERSONAL', ?, ?, ?)`,
      args: [txId, c.id, c.balance, c.reference, invDateIso, invDateIso, c.balance]
    });

    console.log(`✅ Seeded ${c.name} [${c.cardUid}]: ${c.balance.toFixed(3)} BHD (${c.ageDays} days old)`);
  }

  console.log('Seeding complete!');
}

seed().catch(console.error);
