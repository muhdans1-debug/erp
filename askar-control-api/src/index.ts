import { Hono } from 'hono';
import { createClient, type Client } from '@libsql/client/web';
import {
  sha256Hex,
  verifyPbkdf2Password,
  signFounderJwt,
  verifyFounderJwt,
  deriveMerchantJwtSecret,
  signMerchantJwt,
  verifyMerchantJwt,
  type FounderJwtPayload
} from './crypto';
import { runBlackboxCanaries } from './probes';
import {
  randomChallengeB64Url,
  generateBase32Secret,
  verifyTotpCode,
  verifyWebAuthnAssertion
} from './mfa';
import { signControlCommandEd25519, buildCanonicalCommandPayload } from './ed25519';
import {
  sendFounderMorningDigest,
  dispatchP1FounderAlertIfNeeded,
  sendWhatsAppMessage,
  sendFounderWhatsAppText
} from './digest';
import { ControlStreamHub, type StreamEventFrame } from './durable/ControlStreamHub';
import {
  TIER_PRESETS,
  ORDERED_TIER_IDS,
  normalizePlanTier,
  getTierPreset,
  buildTierFeatureFlags,
  sanitizeBrandProfile
} from './tiers';
import { bootstrapStoreDatabase } from './storeSchema';
import { GCC_STARTER_CATALOG_BH, getCatalogSeedSummary } from './catalogSeedBh';

export { ControlStreamHub };

const VALID_ROLLOUT_RINGS = [
  'RING_0_CANARY',
  'RING_1_PILOT',
  'RING_2_GA',
  'RING_3_PINNED_FLAGSHIP'
] as const;

const VALID_BILLING_STATUSES = [
  'TRIAL',
  'ACTIVE',
  'PAST_DUE_GRACE',
  'SOFT_LOCKED',
  'HARD_SUSPENDED'
] as const;

type BillingStatus = (typeof VALID_BILLING_STATUSES)[number];

function resolveEffectiveRolloutRing(storeId: string, rawRing?: unknown): string {
  const clean = String(rawRing || '').trim();
  if ((VALID_ROLLOUT_RINGS as readonly string[]).includes(clean)) {
    return clean;
  }
  return storeId === 'store_askar_01' ? 'RING_3_PINNED_FLAGSHIP' : 'RING_0_CANARY';
}

function normalizeBillingStatus(raw?: unknown): BillingStatus {
  const clean = String(raw || '').trim().toUpperCase();
  if ((VALID_BILLING_STATUSES as readonly string[]).includes(clean)) {
    return clean as BillingStatus;
  }
  return 'ACTIVE';
}

export interface Env {
  CONTROL_TURSO_URL: string;
  CONTROL_TURSO_AUTH_TOKEN: string;
  CONTROL_JWT_SECRET: string;
  MERCHANT_JWT_SECRET?: string;
  CONTROL_FOUNDER_EMAIL: string;
  CONTROL_FOUNDER_PASS_HASH: string;
  CONTROL_STREAM_HUB?: DurableObjectNamespace;
  CONTROL_ED25519_PRIVATE_KEY_JWK?: string;
  CONTROL_ED25519_KEY_ID?: string;
  TURSO_PLATFORM_API_TOKEN?: string;
  TURSO_ORG_NAME?: string;
  WHATSAPP_TOKEN?: string;
  WHATSAPP_PHONE_NUMBER_ID?: string;
  WHATSAPP_OTP_TEMPLATE?: string;
  FOUNDER_ALERT_PHONE?: string;
  ALLOWED_CONTROL_ORIGINS?: string;
  STORE01_TURSO_URL?: string;
  STORE01_TURSO_READ_TOKEN?: string;
  EDGE_API?: Fetcher;
  ENVIRONMENT?: string;
}

type Variables = {
  founder: FounderJwtPayload;
};

const app = new Hono<{ Bindings: Env; Variables: Variables }>();

function getDb(env: Env): Client {
  return createClient({
    url: env.CONTROL_TURSO_URL,
    authToken: env.CONTROL_TURSO_AUTH_TOKEN
  });
}

function getStoreReadDb(env: Env, scope = 'store_askar_01'): { db: Client | null; storeId: string } {
  const targetStoreId = !scope || scope === 'global' ? 'store_askar_01' : scope;
  if (targetStoreId === 'store_askar_01' && env.STORE01_TURSO_URL && env.STORE01_TURSO_READ_TOKEN) {
    return {
      storeId: targetStoreId,
      db: createClient({
        url: env.STORE01_TURSO_URL,
        authToken: env.STORE01_TURSO_READ_TOKEN
      })
    };
  }
  return { storeId: targetStoreId, db: null };
}

function getHubStub(env: Env): DurableObjectStub | null {
  if (!env.CONTROL_STREAM_HUB) return null;
  const id = env.CONTROL_STREAM_HUB.idFromName('global-control-hub-v1');
  return env.CONTROL_STREAM_HUB.get(id);
}

async function emitToHub(env: Env, frame: Omit<StreamEventFrame, 'timestamp'> & { timestamp?: string }) {
  const stub = getHubStub(env);
  if (!stub) return;
  try {
    await stub.fetch('https://hub-internal/emit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...frame, timestamp: frame.timestamp || new Date().toISOString() })
    });
  } catch {}
}

async function pushCommandToHub(env: Env, storeId: string, command: any): Promise<number> {
  const stub = getHubStub(env);
  if (!stub) return 0;
  try {
    const res = await stub.fetch('https://hub-internal/push-command', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ storeId, command })
    });
    const data = (await res.json().catch(() => ({}))) as { pushedCount?: number };
    return Number(data?.pushedCount || 0);
  } catch {
    return 0;
  }
}

async function panicRevokeHub(env: Env) {
  const stub = getHubStub(env);
  if (!stub) return;
  try {
    await stub.fetch('https://hub-internal/panic-revoke', { method: 'POST' });
  } catch {}
}

async function ensureTableColumns(
  db: Client,
  tableName: string,
  alterSpecs: Array<[string, string]>
): Promise<Set<string>> {
  const infoRes = await db.execute(`PRAGMA table_info(${tableName})`);
  const existingCols = new Set((infoRes.rows || []).map((r: any) => String(r.name)));
  for (const [colName, sql] of alterSpecs) {
    if (!existingCols.has(colName)) {
      await db.execute(sql);
    }
  }
  return existingCols;
}

let controlTierSchemaEnsured = false;
async function ensureControlTierSchema(db: Client): Promise<void> {
  if (controlTierSchemaEnsured) return;
  try {
    const existingCols = await ensureTableColumns(db, 'ControlStore', [
      ['planTier', `ALTER TABLE ControlStore ADD COLUMN planTier TEXT NOT NULL DEFAULT 'PLAN1_STARTER'`],
      ['monthlyPriceBhd', `ALTER TABLE ControlStore ADD COLUMN monthlyPriceBhd REAL NOT NULL DEFAULT 15`],
      ['supplierBillLimit', `ALTER TABLE ControlStore ADD COLUMN supplierBillLimit INTEGER NOT NULL DEFAULT 0`],
      ['maxCounters', `ALTER TABLE ControlStore ADD COLUMN maxCounters INTEGER NOT NULL DEFAULT 1`],
      ['deploymentMode', `ALTER TABLE ControlStore ADD COLUMN deploymentMode TEXT NOT NULL DEFAULT 'SERVERLESS'`],
      ['brandProfileJson', `ALTER TABLE ControlStore ADD COLUMN brandProfileJson TEXT DEFAULT '{}'`],
      ['tursoAuthToken', `ALTER TABLE ControlStore ADD COLUMN tursoAuthToken TEXT`],
      ['pinnedVersion', `ALTER TABLE ControlStore ADD COLUMN pinnedVersion TEXT`],
      ['billingStatus', `ALTER TABLE ControlStore ADD COLUMN billingStatus TEXT NOT NULL DEFAULT 'ACTIVE'`],
      ['trialEndsAt', `ALTER TABLE ControlStore ADD COLUMN trialEndsAt TEXT`],
      ['graceEndsAt', `ALTER TABLE ControlStore ADD COLUMN graceEndsAt TEXT`],
      ['lastInvoiceAt', `ALTER TABLE ControlStore ADD COLUMN lastInvoiceAt TEXT`],
      ['lastBackupSha256', `ALTER TABLE ControlStore ADD COLUMN lastBackupSha256 TEXT`],
      ['lastRestoreDrillAt', `ALTER TABLE ControlStore ADD COLUMN lastRestoreDrillAt DATETIME`],
      ['provisioningSource', `ALTER TABLE ControlStore ADD COLUMN provisioningSource TEXT DEFAULT 'FOUNDER'`],
      ['ownerPhone', `ALTER TABLE ControlStore ADD COLUMN ownerPhone TEXT`]
    ]);
    const hadPlanTierCol = existingCols.has('planTier');
    const hadPinnedVersionCol = existingCols.has('pinnedVersion');

    if (!hadPlanTierCol) {
      const t3 = TIER_PRESETS.PLAN3_AUTOPILOT;
      await db.execute({
        sql: `UPDATE ControlStore
              SET planTier = ?, monthlyPriceBhd = ?, supplierBillLimit = ?, maxCounters = ?, deploymentMode = ?,
                  brandProfileJson = COALESCE(NULLIF(brandProfileJson, '{}'), ?),
                  updatedAt = CURRENT_TIMESTAMP
              WHERE id = 'store_askar_01'`,
        args: [
          t3.id,
          t3.monthlyPriceBhd,
          t3.supplierBillLimit,
          t3.maxCounters,
          t3.deploymentMode,
          JSON.stringify(
            sanitizeBrandProfile(
              {
                displayName: 'Layali Askar Supermarket',
                phone: '+97333419252',
                whatsappSender: '+97333419252'
              },
              'Layali Askar Supermarket',
              '+97333419252'
            )
          )
        ]
      });

      const existingFlagsRes = await db.execute({
        sql: `SELECT flagsJson FROM StoreFeatureFlags WHERE storeId = 'store_askar_01' LIMIT 1`,
        args: []
      });
      let currentFlags: Record<string, boolean> = {};
      try {
        currentFlags = JSON.parse(String(existingFlagsRes.rows?.[0]?.flagsJson || '{}'));
      } catch {}
      const merged = buildTierFeatureFlags('PLAN3_AUTOPILOT', currentFlags);
      await db.execute({
        sql: `INSERT INTO StoreFeatureFlags (storeId, flagsJson, updatedBy, updatedAt)
              VALUES ('store_askar_01', ?, 'system-tier-migration', CURRENT_TIMESTAMP)
              ON CONFLICT(storeId) DO UPDATE SET flagsJson = excluded.flagsJson, updatedBy = excluded.updatedBy, updatedAt = CURRENT_TIMESTAMP`,
        args: [JSON.stringify(merged)]
      });
    }

    if (!hadPinnedVersionCol) {
      await db.execute({
        sql: `UPDATE ControlStore
              SET rolloutRing = 'RING_3_PINNED_FLAGSHIP',
                  updatedAt = CURRENT_TIMESTAMP
              WHERE id = 'store_askar_01'`,
        args: []
      });
    }

    const mdmAlterSpecs: Array<[string, string]> = [
      ['diskFreeGb', `ALTER TABLE ControlTerminalNode ADD COLUMN diskFreeGb REAL`],
      ['walSizeMb', `ALTER TABLE ControlTerminalNode ADD COLUMN walSizeMb REAL`],
      ['ramFreeMb', `ALTER TABLE ControlTerminalNode ADD COLUMN ramFreeMb REAL`],
      ['printerPaperOrError', `ALTER TABLE ControlTerminalNode ADD COLUMN printerPaperOrError TEXT`],
      ['appUptimeHours', `ALTER TABLE ControlTerminalNode ADD COLUMN appUptimeHours REAL`],
      ['batteryPct', `ALTER TABLE ControlTerminalNode ADD COLUMN batteryPct REAL`],
      ['wifiRssiDbm', `ALTER TABLE ControlTerminalNode ADD COLUMN wifiRssiDbm REAL`]
    ];
    await ensureTableColumns(db, 'ControlTerminalNode', mdmAlterSpecs);

    await ensureTableColumns(db, 'TerminalHeartbeat', [
      ['diskFreeGb', `ALTER TABLE TerminalHeartbeat ADD COLUMN diskFreeGb REAL`],
      ['walSizeMb', `ALTER TABLE TerminalHeartbeat ADD COLUMN walSizeMb REAL`],
      ['ramFreeMb', `ALTER TABLE TerminalHeartbeat ADD COLUMN ramFreeMb REAL`],
      ['printerPaperOrError', `ALTER TABLE TerminalHeartbeat ADD COLUMN printerPaperOrError TEXT`],
      ['appUptimeHours', `ALTER TABLE TerminalHeartbeat ADD COLUMN appUptimeHours REAL`],
      ['batteryPct', `ALTER TABLE TerminalHeartbeat ADD COLUMN batteryPct REAL`],
      ['wifiRssiDbm', `ALTER TABLE TerminalHeartbeat ADD COLUMN wifiRssiDbm REAL`]
    ]);

    await db.batch(
      [
        {
          sql: `CREATE TABLE IF NOT EXISTS AccountantTask (
            id TEXT PRIMARY KEY,
            storeId TEXT NOT NULL,
            taskType TEXT NOT NULL,
            title TEXT NOT NULL,
            periodMonth TEXT NOT NULL,
            amountBhd REAL DEFAULT 0,
            vatBhd REAL DEFAULT 0,
            supplierName TEXT,
            invoiceRef TEXT,
            billImageRef TEXT,
            syncedToStoreAt DATETIME,
            status TEXT NOT NULL DEFAULT 'OPEN',
            dueDate TEXT,
            assignedPod TEXT DEFAULT 'POD_01',
            notes TEXT,
            createdBy TEXT,
            resolvedBy TEXT,
            resolvedAt DATETIME,
            createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
          )`,
          args: []
        },
        {
          sql: `CREATE INDEX IF NOT EXISTS idx_acct_task_store_period ON AccountantTask(storeId, periodMonth, status)`,
          args: []
        },
        {
          sql: `CREATE TABLE IF NOT EXISTS ControlDlqEvent (
            id TEXT PRIMARY KEY,
            storeId TEXT NOT NULL,
            channel TEXT NOT NULL,
            topic TEXT NOT NULL,
            entityId TEXT,
            payloadJson TEXT NOT NULL,
            errorMessage TEXT,
            attempts INTEGER NOT NULL DEFAULT 1,
            status TEXT NOT NULL DEFAULT 'FAILED',
            lastAttemptAt DATETIME DEFAULT CURRENT_TIMESTAMP,
            replayedAt DATETIME,
            replayedBy TEXT,
            createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
          )`,
          args: []
        },
        {
          sql: `CREATE INDEX IF NOT EXISTS idx_dlq_store_status ON ControlDlqEvent(storeId, status, createdAt DESC)`,
          args: []
        },
        {
          sql: `CREATE TABLE IF NOT EXISTS StoreActivationCode (
            code TEXT PRIMARY KEY,
            storeId TEXT NOT NULL,
            ingestKeyPlain TEXT NOT NULL,
            expiresAt TEXT NOT NULL,
            redeemedAt TEXT,
            redeemedDevice TEXT,
            createdBy TEXT,
            createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
          )`,
          args: []
        },
        {
          sql: `CREATE INDEX IF NOT EXISTS idx_activation_store ON StoreActivationCode(storeId, createdAt DESC)`,
          args: []
        },
        {
          sql: `CREATE TABLE IF NOT EXISTS ControlMerchantAccount (
            id TEXT PRIMARY KEY,
            phone TEXT NOT NULL UNIQUE,
            email TEXT,
            storeId TEXT,
            passkeyCredId TEXT,
            status TEXT NOT NULL DEFAULT 'ACTIVE',
            trialConsumedAt TEXT,
            createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
            updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP
          )`,
          args: []
        },
        {
          sql: `CREATE TABLE IF NOT EXISTS ControlOnboardingOtp (
            id TEXT PRIMARY KEY,
            destination TEXT NOT NULL,
            otpHash TEXT NOT NULL,
            ip TEXT,
            attempts INTEGER NOT NULL DEFAULT 0,
            expiresAt INTEGER NOT NULL,
            consumedAt TEXT,
            createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
          )`,
          args: []
        },
        {
          sql: `CREATE INDEX IF NOT EXISTS idx_onboarding_otp_dest ON ControlOnboardingOtp(destination, createdAt DESC)`,
          args: []
        },
        {
          sql: `CREATE TABLE IF NOT EXISTS ControlTerminalSeat (
            id TEXT PRIMARY KEY,
            storeId TEXT NOT NULL,
            deviceId TEXT NOT NULL,
            deviceName TEXT,
            status TEXT NOT NULL DEFAULT 'ACTIVE',
            boundAt DATETIME DEFAULT CURRENT_TIMESTAMP,
            lastSeenAt DATETIME DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(storeId, deviceId)
          )`,
          args: []
        },
        {
          sql: `CREATE INDEX IF NOT EXISTS idx_terminal_seat_store ON ControlTerminalSeat(storeId, status)`,
          args: []
        },
        {
          sql: `CREATE TABLE IF NOT EXISTS ControlOnboardingWaSession (
            id TEXT PRIMARY KEY,
            challengeCode TEXT NOT NULL UNIQUE,
            expectedPhone TEXT NOT NULL,
            verifiedPhone TEXT,
            storeName TEXT NOT NULL,
            ip TEXT,
            status TEXT NOT NULL DEFAULT 'PENDING',
            expiresAt INTEGER NOT NULL,
            verifiedAt TEXT,
            createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
          )`,
          args: []
        },
        {
          sql: `INSERT OR IGNORE INTO ControlStateConfig (key, value) VALUES ('allow_self_serve_onboarding', '1')`,
          args: []
        }
      ],
      'write'
    );

    await ensureTableColumns(db, 'AccountantTask', [
      ['vatBhd', `ALTER TABLE AccountantTask ADD COLUMN vatBhd REAL DEFAULT 0`],
      ['supplierName', `ALTER TABLE AccountantTask ADD COLUMN supplierName TEXT`],
      ['invoiceRef', `ALTER TABLE AccountantTask ADD COLUMN invoiceRef TEXT`],
      ['billImageRef', `ALTER TABLE AccountantTask ADD COLUMN billImageRef TEXT`],
      ['syncedToStoreAt', `ALTER TABLE AccountantTask ADD COLUMN syncedToStoreAt DATETIME`]
    ]);

    controlTierSchemaEnsured = true;
  } catch (err) {
    console.warn('Control tier schema migration check notice:', err);
  }
}

function normalizePhoneDigits(raw: unknown): string {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 8 && /^[1367]\d{7}$/.test(digits)) {
    return `973${digits}`;
  }
  return digits;
}

function generate6DigitOtp(): string {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return String(100000 + (buf[0] % 900000));
}

function generateWaChallengeCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const rand = new Uint8Array(6);
  crypto.getRandomValues(rand);
  return Array.from(rand).map((b) => alphabet[b % alphabet.length]).join('');
}

async function issueOnboardingSessionForPhone(db: Client, env: Env, rawPhone: string) {
  const phone = normalizePhoneDigits(rawPhone);
  const existingAccRes = await db.execute({
    sql: `SELECT id, phone, storeId, trialConsumedAt FROM ControlMerchantAccount WHERE phone = ? LIMIT 1`,
    args: [phone]
  });
  let accountId = '';
  let existingStoreId: string | null = null;
  let trialEligible = true;

  if (existingAccRes.rows?.length) {
    const acc = existingAccRes.rows[0] as any;
    accountId = String(acc.id);
    existingStoreId = acc.storeId ? String(acc.storeId) : null;
    trialEligible = !acc.trialConsumedAt && !existingStoreId;
  } else {
    accountId = `mrc_${crypto.randomUUID()}`;
    await db.execute({
      sql: `INSERT INTO ControlMerchantAccount (id, phone, status) VALUES (?, ?, 'ACTIVE')`,
      args: [accountId, phone]
    });
  }

  const merchantSecret = await deriveMerchantJwtSecret(env);
  const onboardingToken = await signMerchantJwt(
    { sub: accountId, role: 'ONBOARDING_APPLICANT', phone },
    merchantSecret,
    900
  );

  return {
    onboardingToken,
    phone: `+${phone}`,
    trialEligible,
    existingStoreId
  };
}

function slugifyStoreName(name: string, fallbackDigits = ''): string {
  const base = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 22);
  if (base.length >= 3) return base;
  const suffix = fallbackDigits.slice(-6) || String(Date.now()).slice(-6);
  return `shop-${suffix}`.slice(0, 28);
}

async function isSelfServeOnboardingEnabled(db: Client): Promise<boolean> {
  const res = await db
    .execute({ sql: `SELECT value FROM ControlStateConfig WHERE key = 'allow_self_serve_onboarding' LIMIT 1`, args: [] })
    .catch(() => ({ rows: [] as any[] }));
  const val = res.rows?.[0]?.value;
  return val === undefined || val === null ? true : String(val) === '1' || String(val).toLowerCase() === 'true';
}

async function bindTerminalSeatWithLimit(
  db: Client,
  storeId: string,
  maxCounters: number,
  deviceId: string,
  deviceName: string
): Promise<{ ok: boolean; seatCount: number; maxCounters: number }> {
  const cleanDevice = sanitizeTelemetryText(deviceId, 96);
  const cleanName = sanitizeTelemetryText(deviceName, 80) || 'POS Terminal';
  const limit = Math.max(1, Number(maxCounters || 1));

  const existing = await db.execute({
    sql: `SELECT id, deviceId, status FROM ControlTerminalSeat WHERE storeId = ? AND status = 'ACTIVE'`,
    args: [storeId]
  });
  const activeSeats = (existing.rows || []) as any[];
  const matched = activeSeats.find((r) => String(r.deviceId) === cleanDevice);

  if (matched) {
    await db.execute({
      sql: `UPDATE ControlTerminalSeat SET deviceName = ?, lastSeenAt = CURRENT_TIMESTAMP WHERE id = ?`,
      args: [cleanName, matched.id]
    });
    return { ok: true, seatCount: activeSeats.length, maxCounters: limit };
  }

  if (activeSeats.length >= limit) {
    return { ok: false, seatCount: activeSeats.length, maxCounters: limit };
  }

  await db.execute({
    sql: `INSERT INTO ControlTerminalSeat (id, storeId, deviceId, deviceName, status)
          VALUES (?, ?, ?, ?, 'ACTIVE')
          ON CONFLICT(storeId, deviceId) DO UPDATE SET
            status = 'ACTIVE',
            deviceName = excluded.deviceName,
            lastSeenAt = CURRENT_TIMESTAMP`,
    args: [`seat_${crypto.randomUUID()}`, storeId, cleanDevice, cleanName]
  });
  return { ok: true, seatCount: activeSeats.length + 1, maxCounters: limit };
}

async function seedGccCatalogForStore(
  storeDb: Client,
  tenantId: string,
  selectedCategories: string[] | null = null
): Promise<{ totalPackSkus: number; insertedCount: number; skippedExistingCount: number }> {
  const itemsToSeed = selectedCategories?.length
    ? GCC_STARTER_CATALOG_BH.filter((item) => selectedCategories.includes(item.category))
    : GCC_STARTER_CATALOG_BH;

  const existingBarcodesRes = await storeDb.execute(
    `SELECT barcode FROM Product WHERE barcode IS NOT NULL AND barcode != ''`
  );
  const existingBarcodes = new Set(
    (existingBarcodesRes.rows || []).map((r: any) => String(r.barcode).trim())
  );

  const pendingItems = itemsToSeed.filter((item) => !existingBarcodes.has(item.barcode));
  const chunkSize = 40;
  let inserted = 0;

  for (let i = 0; i < pendingItems.length; i += chunkSize) {
    const chunk = pendingItems.slice(i, i + chunkSize);
    await storeDb.batch(
      chunk.map((item) => ({
        sql: `INSERT OR IGNORE INTO Product (
                id, tenantId, name, purchasePrice, unitCost, sellingPrice,
                stockQuantity, minThreshold, maxThreshold, taxRate, vatRate,
                barcode, category, is_weighed_item, plu_code, name_ar
              ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          `seed_bh_${item.barcode}`,
          tenantId,
          item.name,
          item.purchasePrice,
          item.purchasePrice,
          item.sellingPrice,
          item.minThreshold,
          item.maxThreshold,
          Number((item.vatRate / 100).toFixed(4)),
          item.vatRate,
          item.barcode,
          item.category,
          item.isWeighedItem ? 1 : 0,
          item.pluCode || null,
          item.name_ar
        ]
      })),
      'write'
    );
    inserted += chunk.length;
  }

  return {
    totalPackSkus: itemsToSeed.length,
    insertedCount: inserted,
    skippedExistingCount: itemsToSeed.length - pendingItems.length
  };
}

async function provisionIsolatedStoreCore(
  db: Client,
  env: Env,
  clientIp: string,
  opts: {
    actor: string;
    tenantName: string;
    storeName: string;
    rawSlug: string;
    region: string;
    ownerPhone: string;
    ownerEmail: string;
    ownerPin?: string;
    planTierRaw: string;
    monthlyPriceBhdOverride?: number;
    brandProfileInput: any;
    startTrial: boolean;
    provisioningSource: 'FOUNDER' | 'SELF_SERVE';
  }
) {
  const tursoToken = (env.TURSO_PLATFORM_API_TOKEN || '').trim();
  const tursoOrg = (env.TURSO_ORG_NAME || 'muhdans1').trim();
  if (!tursoToken) {
    return { ok: false as const, status: 500, error: 'TURSO_PLATFORM_API_TOKEN missing on Control API.' };
  }

  const planTier = normalizePlanTier(opts.planTierRaw || 'PLAN1_STARTER');
  const preset = getTierPreset(planTier);
  const monthlyPriceBhd =
    Number(opts.monthlyPriceBhdOverride) > 0 ? Number(opts.monthlyPriceBhdOverride) : preset.monthlyPriceBhd;
  const brandProfile = sanitizeBrandProfile(opts.brandProfileInput, opts.storeName, opts.ownerPhone);
  const dbName = opts.rawSlug.startsWith('store-') ? opts.rawSlug : `store-${opts.rawSlug}-db`;

  const createRes = await fetch(`https://api.turso.tech/v1/organizations/${tursoOrg}/databases`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${tursoToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: dbName, group: 'default' })
  });
  const createText = await createRes.text();
  if (!createRes.ok) {
    return {
      ok: false as const,
      status: createRes.status === 409 ? 409 : 502,
      error: `Turso create error (${createRes.status}): ${createText}`
    };
  }

  const dbInfo = JSON.parse(createText).database || {};
  const hostname = dbInfo.Hostname || dbInfo.hostname;
  const tursoDbUrl = `libsql://${hostname}`;

  const tokRes = await fetch(
    `https://api.turso.tech/v1/organizations/${tursoOrg}/databases/${dbName}/auth/tokens`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${tursoToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expiration: 'never', authorization: 'full-access' })
    }
  );
  const tokJson = (await tokRes.json().catch(() => ({}))) as any;
  const storeTursoToken = tokJson.jwt || '';
  if (!storeTursoToken) {
    return { ok: false as const, status: 502, error: 'Database created, but token minting failed.' };
  }

  const tenantId = `tenant_${opts.rawSlug.replace(/-/g, '_')}`;
  const storeId = `store_${opts.rawSlug.replace(/-/g, '_')}`;

  const bootstrapRes = await bootstrapStoreDatabase(tursoDbUrl, storeTursoToken, {
    tenantId,
    storeId,
    planTier,
    brandProfile,
    ownerPin: opts.ownerPin
  });

  const rawBytes = new Uint8Array(24);
  crypto.getRandomValues(rawBytes);
  const hex = Array.from(rawBytes).map((b) => b.toString(16).padStart(2, '0')).join('');
  const ingestPlain = `ack_${storeId.replace(/[^a-z0-9]/gi, '').slice(0, 12)}_${hex}`;
  const ingestHash = await sha256Hex(ingestPlain);
  const ingestPrefix = ingestPlain.slice(0, 16);
  const defaultFlags = buildTierFeatureFlags(planTier);
  const initialBillingStatus: BillingStatus = opts.startTrial ? 'TRIAL' : 'ACTIVE';
  const trialEndsAt = opts.startTrial ? new Date(Date.now() + 14 * 86400 * 1000).toISOString() : null;
  const lastInvoiceAt = opts.startTrial ? null : new Date().toISOString();

  await db.batch(
    [
      {
        sql: `INSERT OR IGNORE INTO ControlTenant (id, name, planTier, status, ownerPhone, ownerEmail)
              VALUES (?, ?, ?, 'ACTIVE', ?, ?)`,
        args: [tenantId, opts.tenantName || opts.storeName, planTier, opts.ownerPhone, opts.ownerEmail]
      },
      {
        sql: `INSERT INTO ControlStore (id, tenantId, storeName, region, tursoDbName, tursoDbUrl, tursoAuthToken, rolloutRing, licensed, healthStatus,
                                        planTier, monthlyPriceBhd, supplierBillLimit, maxCounters, deploymentMode, brandProfileJson,
                                        billingStatus, trialEndsAt, lastInvoiceAt, provisioningSource, ownerPhone)
              VALUES (?, ?, ?, ?, ?, ?, ?, 'RING_0_CANARY', 1, 'UNKNOWN', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          storeId,
          tenantId,
          opts.storeName,
          opts.region,
          dbName,
          tursoDbUrl,
          storeTursoToken,
          planTier,
          monthlyPriceBhd,
          preset.supplierBillLimit,
          preset.maxCounters,
          preset.deploymentMode,
          JSON.stringify(brandProfile),
          initialBillingStatus,
          trialEndsAt,
          lastInvoiceAt,
          opts.provisioningSource,
          opts.ownerPhone || null
        ]
      },
      {
        sql: `INSERT INTO ControlIngestKey (id, storeId, keyPrefix, keyHash, scopes, isActive)
              VALUES (?, ?, ?, ?, 'telemetry:write', 1)`,
        args: [`key_${crypto.randomUUID()}`, storeId, ingestPrefix, ingestHash]
      },
      {
        sql: `INSERT OR REPLACE INTO StoreFeatureFlags (storeId, flagsJson, updatedBy)
              VALUES (?, ?, ?)`,
        args: [storeId, JSON.stringify(defaultFlags), opts.actor]
      },
      {
        sql: `INSERT INTO ControlAuditTrail (id, actorEmail, action, targetStoreId, sourceIp, detailsJson)
              VALUES (?, ?, ?, ?, ?, ?)`,
        args: [
          `aud_${crypto.randomUUID()}`,
          opts.actor,
          opts.provisioningSource === 'SELF_SERVE' ? 'SELF_SERVE_PROVISION_STORE' : 'PROVISION_ISOLATED_STORE',
          storeId,
          clientIp,
          JSON.stringify({
            dbName,
            tursoDbUrl,
            planTier,
            monthlyPriceBhd,
            provisioningSource: opts.provisioningSource,
            schemaBootstrapped: bootstrapRes.bootstrapped
          })
        ]
      }
    ],
    'write'
  );

  return {
    ok: true as const,
    tenantId,
    storeId,
    storeName: opts.storeName,
    dbName,
    tursoDbUrl,
    storeTursoToken,
    ingestPlain,
    planTier,
    preset,
    monthlyPriceBhd,
    initialBillingStatus,
    trialEndsAt,
    brandProfile,
    defaultFlags,
    bootstrapRes
  };
}

async function runTrialLifecycleSweep(db: Client, env: Env): Promise<{ expiredLocked: number; remindersSent: number }> {
  await ensureControlTierSchema(db);
  const now = new Date();
  const nowIso = now.toISOString();
  let expiredLocked = 0;
  let remindersSent = 0;

  const expiredRes = await db.execute({
    sql: `SELECT id, storeName, planTier, ownerPhone FROM ControlStore
          WHERE billingStatus = 'TRIAL' AND trialEndsAt IS NOT NULL AND trialEndsAt <= ? AND id != 'store_askar_01'`,
    args: [nowIso]
  });

  for (const row of (expiredRes.rows || []) as any[]) {
    const storeId = String(row.id);
    const planTier = normalizePlanTier(row.planTier);
    const flagRes = await db.execute({ sql: `SELECT flagsJson FROM StoreFeatureFlags WHERE storeId = ? LIMIT 1`, args: [storeId] });
    let currentFlags: Record<string, boolean> = {};
    try { currentFlags = JSON.parse(String(flagRes.rows?.[0]?.flagsJson || '{}')); } catch {}
    const lockedFlags = buildTierFeatureFlags(planTier, { ...currentFlags, SubscriptionSuspended: true });

    await db.batch(
      [
        {
          sql: `UPDATE ControlStore SET billingStatus = 'SOFT_LOCKED', licensed = 1, updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
          args: [storeId]
        },
        {
          sql: `INSERT INTO StoreFeatureFlags (storeId, flagsJson, updatedBy, updatedAt)
                VALUES (?, ?, 'cron-trial-sweep', CURRENT_TIMESTAMP)
                ON CONFLICT(storeId) DO UPDATE SET flagsJson = excluded.flagsJson, updatedBy = excluded.updatedBy, updatedAt = CURRENT_TIMESTAMP`,
          args: [storeId, JSON.stringify(lockedFlags)]
        }
      ],
      'write'
    );

    if (env.CONTROL_ED25519_PRIVATE_KEY_JWK) {
      await dispatchSignedStoreCommand(env, db, 'system-trial-cron', '127.0.0.1', storeId, 'SET_BILLING_STATUS', {
        billingStatus: 'SOFT_LOCKED',
        licensed: true,
        planTier
      }).catch(() => {});
    }
    expiredLocked++;
  }

  const threeDaysIso = new Date(now.getTime() + 3 * 86400 * 1000).toISOString();
  const twoDaysIso = new Date(now.getTime() + 2 * 86400 * 1000).toISOString();
  const soonRes = await db.execute({
    sql: `SELECT id, storeName, planTier, monthlyPriceBhd, ownerPhone, trialEndsAt FROM ControlStore
          WHERE billingStatus = 'TRIAL' AND trialEndsAt IS NOT NULL AND trialEndsAt > ? AND trialEndsAt <= ? AND ownerPhone IS NOT NULL`,
    args: [twoDaysIso, threeDaysIso]
  });

  for (const row of (soonRes.rows || []) as any[]) {
    if (!row.ownerPhone) continue;
    const msg = `Askar POS Notice: Your 14-day trial for "${row.storeName}" ends on ${String(row.trialEndsAt).slice(0, 10)}. Keep your ${row.planTier} plan active (BD ${row.monthlyPriceBhd}/mo) via BenefitPay or contact +973 33419252.`;
    const res = await sendWhatsAppMessage(env, String(row.ownerPhone), { fallbackText: msg }).catch(() => null);
    if (res?.status === 'SENT') remindersSent++;
  }

  if (expiredLocked > 0) {
    await sendFounderWhatsAppText(
      env,
      `Askar Billing Sweep: ${expiredLocked} trial store(s) moved to SOFT_LOCKED after 14d expiry. ${remindersSent} Day-11 reminder(s) sent.`
    ).catch(() => {});
  }

  return { expiredLocked, remindersSent };
}

async function dispatchSignedStoreCommand(
  env: Env,
  db: Client,
  actorEmail: string,
  clientIp: string,
  storeId: string,
  commandType: string,
  payload: any
) {
  if (!env.CONTROL_ED25519_PRIVATE_KEY_JWK) {
    throw new Error('Ed25519 signing key missing on Control API');
  }
  const id = `cmd_${crypto.randomUUID()}`;
  const nonce = crypto.randomUUID();
  const issuedAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
  const payloadJson = JSON.stringify(payload || {});

  const canonical = buildCanonicalCommandPayload({
    id,
    storeId,
    commandType,
    nonce,
    issuedAt,
    expiresAt,
    payloadJson
  });
  const signatureB64 = await signControlCommandEd25519(
    env.CONTROL_ED25519_PRIVATE_KEY_JWK,
    canonical
  );

  await db.batch(
    [
      {
        sql: `INSERT INTO ControlCommandQueue (id, storeId, commandType, payloadJson, nonce, issuedAt, expiresAt, signatureB64, status, issuedBy)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)`,
        args: [id, storeId, commandType, payloadJson, nonce, issuedAt, expiresAt, signatureB64, actorEmail]
      },
      {
        sql: `INSERT INTO SecuritySiemEvent (id, storeId, actor, eventType, severity, sourceIp, summary)
              VALUES (?, ?, ?, 'SIGNED_CONTROL_COMMAND_DISPATCHED', 'MEDIUM', ?, ?)`,
        args: [
          `siem_${crypto.randomUUID()}`,
          storeId,
          actorEmail,
          clientIp,
          `Dispatched Ed25519 signed command ${commandType} (${id})`
        ]
      }
    ],
    'write'
  );

  const kid = (env.CONTROL_ED25519_KEY_ID || 'k1').trim();
  const pushedCount = await pushCommandToHub(env, storeId, {
    id,
    kid,
    storeId,
    commandType,
    payloadJson,
    nonce,
    issuedAt,
    expiresAt,
    signatureB64
  });

  return { id, kid, signatureB64, pushedViaWs: pushedCount > 0 };
}

function getClientIp(c: any): string {
  return (
    c.req.header('cf-connecting-ip') ||
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ||
    'unknown'
  );
}

function sanitizeTelemetryText(input: unknown, maxLen = 400): string {
  if (!input) return '';
  return String(input)
    .replace(/\b(bearer\s+[a-z0-9._-]+|eyJ[a-zA-Z0-9._-]{10,})\b/gi, '[REDACTED]')
    .replace(/\back_[a-zA-Z0-9_]{8,}\b/g, '[REDACTED]')
    .slice(0, maxLen);
}

// Strict Origin-Aware CORS:
// - /ingest/rum accepts telemetry from customer PWA/APK & store POS web origins
// - /auth/* & /control/* strictly lock CORS to explicit founder control origins
app.use('*', async (c, next) => {
  const origin = c.req.header('origin') || '';
  const path = new URL(c.req.url).pathname;

  const allowedControl = (c.env.ALLOWED_CONTROL_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const isLocalhostOrigin =
    origin.startsWith('http://localhost:') || origin.startsWith('http://127.0.0.1:');
  const isNativeOrLocalOrigin =
    origin === 'http://localhost' ||
    origin === 'http://127.0.0.1' ||
    origin === 'https://localhost' ||
    origin === 'capacitor://localhost' ||
    isLocalhostOrigin;

  if (path === '/ingest/rum') {
    const allowedRumOrigin =
      origin === 'https://askar-khata-pwa.vercel.app' ||
      isNativeOrLocalOrigin ||
      origin.endsWith('.vercel.app');
    if (allowedRumOrigin) {
      c.header('Access-Control-Allow-Origin', origin);
      c.header('Access-Control-Allow-Methods', 'POST, OPTIONS');
      c.header('Access-Control-Allow-Headers', 'Content-Type');
    }
    if (c.req.method === 'OPTIONS') return c.body(null, 204);
    return next();
  }

  if (path.startsWith('/public/')) {
    const allowedPublicOrigin =
      isNativeOrLocalOrigin ||
      allowedControl.includes(origin) ||
      origin.endsWith('.vercel.app');
    if (origin && allowedPublicOrigin) {
      c.header('Access-Control-Allow-Origin', origin);
      c.header('Vary', 'Origin');
      c.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      c.header('Access-Control-Allow-Headers', 'Content-Type');
    }
    if (c.req.method === 'OPTIONS') return c.body(null, 204);
    return next();
  }

  const isControlOriginAllowed =
    allowedControl.includes(origin) ||
    isLocalhostOrigin ||
    (origin.startsWith('https://askar-control-plane') && origin.endsWith('.vercel.app'));

  if (origin && isControlOriginAllowed) {
    c.header('Access-Control-Allow-Origin', origin);
    c.header('Vary', 'Origin');
    c.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    c.header(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, x-telemetry-ingest-key'
    );
  } else if (path.startsWith('/ingest/') && origin) {
    c.header('Access-Control-Allow-Origin', origin);
    c.header('Access-Control-Allow-Methods', 'POST, OPTIONS');
    c.header('Access-Control-Allow-Headers', 'Content-Type, x-telemetry-ingest-key');
  }

  if (c.req.method === 'OPTIONS') {
    return c.body(null, 204);
  }

  return next();
});

app.use('/internal/*', async (c, next) => {
  if (new URL(c.req.url).hostname !== 'control-internal') {
    return c.json({ success: false, error: 'Forbidden: internal binding only.' }, 403);
  }
  return next();
});

app.get('/health', async (c) => {
  return c.json({
    ok: true,
    service: 'askar-control-api',
    environment: c.env.ENVIRONMENT || 'production',
    timestamp: new Date().toISOString()
  });
});

// ====================================================================
// 1. FOUNDER AUTHENTICATION (Passphrase + TOTP + WebAuthn Passkey + 15m JWT)
// ====================================================================
// Global PoP-independent brute-force lockout backed by CONTROL_TURSO
let authAttemptTableEnsured = false;

async function ensureAuthAttemptTable(db: Client) {
  if (authAttemptTableEnsured) return;
  await db.execute(`
    CREATE TABLE IF NOT EXISTS ControlAuthAttempt (
      ip TEXT PRIMARY KEY,
      count INTEGER NOT NULL DEFAULT 0,
      lockedUntil INTEGER NOT NULL DEFAULT 0,
      updatedAt INTEGER NOT NULL DEFAULT 0
    )
  `).catch(() => {});
  authAttemptTableEnsured = true;
}

async function getGlobalLoginLockout(db: Client, ip: string, now: number): Promise<{ count: number; lockedUntil: number }> {
  if (!ip || ip === 'unknown') return { count: 0, lockedUntil: 0 };
  await ensureAuthAttemptTable(db);
  const res = await db.execute({
    sql: `SELECT count, lockedUntil, updatedAt FROM ControlAuthAttempt WHERE ip = ? LIMIT 1`,
    args: [ip]
  }).catch(() => ({ rows: [] }));
  const row: any = res.rows?.[0];
  if (!row) return { count: 0, lockedUntil: 0 };
  const updatedAt = Number(row.updatedAt || 0);
  const lockedUntil = Number(row.lockedUntil || 0);
  // Reset stale counters after 30 minutes of quiet when not actively locked
  if (lockedUntil <= now && updatedAt > 0 && now - updatedAt > 30 * 60 * 1000) {
    return { count: 0, lockedUntil: 0 };
  }
  return { count: Number(row.count || 0), lockedUntil };
}

async function recordGlobalLoginFailure(db: Client, ip: string, nextCount: number, lockedUntil: number, now: number) {
  if (!ip || ip === 'unknown') return;
  await ensureAuthAttemptTable(db);
  await db.execute({
    sql: `INSERT INTO ControlAuthAttempt (ip, count, lockedUntil, updatedAt)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(ip) DO UPDATE SET
            count = excluded.count,
            lockedUntil = excluded.lockedUntil,
            updatedAt = excluded.updatedAt`,
    args: [ip, nextCount, lockedUntil, now]
  }).catch(() => {});
}

async function clearGlobalLoginFailure(db: Client, ip: string) {
  if (!ip || ip === 'unknown') return;
  await db.execute({ sql: `DELETE FROM ControlAuthAttempt WHERE ip = ?`, args: [ip] }).catch(() => {});
}

async function issueFounderSession(
  db: Client,
  env: Env,
  email: string,
  ip: string,
  ua: string,
  authMethod: string
) {
  const epochRes = await db.execute(
    `SELECT value FROM ControlStateConfig WHERE key = 'founder_session_epoch'`
  );
  const epoch = Number(epochRes.rows?.[0]?.value || 1);
  const uaHash = (await sha256Hex(ua)).slice(0, 16);

  const token = await signFounderJwt(
    {
      sub: email,
      role: 'FOUNDER',
      epoch,
      uaHash
    },
    env.CONTROL_JWT_SECRET,
    900 // 15 minutes strict TTL
  );

  await db.execute({
    sql: `INSERT INTO ControlAuditTrail (id, actorEmail, action, targetStoreId, sourceIp, userAgent, detailsJson)
          VALUES (?, ?, 'FOUNDER_LOGIN', 'GLOBAL', ?, ?, ?)`,
    args: [
      `aud_${crypto.randomUUID()}`,
      email,
      ip,
      ua.slice(0, 180),
      JSON.stringify({ epoch, authMethod })
    ]
  });

  return {
    success: true,
    token,
    expiresInSeconds: 900,
    founder: { email, role: 'FOUNDER', epoch, authMethod }
  };
}

app.post('/auth/login', async (c) => {
  const ip = getClientIp(c);
  const ua = c.req.header('user-agent') || 'unknown';
  const now = Date.now();
  const db = getDb(c.env);
  const limitRec = await getGlobalLoginLockout(db, ip, now);

  if (limitRec.lockedUntil > now) {
    const mins = Math.ceil((limitRec.lockedUntil - now) / 60000);
    return c.json({ success: false, error: `Locked for ${mins}m after repeated failures.` }, 429);
  }

  const body = await c.req.json().catch(() => ({}));
  const email = String(body?.email || '').trim().toLowerCase();
  const passphrase = String(body?.passphrase || '');
  const totpCode = String(body?.totpCode || '').trim();

  const expectedEmail = (c.env.CONTROL_FOUNDER_EMAIL || '').trim().toLowerCase();
  const passOk =
    Boolean(expectedEmail) &&
    email === expectedEmail &&
    (await verifyPbkdf2Password(passphrase, c.env.CONTROL_FOUNDER_PASS_HASH || ''));

  if (!passOk) {
    const nextCount = limitRec.count + 1;
    const lockedUntil = nextCount >= 5 ? now + 15 * 60 * 1000 : 0;
    await recordGlobalLoginFailure(db, ip, nextCount, lockedUntil, now);

    await db.execute({
      sql: `INSERT INTO SecuritySiemEvent (id, storeId, actor, eventType, severity, sourceIp, userAgent, summary)
            VALUES (?, 'GLOBAL', ?, 'FOUNDER_LOGIN_FAILED', 'HIGH', ?, ?, 'Failed login attempt on Control Plane')`,
      args: [`siem_${crypto.randomUUID()}`, email || 'unknown', ip, ua.slice(0, 180)]
    });

    if (nextCount >= 5 && ip !== 'unknown') {
      const expiresAt = new Date(now + 2 * 60 * 60 * 1000).toISOString();
      await db.execute({
        sql: `INSERT INTO QuarantinedIp (ip, storeId, reason, severity, autoQuarantined, expiresAt)
              VALUES (?, 'GLOBAL', '5+ failed founder authentication attempts', 'HIGH', 1, ?)
              ON CONFLICT(ip) DO UPDATE SET reason = excluded.reason, expiresAt = excluded.expiresAt`,
        args: [ip, expiresAt]
      });
    }

    return c.json({ success: false, error: 'Invalid founder credentials.' }, 401);
  }

  // Enforce RFC 6238 TOTP if enabled for this founder account
  const totpRes = await db.execute({
    sql: `SELECT secretBase32, enabled FROM FounderTotpCredential WHERE founderEmail = ? LIMIT 1`,
    args: [expectedEmail]
  });
  const totpRow = totpRes.rows?.[0];
  if (totpRow && Number(totpRow.enabled) === 1) {
    if (!totpCode) {
      return c.json(
        { success: false, requiresTotp: true, error: '6-digit TOTP authenticator code required.' },
        401
      );
    }
    const totpOk = await verifyTotpCode(String(totpRow.secretBase32), totpCode);
    if (!totpOk) {
      await db.execute({
        sql: `INSERT INTO SecuritySiemEvent (id, storeId, actor, eventType, severity, sourceIp, userAgent, summary)
              VALUES (?, 'GLOBAL', ?, 'FOUNDER_TOTP_FAILED', 'HIGH', ?, ?, 'Valid passphrase but invalid TOTP code')`,
        args: [`siem_${crypto.randomUUID()}`, expectedEmail, ip, ua.slice(0, 180)]
      });
      return c.json(
        { success: false, requiresTotp: true, error: 'Invalid TOTP authenticator code.' },
        401
      );
    }
  }

  await clearGlobalLoginFailure(db, ip);
  const session = await issueFounderSession(
    db,
    c.env,
    expectedEmail,
    ip,
    ua,
    totpRow && Number(totpRow.enabled) === 1 ? 'PASSPHRASE+TOTP' : 'PASSPHRASE'
  );
  return c.json(session);
});

// WebAuthn Passkey Login (Passwordless Hardware Biometric / Security Key)
app.post('/auth/passkey/login-options', async (c) => {
  const db = getDb(c.env);
  const expectedEmail = (c.env.CONTROL_FOUNDER_EMAIL || '').trim().toLowerCase();
  const keysRes = await db.execute({
    sql: `SELECT credentialId, transportsJson FROM FounderPasskey WHERE founderEmail = ?`,
    args: [expectedEmail]
  });
  const passkeys = keysRes.rows || [];
  if (passkeys.length === 0) {
    return c.json({ success: false, error: 'No passkeys enrolled yet. Log in with passphrase to enroll.' }, 404);
  }

  const challenge = randomChallengeB64Url(32);
  await db.execute({
    sql: `INSERT INTO WebAuthnChallenge (challenge, purpose, founderEmail, expiresAt)
          VALUES (?, 'LOGIN', ?, ?)`,
    args: [challenge, expectedEmail, Date.now() + 5 * 60 * 1000]
  });

  return c.json({
    success: true,
    challenge,
    allowCredentials: passkeys.map((k: any) => ({
      id: k.credentialId,
      type: 'public-key',
      transports: (() => {
        try {
          return JSON.parse(String(k.transportsJson || '["internal","hybrid","usb"]'));
        } catch {
          return ['internal', 'hybrid'];
        }
      })()
    }))
  });
});

app.post('/auth/passkey/login-verify', async (c) => {
  const ip = getClientIp(c);
  const ua = c.req.header('user-agent') || 'unknown';
  const origin = c.req.header('origin') || '';
  const body = await c.req.json().catch(() => ({}));
  const credentialId = String(body?.id || body?.credentialId || '').trim();
  const clientDataJSON = String(body?.response?.clientDataJSON || '');
  const authenticatorData = String(body?.response?.authenticatorData || '');
  const signature = String(body?.response?.signature || '');
  const expectedChallenge = String(body?.challenge || '');
  const rpId = String(body?.rpId || '').trim() || (origin ? new URL(origin).hostname : '');

  if (!credentialId || !clientDataJSON || !authenticatorData || !signature || !expectedChallenge) {
    return c.json({ success: false, error: 'Missing WebAuthn assertion payload.' }, 400);
  }

  const db = getDb(c.env);
  const chRes = await db.execute({
    sql: `SELECT challenge, founderEmail, expiresAt FROM WebAuthnChallenge WHERE challenge = ? AND purpose = 'LOGIN' LIMIT 1`,
    args: [expectedChallenge]
  });
  const chRow = chRes.rows?.[0];
  await db.execute({ sql: `DELETE FROM WebAuthnChallenge WHERE challenge = ?`, args: [expectedChallenge] });

  if (!chRow || Number(chRow.expiresAt) < Date.now()) {
    return c.json({ success: false, error: 'WebAuthn challenge expired or invalid.' }, 401);
  }

  const keyRes = await db.execute({
    sql: `SELECT id, founderEmail, publicKeySpkiB64, signCount, label FROM FounderPasskey WHERE credentialId = ? LIMIT 1`,
    args: [credentialId]
  });
  const pkRow = keyRes.rows?.[0];
  if (!pkRow) {
    return c.json({ success: false, error: 'Unrecognized Passkey credential.' }, 401);
  }

  const verified = await verifyWebAuthnAssertion({
    publicKeySpkiB64: String(pkRow.publicKeySpkiB64),
    storedSignCount: Number(pkRow.signCount || 0),
    expectedChallenge,
    expectedOrigin: origin,
    expectedRpId: rpId,
    clientDataJSONB64: clientDataJSON,
    authenticatorDataB64: authenticatorData,
    signatureB64: signature
  });

  if (!verified.ok) {
    await db.execute({
      sql: `INSERT INTO SecuritySiemEvent (id, storeId, actor, eventType, severity, sourceIp, userAgent, summary)
            VALUES (?, 'GLOBAL', ?, 'PASSKEY_VERIFY_FAILED', 'HIGH', ?, ?, ?)`,
      args: [
        `siem_${crypto.randomUUID()}`,
        String(pkRow.founderEmail),
        ip,
        ua.slice(0, 180),
        `WebAuthn Passkey verification failed: ${verified.reason}`
      ]
    });
    return c.json({ success: false, error: verified.reason || 'Passkey verification failed.' }, 401);
  }

  await db.execute({
    sql: `UPDATE FounderPasskey SET signCount = ?, lastUsedAt = CURRENT_TIMESTAMP WHERE id = ?`,
    args: [verified.newSignCount, String(pkRow.id)]
  });

  const session = await issueFounderSession(
    db,
    c.env,
    String(pkRow.founderEmail),
    ip,
    ua,
    `WEBAUTHN_PASSKEY(${pkRow.label})`
  );
  return c.json(session);
});

async function requireFounderAuth(c: any, next: any) {
  const auth = c.req.header('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token) {
    return c.json({ success: false, error: 'Founder authentication required.' }, 401);
  }

  const payload = await verifyFounderJwt(token, c.env.CONTROL_JWT_SECRET);
  if (!payload) {
    return c.json({ success: false, error: 'Invalid or expired founder token.' }, 401);
  }

  const db = getDb(c.env);
  const epochRes = await db.execute(
    `SELECT value FROM ControlStateConfig WHERE key = 'founder_session_epoch'`
  );
  const currentEpoch = Number(epochRes.rows?.[0]?.value || 1);
  if (payload.epoch !== currentEpoch) {
    return c.json({ success: false, error: 'Session revoked by founder panic switch.' }, 401);
  }

  c.set('founder', payload);
  return next();
}

app.get('/auth/me', requireFounderAuth, async (c) => {
  const f = c.get('founder');
  return c.json({ success: true, founder: f });
});

app.get('/auth/mfa-status', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  const f = c.get('founder');
  const [totpRes, passkeysRes] = await Promise.all([
    db.execute({
      sql: `SELECT enabled, createdAt, enabledAt FROM FounderTotpCredential WHERE founderEmail = ? LIMIT 1`,
      args: [f.sub]
    }),
    db.execute({
      sql: `SELECT id, credentialId, label, signCount, createdAt, lastUsedAt FROM FounderPasskey WHERE founderEmail = ? ORDER BY createdAt DESC`,
      args: [f.sub]
    })
  ]);
  const totp = totpRes.rows?.[0];
  return c.json({
    success: true,
    totpEnabled: Boolean(totp && Number(totp.enabled) === 1),
    totpCreatedAt: totp?.createdAt || null,
    passkeys: passkeysRes.rows || []
  });
});

app.post('/auth/totp/setup', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  const f = c.get('founder');
  const secretBase32 = generateBase32Secret(20);
  await db.execute({
    sql: `INSERT INTO FounderTotpCredential (founderEmail, secretBase32, enabled, createdAt)
          VALUES (?, ?, 0, CURRENT_TIMESTAMP)
          ON CONFLICT(founderEmail) DO UPDATE SET
            secretBase32 = excluded.secretBase32,
            enabled = 0,
            createdAt = CURRENT_TIMESTAMP`,
    args: [f.sub, secretBase32]
  });
  const issuer = encodeURIComponent('Askar Control Plane');
  const account = encodeURIComponent(f.sub);
  const otpauthUri = `otpauth://totp/${issuer}:${account}?secret=${secretBase32}&issuer=${issuer}&digits=6&period=30`;
  return c.json({ success: true, secretBase32, otpauthUri });
});

app.post('/auth/totp/enable', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  const f = c.get('founder');
  const body = await c.req.json().catch(() => ({}));
  const code = String(body?.code || '').trim();
  const res = await db.execute({
    sql: `SELECT secretBase32 FROM FounderTotpCredential WHERE founderEmail = ? LIMIT 1`,
    args: [f.sub]
  });
  const row = res.rows?.[0];
  if (!row) return c.json({ success: false, error: 'Run /auth/totp/setup first.' }, 400);
  const valid = await verifyTotpCode(String(row.secretBase32), code);
  if (!valid) return c.json({ success: false, error: 'Invalid 6-digit TOTP code.' }, 400);

  await db.execute({
    sql: `UPDATE FounderTotpCredential SET enabled = 1, enabledAt = CURRENT_TIMESTAMP WHERE founderEmail = ?`,
    args: [f.sub]
  });
  await db.execute({
    sql: `INSERT INTO SecuritySiemEvent (id, storeId, actor, eventType, severity, sourceIp, summary)
          VALUES (?, 'GLOBAL', ?, 'FOUNDER_TOTP_ENABLED', 'MEDIUM', ?, 'Founder activated TOTP 2FA')`,
    args: [`siem_${crypto.randomUUID()}`, f.sub, getClientIp(c)]
  });
  return c.json({ success: true, totpEnabled: true });
});

app.post('/auth/totp/disable', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  const f = c.get('founder');
  await db.execute({
    sql: `UPDATE FounderTotpCredential SET enabled = 0 WHERE founderEmail = ?`,
    args: [f.sub]
  });
  await db.execute({
    sql: `INSERT INTO SecuritySiemEvent (id, storeId, actor, eventType, severity, sourceIp, summary)
          VALUES (?, 'GLOBAL', ?, 'FOUNDER_TOTP_DISABLED', 'HIGH', ?, 'Founder disabled TOTP 2FA')`,
    args: [`siem_${crypto.randomUUID()}`, f.sub, getClientIp(c)]
  });
  return c.json({ success: true, totpEnabled: false });
});

app.post('/auth/passkey/register-options', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  const f = c.get('founder');
  const challenge = randomChallengeB64Url(32);
  await db.execute({
    sql: `INSERT INTO WebAuthnChallenge (challenge, purpose, founderEmail, expiresAt)
          VALUES (?, 'REGISTER', ?, ?)`,
    args: [challenge, f.sub, Date.now() + 5 * 60 * 1000]
  });
  const existing = await db.execute({
    sql: `SELECT credentialId FROM FounderPasskey WHERE founderEmail = ?`,
    args: [f.sub]
  });
  return c.json({
    success: true,
    challenge,
    user: { id: 'founder_01', name: f.sub, displayName: 'Askar Founder' },
    excludeCredentials: (existing.rows || []).map((r: any) => ({ id: r.credentialId, type: 'public-key' }))
  });
});

app.post('/auth/passkey/register-verify', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  const f = c.get('founder');
  const body = await c.req.json().catch(() => ({}));
  const challenge = String(body?.challenge || '');
  const credentialId = String(body?.credentialId || '').trim();
  const publicKeySpkiB64 = String(body?.publicKeySpkiB64 || '').trim();
  const alg = Number(body?.alg ?? -7);
  const label = sanitizeTelemetryText(body?.label || 'Hardware Passkey', 60);
  const transportsJson = JSON.stringify(Array.isArray(body?.transports) ? body.transports : ['internal']);

  if (!challenge || !credentialId || !publicKeySpkiB64) {
    return c.json({ success: false, error: 'Missing Passkey registration data (SPKI publicKey required).' }, 400);
  }
  if (alg !== -7) {
    return c.json({ success: false, error: `Unsupported Passkey algorithm (${alg}); ES256 (-7) required.` }, 400);
  }

  const chRes = await db.execute({
    sql: `SELECT expiresAt FROM WebAuthnChallenge WHERE challenge = ? AND purpose = 'REGISTER' AND founderEmail = ? LIMIT 1`,
    args: [challenge, f.sub]
  });
  await db.execute({ sql: `DELETE FROM WebAuthnChallenge WHERE challenge = ?`, args: [challenge] });
  if (!chRes.rows?.[0] || Number(chRes.rows[0].expiresAt) < Date.now()) {
    return c.json({ success: false, error: 'Registration challenge expired or invalid.' }, 400);
  }

  const id = `pk_${crypto.randomUUID()}`;
  await db.execute({
    sql: `INSERT INTO FounderPasskey (id, founderEmail, credentialId, publicKeySpkiB64, signCount, transportsJson, label)
          VALUES (?, ?, ?, ?, 0, ?, ?)`,
    args: [id, f.sub, credentialId, publicKeySpkiB64, transportsJson, label]
  });

  await db.execute({
    sql: `INSERT INTO SecuritySiemEvent (id, storeId, actor, eventType, severity, sourceIp, summary)
          VALUES (?, 'GLOBAL', ?, 'FOUNDER_PASSKEY_ENROLLED', 'MEDIUM', ?, ?)`,
    args: [`siem_${crypto.randomUUID()}`, f.sub, getClientIp(c), `Enrolled hardware WebAuthn passkey: ${label}`]
  });

  return c.json({ success: true, id, label });
});

app.delete('/auth/passkeys/:id', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  const f = c.get('founder');
  const pkId = c.req.param('id');
  await db.execute({
    sql: `DELETE FROM FounderPasskey WHERE id = ? AND founderEmail = ?`,
    args: [pkId, f.sub]
  });
  await db.execute({
    sql: `INSERT INTO SecuritySiemEvent (id, storeId, actor, eventType, severity, sourceIp, summary)
          VALUES (?, 'GLOBAL', ?, 'FOUNDER_PASSKEY_REMOVED', 'HIGH', ?, ?)`,
    args: [`siem_${crypto.randomUUID()}`, f.sub, getClientIp(c), `Removed Passkey ${pkId}`]
  });
  return c.json({ success: true });
});

app.post('/control/panic-revoke', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  const f = c.get('founder');
  const ip = getClientIp(c);
  const ua = c.req.header('user-agent') || '';

  const epochRes = await db.execute(
    `SELECT value FROM ControlStateConfig WHERE key = 'founder_session_epoch'`
  );
  const nextEpoch = Number(epochRes.rows?.[0]?.value || 1) + 1;

  await db.execute({
    sql: `INSERT INTO ControlStateConfig (key, value, updatedAt) VALUES ('founder_session_epoch', ?, CURRENT_TIMESTAMP)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updatedAt = CURRENT_TIMESTAMP`,
    args: [String(nextEpoch)]
  });

  await db.execute({
    sql: `INSERT INTO SecuritySiemEvent (id, storeId, actor, eventType, severity, sourceIp, userAgent, summary)
          VALUES (?, 'GLOBAL', ?, 'PANIC_SESSION_REVOKE', 'CRITICAL', ?, ?, ?)`,
    args: [
      `siem_${crypto.randomUUID()}`,
      f.sub,
      ip,
      ua.slice(0, 180),
      `Founder revoked all active Control Plane sessions (epoch=${nextEpoch})`
    ]
  });

  await panicRevokeHub(c.env);
  return c.json({ success: true, newEpoch: nextEpoch });
});

// Real-Time Authenticated WebSocket / SSE Endpoints
app.get('/stream', async (c) => {
  const token = c.req.query('token') || '';
  const scope = sanitizeTelemetryText(c.req.query('scope') || 'global', 64);
  const mode = c.req.query('mode') || 'ws';
  const payload = await verifyFounderJwt(token, c.env.CONTROL_JWT_SECRET);
  if (!payload) {
    return c.json({ success: false, error: 'Invalid or expired stream token' }, 401);
  }
  const db = getDb(c.env);
  const epochRes = await db.execute(
    `SELECT value FROM ControlStateConfig WHERE key = 'founder_session_epoch'`
  );
  const currentEpoch = Number(epochRes.rows?.[0]?.value || 1);
  if (payload.epoch !== currentEpoch) {
    return c.json({ success: false, error: 'Stream session revoked' }, 401);
  }

  const stub = getHubStub(c.env);
  if (!stub) return c.json({ success: false, error: 'Stream Hub unavailable' }, 503);

  if (mode === 'sse' || c.req.header('upgrade')?.toLowerCase() !== 'websocket') {
    const res = await stub.fetch(`https://hub-internal/sse?scope=${encodeURIComponent(scope)}`);
    return new Response(res.body, {
      status: res.status,
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'Access-Control-Allow-Origin': c.req.header('origin') || '*'
      }
    });
  }

  const doUrl = new URL('https://hub-internal/ws-founder');
  doUrl.searchParams.set('email', payload.sub);
  doUrl.searchParams.set('epoch', String(payload.epoch));
  doUrl.searchParams.set('scope', scope);
  return stub.fetch(new Request(doUrl.toString(), c.req.raw));
});

app.get('/ingest/stream', async (c) => {
  const key = c.req.header('x-telemetry-ingest-key') || c.req.query('ingestKey') || '';
  const terminalId = sanitizeTelemetryText(c.req.query('terminalId') || 'POS-LENOVO-MASTER', 64);
  const db = getDb(c.env);
  const authKey = await authenticateStoreIngestKey(db, key);
  if (!authKey) {
    return c.json({ success: false, error: 'Unauthorized ingest stream key' }, 401);
  }
  const stub = getHubStub(c.env);
  if (!stub) return c.json({ success: false, error: 'Stream Hub unavailable' }, 503);
  if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') {
    return c.json({ success: false, error: 'Expected WebSocket upgrade' }, 426);
  }
  const doUrl = new URL('https://hub-internal/ws-store');
  doUrl.searchParams.set('storeId', authKey.storeId);
  doUrl.searchParams.set('terminalId', terminalId);
  return stub.fetch(new Request(doUrl.toString(), c.req.raw));
});

// ====================================================================
// 2. WRITE-ONLY TELEMETRY INGESTION (Tenant Data Plane -> Control Plane)
// ====================================================================
interface CachedIngestKey {
  id: string;
  storeId: string;
  scopes: string;
  cachedAt: number;
  lastTouchAt: number;
}
const INGEST_KEY_CACHE_TTL_MS = 60_000;
const INGEST_KEY_TOUCH_INTERVAL_MS = 300_000;
const ingestKeyCache = new Map<string, CachedIngestKey>();

function invalidateIngestKeyCacheForStore(storeId: string) {
  for (const [k, v] of ingestKeyCache.entries()) {
    if (v.storeId === storeId) ingestKeyCache.delete(k);
  }
}

async function authenticateStoreIngestKey(db: Client, rawKey: string, ctx?: ExecutionContext) {
  if (!rawKey) return null;
  const hash = await sha256Hex(rawKey.trim());
  const now = Date.now();
  const cached = ingestKeyCache.get(hash);
  if (cached && now - cached.cachedAt < INGEST_KEY_CACHE_TTL_MS) {
    if (now - cached.lastTouchAt >= INGEST_KEY_TOUCH_INTERVAL_MS) {
      cached.lastTouchAt = now;
      const touchPromise = db.execute({
        sql: `UPDATE ControlIngestKey SET lastUsedAt = CURRENT_TIMESTAMP WHERE id = ?`,
        args: [cached.id]
      }).catch(() => {});
      if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(touchPromise);
    }
    return { id: cached.id, storeId: cached.storeId, scopes: cached.scopes };
  }

  const res = await db.execute({
    sql: `SELECT id, storeId, scopes FROM ControlIngestKey WHERE keyHash = ? AND isActive = 1 LIMIT 1`,
    args: [hash]
  });
  const row = res.rows?.[0];
  if (!row) {
    ingestKeyCache.delete(hash);
    return null;
  }

  const entry: CachedIngestKey = {
    id: String(row.id),
    storeId: String(row.storeId),
    scopes: String(row.scopes),
    cachedAt: now,
    lastTouchAt: cached ? cached.lastTouchAt : 0
  };
  ingestKeyCache.set(hash, entry);

  if (now - entry.lastTouchAt >= INGEST_KEY_TOUCH_INTERVAL_MS) {
    entry.lastTouchAt = now;
    const touchPromise = db.execute({
      sql: `UPDATE ControlIngestKey SET lastUsedAt = CURRENT_TIMESTAMP WHERE id = ?`,
      args: [entry.id]
    }).catch(() => {});
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(touchPromise);
  }

  return { id: entry.id, storeId: entry.storeId, scopes: entry.scopes };
}

app.post('/ingest/heartbeat', async (c) => {
  const key = c.req.header('x-telemetry-ingest-key') || '';
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  const authKey = await authenticateStoreIngestKey(db, key);
  if (!authKey) {
    return c.json({ success: false, error: 'Unauthorized ingest key.' }, 401);
  }

  const body = await c.req.json().catch(() => ({}));
  const storeId = authKey.storeId; // Cryptographically bound to key owner — ignores spoofed storeId
  const terminalId = String(body?.terminalId || 'POS-MASTER-01').slice(0, 64);
  const hostname = String(body?.hostname || '').slice(0, 80);
  const deviceModel = String(body?.deviceModel || 'Lenovo Master Node').slice(0, 80);
  const lanIp = String(body?.lanIp || '').slice(0, 48);
  const tailscaleIp = String(body?.tailscaleIp || '').slice(0, 48);
  const appVersion = String(body?.appVersion || 'unknown').slice(0, 32);
  const dbSizeKb = Number(body?.dbSizeKb || 0);
  const walSizeKb = Number(body?.walSizeKb || 0);
  const eventLoopLagMs = Number(body?.eventLoopLagMs || 0);
  const memoryRssMb = Number(body?.memoryRssMb || 0);
  const outboxPending = Number(body?.outboxPending || 0);
  const printerStatus = String(body?.printerStatus || 'UNKNOWN').slice(0, 32);
  const nfcStatus = String(body?.nfcStatus || 'UNKNOWN').slice(0, 32);
  const voidCount24h = Number(body?.voidCount24h || 0);
  const noSaleDrawerPops24h = Number(body?.noSaleDrawerPops24h || 0);
  const flaggedCashiers24h = Number(body?.flaggedCashiers24h || 0);

  // Hardware MDM telemetry fields
  const diskFreeGb = body?.diskFreeGb !== undefined && body?.diskFreeGb !== null ? Number(body.diskFreeGb) : null;
  const walSizeMb =
    body?.walSizeMb !== undefined && body?.walSizeMb !== null
      ? Number(body.walSizeMb)
      : Number((walSizeKb / 1024).toFixed(2));
  const ramFreeMb = body?.ramFreeMb !== undefined && body?.ramFreeMb !== null ? Number(body.ramFreeMb) : null;
  const printerPaperOrError = body?.printerPaperOrError
    ? sanitizeTelemetryText(body.printerPaperOrError, 120)
    : null;
  const appUptimeHours =
    body?.appUptimeHours !== undefined && body?.appUptimeHours !== null ? Number(body.appUptimeHours) : null;
  const batteryPct = body?.batteryPct !== undefined && body?.batteryPct !== null ? Number(body.batteryPct) : null;
  const wifiRssiDbm =
    body?.wifiRssiDbm !== undefined && body?.wifiRssiDbm !== null ? Number(body.wifiRssiDbm) : null;
  const lastBackupSha256 = body?.lastBackupSha256 ? sanitizeTelemetryText(body.lastBackupSha256, 80) : null;

  await db.execute({
    sql: `INSERT INTO ControlTerminalNode (
            id, storeId, terminalId, hostname, deviceModel, lanIp, tailscaleIp, appVersion,
            dbSizeKb, walSizeKb, eventLoopLagMs, memoryRssMb, outboxPending,
            printerStatus, nfcStatus, voidCount24h, noSaleDrawerPops24h, flaggedCashiers24h,
            diskFreeGb, walSizeMb, ramFreeMb, printerPaperOrError, appUptimeHours, batteryPct, wifiRssiDbm,
            lastMetricsJson, status, lastSeenAt
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ONLINE', CURRENT_TIMESTAMP)
          ON CONFLICT(storeId, terminalId) DO UPDATE SET
            hostname = excluded.hostname,
            deviceModel = excluded.deviceModel,
            lanIp = excluded.lanIp,
            tailscaleIp = excluded.tailscaleIp,
            appVersion = excluded.appVersion,
            dbSizeKb = excluded.dbSizeKb,
            walSizeKb = excluded.walSizeKb,
            eventLoopLagMs = excluded.eventLoopLagMs,
            memoryRssMb = excluded.memoryRssMb,
            outboxPending = excluded.outboxPending,
            printerStatus = excluded.printerStatus,
            nfcStatus = excluded.nfcStatus,
            voidCount24h = excluded.voidCount24h,
            noSaleDrawerPops24h = excluded.noSaleDrawerPops24h,
            flaggedCashiers24h = excluded.flaggedCashiers24h,
            diskFreeGb = COALESCE(excluded.diskFreeGb, ControlTerminalNode.diskFreeGb),
            walSizeMb = COALESCE(excluded.walSizeMb, ControlTerminalNode.walSizeMb),
            ramFreeMb = COALESCE(excluded.ramFreeMb, ControlTerminalNode.ramFreeMb),
            printerPaperOrError = COALESCE(excluded.printerPaperOrError, ControlTerminalNode.printerPaperOrError),
            appUptimeHours = COALESCE(excluded.appUptimeHours, ControlTerminalNode.appUptimeHours),
            batteryPct = COALESCE(excluded.batteryPct, ControlTerminalNode.batteryPct),
            wifiRssiDbm = COALESCE(excluded.wifiRssiDbm, ControlTerminalNode.wifiRssiDbm),
            lastMetricsJson = excluded.lastMetricsJson,
            status = 'ONLINE',
            lastSeenAt = CURRENT_TIMESTAMP`,
    args: [
      `${storeId}::${terminalId}`,
      storeId,
      terminalId,
      hostname,
      deviceModel,
      lanIp,
      tailscaleIp,
      appVersion,
      dbSizeKb,
      walSizeKb,
      eventLoopLagMs,
      memoryRssMb,
      outboxPending,
      printerStatus,
      nfcStatus,
      voidCount24h,
      noSaleDrawerPops24h,
      flaggedCashiers24h,
      diskFreeGb,
      walSizeMb,
      ramFreeMb,
      printerPaperOrError,
      appUptimeHours,
      batteryPct,
      wifiRssiDbm,
      JSON.stringify(body?.extra || {}).slice(0, 2000)
    ]
  });

  await db.execute({
    sql: `INSERT INTO TerminalHeartbeat (
            id, storeId, terminalId, appVersion, dbSizeKb, walSizeKb,
            eventLoopLagMs, memoryRssMb, outboxPending, voidCount24h, noSaleDrawerPops24h,
            diskFreeGb, walSizeMb, ramFreeMb, printerPaperOrError, appUptimeHours, batteryPct, wifiRssiDbm,
            payloadJson
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      `hb_${crypto.randomUUID()}`,
      storeId,
      terminalId,
      appVersion,
      dbSizeKb,
      walSizeKb,
      eventLoopLagMs,
      memoryRssMb,
      outboxPending,
      voidCount24h,
      noSaleDrawerPops24h,
      diskFreeGb,
      walSizeMb,
      ramFreeMb,
      printerPaperOrError,
      appUptimeHours,
      batteryPct,
      wifiRssiDbm,
      JSON.stringify(body?.extra || {}).slice(0, 2000)
    ]
  });

  await db.execute({
    sql: `UPDATE ControlStore
          SET lastHeartbeatAt = CURRENT_TIMESTAMP,
              lastBackupSha256 = COALESCE(?, lastBackupSha256),
              updatedAt = CURRENT_TIMESTAMP
          WHERE id = ?`,
    args: [lastBackupSha256, storeId]
  });

  // Auto-detect infrastructure & MDM anomalies directly from heartbeat metrics
  const walFp = (await sha256Hex(`WAL_BLOAT|${storeId}|${terminalId}`)).slice(0, 24);
  if (walSizeMb > 250 || walSizeKb > 15360) {
    const severity = walSizeMb > 250 ? 'P1' : 'P2';
    await db.execute({
      sql: `INSERT INTO AnomalyIssue (fingerprint, storeId, source, category, severity, title, latestMessage, occurrenceCount, status)
            VALUES (?, ?, 'POS_TELEMETRY', 'SQLITE_WAL', ?, ?, ?, 1, 'OPEN')
            ON CONFLICT(fingerprint) DO UPDATE SET
              severity = excluded.severity,
              occurrenceCount = AnomalyIssue.occurrenceCount + 1,
              latestMessage = excluded.latestMessage,
              status = 'OPEN',
              lastSeenAt = CURRENT_TIMESTAMP`,
      args: [
        walFp,
        storeId,
        severity,
        `SQLite WAL bloat on ${terminalId}`,
        `local.db-wal grew to ${walSizeMb.toFixed(1)} MB (${walSizeKb.toFixed(0)} KB, checkpoint needed)`
      ]
    });
  } else {
    await db.execute({
      sql: `UPDATE AnomalyIssue SET status = 'RESOLVED', resolvedAt = CURRENT_TIMESTAMP WHERE fingerprint = ? AND status IN ('OPEN', 'ACKED')`,
      args: [walFp]
    });
  }

  const diskFp = (await sha256Hex(`DISK_LOW|${storeId}|${terminalId}`)).slice(0, 24);
  if (diskFreeGb !== null && Number.isFinite(diskFreeGb) && diskFreeGb < 5) {
    await db.execute({
      sql: `INSERT INTO AnomalyIssue (fingerprint, storeId, source, category, severity, title, latestMessage, occurrenceCount, status)
            VALUES (?, ?, 'HARDWARE_MDM', 'DISK_LOW', 'P1', ?, ?, 1, 'OPEN')
            ON CONFLICT(fingerprint) DO UPDATE SET
              occurrenceCount = AnomalyIssue.occurrenceCount + 1,
              latestMessage = excluded.latestMessage,
              status = 'OPEN',
              lastSeenAt = CURRENT_TIMESTAMP`,
      args: [
        diskFp,
        storeId,
        `Low SSD Space on ${terminalId}`,
        `Only ${diskFreeGb.toFixed(2)} GB free (< 5 GB threshold)`
      ]
    });
  } else if (diskFreeGb !== null && Number.isFinite(diskFreeGb)) {
    await db.execute({
      sql: `UPDATE AnomalyIssue SET status = 'RESOLVED', resolvedAt = CURRENT_TIMESTAMP WHERE fingerprint = ? AND status IN ('OPEN', 'ACKED')`,
      args: [diskFp]
    });
  }

  const printerFp = (await sha256Hex(`PRINTER_MDM|${storeId}|${terminalId}`)).slice(0, 24);
  const printerHasFault =
    Boolean(printerPaperOrError) &&
    !/^(ok|ready|online|normal|unknown)$/i.test(printerPaperOrError || '');
  if (printerHasFault) {
    await db.execute({
      sql: `INSERT INTO AnomalyIssue (fingerprint, storeId, source, category, severity, title, latestMessage, occurrenceCount, status)
            VALUES (?, ?, 'HARDWARE_MDM', 'PRINTER_HARDWARE', 'P2', ?, ?, 1, 'OPEN')
            ON CONFLICT(fingerprint) DO UPDATE SET
              occurrenceCount = AnomalyIssue.occurrenceCount + 1,
              latestMessage = excluded.latestMessage,
              status = 'OPEN',
              lastSeenAt = CURRENT_TIMESTAMP`,
      args: [printerFp, storeId, `Printer Alert on ${terminalId}`, String(printerPaperOrError)]
    });
  } else if (printerPaperOrError !== null) {
    await db.execute({
      sql: `UPDATE AnomalyIssue SET status = 'RESOLVED', resolvedAt = CURRENT_TIMESTAMP WHERE fingerprint = ? AND status IN ('OPEN', 'ACKED')`,
      args: [printerFp]
    });
  }

  if (flaggedCashiers24h > 0 || noSaleDrawerPops24h >= 4) {
    const fp = (await sha256Hex(`SHRINKAGE_RADAR|${storeId}|${new Date().toISOString().slice(0, 10)}`)).slice(0, 24);
    await db.execute({
      sql: `INSERT INTO AnomalyIssue (fingerprint, storeId, source, category, severity, title, latestMessage, occurrenceCount, status)
            VALUES (?, ?, 'SHRINKAGE_RADAR', 'FRAUD_RISK', 'P2', ?, ?, 1, 'OPEN')
            ON CONFLICT(fingerprint) DO UPDATE SET
              occurrenceCount = AnomalyIssue.occurrenceCount + 1,
              latestMessage = excluded.latestMessage,
              status = 'OPEN',
              lastSeenAt = CURRENT_TIMESTAMP`,
      args: [
        fp,
        storeId,
        `Elevated Drawer/Void Signal (${storeId})`,
        `Voids(24h)=${voidCount24h}, No-Sale Drawer Pops=${noSaleDrawerPops24h}, Flagged Cashiers=${flaggedCashiers24h}`
      ]
    });
  } else {
    const fp = (await sha256Hex(`SHRINKAGE_RADAR|${storeId}|${new Date().toISOString().slice(0, 10)}`)).slice(0, 24);
    await db.execute({
      sql: `UPDATE AnomalyIssue SET status = 'RESOLVED', resolvedAt = CURRENT_TIMESTAMP WHERE fingerprint = ? AND status IN ('OPEN', 'ACKED')`,
      args: [fp]
    });
  }

  c.executionCtx.waitUntil(
    emitToHub(c.env, {
      type: 'HARDWARE_DELTA',
      storeId,
      severity: (diskFreeGb !== null && diskFreeGb < 5) || walSizeMb > 250 ? 'P1' : 'INFO',
      title: `${terminalId} Heartbeat`,
      summary: `WAL ${walSizeMb.toFixed(1)} MB · Lag ${eventLoopLagMs}ms · Outbox ${outboxPending}${diskFreeGb !== null ? ` · Disk ${diskFreeGb.toFixed(1)}GB` : ''}`,
      data: {
        terminalId,
        dbSizeKb,
        walSizeKb,
        walSizeMb,
        diskFreeGb,
        ramFreeMb,
        printerPaperOrError,
        appUptimeHours,
        batteryPct,
        wifiRssiDbm,
        eventLoopLagMs,
        memoryRssMb,
        outboxPending,
        voidCount24h,
        noSaleDrawerPops24h
      }
    })
  );

  return c.json({ success: true, storeId, terminalId, receivedAt: new Date().toISOString() });
});

app.post('/ingest/siem', async (c) => {
  const key = c.req.header('x-telemetry-ingest-key') || '';
  const db = getDb(c.env);
  const authKey = await authenticateStoreIngestKey(db, key);
  if (!authKey) {
    return c.json({ success: false, error: 'Unauthorized ingest key.' }, 401);
  }

  const body = await c.req.json().catch(() => ({}));
  const eventType = sanitizeTelemetryText(body?.eventType || 'SECURITY_EVENT', 64);
  const severity = ['INFO', 'MEDIUM', 'HIGH', 'CRITICAL'].includes(body?.severity)
    ? body.severity
    : 'MEDIUM';
  const actor = sanitizeTelemetryText(body?.actor || 'store_node', 80);
  const summary = sanitizeTelemetryText(body?.summary || eventType, 280);
  const sourceIp = sanitizeTelemetryText(body?.sourceIp || getClientIp(c), 64);
  const detailsObj = body?.details || {};
  const detailsJson = sanitizeTelemetryText(JSON.stringify(detailsObj), 1800);

  await db.execute({
    sql: `INSERT INTO SecuritySiemEvent (id, storeId, actor, eventType, severity, sourceIp, summary, detailsJson)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      `siem_${crypto.randomUUID()}`,
      authKey.storeId,
      actor,
      eventType,
      severity,
      sourceIp,
      summary,
      detailsJson
    ]
  });

  // Auto-Quarantine & P1 Anomaly Escalation for Honeytoken Probes or Critical Attacks
  if (
    eventType === 'HONEYTOKEN_TRIGGERED' ||
    eventType === 'PIN_BRUTE_FORCE_LOCKOUT' ||
    Boolean(detailsObj?.autoQuarantine)
  ) {
    if (sourceIp && sourceIp !== 'unknown') {
      const hours = eventType === 'HONEYTOKEN_TRIGGERED' ? 24 : 2;
      const expiresAt = new Date(Date.now() + hours * 3600 * 1000).toISOString();
      await db.execute({
        sql: `INSERT INTO QuarantinedIp (ip, storeId, reason, severity, autoQuarantined, expiresAt)
              VALUES (?, ?, ?, ?, 1, ?)
              ON CONFLICT(ip) DO UPDATE SET
                reason = excluded.reason,
                severity = excluded.severity,
                expiresAt = excluded.expiresAt`,
        args: [sourceIp, authKey.storeId, `${eventType}: ${summary.slice(0, 140)}`, severity, expiresAt]
      });
    }

    const fp = (await sha256Hex(`SIEM_ALERT|${authKey.storeId}|${eventType}|${sourceIp}`)).slice(0, 24);
    await db.execute({
      sql: `INSERT INTO AnomalyIssue (fingerprint, storeId, source, category, severity, title, latestMessage, occurrenceCount, status)
            VALUES (?, ?, 'SOC_SIEM', 'SECURITY_INTRUSION', 'P1', ?, ?, 1, 'OPEN')
            ON CONFLICT(fingerprint) DO UPDATE SET
              occurrenceCount = AnomalyIssue.occurrenceCount + 1,
              latestMessage = excluded.latestMessage,
              status = 'OPEN',
              lastSeenAt = CURRENT_TIMESTAMP`,
      args: [
        fp,
        authKey.storeId,
        `${eventType} (${sourceIp})`,
        summary
      ]
    });
  }

  c.executionCtx.waitUntil(
    emitToHub(c.env, {
      type: 'SIEM_EVENT',
      storeId: authKey.storeId,
      severity,
      title: eventType,
      summary: `${actor}: ${summary}`,
      data: { sourceIp }
    })
  );

  return c.json({ success: true });
});

// Internal Edge/Store Quarantine Lookup + Internal Service-Binding SIEM Ingest
const quarantineCache: {
  fetchedAt: number;
  map: Map<string, { reason: string | null; expiresAt: string | null }>;
} = {
  fetchedAt: 0,
  map: new Map()
};

app.get('/internal/store-runtime', async (c) => {
  // Restricted strictly to internal Cloudflare Service Binding traffic (host control-internal)
  if (new URL(c.req.url).hostname !== 'control-internal') {
    return c.json({ success: false, error: 'Forbidden: internal binding only.' }, 403);
  }
  const rawLookup = sanitizeTelemetryText(c.req.query('storeId') || c.req.query('slug') || '', 64);
  if (!rawLookup) {
    return c.json({ success: false, error: 'storeId or slug required.' }, 400);
  }
  const db = getDb(c.env);
  await ensureControlTierSchema(db);

  const normalizedSlugStore = `store_${rawLookup.toLowerCase().replace(/[^a-z0-9]/g, '_')}`;
  const storeRes = await db.execute({
    sql: `SELECT id, tenantId, storeName, region, tursoDbName, tursoDbUrl, tursoAuthToken,
                 rolloutRing, pinnedVersion, licensed, planTier, monthlyPriceBhd, supplierBillLimit,
                 maxCounters, deploymentMode, brandProfileJson,
                 billingStatus, trialEndsAt, graceEndsAt, lastInvoiceAt, lastBackupSha256, lastRestoreDrillAt,
                 provisioningSource, ownerPhone
          FROM ControlStore
          WHERE id = ? OR id = ? OR tursoDbName = ?
          LIMIT 1`,
    args: [rawLookup, normalizedSlugStore, rawLookup]
  });
  const store = storeRes.rows?.[0] as any;
  if (!store) {
    return c.json({ success: false, error: 'Store not found' }, 404);
  }

  const [flagRes, seatRes] = await Promise.all([
    db.execute({
      sql: `SELECT flagsJson FROM StoreFeatureFlags WHERE storeId = ? LIMIT 1`,
      args: [store.id]
    }),
    db.execute({
      sql: `SELECT COUNT(*) as cnt FROM ControlTerminalSeat WHERE storeId = ? AND status = 'ACTIVE'`,
      args: [store.id]
    })
  ]);
  const planTier = normalizePlanTier(store.planTier);
  const preset = getTierPreset(planTier);
  const billingStatus = normalizeBillingStatus(store.billingStatus);
  const effectiveRing = resolveEffectiveRolloutRing(String(store.id), store.rolloutRing);
  let flagOverrides: Record<string, boolean> = {};
  try {
    flagOverrides = JSON.parse(String(flagRes.rows?.[0]?.flagsJson || '{}'));
  } catch {}
  let brandProfile = sanitizeBrandProfile({}, String(store.storeName || 'Askar Store'));
  try {
    brandProfile = sanitizeBrandProfile(
      JSON.parse(String(store.brandProfileJson || '{}')),
      String(store.storeName || 'Askar Store')
    );
  } catch {}

  return c.json({
    success: true,
    storeId: String(store.id),
    tenantId: String(store.tenantId),
    storeName: String(store.storeName),
    region: String(store.region || 'Bahrain'),
    rolloutRing: effectiveRing,
    pinnedVersion: store.pinnedVersion ? String(store.pinnedVersion) : null,
    licensed: Number(store.licensed) === 1 && billingStatus !== 'HARD_SUSPENDED',
    billingStatus,
    trialEndsAt: store.trialEndsAt || null,
    graceEndsAt: store.graceEndsAt || null,
    lastInvoiceAt: store.lastInvoiceAt || null,
    planTier,
    deploymentMode: String(store.deploymentMode || preset.deploymentMode),
    maxCounters: Number(store.maxCounters ?? preset.maxCounters),
    activeSeatCount: Number((seatRes.rows?.[0] as any)?.cnt || 0),
    provisioningSource: String(store.provisioningSource || 'FOUNDER'),
    supplierBillLimit: Number(store.supplierBillLimit ?? preset.supplierBillLimit),
    tursoDbUrl: store.tursoDbUrl ? String(store.tursoDbUrl) : null,
    tursoAuthToken: store.tursoAuthToken ? String(store.tursoAuthToken) : null,
    brandProfile,
    featureFlags: buildTierFeatureFlags(planTier, flagOverrides)
  });
});

app.get('/internal/quarantine-check', async (c) => {
  const ip = sanitizeTelemetryText(c.req.query('ip') || '', 64);
  if (!ip) return c.json({ quarantined: false });

  const now = Date.now();
  if (now - quarantineCache.fetchedAt > 60_000) {
    const db = getDb(c.env);
    const nowIso = new Date(now).toISOString();
    const res = await db.execute({
      sql: `SELECT ip, reason, expiresAt FROM QuarantinedIp WHERE expiresAt IS NULL OR expiresAt > ?`,
      args: [nowIso]
    });
    const nextMap = new Map<string, { reason: string | null; expiresAt: string | null }>();
    for (const r of res.rows || []) {
      nextMap.set(String(r.ip), {
        reason: r.reason ? String(r.reason) : null,
        expiresAt: r.expiresAt ? String(r.expiresAt) : null
      });
    }
    quarantineCache.map = nextMap;
    quarantineCache.fetchedAt = now;
  }

  const entry = quarantineCache.map.get(ip);
  const stillValid = Boolean(entry && (!entry.expiresAt || entry.expiresAt > new Date(now).toISOString()));
  return c.json({
    quarantined: stillValid,
    reason: stillValid ? entry?.reason || null : null,
    expiresAt: stillValid ? entry?.expiresAt || null : null
  });
});

app.post('/internal/onboarding/wa-verified', async (c) => {
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  const body = await c.req.json().catch(() => ({}));
  const challengeCode = String(body?.code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  const fromPhone = normalizePhoneDigits(body?.fromPhone || '');
  if (!challengeCode || !fromPhone) {
    return c.json({ ok: false, reason: 'INVALID_PAYLOAD' }, 400);
  }

  const now = Date.now();
  const res = await db.execute({
    sql: `SELECT id, expectedPhone, storeName, status, expiresAt
          FROM ControlOnboardingWaSession
          WHERE challengeCode = ? LIMIT 1`,
    args: [challengeCode]
  });
  const row = res.rows?.[0] as any;
  if (!row || row.status !== 'PENDING' || Number(row.expiresAt || 0) < now) {
    return c.json({ ok: false, reason: 'EXPIRED_OR_NOT_FOUND' }, 404);
  }

  const expectedPhone = normalizePhoneDigits(row.expectedPhone);
  const expectedTail = expectedPhone.slice(-8);
  const phoneMatches =
    expectedPhone === fromPhone ||
    (expectedTail.length === 8 && fromPhone.endsWith(expectedTail));
  if (!phoneMatches) {
    return c.json({
      ok: false,
      reason: 'PHONE_MISMATCH',
      expectedSuffix: expectedPhone.slice(-4)
    });
  }

  const nowIso = new Date(now).toISOString();
  const upd = await db.execute({
    sql: `UPDATE ControlOnboardingWaSession
          SET status = 'VERIFIED', verifiedPhone = ?, verifiedAt = ?
          WHERE id = ? AND status = 'PENDING'`,
    args: [fromPhone, nowIso, row.id]
  });
  if ((upd.rowsAffected ?? 0) < 1) {
    return c.json({ ok: false, reason: 'ALREADY_VERIFIED' }, 409);
  }

  return c.json({
    ok: true,
    sessionId: String(row.id),
    storeName: String(row.storeName),
    phone: `+${fromPhone}`
  });
});

app.post('/internal/edge-siem', async (c) => {
  // Called directly via Cloudflare Service Binding (CONTROL_API) from askar-edge-api
  const body = await c.req.json().catch(() => ({}));
  const storeId = sanitizeTelemetryText(body?.storeId || 'store_askar_01', 48);
  const eventType = sanitizeTelemetryText(body?.eventType || 'EDGE_SECURITY_EVENT', 64);
  const severity = ['INFO', 'MEDIUM', 'HIGH', 'CRITICAL'].includes(body?.severity)
    ? body.severity
    : 'MEDIUM';
  const actor = sanitizeTelemetryText(body?.actor || 'edge_gateway', 80);
  const summary = sanitizeTelemetryText(body?.summary || eventType, 280);
  const sourceIp = sanitizeTelemetryText(body?.sourceIp || getClientIp(c), 64);
  const detailsObj = body?.details || {};

  const db = getDb(c.env);
  await db.execute({
    sql: `INSERT INTO SecuritySiemEvent (id, storeId, actor, eventType, severity, sourceIp, summary, detailsJson)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      `siem_${crypto.randomUUID()}`,
      storeId,
      actor,
      eventType,
      severity,
      sourceIp,
      summary,
      sanitizeTelemetryText(JSON.stringify(detailsObj), 1800)
    ]
  });

  if (
    eventType === 'HONEYTOKEN_TRIGGERED' ||
    eventType === 'PIN_BRUTE_FORCE_LOCKOUT' ||
    Boolean(detailsObj?.autoQuarantine)
  ) {
    if (sourceIp && sourceIp !== 'unknown') {
      const hours = eventType === 'HONEYTOKEN_TRIGGERED' ? 24 : 2;
      const expiresAt = new Date(Date.now() + hours * 3600 * 1000).toISOString();
      await db.execute({
        sql: `INSERT INTO QuarantinedIp (ip, storeId, reason, severity, autoQuarantined, expiresAt)
              VALUES (?, ?, ?, ?, 1, ?)
              ON CONFLICT(ip) DO UPDATE SET reason = excluded.reason, severity = excluded.severity, expiresAt = excluded.expiresAt`,
        args: [sourceIp, storeId, `${eventType}: ${summary.slice(0, 140)}`, severity, expiresAt]
      });
    }
    const fp = (await sha256Hex(`SIEM_ALERT|${storeId}|${eventType}|${sourceIp}`)).slice(0, 24);
    await db.execute({
      sql: `INSERT INTO AnomalyIssue (fingerprint, storeId, source, category, severity, title, latestMessage, occurrenceCount, status)
            VALUES (?, ?, 'EDGE_SOC', 'SECURITY_INTRUSION', 'P1', ?, ?, 1, 'OPEN')
            ON CONFLICT(fingerprint) DO UPDATE SET
              occurrenceCount = AnomalyIssue.occurrenceCount + 1,
              latestMessage = excluded.latestMessage,
              status = 'OPEN',
              lastSeenAt = CURRENT_TIMESTAMP`,
      args: [fp, storeId, `${eventType} (${sourceIp})`, summary]
    });
  }

  c.executionCtx.waitUntil(
    emitToHub(c.env, {
      type: 'SIEM_EVENT',
      storeId,
      severity,
      title: eventType,
      summary: `${actor}: ${summary}`,
      data: { sourceIp }
    })
  );

  return c.json({ success: true });
});

// Phase 3 Ingest: 15-Minute Bank Ledger Merkle Proof, 6-Invariant, Set-Parity & Ping-Pong Certificate
app.post('/ingest/financial-proof', async (c) => {
  const key = c.req.header('x-telemetry-ingest-key') || '';
  const db = getDb(c.env);
  const authKey = await authenticateStoreIngestKey(db, key);
  if (!authKey) {
    return c.json({ success: false, error: 'Unauthorized ingest key.' }, 401);
  }

  const body = await c.req.json().catch(() => ({}));
  const storeId = authKey.storeId;
  const localLedgerCount = Number(body?.localLedgerCount || 0);
  const cloudLedgerCount = Number(body?.cloudLedgerCount || 0);
  const maxChainSeq = Number(body?.maxChainSeq || 0);
  const localRootHash = sanitizeTelemetryText(body?.localRootHash || '', 96);
  const cloudRootHash = sanitizeTelemetryText(body?.cloudRootHash || '', 96);
  const merkleParityMatch = body?.merkleParityMatch ? 1 : 0;
  const brokenHashLinks = Number(body?.brokenHashLinks || 0);
  const driftCustomerCount = Number(body?.driftCustomerCount || 0);
  const maxCustomerDriftBhd = Number(body?.maxCustomerDriftBhd || 0);
  const messSplitMismatchCount = Number(body?.messSplitMismatchCount || 0);
  const dueCycleMismatchCount = Number(body?.dueCycleMismatchCount || 0);
  const unbalancedJournalCount = Number(body?.unbalancedJournalCount || 0);
  const openShiftVarianceBhd = Number(body?.openShiftVarianceBhd || 0);
  const setParity = body?.setParity || {};
  const pingPongEvents = Array.isArray(body?.pingPongEvents) ? body.pingPongEvents : [];
  const discrepancies = Array.isArray(body?.discrepancies) ? body.discrepancies : [];
  const allInvariantsPass = body?.allInvariantsPass ? 1 : 0;

  const id = `proof_${crypto.randomUUID()}`;
  await db.execute({
    sql: `INSERT INTO FinancialProofCheckpoint (
            id, storeId, localLedgerCount, cloudLedgerCount, maxChainSeq, localRootHash, cloudRootHash,
            merkleParityMatch, brokenHashLinks, driftCustomerCount, maxCustomerDriftBhd,
            messSplitMismatchCount, dueCycleMismatchCount, unbalancedJournalCount, openShiftVarianceBhd,
            setParityJson, pingPongJson, allInvariantsPass
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      id,
      storeId,
      localLedgerCount,
      cloudLedgerCount,
      maxChainSeq,
      localRootHash,
      cloudRootHash,
      merkleParityMatch,
      brokenHashLinks,
      driftCustomerCount,
      maxCustomerDriftBhd,
      messSplitMismatchCount,
      dueCycleMismatchCount,
      unbalancedJournalCount,
      openShiftVarianceBhd,
      JSON.stringify(setParity).slice(0, 3000),
      JSON.stringify(pingPongEvents).slice(0, 3000),
      allInvariantsPass
    ]
  });

  // Resolve previous parity discrepancies cleanly if current set-parity & merkle checks are green
  if (discrepancies.length === 0 && merkleParityMatch === 1) {
    await db.execute({
      sql: `UPDATE ParityDiscrepancyLog SET status = 'RESOLVED', resolvedAt = CURRENT_TIMESTAMP
            WHERE storeId = ? AND status = 'OPEN'`,
      args: [storeId]
    });
  } else {
    for (const d of discrepancies.slice(0, 25)) {
      await db.execute({
        sql: `INSERT INTO ParityDiscrepancyLog (id, storeId, category, entityType, entityId, localDigest, cloudDigest, detailsJson, status)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'OPEN')`,
        args: [
          `par_${crypto.randomUUID()}`,
          storeId,
          sanitizeTelemetryText(d?.category || 'PARITY_DRIFT', 48),
          sanitizeTelemetryText(d?.entityType || 'Table', 48),
          sanitizeTelemetryText(d?.entityId || 'unknown', 80),
          sanitizeTelemetryText(d?.localDigest || '', 80),
          sanitizeTelemetryText(d?.cloudDigest || '', 80),
          sanitizeTelemetryText(JSON.stringify(d || {}), 1200)
        ]
      });
    }
  }

  // Escalate or auto-resolve P1 Financial Integrity AnomalyIssue
  const fp = (await sha256Hex(`FINANCIAL_PROOF|${storeId}`)).slice(0, 24);
  if (!allInvariantsPass || brokenHashLinks > 0 || !merkleParityMatch || pingPongEvents.length > 0) {
    await db.execute({
      sql: `INSERT INTO AnomalyIssue (fingerprint, storeId, source, category, severity, title, latestMessage, occurrenceCount, status)
            VALUES (?, ?, 'LEDGER_VAULT', 'FINANCIAL_INTEGRITY', 'P1', ?, ?, 1, 'OPEN')
            ON CONFLICT(fingerprint) DO UPDATE SET
              occurrenceCount = AnomalyIssue.occurrenceCount + 1,
              latestMessage = excluded.latestMessage,
              status = 'OPEN',
              lastSeenAt = CURRENT_TIMESTAMP`,
      args: [
        fp,
        storeId,
        `Financial Proof / Parity Failure (${storeId})`,
        `merkleMatch=${merkleParityMatch}, brokenHash=${brokenHashLinks}, driftCust=${driftCustomerCount}, messMismatch=${messSplitMismatchCount}, pingPong=${pingPongEvents.length}`
      ]
    });
  } else {
    await db.execute({
      sql: `UPDATE AnomalyIssue SET status = 'RESOLVED', resolvedAt = CURRENT_TIMESTAMP WHERE fingerprint = ? AND status IN ('OPEN', 'ACKED')`,
      args: [fp]
    });
  }

  c.executionCtx.waitUntil(
    emitToHub(c.env, {
      type: 'FINANCIAL_PROOF',
      storeId,
      severity: allInvariantsPass && merkleParityMatch ? 'INFO' : 'P1',
      title:
        allInvariantsPass && merkleParityMatch
          ? `Financial Proof Verified (${storeId})`
          : `Financial Parity Alert (${storeId})`,
      summary: `Local=${localLedgerCount}, Cloud=${cloudLedgerCount}, Merkle=${merkleParityMatch ? 'MATCH' : 'MISMATCH'}`,
      data: {
        id,
        storeId,
        localLedgerCount,
        cloudLedgerCount,
        merkleParityMatch: Boolean(merkleParityMatch),
        brokenHashLinks,
        driftCustomerCount,
        allInvariantsPass: Boolean(allInvariantsPass),
        localRootHash,
        cloudRootHash
      }
    })
  );

  return c.json({ success: true, id, allInvariantsPass: Boolean(allInvariantsPass) });
});

app.post('/ingest/backup-drill', async (c) => {
  const key = c.req.header('x-telemetry-ingest-key') || '';
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  const authKey = await authenticateStoreIngestKey(db, key);
  if (!authKey) {
    return c.json({ success: false, error: 'Unauthorized ingest key.' }, 401);
  }

  const body = await c.req.json().catch(() => ({}));
  const storeId = authKey.storeId;
  const backupFilename = sanitizeTelemetryText(body?.backupFilename || 'unknown.db', 160);
  const backupSha256 = sanitizeTelemetryText(body?.backupSha256 || '', 80);
  const backupSizeMb = Number(body?.backupSizeMb || 0);
  const integrityOk = body?.integrityOk ? 1 : 0;
  const brokenHashLinks = Number(body?.brokenHashLinks || 0);
  const khataDriftCount = Number(body?.khataDriftCount || 0);
  const dueCycleMismatches = Number(body?.dueCycleMismatches || 0);
  const unbalancedJournals = Number(body?.unbalancedJournals || 0);
  const summary = sanitizeTelemetryText(body?.summary || '', 400);

  const id = `drill_${crypto.randomUUID()}`;
  await db.execute({
    sql: `INSERT INTO BackupDrillLog (
            id, storeId, backupFilename, backupSha256, backupSizeMb, integrityOk,
            brokenHashLinks, khataDriftCount, dueCycleMismatches, unbalancedJournals, summary
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      id,
      storeId,
      backupFilename,
      backupSha256,
      backupSizeMb,
      integrityOk,
      brokenHashLinks,
      khataDriftCount,
      dueCycleMismatches,
      unbalancedJournals,
      summary
    ]
  });

  await db.execute({
    sql: `UPDATE ControlStore
          SET lastBackupSha256 = COALESCE(NULLIF(?, ''), lastBackupSha256),
              lastRestoreDrillAt = CURRENT_TIMESTAMP,
              updatedAt = CURRENT_TIMESTAMP
          WHERE id = ?`,
    args: [backupSha256, storeId]
  });

  const fp = (await sha256Hex(`BACKUP_DRILL|${storeId}`)).slice(0, 24);
  if (!integrityOk || brokenHashLinks > 0 || unbalancedJournals > 0) {
    await db.execute({
      sql: `INSERT INTO AnomalyIssue (fingerprint, storeId, source, category, severity, title, latestMessage, occurrenceCount, status)
            VALUES (?, ?, 'BACKUP_DRILL', 'DISASTER_RECOVERY', 'P1', ?, ?, 1, 'OPEN')
            ON CONFLICT(fingerprint) DO UPDATE SET
              occurrenceCount = AnomalyIssue.occurrenceCount + 1,
              latestMessage = excluded.latestMessage,
              status = 'OPEN',
              lastSeenAt = CURRENT_TIMESTAMP`,
      args: [
        fp,
        storeId,
        `SQLite Backup Restore Drill Failed (${storeId})`,
        summary || `integrityOk=${integrityOk}, brokenHashLinks=${brokenHashLinks}`
      ]
    });
  } else {
    await db.execute({
      sql: `UPDATE AnomalyIssue SET status = 'RESOLVED', resolvedAt = CURRENT_TIMESTAMP WHERE fingerprint = ? AND status IN ('OPEN', 'ACKED')`,
      args: [fp]
    });
  }

  c.executionCtx.waitUntil(
    emitToHub(c.env, {
      type: 'BACKUP_DRILL',
      storeId,
      severity: integrityOk && brokenHashLinks === 0 && unbalancedJournals === 0 ? 'INFO' : 'P1',
      title: integrityOk ? `Backup Restore Drill Passed (${storeId})` : `Backup Drill Failed (${storeId})`,
      summary: summary || `${backupFilename} (${backupSizeMb} MB)`,
      data: {
        id,
        storeId,
        backupFilename,
        backupSizeMb,
        integrityOk: Boolean(integrityOk),
        brokenHashLinks,
        unbalancedJournals
      }
    })
  );

  return c.json({ success: true, id, integrityOk: Boolean(integrityOk) });
});

// Public Schema-Validated RUM Crash & Error Beacon (zero secrets held on customer APK/PWA!)
const rumIpBucket = new Map<string, { count: number; resetAt: number }>();

app.post('/ingest/rum', async (c) => {
  const ip = getClientIp(c);
  const now = Date.now();
  const bucket = rumIpBucket.get(ip);
  if (bucket && bucket.resetAt > now && bucket.count >= 40) {
    return c.json({ success: false, error: 'RUM rate limit exceeded' }, 429);
  }
  rumIpBucket.set(ip, {
    count: bucket && bucket.resetAt > now ? bucket.count + 1 : 1,
    resetAt: bucket && bucket.resetAt > now ? bucket.resetAt : now + 60_000
  });

  const body = await c.req.json().catch(() => ({}));
  const appName = ['askar-khata-pwa', 'askar-admin-dashboard', 'pos-web', 'pos-mvp'].includes(body?.app)
    ? String(body.app)
    : 'askar-khata-pwa';
  const storeId = String(body?.storeId || 'store_askar_01').slice(0, 48);
  const appVersion = sanitizeTelemetryText(body?.appVersion || 'unknown', 32);
  const route = sanitizeTelemetryText(body?.route || '/', 140);
  const errorType = sanitizeTelemetryText(body?.errorType || 'RUNTIME_ERROR', 48);
  const httpStatus = Number.isFinite(Number(body?.httpStatus)) ? Number(body.httpStatus) : null;
  const message = sanitizeTelemetryText(body?.message || 'Unknown client error', 400);
  const stackTop = sanitizeTelemetryText(body?.stackTop || '', 600);
  const ua = sanitizeTelemetryText(c.req.header('user-agent') || '', 200);

  if (!message) {
    return c.json({ success: false, error: 'Missing error message' }, 400);
  }

  const normalizedMsg = message.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, '<UUID>').slice(0, 120);
  const fingerprint = (await sha256Hex(`${storeId}|${appName}|${errorType}|${route}|${normalizedMsg}`)).slice(0, 24);
  const severity = errorType === 'REACT_CRASH' || httpStatus === 401 || httpStatus === 500 ? 'P1' : 'P2';

  const db = getDb(c.env);
  await db.execute({
    sql: `INSERT INTO ClientTelemetryEvent (
            id, storeId, app, appVersion, route, errorType, httpStatus, message, stackTop, fingerprint, userAgent, metadataJson
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      `rum_${crypto.randomUUID()}`,
      storeId,
      appName,
      appVersion,
      route,
      errorType,
      httpStatus,
      message,
      stackTop,
      fingerprint,
      ua,
      sanitizeTelemetryText(JSON.stringify(body?.meta || {}), 800)
    ]
  });

  await db.execute({
    sql: `INSERT INTO AnomalyIssue (
            fingerprint, storeId, source, category, severity, title, latestMessage, appVersion, route, occurrenceCount, status, firstSeenAt, lastSeenAt
          ) VALUES (?, ?, ?, 'CLIENT_RUM', ?, ?, ?, ?, ?, 1, 'OPEN', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
          ON CONFLICT(fingerprint) DO UPDATE SET
            occurrenceCount = AnomalyIssue.occurrenceCount + 1,
            latestMessage = excluded.latestMessage,
            appVersion = COALESCE(excluded.appVersion, AnomalyIssue.appVersion),
            status = CASE WHEN AnomalyIssue.status = 'RESOLVED' THEN 'OPEN' ELSE AnomalyIssue.status END,
            lastSeenAt = CURRENT_TIMESTAMP`,
    args: [
      fingerprint,
      storeId,
      appName,
      severity,
      `${appName}: ${errorType} on ${route}`,
      message,
      appVersion,
      route
    ]
  });

  c.executionCtx.waitUntil(
    emitToHub(c.env, {
      type: 'RUM_CRASH',
      storeId,
      severity,
      title: `${appName}: ${errorType}`,
      summary: `${route} — ${message.slice(0, 140)}`,
      data: { appName, appVersion, route, httpStatus, fingerprint }
    })
  );

  return c.json({ success: true, fingerprint });
});

// Phase 4 Store Command Receiver Polling (Write-Only Key Auth + Ed25519 Signed Payloads)
app.get('/ingest/commands/poll', async (c) => {
  const key = c.req.header('x-telemetry-ingest-key') || '';
  const db = getDb(c.env);
  const authKey = await authenticateStoreIngestKey(db, key);
  if (!authKey) {
    return c.json({ success: false, error: 'Unauthorized ingest key.' }, 401);
  }

  const nowIso = new Date().toISOString();
  const res = await db.execute({
    sql: `SELECT id, storeId, commandType, payloadJson, nonce, issuedAt, expiresAt, signatureB64
          FROM ControlCommandQueue
          WHERE storeId = ? AND status = 'PENDING' AND expiresAt > ?
          ORDER BY createdAt ASC LIMIT 10`,
    args: [authKey.storeId, nowIso]
  });
  const commands = res.rows || [];

  for (const cmd of commands) {
    await db.execute({
      sql: `UPDATE ControlCommandQueue SET status = 'DELIVERED' WHERE id = ? AND status = 'PENDING'`,
      args: [String(cmd.id)]
    });
  }

  return c.json({ success: true, storeId: authKey.storeId, commands });
});

app.post('/ingest/commands/:id/ack', async (c) => {
  const key = c.req.header('x-telemetry-ingest-key') || '';
  const db = getDb(c.env);
  const authKey = await authenticateStoreIngestKey(db, key);
  if (!authKey) {
    return c.json({ success: false, error: 'Unauthorized ingest key.' }, 401);
  }

  const cmdId = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const status = body?.status === 'FAILED' ? 'FAILED' : 'EXECUTED';
  const resultJson = sanitizeTelemetryText(JSON.stringify(body?.result || {}), 2000);

  await db.execute({
    sql: `UPDATE ControlCommandQueue
          SET status = ?, resultJson = ?, ackedAt = CURRENT_TIMESTAMP
          WHERE id = ? AND storeId = ?`,
    args: [status, resultJson, cmdId, authKey.storeId]
  });

  return c.json({ success: true, id: cmdId, status });
});

// Public Pull Manifest Endpoint for Ring 0/1/2/3 Store & Client Auto-Updaters
app.get('/public/release-manifest/:storeId', async (c) => {
  const storeId = sanitizeTelemetryText(c.req.param('storeId'), 64);
  const installedVersion =
    sanitizeTelemetryText(c.req.query('version') || c.req.query('installed') || '', 48) || null;
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  const [storeRes, relRes, flagRes] = await Promise.all([
    db.execute({
      sql: `SELECT id, storeName, rolloutRing, pinnedVersion, licensed, planTier, deploymentMode,
                   maxCounters, supplierBillLimit, brandProfileJson,
                   billingStatus, trialEndsAt, graceEndsAt, lastInvoiceAt
            FROM ControlStore WHERE id = ? LIMIT 1`,
      args: [storeId]
    }),
    db.execute({
      sql: `SELECT appTarget, stableVersion, canaryVersion, minSupportedVersionCode, rolloutStage, paused, releaseNotes FROM ReleaseRingConfig`,
      args: []
    }),
    db.execute({ sql: `SELECT flagsJson FROM StoreFeatureFlags WHERE storeId = ? LIMIT 1`, args: [storeId] })
  ]);
  const store = storeRes.rows?.[0] as any;
  if (!store) return c.json({ success: false, error: 'Store not found' }, 404);
  const planTier = normalizePlanTier(store.planTier);
  const effectiveRing = resolveEffectiveRolloutRing(String(store.id), store.rolloutRing);
  const billingStatus = normalizeBillingStatus(store.billingStatus);
  const pinnedVersion = store.pinnedVersion ? String(store.pinnedVersion).trim() : null;
  const releases = relRes.rows || [];
  const posRelease = releases.find((r: any) => r.appTarget === 'pos-mvp') || releases[0] || null;
  const isPinnedFlagship = effectiveRing === 'RING_3_PINNED_FLAGSHIP';

  let targetVersion: string | null = null;
  let autoUpdateAllowed = true;
  if (isPinnedFlagship) {
    targetVersion = pinnedVersion || installedVersion || (posRelease?.stableVersion ? String(posRelease.stableVersion) : null);
    autoUpdateAllowed = false;
  } else if (effectiveRing === 'RING_0_CANARY') {
    targetVersion = posRelease?.canaryVersion ? String(posRelease.canaryVersion) : (posRelease?.stableVersion ? String(posRelease.stableVersion) : null);
    autoUpdateAllowed = !(posRelease && Number(posRelease.paused) === 1);
  } else {
    targetVersion = posRelease?.stableVersion ? String(posRelease.stableVersion) : null;
    autoUpdateAllowed = !(posRelease && Number(posRelease.paused) === 1);
  }

  let flagOverrides: Record<string, boolean> = {};
  try { flagOverrides = JSON.parse(String(flagRes.rows?.[0]?.flagsJson || '{}')); } catch {}
  let brandProfile = sanitizeBrandProfile({}, String(store.storeName || 'Askar POS'));
  try {
    const parsedBrand = JSON.parse(String(store.brandProfileJson || '{}'));
    brandProfile = sanitizeBrandProfile(parsedBrand, String(store.storeName || 'Askar POS'));
  } catch {}
  return c.json({
    success: true,
    rolloutRing: effectiveRing,
    pinnedVersion,
    targetVersion,
    autoUpdateAllowed,
    billingStatus,
    trialEndsAt: store.trialEndsAt || null,
    graceEndsAt: store.graceEndsAt || null,
    store: {
      id: store.id,
      storeName: store.storeName,
      rolloutRing: effectiveRing,
      pinnedVersion,
      targetVersion,
      autoUpdateAllowed,
      licensed: Number(store.licensed) === 1 && billingStatus !== 'HARD_SUSPENDED',
      billingStatus,
      trialEndsAt: store.trialEndsAt || null,
      graceEndsAt: store.graceEndsAt || null,
      lastInvoiceAt: store.lastInvoiceAt || null,
      planTier,
      deploymentMode: store.deploymentMode || getTierPreset(planTier).deploymentMode,
      maxCounters: Number(store.maxCounters || getTierPreset(planTier).maxCounters),
      supplierBillLimit: Number(store.supplierBillLimit ?? getTierPreset(planTier).supplierBillLimit),
      brandProfile
    },
    featureFlags: buildTierFeatureFlags(planTier, flagOverrides),
    releases
  });
});

function normalizeActivationCode(raw: string): string {
  const clean = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const body = clean.startsWith('ASK') && clean.length >= 9 ? clean.slice(3, 9) : clean.slice(0, 6);
  if (body.length !== 6) return '';
  return `ASK-${body.slice(0, 4)}-${body.slice(4, 6)}`;
}

async function issueStoreActivationCode(
  db: Client,
  storeId: string,
  ingestKeyPlain: string,
  createdBy: string
): Promise<{ code: string; expiresAt: string }> {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const rand = new Uint8Array(6);
  crypto.getRandomValues(rand);
  const chars = Array.from(rand).map((b) => alphabet[b % alphabet.length]).join('');
  const code = `ASK-${chars.slice(0, 4)}-${chars.slice(4, 6)}`;
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  await db.execute({
    sql: `INSERT INTO StoreActivationCode (code, storeId, ingestKeyPlain, expiresAt, createdBy)
          VALUES (?, ?, ?, ?, ?)`,
    args: [code, storeId, ingestKeyPlain, expiresAt, createdBy]
  });
  return { code, expiresAt };
}

// Public 1-Time Activation Code Exchange (All-in-One Desktop/Android Zero-Terminal Onboarding)
app.post('/public/activate', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const normalizedCode = normalizeActivationCode(String(body?.code || ''));
  const deviceName = sanitizeTelemetryText(body?.deviceName || 'Askar-One-Device', 80);
  if (!normalizedCode) {
    return c.json({ success: false, error: 'Enter a valid 8-character Activation Code (e.g. ASK-ABCD-23).' }, 400);
  }
  const db = getDb(c.env);
  await ensureControlTierSchema(db);

  const nowIso = new Date().toISOString();
  const codeRes = await db.execute({
    sql: `SELECT code, storeId, ingestKeyPlain, expiresAt, redeemedAt
          FROM StoreActivationCode WHERE code = ? LIMIT 1`,
    args: [normalizedCode]
  });
  const codeRow = codeRes.rows?.[0] as any;
  if (!codeRow) {
    return c.json({ success: false, error: 'Activation code not found.' }, 404);
  }
  if (codeRow.redeemedAt) {
    return c.json({ success: false, error: 'Activation code already used. Generate a new code in Control Plane.' }, 409);
  }
  if (String(codeRow.expiresAt) <= nowIso) {
    return c.json({ success: false, error: 'Activation code expired. Generate a fresh 24h code in Control Plane.' }, 410);
  }

  const storeId = String(codeRow.storeId);
  const [storeRes, flagRes] = await Promise.all([
    db.execute({
      sql: `SELECT id, tenantId, storeName, region, tursoDbName, tursoDbUrl, tursoAuthToken,
                   planTier, deploymentMode, maxCounters, supplierBillLimit, brandProfileJson, licensed, billingStatus
            FROM ControlStore WHERE id = ? LIMIT 1`,
      args: [storeId]
    }),
    db.execute({ sql: `SELECT flagsJson FROM StoreFeatureFlags WHERE storeId = ? LIMIT 1`, args: [storeId] })
  ]);
  const store = storeRes.rows?.[0] as any;
  if (!store) {
    return c.json({ success: false, error: 'Target store record not found.' }, 404);
  }

  const planTier = normalizePlanTier(store.planTier);
  const preset = getTierPreset(planTier);
  const maxCounters = Number(store.maxCounters || preset.maxCounters);
  const clientIp = getClientIp(c);
  const requestedDeviceId = sanitizeTelemetryText(
    body?.deviceId || `${deviceName.toLowerCase().replace(/[^a-z0-9]/g, '-')}-${(await sha256Hex(clientIp + deviceName)).slice(0, 8)}`,
    96
  );

  const seatCheck = await bindTerminalSeatWithLimit(db, storeId, maxCounters, requestedDeviceId, deviceName);
  if (!seatCheck.ok) {
    return c.json(
      {
        success: false,
        code: 'COUNTER_SEAT_LIMIT_REACHED',
        error: `This store is limited to ${seatCheck.maxCounters} active counter(s) on ${preset.shortName}. Upgrade plan in Control Plane to add another terminal.`,
        seatCount: seatCheck.seatCount,
        maxCounters: seatCheck.maxCounters,
        upgradeTier: planTier === 'PLAN1_STARTER' ? 'PLAN2_LIVE_EYE' : 'PLAN3_AUTOPILOT'
      },
      403
    );
  }

  // Atomically mark redeemed so concurrent replays cannot claim the same code twice
  const redeemRes = await db.execute({
    sql: `UPDATE StoreActivationCode
          SET redeemedAt = ?, redeemedDevice = ?
          WHERE code = ? AND redeemedAt IS NULL`,
    args: [nowIso, deviceName, normalizedCode]
  });
  if ((redeemRes.rowsAffected ?? 0) < 1) {
    return c.json({ success: false, error: 'Activation code already redeemed.' }, 409);
  }

  let flagOverrides: Record<string, boolean> = {};
  try { flagOverrides = JSON.parse(String(flagRes.rows?.[0]?.flagsJson || '{}')); } catch {}
  let brandProfile = sanitizeBrandProfile({}, String(store.storeName || 'Askar POS'));
  try {
    brandProfile = sanitizeBrandProfile(JSON.parse(String(store.brandProfileJson || '{}')), String(store.storeName || 'Askar POS'));
  } catch {}

  await db.execute({
    sql: `INSERT INTO ControlAuditTrail (id, actorEmail, action, targetStoreId, sourceIp, detailsJson)
          VALUES (?, ?, 'ACTIVATE_STORE_CODE', ?, ?, ?)`,
    args: [
      `aud_${crypto.randomUUID()}`,
      deviceName,
      storeId,
      getClientIp(c),
      JSON.stringify({ code: normalizedCode, deviceName, planTier })
    ]
  }).catch(() => {});

  const controlPlaneUrl = 'https://askar-control-api.layali-askar-pos.workers.dev';
  const tursoDbUrl = String(store.tursoDbUrl || '');
  const tursoAuthToken = String(store.tursoAuthToken || '');
  const ingestKeyPlain = String(codeRow.ingestKeyPlain || '');
  const tenantId = String(store.tenantId || `tenant_${storeId}`);

  const bootstrapEnv = [
    `STORE_ACTIVATED=true`,
    `TENANT_ID=${tenantId}`,
    `STORE_ID=${storeId}`,
    `STORE_NAME=${String(store.storeName || storeId)}`,
    `PLAN_TIER=${planTier}`,
    `DEPLOYMENT_MODE=${store.deploymentMode || preset.deploymentMode}`,
    tursoDbUrl ? `TURSO_DATABASE_URL=${tursoDbUrl}` : '',
    tursoAuthToken ? `TURSO_AUTH_TOKEN=${tursoAuthToken}` : '',
    `CONTROL_PLANE_URL=${controlPlaneUrl}`,
    `CONTROL_INGEST_KEY=${ingestKeyPlain}`
  ].filter(Boolean).join('\n');

  return c.json({
    success: true,
    storeId,
    tenantId,
    storeName: String(store.storeName || storeId),
    planTier,
    deploymentMode: store.deploymentMode || preset.deploymentMode,
    maxCounters,
    seatCount: seatCheck.seatCount,
    deviceId: requestedDeviceId,
    supplierBillLimit: Number(store.supplierBillLimit ?? preset.supplierBillLimit),
    tursoDbUrl,
    tursoAuthToken,
    controlPlaneUrl,
    controlIngestKey: ingestKeyPlain,
    brandProfile,
    featureFlags: buildTierFeatureFlags(planTier, flagOverrides),
    bootstrapEnv
  });
});

// Self-Serve "Gemini-Style" Onboarding: Config -> WhatsApp OTP -> Verify -> Provision
app.get('/public/onboarding/config', async (c) => {
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  const allowSelfServeOnboarding = await isSelfServeOnboardingEnabled(db);
  return c.json({
    success: true,
    allowSelfServeOnboarding,
    trialDays: 14,
    tierPresets: ORDERED_TIER_IDS.filter((tid) => tid !== 'ENTERPRISE').map((tid) => TIER_PRESETS[tid])
  });
});

app.post('/public/onboarding/start-otp', async (c) => {
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  if (!(await isSelfServeOnboardingEnabled(db))) {
    return c.json({ success: false, error: 'Self-serve store signups are temporarily paused. Contact Askar Support.' }, 403);
  }

  const clientIp = getClientIp(c);
  const now = Date.now();
  const lockKey = `otp:${clientIp}`;
  const lockState = await getGlobalLoginLockout(db, lockKey, now);
  if (lockState.lockedUntil > now) {
    const mins = Math.max(1, Math.ceil((lockState.lockedUntil - now) / 60000));
    return c.json({ success: false, error: `Too many OTP requests. Retry in ${mins} minute(s).` }, 429);
  }

  const body = await c.req.json().catch(() => ({}));
  const storeName = sanitizeTelemetryText(body?.storeName || '', 80).trim();
  const rawPhone = normalizePhoneDigits(body?.phone || '');
  if (!storeName || storeName.length < 2) {
    return c.json({ success: false, error: 'Enter a valid Store / Coldstore name.' }, 400);
  }
  if (rawPhone.length < 8 || rawPhone.length > 15) {
    return c.json({ success: false, error: 'Enter a valid WhatsApp phone number with country code (e.g. +973 3XXX XXXX).' }, 400);
  }

  // Throttle > 5 OTP dispatches to the same phone in 15 minutes
  const recentRes = await db.execute({
    sql: `SELECT COUNT(*) as cnt FROM ControlOnboardingOtp WHERE destination = ? AND expiresAt > ?`,
    args: [rawPhone, now - 10 * 60 * 1000]
  });
  if (Number((recentRes.rows?.[0] as any)?.cnt || 0) >= 5) {
    return c.json({ success: false, error: 'OTP cooldown active for this phone number. Wait a few minutes.' }, 429);
  }

  const otpId = `otp_${crypto.randomUUID()}`;
  const otpCode = generate6DigitOtp();
  const otpHash = await sha256Hex(`otp:${otpId}:${otpCode}`);
  const waSessionId = `was_${crypto.randomUUID()}`;
  const challengeCode = generateWaChallengeCode();
  const expiresAt = now + 10 * 60 * 1000;

  await db.batch(
    [
      {
        sql: `INSERT INTO ControlOnboardingOtp (id, destination, otpHash, ip, attempts, expiresAt)
              VALUES (?, ?, ?, ?, 0, ?)`,
        args: [otpId, rawPhone, otpHash, clientIp, expiresAt]
      },
      {
        sql: `INSERT INTO ControlOnboardingWaSession (id, challengeCode, expectedPhone, storeName, ip, status, expiresAt)
              VALUES (?, ?, ?, ?, ?, 'PENDING', ?)`,
        args: [waSessionId, challengeCode, rawPhone, storeName, clientIp, expiresAt]
      }
    ],
    'write'
  );

  if (lockState.count + 1 >= 10) {
    await recordGlobalLoginFailure(db, lockKey, lockState.count + 1, now + 15 * 60 * 1000, now);
  } else {
    await recordGlobalLoginFailure(db, lockKey, lockState.count + 1, 0, now);
  }

  const tplName = (c.env.WHATSAPP_OTP_TEMPLATE || 'askar_merchant_otp').trim();
  const waRes = await sendWhatsAppMessage(c.env, rawPhone, {
    templateName: tplName,
    languageCode: 'en',
    bodyParams: [otpCode],
    otpCopyCode: otpCode,
    fallbackText: `Askar POS Verification Code: ${otpCode}\nStore: ${storeName}\nValid for 10 minutes. Do not share this code.`
  });

  if (waRes.status !== 'SENT') {
    await sendFounderWhatsAppText(
      c.env,
      `[Askar Onboarding Request]\nStore: ${storeName}\nPhone: +${rawPhone}\nRelay Code: ${otpCode}\n1-Tap WA Token: ONBOARD ${challengeCode}`
    ).catch(() => {});
  } else {
    await sendFounderWhatsAppText(
      c.env,
      `[Askar New Signup OTP Sent]\nStore: ${storeName}\nPhone: +${rawPhone} (${waRes.method})`
    ).catch(() => {});
  }

  const waSenderDigits = '97333419252';
  const waVerifyText = `ONBOARD ${challengeCode}`;
  const waVerifyUrl = `https://wa.me/${waSenderDigits}?text=${encodeURIComponent(waVerifyText)}`;

  return c.json({
    success: true,
    otpId,
    waSessionId,
    challengeCode,
    waVerifyText,
    waVerifyUrl,
    waSenderPhone: `+${waSenderDigits}`,
    phone: `+${rawPhone}`,
    deliveryStatus: waRes.status,
    deliveryMethod: waRes.status === 'SENT' ? waRes.method : 'WA_1TAP_INBOUND',
    expiresInSeconds: 600,
    deliveryHint:
      waRes.status === 'SENT'
        ? `Enter the 6-digit WhatsApp code sent to +${rawPhone}, OR verify in 1 tap via WhatsApp.`
        : `Tap "Open WhatsApp & Send" (or scan the QR) to verify +${rawPhone} in 2 seconds — or enter the support code.`
  });
});

app.get('/public/onboarding/wa-status', async (c) => {
  const sessionId = sanitizeTelemetryText(c.req.query('sessionId') || '', 80);
  if (!sessionId) {
    return c.json({ success: false, error: 'sessionId required.' }, 400);
  }
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  const res = await db.execute({
    sql: `SELECT id, verifiedPhone, expectedPhone, status, expiresAt
          FROM ControlOnboardingWaSession WHERE id = ? LIMIT 1`,
    args: [sessionId]
  });
  const row = res.rows?.[0] as any;
  if (!row) {
    return c.json({ success: false, error: 'Verification session not found.' }, 404);
  }
  const now = Date.now();
  if (row.status === 'PENDING') {
    if (Number(row.expiresAt || 0) < now) {
      return c.json({ success: true, verified: false, status: 'EXPIRED' });
    }
    return c.json({ success: true, verified: false, status: 'PENDING' });
  }
  if (row.status === 'CONSUMED') {
    return c.json({ success: false, error: 'Verification session already claimed.' }, 409);
  }

  const consumeRes = await db.execute({
    sql: `UPDATE ControlOnboardingWaSession SET status = 'CONSUMED' WHERE id = ? AND status = 'VERIFIED'`,
    args: [sessionId]
  });
  if ((consumeRes.rowsAffected ?? 0) < 1) {
    return c.json({ success: true, verified: false, status: 'PENDING' });
  }

  const session = await issueOnboardingSessionForPhone(db, c.env, String(row.verifiedPhone || row.expectedPhone));
  return c.json({
    success: true,
    verified: true,
    status: 'VERIFIED',
    ...session
  });
});

app.post('/public/onboarding/verify-otp', async (c) => {
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  const body = await c.req.json().catch(() => ({}));
  const otpId = sanitizeTelemetryText(body?.otpId || '', 80);
  const rawCode = String(body?.code || '').replace(/\D/g, '').slice(0, 6);
  if (!otpId || rawCode.length !== 6) {
    return c.json({ success: false, error: 'Enter the 6-digit verification code.' }, 400);
  }

  const now = Date.now();
  const otpRes = await db.execute({
    sql: `SELECT id, destination, otpHash, attempts, expiresAt, consumedAt
          FROM ControlOnboardingOtp WHERE id = ? LIMIT 1`,
    args: [otpId]
  });
  const otpRow = otpRes.rows?.[0] as any;
  if (!otpRow) {
    return c.json({ success: false, error: 'Verification session not found. Request a new code.' }, 404);
  }
  if (otpRow.consumedAt) {
    return c.json({ success: false, error: 'Verification code already used.' }, 409);
  }
  if (Number(otpRow.expiresAt || 0) < now) {
    return c.json({ success: false, error: 'Verification code expired. Request a new code.' }, 410);
  }
  if (Number(otpRow.attempts || 0) >= 3) {
    return c.json({ success: false, error: 'Maximum verification attempts exceeded. Request a new code.' }, 429);
  }

  const submittedHash = await sha256Hex(`otp:${otpId}:${rawCode}`);
  if (submittedHash !== String(otpRow.otpHash)) {
    await db.execute({
      sql: `UPDATE ControlOnboardingOtp SET attempts = attempts + 1 WHERE id = ?`,
      args: [otpId]
    });
    return c.json({ success: false, error: 'Incorrect verification code.' }, 401);
  }

  const nowIso = new Date(now).toISOString();
  const consumeRes = await db.execute({
    sql: `UPDATE ControlOnboardingOtp SET consumedAt = ? WHERE id = ? AND consumedAt IS NULL`,
    args: [nowIso, otpId]
  });
  if ((consumeRes.rowsAffected ?? 0) < 1) {
    return c.json({ success: false, error: 'Verification code already consumed.' }, 409);
  }

  const session = await issueOnboardingSessionForPhone(db, c.env, String(otpRow.destination));

  return c.json({
    success: true,
    ...session
  });
});

app.post('/public/onboarding/provision', async (c) => {
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  if (!(await isSelfServeOnboardingEnabled(db))) {
    return c.json({ success: false, error: 'Self-serve store signups are paused right now.' }, 403);
  }

  const authHeader = c.req.header('authorization') || '';
  const bearerToken = authHeader.replace(/^Bearer\s+/i, '').trim();
  const merchantSecret = await deriveMerchantJwtSecret(c.env);
  const claims = bearerToken ? await verifyMerchantJwt(bearerToken, merchantSecret) : null;
  if (!claims) {
    return c.json({ success: false, error: 'Unauthorized: verify WhatsApp OTP before provisioning a store.' }, 401);
  }

  const body = await c.req.json().catch(() => ({}));
  const storeName = sanitizeTelemetryText(body?.storeName || '', 80).trim();
  const requestedTier = normalizePlanTier(body?.planTier || 'PLAN1_STARTER');
  if (requestedTier === 'ENTERPRISE') {
    return c.json({ success: false, error: 'Enterprise plan requires Founder sales activation.' }, 403);
  }
  const ownerPin = /^\d{4,6}$/.test(String(body?.ownerPin || '').trim()) ? String(body.ownerPin).trim() : '0000';
  const email = sanitizeTelemetryText(body?.email || `${claims.phone}@merchant.askar`, 80);
  const vatTrn = sanitizeTelemetryText(body?.vatTrn || '', 40);
  const region = sanitizeTelemetryText(body?.region || 'Bahrain', 40);
  const seedCatalog = body?.seedCatalog !== false;
  const deviceName = sanitizeTelemetryText(body?.deviceName || 'SelfServe-POS', 80);
  const clientIp = getClientIp(c);
  const deviceId = sanitizeTelemetryText(
    body?.deviceId || `dev_${(await sha256Hex(`${claims.sub}:${deviceName}:${clientIp}`)).slice(0, 16)}`,
    96
  );

  if (!storeName || storeName.length < 2) {
    return c.json({ success: false, error: 'Valid storeName required.' }, 400);
  }

  const accRes = await db.execute({
    sql: `SELECT id, phone, storeId, trialConsumedAt FROM ControlMerchantAccount WHERE id = ? LIMIT 1`,
    args: [claims.sub]
  });
  const account = accRes.rows?.[0] as any;
  if (!account) {
    return c.json({ success: false, error: 'Verified merchant account not found.' }, 404);
  }
  if (account.trialConsumedAt || account.storeId) {
    return c.json(
      {
        success: false,
        code: 'TRIAL_ALREADY_USED',
        error: `A trial store (${account.storeId || 'existing'}) was already created for +${account.phone}. Contact Askar Support to add another branch.`,
        existingStoreId: account.storeId || null
      },
      402
    );
  }

  // Generate unique slug (append short suffix if store_<slug> already exists)
  let rawSlug = slugifyStoreName(storeName, claims.phone);
  const dupCheck = await db.execute({
    sql: `SELECT id FROM ControlStore WHERE id = ? LIMIT 1`,
    args: [`store_${rawSlug.replace(/-/g, '_')}`]
  });
  if (dupCheck.rows?.length) {
    rawSlug = `${rawSlug.slice(0, 18)}-${Math.random().toString(36).slice(2, 6)}`;
  }

  const provision = await provisionIsolatedStoreCore(db, c.env, clientIp, {
    actor: `merchant:+${claims.phone}`,
    tenantName: storeName,
    storeName,
    rawSlug,
    region,
    ownerPhone: `+${claims.phone}`,
    ownerEmail: email,
    ownerPin,
    planTierRaw: requestedTier,
    brandProfileInput: {
      displayName: storeName,
      phone: `+${claims.phone}`,
      vatTrn
    },
    startTrial: true,
    provisioningSource: 'SELF_SERVE'
  });

  if (!provision.ok) {
    return c.json({ success: false, error: provision.error }, provision.status as any);
  }

  let seedSummary: { totalPackSkus: number; insertedCount: number; skippedExistingCount: number } | null = null;
  if (seedCatalog) {
    try {
      const httpUrl = provision.tursoDbUrl.replace(/^libsql:\/\//i, 'https://');
      const storeDb = createClient({ url: httpUrl, authToken: provision.storeTursoToken });
      seedSummary = await seedGccCatalogForStore(storeDb, provision.tenantId);
    } catch {
      seedSummary = null;
    }
  }

  const seat = await bindTerminalSeatWithLimit(
    db,
    provision.storeId,
    provision.preset.maxCounters,
    deviceId,
    deviceName
  );
  const nowIso = new Date().toISOString();
  await db.execute({
    sql: `UPDATE ControlMerchantAccount SET storeId = ?, email = COALESCE(NULLIF(?, ''), email), trialConsumedAt = ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
    args: [provision.storeId, email, nowIso, account.id]
  });

  const ownerSessionToken = await signMerchantJwt(
    { sub: account.id, role: 'MERCHANT_OWNER', phone: String(account.phone), storeId: provision.storeId },
    merchantSecret,
    86400
  );

  await emitToHub(c.env, {
    type: 'SELF_SERVE_SIGNUP',
    storeId: provision.storeId,
    severity: 'INFO',
    title: `Self-Serve Trial Started: ${provision.storeName}`,
    summary: `${provision.planTier} (14d Trial) · +${claims.phone} · ${seedSummary ? `${seedSummary.insertedCount} SKUs` : 'Empty catalog'}`,
    data: { storeId: provision.storeId, planTier: provision.planTier, ownerPhone: `+${claims.phone}` }
  }).catch(() => {});

  await sendFounderWhatsAppText(
    c.env,
    `🎉 New Self-Serve Store Trial!\nStore: ${provision.storeName} (${provision.storeId})\nPlan: ${provision.preset.shortName} (BD ${provision.monthlyPriceBhd}/mo, 14d Trial)\nOwner: +${claims.phone}\nSeat: ${seat.seatCount}/${seat.maxCounters}`
  ).catch(() => {});

  return c.json({
    success: true,
    storeId: provision.storeId,
    tenantId: provision.tenantId,
    storeName: provision.storeName,
    planTier: provision.planTier,
    billingStatus: provision.initialBillingStatus,
    trialEndsAt: provision.trialEndsAt,
    deploymentMode: provision.preset.deploymentMode,
    maxCounters: provision.preset.maxCounters,
    seatCount: seat.seatCount,
    deviceId,
    ownerSessionToken,
    controlIngestKey: provision.ingestPlain,
    brandProfile: provision.brandProfile,
    featureFlags: provision.defaultFlags,
    seedSummary
  });
});

// ====================================================================
// 3. FOUNDER CONTROL PLANE WORKSPACE API (/control/*)
// ====================================================================
app.get('/control/overview', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  const scope = c.req.query('scope') || 'global';
  const isSingleStore = scope !== 'global';

  const storeWhere = isSingleStore ? `WHERE id = ?` : ``;
  const scopedWhere = isSingleStore ? `WHERE storeId = ?` : ``;
  const args = isSingleStore ? [scope] : [];

  const [storesRes, nodesRes, openAnomaliesRes, recentProbesRes, clientErrCountRes, siemCountRes] =
    await Promise.all([
      db.execute({
        sql: `SELECT id, tenantId, storeName, region, tursoDbName, tursoDbUrl, edgeApiUrl, pwaUrl, posTunnelUrl,
                     rolloutRing, pinnedVersion, licensed, healthStatus, planTier, monthlyPriceBhd, supplierBillLimit,
                     maxCounters, deploymentMode, brandProfileJson,
                     billingStatus, trialEndsAt, graceEndsAt, lastInvoiceAt, lastBackupSha256, lastRestoreDrillAt,
                     lastHeartbeatAt, createdAt, updatedAt
              FROM ControlStore ${storeWhere} ORDER BY id ASC`,
        args
      }),
      db.execute({
        sql: `SELECT * FROM ControlTerminalNode ${scopedWhere} ORDER BY lastSeenAt DESC`,
        args
      }),
      db.execute({
        sql: `SELECT * FROM AnomalyIssue ${isSingleStore ? 'WHERE storeId = ? AND' : 'WHERE'} status IN ('OPEN', 'ACKED')
              ORDER BY CASE severity WHEN 'P1' THEN 1 WHEN 'P2' THEN 2 ELSE 3 END, lastSeenAt DESC LIMIT 25`,
        args
      }),
      db.execute({
        sql: `SELECT * FROM SyntheticProbeRun ${scopedWhere} ORDER BY checkedAt DESC LIMIT 30`,
        args
      }),
      db.execute({
        sql: `SELECT COUNT(*) as total24h FROM ClientTelemetryEvent
              WHERE createdAt >= datetime('now', '-24 hours') ${isSingleStore ? 'AND storeId = ?' : ''}`,
        args
      }),
      db.execute({
        sql: `SELECT COUNT(*) as high24h FROM SecuritySiemEvent
              WHERE severity IN ('HIGH', 'CRITICAL') AND createdAt >= datetime('now', '-24 hours') ${isSingleStore ? 'AND storeId = ?' : ''}`,
        args
      })
    ]);

  const probes = recentProbesRes.rows || [];
  const totalProbes = probes.length;
  const okProbes = probes.filter((p) => Number(p.ok) === 1).length;
  const syntheticUptimePct = totalProbes > 0 ? Number(((okProbes / totalProbes) * 100).toFixed(2)) : 100;

  let hotState: any = {};
  const stub = getHubStub(c.env);
  if (stub) {
    try {
      const hotRes = await stub.fetch('https://hub-internal/hot-state');
      hotState = await hotRes.json();
    } catch {}
  }

  return c.json({
    success: true,
    scope,
    summary: {
      totalStores: (storesRes.rows || []).length,
      onlineTerminals: (nodesRes.rows || []).filter((n) => n.status === 'ONLINE').length,
      totalTerminals: (nodesRes.rows || []).length,
      openAnomalies: (openAnomaliesRes.rows || []).length,
      p1Anomalies: (openAnomaliesRes.rows || []).filter((a) => a.severity === 'P1').length,
      syntheticUptimePct,
      clientErrors24h: Number(clientErrCountRes.rows?.[0]?.total24h || 0),
      highSiemAlerts24h: Number(siemCountRes.rows?.[0]?.high24h || 0)
    },
    hotStores: hotState.hotStores || {},
    recentFeed: hotState.recentFeed || [],
    connectedStores: hotState.connectedStores || 0,
    stores: storesRes.rows || [],
    terminals: nodesRes.rows || [],
    attentionQueue: openAnomaliesRes.rows || [],
    recentProbes: probes.slice(0, 12)
  });
});

app.get('/control/errors', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  const scope = c.req.query('scope') || 'global';
  const status = c.req.query('status') || '';

  const conds: string[] = [];
  const args: any[] = [];
  if (scope !== 'global') {
    conds.push('storeId = ?');
    args.push(scope);
  }
  if (status) {
    conds.push('status = ?');
    args.push(status);
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';

  const [issuesRes, recentEventsRes] = await Promise.all([
    db.execute({
      sql: `SELECT * FROM AnomalyIssue ${where} ORDER BY lastSeenAt DESC LIMIT 50`,
      args
    }),
    db.execute({
      sql: `SELECT * FROM ClientTelemetryEvent ${scope !== 'global' ? 'WHERE storeId = ?' : ''} ORDER BY createdAt DESC LIMIT 40`,
      args: scope !== 'global' ? [scope] : []
    })
  ]);

  return c.json({
    success: true,
    issues: issuesRes.rows || [],
    recentEvents: recentEventsRes.rows || []
  });
});

app.post('/control/errors/:fingerprint/status', requireFounderAuth, async (c) => {
  const fp = c.req.param('fingerprint');
  const body = await c.req.json().catch(() => ({}));
  const status = ['OPEN', 'ACKED', 'RESOLVED'].includes(body?.status) ? body.status : null;
  if (!status) {
    return c.json({ success: false, error: 'status must be OPEN, ACKED, or RESOLVED' }, 400);
  }

  const db = getDb(c.env);
  const f = c.get('founder');
  await db.execute({
    sql: `UPDATE AnomalyIssue
          SET status = ?,
              ackedAt = CASE WHEN ? = 'ACKED' THEN CURRENT_TIMESTAMP ELSE ackedAt END,
              resolvedAt = CASE WHEN ? = 'RESOLVED' THEN CURRENT_TIMESTAMP ELSE resolvedAt END
          WHERE fingerprint = ?`,
    args: [status, status, status, fp]
  });

  await db.execute({
    sql: `INSERT INTO ControlAuditTrail (id, actorEmail, action, targetStoreId, sourceIp, detailsJson)
          VALUES (?, ?, 'ANOMALY_STATUS_UPDATE', 'GLOBAL', ?, ?)`,
    args: [`aud_${crypto.randomUUID()}`, f.sub, getClientIp(c), JSON.stringify({ fingerprint: fp, status })]
  });

  return c.json({ success: true, fingerprint: fp, status });
});

app.get('/control/probes', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  const scope = c.req.query('scope') || 'global';
  const where = scope !== 'global' ? `WHERE storeId IN (?, 'GLOBAL')` : ``;
  const args = scope !== 'global' ? [scope] : [];
  const res = await db.execute({
    sql: `SELECT * FROM SyntheticProbeRun ${where} ORDER BY checkedAt DESC LIMIT 60`,
    args
  });
  return c.json({ success: true, probes: res.rows || [] });
});

app.post('/control/probes/run', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  const f = c.get('founder');
  const results = await runBlackboxCanaries(db, c.env);

  await db.execute({
    sql: `INSERT INTO ControlAuditTrail (id, actorEmail, action, targetStoreId, sourceIp, detailsJson)
          VALUES (?, ?, 'MANUAL_CANARY_PROBE', 'GLOBAL', ?, ?)`,
    args: [`aud_${crypto.randomUUID()}`, f.sub, getClientIp(c), JSON.stringify({ count: results.length })]
  });

  return c.json({ success: true, results });
});

app.get('/control/siem', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  const scope = c.req.query('scope') || 'global';
  const where = scope !== 'global' ? `WHERE storeId IN (?, 'GLOBAL')` : ``;
  const args = scope !== 'global' ? [scope] : [];

  const [siemRes, auditRes, keysRes] = await Promise.all([
    db.execute({ sql: `SELECT * FROM SecuritySiemEvent ${where} ORDER BY createdAt DESC LIMIT 60`, args }),
    db.execute({ sql: `SELECT * FROM ControlAuditTrail ORDER BY createdAt DESC LIMIT 40`, args: [] }),
    db.execute({
      sql: `SELECT id, storeId, keyPrefix, scopes, isActive, lastUsedAt, createdAt FROM ControlIngestKey ${scope !== 'global' ? 'WHERE storeId = ?' : ''} ORDER BY createdAt DESC`,
      args: scope !== 'global' ? [scope] : []
    })
  ]);

  return c.json({
    success: true,
    siemEvents: siemRes.rows || [],
    founderAuditTrail: auditRes.rows || [],
    ingestKeys: keysRes.rows || []
  });
});

app.post('/control/stores/:id/ingest-key/rotate', requireFounderAuth, async (c) => {
  const storeId = c.req.param('id');
  const db = getDb(c.env);
  const f = c.get('founder');

  const rawBytes = new Uint8Array(24);
  crypto.getRandomValues(rawBytes);
  const hex = Array.from(rawBytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  const newPlainKey = `ack_${storeId.replace(/[^a-z0-9]/gi, '')}_${hex}`;
  const keyHash = await sha256Hex(newPlainKey);
  const prefix = newPlainKey.slice(0, 16);

  await db.execute({ sql: `UPDATE ControlIngestKey SET isActive = 0 WHERE storeId = ?`, args: [storeId] });
  invalidateIngestKeyCacheForStore(storeId);
  await db.execute({
    sql: `INSERT INTO ControlIngestKey (id, storeId, keyPrefix, keyHash, scopes, isActive)
          VALUES (?, ?, ?, ?, 'telemetry:write', 1)`,
    args: [`key_${crypto.randomUUID()}`, storeId, prefix, keyHash]
  });

  await db.execute({
    sql: `INSERT INTO SecuritySiemEvent (id, storeId, actor, eventType, severity, sourceIp, summary)
          VALUES (?, ?, ?, 'INGEST_KEY_ROTATED', 'MEDIUM', ?, ?)`,
    args: [`siem_${crypto.randomUUID()}`, storeId, f.sub, getClientIp(c), `Telemetry ingest key rotated (prefix=${prefix})`]
  });

  return c.json({
    success: true,
    storeId,
    keyPrefix: prefix,
    plainKeyOnce: newPlainKey
  });
});

// Phase 2 SOC: IP Auto-Quarantine Management & Secret Rotation Registry
app.get('/control/quarantine', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  const res = await db.execute(
    `SELECT * FROM QuarantinedIp ORDER BY createdAt DESC LIMIT 100`
  );
  return c.json({ success: true, quarantinedIps: res.rows || [] });
});

app.post('/control/quarantine', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  const f = c.get('founder');
  const body = await c.req.json().catch(() => ({}));
  const ip = sanitizeTelemetryText(body?.ip || '', 64);
  const reason = sanitizeTelemetryText(body?.reason || 'Manual SOC block', 200);
  const hours = Number(body?.hours || 24);
  if (!ip) return c.json({ success: false, error: 'ip is required' }, 400);

  const expiresAt = hours > 0 ? new Date(Date.now() + hours * 3600 * 1000).toISOString() : null;
  await db.execute({
    sql: `INSERT INTO QuarantinedIp (ip, storeId, reason, severity, autoQuarantined, expiresAt)
          VALUES (?, 'GLOBAL', ?, 'HIGH', 0, ?)
          ON CONFLICT(ip) DO UPDATE SET reason = excluded.reason, expiresAt = excluded.expiresAt`,
    args: [ip, reason, expiresAt]
  });
  quarantineCache.fetchedAt = 0;

  await db.execute({
    sql: `INSERT INTO SecuritySiemEvent (id, storeId, actor, eventType, severity, sourceIp, summary)
          VALUES (?, 'GLOBAL', ?, 'IP_MANUALLY_QUARANTINED', 'HIGH', ?, ?)`,
    args: [`siem_${crypto.randomUUID()}`, f.sub, ip, `SOC blocked IP ${ip}: ${reason}`]
  });

  return c.json({ success: true, ip, expiresAt });
});

app.delete('/control/quarantine/:ip', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  const f = c.get('founder');
  const ip = decodeURIComponent(c.req.param('ip'));
  await db.execute({ sql: `DELETE FROM QuarantinedIp WHERE ip = ?`, args: [ip] });
  quarantineCache.fetchedAt = 0;
  await db.execute({
    sql: `INSERT INTO ControlAuditTrail (id, actorEmail, action, targetStoreId, sourceIp, detailsJson)
          VALUES (?, ?, 'IP_UNBANNED', 'GLOBAL', ?, ?)`,
    args: [`aud_${crypto.randomUUID()}`, f.sub, getClientIp(c), JSON.stringify({ unbannedIp: ip })]
  });
  return c.json({ success: true, unbannedIp: ip });
});

app.get('/control/secrets', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  const scope = c.req.query('scope') || 'global';
  const where = scope !== 'global' ? `WHERE storeId IN (?, 'GLOBAL')` : ``;
  const args = scope !== 'global' ? [scope] : [];
  const res = await db.execute({
    sql: `SELECT * FROM SecretRotationRegistry ${where} ORDER BY expiresAt ASC`,
    args
  });
  return c.json({ success: true, secrets: res.rows || [] });
});

app.post('/control/secrets/:id/rotate-mark', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  const f = c.get('founder');
  const id = c.req.param('id');
  const res = await db.execute({
    sql: `SELECT id, secretName, storeId, rotationIntervalDays FROM SecretRotationRegistry WHERE id = ? LIMIT 1`,
    args: [id]
  });
  const row = res.rows?.[0];
  if (!row) return c.json({ success: false, error: 'Secret entry not found' }, 404);

  const days = Number(row.rotationIntervalDays || 90);
  const today = new Date().toISOString().slice(0, 10);
  const nextExpiry = new Date(Date.now() + days * 86400 * 1000).toISOString().slice(0, 10);

  await db.execute({
    sql: `UPDATE SecretRotationRegistry SET lastRotatedAt = ?, expiresAt = ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
    args: [today, nextExpiry, id]
  });

  await db.execute({
    sql: `INSERT INTO SecuritySiemEvent (id, storeId, actor, eventType, severity, sourceIp, summary)
          VALUES (?, ?, ?, 'SECRET_ROTATION_RECORDED', 'INFO', ?, ?)`,
    args: [`siem_${crypto.randomUUID()}`, String(row.storeId), f.sub, getClientIp(c), `Marked ${row.secretName} rotated (next expiry ${nextExpiry})`]
  });

  return c.json({ success: true, id, lastRotatedAt: today, expiresAt: nextExpiry });
});

// Phase 3 Control Endpoints: Financial Proofs Dashboard & 6 Google SRE SLO Error Budgets
app.get('/control/financial-proofs', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  const scope = c.req.query('scope') || 'global';
  const where = scope !== 'global' ? `WHERE storeId = ?` : ``;
  const args = scope !== 'global' ? [scope] : [];

  const [proofsRes, parityRes, drillsRes] = await Promise.all([
    db.execute({ sql: `SELECT * FROM FinancialProofCheckpoint ${where} ORDER BY checkedAt DESC LIMIT 20`, args }),
    db.execute({ sql: `SELECT * FROM ParityDiscrepancyLog ${where} ORDER BY detectedAt DESC LIMIT 40`, args }),
    db.execute({ sql: `SELECT * FROM BackupDrillLog ${where} ORDER BY drilledAt DESC LIMIT 15`, args })
  ]);

  return c.json({
    success: true,
    latestCheckpoint: proofsRes.rows?.[0] || null,
    checkpoints: proofsRes.rows || [],
    discrepancies: parityRes.rows || [],
    backupDrills: drillsRes.rows || []
  });
});

app.get('/control/slos', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  const scope = c.req.query('scope') || 'global';
  const storeFilter = scope !== 'global' ? `AND storeId = ?` : ``;
  const args = scope !== 'global' ? [scope] : [];

  const [probesRes, terminalsRes, rumRes, proofsRes, drillsRes] = await Promise.all([
    db.execute({
      sql: `SELECT target, ok, latencyMs FROM SyntheticProbeRun
            WHERE checkedAt >= datetime('now', '-24 hours') ${scope !== 'global' ? "AND storeId IN (?, 'GLOBAL')" : ''}`,
      args
    }),
    db.execute({
      sql: `SELECT status, outboxPending, lastSeenAt FROM ControlTerminalNode ${scope !== 'global' ? 'WHERE storeId = ?' : ''}`,
      args
    }),
    db.execute({
      sql: `SELECT COUNT(*) as total, SUM(CASE WHEN httpStatus = 401 OR errorType = 'REACT_CRASH' THEN 1 ELSE 0 END) as severe
            FROM ClientTelemetryEvent WHERE createdAt >= datetime('now', '-24 hours') ${storeFilter}`,
      args
    }),
    db.execute({
      sql: `SELECT merkleParityMatch, allInvariantsPass FROM FinancialProofCheckpoint
            WHERE checkedAt >= datetime('now', '-7 days') ${storeFilter} ORDER BY checkedAt DESC LIMIT 20`,
      args
    }),
    db.execute({
      sql: `SELECT integrityOk, drilledAt FROM BackupDrillLog
            WHERE drilledAt >= datetime('now', '-7 days') ${storeFilter} ORDER BY drilledAt DESC LIMIT 5`,
      args
    })
  ]);

  const probes = probesRes.rows || [];
  const calcTargetSlo = (targetName: string, targetPct: number, name: string, subtitle: string) => {
    const subset = probes.filter((p: any) => p.target === targetName);
    const total = subset.length;
    const pass = subset.filter((p: any) => Number(p.ok) === 1).length;
    const currentPct = total > 0 ? Number(((pass / total) * 100).toFixed(2)) : 100;
    const avgMs = total > 0 ? Math.round(subset.reduce((s: number, r: any) => s + Number(r.latencyMs || 0), 0) / total) : 0;
    const allowedErr = Math.max(0.01, 100 - targetPct);
    const actualErr = Math.max(0, 100 - currentPct);
    const budgetRemainingPct = Number(Math.max(0, 100 - (actualErr / allowedErr) * 100).toFixed(1));
    return { name, subtitle, targetPct, currentPct, avgLatencyMs: avgMs, sampleCount: total, budgetRemainingPct };
  };

  const terms = terminalsRes.rows || [];
  const onlineTerms = terms.filter((t: any) => t.status === 'ONLINE').length;
  const posAvailability = terms.length > 0 ? Number(((onlineTerms / terms.length) * 100).toFixed(2)) : 100;
  const outboxHealthyCount = terms.filter((t: any) => Number(t.outboxPending || 0) <= 25).length;
  const outboxPct = terms.length > 0 ? Number(((outboxHealthyCount / terms.length) * 100).toFixed(2)) : 100;

  const rumSevere = Number(rumRes.rows?.[0]?.severe || 0);
  const rumSlo = calcTargetSlo('CUSTOMER_PWA_APP', 99.95, 'Customer PWA & Freeze Auth', `Severe RUM errors (24h): ${rumSevere}`);
  if (rumSevere > 0) {
    rumSlo.currentPct = Math.max(95, Number((rumSlo.currentPct - rumSevere * 0.25).toFixed(2)));
  }

  const drills = drillsRes.rows || [];
  const backupPassCount = drills.filter((d: any) => Number(d.integrityOk) === 1).length;
  const backupPct = drills.length > 0 ? Number(((backupPassCount / drills.length) * 100).toFixed(2)) : 0;

  const proofs = proofsRes.rows || [];
  const proofPass = proofs.filter((p: any) => Number(p.allInvariantsPass) === 1).length;
  const proofPct = proofs.length > 0 ? Number(((proofPass / proofs.length) * 100).toFixed(2)) : 100;

  const tursoCanarySlo = calcTargetSlo(
    'STORE_TURSO_DB',
    99.95,
    'Turso Cloud & Merkle Parity',
    `15m proof pass: ${proofPass}/${proofs.length}`
  );
  const combinedTursoPct =
    proofs.length > 0 ? Math.min(tursoCanarySlo.currentPct, proofPct) : tursoCanarySlo.currentPct;
  const combinedTursoBudgetPct = Number(
    Math.max(0, 100 - (Math.max(0, 100 - combinedTursoPct) / Math.max(0.01, 100 - 99.95)) * 100).toFixed(1)
  );

  const slos = [
    {
      name: 'POS Checkout Engine',
      subtitle: `${onlineTerms}/${terms.length} store terminals streaming live`,
      targetPct: 99.99,
      currentPct: posAvailability,
      avgLatencyMs: 1,
      sampleCount: terms.length,
      budgetRemainingPct: posAvailability >= 99.99 ? 100 : 50
    },
    calcTargetSlo('EDGE_API_HEALTH', 99.95, 'Edge API & Real-Time Stream', '2m Cloudflare Service Binding canary'),
    {
      ...tursoCanarySlo,
      currentPct: combinedTursoPct,
      budgetRemainingPct: combinedTursoBudgetPct
    },
    rumSlo,
    {
      name: 'Sync & Outbox Convergence',
      subtitle: 'Pending outbox <= 25 items (< 60s lag)',
      targetPct: 99.95,
      currentPct: outboxPct,
      avgLatencyMs: 0,
      sampleCount: terms.length,
      budgetRemainingPct: outboxPct >= 99.95 ? 100 : 25
    },
    {
      name: 'Verified Backup & Restore Drill',
      subtitle: drills.length > 0 ? `Latest drill: ${drills[0].drilledAt}` : 'Run weekly restore drill',
      targetPct: 100,
      currentPct: backupPct,
      avgLatencyMs: 0,
      sampleCount: drills.length,
      budgetRemainingPct: backupPct >= 100 ? 100 : 0
    }
  ];

  return c.json({ success: true, slos });
});

// ====================================================================
// 4. PHASE 4: MULTI-STORE LIFECYCLE, ED25519 COMMANDS, RELEASES, BI & DIGEST
// ====================================================================
app.get('/control/analytics', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  const scope = c.req.query('scope') || 'global';
  const where = scope !== 'global' ? `WHERE storeId = ?` : ``;
  const args = scope !== 'global' ? [scope] : [];

  const [tenantsRes, storesRes, rumAppVersionsRes, termVersionsRes, probeStatsRes, proofsRes, seatsRes] = await Promise.all([
    db.execute(`SELECT * FROM ControlTenant ORDER BY createdAt ASC`),
    db.execute(
      `SELECT id, tenantId, storeName, region, rolloutRing, pinnedVersion, licensed, healthStatus, lastHeartbeatAt,
              planTier, monthlyPriceBhd, supplierBillLimit, maxCounters, deploymentMode, brandProfileJson,
              billingStatus, trialEndsAt, graceEndsAt, lastInvoiceAt, lastBackupSha256, lastRestoreDrillAt,
              provisioningSource, ownerPhone
       FROM ControlStore ${scope !== 'global' ? 'WHERE id = ?' : ''} ORDER BY id ASC`,
      args
    ),
    db.execute({
      sql: `SELECT COALESCE(appVersion, 'unknown') as version, app, COUNT(*) as events
            FROM ClientTelemetryEvent ${where}
            GROUP BY appVersion, app ORDER BY events DESC LIMIT 15`,
      args
    }),
    db.execute({
      sql: `SELECT COALESCE(appVersion, 'unknown') as version, COUNT(*) as nodes
            FROM ControlTerminalNode ${where}
            GROUP BY appVersion`,
      args
    }),
    db.execute({
      sql: `SELECT target, COUNT(*) as runs, SUM(CASE WHEN ok=1 THEN 1 ELSE 0 END) as okRuns, ROUND(AVG(latencyMs), 1) as avgMs
            FROM SyntheticProbeRun WHERE checkedAt >= datetime('now', '-24 hours')
            GROUP BY target`,
      args: []
    }),
    db.execute({
      sql: `SELECT COUNT(*) as totalCheckpoints, SUM(CASE WHEN allInvariantsPass=1 THEN 1 ELSE 0 END) as certifiedCheckpoints
            FROM FinancialProofCheckpoint ${where}`,
      args
    }),
    db.execute({
      sql: `SELECT storeId, COUNT(*) as seatCount FROM ControlTerminalSeat WHERE status = 'ACTIVE' ${scope !== 'global' ? 'AND storeId = ?' : ''} GROUP BY storeId`,
      args
    })
  ]);

  const seatCountMap = new Map<string, number>();
  for (const r of (seatsRes.rows || []) as any[]) {
    seatCountMap.set(String(r.storeId), Number(r.seatCount || 0));
  }
  const allowSelfServeOnboarding = await isSelfServeOnboardingEnabled(db);

  const rawStores = storesRes.rows || [];
  const tierCounters = new Map<string, { count: number; mrrBhd: number }>();
  for (const tid of ORDERED_TIER_IDS) {
    tierCounters.set(tid, { count: 0, mrrBhd: 0 });
  }

  let activeMrrBhd = 0;
  let serverlessStores = 0;
  let hybridEdgeStores = 0;
  let managedAccountantStores = 0;

  const stores = rawStores.map((s: any) => {
    const tierId = normalizePlanTier(s.planTier);
    const preset = getTierPreset(tierId);
    const priceBhd = Number(s.monthlyPriceBhd ?? preset.monthlyPriceBhd) || preset.monthlyPriceBhd;
    const deploymentMode = String(s.deploymentMode || preset.deploymentMode);
    const isLicensed = Number(s.licensed) === 1;

    if (deploymentMode === 'SERVERLESS') serverlessStores++;
    else hybridEdgeStores++;

    if (isLicensed) {
      activeMrrBhd += priceBhd;
      const bucket = tierCounters.get(tierId);
      if (bucket) {
        bucket.count += 1;
        bucket.mrrBhd += priceBhd;
      }
      if (preset.includesManagedAccountant) managedAccountantStores += 1;
    }

    let brandProfile = sanitizeBrandProfile({}, String(s.storeName || 'Askar Store'));
    try {
      brandProfile = sanitizeBrandProfile(JSON.parse(String(s.brandProfileJson || '{}')), String(s.storeName || 'Askar Store'));
    } catch {}

    return {
      ...s,
      planTier: tierId,
      planShortName: preset.shortName,
      monthlyPriceBhd: priceBhd,
      deploymentMode,
      maxCounters: Number(s.maxCounters ?? preset.maxCounters),
      seatCount: seatCountMap.get(String(s.id)) ?? 0,
      provisioningSource: String(s.provisioningSource || 'FOUNDER'),
      ownerPhone: s.ownerPhone ? String(s.ownerPhone) : null,
      supplierBillLimit: Number(s.supplierBillLimit ?? preset.supplierBillLimit),
      brandProfile
    };
  });

  const accountantPodCapacity = 30;
  const tierBreakdown = ORDERED_TIER_IDS.map((tid) => {
    const preset = TIER_PRESETS[tid];
    const stats = tierCounters.get(tid) || { count: 0, mrrBhd: 0 };
    return {
      id: preset.id,
      shortName: preset.shortName,
      monthlyPriceBhd: preset.monthlyPriceBhd,
      deploymentMode: preset.deploymentMode,
      activeStores: stats.count,
      mrrBhd: Number(stats.mrrBhd.toFixed(3))
    };
  });

  return c.json({
    success: true,
    scope,
    saasUnitEconomics: {
      totalTenants: (tenantsRes.rows || []).length,
      totalStores: stores.length,
      licensedStores: stores.filter((s: any) => Number(s.licensed) === 1).length,
      healthyStores: stores.filter((s: any) => s.healthStatus === 'HEALTHY').length,
      activeMrrBhd: Number(activeMrrBhd.toFixed(3)),
      projectedArrBhd: Number((activeMrrBhd * 12).toFixed(3)),
      serverlessStores,
      hybridEdgeStores,
      managedAccountantStores,
      accountantPodCapacity,
      accountantPodUtilizationPct: Number(((managedAccountantStores / accountantPodCapacity) * 100).toFixed(1))
    },
    tierBreakdown,
    tierPresets: ORDERED_TIER_IDS.map((tid) => TIER_PRESETS[tid]),
    allowSelfServeOnboarding,
    stores,
    clientVersionAdoption: rumAppVersionsRes.rows || [],
    terminalVersions: termVersionsRes.rows || [],
    probeLatencyStats24h: probeStatsRes.rows || [],
    proofCertificationStats: proofsRes.rows?.[0] || { totalCheckpoints: 0, certifiedCheckpoints: 0 }
  });
});

// Multi-Store Turso DB-per-Tenant Provisioner (with Instant Schema Bootstrap + Tier Entitlements)
app.post('/control/stores/provision', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  const f = c.get('founder');
  const body = await c.req.json().catch(() => ({}));
  const tenantName = sanitizeTelemetryText(body?.tenantName || body?.storeName || '', 80);
  const storeName = sanitizeTelemetryText(body?.storeName || '', 80);
  const rawSlug = String(body?.storeSlug || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '-');
  const region = sanitizeTelemetryText(body?.region || 'Bahrain', 40);
  const ownerPhone = sanitizeTelemetryText(body?.ownerPhone || '', 32);
  const ownerEmail = sanitizeTelemetryText(body?.ownerEmail || f.sub, 80);
  const planTier = normalizePlanTier(body?.planTier || 'PLAN1_STARTER');

  if (!storeName || !/^[a-z0-9][a-z0-9-]{2,28}$/.test(rawSlug)) {
    return c.json(
      { success: false, error: 'storeName and alphanumeric storeSlug (3-29 chars) required.' },
      400
    );
  }

  const provision = await provisionIsolatedStoreCore(db, c.env, getClientIp(c), {
    actor: f.sub,
    tenantName,
    storeName,
    rawSlug,
    region,
    ownerPhone,
    ownerEmail,
    planTierRaw: planTier,
    monthlyPriceBhdOverride: Number(body?.monthlyPriceBhd) || undefined,
    brandProfileInput: body?.brandProfile || body,
    startTrial: Boolean(body?.startTrial),
    provisioningSource: 'FOUNDER'
  });

  if (!provision.ok) {
    return c.json({ success: false, error: provision.error }, provision.status as any);
  }

  const issuedCode = await issueStoreActivationCode(db, provision.storeId, provision.ingestPlain, f.sub);

  const bootstrapEnv = [
    `STORE_ACTIVATED=true`,
    `TENANT_ID=${provision.tenantId}`,
    `STORE_ID=${provision.storeId}`,
    `STORE_NAME=${provision.storeName}`,
    `PLAN_TIER=${provision.planTier}`,
    `DEPLOYMENT_MODE=${provision.preset.deploymentMode}`,
    `TURSO_DATABASE_URL=${provision.tursoDbUrl}`,
    `TURSO_AUTH_TOKEN=${provision.storeTursoToken}`,
    `CONTROL_PLANE_URL=https://askar-control-api.layali-askar-pos.workers.dev`,
    `CONTROL_INGEST_KEY=${provision.ingestPlain}`
  ].join('\n');

  return c.json({
    success: true,
    tenantId: provision.tenantId,
    storeId: provision.storeId,
    planTier: provision.planTier,
    monthlyPriceBhd: provision.monthlyPriceBhd,
    deploymentMode: provision.preset.deploymentMode,
    maxCounters: provision.preset.maxCounters,
    supplierBillLimit: provision.preset.supplierBillLimit,
    schemaBootstrapped: provision.bootstrapRes.bootstrapped,
    statementsExecuted: provision.bootstrapRes.statementsExecuted,
    schemaError: provision.bootstrapRes.error || null,
    tursoDbName: provision.dbName,
    tursoDbUrl: provision.tursoDbUrl,
    brandProfile: provision.brandProfile,
    activationCode: issuedCode.code,
    activationExpiresAt: issuedCode.expiresAt,
    bootstrapEnv
  });
});

app.post('/control/onboarding/settings', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  const f = c.get('founder');
  const body = await c.req.json().catch(() => ({}));
  const allowSelfServeOnboarding = Boolean(body?.allowSelfServeOnboarding);

  await db.execute({
    sql: `INSERT INTO ControlStateConfig (key, value) VALUES ('allow_self_serve_onboarding', ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    args: [allowSelfServeOnboarding ? '1' : '0']
  });

  await db.execute({
    sql: `INSERT INTO ControlAuditTrail (id, actorEmail, action, targetStoreId, sourceIp, detailsJson)
          VALUES (?, ?, 'TOGGLE_SELF_SERVE_ONBOARDING', 'GLOBAL', ?, ?)`,
    args: [`aud_${crypto.randomUUID()}`, f.sub, getClientIp(c), JSON.stringify({ allowSelfServeOnboarding })]
  });

  return c.json({ success: true, allowSelfServeOnboarding });
});

// Mint Fresh 24h One-Time Activation Code for Existing Store (All-in-One App Onboarding)
app.post('/control/stores/:id/activation-code', requireFounderAuth, async (c) => {
  const storeId = sanitizeTelemetryText(c.req.param('id'), 64);
  const f = c.get('founder');
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  const storeRes = await db.execute({
    sql: `SELECT id, storeName FROM ControlStore WHERE id = ? LIMIT 1`,
    args: [storeId]
  });
  if (!storeRes.rows?.length) {
    return c.json({ success: false, error: 'Store not found' }, 404);
  }
  const rawBytes = new Uint8Array(24);
  crypto.getRandomValues(rawBytes);
  const hex = Array.from(rawBytes).map((b) => b.toString(16).padStart(2, '0')).join('');
  const ingestPlain = `ack_${storeId.replace(/[^a-z0-9]/gi, '').slice(0, 12)}_${hex}`;
  const ingestHash = await sha256Hex(ingestPlain);
  const ingestPrefix = ingestPlain.slice(0, 16);

  await db.execute({
    sql: `INSERT INTO ControlIngestKey (id, storeId, keyPrefix, keyHash, scopes, isActive)
          VALUES (?, ?, ?, ?, 'telemetry:write', 1)`,
    args: [`key_${crypto.randomUUID()}`, storeId, ingestPrefix, ingestHash]
  });
  const issued = await issueStoreActivationCode(db, storeId, ingestPlain, f.sub);
  return c.json({
    success: true,
    storeId,
    storeName: storeRes.rows[0].storeName,
    activationCode: issued.code,
    expiresAt: issued.expiresAt
  });
});

// Switch Store SaaS Tier + Sync Canonical Preset Feature Flags + Push Signed Command
app.post('/control/stores/:id/tier', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  const f = c.get('founder');
  const storeId = sanitizeTelemetryText(c.req.param('id'), 64);
  const body = await c.req.json().catch(() => ({}));

  const storeRes = await db.execute({
    sql: `SELECT id, tenantId, storeName, planTier FROM ControlStore WHERE id = ? LIMIT 1`,
    args: [storeId]
  });
  const store = storeRes.rows?.[0] as any;
  if (!store) {
    return c.json({ success: false, error: 'Store not found' }, 404);
  }

  const nextTier = normalizePlanTier(body?.planTier);
  const preset = getTierPreset(nextTier);
  const monthlyPriceBhd =
    Number(body?.monthlyPriceBhd) > 0 ? Number(body.monthlyPriceBhd) : preset.monthlyPriceBhd;
  const syncFlags = body?.syncFlags !== false;
  const pushWs = body?.pushWs !== false;

  const updates: Array<{ sql: string; args: any[] }> = [
    {
      sql: `UPDATE ControlStore
            SET planTier = ?, monthlyPriceBhd = ?, supplierBillLimit = ?, maxCounters = ?, deploymentMode = ?, updatedAt = CURRENT_TIMESTAMP
            WHERE id = ?`,
      args: [nextTier, monthlyPriceBhd, preset.supplierBillLimit, preset.maxCounters, preset.deploymentMode, storeId]
    },
    {
      sql: `UPDATE ControlTenant SET planTier = ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
      args: [nextTier, store.tenantId]
    },
    {
      sql: `INSERT INTO ControlAuditTrail (id, actorEmail, action, targetStoreId, sourceIp, detailsJson)
            VALUES (?, ?, 'SWITCH_STORE_TIER', ?, ?, ?)`,
      args: [
        `aud_${crypto.randomUUID()}`,
        f.sub,
        storeId,
        getClientIp(c),
        JSON.stringify({ previousTier: store.planTier, nextTier, monthlyPriceBhd, syncFlags, pushWs })
      ]
    }
  ];

  const nextFlags = buildTierFeatureFlags(nextTier);
  if (syncFlags) {
    updates.push({
      sql: `INSERT INTO StoreFeatureFlags (storeId, flagsJson, updatedBy, updatedAt)
            VALUES (?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(storeId) DO UPDATE SET flagsJson = excluded.flagsJson, updatedBy = excluded.updatedBy, updatedAt = CURRENT_TIMESTAMP`,
      args: [storeId, JSON.stringify(nextFlags), f.sub]
    });
  }

  await db.batch(updates, 'write');

  let pushedViaWs = false;
  let commandId: string | null = null;
  if (syncFlags && pushWs && c.env.CONTROL_ED25519_PRIVATE_KEY_JWK) {
    const cmdRes = await dispatchSignedStoreCommand(
      c.env,
      db,
      f.sub,
      getClientIp(c),
      storeId,
      'SET_FEATURE_FLAGS',
      { flags: nextFlags, planTier: nextTier }
    );
    pushedViaWs = cmdRes.pushedViaWs;
    commandId = cmdRes.id;
  }

  return c.json({
    success: true,
    storeId,
    planTier: nextTier,
    shortName: preset.shortName,
    monthlyPriceBhd,
    deploymentMode: preset.deploymentMode,
    maxCounters: preset.maxCounters,
    supplierBillLimit: preset.supplierBillLimit,
    syncFlags,
    featureFlags: syncFlags ? nextFlags : undefined,
    commandId,
    pushedViaWs
  });
});

// Ed25519 Signed Remote Command Dispatcher + Feature Flags + License Kill-Switch
app.get('/control/commands', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  const scope = c.req.query('scope') || 'global';
  const where = scope !== 'global' ? `WHERE storeId = ?` : ``;
  const args = scope !== 'global' ? [scope] : [];

  const [cmdsRes, flagsRes, seatsRes, allowSelfServeOnboarding] = await Promise.all([
    db.execute({ sql: `SELECT id, storeId, commandType, payloadJson, status, issuedBy, resultJson, issuedAt, ackedAt FROM ControlCommandQueue ${where} ORDER BY createdAt DESC LIMIT 30`, args }),
    db.execute({ sql: `SELECT storeId, flagsJson, updatedBy, updatedAt FROM StoreFeatureFlags ${where}`, args }),
    db.execute({ sql: `SELECT id, storeId, deviceId, deviceName, status, boundAt, lastSeenAt FROM ControlTerminalSeat ${where} ORDER BY boundAt DESC LIMIT 100`, args }),
    isSelfServeOnboardingEnabled(db)
  ]);

  return c.json({
    success: true,
    commands: cmdsRes.rows || [],
    featureFlags: flagsRes.rows || [],
    terminalSeats: seatsRes.rows || [],
    allowSelfServeOnboarding,
    tierPresets: ORDERED_TIER_IDS.map((tid) => TIER_PRESETS[tid])
  });
});

app.post('/control/commands', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  const f = c.get('founder');
  const body = await c.req.json().catch(() => ({}));
  const storeId = sanitizeTelemetryText(body?.storeId || 'store_askar_01', 64);
  const commandType = String(body?.commandType || '');
  const allowed = [
    'SET_FEATURE_FLAGS',
    'SET_LICENSE_STATUS',
    'SET_BILLING_STATUS',
    'FORCE_WAL_CHECKPOINT',
    'FORCE_HOT_BACKUP',
    'FORCE_FINANCIAL_PROOF',
    'REPLAY_DLQ_EVENT'
  ];
  if (!allowed.includes(commandType)) {
    return c.json({ success: false, error: 'Unsupported commandType' }, 400);
  }
  if (!c.env.CONTROL_ED25519_PRIVATE_KEY_JWK) {
    return c.json({ success: false, error: 'Ed25519 signing key missing on Control API' }, 500);
  }

  const { id, signatureB64, pushedViaWs } = await dispatchSignedStoreCommand(
    c.env,
    db,
    f.sub,
    getClientIp(c),
    storeId,
    commandType,
    body?.payload || {}
  );

  if (commandType === 'SET_FEATURE_FLAGS' && body?.payload?.flags) {
    await db.execute({
      sql: `INSERT INTO StoreFeatureFlags (storeId, flagsJson, updatedBy, updatedAt)
            VALUES (?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(storeId) DO UPDATE SET flagsJson = excluded.flagsJson, updatedBy = excluded.updatedBy, updatedAt = CURRENT_TIMESTAMP`,
      args: [storeId, JSON.stringify(body.payload.flags), f.sub]
    });
  } else if (commandType === 'SET_LICENSE_STATUS') {
    const licensed = body?.payload?.licensed !== false ? 1 : 0;
    await db.execute({
      sql: `UPDATE ControlStore SET licensed = ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
      args: [licensed, storeId]
    });
  }

  return c.json({
    success: true,
    id,
    storeId,
    commandType,
    pushedViaWs,
    signaturePreview: signatureB64.slice(0, 20) + '...'
  });
});

// Zero-Trust Founder Customer & Ledger Inspector (Read-Only Store #1 Turso Access, Never Exposed on PWA)
app.get('/control/customers', requireFounderAuth, async (c) => {
  const scope = c.req.query('scope') || 'store_askar_01';
  const q = String(c.req.query('q') || '').trim().toLowerCase();
  const filter = String(c.req.query('filter') || 'all').trim().toLowerCase();
  const limit = Math.min(300, Math.max(20, Number(c.req.query('limit') || 200)));

  const { db: storeDb, storeId } = getStoreReadDb(c.env, scope);
  if (!storeDb) {
    return c.json({
      success: false,
      storeId,
      error: `Read-only store database credentials not configured for ${storeId}.`
    }, 400);
  }

  try {
    const [custRes, messRes, messTotRes, personalTotRes, devRes] = await Promise.all([
      storeDb.execute(
        `SELECT c.id, c.name, c.phone, c.cpr, ROUND(COALESCE(c.balance, 0), 3) AS balance,
                COALESCE(c.credit_limit, 30) AS creditLimit,
                COALESCE(c.is_frozen, 0) AS isFrozen,
                COALESCE(c.is_active, 1) AS isActive,
                COALESCE(c.nfcCardId, c.cardUid, '') AS cardUid,
                c.mess_id AS primaryMessId,
                mg.group_name AS primaryMessName,
                c.createdAt
         FROM Customer c
         LEFT JOIN MessGroup mg ON c.mess_id = mg.id
         ORDER BY COALESCE(c.balance, 0) DESC, c.name ASC`
      ),
      storeDb.execute(
        `SELECT mm.customer_id AS customerId, mg.id AS messId, mg.group_name AS groupName
         FROM MessMember mm
         JOIN MessGroup mg ON mm.mess_id = mg.id
         WHERE COALESCE(mm.is_active, 1) = 1
           AND mg.id NOT IN (SELECT id FROM DisbandedMessGroup)`
      ).catch(() => ({ rows: [] })),
      storeDb.execute(
        `SELECT customerId, ROUND(COALESCE(SUM(amount), 0), 3) AS messShare
         FROM KhataLedger
         WHERE mess_id IS NOT NULL AND mess_id != '' AND COALESCE(type, '') != 'VOIDED'
         GROUP BY customerId`
      ).catch(() => ({ rows: [] })),
      storeDb.execute(
        `SELECT customerId, ROUND(COALESCE(SUM(amount), 0), 3) AS personalBalance
         FROM KhataLedger
         WHERE (mess_id IS NULL OR mess_id = '') AND COALESCE(type, '') != 'VOIDED'
         GROUP BY customerId`
      ).catch(() => ({ rows: [] })),
      storeDb.execute(
        `SELECT customerId, COUNT(*) AS activeDevices
         FROM CustomerDevice
         WHERE COALESCE(isRevoked, 0) = 0
         GROUP BY customerId`
      ).catch(() => ({ rows: [] }))
    ]);

    const messMap = new Map<string, { id: string; groupName: string }[]>();
    for (const r of messRes.rows || []) {
      const cid = String(r.customerId);
      if (!messMap.has(cid)) messMap.set(cid, []);
      messMap.get(cid)!.push({ id: String(r.messId), groupName: String(r.groupName) });
    }
    const messBalMap = new Map<string, number>();
    for (const r of messTotRes.rows || []) {
      messBalMap.set(String(r.customerId), Number(r.messShare || 0));
    }
    const personalBalMap = new Map<string, number>();
    for (const r of personalTotRes.rows || []) {
      personalBalMap.set(String(r.customerId), Number(r.personalBalance || 0));
    }
    const devCountMap = new Map<string, number>();
    for (const r of devRes.rows || []) {
      devCountMap.set(String(r.customerId), Number(r.activeDevices || 0));
    }

    let customers = (custRes.rows || []).map((r: any) => {
      const id = String(r.id);
      const messes = messMap.get(id) || (r.primaryMessId ? [{ id: String(r.primaryMessId), groupName: String(r.primaryMessName || r.primaryMessId) }] : []);
      const messShare = messBalMap.has(id) ? messBalMap.get(id)! : 0;
      const personalBalance = personalBalMap.has(id) ? personalBalMap.get(id)! : Number(r.balance || 0);
      const frozen = Number(r.isFrozen) === 1 || Number(r.isActive) === 0;
      return {
        id,
        name: String(r.name || ''),
        phone: String(r.phone || ''),
        cpr: String(r.cpr || ''),
        balance: Number(r.balance || 0),
        personalBalance: Number(personalBalance.toFixed(3)),
        messShare: Number(messShare.toFixed(3)),
        creditLimit: Number(r.creditLimit || 30),
        isFrozen: frozen,
        cardUid: String(r.cardUid || ''),
        messes,
        activeDevices: devCountMap.get(id) || 0,
        createdAt: String(r.createdAt || '')
      };
    });

    if (q) {
      customers = customers.filter((cust: any) =>
        cust.name.toLowerCase().includes(q) ||
        cust.phone.toLowerCase().includes(q) ||
        cust.id.toLowerCase().includes(q) ||
        cust.cardUid.toLowerCase().includes(q) ||
        cust.cpr.toLowerCase().includes(q) ||
        cust.messes.some((m: any) => m.groupName.toLowerCase().includes(q))
      );
    }

    if (filter === 'mess') {
      customers = customers.filter((cust: any) => cust.messes.length > 0);
    } else if (filter === 'frozen') {
      customers = customers.filter((cust: any) => cust.isFrozen);
    } else if (filter === 'indebted') {
      customers = customers.filter((cust: any) => cust.balance > 0);
    }

    const totalReceivablesBhd = Number(
      customers.reduce((acc: number, cur: any) => acc + (cur.balance > 0 ? cur.balance : 0), 0).toFixed(3)
    );

    return c.json({
      success: true,
      storeId,
      totalCount: customers.length,
      totalReceivablesBhd,
      customers: customers.slice(0, limit)
    });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message || 'Failed to list store customers' }, 500);
  }
});

app.get('/control/customers/:customerId', requireFounderAuth, async (c) => {
  const controlDb = getDb(c.env);
  const f = c.get('founder');
  const scope = c.req.query('scope') || 'store_askar_01';
  const customerId = String(c.req.param('customerId') || '').trim();
  const { db: storeDb, storeId } = getStoreReadDb(c.env, scope);
  if (!storeDb) {
    return c.json({ success: false, error: `Read-only store DB unavailable for ${storeId}` }, 400);
  }

  try {
    const custRes = await storeDb.execute({
      sql: `SELECT id, name, phone, cpr, ROUND(COALESCE(balance, 0), 3) AS balance,
                   COALESCE(credit_limit, 30) AS creditLimit,
                   COALESCE(is_frozen, 0) AS isFrozen,
                   COALESCE(is_active, 1) AS isActive,
                   COALESCE(nfcCardId, cardUid, '') AS cardUid,
                   COALESCE(card_deposit_amount, 0) AS depositAmount,
                   COALESCE(card_deposit_status, 'NONE') AS depositStatus,
                   card_deposit_receipt_no AS depositReceiptNo,
                   mess_id AS primaryMessId,
                   createdAt
            FROM Customer
            WHERE id = ? OR LOWER(id) = LOWER(?)
            LIMIT 1`,
      args: [customerId, customerId]
    });
    const cust: any = custRes.rows?.[0];
    if (!cust) {
      return c.json({ success: false, error: 'Customer not found' }, 404);
    }
    const realId = String(cust.id);

    const [ledgerRes, mmRes, devicesRes, bindReqRes] = await Promise.all([
      storeDb.execute({
        sql: `SELECT k.id, k.amount, k.type, k.reference, k.running_balance AS runningBalance,
                     k.mess_id AS messId, k.sale_id AS saleId, k.storeId,
                     COALESCE(k.created_at, k.timestamp) AS createdAt,
                     mg.group_name AS messName
              FROM KhataLedger k
              LEFT JOIN MessGroup mg ON k.mess_id = mg.id
              WHERE k.customerId = ?
              ORDER BY datetime(COALESCE(k.created_at, k.timestamp, '1970-01-01')) ASC`,
        args: [realId]
      }),
      storeDb.execute({
        sql: `SELECT DISTINCT mg.id AS messId, mg.group_name AS groupName
              FROM MessMember mm
              JOIN MessGroup mg ON mm.mess_id = mg.id
              WHERE mm.customer_id = ? AND COALESCE(mm.is_active, 1) = 1
                AND mg.id NOT IN (SELECT id FROM DisbandedMessGroup)
              UNION
              SELECT mg.id AS messId, mg.group_name AS groupName
              FROM Customer c
              JOIN MessGroup mg ON c.mess_id = mg.id
              WHERE c.id = ? AND c.mess_id IS NOT NULL AND c.mess_id != ''
                AND mg.id NOT IN (SELECT id FROM DisbandedMessGroup)`,
        args: [realId, realId]
      }).catch(() => ({ rows: [] })),
      storeDb.execute({
        sql: `SELECT id, deviceLabel, boundVia, COALESCE(isRevoked, 0) AS isRevoked, lastSeenAt, createdAt
              FROM CustomerDevice
              WHERE customerId = ?
              ORDER BY createdAt DESC LIMIT 10`,
        args: [realId]
      }).catch(() => ({ rows: [] })),
      storeDb.execute({
        sql: `SELECT id, shortCode, status, requestedMode, deviceLabel, approvedBy, createdAt, expiresAt
              FROM KhataDeviceBindRequest
              WHERE customerId = ?
              ORDER BY createdAt DESC LIMIT 8`,
        args: [realId]
      }).catch(() => ({ rows: [] }))
    ]);

    // Compute accurate chronological running balance + personal/mess splits
    let running = 0;
    let personalTotal = 0;
    let messTotal = 0;
    const ledgerEntries = (ledgerRes.rows || []).map((row: any) => {
      const amt = Number(row.amount || 0);
      const isVoided = String(row.type || '') === 'VOIDED' || String(row.reference || '').startsWith('VOIDED-');
      if (!isVoided) {
        running = Number((running + amt).toFixed(3));
        if (row.messId) messTotal = Number((messTotal + amt).toFixed(3));
        else personalTotal = Number((personalTotal + amt).toFixed(3));
      }
      return {
        id: String(row.id),
        amount: Number(amt.toFixed(3)),
        type: String(row.type || (amt < 0 ? 'PAYMENT' : 'CHARGE')),
        subledger: row.messId ? 'MESS' : 'PERSONAL',
        messId: row.messId ? String(row.messId) : null,
        messName: row.messName ? String(row.messName) : null,
        reference: String(row.reference || ''),
        saleId: row.saleId ? String(row.saleId) : null,
        runningBalance: running,
        createdAt: String(row.createdAt || '')
      };
    });

    // Enrich Mess groups with peers and totals
    const messDetails: any[] = [];
    for (const m of mmRes.rows || []) {
      const mId = String(m.messId);
      const [peersRes, mSumRes] = await Promise.all([
        storeDb.execute({
          sql: `SELECT c.id, c.name, c.phone, ROUND(COALESCE(c.balance, 0), 3) AS balance
                FROM MessMember mm
                JOIN Customer c ON mm.customer_id = c.id
                WHERE mm.mess_id = ? AND COALESCE(mm.is_active, 1) = 1
                ORDER BY c.name ASC`,
          args: [mId]
        }).catch(() => ({ rows: [] })),
        storeDb.execute({
          sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) AS groupBalance
                FROM KhataLedger
                WHERE mess_id = ? AND COALESCE(type, '') != 'VOIDED'`,
          args: [mId]
        }).catch(() => ({ rows: [{ groupBalance: 0 }] }))
      ]);
      messDetails.push({
        id: mId,
        groupName: String(m.groupName || mId),
        groupBalance: Number(mSumRes.rows?.[0]?.groupBalance || 0),
        members: peersRes.rows || []
      });
    }

    await controlDb.execute({
      sql: `INSERT INTO ControlAuditTrail (id, actorEmail, action, targetStoreId, sourceIp, detailsJson)
            VALUES (?, ?, 'INSPECT_CUSTOMER_LEDGER', ?, ?, ?)`,
      args: [
        `aud_${crypto.randomUUID()}`,
        f.sub,
        storeId,
        getClientIp(c),
        JSON.stringify({ customerId: realId, customerName: cust.name })
      ]
    }).catch(() => {});

    return c.json({
      success: true,
      storeId,
      customer: {
        id: realId,
        name: String(cust.name || ''),
        phone: String(cust.phone || ''),
        cpr: String(cust.cpr || ''),
        balance: Number(cust.balance || 0),
        computedLedgerBalance: running,
        personalBalance: personalTotal,
        messShare: messTotal,
        creditLimit: Number(cust.creditLimit || 30),
        isFrozen: Number(cust.isFrozen) === 1 || Number(cust.isActive) === 0,
        cardUid: String(cust.cardUid || ''),
        depositAmount: Number(cust.depositAmount || 0),
        depositStatus: String(cust.depositStatus || 'NONE'),
        depositReceiptNo: cust.depositReceiptNo ? String(cust.depositReceiptNo) : null,
        createdAt: String(cust.createdAt || '')
      },
      messGroups: messDetails,
      ledgerEntries: ledgerEntries.reverse(),
      devices: devicesRes.rows || [],
      bindRequests: bindReqRes.rows || []
    });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message || 'Failed to inspect customer' }, 500);
  }
});

// ====================================================================
// 5. PHASE D: MANAGED ACCOUNTANT POD WORKBENCH (PLAN 3 & ENTERPRISE)
// ====================================================================
const ALLOWED_ACCOUNTANT_TASK_TYPES = [
  'SUPPLIER_BILL_OCR',
  'BANK_RECON',
  'RTV_CREDIT',
  'NBR_VAT_FILING',
  'CR_RENEWAL'
] as const;

const ALLOWED_ACCOUNTANT_STATUSES = ['OPEN', 'IN_REVIEW', 'FILED', 'RESOLVED'] as const;

async function enforceAccountantBillQuota(
  db: Client,
  storeId: string,
  taskType: string,
  periodMonth: string,
  bypassQuota = false
): Promise<{
  ok: boolean;
  statusCode?: number;
  code?: string;
  error?: string;
  limit: number;
  usedCount: number;
}> {
  const storeRes = await db.execute({
    sql: `SELECT id, planTier, supplierBillLimit FROM ControlStore WHERE id = ? LIMIT 1`,
    args: [storeId]
  });
  const store = storeRes.rows?.[0] as any;
  if (!store) {
    return { ok: false, statusCode: 404, error: 'Store not found', limit: 0, usedCount: 0 };
  }

  const preset = getTierPreset(store.planTier);
  const limit = Number(store.supplierBillLimit ?? preset.supplierBillLimit);
  if (taskType !== 'SUPPLIER_BILL_OCR') {
    return { ok: true, limit, usedCount: 0 };
  }

  if (limit === 0) {
    return {
      ok: false,
      statusCode: 402,
      code: 'TIER_UPGRADE_REQUIRED',
      error: `${preset.shortName} plan does not include Managed Accountant bill OCR. Upgrade to Plan 3 Auto-Pilot (50 bills/mo) or Enterprise (Unlimited).`,
      limit,
      usedCount: 0
    };
  }

  const usedRes = await db.execute({
    sql: `SELECT COUNT(*) AS cnt FROM AccountantTask WHERE storeId = ? AND taskType = 'SUPPLIER_BILL_OCR' AND periodMonth = ?`,
    args: [storeId, periodMonth]
  });
  const usedCount = Number(usedRes.rows?.[0]?.cnt || 0);

  if (limit > 0 && !bypassQuota && usedCount >= limit) {
    return {
      ok: false,
      statusCode: 402,
      code: 'SUPPLIER_BILL_QUOTA_REACHED',
      error: `Monthly supplier bill quota reached (${usedCount}/${limit} for ${periodMonth}). Upgrade store to Enterprise (BD 139/mo) for unlimited bills.`,
      limit,
      usedCount
    };
  }

  return { ok: true, limit, usedCount };
}

// Store-originated supplier bill photo / WhatsApp bill intake into Accountant Workbench
app.post('/ingest/accountant-bill', async (c) => {
  const key = c.req.header('x-telemetry-ingest-key') || '';
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  const authKey = await authenticateStoreIngestKey(db, key);
  if (!authKey) {
    return c.json({ success: false, error: 'Unauthorized ingest key.' }, 401);
  }

  const body = await c.req.json().catch(() => ({}));
  const storeId = authKey.storeId;
  const periodMonth = sanitizeTelemetryText(
    body?.periodMonth || new Date().toISOString().slice(0, 7),
    10
  );
  const title = sanitizeTelemetryText(body?.title || body?.supplierName || 'Supplier Bill OCR', 140);
  const supplierName = sanitizeTelemetryText(body?.supplierName || '', 100) || null;
  const invoiceRef = sanitizeTelemetryText(body?.invoiceRef || '', 80) || null;
  const billImageRef = sanitizeTelemetryText(body?.billImageRef || body?.receiptPhotoUrl || '', 300) || null;
  const amountBhd = Number(body?.amountBhd || 0);
  const vatBhd = Number(body?.vatBhd || 0);
  const notes = sanitizeTelemetryText(body?.notes || '', 300) || null;

  const quota = await enforceAccountantBillQuota(db, storeId, 'SUPPLIER_BILL_OCR', periodMonth, false);
  if (!quota.ok) {
    return c.json(
      { success: false, code: quota.code, error: quota.error },
      (quota.statusCode || 402) as any
    );
  }

  const id = `acct_${crypto.randomUUID()}`;
  await db.execute({
    sql: `INSERT INTO AccountantTask (
            id, storeId, taskType, title, periodMonth, amountBhd, vatBhd,
            supplierName, invoiceRef, billImageRef, status, assignedPod, notes, createdBy
          ) VALUES (?, ?, 'SUPPLIER_BILL_OCR', ?, ?, ?, ?, ?, ?, ?, 'OPEN', 'POD_01', ?, 'store_ingest')`,
    args: [id, storeId, title, periodMonth, amountBhd, vatBhd, supplierName, invoiceRef, billImageRef, notes]
  });

  return c.json(
    {
      success: true,
      id,
      storeId,
      periodMonth,
      billsUsedThisMonth: quota.usedCount + 1,
      supplierBillLimit: quota.limit
    },
    201
  );
});

app.get('/control/accountant-desk', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  const scope = c.req.query('scope') || 'global';
  const periodMonth = sanitizeTelemetryText(
    c.req.query('period') || new Date().toISOString().slice(0, 7),
    10
  );
  const statusFilter = sanitizeTelemetryText(c.req.query('status') || '', 24).toUpperCase();
  const taskTypeFilter = sanitizeTelemetryText(c.req.query('taskType') || '', 40).toUpperCase();
  const isSingle = scope !== 'global';
  const storeWhere = isSingle ? 'WHERE id = ?' : '';
  const scopedWhere = isSingle ? 'WHERE storeId = ?' : '';
  const args = isSingle ? [scope] : [];

  const taskConds: string[] = [];
  const taskArgs: any[] = [];
  if (isSingle) {
    taskConds.push('storeId = ?');
    taskArgs.push(scope);
  }
  if (statusFilter && statusFilter !== 'ALL') {
    taskConds.push('status = ?');
    taskArgs.push(statusFilter);
  }
  if (taskTypeFilter && taskTypeFilter !== 'ALL') {
    taskConds.push('taskType = ?');
    taskArgs.push(taskTypeFilter);
  }
  const taskWhere = taskConds.length ? `WHERE ${taskConds.join(' AND ')}` : '';

  const [storesRes, tasksRes, billsUsageRes, proofsRes] = await Promise.all([
    db.execute({
      sql: `SELECT id, storeName, region, planTier, monthlyPriceBhd, supplierBillLimit,
                   deploymentMode, licensed, healthStatus
            FROM ControlStore ${storeWhere} ORDER BY id ASC`,
      args
    }),
    db.execute({
      sql: `SELECT * FROM AccountantTask ${taskWhere}
            ORDER BY CASE status WHEN 'OPEN' THEN 1 WHEN 'IN_REVIEW' THEN 2 WHEN 'FILED' THEN 3 ELSE 4 END,
                     COALESCE(dueDate, '9999-12-31') ASC,
                     createdAt DESC
            LIMIT 150`,
      args: taskArgs
    }),
    db.execute({
      sql: `SELECT storeId, COUNT(*) as billsUsed
            FROM AccountantTask
            WHERE taskType = 'SUPPLIER_BILL_OCR' AND periodMonth = ?
            ${isSingle ? 'AND storeId = ?' : ''}
            GROUP BY storeId`,
      args: isSingle ? [periodMonth, scope] : [periodMonth]
    }),
    db.execute({
      sql: `SELECT storeId, allInvariantsPass, merkleParityMatch, driftCustomerCount, checkedAt
            FROM FinancialProofCheckpoint ${scopedWhere}
            ORDER BY checkedAt DESC LIMIT 30`,
      args
    })
  ]);

  const billsMap = new Map<string, number>();
  for (const r of billsUsageRes.rows || []) {
    billsMap.set(String(r.storeId), Number(r.billsUsed || 0));
  }
  const latestProofMap = new Map<string, any>();
  for (const p of proofsRes.rows || []) {
    const sid = String(p.storeId);
    if (!latestProofMap.has(sid)) latestProofMap.set(sid, p);
  }

  const stores = (storesRes.rows || []).map((s: any) => {
    const tierId = normalizePlanTier(s.planTier);
    const preset = getTierPreset(tierId);
    const limit = Number(s.supplierBillLimit ?? preset.supplierBillLimit);
    const used = billsMap.get(String(s.id)) || 0;
    const proof = latestProofMap.get(String(s.id)) || null;
    return {
      id: String(s.id),
      storeName: String(s.storeName),
      region: String(s.region || 'Bahrain'),
      planTier: tierId,
      planShortName: preset.shortName,
      includesManagedAccountant: preset.includesManagedAccountant,
      licensed: Number(s.licensed) === 1,
      supplierBillLimit: limit,
      billsUsedThisMonth: used,
      billsRemaining: limit < 0 ? -1 : Math.max(0, limit - used),
      latestProofPass: proof ? Number(proof.allInvariantsPass) === 1 : null,
      latestProofAt: proof?.checkedAt || null
    };
  });

  const managedStoresCount = stores.filter((s: any) => s.licensed && s.includesManagedAccountant).length;
  const tasks = tasksRes.rows || [];

  return c.json({
    success: true,
    scope,
    periodMonth,
    podSummary: {
      managedStoresCount,
      podCapacity: 30,
      utilizationPct: Number(((managedStoresCount / 30) * 100).toFixed(1)),
      openTasksCount: tasks.filter((t: any) => t.status === 'OPEN' || t.status === 'IN_REVIEW').length,
      totalBillsProcessedMonth: Array.from(billsMap.values()).reduce((a, b) => a + b, 0)
    },
    stores,
    tasks
  });
});

app.get('/control/accountant-desk/tasks', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  const scope = c.req.query('scope') || c.req.query('storeId') || 'global';
  const periodMonth = sanitizeTelemetryText(c.req.query('period') || c.req.query('periodMonth') || '', 10);
  const status = sanitizeTelemetryText(c.req.query('status') || '', 24).toUpperCase();
  const taskType = sanitizeTelemetryText(c.req.query('taskType') || '', 40).toUpperCase();

  const conds: string[] = [];
  const args: any[] = [];
  if (scope !== 'global') {
    conds.push('storeId = ?');
    args.push(scope);
  }
  if (periodMonth) {
    conds.push('periodMonth = ?');
    args.push(periodMonth);
  }
  if (status && status !== 'ALL') {
    conds.push('status = ?');
    args.push(status);
  }
  if (taskType && taskType !== 'ALL') {
    conds.push('taskType = ?');
    args.push(taskType);
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const res = await db.execute({
    sql: `SELECT * FROM AccountantTask ${where} ORDER BY createdAt DESC LIMIT 150`,
    args
  });
  return c.json({ success: true, tasks: res.rows || [] });
});

app.post('/control/accountant-desk/tasks', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  const f = c.get('founder');
  const body = await c.req.json().catch(() => ({}));

  const storeId = sanitizeTelemetryText(body?.storeId || '', 64);
  const taskType = sanitizeTelemetryText(body?.taskType || 'SUPPLIER_BILL_OCR', 40).toUpperCase();
  const title = sanitizeTelemetryText(body?.title || '', 140);
  const periodMonth = sanitizeTelemetryText(
    body?.periodMonth || new Date().toISOString().slice(0, 7),
    10
  );
  const amountBhd = Number(body?.amountBhd || 0);
  const vatBhd = Number(body?.vatBhd || 0);
  const supplierName = sanitizeTelemetryText(body?.supplierName || '', 100) || null;
  const invoiceRef = sanitizeTelemetryText(body?.invoiceRef || '', 80) || null;
  const billImageRef = sanitizeTelemetryText(body?.billImageRef || '', 300) || null;
  const dueDate = sanitizeTelemetryText(body?.dueDate || '', 24);
  const notes = sanitizeTelemetryText(body?.notes || '', 300);

  if (!storeId || !title || !(ALLOWED_ACCOUNTANT_TASK_TYPES as readonly string[]).includes(taskType)) {
    return c.json({ success: false, error: 'Valid storeId, title, and taskType required.' }, 400);
  }

  const quota = await enforceAccountantBillQuota(
    db,
    storeId,
    taskType,
    periodMonth,
    Boolean(body?.bypassQuota)
  );
  if (!quota.ok) {
    return c.json(
      { success: false, code: quota.code, error: quota.error },
      (quota.statusCode || 400) as any
    );
  }

  const id = `acct_${crypto.randomUUID()}`;
  await db.batch(
    [
      {
        sql: `INSERT INTO AccountantTask (
                id, storeId, taskType, title, periodMonth, amountBhd, vatBhd,
                supplierName, invoiceRef, billImageRef, status, dueDate, assignedPod, notes, createdBy
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, 'POD_01', ?, ?)`,
        args: [
          id,
          storeId,
          taskType,
          title,
          periodMonth,
          amountBhd,
          vatBhd,
          supplierName,
          invoiceRef,
          billImageRef,
          dueDate || null,
          notes || null,
          f.sub
        ]
      },
      {
        sql: `INSERT INTO ControlAuditTrail (id, actorEmail, action, targetStoreId, sourceIp, detailsJson)
              VALUES (?, ?, 'CREATE_ACCOUNTANT_TASK', ?, ?, ?)`,
        args: [
          `aud_${crypto.randomUUID()}`,
          f.sub,
          storeId,
          getClientIp(c),
          JSON.stringify({ id, taskType, title, periodMonth, amountBhd, vatBhd })
        ]
      }
    ],
    'write'
  );

  return c.json({ success: true, id, storeId, taskType, periodMonth }, 201);
});

app.patch('/control/accountant-desk/tasks/:id', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  const f = c.get('founder');
  const id = sanitizeTelemetryText(c.req.param('id'), 80);
  const body = await c.req.json().catch(() => ({}));

  const existingRes = await db.execute({
    sql: `SELECT * FROM AccountantTask WHERE id = ? LIMIT 1`,
    args: [id]
  });
  const existing = existingRes.rows?.[0] as any;
  if (!existing) {
    return c.json({ success: false, error: 'Accountant task not found' }, 404);
  }

  const nextStatus = body?.status !== undefined ? String(body.status).toUpperCase() : String(existing.status);
  if (!(ALLOWED_ACCOUNTANT_STATUSES as readonly string[]).includes(nextStatus)) {
    return c.json({ success: false, error: 'Invalid status' }, 400);
  }
  const nextType = body?.taskType !== undefined ? String(body.taskType).toUpperCase() : String(existing.taskType);
  if (!(ALLOWED_ACCOUNTANT_TASK_TYPES as readonly string[]).includes(nextType)) {
    return c.json({ success: false, error: 'Invalid taskType' }, 400);
  }

  const nextTitle = body?.title !== undefined ? sanitizeTelemetryText(body.title, 140) : String(existing.title);
  const nextPeriod = body?.periodMonth !== undefined ? sanitizeTelemetryText(body.periodMonth, 10) : String(existing.periodMonth);
  const nextAmount = body?.amountBhd !== undefined ? Number(body.amountBhd) : Number(existing.amountBhd || 0);
  const nextVat = body?.vatBhd !== undefined ? Number(body.vatBhd) : Number(existing.vatBhd || 0);
  const nextSupplier = body?.supplierName !== undefined ? sanitizeTelemetryText(body.supplierName, 100) || null : existing.supplierName;
  const nextInvoiceRef = body?.invoiceRef !== undefined ? sanitizeTelemetryText(body.invoiceRef, 80) || null : existing.invoiceRef;
  const nextImageRef = body?.billImageRef !== undefined ? sanitizeTelemetryText(body.billImageRef, 300) || null : existing.billImageRef;
  const nextDue = body?.dueDate !== undefined ? sanitizeTelemetryText(body.dueDate, 24) || null : existing.dueDate;
  const nextPod = body?.assignedPod !== undefined ? sanitizeTelemetryText(body.assignedPod, 32) || 'POD_01' : existing.assignedPod;
  const nextNotes = body?.notes !== undefined ? sanitizeTelemetryText(body.notes, 300) || null : existing.notes;
  const isClosed = nextStatus === 'RESOLVED' || nextStatus === 'FILED';

  await db.execute({
    sql: `UPDATE AccountantTask
          SET taskType = ?, title = ?, periodMonth = ?, amountBhd = ?, vatBhd = ?,
              supplierName = ?, invoiceRef = ?, billImageRef = ?, status = ?,
              dueDate = ?, assignedPod = ?, notes = ?,
              resolvedBy = CASE WHEN ? = 1 THEN ? ELSE resolvedBy END,
              resolvedAt = CASE WHEN ? = 1 THEN COALESCE(resolvedAt, CURRENT_TIMESTAMP) ELSE NULL END
          WHERE id = ?`,
    args: [
      nextType,
      nextTitle,
      nextPeriod,
      nextAmount,
      nextVat,
      nextSupplier,
      nextInvoiceRef,
      nextImageRef,
      nextStatus,
      nextDue,
      nextPod,
      nextNotes,
      isClosed ? 1 : 0,
      f.sub,
      isClosed ? 1 : 0,
      id
    ]
  });

  return c.json({ success: true, id, status: nextStatus });
});

app.delete('/control/accountant-desk/tasks/:id', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  const f = c.get('founder');
  const id = sanitizeTelemetryText(c.req.param('id'), 80);

  const existingRes = await db.execute({
    sql: `SELECT id, storeId, title FROM AccountantTask WHERE id = ? LIMIT 1`,
    args: [id]
  });
  const existing = existingRes.rows?.[0] as any;
  if (!existing) {
    return c.json({ success: false, error: 'Accountant task not found' }, 404);
  }

  await db.batch(
    [
      { sql: `DELETE FROM AccountantTask WHERE id = ?`, args: [id] },
      {
        sql: `INSERT INTO ControlAuditTrail (id, actorEmail, action, targetStoreId, sourceIp, detailsJson)
              VALUES (?, ?, 'DELETE_ACCOUNTANT_TASK', ?, ?, ?)`,
        args: [`aud_${crypto.randomUUID()}`, f.sub, String(existing.storeId), getClientIp(c), JSON.stringify({ id, title: existing.title })]
      }
    ],
    'write'
  );

  return c.json({ success: true, id });
});

app.post('/control/accountant-desk/tasks/:id/status', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  const f = c.get('founder');
  const id = sanitizeTelemetryText(c.req.param('id'), 80);
  const body = await c.req.json().catch(() => ({}));
  const status = String(body?.status || '').toUpperCase();
  if (!(ALLOWED_ACCOUNTANT_STATUSES as readonly string[]).includes(status)) {
    return c.json({ success: false, error: 'Invalid status' }, 400);
  }
  const isClosed = status === 'RESOLVED' || status === 'FILED';
  await db.execute({
    sql: `UPDATE AccountantTask
          SET status = ?,
              resolvedBy = CASE WHEN ? = 1 THEN ? ELSE resolvedBy END,
              resolvedAt = CASE WHEN ? = 1 THEN CURRENT_TIMESTAMP ELSE NULL END
          WHERE id = ?`,
    args: [status, isClosed ? 1 : 0, f.sub, isClosed ? 1 : 0, id]
  });
  return c.json({ success: true, id, status });
});

app.post('/control/accountant-desk/tasks/:id/approve', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  const f = c.get('founder');
  const id = sanitizeTelemetryText(c.req.param('id'), 80);
  const body = await c.req.json().catch(() => ({}));

  const taskRes = await db.execute({
    sql: `SELECT * FROM AccountantTask WHERE id = ? LIMIT 1`,
    args: [id]
  });
  const task = taskRes.rows?.[0] as any;
  if (!task) {
    return c.json({ success: false, error: 'Accountant task not found' }, 404);
  }

  const nextStatus = body?.status === 'RESOLVED' ? 'RESOLVED' : 'FILED';
  const vatBhd = body?.vatBhd !== undefined ? Number(body.vatBhd) : Number(task.vatBhd || 0);
  const amountBhd = body?.amountBhd !== undefined ? Number(body.amountBhd) : Number(task.amountBhd || 0);
  const pushToStore = body?.pushExpenseToStore === true;

  let storeSynced = false;
  let storeSyncNote: string | null = null;

  if (pushToStore && String(task.storeId) !== 'store_askar_01') {
    const storeRes = await db.execute({
      sql: `SELECT tenantId, tursoDbUrl, tursoAuthToken FROM ControlStore WHERE id = ? LIMIT 1`,
      args: [String(task.storeId)]
    });
    const store = storeRes.rows?.[0] as any;
    if (store?.tursoDbUrl && store?.tursoAuthToken) {
      try {
        const httpUrl = String(store.tursoDbUrl).replace(/^libsql:\/\//i, 'https://');
        const storeDb = createClient({ url: httpUrl, authToken: String(store.tursoAuthToken) });
        await storeDb.execute({
          sql: `INSERT OR IGNORE INTO Expense (id, tenantId, type, category, amount, vatPaid, description, recordedBy)
                VALUES (?, ?, 'SUPPLIER_BILL', 'INVENTORY_PURCHASE', ?, ?, ?, ?)`,
          args: [
            `acct_exp_${id}`,
            String(store.tenantId || 'tenant_1'),
            amountBhd,
            vatBhd,
            `${task.title}${task.invoiceRef ? ` (Ref: ${task.invoiceRef})` : ''}`,
            `AccountantPod:${f.sub}`
          ]
        });
        storeSynced = true;
      } catch (err: any) {
        storeSyncNote = err?.message || 'Store expense push failed';
      }
    } else {
      storeSyncNote = 'Store Turso write token not configured';
    }
  } else if (pushToStore && String(task.storeId) === 'store_askar_01') {
    storeSyncNote = 'Flagship store_askar_01 protected from remote Expense writes';
  }

  await db.batch(
    [
      {
        sql: `UPDATE AccountantTask
              SET status = ?, amountBhd = ?, vatBhd = ?,
                  resolvedBy = ?, resolvedAt = CURRENT_TIMESTAMP,
                  syncedToStoreAt = CASE WHEN ? = 1 THEN CURRENT_TIMESTAMP ELSE syncedToStoreAt END
              WHERE id = ?`,
        args: [nextStatus, amountBhd, vatBhd, f.sub, storeSynced ? 1 : 0, id]
      },
      {
        sql: `INSERT INTO ControlAuditTrail (id, actorEmail, action, targetStoreId, sourceIp, detailsJson)
              VALUES (?, ?, 'APPROVE_ACCOUNTANT_TASK', ?, ?, ?)`,
        args: [
          `aud_${crypto.randomUUID()}`,
          f.sub,
          String(task.storeId),
          getClientIp(c),
          JSON.stringify({ id, nextStatus, amountBhd, vatBhd, storeSynced, storeSyncNote })
        ]
      }
    ],
    'write'
  );

  return c.json({
    success: true,
    id,
    status: nextStatus,
    amountBhd,
    vatBhd,
    storeSynced,
    storeSyncNote
  });
});

// ====================================================================
// 6. PHASE 5: DUNNING FSM, GCC CATALOG SEED & DLQ REPLAY
// ====================================================================
app.post('/control/stores/:id/billing', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  const f = c.get('founder');
  const storeId = sanitizeTelemetryText(c.req.param('id'), 64);
  const body = await c.req.json().catch(() => ({}));

  const storeRes = await db.execute({
    sql: `SELECT id, tenantId, planTier, billingStatus, trialEndsAt, graceEndsAt, lastInvoiceAt, licensed
          FROM ControlStore WHERE id = ? LIMIT 1`,
    args: [storeId]
  });
  const store = storeRes.rows?.[0] as any;
  if (!store) return c.json({ success: false, error: 'Store not found' }, 404);

  const nextStatus = normalizeBillingStatus(body?.billingStatus || store.billingStatus);
  const now = Date.now();
  const trialEndsAt =
    body?.trialEndsAt !== undefined
      ? sanitizeTelemetryText(body.trialEndsAt, 40) || null
      : nextStatus === 'TRIAL'
      ? store.trialEndsAt || new Date(now + 14 * 86400 * 1000).toISOString()
      : store.trialEndsAt || null;

  let graceEndsAt: string | null =
    body?.graceEndsAt !== undefined ? sanitizeTelemetryText(body.graceEndsAt, 40) || null : store.graceEndsAt || null;
  if (body?.graceEndsAt === undefined) {
    if (nextStatus === 'PAST_DUE_GRACE') {
      graceEndsAt = new Date(now + 5 * 86400 * 1000).toISOString();
    } else if (nextStatus === 'SOFT_LOCKED') {
      graceEndsAt = new Date(now + 14 * 86400 * 1000).toISOString();
    } else if (nextStatus === 'ACTIVE') {
      graceEndsAt = null;
    }
  }

  const lastInvoiceAt =
    body?.lastInvoiceAt !== undefined
      ? sanitizeTelemetryText(body.lastInvoiceAt, 40) || null
      : nextStatus === 'ACTIVE'
      ? new Date(now).toISOString()
      : store.lastInvoiceAt || null;

  // Safe POS Dunning: SOFT_LOCKED keeps counter billing online (licensed=1, SubscriptionSuspended=false)
  const licensed = nextStatus === 'HARD_SUSPENDED' ? 0 : 1;
  const hardSuspended = nextStatus === 'HARD_SUSPENDED';

  const flagRes = await db.execute({
    sql: `SELECT flagsJson FROM StoreFeatureFlags WHERE storeId = ? LIMIT 1`,
    args: [storeId]
  });
  let currentFlags: Record<string, boolean> = {};
  try {
    currentFlags = JSON.parse(String(flagRes.rows?.[0]?.flagsJson || '{}'));
  } catch {}
  const updatedFlags = buildTierFeatureFlags(store.planTier, {
    ...currentFlags,
    SubscriptionSuspended: hardSuspended
  });

  await db.batch(
    [
      {
        sql: `UPDATE ControlStore
              SET billingStatus = ?, trialEndsAt = ?, graceEndsAt = ?, lastInvoiceAt = ?, licensed = ?, updatedAt = CURRENT_TIMESTAMP
              WHERE id = ?`,
        args: [nextStatus, trialEndsAt, graceEndsAt, lastInvoiceAt, licensed, storeId]
      },
      {
        sql: `INSERT INTO StoreFeatureFlags (storeId, flagsJson, updatedBy, updatedAt)
              VALUES (?, ?, ?, CURRENT_TIMESTAMP)
              ON CONFLICT(storeId) DO UPDATE SET flagsJson = excluded.flagsJson, updatedBy = excluded.updatedBy, updatedAt = CURRENT_TIMESTAMP`,
        args: [storeId, JSON.stringify(updatedFlags), f.sub]
      },
      {
        sql: `INSERT INTO ControlAuditTrail (id, actorEmail, action, targetStoreId, sourceIp, detailsJson)
              VALUES (?, ?, 'UPDATE_STORE_BILLING_FSM', ?, ?, ?)`,
        args: [
          `aud_${crypto.randomUUID()}`,
          f.sub,
          storeId,
          getClientIp(c),
          JSON.stringify({ previousStatus: store.billingStatus, billingStatus: nextStatus, trialEndsAt, graceEndsAt, licensed })
        ]
      }
    ],
    'write'
  );

  let commandId: string | null = null;
  if (body?.pushWs !== false && c.env.CONTROL_ED25519_PRIVATE_KEY_JWK) {
    const cmdRes = await dispatchSignedStoreCommand(
      c.env,
      db,
      f.sub,
      getClientIp(c),
      storeId,
      'SET_BILLING_STATUS',
      { billingStatus: nextStatus, trialEndsAt, graceEndsAt, lastInvoiceAt, licensed: licensed === 1 }
    );
    commandId = cmdRes.id;
  }

  return c.json({
    success: true,
    storeId,
    billingStatus: nextStatus,
    trialEndsAt,
    graceEndsAt,
    lastInvoiceAt,
    licensed: licensed === 1,
    commandId
  });
});

app.get('/control/catalog-seed-preview', requireFounderAuth, async (c) => {
  return c.json({
    success: true,
    ...getCatalogSeedSummary(),
    sampleItems: GCC_STARTER_CATALOG_BH.slice(0, 12)
  });
});

app.post('/control/stores/:id/seed-catalog', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  const f = c.get('founder');
  const storeId = sanitizeTelemetryText(c.req.param('id'), 64);
  const body = await c.req.json().catch(() => ({}));

  if (storeId === 'store_askar_01' && body?.confirmLiveFlagship !== true) {
    return c.json(
      {
        success: false,
        error: 'Safety lock: store_askar_01 is the live flagship store and cannot be bulk-seeded.'
      },
      403
    );
  }

  const storeRes = await db.execute({
    sql: `SELECT id, tenantId, storeName, tursoDbUrl, tursoAuthToken FROM ControlStore WHERE id = ? LIMIT 1`,
    args: [storeId]
  });
  const store = storeRes.rows?.[0] as any;
  if (!store) return c.json({ success: false, error: 'Store not found' }, 404);

  const selectedCategories = Array.isArray(body?.categories)
    ? body.categories.map((cat: any) => String(cat).toUpperCase())
    : null;
  const itemsToSeed = selectedCategories?.length
    ? GCC_STARTER_CATALOG_BH.filter((item) => selectedCategories.includes(item.category))
    : GCC_STARTER_CATALOG_BH;

  if (body?.dryRun === true) {
    return c.json({
      success: true,
      dryRun: true,
      storeId,
      packSummary: getCatalogSeedSummary(),
      candidateCount: itemsToSeed.length
    });
  }

  if (!store.tursoDbUrl || !store.tursoAuthToken) {
    return c.json(
      {
        success: false,
        error: `Store Turso write credentials not configured for ${storeId}.`
      },
      400
    );
  }

  const httpUrl = String(store.tursoDbUrl).replace(/^libsql:\/\//i, 'https://');
  const storeDb = createClient({ url: httpUrl, authToken: String(store.tursoAuthToken) });
  const tenantId = String(store.tenantId || 'tenant_1');
  const seedStats = await seedGccCatalogForStore(storeDb, tenantId, selectedCategories);

  await db.execute({
    sql: `INSERT INTO ControlAuditTrail (id, actorEmail, action, targetStoreId, sourceIp, detailsJson)
          VALUES (?, ?, 'SEED_GCC_CATALOG', ?, ?, ?)`,
    args: [
      `aud_${crypto.randomUUID()}`,
      f.sub,
      storeId,
      getClientIp(c),
      JSON.stringify({
        totalPack: seedStats.totalPackSkus,
        inserted: seedStats.insertedCount,
        skippedExisting: seedStats.skippedExistingCount
      })
    ]
  });

  return c.json({
    success: true,
    storeId,
    ...seedStats
  });
});

// Dead-Letter Queue (DLQ) Ingestion, Listing & 1-Click Replay
app.post('/ingest/dlq', async (c) => {
  const key = c.req.header('x-telemetry-ingest-key') || '';
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  const authKey = await authenticateStoreIngestKey(db, key);
  if (!authKey) {
    return c.json({ success: false, error: 'Unauthorized ingest key.' }, 401);
  }
  const body = await c.req.json().catch(() => ({}));
  const id = `dlq_${crypto.randomUUID()}`;
  const channel = sanitizeTelemetryText(body?.channel || 'WHATSAPP', 40).toUpperCase();
  const topic = sanitizeTelemetryText(body?.topic || 'EVENT_DELIVERY', 80);
  const entityId = sanitizeTelemetryText(body?.entityId || '', 80) || null;
  const payloadJson = sanitizeTelemetryText(JSON.stringify(body?.payload || {}), 3000);
  const errorMessage = sanitizeTelemetryText(body?.errorMessage || 'Delivery failed', 400);

  await db.execute({
    sql: `INSERT INTO ControlDlqEvent (id, storeId, channel, topic, entityId, payloadJson, errorMessage, attempts, status)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'FAILED')`,
    args: [id, authKey.storeId, channel, topic, entityId, payloadJson, errorMessage, Number(body?.attempts || 1)]
  });
  return c.json({ success: true, id, storeId: authKey.storeId }, 201);
});

app.post('/internal/edge-dlq', async (c) => {
  if (new URL(c.req.url).hostname !== 'control-internal') {
    return c.json({ success: false, error: 'Forbidden: internal binding only.' }, 403);
  }
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  const body = await c.req.json().catch(() => ({}));
  const id = `dlq_${crypto.randomUUID()}`;
  const storeId = sanitizeTelemetryText(body?.storeId || 'store_askar_01', 64);
  const channel = sanitizeTelemetryText(body?.channel || 'WEBHOOK', 40).toUpperCase();
  const topic = sanitizeTelemetryText(body?.topic || 'EDGE_EVENT', 80);
  const entityId = sanitizeTelemetryText(body?.entityId || '', 80) || null;
  const payloadJson = sanitizeTelemetryText(JSON.stringify(body?.payload || {}), 3000);
  const errorMessage = sanitizeTelemetryText(body?.errorMessage || 'Edge delivery failed', 400);

  await db.execute({
    sql: `INSERT INTO ControlDlqEvent (id, storeId, channel, topic, entityId, payloadJson, errorMessage, attempts, status)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'FAILED')`,
    args: [id, storeId, channel, topic, entityId, payloadJson, errorMessage, Number(body?.attempts || 1)]
  });
  return c.json({ success: true, id, storeId }, 201);
});

app.get('/control/dlq', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  const scope = c.req.query('scope') || 'global';
  const status = sanitizeTelemetryText(c.req.query('status') || '', 24).toUpperCase();

  const conds: string[] = [];
  const args: any[] = [];
  if (scope !== 'global') {
    conds.push('storeId = ?');
    args.push(scope);
  }
  if (status && status !== 'ALL') {
    conds.push('status = ?');
    args.push(status);
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const res = await db.execute({
    sql: `SELECT * FROM ControlDlqEvent ${where} ORDER BY createdAt DESC LIMIT 100`,
    args
  });
  return c.json({ success: true, events: res.rows || [] });
});

app.post('/control/dlq/:id/replay', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  const f = c.get('founder');
  const id = sanitizeTelemetryText(c.req.param('id'), 80);

  const rowRes = await db.execute({
    sql: `SELECT * FROM ControlDlqEvent WHERE id = ? LIMIT 1`,
    args: [id]
  });
  const ev = rowRes.rows?.[0] as any;
  if (!ev) return c.json({ success: false, error: 'DLQ event not found' }, 404);

  let commandDispatched = false;
  let commandId: string | null = null;
  if (c.env.CONTROL_ED25519_PRIVATE_KEY_JWK) {
    let parsedPayload: any = {};
    try {
      parsedPayload = JSON.parse(String(ev.payloadJson || '{}'));
    } catch {}
    const cmdRes = await dispatchSignedStoreCommand(
      c.env,
      db,
      f.sub,
      getClientIp(c),
      String(ev.storeId),
      'REPLAY_DLQ_EVENT',
      {
        dlqId: id,
        channel: ev.channel,
        topic: ev.topic,
        entityId: ev.entityId,
        payload: parsedPayload
      }
    );
    commandDispatched = true;
    commandId = cmdRes.id;
  }

  await db.batch(
    [
      {
        sql: `UPDATE ControlDlqEvent
              SET status = 'REPLAYED',
                  attempts = attempts + 1,
                  lastAttemptAt = CURRENT_TIMESTAMP,
                  replayedAt = CURRENT_TIMESTAMP,
                  replayedBy = ?
              WHERE id = ?`,
        args: [f.sub, id]
      },
      {
        sql: `INSERT INTO ControlAuditTrail (id, actorEmail, action, targetStoreId, sourceIp, detailsJson)
              VALUES (?, ?, 'REPLAY_DLQ_EVENT', ?, ?, ?)`,
        args: [
          `aud_${crypto.randomUUID()}`,
          f.sub,
          String(ev.storeId),
          getClientIp(c),
          JSON.stringify({ id, channel: ev.channel, topic: ev.topic, commandDispatched, commandId })
        ]
      }
    ],
    'write'
  );

  return c.json({
    success: true,
    id,
    status: 'REPLAYED',
    commandDispatched,
    commandId
  });
});

app.post('/control/dlq/:id/resolve', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  const f = c.get('founder');
  const id = sanitizeTelemetryText(c.req.param('id'), 80);

  await db.execute({
    sql: `UPDATE ControlDlqEvent SET status = 'RESOLVED', replayedBy = COALESCE(replayedBy, ?), replayedAt = COALESCE(replayedAt, CURRENT_TIMESTAMP) WHERE id = ?`,
    args: [f.sub, id]
  });
  return c.json({ success: true, id, status: 'RESOLVED' });
});

// GitOps Ring 0/1/2/3 Release Controller
app.get('/control/releases', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  const [relRes, storesRes] = await Promise.all([
    db.execute(`SELECT * FROM ReleaseRingConfig ORDER BY id ASC`),
    db.execute(`SELECT id, storeName, rolloutRing, pinnedVersion, licensed FROM ControlStore ORDER BY id ASC`)
  ]);
  return c.json({ success: true, releases: relRes.rows || [], storeRings: storesRes.rows || [] });
});

app.post('/control/releases', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  const f = c.get('founder');
  const body = await c.req.json().catch(() => ({}));
  const appTarget = String(body?.appTarget || '');
  if (!['pos-mvp', 'askar-khata-pwa', 'askar-admin-dashboard'].includes(appTarget)) {
    return c.json({ success: false, error: 'Invalid appTarget' }, 400);
  }
  await db.execute({
    sql: `UPDATE ReleaseRingConfig
          SET stableVersion = COALESCE(?, stableVersion),
              canaryVersion = COALESCE(?, canaryVersion),
              minSupportedVersionCode = COALESCE(?, minSupportedVersionCode),
              rolloutStage = COALESCE(?, rolloutStage),
              paused = COALESCE(?, paused),
              releaseNotes = COALESCE(?, releaseNotes),
              updatedBy = ?,
              updatedAt = CURRENT_TIMESTAMP
          WHERE appTarget = ?`,
    args: [
      body?.stableVersion ?? null,
      body?.canaryVersion ?? null,
      body?.minSupportedVersionCode !== undefined ? Number(body.minSupportedVersionCode) : null,
      body?.rolloutStage ?? null,
      body?.paused !== undefined ? (body.paused ? 1 : 0) : null,
      body?.releaseNotes ?? null,
      f.sub,
      appTarget
    ]
  });
  return c.json({ success: true, appTarget });
});

app.post('/control/stores/:id/rollout-ring', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  await ensureControlTierSchema(db);
  const f = c.get('founder');
  const storeId = sanitizeTelemetryText(c.req.param('id'), 64);
  const body = await c.req.json().catch(() => ({}));
  const ring = (VALID_ROLLOUT_RINGS as readonly string[]).includes(body?.rolloutRing)
    ? String(body.rolloutRing)
    : null;
  if (!ring) return c.json({ success: false, error: 'Invalid rolloutRing' }, 400);

  const hasPinnedUpdate = body?.pinnedVersion !== undefined;
  const pinnedVersion = hasPinnedUpdate
    ? sanitizeTelemetryText(body.pinnedVersion || '', 48) || null
    : undefined;

  if (hasPinnedUpdate) {
    await db.execute({
      sql: `UPDATE ControlStore SET rolloutRing = ?, pinnedVersion = ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
      args: [ring, pinnedVersion ?? null, storeId]
    });
  } else {
    await db.execute({
      sql: `UPDATE ControlStore SET rolloutRing = ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
      args: [ring, storeId]
    });
  }

  await db.execute({
    sql: `INSERT INTO ControlAuditTrail (id, actorEmail, action, targetStoreId, sourceIp, detailsJson)
          VALUES (?, ?, 'SET_ROLLOUT_RING', ?, ?, ?)`,
    args: [
      `aud_${crypto.randomUUID()}`,
      f.sub,
      storeId,
      getClientIp(c),
      JSON.stringify({ rolloutRing: ring, ...(hasPinnedUpdate ? { pinnedVersion } : {}) })
    ]
  });

  return c.json({
    success: true,
    storeId,
    rolloutRing: ring,
    ...(hasPinnedUpdate ? { pinnedVersion } : {})
  });
});

// Solo-Founder Escalation & Daily Morning Brief
app.get('/control/digest', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  const res = await db.execute(`SELECT * FROM FounderAlertDeliveryLog ORDER BY sentAt DESC LIMIT 20`);
  return c.json({ success: true, alerts: res.rows || [] });
});

app.post('/control/digest/send', requireFounderAuth, async (c) => {
  const db = getDb(c.env);
  const result = await sendFounderMorningDigest(db, c.env);
  return c.json({ success: true, ...result });
});

export default {
  fetch: app.fetch,
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    const db = getDb(env);
    if (event.cron === '30 5 * * *') {
      ctx.waitUntil(
        (async () => {
          await runTrialLifecycleSweep(db, env).catch((err) => console.warn('Trial sweep notice:', err));
          await sendFounderMorningDigest(db, env);
        })()
      );
      return;
    }
    ctx.waitUntil(
      (async () => {
        const results = await runBlackboxCanaries(db, env);
        for (const r of results) {
          await emitToHub(env, {
            type: 'CANARY_RESULT',
            storeId: r.storeId,
            severity: r.ok ? 'INFO' : 'P1',
            title: `Canary: ${r.target}`,
            summary: r.ok ? `OK ${r.statusCode} (${r.latencyMs}ms)` : `FAIL ${r.error || r.statusCode}`,
            data: r
          });
          if (!r.ok && r.storeId !== 'GLOBAL') {
            await dispatchP1FounderAlertIfNeeded(
              db,
              env,
              `CANARY_${r.storeId}_${r.target}`,
              `${r.target} Canary Failed (${r.storeId})`,
              r.error || `HTTP ${r.statusCode}`
            );
          }
        }
        // Retention cleanup guardrail for SyntheticProbeRun (>30d), TerminalHeartbeat (>14d), and stale one-off P2 CLIENT_RUM issues (>24h idle)
        await db.execute(`DELETE FROM SyntheticProbeRun WHERE checkedAt < datetime('now', '-30 days')`).catch(() => {});
        await db.execute(`DELETE FROM TerminalHeartbeat WHERE createdAt < datetime('now', '-14 days')`).catch(() => {});
        await db.execute(
          `UPDATE AnomalyIssue SET status = 'RESOLVED', resolvedAt = CURRENT_TIMESTAMP
           WHERE category = 'CLIENT_RUM' AND severity = 'P2' AND status = 'OPEN'
             AND lastSeenAt < datetime('now', '-24 hours')`
        ).catch(() => {});
      })()
    );
  }
};
