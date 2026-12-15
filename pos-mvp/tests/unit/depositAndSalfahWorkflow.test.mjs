import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import Fastify from 'fastify';

BigInt.prototype.toJSON = function () {
  const n = Number(this);
  return Number.isSafeInteger(n) ? n : this.toString();
};

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'askar_dep_salfah_'));
process.env.ASKAR_DATA_PATH = tmpDir;
process.env.DISABLE_TURSO_CLOUD = 'true';
process.env.ENABLE_TURSO_REPLICA = 'false';

let dbMod;
let app;

before(async () => {
  dbMod = await import('../../db.js');
  await dbMod.initDatabase();

  const khataMod = await import('../../routes/khata.js');
  const shiftsMod = await import('../../routes/shifts.js');

  app = Fastify();
  await app.register(khataMod.default);
  await app.register(shiftsMod.default);
  await app.ready();

  const db = dbMod.db;
  const nowIso = new Date().toISOString();

  await db.execute({
    sql: `INSERT OR REPLACE INTO Employee (id, name, role, is_active, pin_code) VALUES ('emp_mgr_salfah', 'Manager', 'MANAGER', 1, '1234')`,
    args: []
  });
  await db.execute({
    sql: `INSERT INTO Shift (id, cashierName, openingCash, status, openedAt) VALUES ('shf_salfah_test', 'Cashier 1', 50.000, 'OPEN', ?)`,
    args: [nowIso]
  });
  await db.execute({
    sql: `INSERT INTO Customer (id, name, phone, balance, credit_limit, is_active, createdAt, tenantId)
          VALUES ('cust_salfah_1', 'Salman Worker', '33001122', 0, 50, 1, ?, 'tenant_askar_01')`,
    args: [nowIso]
  });
});

after(async () => {
  if (app) await app.close();
  try { dbMod?.db?.close?.(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test('Full Deposit + Salfah lifecycle: card bind, Salfah isolation, refund guard, and exact shift till balance', async () => {
  // 1. Collect BD 3.000 deposit + assign physical NFC card
  const depRes = await app.inject({
    method: 'POST',
    url: '/api/customers/cust_salfah_1/deposit/collect',
    payload: { amount: 3.0, cardType: 'PHYSICAL_NFC', cardUid: 'NFC-SAL-01' }
  });
  assert.equal(depRes.statusCode, 200);
  const depJson = depRes.json();
  assert.equal(depJson.success, true);
  assert.equal(depJson.depositAmount, 3);

  const nfcCheck = await dbMod.db.execute({
    sql: `SELECT customer_id FROM NfcCard WHERE tag_id = 'NFC-SAL-01'`,
    args: []
  });
  assert.equal(nfcCheck.rows[0]?.customer_id, 'cust_salfah_1');

  // Z-Report expected cash = 50 + 3 = 53.000
  const z1 = (await app.inject({ method: 'GET', url: '/api/reports/z-report', headers: { 'x-manager-pin': '1234' } })).json();
  assert.equal(z1.report.expectedDrawerCash, 53);

  // 2. Dispense BD 10.000 Salfah with payday_day_of_month = 25
  const advRes = await app.inject({
    method: 'POST',
    url: '/api/customers/cust_salfah_1/cash-advance',
    payload: { amount: 10.0, reason: 'Emergency salary advance', payday_day_of_month: 25 }
  });
  assert.equal(advRes.statusCode, 200);
  const advJson = advRes.json();
  assert.equal(advJson.success, true);
  assert.equal(advJson.cash_advance_balance, 10);

  // Verify Customer grocery balance stays 0.000 and payday updated to 25
  const custAfterAdv = (await dbMod.db.execute(`SELECT balance, cash_advance_balance, payday_day_of_month FROM Customer WHERE id = 'cust_salfah_1'`)).rows[0];
  assert.equal(Number(custAfterAdv.balance), 0);
  assert.equal(Number(custAfterAdv.cash_advance_balance), 10);
  assert.equal(Number(custAfterAdv.payday_day_of_month), 25);

  // Z-Report expected cash = 53 - 10 = 43.000
  const z2 = (await app.inject({ method: 'GET', url: '/api/reports/z-report', headers: { 'x-manager-pin': '1234' } })).json();
  assert.equal(z2.report.expectedDrawerCash, 43);

  // 3. Deposit Refund MUST be blocked while BD 10.000 Salfah is still owed
  const blockedRefund = await app.inject({
    method: 'POST',
    url: '/api/customers/cust_salfah_1/deposit/refund',
    payload: { damageDeduction: 0 }
  });
  assert.equal(blockedRefund.statusCode, 400);
  assert.match(blockedRefund.json().error, /Salfah/i);

  // 4. Repay BD 10.000 Salfah in Cash
  const repayRes = await app.inject({
    method: 'POST',
    url: '/api/customers/cust_salfah_1/settle',
    payload: { amount: 10.0, paymentMethod: 'CASH', paymentTarget: 'CASH_ADVANCE', target: 'CASH_ADVANCE' }
  });
  assert.equal(repayRes.statusCode, 200);
  assert.equal(repayRes.json().cash_advance_balance, 0);

  // Z-Report expected cash = 43 + 10 = 53.000
  const z3 = (await app.inject({ method: 'GET', url: '/api/reports/z-report', headers: { 'x-manager-pin': '1234' } })).json();
  assert.equal(z3.report.expectedDrawerCash, 53);

  // 5. Refund Deposit with BD 1.000 card damage fee -> pays BD 2.000 cash & unlinks NFC card
  const refundRes = await app.inject({
    method: 'POST',
    url: '/api/customers/cust_salfah_1/deposit/refund',
    payload: { damageDeduction: 1.0, damageReason: 'Cracked corner' }
  });
  assert.equal(refundRes.statusCode, 200);
  const refundJson = refundRes.json();
  assert.equal(refundJson.refundAmount, 2);

  const custEnd = (await dbMod.db.execute(`SELECT cardUid, card_deposit_amount, card_deposit_status FROM Customer WHERE id = 'cust_salfah_1'`)).rows[0];
  assert.equal(custEnd.cardUid, null);
  assert.equal(Number(custEnd.card_deposit_amount), 0);
  assert.equal(custEnd.card_deposit_status, 'REFUNDED');

  const nfcEnd = (await dbMod.db.execute(`SELECT customer_id FROM NfcCard WHERE tag_id = 'NFC-SAL-01'`)).rows[0];
  assert.equal(nfcEnd.customer_id, null);

  // Final Z-Report expected cash: 50 + 3 (deposit) - 10 (salfah) + 10 (salfah repay) - 2 (deposit refund) = 51.000
  const z4 = (await app.inject({ method: 'GET', url: '/api/reports/z-report', headers: { 'x-manager-pin': '1234' } })).json();
  assert.equal(z4.report.expectedDrawerCash, 51);
});
