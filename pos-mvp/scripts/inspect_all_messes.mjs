import Database from 'better-sqlite3';
import path from 'path';

const dbPath = path.resolve('./pos-mvp/pos.db');
const db = new Database(dbPath);

console.log('=== ALL MESS GROUPS ===');
const groups = db.prepare('SELECT * FROM MessGroups').all();
console.log(groups);

console.log('\n=== ALL MEMBERS WITH ACTIVE STATUS & BALANCES ===');
const members = db.prepare(`
  SELECT m.mess_id, g.name AS group_name, m.customer_id, c.name AS customer_name, m.is_active, c.balance,
         (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = m.customer_id AND subledger_type = 'MESS_SHARE') AS mess_ledger_share,
         (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = m.customer_id AND (subledger_type = 'PERSONAL' OR subledger_type IS NULL)) AS personal_ledger_share
  FROM MessMembers m
  JOIN MessGroups g ON m.mess_id = g.id
  JOIN Customers c ON m.customer_id = c.id
  ORDER BY m.mess_id, m.customer_id
`).all();
console.table(members);
