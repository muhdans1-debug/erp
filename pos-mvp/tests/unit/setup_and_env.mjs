import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';

// Set an isolated ASKAR_DATA_PATH before importing db.js/envLoader.js
const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'askar_setup_unit_'));
process.env.ASKAR_DATA_PATH = tempDataDir;

const { resolveDataDir, getStoreEnvPath, writeStoreEnv, loadAskarEnv } = await import('../../utils/envLoader.js');
const { initDatabase, reinitializeTursoCloudClient } = await import('../../db.js');
const { resolveStoreWhatsAppContext, buildTieredAgingReminderMessage } = await import('../../services/whatsappService.js');
const setupRoutes = (await import('../../routes/setup.js')).default;

test('envLoader isolates ASKAR_DATA_PATH and persists store.env atomically', () => {
  assert.equal(resolveDataDir(), path.resolve(tempDataDir));
  const envFile = writeStoreEnv({
    STORE_ACTIVATED: 'true',
    STORE_ID: 'store_unit_demo',
    PLAN_TIER: 'PLAN1_STARTER'
  });
  assert.equal(envFile, getStoreEnvPath());
  assert.equal(fs.existsSync(envFile), true);
  delete process.env.STORE_ID;
  loadAskarEnv();
  assert.equal(process.env.STORE_ID, 'store_unit_demo');
});

test('setup routes handle status, quick-start, GCC seed, and unified device status', async (t) => {
  await initDatabase();
  const app = Fastify({ logger: false });
  await app.register(setupRoutes, {
    getSyncStatus: () => ({ mode: 'STANDALONE', online: true }),
    getCloudSyncBackoffStatus: () => ({ inBackoff: false }),
    getLatestBackup: () => null
  });
  t.after(async () => {
    await app.close();
  });

  const statusRes = await app.inject({ method: 'GET', url: '/api/setup/status' });
  assert.equal(statusRes.statusCode, 200);
  const statusJson = statusRes.json();
  assert.equal(statusJson.success, true);
  assert.equal(statusJson.dataDir, path.resolve(tempDataDir));

  const quickRes = await app.inject({
    method: 'POST',
    url: '/api/setup/quick-start',
    payload: {
      storeName: 'Unit Test Coldstore',
      ownerPin: '1234',
      phone: '+973 3900 1122',
      planTier: 'PLAN1_STARTER',
      seedGccCatalog: true
    }
  });
  assert.equal(quickRes.statusCode, 200);
  const quickJson = quickRes.json();
  assert.equal(quickJson.success, true);
  assert.equal(quickJson.storeId, 'store_unit_test_coldstore');
  assert.ok(quickJson.seedSummary.inserted > 0);

  // Re-seeding must be idempotent and skip duplicates
  const reseedRes = await app.inject({ method: 'POST', url: '/api/setup/seed-catalog' });
  assert.equal(reseedRes.statusCode, 200);
  const reseedJson = reseedRes.json();
  assert.equal(reseedJson.inserted, 0);
  assert.ok(reseedJson.skipped > 0);

  const devicesRes = await app.inject({ method: 'GET', url: '/api/setup/devices-status' });
  assert.equal(devicesRes.statusCode, 200);
  const devicesJson = devicesRes.json();
  assert.equal(devicesJson.success, true);
  assert.equal(devicesJson.dataDir, path.resolve(tempDataDir));
  assert.equal(devicesJson.sync.online, true);
});

test('WhatsApp branding and PWA URL isolation scopes non-flagship stores cleanly', () => {
  const ctx = resolveStoreWhatsAppContext({
    storeId: 'store_alnoor_riffa',
    brandProfile: { displayName: 'Al Noor Coldstore' }
  });
  assert.equal(ctx.isFlagship, false);
  assert.equal(ctx.displayName, 'Al Noor Coldstore');
  assert.equal(
    ctx.appendStoreQuery('https://askar-khata-pwa.vercel.app/tab/cust1?pair=tok1'),
    'https://askar-khata-pwa.vercel.app/tab/cust1?pair=tok1&store=store_alnoor_riffa'
  );

  const rem = buildTieredAgingReminderMessage(
    { id: 'cust_alnoor_1', name: 'Ali', balance: 12.5 },
    { agingRisk: 'HEALTHY', maxDebtAgeDays: 5 },
    { storeId: 'store_alnoor_riffa', brandProfile: { displayName: 'Al Noor Coldstore' } }
  );
  assert.ok(rem.statementUrl.endsWith('?store=store_alnoor_riffa'));
  assert.ok(!rem.message.includes('Layali Askar'));
  assert.ok(rem.message.includes('Al Noor Coldstore'));

  const flagshipCtx = resolveStoreWhatsAppContext({ storeId: 'store_askar_01' });
  assert.equal(flagshipCtx.isFlagship, true);
  assert.equal(flagshipCtx.appendStoreQuery('https://askar-khata-pwa.vercel.app/tab/c1'), 'https://askar-khata-pwa.vercel.app/tab/c1');
  assert.equal(typeof reinitializeTursoCloudClient, 'function');
});
