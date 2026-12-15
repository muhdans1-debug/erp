/**
 * Headless Background Telemetry & SIEM Shipper (POS Master -> Isolated Control Plane)
 * Uses a write-only scoped store ingest key (`CONTROL_INGEST_KEY`) so this store node
 * can publish heartbeats/SIEM events without ever holding Control Plane read/admin privileges.
 */
import fs from 'fs';
import os from 'os';
import { performance } from 'perf_hooks';
import { db, localDbPath } from '../db.js';
import { ShrinkageRadarService } from './shrinkageRadar.js';

const CONTROL_PLANE_URL = (
  process.env.CONTROL_PLANE_URL || 'https://askar-control-api.layali-askar-pos.workers.dev'
).replace(/\/$/, '');

const TERMINAL_ID = process.env.POS_TERMINAL_ID || 'POS-LENOVO-MASTER';
const DEVICE_MODEL = process.env.POS_DEVICE_MODEL || 'Lenovo IdeaPad 3 (Store Master)';
const APP_VERSION = process.env.POS_APP_VERSION || '2026.12.07';

let shipperInterval = null;
let missingKeyWarned = false;
let lastLagMs = 0;
let realtimeSiemSink = null;
let cachedShrinkageStats = {
  voidCount24h: 0,
  noSaleDrawerPops24h: 0,
  flaggedCashiers24h: 0,
  refreshedAt: 0
};

export function registerRealtimeSiemSink(fn) {
  realtimeSiemSink = typeof fn === 'function' ? fn : null;
}

export function getControlTerminalId() {
  return TERMINAL_ID;
}

function sampleEventLoopLag() {
  const start = performance.now();
  setTimeout(() => {
    lastLagMs = Number(Math.max(0, performance.now() - start).toFixed(2));
  }, 0);
}

function detectNetworkIps() {
  const ifaces = os.networkInterfaces();
  let lanIp = '';
  let tailscaleIp = '';
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const info of addrs || []) {
      if (info.family !== 'IPv4' || info.internal) continue;
      if (info.address.startsWith('100.') || name.toLowerCase().includes('tailscale')) {
        tailscaleIp = info.address;
      } else if (!lanIp) {
        lanIp = info.address;
      }
    }
  }
  return { lanIp, tailscaleIp };
}

function readDbSizesKb() {
  let dbSizeKb = 0;
  let walSizeKb = 0;
  try {
    if (localDbPath && fs.existsSync(localDbPath)) {
      dbSizeKb = Number((fs.statSync(localDbPath).size / 1024).toFixed(1));
    }
    const walPath = `${localDbPath}-wal`;
    if (localDbPath && fs.existsSync(walPath)) {
      walSizeKb = Number((fs.statSync(walPath).size / 1024).toFixed(1));
    }
  } catch {
    // Non-fatal
  }
  return { dbSizeKb, walSizeKb };
}

export async function emitSiemToControlPlane(eventType, severity, actor, summary, details = {}) {
  if (realtimeSiemSink && realtimeSiemSink({ eventType, severity, actor, summary, details })) {
    return true;
  }
  const ingestKey = (process.env.CONTROL_INGEST_KEY || '').trim();
  if (!ingestKey) return false;
  try {
    const res = await fetch(`${CONTROL_PLANE_URL}/ingest/siem`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-telemetry-ingest-key': ingestKey
      },
      body: JSON.stringify({ eventType, severity, actor, summary, details }),
      signal: AbortSignal.timeout(4000)
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function collectNodeTelemetrySnapshot({ includeShrinkage = true } = {}) {
  sampleEventLoopLag();
  const { lanIp, tailscaleIp } = detectNetworkIps();
  const { dbSizeKb, walSizeKb } = readDbSizesKb();
  const memoryRssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));

  let outboxPending = 0;
  try {
    const outboxRes = await db.execute(
      `SELECT COUNT(*) as cnt FROM OutboxEvent WHERE status IN ('PENDING', 'RETRY', 'FAILED')`
    );
    outboxPending = Number(outboxRes.rows?.[0]?.cnt || 0);
  } catch {
    outboxPending = 0;
  }

  const now = Date.now();
  if (includeShrinkage || now - cachedShrinkageStats.refreshedAt > 60 * 1000) {
    try {
      const radar = await ShrinkageRadarService.getRadarReport(24);
      if (radar?.success && radar.summary) {
        cachedShrinkageStats = {
          voidCount24h: Number(radar.summary.totalVoidCount || 0),
          noSaleDrawerPops24h: Number(radar.summary.noSaleDrawerPopsCount || 0),
          flaggedCashiers24h: Number(radar.summary.flaggedCashiersCount || 0),
          refreshedAt: now
        };
      }
    } catch {
      // Non-fatal
    }
  }

  return {
    terminalId: TERMINAL_ID,
    hostname: os.hostname(),
    deviceModel: DEVICE_MODEL,
    lanIp,
    tailscaleIp,
    appVersion: APP_VERSION,
    dbSizeKb,
    walSizeKb,
    eventLoopLagMs: lastLagMs,
    memoryRssMb,
    outboxPending,
    printerStatus: 'ACTIVE',
    nfcStatus: 'ACTIVE',
    voidCount24h: cachedShrinkageStats.voidCount24h,
    noSaleDrawerPops24h: cachedShrinkageStats.noSaleDrawerPops24h,
    flaggedCashiers24h: cachedShrinkageStats.flaggedCashiers24h,
    extra: {
      uptimeSec: Math.round(os.uptime()),
      nodeVersion: process.version
    }
  };
}

export async function pushControlHeartbeat() {
  const ingestKey = (process.env.CONTROL_INGEST_KEY || '').trim();
  if (!ingestKey) {
    if (!missingKeyWarned) {
      missingKeyWarned = true;
      console.log('ℹ️ [ControlTelemetry] CONTROL_INGEST_KEY not set; telemetry shipping disabled on this node.');
    }
    return { skipped: true };
  }

  const payload = await collectNodeTelemetrySnapshot({ includeShrinkage: true });

  try {
    const res = await fetch(`${CONTROL_PLANE_URL}/ingest/heartbeat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-telemetry-ingest-key': ingestKey
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(4500)
    });
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, error: err?.message || 'Heartbeat push failed' };
  }
}

export function startControlTelemetryShipper() {
  if (shipperInterval) return;
  setTimeout(() => {
    pushControlHeartbeat().catch(() => {});
  }, 4000);
  shipperInterval = setInterval(() => {
    pushControlHeartbeat().catch(() => {});
  }, 60 * 1000);
}
