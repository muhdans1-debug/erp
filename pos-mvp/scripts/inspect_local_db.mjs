import Database from 'better-sqlite3';
import path from 'path';

const dbPath = path.resolve('local.db');
console.log('Opening local DB at:', dbPath);
const db = new Database(dbPath);

const messId = 'mess_mwzdsdtee54s';
const muhammedId = '567b3a2f-5beb-4766-bf61-7d237efa830d';
const malikId = 'f8dd6c6f-fa2c-4734-b3d0-d2618639b92c';

console.log('--- Customers in local.db ---');
const custs = db.prepare('SELECT id, name, balance FROM Customer WHERE id IN (?, ?)').all(muhammedId, malikId);
console.table(custs);

console.log('--- KhataLedger in local.db ---');
const ledgers = db.prepare('SELECT id, customerId, amount, type, reference, running_balance, subledger_type FROM KhataLedger WHERE customerId IN (?, ?) OR mess_id = ? ORDER BY created_at ASC').all(muhammedId, malikId, messId);
console.table(ledgers);
