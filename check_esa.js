const Database = require('better-sqlite3');
const path = require('path');

const dbPath = path.join(__dirname, 'pos-mvp', 'local.db');
const db = new Database(dbPath);

console.log('--- TABLES ---');
const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
console.log(tables.map(t => t.name));

console.log('--- CUSTOMERS LIKE ESA ---');
try {
  const custs = db.prepare("SELECT * FROM customers WHERE LOWER(name) LIKE '%esa%' OR LOWER(name) LIKE '%essa%'").all();
  console.log(JSON.stringify(custs, null, 2));

  if (custs.length > 0) {
    const custId = custs[0].id;
    console.log('--- KHATA TRANSACTIONS FOR CUSTOMER ---', custId);
    try {
      const txs = db.prepare("SELECT * FROM khata_transactions WHERE customer_id = ?").all(custId);
      console.log(JSON.stringify(txs, null, 2));
    } catch (e) {
      console.log('Error fetching khata_transactions:', e.message);
    }
  }
} catch (e) {
  console.log('Error query customers:', e.message);
}

console.log('--- CUSTOMERS TABLE COLS ---');
try {
  const cols = db.prepare("PRAGMA table_info(customers)").all();
  console.log(cols.map(c => `${c.name} (${c.type})`));
} catch (e) {
  console.log(e.message);
}
