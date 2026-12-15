import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import bcrypt from 'bcrypt';
import Fastify from 'fastify';
import {
  calcExpectedDrawerCash,
  calcDrawerVariance,
  toFils,
  fromFils
} from '../../utils/posMath.js';
import { getRegionalIsoString } from '../../utils/time.js';

if (typeof BigInt !== 'undefined' && !(BigInt.prototype).toJSON) {
  BigInt.prototype.toJSON = function () { return Number(this); };
}

// Isolated OS temp directory & disabled cloud/WhatsApp env so real local.db / Turso / Store #1 are never touched
const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'askar_parity_'));

process.env.ASKAR_DATA_PATH = sandboxDir;
process.env.TURSO_DATABASE_URL = 'disabled';
process.env.TURSO_AUTH_TOKEN = 'disabled';
process.env.DISABLE_TURSO_CLOUD = 'true';
process.env.ENABLE_TURSO_REPLICA = 'false';
process.env.WHATSAPP_TOKEN = 'disabled';
process.env.WHATSAPP_PHONE_NUMBER_ID = '';
process.env.OWNER_WHATSAPP_PHONE = '';
process.env.NODE_ENV = 'test';

const { default: shiftRoutes } = await import('../../routes/shifts.js');
const { default: khataRoutes } = await import('../../routes/khata.js');
const { default: salesRoutes } = await import('../../routes/sales.js');
const { db } = await import('../../db.js');

// Ensure db.js .env loader cannot re-enable Meta WhatsApp or Cloud endpoints during offline tests
process.env.WHATSAPP_TOKEN = 'disabled';
process.env.WHATSAPP_PHONE_NUMBER_ID = '';
process.env.OWNER_WHATSAPP_PHONE = '';

// libsql's ConnectionPool opens multiple SQLite connections where secondary connections
// default to busy_timeout=0; retry transient SQLITE_BUSY across concurrent background hooks.
const rawDbExecute = db.execute.bind(db);
db.execute = async (...args) => {
  for (let attempt = 0; attempt < 15; attempt++) {
    try {
      return await rawDbExecute(...args);
    } catch (err) {
      if (err?.code === 'SQLITE_BUSY' && attempt < 14) {
        await new Promise((r) => setTimeout(r, 30));
        continue;
      }
      throw err;
    }
  }
};

async function seedSchemaAndFixtures() {
  await db.execute('PRAGMA busy_timeout = 10000');
  await db.execute('PRAGMA journal_mode = WAL');
  await db.execute(`CREATE TABLE IF NOT EXISTS Employee (
    id TEXT PRIMARY KEY, tenantId TEXT, name TEXT, pin_code TEXT, role TEXT, is_active INTEGER DEFAULT 1
  )`);
  await db.execute(`CREATE TABLE IF NOT EXISTS MessGroup (
    id TEXT PRIMARY KEY, tenantId TEXT, group_name TEXT, createdAt TEXT
  )`);
  await db.execute(`CREATE TABLE IF NOT EXISTS MessMember (
    id TEXT PRIMARY KEY, tenantId TEXT, mess_id TEXT, customer_id TEXT, role TEXT, is_active INTEGER DEFAULT 1, joined_at TEXT
  )`);
  await db.execute(`CREATE TABLE IF NOT EXISTS NfcCard (
    tag_id TEXT PRIMARY KEY, card_type TEXT, customer_id TEXT, mess_id TEXT, createdAt TEXT
  )`);
  await db.execute(`CREATE TABLE IF NOT EXISTS Customer (
    id TEXT PRIMARY KEY, tenantId TEXT, name TEXT, phone TEXT, cpr TEXT, batchNo TEXT, description TEXT,
    balance REAL DEFAULT 0, credit_limit REAL DEFAULT 30, nfcCardId TEXT, nfc_card_id TEXT, cardUid TEXT,
    mess_id TEXT, is_active INTEGER DEFAULT 1, isActive INTEGER DEFAULT 1,
    card_deposit_amount REAL DEFAULT 0, card_deposit_status TEXT DEFAULT 'NONE',
    card_deposit_receipt_no TEXT, card_deposit_date TEXT, card_type TEXT DEFAULT 'PHYSICAL_NFC',
    payday_day_of_month INTEGER DEFAULT 28, cash_advance_balance REAL DEFAULT 0,
    last_pre_payday_whatsapp_date TEXT, createdAt TEXT, updatedAt TEXT
  )`);
  await db.execute(`CREATE TABLE IF NOT EXISTS KhataLedger (
    id TEXT PRIMARY KEY, tenantId TEXT, storeId TEXT, customerId TEXT, amount REAL, type TEXT,
    reference TEXT, running_balance REAL, syncStatus TEXT, timestamp TEXT, created_at TEXT,
    mess_id TEXT, sale_id TEXT, group_total REAL, member_count INTEGER, subledger_type TEXT, notes TEXT
  )`);

  const mgrHash = await bcrypt.hash('9999', 4);
  await db.execute({
    sql: `INSERT OR REPLACE INTO Employee (id, tenantId, name, pin_code, role, is_active) VALUES (?, 'tenant_askar_01', 'Test Manager', ?, 'MANAGER', 1)`,
    args: ['emp_mgr_test', mgrHash]
  });

  await db.execute({
    sql: `INSERT OR REPLACE INTO MessGroup (id, tenantId, group_name, createdAt) VALUES ('mess_test_01', 'tenant_askar_01', 'TEST MESS', '2026-12-01T00:00:00Z')`,
    args: []
  });

  // Seed Shift, ShiftSession, Expense, StockMovement, InvoiceSequence, Sale, SaleItem, Product, Outbox, Refund, Snapshot
  await db.execute(`CREATE TABLE IF NOT EXISTS Shift (
    id TEXT PRIMARY KEY, tenantId TEXT DEFAULT 'tenant_1', storeId TEXT, terminalId TEXT DEFAULT 'R01',
    cashierName TEXT NOT NULL, employeeId TEXT, openingCash REAL NOT NULL DEFAULT 50.0,
    status TEXT NOT NULL DEFAULT 'OPEN', openedAt TEXT, closedAt TEXT, closingCash REAL, notes TEXT
  )`);
  await db.execute(`CREATE TABLE IF NOT EXISTS ShiftSession (
    id TEXT PRIMARY KEY, tenantId TEXT DEFAULT 'tenant_1', employee_id TEXT NOT NULL,
    opened_at TEXT, closed_at TEXT, starting_cash REAL NOT NULL DEFAULT 0.0,
    expected_cash REAL, actual_cash REAL, variance REAL, denominations TEXT, notes TEXT,
    status TEXT NOT NULL DEFAULT 'OPEN'
  )`);
  await db.execute(`CREATE TABLE IF NOT EXISTS Expense (
    id TEXT PRIMARY KEY, tenantId TEXT DEFAULT 'tenant_1', type TEXT NOT NULL, category TEXT NOT NULL,
    amount REAL NOT NULL, vatPaid REAL NOT NULL DEFAULT 0.0, description TEXT,
    recordedBy TEXT NOT NULL DEFAULT 'Admin', receiptPhotoUrl TEXT, createdAt TEXT
  )`);
  await db.execute(`CREATE TABLE IF NOT EXISTS InvoiceSequence (
    name TEXT PRIMARY KEY, current_seq INTEGER NOT NULL DEFAULT 4999
  )`);
  await db.execute(`INSERT OR IGNORE INTO InvoiceSequence (name, current_seq) VALUES ('default', 4999)`);
  await db.execute(`CREATE TABLE IF NOT EXISTS StoreSetting (
    key TEXT PRIMARY KEY, value TEXT, updatedAt TEXT
  )`);
  await db.execute(`CREATE TABLE IF NOT EXISTS Sale (
    id TEXT PRIMARY KEY, tenantId TEXT, storeId TEXT, terminalId TEXT, invoiceNo TEXT, invoiceSeq INTEGER,
    paymentType TEXT, paymentMethod TEXT, status TEXT, subtotal REAL, totalVat REAL, vatTotal REAL,
    total REAL, totalAmount REAL, customerId TEXT, shiftId TEXT, employeeId TEXT, cashierName TEXT,
    syncStatus TEXT, createdAt TEXT, updatedAt TEXT
  )`);
  await db.execute(`CREATE TABLE IF NOT EXISTS SaleItem (
    id TEXT PRIMARY KEY, tenantId TEXT DEFAULT 'tenant_1', saleId TEXT, productId TEXT, productName TEXT,
    quantity REAL, unitPrice REAL, totalPrice REAL, priceAtSale REAL DEFAULT 0, costAtSale REAL DEFAULT 0,
    vatRateAtSale REAL DEFAULT 10.0, vatAmount REAL DEFAULT 0, total_price REAL DEFAULT 0
  )`);
  await db.execute(`CREATE TABLE IF NOT EXISTS Product (
    id TEXT PRIMARY KEY, tenantId TEXT DEFAULT 'tenant_1', name TEXT, barcode TEXT,
    purchasePrice REAL DEFAULT 0, unitCost REAL DEFAULT 0, sellingPrice REAL DEFAULT 0,
    stockQuantity REAL DEFAULT 0, minThreshold INTEGER DEFAULT 20, maxThreshold INTEGER DEFAULT 100,
    taxRate REAL DEFAULT 0.10, vatRate REAL DEFAULT 10.0,
    category TEXT DEFAULT 'GROCERY', is_weighed_item INTEGER DEFAULT 0, updatedAt TEXT
  )`);
  await db.execute(`CREATE TABLE IF NOT EXISTS StockMovement (
    id TEXT PRIMARY KEY, tenantId TEXT NOT NULL DEFAULT 'tenant_1', storeId TEXT,
    productId TEXT NOT NULL, deltaQty REAL NOT NULL, balanceBefore REAL NOT NULL,
    balanceAfter REAL NOT NULL, reasonCode TEXT NOT NULL, refType TEXT, refId TEXT,
    actorId TEXT, terminalId TEXT DEFAULT 'R01', createdAt TEXT
  )`);
  await db.execute(`CREATE TABLE IF NOT EXISTS OutboxEvent (
    id TEXT PRIMARY KEY, topic TEXT, eventType TEXT, entityId TEXT, payload TEXT, status TEXT, createdAt TEXT
  )`);
  await db.execute(`CREATE TABLE IF NOT EXISTS Refund (
    id TEXT PRIMARY KEY, tenantId TEXT, saleId TEXT, invoiceNo TEXT, creditNoteNo TEXT,
    refundedAmount REAL, reason TEXT, destination TEXT, itemsJson TEXT, processedBy TEXT,
    syncStatus TEXT, createdAt TEXT, updatedAt TEXT
  )`);
  await db.execute(`CREATE TABLE IF NOT EXISTS SystemMutationSnapshot (
    id TEXT PRIMARY KEY, snapshotId TEXT, entityType TEXT, entityId TEXT, mutationType TEXT,
    beforeState TEXT, afterState TEXT, authorPin TEXT, notes TEXT, isReverted INTEGER DEFAULT 0, createdAt TEXT
  )`);
  await db.execute(`CREATE TABLE IF NOT EXISTS DisbandedMessGroup (
    id TEXT PRIMARY KEY, group_name TEXT, tenantId TEXT DEFAULT 'tenant_askar_01', disbandedAt TEXT
  )`);
  await db.execute(`CREATE TABLE IF NOT EXISTS PostTenderVoidAlert (
    id TEXT PRIMARY KEY, saleId TEXT, invoiceNo TEXT, totalAmount REAL, paymentType TEXT,
    cashierId TEXT, cashierName TEXT, saleCreatedAt TEXT, voidedAt TEXT,
    timeDeltaSeconds INTEGER, reason TEXT, status TEXT DEFAULT 'FLAGGED'
  )`);
  await db.execute(`CREATE TABLE IF NOT EXISTS OwnerReportLog (
    id TEXT PRIMARY KEY, reportType TEXT, periodKey TEXT, recipientPhone TEXT, status TEXT,
    triggerSource TEXT, messageId TEXT, messagePreview TEXT, errorMessage TEXT, sentAt TEXT
  )`);
  await db.execute(`CREATE TABLE IF NOT EXISTS CustomerNotification (
    id TEXT PRIMARY KEY, eventId TEXT UNIQUE, customerId TEXT, txType TEXT, channel TEXT,
    amount REAL, newBalance REAL, title TEXT, body TEXT, titleAr TEXT, bodyAr TEXT,
    deepLink TEXT, metadataJson TEXT, deliveryStatus TEXT, sentCount INTEGER, isRead INTEGER,
    createdAt TEXT, sentAt TEXT
  )`);
  await db.execute(`INSERT OR REPLACE INTO Customer (id, tenantId, name, phone, balance, credit_limit, mess_id, is_active, card_deposit_amount, card_deposit_status)
    VALUES ('cust_parity_2', 'tenant_askar_01', 'Synthetic Mess Mate', '+97339000002', 5.000, 30, 'mess_test_01', 1, 0, 'NONE')`);
  await db.execute(`INSERT OR REPLACE INTO MessMember (id, tenantId, mess_id, customer_id, role, is_active) VALUES ('mm_2', 'tenant_askar_01', 'mess_test_01', 'cust_parity_2', 'MEMBER', 1)`);
  await db.execute(`INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, syncStatus, timestamp, created_at, mess_id, subledger_type)
    VALUES ('tx_m2_base', 'tenant_askar_01', 'cust_parity_2', 5.000, 'OPENING_BALANCE', 'Base Mess Share', 'SYNCED', '2026-12-01T11:00:00Z', '2026-12-01T11:00:00Z', 'mess_test_01', 'MESS_SHARE')`);

  // Synthetic Malik-like dual-wallet customer: Personal 0.850 + Mess 7.746 + No initial deposit
  await db.execute({
    sql: `INSERT OR REPLACE INTO Customer (id, tenantId, name, phone, balance, credit_limit, mess_id, is_active, card_deposit_amount, card_deposit_status)
          VALUES ('cust_parity_1', 'tenant_askar_01', 'Synthetic Parity Tester', '+97339000001', 8.596, 30, 'mess_test_01', 1, 0, 'NONE')`,
    args: []
  });
  await db.execute({
    sql: `INSERT OR REPLACE INTO MessMember (id, tenantId, mess_id, customer_id, role, is_active) VALUES ('mm_1', 'tenant_askar_01', 'mess_test_01', 'cust_parity_1', 'MEMBER', 1)`,
    args: []
  });
  await db.execute({
    sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, syncStatus, timestamp, created_at, mess_id, subledger_type)
          VALUES ('tx_p1', 'tenant_askar_01', 'cust_parity_1', 0.850, 'CHARGE', 'Personal Tea', 'SYNCED', '2026-12-01T10:00:00Z', '2026-12-01T10:00:00Z', NULL, 'PERSONAL')`,
    args: []
  });
  await db.execute({
    sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, syncStatus, timestamp, created_at, mess_id, subledger_type)
          VALUES ('tx_m1', 'tenant_askar_01', 'cust_parity_1', 7.746, 'CHARGE', 'Mess Rice', 'SYNCED', '2026-12-01T11:00:00Z', '2026-12-01T11:00:00Z', 'mess_test_01', 'MESS')`,
    args: []
  });
}

await seedSchemaAndFixtures();

const fastify = Fastify({ logger: false });
await fastify.register(shiftRoutes);
await fastify.register(khataRoutes);
await fastify.register(salesRoutes);
await fastify.ready();

try {
  // 1. Charge BD 3.000 deposit to credit -> status IN_CREDIT, Customer.balance = 11.596, grocery balance = 8.596
  const chargeRes = await fastify.inject({
    method: 'POST',
    url: '/api/customers/cust_parity_1/update',
    headers: { 'x-pos-client': 'store-pos' },
    payload: { depositAction: 'CHARGE_CREDIT', depositAmount: 3.0, receiptNo: 'DEP-TEST-01' }
  });
  assert.equal(chargeRes.statusCode, 200, `CHARGE_CREDIT status: ${chargeRes.body}`);
  const chargeBody = chargeRes.json();
  assert.equal(chargeBody.customer.card_deposit_status, 'IN_CREDIT');
  assert.equal(Number(chargeBody.customer.card_deposit_amount), 3);
  assert.equal(Number(chargeBody.customer.personalBalance), 0.85);
  assert.equal(Number(chargeBody.customer.messShare), 7.746);

  const dbAfterCharge = await db.execute({ sql: `SELECT balance FROM Customer WHERE id = 'cust_parity_1'`, args: [] });
  assert.equal(Number(dbAfterCharge.rows[0].balance), 11.596, 'Customer.balance must equal Personal + Mess + Deferred Deposit');

  // 2. REMOVE_CREDIT_DEPOSIT without Manager PIN -> 403
  const unauthRes = await fastify.inject({
    method: 'POST',
    url: '/api/customers/cust_parity_1/update',
    headers: { 'x-pos-client': 'store-pos' },
    payload: { depositAction: 'REMOVE_CREDIT_DEPOSIT' }
  });
  assert.equal(unauthRes.statusCode, 403, 'REMOVE_CREDIT_DEPOSIT must require Manager PIN');

  // 3. REMOVE_CREDIT_DEPOSIT with Manager PIN -> 200, resets to NONE, appends negative WRITE_OFF, preserves 8.596 grocery balance
  const removeRes = await fastify.inject({
    method: 'POST',
    url: '/api/customers/cust_parity_1/update',
    headers: { 'x-pos-client': 'store-pos', 'x-manager-pin': '9999' },
    payload: { depositAction: 'REMOVE_CREDIT_DEPOSIT', managerPin: '9999' }
  });
  assert.equal(removeRes.statusCode, 200, `REMOVE_CREDIT_DEPOSIT failed: ${removeRes.body}`);
  const removeBody = removeRes.json();
  assert.equal(removeBody.customer.card_deposit_status, 'NONE');
  assert.equal(Number(removeBody.customer.card_deposit_amount), 0);
  assert.equal(Number(removeBody.customer.depositInCredit), 0);
  assert.equal(Number(removeBody.customer.personalBalance), 0.85);
  assert.equal(Number(removeBody.customer.messShare), 7.746);

  const ledgerCheck = await db.execute({
    sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) AS totalSum,
                 ROUND(COALESCE(SUM(CASE WHEN subledger_type = 'DEPOSIT_DEFERRED' THEN amount ELSE 0 END), 0), 3) AS defSum,
                 COUNT(*) AS cnt
          FROM KhataLedger WHERE customerId = 'cust_parity_1'`,
    args: []
  });
  assert.equal(Number(ledgerCheck.rows[0].defSum), 0, 'DEPOSIT_DEFERRED subledger sum must net to 0');
  assert.equal(Number(ledgerCheck.rows[0].totalSum), 8.596, 'Ledger total must return to 8.596');
  assert.equal(Number(ledgerCheck.rows[0].cnt), 4, 'Append-only audit trail must preserve 4 ledger rows');

  const dbAfterRemove = await db.execute({ sql: `SELECT balance, card_deposit_status, card_deposit_amount FROM Customer WHERE id = 'cust_parity_1'`, args: [] });
  assert.equal(Number(dbAfterRemove.rows[0].balance), 8.596);
  assert.equal(dbAfterRemove.rows[0].card_deposit_status, 'NONE');
  assert.equal(Number(dbAfterRemove.rows[0].card_deposit_amount), 0);

  // 4. Verify HELD cash deposit cannot be dropped by REMOVE_CREDIT_DEPOSIT
  await fastify.inject({
    method: 'POST',
    url: '/api/customers/cust_parity_1/update',
    headers: { 'x-pos-client': 'store-pos' },
    payload: { depositAction: 'COLLECT_CASH', depositAmount: 3.0 }
  });
  const heldBlockRes = await fastify.inject({
    method: 'POST',
    url: '/api/customers/cust_parity_1/update',
    headers: { 'x-pos-client': 'store-pos', 'x-manager-pin': '9999' },
    payload: { depositAction: 'REMOVE_CREDIT_DEPOSIT', managerPin: '9999' }
  });
  assert.equal(heldBlockRes.statusCode, 400, 'HELD cash deposit must be rejected from REMOVE_CREDIT_DEPOSIT');

  // 5. Verify Voiding a MESS_KHATA sale reverses BOTH members' MESS_SHARE rows without touching PERSONAL
  await db.execute({
    sql: `INSERT INTO Sale (id, tenantId, invoiceNo, paymentType, paymentMethod, status, subtotal, total, totalAmount, customerId, syncStatus, createdAt)
          VALUES ('sale_mess_void_1', 'tenant_askar_01', 'INV-MESS-VOID-1', 'MESS_KHATA', 'MESS_KHATA', 'COMPLETED', 3.550, 3.550, 3.550, 'cust_parity_1', 'SYNCED', '2026-12-04T12:00:00Z')`,
    args: []
  });
  await db.execute({
    sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, syncStatus, timestamp, created_at, mess_id, sale_id, subledger_type)
          VALUES ('kh_mv_1', 'tenant_askar_01', 'cust_parity_1', 1.775, 'CHARGE', 'Mess Split - INV-MESS-VOID-1', 'SYNCED', '2026-12-04T12:00:00Z', '2026-12-04T12:00:00Z', 'mess_test_01', 'sale_mess_void_1', 'MESS_SHARE'),
                 ('kh_mv_2', 'tenant_askar_01', 'cust_parity_2', 1.775, 'CHARGE', 'Mess Split - INV-MESS-VOID-1', 'SYNCED', '2026-12-04T12:00:00Z', '2026-12-04T12:00:00Z', 'mess_test_01', 'sale_mess_void_1', 'MESS_SHARE')`,
    args: []
  });
  await db.execute({ sql: `UPDATE Customer SET balance = 10.371 WHERE id = 'cust_parity_1'`, args: [] });
  await db.execute({ sql: `UPDATE Customer SET balance = 6.775 WHERE id = 'cust_parity_2'`, args: [] });

  const voidMessRes = await fastify.inject({
    method: 'POST',
    url: '/api/sales/sale_mess_void_1/void',
    headers: { 'x-manager-pin': '9999' },
    payload: { reason: 'Duplicate mess sale' }
  });
  assert.equal(voidMessRes.statusCode, 200, `MESS_KHATA sale void failed: ${voidMessRes.body}`);

  const c1AfterVoid = await db.execute({
    sql: `SELECT ROUND(COALESCE(SUM(CASE WHEN mess_id IS NULL AND subledger_type = 'PERSONAL' THEN amount ELSE 0 END), 0), 3) AS pSum,
                 ROUND(COALESCE(SUM(CASE WHEN mess_id = 'mess_test_01' THEN amount ELSE 0 END), 0), 3) AS mSum,
                 ROUND(COALESCE(SUM(amount), 0), 3) AS totSum
          FROM KhataLedger WHERE customerId = 'cust_parity_1'`,
    args: []
  });
  assert.equal(Number(c1AfterVoid.rows[0].pSum), 0.85, 'Member 1 PERSONAL balance must remain untouched at 0.850');
  assert.equal(Number(c1AfterVoid.rows[0].mSum), 7.746, 'Member 1 MESS share must revert to 7.746');

  const c2AfterVoid = await db.execute({
    sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) AS totSum FROM KhataLedger WHERE customerId = 'cust_parity_2'`,
    args: []
  });
  assert.equal(Number(c2AfterVoid.rows[0].totSum), 5.0, 'Member 2 MESS balance must revert to 5.000');

  // 6. Shift Expected Drawer Cash & Variance Parity Invariants (Edge & Local shared contract)
  // Master formula: expectedDrawer = openingFloat + cashSales + khataCashIn - cashRefunds - cashPayouts
  const mathCases = [
    { openingFloat: 50.000, cashSales: 23.455, khataCashIn: 4.125, cashRefunds: 1.500, cashPayouts: 6.080, actual: 70.000, expected: 70.000, variance: 0.000 },
    { openingFloat: 50.000, cashSales: 0.100, khataCashIn: 0.200, cashRefunds: 0.000, cashPayouts: 0.300, actual: 49.950, expected: 50.000, variance: -0.050 },
    { openingFloat: 25.000, cashSales: 100.255, khataCashIn: 12.500, cashRefunds: 5.255, cashPayouts: 15.000, actual: 118.000, expected: 117.500, variance: 0.500 }
  ];
  for (const tc of mathCases) {
    const expected = calcExpectedDrawerCash(tc);
    assert.equal(expected, tc.expected, `Expected drawer cash mismatch for ${JSON.stringify(tc)}`);
    const expectedFils = toFils(tc.openingFloat) + toFils(tc.cashSales) + toFils(tc.khataCashIn) - toFils(tc.cashRefunds) - toFils(tc.cashPayouts);
    assert.equal(expected, fromFils(expectedFils), 'Integer fils conservation violated in expected drawer cash');
    const varInfo = calcDrawerVariance(tc.actual, expected);
    assert.equal(varInfo.variance, tc.variance, `Drawer variance mismatch for actual=${tc.actual}, expected=${expected}`);
    assert.equal(varInfo.isBalanced, tc.variance === 0);
    assert.equal(varInfo.isShortage, tc.variance < 0);
    assert.equal(varInfo.isOverage, tc.variance > 0);
  }

  // End-to-end local Fastify Shift start -> tender/refund/khata/payout -> blind close parity check
  const shiftStartRes = await fastify.inject({
    method: 'POST',
    url: '/api/shifts/start',
    payload: { cashierName: 'Parity Cashier', openingCash: 50.000, employeeId: 'emp_mgr_test', terminalId: 'R01' }
  });
  assert.equal(shiftStartRes.statusCode, 200, `Shift start failed: ${shiftStartRes.body}`);
  const activeShiftId = shiftStartRes.json().shiftId;
  assert.ok(activeShiftId, 'shiftId must be returned on shift start');

  // Ensure timestamp sits cleanly between shift openedAt and closedAt
  await new Promise((r) => setTimeout(r, 25));
  const tInside = getRegionalIsoString();

  // Cash sales (12.345 + 7.655 = 20.000), BenefitPay (5.000), Khata (4.000), Cash Refund (-1.250), Voided Cash (+9.999 excluded)
  await db.execute({
    sql: `INSERT INTO Sale (id, tenantId, storeId, terminalId, invoiceNo, paymentType, paymentMethod, status, subtotal, total, totalAmount, shiftId, syncStatus, createdAt)
          VALUES
            ('s_sh_cash1', 'tenant_askar_01', 'store_1', 'R01', 'INV-SH-1', 'CASH', 'CASH', 'COMPLETED', 12.345, 12.345, 12.345, ?, 'SYNCED', ?),
            ('s_sh_cash2', 'tenant_askar_01', 'store_1', 'R01', 'INV-SH-2', 'CASH', 'CASH', 'COMPLETED', 7.655, 7.655, 7.655, ?, 'SYNCED', ?),
            ('s_sh_ben1', 'tenant_askar_01', 'store_1', 'R01', 'INV-SH-3', 'BENEFIT_PAY', 'BENEFIT_PAY', 'COMPLETED', 5.000, 5.000, 5.000, ?, 'SYNCED', ?),
            ('s_sh_kh1', 'tenant_askar_01', 'store_1', 'R01', 'INV-SH-4', 'KHATA', 'KHATA', 'COMPLETED', 4.000, 4.000, 4.000, ?, 'SYNCED', ?),
            ('s_sh_ref1', 'tenant_askar_01', 'store_1', 'R01', 'INV-SH-5', 'CASH', 'CASH', 'COMPLETED', -1.250, -1.250, -1.250, ?, 'SYNCED', ?),
            ('s_sh_void1', 'tenant_askar_01', 'store_1', 'R01', 'INV-SH-6', 'CASH', 'CASH', 'VOIDED', 9.999, 9.999, 9.999, ?, 'SYNCED', ?)`,
    args: [activeShiftId, tInside, activeShiftId, tInside, activeShiftId, tInside, activeShiftId, tInside, activeShiftId, tInside, activeShiftId, tInside]
  });

  // Khata cash collection (+3.500 into till) vs BenefitPay settlement (8.000, excluded from physical drawer)
  await db.execute({
    sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, syncStatus, timestamp, created_at, subledger_type)
          VALUES
            ('kl_sh_cash', 'tenant_askar_01', 'cust_parity_1', -3.500, 'PAYMENT', 'Cash Drawer Collection', 'SYNCED', ?, ?, 'PERSONAL'),
            ('kl_sh_ben', 'tenant_askar_01', 'cust_parity_1', -8.000, 'PAYMENT', 'BenefitPay Fawri+ Ref 999', 'SYNCED', ?, ?, 'PERSONAL')`,
    args: [tInside, tInside, tInside, tInside]
  });

  // Cash payout (-4.200 from till) vs BAD_DEBT adjustment (10.000, excluded from physical drawer)
  await db.execute({
    sql: `INSERT INTO Expense (id, tenantId, type, category, amount, vatPaid, description, recordedBy, createdAt)
          VALUES
            ('exp_sh_cash', 'tenant_askar_01', 'SUPPLIER_CASH', 'DAIRY', 4.200, 0.382, 'Van driver milk payout', 'Parity Cashier', ?),
            ('exp_sh_baddebt', 'tenant_askar_01', 'ADJUSTMENT', 'BAD_DEBT', 10.000, 0.000, 'Non-cash writeoff', 'Test Manager', ?)`,
    args: [tInside, tInside]
  });

  await new Promise((r) => setTimeout(r, 25));

  const expectedShiftDrawer = calcExpectedDrawerCash({
    openingFloat: 50.000,
    cashSales: 20.000,
    khataCashIn: 3.500,
    cashRefunds: 1.250,
    cashPayouts: 4.200
  });
  assert.equal(expectedShiftDrawer, 68.05, 'Expected shift drawer must equal 68.050');

  const shiftCloseRes = await fastify.inject({
    method: 'POST',
    url: `/api/shifts/${activeShiftId}/close`,
    headers: { 'x-manager-pin': '9999' },
    payload: { actualCash: 67.550, managerPin: '9999', notes: 'Shift variance parity check' }
  });
  assert.equal(shiftCloseRes.statusCode, 200, `Shift close failed: ${shiftCloseRes.body}`);
  const closeBody = shiftCloseRes.json();
  assert.equal(Number(closeBody.reconciliation.startingFloat), 50);
  assert.equal(Number(closeBody.reconciliation.cashSales), 20);
  assert.equal(Number(closeBody.reconciliation.paidOuts), 4.2);
  assert.equal(Number(closeBody.reconciliation.expectedCash), 68.05);
  assert.equal(Number(closeBody.reconciliation.actualCash), 67.55);
  assert.equal(Number(closeBody.reconciliation.variance), -0.5);
  assert.equal(closeBody.reconciliation.verdict, 'SHORT');

  const shiftSessionRow = await db.execute({
    sql: `SELECT expected_cash, actual_cash, variance, status FROM ShiftSession WHERE id = ?`,
    args: [activeShiftId]
  });
  assert.equal(shiftSessionRow.rows.length, 1, 'ShiftSession must be persisted on close');
  assert.equal(Number(shiftSessionRow.rows[0].expected_cash), 68.05);
  assert.equal(Number(shiftSessionRow.rows[0].actual_cash), 67.55);
  assert.equal(Number(shiftSessionRow.rows[0].variance), -0.5);
  assert.equal(shiftSessionRow.rows[0].status, 'CLOSED');

  // Allow fire-and-forget post-shift-close hooks (OwnerReportLog) to settle before next write
  await new Promise((r) => setTimeout(r, 250));

  // 7. StockMovement Delta & Conservation Parity Invariants
  await db.execute({
    sql: `INSERT OR REPLACE INTO Product (id, tenantId, name, barcode, purchasePrice, unitCost, sellingPrice, stockQuantity, vatRate, updatedAt)
          VALUES ('prod_sm_1', 'tenant_askar_01', 'Parity Milk 1L', '6281000099999', 0.450, 0.450, 0.600, 20, 10.0, ?)`,
    args: [tInside]
  });

  // Execute a real sale sync (qty 3) followed by a sale void (qty 3 restored) to verify StockMovement dual-write & delta conservation
  const syncSaleRes = await fastify.inject({
    method: 'POST',
    url: '/api/sales/sync',
    payload: {
      sales: [{
        id: 'sale_sm_1',
        invoiceNo: 'INV-SM-001',
        paymentType: 'CASH',
        subtotal: 1.636,
        totalVat: 0.164,
        total: 1.800,
        shiftId: activeShiftId,
        createdAt: tInside,
        items: [{
          id: 'si_sm_1',
          productId: 'prod_sm_1',
          quantity: 3,
          priceAtSale: 0.600,
          costAtSale: 0.450,
          vatRateAtSale: 10.0,
          vatAmount: 0.164,
          total_price: 1.800
        }]
      }]
    }
  });
  assert.equal(syncSaleRes.statusCode, 200, `Sale sync for StockMovement parity failed: ${syncSaleRes.body}`);

  const prodAfterSale = await db.execute({ sql: `SELECT stockQuantity FROM Product WHERE id = 'prod_sm_1'`, args: [] });
  assert.equal(Number(prodAfterSale.rows[0].stockQuantity), 17, 'Product stockQuantity must decrement from 20 to 17 on sale');

  const smAfterSale = await db.execute({
    sql: `SELECT deltaQty, balanceBefore, balanceAfter, reasonCode FROM StockMovement WHERE productId = 'prod_sm_1' ORDER BY rowid ASC`,
    args: []
  });
  assert.ok(smAfterSale.rows.length >= 1, 'StockMovement row must be recorded inside sale transaction');
  const saleMove = smAfterSale.rows[0];
  assert.equal(Number(saleMove.deltaQty), -3, 'Sale StockMovement deltaQty must be -3');
  assert.equal(Number(saleMove.balanceBefore), 20, 'Sale StockMovement balanceBefore must be 20');
  assert.equal(Number(saleMove.balanceAfter), 17, 'Sale StockMovement balanceAfter must be 17');
  assert.equal(saleMove.reasonCode, 'SALE');

  // Void the sale and verify stock + StockMovement conservation
  const voidSmRes = await fastify.inject({
    method: 'POST',
    url: '/api/sales/sale_sm_1/void',
    headers: { 'x-manager-pin': '9999' },
    payload: { reason: 'StockMovement parity roundtrip' }
  });
  assert.equal(voidSmRes.statusCode, 200, `Sale void for StockMovement parity failed: ${voidSmRes.body}`);

  const prodAfterVoid = await db.execute({ sql: `SELECT stockQuantity FROM Product WHERE id = 'prod_sm_1'`, args: [] });
  assert.equal(Number(prodAfterVoid.rows[0].stockQuantity), 20, 'Voiding sale must restore Product stockQuantity to 20');

  const smAll = await db.execute({
    sql: `SELECT deltaQty, balanceBefore, balanceAfter, reasonCode FROM StockMovement WHERE productId = 'prod_sm_1' ORDER BY rowid ASC`,
    args: []
  });
  assert.equal(smAll.rows.length, 2, 'Sale + Void must produce 2 immutable StockMovement rows');
  let cumulativeDelta = 0;
  for (const row of smAll.rows) {
    const delta = Number(row.deltaQty);
    const before = Number(row.balanceBefore);
    const after = Number(row.balanceAfter);
    assert.equal(after, before + delta, `StockMovement invariant broken: balanceAfter (${after}) !== balanceBefore (${before}) + deltaQty (${delta})`);
    cumulativeDelta += delta;
  }
  assert.equal(cumulativeDelta, 0, 'Sale + Void StockMovement deltas must conserve net stock (sum === 0)');
  assert.equal(20 + cumulativeDelta, Number(prodAfterVoid.rows[0].stockQuantity), 'Initial stock + SUM(deltaQty) must equal current Product.stockQuantity');

  console.log('✅ All Edge/Local Khata Deposit, Mess Void, Shift Drawer Variance & StockMovement Parity Invariants Passed!');
} finally {
  await new Promise((r) => setTimeout(r, 150));
  await fastify.close().catch(() => {});
  try { db.close(); } catch {}
  await new Promise((r) => setTimeout(r, 100));
  try { fs.rmSync(sandboxDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
}
