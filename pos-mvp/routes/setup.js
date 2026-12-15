import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { db, dataDir, localDbPath, reinitializeTursoCloudClient } from '../db.js';
import {
  getStoreEnvPath,
  isStoreConfigured,
  writeStoreEnv
} from '../utils/envLoader.js';
import { getActiveStoreEntitlements } from '../services/controlCommandExecutor.js';
import { l1ProductCache } from '../services/l1ProductCache.js';
import { GCC_STARTER_CATALOG_BH } from '../shared/catalogSeedBh.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const POS_ROOT = path.resolve(__dirname, '..');

function getVersionInfo() {
  try {
    const vPath = path.join(POS_ROOT, 'version.json');
    if (fs.existsSync(vPath)) {
      return JSON.parse(fs.readFileSync(vPath, 'utf8'));
    }
  } catch {}
  return { version: '1.0.0', commit: 'local' };
}

async function seedStarterGccCatalog(storeId) {
  let inserted = 0;
  let skipped = 0;
  await db.execute({
    sql: `INSERT OR IGNORE INTO Distributor (id, tenantId, name, whatsappNumber, contactEmail)
          VALUES ('dist_gcc_starter', ?, 'GCC Coldstore Supply', '97317000000', 'orders@gccsupply.bh')`,
    args: [process.env.TENANT_ID || 'tenant_1']
  });

  for (const item of GCC_STARTER_CATALOG_BH) {
    try {
      const existing = await db.execute({
        sql: `SELECT id FROM Product WHERE barcode = ? LIMIT 1`,
        args: [item.barcode]
      });
      if (existing.rows?.length) {
        skipped += 1;
        continue;
      }
      const vatPct = Number(item.vatRate ?? 0);
      await db.execute({
        sql: `INSERT INTO Product (
                id, tenantId, barcode, name, name_ar, category,
                purchasePrice, unitCost, sellingPrice, taxRate, vatRate, stockQuantity,
                minThreshold, maxThreshold, supplierName, distributorId, plu_code, is_weighed_item,
                updatedAt
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 24, ?, ?, 'GCC Coldstore Supply', 'dist_gcc_starter', ?, ?, datetime('now'))`,
        args: [
          `sku_${crypto.randomUUID().slice(0, 12)}`,
          process.env.TENANT_ID || 'tenant_1',
          item.barcode,
          item.name,
          item.name_ar || null,
          item.category || 'GROCERY',
          Number(item.purchasePrice || 0),
          Number(item.purchasePrice || 0),
          Number(item.sellingPrice || 0),
          Number((vatPct / 100).toFixed(4)),
          vatPct,
          Number(item.minThreshold ?? 6),
          Number(item.maxThreshold ?? 48),
          item.pluCode || null,
          item.isWeighedItem ? 1 : 0
        ]
      });
      inserted += 1;
    } catch {
      skipped += 1;
    }
  }
  await l1ProductCache.warmUp().catch(() => {});
  return { inserted, skipped, total: GCC_STARTER_CATALOG_BH.length, storeId };
}

function saveFeatureFlagsEnvelope(storeId, planTier, flags, brandProfile) {
  try {
    const flagsFile = path.join(dataDir, 'control_feature_flags.json');
    fs.writeFileSync(
      flagsFile,
      JSON.stringify(
        {
          storeId,
          planTier,
          flags: flags || {},
          brandProfile: brandProfile || null,
          lastSyncedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        },
        null,
        2
      ),
      'utf8'
    );
  } catch {}
}

async function persistStoreSettings(settings = {}) {
  for (const [k, v] of Object.entries(settings)) {
    if (v === undefined || v === null) continue;
    await db.execute({
      sql: `INSERT INTO StoreSetting (key, value, updatedAt)
            VALUES (?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updatedAt = CURRENT_TIMESTAMP`,
      args: [k, String(v)]
    }).catch(() => {});
  }
}

async function ensureTenantAndStoreRows(tenantId, storeId, storeName) {
  await db.execute({
    sql: `INSERT OR IGNORE INTO Tenant (id, name) VALUES (?, ?)`,
    args: [tenantId, storeName]
  }).catch(() => {});
  await db.execute({
    sql: `INSERT OR IGNORE INTO Store (id, tenantId, code, name) VALUES (?, ?, ?, ?)`,
    args: [storeId, tenantId, storeId.slice(0, 16).toUpperCase(), storeName]
  }).catch(() => {});
}

export default async function setupRoutes(fastify, opts = {}) {
  // 1. Check whether store has completed All-in-One Setup
  fastify.get('/api/setup/status', async () => {
    const entitlements = getActiveStoreEntitlements();
    let productCount = 0;
    let customerCount = 0;
    let storeNameSetting = null;
    try {
      const [pRes, cRes, sRes] = await Promise.all([
        db.execute('SELECT COUNT(*) as cnt FROM Product'),
        db.execute('SELECT COUNT(*) as cnt FROM Customer'),
        db.execute(`SELECT value FROM StoreSetting WHERE key = 'store_display_name' LIMIT 1`)
      ]);
      productCount = Number(pRes.rows?.[0]?.cnt ?? pRes.rows?.[0]?.[0] ?? 0);
      customerCount = Number(cRes.rows?.[0]?.cnt ?? cRes.rows?.[0]?.[0] ?? 0);
      storeNameSetting = sRes.rows?.[0]?.value || null;
    } catch {}

    const ver = getVersionInfo();
    return {
      success: true,
      configured: isStoreConfigured(),
      storeId: process.env.STORE_ID || entitlements.storeId || 'store_askar_01',
      storeName:
        process.env.STORE_NAME ||
        storeNameSetting ||
        entitlements.brandProfile?.displayName ||
        'Layali Supermarket',
      planTier: entitlements.planTier,
      rolloutRing: entitlements.rolloutRing,
      deploymentMode: process.env.DEPLOYMENT_MODE || (entitlements.flags?.localEdgeServer ? 'HYBRID_EDGE' : 'SERVERLESS'),
      dataDir,
      storeEnvPath: getStoreEnvPath(),
      isDesktopApp: process.env.ASKAR_DESKTOP_APP === '1',
      hasSeparateAdminDashboard: Boolean(entitlements.flags?.localEdgeServer),
      productCount,
      customerCount,
      version: ver.version || '1.0.0',
      controlPlaneUrl:
        process.env.CONTROL_PLANE_URL || 'https://askar-control-api.layali-askar-pos.workers.dev'
    };
  });

  // 2. Activate using 8-character Activation Code (ASK-XXXX-XX) from Askar Control Plane
  fastify.post('/api/setup/activate-code', async (request, reply) => {
    const body = request.body || {};
    const code = String(body.code || '').trim();
    const controlUrl = String(
      body.controlPlaneUrl ||
        process.env.CONTROL_PLANE_URL ||
        'https://askar-control-api.layali-askar-pos.workers.dev'
    ).replace(/\/$/, '');

    if (!code || code.replace(/[^A-Za-z0-9]/g, '').length < 6) {
      return reply.status(400).send({
        success: false,
        error: 'Enter your 8-character Activation Code (e.g. ASK-ABCD-23).'
      });
    }

    let remoteData;
    try {
      const res = await fetch(`${controlUrl}/public/activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code,
          deviceName: String(body.deviceName || os.hostname() || 'Askar-One-PC')
        })
      });
      remoteData = await res.json().catch(() => null);
      if (!res.ok || !remoteData?.success) {
        return reply.status(res.status || 400).send({
          success: false,
          error: remoteData?.error || `Activation failed (HTTP ${res.status}).`
        });
      }
    } catch (err) {
      return reply.status(502).send({
        success: false,
        error: `Could not reach Askar Activation Server: ${err?.message || 'Network error'}`
      });
    }

    const envUpdates = {
      STORE_ACTIVATED: 'true',
      TENANT_ID: remoteData.tenantId,
      STORE_ID: remoteData.storeId,
      STORE_NAME: remoteData.storeName,
      PLAN_TIER: remoteData.planTier,
      DEPLOYMENT_MODE: remoteData.deploymentMode || 'SERVERLESS',
      TURSO_DATABASE_URL: remoteData.tursoDbUrl || '',
      TURSO_AUTH_TOKEN: remoteData.tursoAuthToken || '',
      CONTROL_PLANE_URL: remoteData.controlPlaneUrl || controlUrl,
      CONTROL_INGEST_KEY: remoteData.controlIngestKey || ''
    };
    const envPath = writeStoreEnv(envUpdates);
    const activeCloudClient = reinitializeTursoCloudClient();
    saveFeatureFlagsEnvelope(
      remoteData.storeId,
      remoteData.planTier,
      remoteData.featureFlags,
      remoteData.brandProfile
    );
    await ensureTenantAndStoreRows(remoteData.tenantId, remoteData.storeId, remoteData.storeName);
    await persistStoreSettings({
      store_id: remoteData.storeId,
      store_display_name: remoteData.storeName,
      store_phone: remoteData.brandProfile?.phone || '',
      store_vat_trn: remoteData.brandProfile?.vatNumber || ''
    });

    let seedSummary = null;
    if (body.seedCatalog !== false) {
      const pCountRes = await db.execute('SELECT COUNT(*) as cnt FROM Product').catch(() => null);
      const count = Number(pCountRes?.rows?.[0]?.cnt ?? pCountRes?.rows?.[0]?.[0] ?? 0);
      if (count === 0) {
        seedSummary = await seedStarterGccCatalog(remoteData.storeId);
      }
    }

    return {
      success: true,
      storeId: remoteData.storeId,
      tenantId: remoteData.tenantId,
      storeName: remoteData.storeName,
      planTier: remoteData.planTier,
      deploymentMode: remoteData.deploymentMode,
      envPath,
      seedSummary,
      cloudSyncActive: Boolean(activeCloudClient),
      restartRecommended: Boolean(remoteData.tursoDbUrl && !activeCloudClient)
    };
  });

  // 3. Offline Quick-Start Setup (Starter coldstore setup without internet or .env editing)
  fastify.post('/api/setup/quick-start', async (request, reply) => {
    const body = request.body || {};
    const storeName = String(body.storeName || '').trim();
    const ownerPin = String(body.ownerPin || '0000').trim();
    const phone = String(body.phone || '').trim();
    const vatTrn = String(body.vatTrn || '').trim();
    const requestedTier = String(body.planTier || 'PLAN1_STARTER').trim().toUpperCase();
    const planTier = ['PLAN1_STARTER', 'PLAN2_LIVE_EYE', 'PLAN3_AUTOPILOT', 'ENTERPRISE'].includes(requestedTier)
      ? requestedTier
      : 'PLAN1_STARTER';

    if (!storeName || storeName.length < 2) {
      return reply.status(400).send({ success: false, error: 'Store name is required.' });
    }
    if (!/^\d{4,6}$/.test(ownerPin)) {
      return reply.status(400).send({ success: false, error: 'Owner PIN must be 4-6 digits.' });
    }

    const slug =
      storeName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 24) || 'my_store';
    const storeId = `store_${slug}`;
    const tenantId = `tenant_${slug}`;
    const deploymentMode = planTier === 'PLAN1_STARTER' ? 'SERVERLESS' : 'HYBRID_EDGE';

    const envPath = writeStoreEnv({
      STORE_ACTIVATED: 'true',
      TENANT_ID: tenantId,
      STORE_ID: storeId,
      STORE_NAME: storeName,
      PLAN_TIER: planTier,
      DEPLOYMENT_MODE: deploymentMode,
      DISABLE_MDNS: planTier === 'PLAN1_STARTER' ? 'true' : 'false'
    });
    // Clear any stale pre-setup feature flag cache so active entitlements derive cleanly from chosen planTier
    try {
      const staleFlags = path.join(dataDir, 'control_feature_flags.json');
      if (fs.existsSync(staleFlags)) fs.unlinkSync(staleFlags);
    } catch {}

    await ensureTenantAndStoreRows(tenantId, storeId, storeName);
    await persistStoreSettings({
      store_id: storeId,
      store_display_name: storeName,
      store_phone: phone,
      store_vat_trn: vatTrn,
      manager_pin: ownerPin
    });

    // Update or create Admin employee with the chosen Owner PIN
    try {
      const existingMgr = await db.execute(
        `SELECT id FROM Employee WHERE role IN ('ADMIN', 'MANAGER') LIMIT 1`
      );
      if (existingMgr.rows?.length) {
        await db.execute({
          sql: `UPDATE Employee SET pin_code = ?, tenantId = ? WHERE id = ?`,
          args: [ownerPin, tenantId, existingMgr.rows[0].id]
        });
      } else {
        await db.execute({
          sql: `INSERT OR IGNORE INTO Employee (id, tenantId, name, pin_code, role, is_active)
                VALUES (?, ?, 'Store Owner', ?, 'ADMIN', 1)`,
          args: [`emp_owner_${slug}`, tenantId, ownerPin]
        });
      }
    } catch {}

    let seedSummary = null;
    if (body.seedGccCatalog !== false) {
      seedSummary = await seedStarterGccCatalog(storeId);
    }

    return {
      success: true,
      storeId,
      tenantId,
      storeName,
      planTier,
      deploymentMode,
      envPath,
      seedSummary
    };
  });

  // 4. Pair as Secondary Counter against an Existing Master Box on LAN
  fastify.post('/api/setup/pair-lan', async (request, reply) => {
    const body = request.body || {};
    const rawUrl = String(body.masterUrl || '').trim().replace(/\/$/, '');
    if (!rawUrl || !/^https?:\/\/.+/i.test(rawUrl)) {
      return reply.status(400).send({ success: false, error: 'Valid Master Box URL (e.g. http://192.168.1.50:3000) required.' });
    }
    try {
      const probe = await fetch(`${rawUrl}/api/health`);
      if (!probe.ok) {
        return reply.status(502).send({ success: false, error: `Master Box responded HTTP ${probe.status}` });
      }
      const healthData = await probe.json().catch(() => ({}));
      const storeId = String(body.storeId || healthData.storeId || process.env.STORE_ID || 'store_1');
      const storeName = String(body.storeName || healthData.storeName || 'Askar Master Store');
      writeStoreEnv({
        STORE_ACTIVATED: 'true',
        STORE_ID: storeId,
        STORE_NAME: storeName,
        MASTER_SERVER_URL: rawUrl,
        PLAN_TIER: healthData.planTier || 'PLAN2_LIVE_EYE',
        DEPLOYMENT_MODE: 'HYBRID_EDGE'
      });
      return {
        success: true,
        masterUrl: rawUrl,
        storeId,
        storeName
      };
    } catch (err) {
      return reply.status(502).send({
        success: false,
        error: `Cannot reach Master Box at ${rawUrl}: ${err?.message || 'Connection failed'}`
      });
    }
  });

  // 5. On-Demand 1-Click GCC Catalog Seed
  fastify.post('/api/setup/seed-catalog', async () => {
    const storeId = process.env.STORE_ID || 'store_1';
    const seedSummary = await seedStarterGccCatalog(storeId);
    return { success: true, ...seedSummary };
  });

  // 6. Unified Device, Backup, Sync & Version Status (All-in-One Top Bar Pill)
  fastify.get('/api/setup/devices-status', async () => {
    const entitlements = getActiveStoreEntitlements();
    const ver = getVersionInfo();
    const getSyncStatusFn = typeof opts.getSyncStatus === 'function' ? opts.getSyncStatus : null;
    const getCloudBackoffFn = typeof opts.getCloudSyncBackoffStatus === 'function' ? opts.getCloudSyncBackoffStatus : null;
    const getLatestBackupFn = typeof opts.getLatestBackup === 'function' ? opts.getLatestBackup : null;

    let walBytes = 0;
    try {
      const walPath = `${localDbPath}-wal`;
      if (fs.existsSync(walPath)) walBytes = fs.statSync(walPath).size;
    } catch {}

    let latestBackup = null;
    try {
      latestBackup = getLatestBackupFn ? getLatestBackupFn() : null;
    } catch {}

    let printerConfig = { mode: 'BROWSER_OR_ESC_POS', paperWidthMm: 80 };
    try {
      const prRes = await db.execute(
        `SELECT key, value FROM StoreSetting WHERE key IN ('printer_ip', 'printer_width', 'store_display_name')`
      );
      for (const r of prRes.rows || []) {
        if (r.key === 'printer_ip') printerConfig.ip = r.value;
        if (r.key === 'printer_width') printerConfig.paperWidthMm = Number(r.value) || 80;
        if (r.key === 'store_display_name') printerConfig.storeDisplayName = r.value;
      }
    } catch {}

    // Non-blocking remote manifest check with short timeout
    let updateInfo = {
      currentVersion: ver.version || '1.0.0',
      targetVersion: ver.version || '1.0.0',
      updateAvailable: false,
      autoUpdateAllowed: false,
      rolloutRing: entitlements.rolloutRing
    };
    const storeId = process.env.STORE_ID || entitlements.storeId;
    const controlUrl = (
      process.env.CONTROL_PLANE_URL || 'https://askar-control-api.layali-askar-pos.workers.dev'
    ).replace(/\/$/, '');

    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 1800);
      const manifestRes = await fetch(
        `${controlUrl}/public/release-manifest/${encodeURIComponent(storeId)}?version=${encodeURIComponent(updateInfo.currentVersion)}`,
        { signal: ac.signal }
      ).finally(() => clearTimeout(timer));
      if (manifestRes.ok) {
        const m = await manifestRes.json().catch(() => null);
        if (m?.success && m.targetVersion) {
          updateInfo = {
            currentVersion: updateInfo.currentVersion,
            targetVersion: m.targetVersion,
            updateAvailable:
              Boolean(m.autoUpdateAllowed) &&
              String(m.targetVersion).trim() !== String(updateInfo.currentVersion).trim(),
            autoUpdateAllowed: Boolean(m.autoUpdateAllowed),
            rolloutRing: m.rolloutRing || entitlements.rolloutRing
          };
        }
      }
    } catch {}

    return {
      success: true,
      configured: isStoreConfigured(),
      isDesktopApp: process.env.ASKAR_DESKTOP_APP === '1',
      storeId,
      storeName: process.env.STORE_NAME || printerConfig.storeDisplayName || 'Layali Supermarket',
      planTier: entitlements.planTier,
      rolloutRing: entitlements.rolloutRing,
      flags: entitlements.flags,
      dataDir,
      walSizeMb: Number((walBytes / (1024 * 1024)).toFixed(2)),
      sync: getSyncStatusFn ? getSyncStatusFn() : null,
      cloudBackoff: getCloudBackoffFn ? getCloudBackoffFn() : null,
      latestBackup,
      printer: printerConfig,
      updateInfo
    };
  });
}
