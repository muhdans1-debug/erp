/**
 * Persistent Bi-Directional Real-Time Control Plane Uplink (POS Master -> Cloudflare ControlStreamHub DO)
 * - Streams live SALE_TICK, DRAWER_POP, SIEM_EVENT, and 5s HARDWARE_DELTA telemetry at <50ms
 * - Receives Ed25519-signed remote commands instantly without 30s polling delay
 * - Never blocks cashier checkout fast-path (bounded 500-item dropOldest RAM ring buffer)
 */
import WebSocket from 'ws';
import { db } from '../db.js';
import { verifyAndExecuteControlCommand } from './controlCommandExecutor.js';
import {
  collectNodeTelemetrySnapshot,
  getControlTerminalId,
  registerRealtimeSiemSink
} from './controlTelemetryShipper.js';

const CONTROL_PLANE_URL = (
  process.env.CONTROL_PLANE_URL || 'https://askar-control-api.layali-askar-pos.workers.dev'
).replace(/\/$/, '');

const MAX_QUEUE_SIZE = 500;
const BATCH_FLUSH_MS = 250;
const HARDWARE_DELTA_MS = 5000;
const KEEPALIVE_PING_MS = 25000;
const PERSIST_EVERY_N_TICKS = 60; // 60 * 5s = 5 minutes

const ringQueue = [];
let wsClient = null;
let started = false;
let connectAttempt = 0;
let reconnectTimer = null;
let flushTimer = null;
let hardwareTimer = null;
let pingTimer = null;
let hardwareTickCount = 0;
let hardwareSampling = false;
let missingKeyLogged = false;

let todayStats = {
  dateKey: getBahrainDateKey(),
  billsCount: 0,
  salesBhd: 0,
  lastInvoiceNo: '',
  lastSaleAt: ''
};

function getBahrainDateKey() {
  return new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10);
}

function syncBahrainDateRollover() {
  const curKey = getBahrainDateKey();
  if (todayStats.dateKey !== curKey) {
    todayStats = {
      dateKey: curKey,
      billsCount: 0,
      salesBhd: 0,
      lastInvoiceNo: '',
      lastSaleAt: ''
    };
  }
}

async function refreshTodaySalesStatsFromDb() {
  try {
    syncBahrainDateRollover();
    const res = await db.execute(
      `SELECT
         COUNT(*) as cnt,
         ROUND(COALESCE(SUM(total), 0), 3) as totalBhd
       FROM Sale
       WHERE COALESCE(status, 'COMPLETED') != 'VOIDED'
         AND datetime(createdAt, '+3 hours') >= date(datetime('now', '+3 hours'))`
    );
    const lastRes = await db.execute(
      `SELECT invoiceNo, createdAt
       FROM Sale
       WHERE COALESCE(status, 'COMPLETED') != 'VOIDED'
         AND datetime(createdAt, '+3 hours') >= date(datetime('now', '+3 hours'))
       ORDER BY createdAt DESC
       LIMIT 1`
    );
    todayStats.billsCount = Number(res.rows?.[0]?.cnt || 0);
    todayStats.salesBhd = Number(Number(res.rows?.[0]?.totalBhd || 0).toFixed(3));
    if (lastRes.rows?.[0]) {
      todayStats.lastInvoiceNo = String(lastRes.rows[0].invoiceNo || '');
      todayStats.lastSaleAt = String(lastRes.rows[0].createdAt || '');
    }
  } catch {
    // Non-fatal: incremental tracking continues
  }
}

function enqueueFrame(frame) {
  try {
    if (ringQueue.length >= MAX_QUEUE_SIZE) {
      ringQueue.shift(); // Drop oldest to preserve bounded RAM
    }
    ringQueue.push({
      ...frame,
      timestamp: frame.timestamp || new Date().toISOString()
    });
    if (ringQueue.length >= 20) {
      flushQueue();
    }
  } catch {
    // Never throw into POS routes
  }
}

function flushQueue() {
  if (!wsClient || wsClient.readyState !== WebSocket.OPEN || ringQueue.length === 0) {
    return;
  }
  const batch = ringQueue.splice(0, 40);
  try {
    wsClient.send(JSON.stringify(batch.length === 1 ? batch[0] : { batch }));
  } catch {
    // Re-queue tail safely without exceeding capacity
    for (let i = batch.length - 1; i >= 0; i--) {
      if (ringQueue.length < MAX_QUEUE_SIZE) {
        ringQueue.unshift(batch[i]);
      }
    }
  }
}

export function isControlRealtimeConnected() {
  return Boolean(wsClient && wsClient.readyState === WebSocket.OPEN);
}

export function notifyRealtimeSale({
  saleId = '',
  invoiceNo = '',
  amount = 0,
  paymentType = 'CASH',
  customerId = null,
  itemCount = 0,
  cashierName = ''
} = {}) {
  try {
    syncBahrainDateRollover();
    const numericAmount = Number(Number(amount || 0).toFixed(3));
    todayStats.billsCount += 1;
    todayStats.salesBhd = Number((todayStats.salesBhd + numericAmount).toFixed(3));
    if (invoiceNo) todayStats.lastInvoiceNo = String(invoiceNo);
    todayStats.lastSaleAt = new Date().toISOString();

    enqueueFrame({
      type: 'SALE_TICK',
      data: {
        saleId: String(saleId || ''),
        invoiceNo: String(invoiceNo || ''),
        amount: numericAmount,
        paymentType: String(paymentType || 'CASH'),
        customerId: customerId ? String(customerId) : null,
        itemCount: Number(itemCount || 0),
        cashierName: String(cashierName || ''),
        todayBillsCount: todayStats.billsCount,
        todaySalesBhd: todayStats.salesBhd,
        todayDateKey: todayStats.dateKey
      }
    });
  } catch {
    // Strictly non-blocking
  }
}

export function notifyRealtimeDrawerPop({
  cashierId = 'CASHIER_01',
  cashierName = 'Cashier',
  terminalId = getControlTerminalId(),
  reason = 'NO_SALE_POP',
  authorizedBy = 'MANAGER'
} = {}) {
  try {
    enqueueFrame({
      type: 'DRAWER_POP',
      summary: `${cashierName || cashierId} popped cash drawer (${reason}) on ${terminalId}`,
      data: {
        cashierId: String(cashierId),
        cashierName: String(cashierName),
        terminalId: String(terminalId),
        reason: String(reason),
        authorizedBy: String(authorizedBy)
      }
    });
  } catch {
    // Strictly non-blocking
  }
}

export function enqueueRealtimeSiem({ eventType, severity = 'MEDIUM', actor = 'pos', summary = '', details = {} } = {}) {
  if (!isControlRealtimeConnected()) {
    return false;
  }
  enqueueFrame({
    type: 'SIEM_EVENT',
    eventType: String(eventType || 'SECURITY_EVENT'),
    severity: String(severity || 'MEDIUM'),
    actor: String(actor || getControlTerminalId()),
    summary: String(summary || ''),
    details: details || {}
  });
  return true;
}

async function emitHardwareDelta() {
  if (hardwareSampling || !isControlRealtimeConnected()) return;
  hardwareSampling = true;
  try {
    hardwareTickCount += 1;
    if (hardwareTickCount % PERSIST_EVERY_N_TICKS === 1) {
      await refreshTodaySalesStatsFromDb();
    } else {
      syncBahrainDateRollover();
    }
    const snap = await collectNodeTelemetrySnapshot({
      includeShrinkage: hardwareTickCount % 12 === 1
    });
    const persistDb =
      hardwareTickCount % PERSIST_EVERY_N_TICKS === 0 || Number(snap.walSizeKb || 0) > 15360;

    enqueueFrame({
      type: 'HARDWARE_DELTA',
      persistDb,
      summary: `Lag ${snap.eventLoopLagMs}ms • WAL ${snap.walSizeKb}KB • Outbox ${snap.outboxPending}`,
      data: {
        ...snap,
        todayBillsCount: todayStats.billsCount,
        todaySalesBhd: todayStats.salesBhd,
        todayDateKey: todayStats.dateKey,
        lastInvoiceNo: todayStats.lastInvoiceNo,
        lastSaleAt: todayStats.lastSaleAt
      }
    });
  } catch {
    // Non-fatal
  } finally {
    hardwareSampling = false;
  }
}

async function handleServerFrame(raw) {
  let msg;
  try {
    msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
  } catch {
    return;
  }
  if (!msg || msg.type !== 'SIGNED_COMMAND' || !msg.command) {
    return;
  }

  const cmd = msg.command;
  const { status, result } = await verifyAndExecuteControlCommand(cmd);

  if (isControlRealtimeConnected()) {
    try {
      wsClient.send(
        JSON.stringify({
          type: 'COMMAND_ACK',
          commandId: cmd.id,
          commandType: cmd.commandType,
          status,
          result,
          timestamp: new Date().toISOString()
        })
      );
      return;
    } catch {
      // Fall through to HTTP ACK fallback
    }
  }

  const ingestKey = (process.env.CONTROL_INGEST_KEY || '').trim();
  if (ingestKey && cmd.id) {
    await fetch(`${CONTROL_PLANE_URL}/ingest/commands/${encodeURIComponent(cmd.id)}/ack`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-telemetry-ingest-key': ingestKey
      },
      body: JSON.stringify({ status, result }),
      signal: AbortSignal.timeout(4500)
    }).catch(() => {});
  }
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const baseMs = Math.min(60000, 1000 * Math.pow(2, Math.min(connectAttempt, 6)));
  const jitterMs = Math.round(Math.random() * baseMs * 0.5 + baseMs * 0.5);
  connectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWebSocket();
  }, jitterMs);
}

function connectWebSocket() {
  const ingestKey = (process.env.CONTROL_INGEST_KEY || '').trim();
  if (!ingestKey) {
    if (!missingKeyLogged) {
      missingKeyLogged = true;
      console.log('ℹ️ [ControlUplink] CONTROL_INGEST_KEY missing; persistent WS uplink dormant.');
    }
    return;
  }

  if (wsClient && (wsClient.readyState === WebSocket.OPEN || wsClient.readyState === WebSocket.CONNECTING)) {
    return;
  }

  const wsOrigin = CONTROL_PLANE_URL.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
  const terminalId = encodeURIComponent(getControlTerminalId());
  const url = `${wsOrigin}/ingest/stream?terminalId=${terminalId}`;

  try {
    const ws = new WebSocket(url, {
      headers: {
        'x-telemetry-ingest-key': ingestKey
      },
      handshakeTimeout: 8000
    });
    wsClient = ws;

    ws.on('open', () => {
      connectAttempt = 0;
      console.log(`📡 [ControlUplink] Persistent <50ms WS active -> ${wsOrigin}/ingest/stream (${getControlTerminalId()})`);
      emitHardwareDelta().catch(() => {});
      flushQueue();
    });

    ws.on('message', (data) => {
      handleServerFrame(data).catch(() => {});
    });

    ws.on('close', () => {
      if (wsClient === ws) wsClient = null;
      scheduleReconnect();
    });

    ws.on('error', () => {
      try {
        ws.terminate();
      } catch {}
    });
  } catch {
    scheduleReconnect();
  }
}

export function startControlRealtimeUplink() {
  if (started) return;
  started = true;

  registerRealtimeSiemSink(enqueueRealtimeSiem);
  refreshTodaySalesStatsFromDb().catch(() => {});

  setTimeout(() => {
    connectWebSocket();
  }, 1500);

  flushTimer = setInterval(flushQueue, BATCH_FLUSH_MS);
  hardwareTimer = setInterval(() => {
    emitHardwareDelta().catch(() => {});
  }, HARDWARE_DELTA_MS);
  pingTimer = setInterval(() => {
    if (isControlRealtimeConnected()) {
      try {
        wsClient.send(JSON.stringify({ type: 'PING', timestamp: new Date().toISOString() }));
      } catch {}
    }
  }, KEEPALIVE_PING_MS);
}
