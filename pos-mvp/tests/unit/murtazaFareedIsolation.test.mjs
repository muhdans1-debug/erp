import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import Fastify from 'fastify';
import {
  buildCustomerCardIndex,
  findCustomerFast,
  saveCustomerFastSnapshot,
  loadCustomerFastSnapshot
} from '../../src/utils/customerFastIndex.ts';
import {
  classifyCreditRejectResponse
} from '../../src/utils/creditCheckoutGuard.ts';
import {
  evaluateCreditFastLane
} from '../../src/utils/fastLaneCreditGuard.ts';

BigInt.prototype.toJSON = function () {
  const n = Number(this);
  return Number.isSafeInteger(n) ? n : this.toString();
};

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'askar_mf_iso_'));
process.env.ASKAR_DATA_PATH = tmpDir;
process.env.DISABLE_TURSO_CLOUD = 'true';
process.env.DISABLE_EXTERNAL_SYNC = 'true';
process.env.ENABLE_TURSO_REPLICA = 'false';

const MURTAZA_ID = 'ee5e80db-4b16-45de-9433-bb5702483be2';
const FAREED_ID = '67be50a3-a75a-452b-a2ea-5be68a98b378';
const AMJAD_ID = 'c00db367-36be-4376-ae87-8da24bf9cb5a';
const NADEEM_ID = '8d99caa0-4d00-4b90-a2eb-42cb0f0c7997';
const MESS_SHARED = 'mess_1796211553376_w636';
const MESS_FAREED = 'mess_mxiv2sgpxv8b';

let dbMod;
let app;

before(async () => {
  dbMod = await import('../../db.js');
  await dbMod.initDatabase();

  const [khataMod, salesMod, hardwareMod] = await Promise.all([
    import('../../routes/khata.js'),
    import('../../routes/sales.js'),
    import('../../routes/hardware.js')
  ]);

  app = Fastify();
  await app.register(khataMod.default);
  await app.register(salesMod.default);
  await app.register(hardwareMod.default);
  await app.ready();

  const db = dbMod.db;
  const nowIso = new Date().toISOString();

  await db.execute(
    `INSERT OR REPLACE INTO Employee (id, name, role, is_active, pin_code) VALUES ('emp_mgr', 'Test Manager', 'MANAGER', 1, '1234')`
  );
  await db.execute(
    `INSERT INTO Product (id, tenantId, name, barcode, purchasePrice, unitCost, sellingPrice, stockQuantity, taxRate, vatRate)
     VALUES ('prod_water_100', 'tenant_askar_01', 'Water 500ml', '6281000001001', 0.060, 0.060, 0.100, 100, 0.0, 0.0)`
  );

  await db.execute(`INSERT INTO MessGroup (id, tenantId, group_name) VALUES ('${MESS_SHARED}', 'tenant_askar_01', 'NADEEM MULA LALA MURTHAZA MESS')`);
  await db.execute(`INSERT INTO MessGroup (id, tenantId, group_name) VALUES ('${MESS_FAREED}', 'tenant_askar_01', 'FAREED MESS')`);

  // Exact live snapshot mirror of the 4 members
  const customers = [
    [MURTAZA_ID, 'Murtaza nass', '+97333672870', 5.784, 30, null, '04CDAA34D72A81', null, MESS_SHARED],
    [FAREED_ID, 'MR FAREED LALA NASS', '+97335145849', 25.835, 30, '04EB2534D72A81', '04EB2534D72A81', '04EB2534D72A81', MESS_FAREED],
    [AMJAD_ID, 'AMJAD MULLA NASS', '+97339263119', 13.184, 30, null, '0468C833D72A81', null, MESS_SHARED],
    [NADEEM_ID, 'NADEEM FORMAN NASS', '+97339026288', 38.884, 30, null, '04C68633D72A81', null, MESS_SHARED],
  ];
  for (const [id, name, phone, bal, lim, cuid, nfcId, nfcSnake, mid] of customers) {
    await db.execute({
      sql: `INSERT INTO Customer (id, tenantId, name, phone, balance, credit_limit, is_active, isActive, is_frozen, cardUid, nfcCardId, nfc_card_id, mess_id)
            VALUES (?, 'tenant_askar_01', ?, ?, ?, ?, 1, 1, 0, ?, ?, ?, ?)`,
      args: [id, name, phone, bal, lim, cuid, nfcId, nfcSnake, mid]
    });
  }

  for (const [mmId, messId, custId] of [
    ['mm_1', MESS_SHARED, MURTAZA_ID],
    ['mm_2', MESS_SHARED, FAREED_ID],
    ['mm_3', MESS_SHARED, AMJAD_ID],
    ['mm_4', MESS_SHARED, NADEEM_ID],
    ['mm_5', MESS_FAREED, FAREED_ID],
  ]) {
    await db.execute({
      sql: `INSERT INTO MessMember (id, tenantId, mess_id, customer_id, role, is_active) VALUES (?, 'tenant_askar_01', ?, ?, 'MEMBER', 1)`,
      args: [mmId, messId, custId]
    });
  }

  for (const [tag, cid] of [
    ['04CDAA34D72A81', MURTAZA_ID],
    ['04EB2534D72A81', FAREED_ID],
    ['0468C833D72A81', AMJAD_ID],
    ['04C68633D72A81', NADEEM_ID],
  ]) {
    await db.execute({
      sql: `INSERT INTO NfcCard (tag_id, card_type, customer_id, mess_id, createdAt) VALUES (?, 'PERSONAL', ?, NULL, ?)`,
      args: [tag, cid, nowIso]
    });
  }

  // Exact ledger balances (PERSONAL + MESS_SHARE)
  const ledgers = [
    ['l_m_p', MURTAZA_ID, 0.700, null, 'PERSONAL'],
    ['l_m_m', MURTAZA_ID, 5.084, MESS_SHARED, 'MESS_SHARE'],
    ['l_f_p', FAREED_ID, 18.100, null, 'PERSONAL'],
    ['l_f_ms', FAREED_ID, 5.085, MESS_SHARED, 'MESS_SHARE'],
    ['l_f_mf', FAREED_ID, 2.650, MESS_FAREED, 'MESS_SHARE'],
    ['l_a_p', AMJAD_ID, 8.100, null, 'PERSONAL'],
    ['l_a_m', AMJAD_ID, 5.084, MESS_SHARED, 'MESS_SHARE'],
    ['l_n_p', NADEEM_ID, 33.800, null, 'PERSONAL'],
    ['l_n_m', NADEEM_ID, 5.084, MESS_SHARED, 'MESS_SHARE'],
  ];
  for (const [lid, cid, amt, mid, sub] of ledgers) {
    await db.execute({
      sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, mess_id, subledger_type)
            VALUES (?, 'tenant_askar_01', ?, ?, 'OPENING_BALANCE', 'Isolated Snapshot Seed', ?, 'SYNCED', ?, ?, ?, ?)`,
      args: [lid, cid, amt, amt, nowIso, nowIso, mid, sub]
    });
  }
});

after(async () => {
  try { await app?.close(); } catch {}
  try { dbMod?.db?.close?.(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test('1. Murtaza NFC lookup (cardUid=NULL) resolves via /api/customers, by-card, and findCustomerFast', async () => {
  const listRes = await app.inject({ method: 'GET', url: '/api/customers' });
  assert.equal(listRes.statusCode, 200);
  const customers = JSON.parse(listRes.body);
  buildCustomerCardIndex(customers);

  const fastMurtaza = findCustomerFast('04CDAA34D72A81', customers);
  assert.ok(fastMurtaza, 'findCustomerFast must match Murtaza by 04CDAA34D72A81');
  assert.equal(fastMurtaza.id, MURTAZA_ID);
  assert.equal(fastMurtaza.cardUid, '04CDAA34D72A81');
  assert.equal(fastMurtaza.personalBalance, 0.7);
  assert.equal(fastMurtaza.messShare, 5.084);

  const byCardRes = await app.inject({ method: 'GET', url: '/api/customers/by-card/04CDAA34D72A81' });
  assert.equal(byCardRes.statusCode, 200);
  const resolved = JSON.parse(byCardRes.body);
  assert.equal(resolved.id, MURTAZA_ID);
  assert.equal(resolved.mess_id, MESS_SHARED);
  assert.equal(resolved.messes.length, 1);
  assert.equal(resolved.messes[0].memberCount, 4);
});

test('2. Murtaza BD 0.100 Mess checkout WITHOUT Manager PIN blocks cleanly due to Nadeem (38.884 > 30) and writes 0 rows', async () => {
  const res = await app.inject({
    method: 'POST',
    url: '/api/sales/mess-checkout',
    headers: { 'x-pos-client': 'store-pos' },
    payload: {
      messId: MESS_SHARED,
      mess_id: MESS_SHARED,
      cardUid: '04CDAA34D72A81',
      shopperId: MURTAZA_ID,
      shopperName: 'Murtaza nass',
      totalAmount: 0.100,
      subtotal: 0.100,
      vatTotal: 0,
      items: [{ productId: 'prod_water_100', name: 'Water 500ml', quantity: 1, priceAtSale: 0.100, vatRateAtSale: 0 }]
    }
  });

  assert.equal(res.statusCode, 400);
  const body = JSON.parse(res.body);
  assert.equal(body.code, 'CREDIT_LIMIT_EXCEEDED');
  assert.equal(body.requiresManagerPin, true);
  assert.equal(body.exceededMembers[0].name, 'NADEEM FORMAN NASS');
  assert.equal(body.exceededMembers[0].currentDebt, 38.884);

  // Verify HardCreditLimitModal guard now surfaces Nadeem as the blocker
  const action = classifyCreditRejectResponse(body, {
    currentBalance: 20.337,
    saleAmount: 0.1,
    projectedBalance: 20.437,
    creditLimit: 30
  });
  assert.equal(action?.kind, 'CREDIT_LIMIT');
  if (action?.kind === 'CREDIT_LIMIT') {
    assert.equal(action.blockedMemberName, 'NADEEM FORMAN NASS');
  }

  const salesCheck = await dbMod.db.execute(`SELECT COUNT(*) AS c FROM Sale`);
  assert.equal(Number(salesCheck.rows[0].c), 0);
});

test('3. Murtaza BD 0.100 Mess checkout WITH Manager PIN override commits 1 Sale + 4 equal BD 0.025 splits', async () => {
  const res = await app.inject({
    method: 'POST',
    url: '/api/sales/mess-checkout',
    headers: { 'x-pos-client': 'store-pos', 'x-manager-pin': '1234' },
    payload: {
      messId: MESS_SHARED,
      mess_id: MESS_SHARED,
      cardUid: '04CDAA34D72A81',
      shopperId: MURTAZA_ID,
      shopperName: 'Murtaza nass',
      managerOverride: true,
      totalAmount: 0.100,
      subtotal: 0.100,
      vatTotal: 0,
      items: [{ productId: 'prod_water_100', name: 'Water 500ml', quantity: 1, priceAtSale: 0.100, vatRateAtSale: 0 }]
    }
  });

  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.success, true);
  assert.equal(body.splitAmount, 0.025);
  assert.equal(body.memberCount, 4);

  const balRes = await dbMod.db.execute({
    sql: `SELECT id, ROUND(balance, 3) AS balance FROM Customer WHERE id IN (?, ?, ?, ?)`,
    args: [MURTAZA_ID, FAREED_ID, AMJAD_ID, NADEEM_ID]
  });
  const balMap = new Map(balRes.rows.map(r => [r.id, Number(r.balance)]));
  assert.equal(balMap.get(MURTAZA_ID), 5.809);
  assert.equal(balMap.get(FAREED_ID), 25.860);
  assert.equal(balMap.get(AMJAD_ID), 13.209);
  assert.equal(balMap.get(NADEEM_ID), 38.909);
});

test('4. Murtaza BD 0.100 Personal purchase clears Fast-Lane guard and persists via /api/sales/sync', async () => {
  const now = Date.now();
  const fl = evaluateCreditFastLane({
    customer: { id: MURTAZA_ID, personalBalance: 0.700, currentBalance: 5.809, balance: 5.809, creditLimit: 30, isActive: true },
    saleTotal: 0.100,
    isMessCheckout: false,
    isManagerOverridden: false,
    lastVerifiedAtMs: now - 5000,
    nowMs: now
  });
  assert.equal(fl.approved, true);

  const syncRes = await app.inject({
    method: 'POST',
    url: '/api/sales/sync',
    headers: { 'x-pos-client': 'store-pos' },
    payload: {
      sales: [{
        id: 'sale_murtaza_pers_1',
        invoiceNo: 'INV-T1-900001',
        terminalId: 'T1',
        storeId: 'store_askar_01',
        paymentType: 'CREDIT',
        customerId: MURTAZA_ID,
        total: 0.100,
        subtotal: 0.100,
        items: [{ id: 'si_1', productId: 'prod_water_100', name: 'Water 500ml', quantity: 1, priceAtSale: 0.100, total_price: 0.100, vatRateAtSale: 0 }]
      }]
    }
  });
  assert.equal(syncRes.statusCode, 200);
  assert.equal(JSON.parse(syncRes.body).processed, 1);

  const cRes = await dbMod.db.execute({ sql: `SELECT ROUND(balance, 3) AS balance FROM Customer WHERE id = ?`, args: [MURTAZA_ID] });
  assert.equal(Number(cRes.rows[0].balance), 5.909);
});

test('5. Fareed Lala MULTI_MESS routes cleanly to FAREED MESS without PIN and to shared mess when explicit messId given', async () => {
  // 5A. FAREED MESS (1 member at 25.860 <= 30) succeeds with NO Manager PIN!
  const ownMessRes = await app.inject({
    method: 'POST',
    url: '/api/sales/mess-checkout',
    headers: { 'x-pos-client': 'store-pos' },
    payload: {
      messId: MESS_FAREED,
      mess_id: MESS_FAREED,
      cardUid: '04EB2534D72A81',
      shopperId: FAREED_ID,
      shopperName: 'MR FAREED LALA NASS',
      totalAmount: 0.200,
      subtotal: 0.200,
      vatTotal: 0,
      items: [{ productId: 'prod_water_100', name: 'Water 500ml', quantity: 2, priceAtSale: 0.100, vatRateAtSale: 0 }]
    }
  });
  assert.equal(ownMessRes.statusCode, 200);
  const ownBody = JSON.parse(ownMessRes.body);
  assert.equal(ownBody.messId, MESS_FAREED);
  assert.equal(ownBody.memberCount, 1);
  assert.equal(ownBody.splitAmount, 0.200);

  // 5B. MobileKhataScreen sync with explicit shared messId splits across all 4 roommates (never defaults to FAREED MESS)
  const mobSyncRes = await app.inject({
    method: 'POST',
    url: '/api/sales/sync',
    headers: { 'x-pos-client': 'f100-mobile-pos' },
    payload: [{
      id: 'sale_fareed_mob_shared_1',
      invoiceNo: 'INV-T2-900001',
      terminalId: 'T2',
      storeId: 'store_askar_01',
      paymentType: 'MESS_KHATA',
      customerId: FAREED_ID,
      messId: MESS_SHARED,
      mess_id: MESS_SHARED,
      groupName: 'NADEEM MULA LALA MURTHAZA MESS',
      shopperId: FAREED_ID,
      shopperName: 'MR FAREED LALA NASS',
      total: 0.400,
      subtotal: 0.400,
      items: [{ productId: 'prod_water_100', name: 'Water 500ml', quantity: 4, priceAtSale: 0.100, vatRateAtSale: 0 }]
    }]
  });
  assert.equal(mobSyncRes.statusCode, 200);
  const mobLed = await dbMod.db.execute({
    sql: `SELECT customerId, ROUND(amount, 3) AS amount, mess_id FROM KhataLedger WHERE sale_id = 'sale_fareed_mob_shared_1'`
  });
  assert.equal(mobLed.rows.length, 4);
  assert.ok(mobLed.rows.every(r => r.mess_id === MESS_SHARED && Number(r.amount) === 0.1));
});

test('6. Fareed Lala Personal BD 5.000 denies Fast-Lane (consolidated 26.160 + 5 > 27 safeCap) and matches /checkout 400 limit block', async () => {
  const now = Date.now();
  const fl = evaluateCreditFastLane({
    customer: { id: FAREED_ID, personalBalance: 18.100, currentBalance: 26.160, balance: 26.160, creditLimit: 30, isActive: true },
    saleTotal: 5.000,
    isMessCheckout: false,
    isManagerOverridden: false,
    lastVerifiedAtMs: now - 5000,
    nowMs: now
  });
  assert.equal(fl.approved, false);
  assert.equal(fl.reason, 'NEAR_OR_OVER_CREDIT_LIMIT');

  const liveRes = await app.inject({
    method: 'POST',
    url: '/checkout',
    headers: { 'x-pos-client': 'store-pos' },
    payload: {
      paymentType: 'CREDIT',
      customerId: FAREED_ID,
      total: 5.000,
      subtotal: 5.000,
      items: [{ productId: 'prod_water_100', name: 'Water 500ml', quantity: 50, priceAtSale: 0.100 }]
    }
  });
  assert.equal(liveRes.statusCode, 400);
  const liveBody = JSON.parse(liveRes.body);
  assert.equal(liveBody.code, 'CREDIT_LIMIT_EXCEEDED');
});

test('7. Raising Nadeem credit_limit above 39 BHD unblocks Murtaza BD 0.100 Mess checkout with ZERO Manager PIN', async () => {
  await dbMod.db.execute({ sql: `UPDATE Customer SET credit_limit = 50 WHERE id = ?`, args: [NADEEM_ID] });

  const res = await app.inject({
    method: 'POST',
    url: '/api/sales/mess-checkout',
    headers: { 'x-pos-client': 'store-pos' },
    payload: {
      messId: MESS_SHARED,
      mess_id: MESS_SHARED,
      cardUid: '04CDAA34D72A81',
      shopperId: MURTAZA_ID,
      shopperName: 'Murtaza nass',
      totalAmount: 0.100,
      subtotal: 0.100,
      vatTotal: 0,
      items: [{ productId: 'prod_water_100', name: 'Water 500ml', quantity: 1, priceAtSale: 0.100, vatRateAtSale: 0 }]
    }
  });
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.success, true);
  assert.equal(body.splitAmount, 0.025);
});

test('8. Fast snapshot preserves both intentional Fareed messes (FAREED MESS + NADEEM MULA LALA MURTHAZA MESS)', () => {
  const store = new Map();
  const prevWin = globalThis.window;
  const prevLs = globalThis.localStorage;
  globalThis.window = { location: { port: '3000' } };
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); }
  };

  try {
    saveCustomerFastSnapshot([{
      id: FAREED_ID,
      name: 'MR FAREED LALA NASS',
      nfcCardId: '04EB2534D72A81',
      cardUid: null,
      balance: 25.835,
      personalBalance: 18.100,
      messShare: 7.735,
      hasMessGroup: true,
      isDual: true,
      isMultiMess: true,
      mess_id: MESS_FAREED,
      messes: [
        { id: MESS_FAREED, group_name: 'FAREED MESS', memberCount: 1, totalBalance: 2.650, myShare: 2.650 },
        { id: MESS_SHARED, group_name: 'NADEEM MULA LALA MURTHAZA MESS', memberCount: 4, totalBalance: 20.337, myShare: 5.085 }
      ]
    }]);

    const loaded = loadCustomerFastSnapshot();
    assert.equal(loaded.length, 1);
    const snapFareed = loaded[0];
    assert.equal(snapFareed.isMultiMess, true);
    assert.equal(snapFareed.hasMessGroup, true);
    assert.equal(snapFareed.isDual, true);
    assert.equal(snapFareed.personalBalance, 18.1);
    assert.equal(snapFareed.messShare, 7.735);
    assert.equal(snapFareed.messes.length, 2);
    assert.deepEqual(snapFareed.messes.map((m) => m.id), [MESS_FAREED, MESS_SHARED]);
    assert.equal(findCustomerFast('04EB2534D72A81', loaded)?.id, FAREED_ID);
  } finally {
    globalThis.window = prevWin;
    globalThis.localStorage = prevLs;
  }
});
