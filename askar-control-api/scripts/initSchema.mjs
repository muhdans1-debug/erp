import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { createClient } from '@libsql/client';
import { CONTROL_SCHEMA_STATEMENTS } from '../src/schema.js';

function loadDevVars() {
  const varsPath = path.resolve(process.cwd(), '.dev.vars');
  if (!fs.existsSync(varsPath)) {
    throw new Error('Missing .dev.vars in askar-control-api');
  }
  const vars = {};
  for (const line of fs.readFileSync(varsPath, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq !== -1) vars[t.slice(0, eq).trim()] = t.slice(eq + 1).trim();
  }
  return vars;
}

const vars = loadDevVars();
const db = createClient({
  url: vars.CONTROL_TURSO_URL,
  authToken: vars.CONTROL_TURSO_AUTH_TOKEN
});

console.log('Applying Control Plane schema to askar-control-db...');
for (const sql of CONTROL_SCHEMA_STATEMENTS) {
  await db.execute(sql);
}

// Seed default session epoch = 1
await db.execute({
  sql: `INSERT OR IGNORE INTO ControlStateConfig (key, value) VALUES ('founder_session_epoch', '1')`,
  args: []
});

// Seed Tenant #1 and Store #1 (Askar Supermarket)
await db.execute({
  sql: `INSERT OR IGNORE INTO ControlTenant (id, name, planTier, status, ownerPhone, ownerEmail)
        VALUES ('tenant_askar_01', 'Askar Retail Group', 'FOUNDER_FLAGSHIP', 'ACTIVE', '+97333419279', 'muhdans1@gmail.com')`,
  args: []
});

await db.execute({
  sql: `INSERT OR IGNORE INTO ControlStore (id, tenantId, storeName, region, tursoDbName, tursoDbUrl, edgeApiUrl, pwaUrl, rolloutRing, licensed, healthStatus)
        VALUES ('store_askar_01', 'tenant_askar_01', 'Askar Supermarket (Flagship)', 'Bahrain', 'askar-pos-primary', ?, 'https://askar-edge-api.layali-askar-pos.workers.dev', 'https://askar-khata-pwa.vercel.app', 'RING_0_CANARY', 1, 'UNKNOWN')`,
  args: [vars.STORE01_TURSO_URL]
});

// Seed initial write-only ingest key hash for store_askar_01
if (vars.STORE01_INGEST_KEY_HASH && vars.INITIAL_STORE01_INGEST_KEY_PLAIN) {
  const prefix = vars.INITIAL_STORE01_INGEST_KEY_PLAIN.slice(0, 16);
  await db.execute({
    sql: `INSERT OR IGNORE INTO ControlIngestKey (id, storeId, keyPrefix, keyHash, scopes, isActive)
          VALUES ('key_store_askar_01_init', 'store_askar_01', ?, ?, 'telemetry:write', 1)`,
    args: [prefix, vars.STORE01_INGEST_KEY_HASH]
  });
}

// Record initialization SIEM event
await db.execute({
  sql: `INSERT OR IGNORE INTO SecuritySiemEvent (id, storeId, actor, eventType, severity, summary)
        VALUES ('siem_bootstrap_01', 'GLOBAL', 'FOUNDER_BOOTSTRAP', 'CONTROL_PLANE_INITIALIZED', 'INFO', 'Isolated askar-control-db schema initialized and Store #1 seeded.')`,
  args: []
});

// Seed Phase 2 Secret & Certificate Expiry Registry
const todayIso = new Date().toISOString().slice(0, 10);
const addDays = (d) => new Date(Date.now() + d * 86400 * 1000).toISOString().slice(0, 10);
const defaultSecrets = [
  ['sec_wa_token', 'store_askar_01', 'WHATSAPP_TOKEN', 'Messaging API', 'Meta Cloud API', todayIso, addDays(60), 60, 'System user / permanent WhatsApp Business token for receipts & daily owner report'],
  ['sec_turso_platform', 'GLOBAL', 'TURSO_PLATFORM_API_TOKEN', 'Platform Provisioner', 'Turso Cloud', todayIso, addDays(90), 90, 'Mints new per-store databases & tokens'],
  ['sec_turso_store01', 'store_askar_01', 'STORE01_TURSO_AUTH_TOKEN', 'Store Database JWT', 'Turso LibSQL', todayIso, addDays(180), 180, 'Primary Turso DB token for Askar Supermarket'],
  ['sec_fcm_v1', 'store_askar_01', 'FCM_SERVICE_ACCOUNT_JSON', 'Android Push Key', 'Firebase / Google', todayIso, addDays(365), 365, 'HTTP v1 push notification key for Layali Customer APK'],
  ['sec_vapid', 'store_askar_01', 'VAPID_PRIVATE_KEY', 'Web Push Keypair', 'Web Push Standard', todayIso, addDays(365), 365, 'Browser PWA push notification signing key'],
  ['sec_apk_keystore', 'GLOBAL', 'LAYALI_RELEASE_KEYSTORE', 'APK Signing Certificate', 'Android Release Keystore', '2026-01-01', '2053-01-01', 3650, 'Cert SHA-256: 52:18:30:ED:83:5F:A0:E3:BE:9B... (never lose!)'],
  ['sec_control_jwt', 'GLOBAL', 'CONTROL_JWT_SECRET', 'Control Plane Signing', 'Cloudflare Secret', todayIso, addDays(90), 90, 'Signs 15m Founder Control Plane session JWTs'],
  ['sec_ingest_store01', 'store_askar_01', 'CONTROL_INGEST_KEY', 'Store Telemetry Key', 'Askar Control API', todayIso, addDays(90), 90, 'Write-only key for POS-LENOVO-MASTER heartbeats & SIEM']
];

for (const row of defaultSecrets) {
  await db.execute({
    sql: `INSERT OR IGNORE INTO SecretRotationRegistry (id, storeId, secretName, category, provider, lastRotatedAt, expiresAt, rotationIntervalDays, notes)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: row
  });
}

// Seed Phase 4 Feature Flags for Store #1 & GitOps Release Rings
await db.execute({
  sql: `INSERT OR IGNORE INTO StoreFeatureFlags (storeId, flagsJson, updatedBy)
        VALUES ('store_askar_01', ?, 'FOUNDER_BOOTSTRAP')`,
  args: [
    JSON.stringify({
      DualWalletMess: true,
      BenefitPay: true,
      ScaleBarcodeParser: true,
      VoiceCheckout: true,
      MaintenanceMode: false,
      SubscriptionSuspended: false
    })
  ]
});

const defaultReleases = [
  ['rel_pos_mvp', 'pos-mvp', '2026.12.07', '2026.12.07-canary', 100, 'RING_1_PILOT', 0, 'Phase 3 Bank Ledger Merkle Proofs + Phase 4 Ed25519 Remote Control Receiver'],
  ['rel_khata_pwa', 'askar-khata-pwa', '1.4.7', '1.4.7', 100, 'RING_2_GA', 0, 'APK v1.4.7 Card Freeze Hardening + Telemetry Beacon'],
  ['rel_admin_dash', 'askar-admin-dashboard', '2026.12.07', '2026.12.07', 100, 'RING_2_GA', 0, 'Hardened Store Owner Operations Portal']
];
for (const r of defaultReleases) {
  await db.execute({
    sql: `INSERT OR IGNORE INTO ReleaseRingConfig (id, appTarget, stableVersion, canaryVersion, minSupportedVersionCode, rolloutStage, paused, releaseNotes, updatedBy)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'FOUNDER_BOOTSTRAP')`,
    args: r
  });
}

console.log('Control DB schema & Store #1 seed complete. ID:', crypto.randomUUID().slice(0, 8));
process.exit(0);
