import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import Fastify from 'fastify';

BigInt.prototype.toJSON = function () {
  const n = Number(this);
  return Number.isSafeInteger(n) ? n : this.toString();
};

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'askar_void_nfc_'));
process.env.ASKAR_DATA_PATH = tmpDir;
process.env.DISABLE_TURSO_CLOUD = 'true';
process.env.ENABLE_TURSO_REPLICA = 'false';

let dbMod;
let khataMod;
let salesMod;
let app;

before(async () => {
  dbMod = await import('../../db.js');
  await dbMod.initDatabase();

  khataMod = await import('../../routes/khata.js');
  salesMod = await import('../../routes/sales.js');

  app = Fastify();
  await app.register(khataMod.default);
  await app.register(salesMod.default);
  await app.ready();

  const db = dbMod.db;
  const nowIso = new Date().toISOString();

  await db.execute({
    sql: `INSERT OR REPLACE INTO Employee (id, name, role, is_active, pin_code) VALUES ('emp_mgr_test', 'Test Manager', 'MANAGER', 1, '1234')`,
    args: []
  });
  await db.execute(`INSERT INTO MessGroup (id, tenantId, group_name) VALUES ('mess_murtaza_test', 'tenant_askar_01', 'NADEEM MULA LALA MURTHAZA MESS')`);
  await db.execute(`INSERT INTO MessGroup (id, tenantId, group_name) VALUES ('mess_fareed_test', 'tenant_askar_01', 'FAREED MESS')`);

  // Seed Murtaza with NULL Customer.cardUid and card only in NfcCard (exact Sunmi/Turso scenario)
  await db.execute({
    sql: `INSERT INTO Customer (id, tenantId, name, phone, balance, credit_limit, is_active, isActive, cardUid, nfcCardId, nfc_card_id, mess_id)
          VALUES ('cust_murtaza', 'tenant_askar_01', 'Murtaza nass', '+97333672870', 5.000, 30.0, 1, 1, NULL, NULL, NULL, 'mess_murtaza_test')`,
    args: []
  });
  await db.execute({
    sql: `INSERT INTO Customer (id, tenantId, name, phone, balance, credit_limit, is_active, isActive, cardUid, nfcCardId, nfc_card_id, mess_id)
          VALUES ('cust_fareed', 'tenant_askar_01', 'MR FAREED LALA NASS', '+97335145849', 5.000, 30.0, 1, 1, '04EB2534D72A81', '04EB2534D72A81', '04EB2534D72A81', 'mess_fareed_test')`,
    args: []
  });

  // Both actively in mess_murtaza_test (dual-mess is intentional for Fareed)
  await db.execute(`INSERT INTO MessMember (id, tenantId, mess_id, customer_id, role, is_active) VALUES ('mm_1', 'tenant_askar_01', 'mess_murtaza_test', 'cust_murtaza', 'MEMBER', 1)`);
  await db.execute(`INSERT INTO MessMember (id, tenantId, mess_id, customer_id, role, is_active) VALUES ('mm_2', 'tenant_askar_01', 'mess_murtaza_test', 'cust_fareed', 'MEMBER', 1)`);
  await db.execute(`INSERT INTO MessMember (id, tenantId, mess_id, customer_id, role, is_active) VALUES ('mm_3', 'tenant_askar_01', 'mess_fareed_test', 'cust_fareed', 'MEMBER', 1)`);

  // NfcCard holds Murtaza's card UID (04CDAA34D72A81)
  await db.execute(`INSERT INTO NfcCard (tag_id, card_type, customer_id, mess_id, createdAt) VALUES ('04CDAA34D72A81', 'PERSONAL', 'cust_murtaza', 'mess_murtaza_test', datetime('now'))`);

  // Opening active charge (BD 5.000 each)
  await db.execute({
    sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, mess_id, subledger_type)
          VALUES ('ob_murt', 'tenant_askar_01', 'cust_murtaza', 5.000, 'OPENING_BALANCE', 'Mess Opening Balance', 5.000, 'SYNCED', ?, ?, 'mess_murtaza_test', 'MESS_SHARE')`,
    args: [nowIso, nowIso]
  });
  await db.execute({
    sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, mess_id, subledger_type)
          VALUES ('ob_far', 'tenant_askar_01', 'cust_fareed', 5.000, 'OPENING_BALANCE', 'Mess Opening Balance', 5.000, 'SYNCED', ?, ?, 'mess_murtaza_test', 'MESS_SHARE')`,
    args: [nowIso, nowIso]
  });

  // Legacy Void Pair (like INV-STOR-000109: original CHARGE has NO VOIDED- prefix, reversal used PAYMENT_IN + VOID Reversal)
  await db.execute({
    sql: `INSERT INTO Sale (id, tenantId, invoiceNo, total, totalAmount, subtotal, vatTotal, totalVat, paymentType, status, createdAt)
          VALUES ('sale_legacy_109', 'tenant_askar_01', 'INV-STOR-000109', 11.950, 11.950, 10.864, 1.086, 1.086, 'MESS_KHATA', 'VOIDED', ?)`,
    args: [nowIso]
  });
  for (const [lid, cid, amt] of [
    ['leg_c1', 'cust_murtaza', 5.975],
    ['leg_c2', 'cust_fareed', 5.975]
  ]) {
    await db.execute({
      sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, mess_id, sale_id, group_total, member_count, subledger_type)
            VALUES (?, 'tenant_askar_01', ?, ?, 'CHARGE', 'Mess Split: NADEEM MULA LALA MURTHAZA MESS (2 members) (Shopper: AMJAD) - INV-STOR-000109', 0, 'SYNCED', ?, ?, 'mess_murtaza_test', 'sale_legacy_109', 11.950, 2, 'MESS_SHARE')`,
      args: [lid, cid, amt, nowIso, nowIso]
    });
    await db.execute({
      sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, mess_id, sale_id, group_total, member_count, subledger_type)
            VALUES (?, 'tenant_askar_01', ?, ?, 'PAYMENT_IN', 'VOID Reversal: Invoice #INV-STOR-000109', 0, 'SYNCED', ?, ?, 'mess_murtaza_test', 'sale_legacy_109', 11.950, 2, 'MESS_SHARE')`,
      args: [`rev_${lid}`, cid, -amt, nowIso, nowIso]
    });
  }

  // Active credit sale ready to test NEW POST /api/sales/:id/void path
  await db.execute({
    sql: `INSERT INTO Sale (id, tenantId, customerId, invoiceNo, total, totalAmount, subtotal, vatTotal, totalVat, paymentType, status, createdAt)
          VALUES ('sale_new_void_1', 'tenant_askar_01', 'cust_murtaza', 'INV-T1-009999', 2.500, 2.500, 2.273, 0.227, 0.227, 'CREDIT', 'COMPLETED', ?)`,
    args: [nowIso]
  });
  await db.execute({
    sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, sale_id, subledger_type)
          VALUES ('new_chg_1', 'tenant_askar_01', 'cust_murtaza', 2.500, 'CHARGE', 'INV-T1-009999', 7.500, 'SYNCED', ?, ?, 'sale_new_void_1', 'PERSONAL')`,
    args: [nowIso, nowIso]
  });
  await db.execute(`UPDATE Customer SET balance = 7.500 WHERE id = 'cust_murtaza'`);
});

after(async () => {
  try { await app?.close(); } catch {}
  try { dbMod?.db?.close?.(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test('NfcCard tag_id populates cardUid & nfcCardIds even when Customer.cardUid is NULL', async () => {
  const res = await app.inject({ method: 'GET', url: '/api/customers' });
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  const list = Array.isArray(body) ? body : body.customers;
  const murtaza = list.find((c) => c.id === 'cust_murtaza');
  assert.ok(murtaza, 'Murtaza must be present in /api/customers');
  assert.equal(murtaza.cardUid, '04CDAA34D72A81');
  assert.equal(murtaza.nfcCardId, '04CDAA34D72A81');
  assert.deepEqual(murtaza.nfcCardIds, ['04CDAA34D72A81']);

  const ledgerRes = await app.inject({ method: 'GET', url: '/api/khata/ledger' });
  assert.equal(ledgerRes.statusCode, 200);
  const ledgerBody = JSON.parse(ledgerRes.body);
  const m2 = ledgerBody.customers.find((c) => c.id === 'cust_murtaza');
  assert.equal(m2.cardUid, '04CDAA34D72A81');
  assert.deepEqual(m2.nfcCardIds, ['04CDAA34D72A81']);
});

test('Legacy VOID Reversal pairs (INV-STOR-000109 shape) are classified as VOIDED across statement, mess ledger, and journal', async () => {
  const staffHeaders = { 'x-pos-client': 'store-pos', 'x-manager-pin': '1234' };
  // 1. Customer statement
  const stRes = await app.inject({ method: 'GET', url: '/api/customers/cust_murtaza/statement', headers: staffHeaders });
  assert.equal(stRes.statusCode, 200);
  const stBody = JSON.parse(stRes.body);
  const inv109Rows = stBody.statement.filter((r) => String(r.reference || '').includes('INV-STOR-000109'));
  assert.equal(inv109Rows.length, 2);
  for (const row of inv109Rows) {
    assert.equal(row.isVoided, true, `Expected isVoided=true on ${row.reference}`);
    assert.equal(row.type, 'VOIDED');
    assert.equal(row.status, 'VOIDED');
  }
  assert.equal(Number(stBody.wallets.messes.find((m) => m.id === 'mess_murtaza_test').memberShare), 5.000);

  // 2. Mess group details ledger (fetchMessGroupDetails) & statement route
  const mgDetails = await khataMod.fetchMessGroupDetails('mess_murtaza_test');
  assert.ok(mgDetails, 'fetchMessGroupDetails must return mess_murtaza_test');
  const mg109 = mgDetails.messLedger.filter((r) => String(r.reference || '').includes('INV-STOR-000109'));
  assert.equal(mg109.length, 4);
  assert.ok(mg109.every((r) => r.isVoided === true && r.type === 'VOIDED'));
  assert.equal(mgDetails.totalBalance, 10.000);

  // 3. Khata journal default (includeVoids=false) excludes both legacy CHARGE and VOID Reversal
  const jHiddenRes = await app.inject({ method: 'GET', url: '/api/khata/journal?period=all', headers: staffHeaders });
  assert.equal(jHiddenRes.statusCode, 200);
  const jHidden = JSON.parse(jHiddenRes.body);
  assert.equal(jHidden.transactions.filter((t) => String(t.reference || '').includes('INV-STOR-000109')).length, 0);

  // Journal with includeVoids=true shows them flagged VOIDED without polluting active credit/payment sums
  const jShownRes = await app.inject({ method: 'GET', url: '/api/khata/journal?period=all&includeVoids=true', headers: staffHeaders });
  assert.equal(jShownRes.statusCode, 200);
  const jShown = JSON.parse(jShownRes.body);
  const j109 = jShown.transactions.filter((t) => String(t.reference || '').includes('INV-STOR-000109'));
  assert.equal(j109.length, 4);
  assert.ok(j109.every((t) => t.isVoided === true && t.type === 'VOIDED'));
  // Only sale_new_void_1 (2.500) is active credit before voiding it; payments collected is 0
  assert.equal(jShown.summary.totalCreditIssued, 2.5);
  assert.equal(jShown.summary.totalPaymentsCollected, 0);
});

test('New POST /api/sales/:id/void prefixes original charge with VOIDED- and records VOID_REVERSAL cleanly', async () => {
  const voidRes = await app.inject({
    method: 'POST',
    url: '/api/sales/sale_new_void_1/void',
    headers: { 'x-manager-pin': '1234', 'x-pos-client': 'store-pos' },
    payload: { reason: 'Customer changed mind' }
  });
  assert.equal(voidRes.statusCode, 200, voidRes.body);

  const db = dbMod.db;
  const rowsRes = await db.execute({
    sql: `SELECT id, type, reference, amount FROM KhataLedger WHERE sale_id = 'sale_new_void_1' ORDER BY amount DESC`,
    args: []
  });
  assert.equal(rowsRes.rows.length, 2);
  const [origCharge, reversal] = rowsRes.rows;
  assert.ok(String(origCharge.reference).startsWith('VOIDED-'), `Expected VOIDED- prefix, got ${origCharge.reference}`);
  assert.equal(reversal.type, 'VOID_REVERSAL');
  assert.equal(Number(reversal.amount), -2.5);

  // Confirm running balance and journal totals stay clean (0 active credit, 5.000 mess balance)
  const stRes = await app.inject({ method: 'GET', url: '/api/customers/cust_murtaza/statement', headers: { 'x-pos-client': 'store-pos', 'x-manager-pin': '1234' } });
  const stBody = JSON.parse(stRes.body);
  assert.equal(Number(stBody.currentBalance), 5.000);
  const voided9999 = stBody.statement.filter((r) => String(r.reference || '').includes('INV-T1-009999'));
  assert.equal(voided9999.length, 2);
  assert.ok(voided9999.every((r) => r.isVoided === true && r.type === 'VOIDED'));
  assert.equal(Number(stBody.cycleBreakdown.currentMonthPayments), 0);
});
