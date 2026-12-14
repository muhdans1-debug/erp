/**
 * Ed25519 Cryptographically Verified Remote Command Receiver & Executor (POS Master)
 * Polls `askar-control-api` via write-only store ingest key, verifies the Control Plane's
 * Ed25519 asymmetric signature + nonce + expiry, executes bounded safe runbooks, and ACKs.
 */
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { dataDir, localDbPath } from '../db.js';
import { CONTROL_PLANE_ED25519_PUBLIC_KEYS } from './controlPublicKey.js';
import { forceWalCheckpoint } from './auditReconciler.js';
import { HotBackupService } from './hotBackup.js';
import { runFinancialProofPass } from './financialProofRunner.js';
import { emitSiemToControlPlane } from './controlTelemetryShipper.js';

const CONTROL_PLANE_URL = (
  process.env.CONTROL_PLANE_URL || 'https://askar-control-api.layali-askar-pos.workers.dev'
).replace(/\/$/, '');

const FLAGS_FILE = path.join(dataDir, 'control_feature_flags.json');
const OFFLINE_GRACE_DAYS = 14;
const OFFLINE_GRACE_MS = OFFLINE_GRACE_DAYS * 24 * 60 * 60 * 1000;
const VALID_ROLLOUT_RINGS = new Set([
  'RING_0_CANARY',
  'RING_1_PILOT',
  'RING_1_STARTER_GA',
  'RING_2_GA',
  'RING_2_HYBRID_GA',
  'RING_3_PINNED_FLAGSHIP'
]);
const seenNonces = new Set();
let pollTimer = null;
let manifestSyncTimer = null;

const PLAN1_DEFAULT_FLAGS = {
  corePosAndKhata: true,
  counterReportsAndDatedTx: true,
  catalogStockAndProduce: true,
  DualWalletMess: true,
  BenefitPay: true,
  ScaleBarcodeParser: true,
  localEdgeServer: false,
  registerSpyAndRemoteCtrl: false,
  shiftCashAudit: false,
  ownerWhatsappPulse: false,
  stockWastageAndRadar: false,
  VoiceCheckout: false,
  nbrVatAndLivePnl: false,
  twoWayWhatsappApprovals: false,
  predictiveRestockAndReceiving: false,
  automatedKhataRecovery: false,
  produceMarginGuard: false,
  pwaDirectOrdering: false,
  managedAccountantDesk: false,
  aiAndIotSuite: false,
  multiBranchFleet: false,
  MaintenanceMode: false,
  SubscriptionSuspended: false
};

const PLAN2_DEFAULT_FLAGS = {
  ...PLAN1_DEFAULT_FLAGS,
  localEdgeServer: true,
  registerSpyAndRemoteCtrl: true,
  shiftCashAudit: true,
  ownerWhatsappPulse: true,
  stockWastageAndRadar: true,
  VoiceCheckout: true
};

const PLAN3_DEFAULT_FLAGS = {
  ...PLAN2_DEFAULT_FLAGS,
  nbrVatAndLivePnl: true,
  twoWayWhatsappApprovals: true,
  predictiveRestockAndReceiving: true,
  automatedKhataRecovery: true,
  produceMarginGuard: true,
  pwaDirectOrdering: true
};

const ENTERPRISE_DEFAULT_FLAGS = {
  ...PLAN3_DEFAULT_FLAGS,
  managedAccountantDesk: true,
  aiAndIotSuite: true,
  multiBranchFleet: true
};

const TIER_FLAG_MAP = {
  PLAN1_STARTER: PLAN1_DEFAULT_FLAGS,
  PLAN2_LIVE_EYE: PLAN2_DEFAULT_FLAGS,
  PLAN3_AUTOPILOT: PLAN3_DEFAULT_FLAGS,
  ENTERPRISE: ENTERPRISE_DEFAULT_FLAGS
};

function resolveDefaultPlanTier() {
  const envTier = String(process.env.PLAN_TIER || '').trim().toUpperCase();
  if (TIER_FLAG_MAP[envTier]) return envTier;
  const storeId = (process.env.STORE_ID || 'store_askar_01').trim();
  // Preserve all existing Plan 3 features cleanly on flagship Store #1
  return storeId === 'store_askar_01' ? 'PLAN3_AUTOPILOT' : 'PLAN1_STARTER';
}

function resolveDefaultRolloutRing(storeId) {
  const envRing = String(process.env.ROLLOUT_RING || '').trim().toUpperCase();
  if (VALID_ROLLOUT_RINGS.has(envRing)) return envRing;
  return storeId === 'store_askar_01' ? 'RING_3_PINNED_FLAGSHIP' : 'RING_1_STARTER_GA';
}

function readSavedEnvelope() {
  try {
    if (fs.existsSync(FLAGS_FILE)) {
      return JSON.parse(fs.readFileSync(FLAGS_FILE, 'utf8'));
    }
  } catch {}
  return null;
}

export function getActiveStoreEntitlements() {
  const storeId = (process.env.STORE_ID || 'store_askar_01').trim();
  const fallbackTier = resolveDefaultPlanTier();
  const rawSaved = readSavedEnvelope();
  // Never let a stale envelope from another store (e.g. flagship store_askar_01) override a new/isolated store
  const saved = rawSaved && (!rawSaved.storeId || rawSaved.storeId === storeId) ? rawSaved : null;

  const hasEnvelope = saved && typeof saved === 'object' && saved.flags && typeof saved.flags === 'object';
  const rawFlags = hasEnvelope ? saved.flags : (saved && typeof saved === 'object' ? saved : {});
  const planTier = TIER_FLAG_MAP[saved?.planTier] ? saved.planTier : fallbackTier;
  const tierDefaults = TIER_FLAG_MAP[planTier] || PLAN3_DEFAULT_FLAGS;
  const rolloutRing = VALID_ROLLOUT_RINGS.has(saved?.rolloutRing)
    ? saved.rolloutRing
    : resolveDefaultRolloutRing(storeId);
  const offlineGraceExpiresAt = saved?.offlineGraceExpiresAt || new Date(Date.now() + OFFLINE_GRACE_MS).toISOString();
  const graceMsRemaining = Math.max(0, Date.parse(offlineGraceExpiresAt) - Date.now());
  const offlineGraceExpired = Boolean(saved?.offlineGraceExpiresAt && graceMsRemaining === 0 && storeId !== 'store_askar_01');

  return {
    storeId,
    planTier,
    rolloutRing,
    brandProfile: saved?.brandProfile || null,
    offlineGraceExpiresAt,
    offlineGraceDaysRemaining: Number((graceMsRemaining / (24 * 60 * 60 * 1000)).toFixed(2)),
    offlineGraceExpired,
    lastSyncedAt: saved?.lastSyncedAt || null,
    signatureMeta: saved?.signatureMeta || null,
    flags: { ...tierDefaults, ...rawFlags },
    updatedAt: saved?.updatedAt || null
  };
}

export function verifySignedCommandEnvelope(cmd, keyOverrides = null) {
  try {
    if (!cmd?.id || !cmd?.signatureB64 || !cmd?.nonce || !cmd?.expiresAt) return false;
    if (seenNonces.has(cmd.nonce)) return false;
    if (Date.parse(cmd.expiresAt) < Date.now()) return false;

    const keyId = String(cmd.kid || 'k1').trim();
    const keyring = keyOverrides && typeof keyOverrides === 'object'
      ? { ...CONTROL_PLANE_ED25519_PUBLIC_KEYS, ...keyOverrides }
      : CONTROL_PLANE_ED25519_PUBLIC_KEYS;
    const publicKeyPem = keyring[keyId];
    if (!publicKeyPem) return false;

    const canonical = `${cmd.id}|${cmd.storeId}|${cmd.commandType}|${cmd.nonce}|${cmd.issuedAt}|${cmd.expiresAt}|${cmd.payloadJson}`;
    const valid = crypto.verify(
      null,
      Buffer.from(canonical, 'utf8'),
      publicKeyPem,
      Buffer.from(cmd.signatureB64, 'base64')
    );
    if (valid) {
      seenNonces.add(cmd.nonce);
      if (seenNonces.size > 500) seenNonces.clear();
    }
    return valid;
  } catch {
    return false;
  }
}

export function getActiveStoreFeatureFlags() {
  return getActiveStoreEntitlements().flags;
}

function persistEntitlementsEnvelope(planTier, flags, meta = {}) {
  const storeId = (process.env.STORE_ID || 'store_askar_01').trim();
  const existing = readSavedEnvelope();
  const nowIso = new Date().toISOString();
  const resolvedRing = VALID_ROLLOUT_RINGS.has(meta.rolloutRing)
    ? meta.rolloutRing
    : (VALID_ROLLOUT_RINGS.has(existing?.rolloutRing) ? existing.rolloutRing : resolveDefaultRolloutRing(storeId));

  const next = {
    storeId,
    planTier: TIER_FLAG_MAP[planTier] ? planTier : resolveDefaultPlanTier(),
    rolloutRing: resolvedRing,
    brandProfile: meta.brandProfile !== undefined ? meta.brandProfile : (existing?.brandProfile || null),
    flags,
    lastSyncedAt: meta.lastSyncedAt || existing?.lastSyncedAt || nowIso,
    offlineGraceExpiresAt: meta.offlineGraceExpiresAt || new Date(Date.now() + OFFLINE_GRACE_MS).toISOString(),
    signatureMeta: meta.signatureMeta !== undefined ? meta.signatureMeta : (existing?.signatureMeta || null),
    updatedAt: nowIso
  };
  fs.writeFileSync(FLAGS_FILE, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

async function executeVerifiedCommand(cmd) {
  let payload = {};
  try {
    payload = JSON.parse(cmd.payloadJson || '{}');
  } catch {}

  const signatureMeta = {
    commandId: cmd.id,
    commandType: cmd.commandType,
    nonce: cmd.nonce,
    issuedAt: cmd.issuedAt,
    expiresAt: cmd.expiresAt,
    signatureB64: cmd.signatureB64,
    verifiedAt: new Date().toISOString()
  };

  switch (cmd.commandType) {
    case 'SET_FEATURE_FLAGS': {
      const current = getActiveStoreEntitlements();
      const nextTier = TIER_FLAG_MAP[payload.planTier] ? payload.planTier : current.planTier;
      const base = TIER_FLAG_MAP[nextTier] || current.flags;
      const updatedFlags = { ...base, ...(payload.flags || payload) };
      delete updatedFlags.planTier;
      delete updatedFlags.flags;
      delete updatedFlags.rolloutRing;
      const next = persistEntitlementsEnvelope(nextTier, updatedFlags, {
        rolloutRing: payload.rolloutRing,
        signatureMeta
      });
      return {
        planTier: nextTier,
        rolloutRing: next.rolloutRing,
        offlineGraceExpiresAt: next.offlineGraceExpiresAt,
        appliedFlags: updatedFlags
      };
    }
    case 'SET_LICENSE_STATUS': {
      const current = getActiveStoreEntitlements();
      const licensed = payload.licensed !== false;
      const updated = { ...current.flags, SubscriptionSuspended: !licensed };
      const next = persistEntitlementsEnvelope(current.planTier, updated, {
        rolloutRing: payload.rolloutRing,
        signatureMeta
      });
      return {
        licensed,
        SubscriptionSuspended: !licensed,
        rolloutRing: next.rolloutRing,
        offlineGraceExpiresAt: next.offlineGraceExpiresAt
      };
    }
    case 'FORCE_WAL_CHECKPOINT': {
      return await forceWalCheckpoint(payload.mode || 'TRUNCATE');
    }
    case 'FORCE_HOT_BACKUP': {
      return await HotBackupService.createHotSnapshot('CONTROL_PLANE_COMMAND');
    }
    case 'FORCE_FINANCIAL_PROOF': {
      const cert = await runFinancialProofPass();
      return {
        allInvariantsPass: cert.allInvariantsPass,
        merkleParityMatch: cert.merkleParityMatch,
        localRootHash: cert.localRootHash,
        localLedgerCount: cert.localLedgerCount
      };
    }
    default:
      throw new Error(`Unsupported signed command type: ${cmd.commandType}`);
  }
}

export async function verifyAndExecuteControlCommand(cmd) {
  let status = 'EXECUTED';
  let result = {};
  if (!verifySignedCommandEnvelope(cmd)) {
    status = 'FAILED';
    result = { error: 'Ed25519 signature or expiry verification failed' };
    emitSiemToControlPlane(
      'INVALID_COMMAND_SIGNATURE_REJECTED',
      'CRITICAL',
      'pos_command_executor',
      `Rejected unverified remote command ${cmd?.id || 'unknown'} (${cmd?.commandType || 'unknown'})`
    ).catch(() => {});
    return { status, result };
  }
  try {
    result = await executeVerifiedCommand(cmd);
  } catch (err) {
    status = 'FAILED';
    result = { error: err?.message || 'Execution failed' };
  }
  return { status, result };
}

export async function pollAndExecuteControlCommands() {
  const ingestKey = (process.env.CONTROL_INGEST_KEY || '').trim();
  if (!ingestKey) return { skipped: true };

  try {
    const res = await fetch(`${CONTROL_PLANE_URL}/ingest/commands/poll`, {
      headers: { 'x-telemetry-ingest-key': ingestKey },
      signal: AbortSignal.timeout(4500)
    });
    if (!res.ok) return { ok: false, status: res.status };
    const data = await res.json();
    const commands = data?.commands || [];

    for (const cmd of commands) {
      const { status, result } = await verifyAndExecuteControlCommand(cmd);

      await fetch(`${CONTROL_PLANE_URL}/ingest/commands/${encodeURIComponent(cmd.id)}/ack`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-telemetry-ingest-key': ingestKey
        },
        body: JSON.stringify({ status, result }),
        signal: AbortSignal.timeout(4000)
      }).catch(() => {});
    }

    return { ok: true, processed: commands.length };
  } catch (err) {
    return { ok: false, error: err?.message || 'Poll failed' };
  }
}

export async function syncEntitlementsFromControlManifest() {
  const storeId = (process.env.STORE_ID || 'store_askar_01').trim();
  try {
    const res = await fetch(`${CONTROL_PLANE_URL}/public/release-manifest/${encodeURIComponent(storeId)}`, {
      signal: AbortSignal.timeout(4000)
    });
    if (!res.ok) return { ok: false, status: res.status };
    const data = await res.json();
    if (data?.success && data?.featureFlags) {
      const tier = TIER_FLAG_MAP[data?.store?.planTier] ? data.store.planTier : resolveDefaultPlanTier();
      const base = TIER_FLAG_MAP[tier] || PLAN3_DEFAULT_FLAGS;
      const merged = {
        ...base,
        ...data.featureFlags,
        SubscriptionSuspended: data?.store?.licensed === false ? true : Boolean(data.featureFlags.SubscriptionSuspended)
      };
      const rolloutRing = data?.store?.rolloutRing || data?.rolloutRing;
      const saved = persistEntitlementsEnvelope(tier, merged, {
        rolloutRing,
        brandProfile: data?.store?.brandProfile || null,
        lastSyncedAt: new Date().toISOString(),
        offlineGraceExpiresAt: new Date(Date.now() + OFFLINE_GRACE_MS).toISOString()
      });
      return {
        ok: true,
        planTier: tier,
        rolloutRing: saved.rolloutRing,
        offlineGraceExpiresAt: saved.offlineGraceExpiresAt
      };
    }
    return { ok: false };
  } catch (err) {
    return { ok: false, error: err?.message || 'Manifest sync failed' };
  }
}

/**
 * Hardware MDM + Entitlement Heartbeat Telemetry Helper.
 * Safely reports diskFreeGb, walSizeMb, ramFreeMb, appUptimeHours, rolloutRing, and offline grace expiry.
 */
export function getEntitlementAndMdmTelemetry() {
  const ent = getActiveStoreEntitlements();
  let diskFreeGb = null;
  let walSizeMb = 0;
  try {
    const targetPath = localDbPath || dataDir;
    if (typeof fs.statfsSync === 'function' && targetPath && fs.existsSync(targetPath)) {
      const stats = fs.statfsSync(targetPath);
      diskFreeGb = Number(((stats.bavail * stats.bsize) / (1024 ** 3)).toFixed(2));
    }
    const walPath = localDbPath ? `${localDbPath}-wal` : '';
    if (walPath && fs.existsSync(walPath)) {
      walSizeMb = Number((fs.statSync(walPath).size / (1024 ** 2)).toFixed(2));
    }
  } catch {}

  const ramFreeMb = Number((os.freemem() / (1024 ** 2)).toFixed(1));
  const appUptimeHours = Number((process.uptime() / 3600).toFixed(2));

  return {
    storeId: ent.storeId,
    planTier: ent.planTier,
    rolloutRing: ent.rolloutRing,
    offlineGraceExpiresAt: ent.offlineGraceExpiresAt,
    offlineGraceExpired: ent.offlineGraceExpired,
    diskFreeGb,
    walSizeMb,
    ramFreeMb,
    appUptimeHours
  };
}

export function startControlCommandReceiver() {
  if (pollTimer) return;
  setTimeout(() => {
    syncEntitlementsFromControlManifest().catch(() => {});
    pollAndExecuteControlCommands().catch(() => {});
  }, 5000);
  pollTimer = setInterval(() => {
    pollAndExecuteControlCommands().catch(() => {});
  }, 30 * 1000);
  if (!manifestSyncTimer) {
    manifestSyncTimer = setInterval(() => {
      syncEntitlementsFromControlManifest().catch(() => {});
    }, 5 * 60 * 1000);
  }
}
