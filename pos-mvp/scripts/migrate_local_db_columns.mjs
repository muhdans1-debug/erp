import { createClient } from '@libsql/client';

const db = createClient({ url: 'file:local.db' });

async function migrate() {
  try {
    await db.execute("ALTER TABLE KhataLedger ADD COLUMN subledger_type TEXT DEFAULT 'PERSONAL'");
    console.log('✅ Added subledger_type to local.db KhataLedger');
  } catch (e) {
    console.log('subledger_type note:', e.message);
  }

  try {
    await db.execute("ALTER TABLE KhataLedger ADD COLUMN storeId TEXT DEFAULT 'store_askar_01'");
    console.log('✅ Added storeId to local.db KhataLedger');
  } catch (e) {
    console.log('storeId note:', e.message);
  }

  const cols = await db.execute('PRAGMA table_info(KhataLedger)');
  console.log('KhataLedger columns:', cols.rows.map(c => c.name));
}

migrate().catch(console.error);
