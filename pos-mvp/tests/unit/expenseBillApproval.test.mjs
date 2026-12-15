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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'askar_exp_approve_'));
process.env.ASKAR_DATA_PATH = tmpDir;
process.env.DISABLE_TURSO_CLOUD = 'true';
process.env.ENABLE_TURSO_REPLICA = 'false';

let dbMod;
let app;

before(async () => {
  dbMod = await import('../../db.js');
  await dbMod.initDatabase();

  const reportsMod = await import('../../routes/reports.js');
  app = Fastify();
  await app.register(reportsMod.default);
  await app.ready();

  await dbMod.db.execute({
    sql: `INSERT OR REPLACE INTO Employee (id, name, role, is_active, pin_code) VALUES ('emp_mgr_exp', 'Owner', 'MANAGER', 1, '1234')`,
    args: []
  });
});

after(async () => {
  if (app) await app.close();
  try { dbMod?.db?.close?.(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test('POST /api/expenses with photo increments pendingBillsCount and /approve clears it cleanly', async () => {
  const createRes = await app.inject({
    method: 'POST',
    url: '/api/expenses',
    headers: { 'x-manager-pin': '1234' },
    payload: {
      type: 'BUSINESS',
      category: 'SUPPLIER',
      amount: 44.0,
      vatPaid: 4.0,
      description: 'Almarai fresh milk cash delivery',
      recordedBy: 'Register 01',
      receiptPhotoUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
      billImageRef: 'INV-ALM-9042'
    }
  });
  assert.equal(createRes.statusCode, 200);
  const created = createRes.json().expense;
  assert.ok(created?.id);

  // GET /api/expenses includes photo & pendingBillsCount = 1
  const listBefore = (await app.inject({
    method: 'GET',
    url: '/api/expenses?limit=20',
    headers: { 'x-manager-pin': '1234' }
  })).json();
  assert.equal(listBefore.pendingBillsCount, 1);
  assert.equal(listBefore.expenses[0].billImageRef, 'INV-ALM-9042');
  assert.equal(listBefore.expenses[0].receiptPhotoUrl, 'data:image/jpeg;base64,/9j/4AAQSkZJRg==');

  // Approve bill as Owner
  const approveRes = await app.inject({
    method: 'POST',
    url: `/api/expenses/${created.id}/approve`,
    headers: { 'x-manager-pin': '1234' },
    payload: { approvedBy: 'Owner' }
  });
  assert.equal(approveRes.statusCode, 200);
  const approvedJson = approveRes.json();
  assert.equal(approvedJson.success, true);
  assert.equal(approvedJson.expense.approvedBy, 'Owner');
  assert.ok(approvedJson.expense.approvedAt);

  // pendingBillsCount drops to 0 cleanly
  const listAfter = (await app.inject({
    method: 'GET',
    url: '/api/expenses?limit=20',
    headers: { 'x-manager-pin': '1234' }
  })).json();
  assert.equal(listAfter.pendingBillsCount, 0);
});
