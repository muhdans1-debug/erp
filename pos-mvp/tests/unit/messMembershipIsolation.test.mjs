import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import Fastify from 'fastify';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'askar_mess_iso_'));
process.env.ASKAR_DATA_PATH = tmpDir;
process.env.DISABLE_TURSO_CLOUD = 'true';
process.env.ENABLE_TURSO_REPLICA = 'false';

let dbMod;
let khataMod;
let hardwareMod;
let app;

before(async () => {
  dbMod = await import('../../db.js');
  await dbMod.initDatabase();

  khataMod = await import('../../routes/khata.js');
  hardwareMod = await import('../../routes/hardware.js');

  app = Fastify();
  await app.register(khataMod.default);
  await app.register(hardwareMod.default);
  await app.ready();

  // Seed test fixtures mirroring Harpreet / 547 MESS / UDE HAPPY MESS + Layali disbanded scenario
  const db = dbMod.db;
  await db.execute(`ALTER TABLE KhataLedger ADD COLUMN subledger_type TEXT DEFAULT 'PERSONAL'`).catch(() => {});
  await db.execute(`INSERT INTO MessGroup (id, tenantId, group_name) VALUES ('mess_547_test', 'tenant_askar_01', '547 MESS')`);
  await db.execute(`INSERT INTO MessGroup (id, tenantId, group_name) VALUES ('mess_ude_test', 'tenant_askar_01', 'UDE HAPPY MESS')`);
  await db.execute(`INSERT INTO MessGroup (id, tenantId, group_name) VALUES ('mess_disbanded_test', 'tenant_askar_01', 'Layali')`);
  await db.execute(`INSERT INTO DisbandedMessGroup (id, group_name, tenantId) VALUES ('mess_disbanded_test', 'Layali', 'tenant_askar_01')`);

  await db.execute(`INSERT INTO Customer (id, tenantId, name, phone, balance, credit_limit, is_active, isActive, nfcCardId, cardUid, nfc_card_id, mess_id) VALUES ('cust_harpreet', 'tenant_askar_01', 'Harpreet Singh', '+918283846247', 1.500, 30.0, 1, 1, '04532F33D72A81', '04532F33D72A81', '04532F33D72A81', 'mess_547_test')`);
  await db.execute(`INSERT INTO Customer (id, tenantId, name, phone, balance, credit_limit, is_active, isActive, mess_id) VALUES ('cust_ali', 'tenant_askar_01', 'ALI NIC', '+97338081759', 2.000, 30.0, 1, 1, 'mess_547_test')`);
  await db.execute(`INSERT INTO Customer (id, tenantId, name, phone, balance, credit_limit, is_active, isActive, mess_id) VALUES ('cust_vijay', 'tenant_askar_01', 'Vijay rajbhar rms', '+9733807276', 1.011, 30.0, 1, 1, NULL)`);

  await db.execute(`INSERT INTO MessMember (id, tenantId, mess_id, customer_id, role, is_active) VALUES ('mm_h1', 'tenant_askar_01', 'mess_547_test', 'cust_harpreet', 'MEMBER', 1)`);
  await db.execute(`INSERT INTO MessMember (id, tenantId, mess_id, customer_id, role, is_active) VALUES ('mm_h2', 'tenant_askar_01', 'mess_ude_test', 'cust_harpreet', 'MEMBER', 1)`);
  await db.execute(`INSERT INTO MessMember (id, tenantId, mess_id, customer_id, role, is_active) VALUES ('mm_a1', 'tenant_askar_01', 'mess_547_test', 'cust_ali', 'MEMBER', 1)`);

  // Historical 547 MESS entries totaling both non-zero and settled-to-zero after departure
  await db.execute(`INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, mess_id, subledger_type, reference) VALUES ('kl_h_547_1', 'tenant_askar_01', 'cust_harpreet', 0.333, 'CHARGE', 'mess_547_test', 'MESS_SHARE', 'Old 547 split')`);
  await db.execute(`INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, mess_id, subledger_type, reference) VALUES ('kl_h_547_dep', 'tenant_askar_01', 'cust_harpreet', -0.333, 'MESS_DEPARTURE_OFFSET', 'mess_547_test', 'MESS_SHARE', 'Departed 547')`);
  await db.execute(`INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, mess_id, subledger_type, reference) VALUES ('kl_h_ude_1', 'tenant_askar_01', 'cust_harpreet', 1.500, 'CHARGE', 'mess_ude_test', 'MESS_SHARE', 'UDE split')`);
  // Vijay has unpaid historical balance in disbanded group but zero active MessMember rows
  await db.execute(`INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, mess_id, subledger_type, reference) VALUES ('kl_v_layali', 'tenant_askar_01', 'cust_vijay', 1.011, 'CHARGE', 'mess_disbanded_test', 'MESS_SHARE', 'Old Layali split')`);
});

after(async () => {
  try { await app?.close(); } catch {}
  try { dbMod?.db?.close?.(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test('1. Removing a former Mess Group with historical KhataLedger entries never re-injects it via PUT /api/customers/:id or NFC scan', async () => {
  const putRes = await app.inject({
    method: 'PUT',
    url: '/api/customers/cust_harpreet',
    headers: { 'x-pos-client': 'store-pos' },
    payload: {
      name: 'Harpreet Singh',
      mess_ids: ['mess_ude_test'],
      mess_id: 'mess_ude_test'
    }
  });
  assert.equal(putRes.statusCode, 200);
  const putBody = putRes.json();
  const messIdsAfterPut = (putBody.customer?.messes || []).map(m => m.id);
  assert.deepEqual(messIdsAfterPut, ['mess_ude_test'], 'Returned customer after PUT must ONLY include mess_ude_test');
  assert.equal(putBody.customer?.mess_id, 'mess_ude_test');

  // Verify getCustomerWithBalanceById directly
  const single = await khataMod.getCustomerWithBalanceById('cust_harpreet');
  assert.deepEqual(single.messes.map(m => m.id), ['mess_ude_test']);
  assert.deepEqual(single.mess_ids, ['mess_ude_test']);

  // Verify getAllCustomersWithBalances directly
  const all = await khataMod.getAllCustomersWithBalances();
  const harpreetRow = all.find(c => c.id === 'cust_harpreet');
  assert.ok(harpreetRow);
  assert.deepEqual(harpreetRow.messes.map(m => m.id), ['mess_ude_test']);

  // Verify NFC card lookup (hardware.js resolveNfcTagDetails) does NOT re-inject 547 MESS
  const cardRes = await app.inject({
    method: 'GET',
    url: '/api/customers/by-card/04532F33D72A81'
  });
  assert.equal(cardRes.statusCode, 200);
  const cardBody = cardRes.json();
  assert.deepEqual((cardBody.messes || []).map(m => m.id), ['mess_ude_test']);

  // Verify durable outbox recorded MESS_MEMBERS_SYNC
  const outboxRes = await dbMod.db.execute(`SELECT topic, payload FROM OutboxEvent WHERE entityId = 'cust_harpreet' AND topic = 'MESS_MEMBERS_SYNC' ORDER BY createdAt DESC LIMIT 1`);
  assert.equal(outboxRes.rows.length, 1);
  assert.deepEqual(JSON.parse(outboxRes.rows[0].payload).messIds, ['mess_ude_test']);
});

test('2. Former / disbanded KhataLedger rows never spoof active membership for non-enrolled customers', async () => {
  const all = await khataMod.getAllCustomersWithBalances();
  const vijay = all.find(c => c.id === 'cust_vijay');
  assert.ok(vijay);
  assert.deepEqual(vijay.messes, []);
  assert.equal(vijay.mess_id, null);

  const single = await khataMod.getCustomerWithBalanceById('cust_vijay');
  assert.deepEqual(single.messes, []);
  assert.equal(single.mess_id, null);
});

test('3. Mid-Month Departure deactivates membership, excludes from MessGroup details & statements, and logs MESS_MEMBER_DEPART outbox event', async () => {
  const depRes = await app.inject({
    method: 'POST',
    url: '/api/mess-groups/mess_ude_test/members/cust_harpreet/depart',
    headers: { 'x-pos-client': 'store-pos' },
    payload: { strategy: 'CONVERT_TO_PERSONAL' }
  });
  assert.equal(depRes.statusCode, 200);
  const depBody = depRes.json();
  assert.equal(depBody.success, true);

  // fetchMessGroupDetails must NOT return departed member
  const groupDetails = await khataMod.fetchMessGroupDetails('mess_ude_test');
  assert.equal(groupDetails.members.some(m => m.id === 'cust_harpreet'), false, 'Departed member must not appear in MessGroup details');

  // getCustomerWithBalanceById & statement must NOT return departed mess
  const single = await khataMod.getCustomerWithBalanceById('cust_harpreet');
  assert.deepEqual(single.messes, []);
  assert.equal(single.mess_id, null);

  const outboxDep = await dbMod.db.execute(`SELECT topic, payload FROM OutboxEvent WHERE entityId = 'cust_harpreet' AND topic = 'MESS_MEMBER_DEPART' ORDER BY createdAt DESC LIMIT 1`);
  assert.equal(outboxDep.rows.length, 1);
  assert.equal(JSON.parse(outboxDep.rows[0].payload).messId, 'mess_ude_test');
});

test('4. Clearing all mess memberships removes local MessMember rows cleanly and never falls back to Customer.mess_id', async () => {
  await khataMod.syncCustomerMessMemberships('cust_ali', []);
  const singleAli = await khataMod.getCustomerWithBalanceById('cust_ali');
  assert.deepEqual(singleAli.messes, []);
  assert.equal(singleAli.mess_id, null);
});
