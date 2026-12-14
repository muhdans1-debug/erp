/**
 * ASKAR SUPERMARKET ERP - LENOVO CLOUD-TO-LAN COUNTER & FREEZE BRIDGE
 * Continuously bridges Cloudflare Edge/Turso -> Lenovo SQLite -> LAN WebSocket (/ws)
 * so Sunmi D2 Mini / F100 / Counter Laptops receive:
 *   1. "I AM AT THE COUNTER" arrival queue (multi-customer safe)
 *   2. "Ask Cashier to Approve" phone bind requests
 *   3. Real-time Customer Card Freeze / Unfreeze states (LWW)
 */

import { WebSocket as EdgeWsClient } from 'ws';
import { db } from '../db.js';
import { recordOutboxEvent } from './cloudSync.js';

const EDGE_API_URL = (process.env.EDGE_API_URL || 'https://askar-edge-api.layali-askar-pos.workers.dev').replace(/\/$/, '');
const EDGE_STORE_ID = (process.env.STORE_ID || process.env.DEFAULT_STORE_ID || 'store_askar_01').trim();
const POS_AUTH_KEY = (
  process.env.POS_AUTH_SECRET ||
  process.env.DR_SYNC_SECRET ||
  process.env.DEV_SECRET ||
  '457738d4f57ef4ccdd606b4cbf78aa7de5c5e27327ce32b53e0a5fc4bf7f9d06'
).trim();

let activeWssRef = null;
let bridgeTimer = null;
let isCycleRunning = false;
let lastEdgeSyncAt = 0;
let lastEdgeError = null;
let edgeHealthy = false;
let lastFreezeWatermarkMs = 0;
let lastBeaconBroadcastKey = '';
let lastBindBroadcastKey = '';
let storeWsClient = null;
let storeWsConnected = false;
let storeWsReconnectTimer = null;
let storeWsPingTimer = null;
let storeEnrichFn = null;
let cycleCounter = 0;

const ensuredDbClients = new WeakSet();

export async function ensureLocalCounterAndFreezeTables(targetDb = db) {
  if (!targetDb || ensuredDbClients.has(targetDb)) return;
  try {
    await targetDb.execute(`CREATE TABLE IF NOT EXISTS CounterBeaconQueue (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL DEFAULT 'tenant_askar_01',
      store_id TEXT NOT NULL DEFAULT 'store_askar_01',
      customer_id TEXT NOT NULL,
      terminal_id TEXT NOT NULL DEFAULT 'T1',
      customer_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',
      created_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      acked_by TEXT,
      acked_at_ms INTEGER NOT NULL DEFAULT 0
    )`);
    await targetDb.execute(`CREATE INDEX IF NOT EXISTS idx_counter_beacon_queue_status_exp ON CounterBeaconQueue(status, expires_at_ms DESC, created_at_ms DESC)`).catch(() => {});
    await targetDb.execute(`CREATE TABLE IF NOT EXISTS KhataDeviceBindRequest (
      id TEXT PRIMARY KEY,
      shortCode TEXT NOT NULL,
      customerId TEXT NOT NULL,
      customerName TEXT,
      phone TEXT,
      status TEXT DEFAULT 'PENDING',
      approvedBy TEXT,
      deviceId TEXT,
      deviceLabel TEXT,
      deviceToken TEXT,
      expiresAt TEXT NOT NULL,
      requestedMode TEXT DEFAULT 'COUNTER',
      pendingFcmToken TEXT,
      matchedAccountCount INTEGER DEFAULT 1,
      candidatesJson TEXT,
      balance REAL DEFAULT 0,
      messName TEXT,
      activeDeviceCount INTEGER DEFAULT 0,
      nfcStatus TEXT DEFAULT 'NO_CARD',
      tokenClaimedAt TEXT,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    const bindCols = [
      ['requestedMode', "TEXT DEFAULT 'COUNTER'"],
      ['pendingFcmToken', 'TEXT'],
      ['matchedAccountCount', 'INTEGER DEFAULT 1'],
      ['candidatesJson', 'TEXT'],
      ['balance', 'REAL DEFAULT 0'],
      ['messName', 'TEXT'],
      ['activeDeviceCount', 'INTEGER DEFAULT 0'],
      ['nfcStatus', "TEXT DEFAULT 'NO_CARD'"],
      ['tokenClaimedAt', 'TEXT']
    ];
    for (const [col, def] of bindCols) {
      await targetDb.execute(`ALTER TABLE KhataDeviceBindRequest ADD COLUMN ${col} ${def}`).catch(() => {});
    }
    await targetDb.execute(`CREATE TABLE IF NOT EXISTS CustomerSecurityAuditLog (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL,
      action TEXT NOT NULL,
      actor TEXT NOT NULL,
      channel TEXT NOT NULL,
      reason TEXT,
      metadata_json TEXT,
      created_at TEXT NOT NULL
    )`);

    const colsRes = await targetDb.execute(`PRAGMA table_info(Customer)`).catch(() => ({ rows: [] }));
    const existingCols = new Set((colsRes.rows || []).map((r) => String(r.name)));
    const alterDefs = [
      ['is_frozen', 'INTEGER NOT NULL DEFAULT 0'],
      ['freeze_reason', 'TEXT'],
      ['frozen_at', 'TEXT'],
      ['freeze_updated_ms', 'INTEGER NOT NULL DEFAULT 0']
    ];
    for (const [col, def] of alterDefs) {
      if (!existingCols.has(col)) {
        await targetDb.execute(`ALTER TABLE Customer ADD COLUMN ${col} ${def}`).catch(() => {});
      }
    }
    ensuredDbClients.add(targetDb);
  } catch (e) {
    console.warn('⚠️ [CounterBridge] Schema ensure notice:', e?.message);
  }
}

export function broadcastBridgeWsEvent(payload, wss = activeWssRef) {
  if (!wss?.clients) return;
  const serialized = JSON.stringify(payload);
  wss.clients.forEach((client) => {
    if (client.readyState === 1) {
      try {
        client.send(serialized);
      } catch {}
    }
  });
}

export async function enqueueLocalCounterBeacon(targetDb = db, { tenantId = 'tenant_askar_01', storeId = 'store_askar_01', customer, terminalId = 'T1', ttlMs = 180000, nowMs = Date.now(), id = null }) {
  await ensureLocalCounterAndFreezeTables(targetDb);
  const customerId = String(customer?.id || '');
  const customerJson = JSON.stringify(customer || {});
  const expiresAtMs = nowMs + ttlMs;
  let beaconId = id ? String(id) : '';

  if (!beaconId) {
    const recentRes = await targetDb.execute({
      sql: `SELECT id FROM CounterBeaconQueue
            WHERE customer_id = ? AND terminal_id = ? AND status IN ('PENDING', 'DELIVERED')
              AND created_at_ms >= ? AND expires_at_ms > ?
            ORDER BY created_at_ms DESC LIMIT 1`,
      args: [customerId, terminalId, nowMs - 15000, nowMs]
    });
    if (recentRes.rows?.[0]?.id) {
      beaconId = String(recentRes.rows[0].id);
      await targetDb.execute({
        sql: `UPDATE CounterBeaconQueue
              SET customer_json = ?, created_at_ms = ?, expires_at_ms = ?, status = 'PENDING', acked_at_ms = 0
              WHERE id = ?`,
        args: [customerJson, nowMs, expiresAtMs, beaconId]
      });
    } else {
      beaconId = `bcn_${nowMs}_${Math.random().toString(36).slice(2, 8)}`;
      await targetDb.execute({
        sql: `INSERT INTO CounterBeaconQueue (
                id, tenant_id, store_id, customer_id, terminal_id, customer_json,
                status, created_at_ms, expires_at_ms, acked_at_ms
              ) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, 0)`,
        args: [beaconId, tenantId, storeId, customerId, terminalId, customerJson, nowMs, expiresAtMs]
      });
    }
  } else {
    // Cloud pull upsert: preserve local terminal LINKED/DISMISSED if already handled locally
    await targetDb.execute({
      sql: `INSERT INTO CounterBeaconQueue (
              id, tenant_id, store_id, customer_id, terminal_id, customer_json,
              status, created_at_ms, expires_at_ms, acked_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, 0)
            ON CONFLICT(id) DO UPDATE SET
              customer_json = CASE WHEN CounterBeaconQueue.status IN ('LINKED', 'DISMISSED') THEN CounterBeaconQueue.customer_json ELSE excluded.customer_json END,
              expires_at_ms = CASE WHEN excluded.expires_at_ms > CounterBeaconQueue.expires_at_ms THEN excluded.expires_at_ms ELSE CounterBeaconQueue.expires_at_ms END`,
      args: [beaconId, tenantId, storeId, customerId, terminalId, customerJson, nowMs, expiresAtMs]
    });
  }

  return {
    id: beaconId,
    customerId,
    terminalId,
    customer,
    status: 'PENDING',
    timestamp: nowMs,
    expiresAtMs,
    ackedAtMs: 0
  };
}

export async function listLocalCounterQueue(targetDb = db, nowMs = Date.now()) {
  await ensureLocalCounterAndFreezeTables(targetDb);
  const res = await targetDb.execute({
    sql: `SELECT id, customer_id, terminal_id, customer_json, status, created_at_ms, expires_at_ms, acked_by, acked_at_ms
          FROM CounterBeaconQueue
          WHERE expires_at_ms > ? AND status IN ('PENDING', 'DELIVERED')
          ORDER BY created_at_ms DESC
          LIMIT 20`,
    args: [nowMs]
  });

  const queue = [];
  for (const row of res.rows || []) {
    let customer = null;
    try {
      customer = row.customer_json ? JSON.parse(String(row.customer_json)) : null;
    } catch {}
    if (!customer) continue;
    queue.push({
      id: String(row.id),
      customerId: String(row.customer_id),
      terminalId: String(row.terminal_id || 'T1'),
      customer,
      status: String(row.status || 'PENDING'),
      timestamp: Number(row.created_at_ms || 0),
      expiresAtMs: Number(row.expires_at_ms || 0),
      ackedBy: row.acked_by ? String(row.acked_by) : null,
      ackedAtMs: Number(row.acked_at_ms || 0)
    });
  }
  return queue;
}

export async function updateLocalCounterBeaconState(targetDb = db, { id, status = 'DELIVERED', terminalId = 'T1', nowMs = Date.now() }) {
  await ensureLocalCounterAndFreezeTables(targetDb);
  const cleanId = String(id || '').trim();
  const normStatus = ['DELIVERED', 'LINKED', 'DISMISSED'].includes(String(status).toUpperCase())
    ? String(status).toUpperCase()
    : 'DELIVERED';

  if (cleanId === 'active_beacon') {
    const latestRes = await targetDb.execute({
      sql: `SELECT id FROM CounterBeaconQueue WHERE status IN ('PENDING', 'DELIVERED') ORDER BY created_at_ms DESC LIMIT 1`,
      args: []
    });
    const resolvedId = latestRes.rows?.[0]?.id ? String(latestRes.rows[0].id) : '';
    if (resolvedId) {
      await targetDb.execute({
        sql: `UPDATE CounterBeaconQueue SET status = ?, acked_by = ?, acked_at_ms = ? WHERE id = ?`,
        args: [normStatus, terminalId, nowMs, resolvedId]
      });
      return { updated: true, id: resolvedId, status: normStatus };
    }
    return { updated: false, id: 'active_beacon', status: normStatus };
  }

  if (normStatus === 'DELIVERED') {
    await targetDb.execute({
      sql: `UPDATE CounterBeaconQueue
            SET status = 'DELIVERED', acked_by = COALESCE(acked_by, ?), acked_at_ms = CASE WHEN acked_at_ms = 0 THEN ? ELSE acked_at_ms END
            WHERE id = ? AND status = 'PENDING'`,
      args: [terminalId, nowMs, cleanId]
    });
  } else {
    await targetDb.execute({
      sql: `UPDATE CounterBeaconQueue
            SET status = ?, acked_by = ?, acked_at_ms = ?
            WHERE id = ?`,
      args: [normStatus, terminalId, nowMs, cleanId]
    });
  }
  return { updated: true, id: cleanId, status: normStatus };
}

export async function applyEdgeFreezeDeltaLocal(targetDb = db, deltaRow) {
  await ensureLocalCounterAndFreezeTables(targetDb);
  if (!deltaRow?.id) return false;
  const custId = String(deltaRow.id);
  const edgeUpdatedMs = Number(deltaRow.freeze_updated_ms || 0);
  const edgeFrozen = (deltaRow.is_frozen === 1 || Number(deltaRow.is_frozen) === 1 || deltaRow.is_active === 0) ? 1 : 0;
  const edgeActive = edgeFrozen ? 0 : 1;

  const curRes = await targetDb.execute({
    sql: `SELECT is_active, COALESCE(is_frozen, 0) as is_frozen, COALESCE(freeze_updated_ms, 0) as freeze_updated_ms
          FROM Customer WHERE id = ? LIMIT 1`,
    args: [custId]
  });
  const local = curRes.rows?.[0];
  if (!local) return false;

  const localUpdatedMs = Number(local.freeze_updated_ms || 0);
  if (edgeUpdatedMs > 0 && localUpdatedMs > edgeUpdatedMs) {
    return false; // Local mutation is newer (LWW wins)
  }

  const localFrozen = (local.is_frozen === 1 || Number(local.is_frozen) === 1 || local.is_active === 0) ? 1 : 0;
  if (localFrozen === edgeFrozen && localUpdatedMs === edgeUpdatedMs) {
    return false;
  }

  await targetDb.execute({
    sql: `UPDATE Customer
          SET is_frozen = ?,
              is_active = ?,
              isActive = ?,
              freeze_reason = ?,
              frozen_at = ?,
              freeze_updated_ms = ?,
              updatedAt = datetime('now')
          WHERE id = ?`,
    args: [
      edgeFrozen,
      edgeActive,
      edgeActive,
      deltaRow.freeze_reason || null,
      deltaRow.frozen_at || null,
      edgeUpdatedMs || Date.now(),
      custId
    ]
  });
  return localFrozen !== edgeFrozen;
}

export async function mirrorCounterStateToEdge(id, status, terminalId = 'T1') {
  try {
    const res = await fetch(`${EDGE_API_URL}/api/khata/counter-queue/${encodeURIComponent(id)}/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-pos-key': POS_AUTH_KEY },
      body: JSON.stringify({ status, terminalId }),
      signal: AbortSignal.timeout(3000)
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function mirrorBindDecisionToEdge(requestId, action, payload = null) {
  try {
    const res = await fetch(`${EDGE_API_URL}/api/khata/bind-requests/${encodeURIComponent(requestId)}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-pos-key': POS_AUTH_KEY },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
      signal: AbortSignal.timeout(3500)
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function mirrorFreezeStateToEdge(customerId, { freeze, reason, actor, channel = 'POS', freezeUpdatedMs }) {
  try {
    const res = await fetch(`${EDGE_API_URL}/api/khata/${encodeURIComponent(customerId)}/freeze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-pos-key': POS_AUTH_KEY },
      body: JSON.stringify({ freeze, reason, actor, channel, freezeUpdatedMs }),
      signal: AbortSignal.timeout(3500)
    });
    return res.ok;
  } catch {
    await recordOutboxEvent(db, 'CUSTOMER_FREEZE', customerId, {
      customerId,
      freeze,
      reason,
      actor,
      channel,
      freezeUpdatedMs
    }).catch(() => {});
    return false;
  }
}

export function getBridgeStatus() {
  const now = Date.now();
  return {
    edgeHealthy: edgeHealthy && (now - lastEdgeSyncAt) < 15000,
    lastEdgeSyncAt,
    lastEdgeError
  };
}

export async function syncCounterBridgeCycle({ enrichCustomer = null } = {}) {
  if (isCycleRunning) return;
  isCycleRunning = true;
  cycleCounter++;
  try {
    await ensureLocalCounterAndFreezeTables(db);
    const headers = { 'x-pos-key': POS_AUTH_KEY, 'x-pos-client': 'store-pos' };

    // When the real-time Durable Object WebSocket push is active, poll counter-queue/pending
    // only once every 6 cycles (~15s) as a silent reconciliation safety net.
    const shouldPollCounterQueue = !storeWsConnected || cycleCounter % 6 === 0;

    const [queueResp, bindsResp, freezeResp] = await Promise.all([
      shouldPollCounterQueue
        ? fetch(`${EDGE_API_URL}/api/khata/counter-queue/pending?t=${Date.now()}`, { headers, signal: AbortSignal.timeout(2500) }).catch(() => null)
        : Promise.resolve(null),
      fetch(`${EDGE_API_URL}/api/khata/bind-requests/pending?t=${Date.now()}`, { headers, signal: AbortSignal.timeout(2500) }).catch(() => null),
      fetch(`${EDGE_API_URL}/api/khata/freeze-deltas?sinceMs=${lastFreezeWatermarkMs}&t=${Date.now()}`, { headers, signal: AbortSignal.timeout(2500) }).catch(() => null)
    ]);

    const anyOk = Boolean(storeWsConnected || queueResp?.ok || bindsResp?.ok || freezeResp?.ok);
    edgeHealthy = anyOk;
    if (anyOk) {
      lastEdgeSyncAt = Date.now();
      lastEdgeError = null;
    }

    // 1. Reconcile Counter Queue -> Local SQLite -> /ws broadcast
    if (queueResp?.ok) {
      const qData = await queueResp.json().catch(() => ({}));
      const edgeQueue = Array.isArray(qData?.queue) ? qData.queue : [];
      for (const item of edgeQueue) {
        if (!item?.id || !item?.customer?.id) continue;
        let customerObj = item.customer;
        if (typeof enrichCustomer === 'function') {
          try {
            const enriched = await enrichCustomer(customerObj.id);
            if (enriched) customerObj = { ...enriched, ...customerObj, messes: enriched.messes || customerObj.messes, hasMessGroup: enriched.hasMessGroup ?? customerObj.hasMessGroup, isDual: enriched.isDual ?? customerObj.isDual, isMultiMess: enriched.isMultiMess ?? customerObj.isMultiMess, messShare: enriched.messShare ?? customerObj.messShare, personalBalance: enriched.personalBalance ?? customerObj.personalBalance, maxDebtAgeDays: enriched.maxDebtAgeDays ?? customerObj.maxDebtAgeDays, agingRisk: enriched.agingRisk ?? customerObj.agingRisk };
          } catch {}
        }
        await enqueueLocalCounterBeacon(db, {
          id: item.id,
          customer: customerObj,
          terminalId: item.terminalId || 'T1',
          nowMs: Number(item.timestamp || Date.now()),
          ttlMs: Math.max(10000, Number(item.expiresAtMs || Date.now() + 180000) - Number(item.timestamp || Date.now()))
        });
      }

      const localQueue = await listLocalCounterQueue(db, Date.now());
      const qSig = localQueue.map((q) => `${q.id}:${q.status}`).join('|');
      if (qSig !== lastBeaconBroadcastKey && localQueue.length > 0) {
        lastBeaconBroadcastKey = qSig;
        broadcastBridgeWsEvent({
          type: 'COUNTER_QUEUE_SYNC',
          queue: localQueue,
          bridgeMeta: getBridgeStatus(),
          timestamp: Date.now()
        });
      }
    }

    // 2. Reconcile Pending Device Bind Requests -> Local SQLite -> /ws broadcast
    if (bindsResp?.ok) {
      const bData = await bindsResp.json().catch(() => ({}));
      const edgeReqs = Array.isArray(bData?.requests) ? bData.requests : [];
      for (const req of edgeReqs) {
        if (!req?.id) continue;
        await db.execute({
          sql: `INSERT INTO KhataDeviceBindRequest (
                  id, shortCode, customerId, customerName, phone, status, deviceLabel, expiresAt,
                  requestedMode, matchedAccountCount, candidatesJson, balance, messName, activeDeviceCount, nfcStatus,
                  createdAt, updatedAt
                ) VALUES (?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), CURRENT_TIMESTAMP)
                ON CONFLICT(id) DO UPDATE SET
                  shortCode = excluded.shortCode,
                  customerName = excluded.customerName,
                  deviceLabel = excluded.deviceLabel,
                  expiresAt = excluded.expiresAt,
                  requestedMode = COALESCE(excluded.requestedMode, KhataDeviceBindRequest.requestedMode),
                  matchedAccountCount = COALESCE(excluded.matchedAccountCount, KhataDeviceBindRequest.matchedAccountCount),
                  candidatesJson = COALESCE(excluded.candidatesJson, KhataDeviceBindRequest.candidatesJson),
                  balance = COALESCE(excluded.balance, KhataDeviceBindRequest.balance),
                  messName = COALESCE(excluded.messName, KhataDeviceBindRequest.messName),
                  activeDeviceCount = COALESCE(excluded.activeDeviceCount, KhataDeviceBindRequest.activeDeviceCount),
                  nfcStatus = COALESCE(excluded.nfcStatus, KhataDeviceBindRequest.nfcStatus)`,
          args: [
            String(req.id),
            String(req.shortCode || ''),
            String(req.customerId || ''),
            req.customerName || 'Customer',
            req.phone || null,
            req.deviceLabel || 'Mobile',
            String(req.expiresAt || new Date(Date.now() + 600000).toISOString()),
            req.requestedMode || 'COUNTER',
            Number(req.matchedAccountCount || 1),
            req.candidates ? JSON.stringify(req.candidates) : (req.candidatesJson || null),
            Number(req.balance || 0),
            req.messName || null,
            Number(req.activeDeviceCount || 0),
            req.nfcStatus || 'NO_CARD',
            req.createdAt || null
          ]
        }).catch(() => {});
      }

      const localBindsRes = await db.execute({
        sql: `SELECT id, shortCode, customerId, customerName, phone, deviceLabel, expiresAt, createdAt,
                     requestedMode, matchedAccountCount, candidatesJson, balance, messName, activeDeviceCount, nfcStatus
              FROM KhataDeviceBindRequest WHERE status = 'PENDING' AND expiresAt > ? ORDER BY createdAt DESC LIMIT 10`,
        args: [new Date().toISOString()]
      });
      const localBinds = (localBindsRes.rows || []).map((r) => {
        let candidates = [];
        try { candidates = r.candidatesJson ? JSON.parse(String(r.candidatesJson)) : []; } catch {}
        const activeCount = Number(r.activeDeviceCount || 0);
        return {
          ...r,
          activeDeviceCount: activeCount,
          maxDevices: 3,
          willReplaceOldest: activeCount >= 3,
          candidates
        };
      });
      const bSig = localBinds.map((r) => `${r.id}:${r.shortCode}`).join('|');
      if (bSig !== lastBindBroadcastKey) {
        lastBindBroadcastKey = bSig;
        broadcastBridgeWsEvent({
          type: 'BIND_REQUESTS_SYNC',
          requests: localBinds,
          timestamp: Date.now()
        });
      }
    }

    // 3. Reconcile Customer Freeze Deltas -> Local SQLite -> /ws broadcast
    if (freezeResp?.ok) {
      const fData = await freezeResp.json().catch(() => ({}));
      const rows = Array.isArray(fData?.customers) ? fData.customers : [];
      for (const row of rows) {
        const changed = await applyEdgeFreezeDeltaLocal(db, row);
        const rowTs = Number(row.freeze_updated_ms || 0);
        if (rowTs > lastFreezeWatermarkMs) lastFreezeWatermarkMs = rowTs;
        if (changed) {
          const isFrozen = (row.is_frozen === 1 || Number(row.is_frozen) === 1 || row.is_active === 0);
          broadcastBridgeWsEvent({
            type: 'CUSTOMER_FREEZE_CHANGED',
            customerId: String(row.id),
            customerName: row.name,
            isFrozen,
            is_frozen: isFrozen ? 1 : 0,
            is_active: isFrozen ? 0 : 1,
            freezeReason: row.freeze_reason || null,
            freezeUpdatedMs: rowTs || Date.now()
          });
        }
      }
    }
  } catch (err) {
    edgeHealthy = false;
    lastEdgeError = err?.message || String(err);
  } finally {
    isCycleRunning = false;
  }
}

async function handleIncomingPushBeacon(item) {
  if (!item?.id || !item?.customer?.id) return;
  await ensureLocalCounterAndFreezeTables(db);
  let customerObj = item.customer;
  if (typeof storeEnrichFn === 'function') {
    try {
      const enriched = await storeEnrichFn(customerObj.id);
      if (enriched) {
        customerObj = {
          ...enriched,
          ...customerObj,
          messes: enriched.messes || customerObj.messes,
          hasMessGroup: enriched.hasMessGroup ?? customerObj.hasMessGroup,
          isDual: enriched.isDual ?? customerObj.isDual,
          isMultiMess: enriched.isMultiMess ?? customerObj.isMultiMess,
          messShare: enriched.messShare ?? customerObj.messShare,
          personalBalance: enriched.personalBalance ?? customerObj.personalBalance,
          maxDebtAgeDays: enriched.maxDebtAgeDays ?? customerObj.maxDebtAgeDays,
          agingRisk: enriched.agingRisk ?? customerObj.agingRisk
        };
      }
    } catch {}
  }

  const record = await enqueueLocalCounterBeacon(db, {
    id: item.id,
    customer: customerObj,
    terminalId: item.terminalId || 'T1',
    nowMs: Number(item.timestamp || Date.now()),
    ttlMs: Math.max(10000, Number(item.expiresAtMs || Date.now() + 180000) - Number(item.timestamp || Date.now()))
  });

  const localQueue = await listLocalCounterQueue(db, Date.now());
  lastBeaconBroadcastKey = localQueue.map((q) => `${q.id}:${q.status}`).join('|');

  broadcastBridgeWsEvent({
    type: 'COUNTER_QUEUE_SYNC',
    queue: localQueue,
    bridgeMeta: getBridgeStatus(),
    timestamp: Date.now()
  });

  broadcastBridgeWsEvent({
    type: 'CUSTOMER_AT_COUNTER',
    id: record.id,
    terminalId: record.terminalId || 'T1',
    customer: customerObj,
    timestamp: new Date(record.timestamp).toISOString()
  });
}

function connectEdgeCounterStream() {
  if (storeWsClient && (storeWsClient.readyState === EdgeWsClient.OPEN || storeWsClient.readyState === EdgeWsClient.CONNECTING)) {
    return;
  }
  const wsUrl = `${EDGE_API_URL.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:')}/api/khata/counter-queue/stream`;
  try {
    const ws = new EdgeWsClient(wsUrl, {
      headers: {
        'x-pos-key': POS_AUTH_KEY,
        'x-pos-client': 'store-pos',
        'x-store-id': EDGE_STORE_ID
      }
    });
    storeWsClient = ws;

    ws.on('open', () => {
      storeWsConnected = true;
      edgeHealthy = true;
      lastEdgeSyncAt = Date.now();
      lastEdgeError = null;
      if (storeWsPingTimer) clearInterval(storeWsPingTimer);
      storeWsPingTimer = setInterval(() => {
        if (ws.readyState === EdgeWsClient.OPEN) {
          try { ws.send('PING'); } catch {}
        }
      }, 25000);
      if (storeWsPingTimer.unref) storeWsPingTimer.unref();
    });

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw || ''));
        if (msg?.type === 'COUNTER_BEACON_NEW' && msg?.item) {
          handleIncomingPushBeacon(msg.item).catch((e) => {
            console.warn('⚠️ [CounterBridge] Push beacon handle error:', e?.message);
          });
        }
      } catch {}
    });

    const scheduleReconnect = () => {
      storeWsConnected = false;
      if (storeWsPingTimer) {
        clearInterval(storeWsPingTimer);
        storeWsPingTimer = null;
      }
      if (storeWsReconnectTimer || !bridgeTimer) return;
      storeWsReconnectTimer = setTimeout(() => {
        storeWsReconnectTimer = null;
        if (bridgeTimer) connectEdgeCounterStream();
      }, 4000);
      if (storeWsReconnectTimer.unref) storeWsReconnectTimer.unref();
    };

    ws.on('close', scheduleReconnect);
    ws.on('error', () => {
      storeWsConnected = false;
    });
  } catch {
    storeWsConnected = false;
  }
}

export function startCounterBridge(wss, { enrichCustomer = null, intervalMs = 2500 } = {}) {
  activeWssRef = wss;
  storeEnrichFn = enrichCustomer;
  if (process.env.ENABLE_CLOUD_BRIDGE === 'false' || process.env.DISABLE_EXTERNAL_SYNC === 'true') {
    console.log('ℹ️ [CounterBridge] Disabled (isolated sandbox / ENABLE_CLOUD_BRIDGE=false).');
    return;
  }
  if (bridgeTimer) return;
  console.log('🌉 [CounterBridge] Started Lenovo Cloud-to-LAN Counter & Freeze Bridge (DO Push + Safety Sync).');
  syncCounterBridgeCycle({ enrichCustomer }).catch(() => {});
  bridgeTimer = setInterval(() => {
    syncCounterBridgeCycle({ enrichCustomer }).catch(() => {});
  }, intervalMs);
  if (bridgeTimer.unref) bridgeTimer.unref();
  connectEdgeCounterStream();
}

export function stopCounterBridge() {
  if (bridgeTimer) {
    clearInterval(bridgeTimer);
    bridgeTimer = null;
  }
  if (storeWsReconnectTimer) {
    clearTimeout(storeWsReconnectTimer);
    storeWsReconnectTimer = null;
  }
  if (storeWsPingTimer) {
    clearInterval(storeWsPingTimer);
    storeWsPingTimer = null;
  }
  if (storeWsClient) {
    try { storeWsClient.close(); } catch {}
    storeWsClient = null;
  }
  storeWsConnected = false;
}
