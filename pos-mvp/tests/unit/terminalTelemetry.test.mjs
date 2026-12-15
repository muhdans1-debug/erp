import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import Fastify from 'fastify';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'askar_telemetry_'));
process.env.ASKAR_DATA_PATH = tmpDir;
process.env.DISABLE_TURSO_CLOUD = 'true';
process.env.DISABLE_EXTERNAL_SYNC = 'true';
process.env.ENABLE_TURSO_REPLICA = 'false';

let app;
let dbMod;
let logTerminalAction;
let getPendingTelemetryCount;
let flushTerminalTelemetry;

before(async () => {
  dbMod = await import('../../db.js');
  const resilienceRoutes = (await import('../../routes/resilience.js')).default;
  const telemetryMod = await import('../../src/services/terminalTelemetry.ts');
  logTerminalAction = telemetryMod.logTerminalAction;
  getPendingTelemetryCount = telemetryMod.getPendingTelemetryCount;
  flushTerminalTelemetry = telemetryMod.flushTerminalTelemetry;

  app = Fastify({ logger: false });
  await app.register(resilienceRoutes);
  await app.ready();
});

after(async () => {
  if (app) await app.close();
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test('POST /api/telemetry/actions persists terminal clicks and GET filters by customer/mess/q (requires Manager PIN)', async () => {
  const unauthRes = await app.inject({ method: 'GET', url: '/api/telemetry/actions' });
  assert.equal(unauthRes.statusCode, 401);

  const postRes = await app.inject({
    method: 'POST',
    url: '/api/telemetry/actions',
    headers: { 'x-pos-client': 'store-pos' },
    payload: {
      events: [
        {
          id: 'tal_test_1',
          terminalId: 'T1',
          eventType: 'UI_CLICK',
          actionLabel: 'CREDIT -> NADEEM MULA LALA MURTHAZA MESS',
          screen: 'credit_checkout_modal',
          customerId: 'ee5e80db-4b16-45de-9433-bb5702483be2',
          customerName: 'Murtaza nass',
          messId: 'mess_1796211553376_w636',
          messName: 'NADEEM MULA LALA MURTHAZA MESS',
          amount: 2.700,
          status: 'INFO',
          clientTs: '2026-12-13T12:25:00.000+03:00'
        },
        {
          id: 'tal_test_2',
          terminalId: 'T1',
          eventType: 'CHECKOUT_BLOCKED_SERVER',
          actionLabel: 'Server Limit Reject (NADEEM FORMAN NASS)',
          screen: 'pos',
          customerId: 'ee5e80db-4b16-45de-9433-bb5702483be2',
          customerName: 'Murtaza nass',
          messId: 'mess_1796211553376_w636',
          messName: 'NADEEM MULA LALA MURTHAZA MESS',
          amount: 2.700,
          status: 'BLOCKED',
          clientTs: '2026-12-13T12:25:01.000+03:00'
        }
      ]
    }
  });
  assert.equal(postRes.statusCode, 200);
  const postData = JSON.parse(postRes.body);
  assert.equal(postData.success, true);
  assert.equal(postData.stored, 2);

  // Idempotent duplicate insert ignored cleanly
  const dupRes = await app.inject({
    method: 'POST',
    url: '/api/telemetry/actions',
    headers: { 'x-pos-client': 'store-pos' },
    payload: {
      id: 'tal_test_1',
      terminalId: 'T1',
      eventType: 'UI_CLICK',
      actionLabel: 'duplicate'
    }
  });
  assert.equal(dupRes.statusCode, 200);

  const queryRes = await app.inject({
    method: 'GET',
    url: '/api/telemetry/actions?terminalId=T1&q=Murtaza',
    headers: { 'x-manager-pin': '9999', 'x-pos-client': 'store-pos' }
  });
  assert.equal(queryRes.statusCode, 200);
  const queryData = JSON.parse(queryRes.body);
  assert.equal(queryData.count, 2);
  assert.equal(queryData.actions[0].eventType, 'CHECKOUT_BLOCKED_SERVER');
  assert.equal(queryData.actions[1].eventType, 'UI_CLICK');
});

test('Client terminalTelemetry queues offline events and flushes via resilient backend fetch', async () => {
  const store = new Map();
  const prevWin = globalThis.window;
  const prevLs = globalThis.localStorage;
  const prevFetch = globalThis.fetch;

  globalThis.window = {
    location: { protocol: 'http:', hostname: '127.0.0.1', port: '3000', origin: 'http://127.0.0.1:3000' },
    navigator: { onLine: true }
  };
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); }
  };

  const postedBatches = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/api/telemetry/actions')) {
      const body = JSON.parse(init.body);
      postedBatches.push(body);
      const injectRes = await app.inject({
        method: 'POST',
        url: '/api/telemetry/actions',
        headers: { 'x-pos-client': 'store-pos' },
        payload: body
      });
      return new Response(injectRes.body, { status: injectRes.statusCode, headers: { 'content-type': 'application/json' } });
    }
    throw new Error('Unexpected fetch URL ' + url);
  };

  try {
    const ev = logTerminalAction({
      eventType: 'CHECKOUT_ATTEMPT',
      actionLabel: 'CASH Checkout Attempt',
      amount: 1.250,
      status: 'INFO'
    });
    assert.ok(ev?.id);
    assert.ok(getPendingTelemetryCount() >= 1);

    const flushed = await flushTerminalTelemetry(true);
    assert.ok(flushed >= 1);
    assert.equal(getPendingTelemetryCount(), 0);
    assert.equal(postedBatches.length, 1);

    const rows = await dbMod.db.execute({
      sql: `SELECT id, eventType FROM TerminalActionLog WHERE id = ?`,
      args: [ev.id]
    });
    assert.equal(rows.rows.length, 1);
    assert.equal(rows.rows[0].eventType, 'CHECKOUT_ATTEMPT');
  } finally {
    globalThis.window = prevWin;
    globalThis.localStorage = prevLs;
    globalThis.fetch = prevFetch;
  }
});

test('Capacitor native http://localhost asset shell is excluded and HTML 200 fallbacks cannot drop queued clicks', async () => {
  const { getResilientApiCandidates } = await import('../../src/utils/apiConfig.ts');
  const store = new Map([
    ['master_server_url', 'http://192.168.8.45:3000'],
    ['server_ip', '192.168.8.45']
  ]);
  const prevWin = globalThis.window;
  const prevLs = globalThis.localStorage;
  const prevFetch = globalThis.fetch;

  globalThis.window = {
    Capacitor: { isNativePlatform: () => true },
    location: { protocol: 'http:', hostname: 'localhost', port: '', origin: 'http://localhost', search: '' },
    navigator: { onLine: true }
  };
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); }
  };

  try {
    const candidates = getResilientApiCandidates();
    assert.ok(!candidates.includes('http://localhost'), 'Capacitor shell origin must not be an API candidate');
    assert.ok(!candidates.includes('http://localhost:3000'), 'Android device must not probe localhost:3000');
    assert.equal(candidates[0], 'http://192.168.8.45:3000');

    const hitUrls = [];
    globalThis.fetch = async (url, init) => {
      hitUrls.push(String(url));
      if (String(url).startsWith('http://192.168.8.45:3000')) {
        // Simulate first server accidentally returning an HTML SPA page (200 text/html)
        return new Response('<!doctype html><html></html>', { status: 200, headers: { 'content-type': 'text/html' } });
      }
      if (String(url).startsWith('https://askar-edge-api.layali-askar-pos.workers.dev')) {
        const injectRes = await app.inject({
          method: 'POST',
          url: '/api/telemetry/actions',
          headers: { 'x-pos-client': 'store-pos' },
          payload: JSON.parse(init.body)
        });
        return new Response(injectRes.body, { status: injectRes.statusCode, headers: { 'content-type': 'application/json' } });
      }
      throw new Error('Unexpected fetch ' + url);
    };

    const ev = logTerminalAction({ eventType: 'UI_CLICK', actionLabel: 'Test HTML Guard Click', status: 'INFO' });
    const flushed = await flushTerminalTelemetry(true);
    assert.ok(flushed >= 1);
    assert.equal(getPendingTelemetryCount(), 0);
    assert.equal(hitUrls.length, 2);

    const rows = await dbMod.db.execute({
      sql: `SELECT id FROM TerminalActionLog WHERE id = ?`,
      args: [ev.id]
    });
    assert.equal(rows.rows.length, 1);
  } finally {
    globalThis.window = prevWin;
    globalThis.localStorage = prevLs;
    globalThis.fetch = prevFetch;
  }
});
