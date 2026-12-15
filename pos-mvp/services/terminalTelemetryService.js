// pos-mvp/services/terminalTelemetryService.js
import crypto from 'crypto';
import { db, tursoCloudClient } from '../db.js';
import { flightRecorder } from './flightRecorder.js';

let localTableEnsured = false;
let cloudTableEnsured = false;

const TABLE_DDL = `
  CREATE TABLE IF NOT EXISTS TerminalActionLog (
    id TEXT PRIMARY KEY,
    tenantId TEXT DEFAULT 'tenant_askar_01',
    storeId TEXT DEFAULT 'store_askar_01',
    terminalId TEXT NOT NULL,
    sessionId TEXT,
    eventType TEXT NOT NULL,
    actionLabel TEXT,
    screen TEXT,
    customerId TEXT,
    customerName TEXT,
    messId TEXT,
    messName TEXT,
    invoiceNo TEXT,
    amount REAL,
    status TEXT DEFAULT 'INFO',
    detailsJson TEXT,
    appVersion TEXT,
    clientTs TEXT NOT NULL,
    serverTs TEXT NOT NULL,
    syncStatus TEXT DEFAULT 'PENDING'
  )
`;

const INDEX_DDLS = [
  `CREATE INDEX IF NOT EXISTS idx_tal_clientTs ON TerminalActionLog(clientTs)`,
  `CREATE INDEX IF NOT EXISTS idx_tal_terminal_ts ON TerminalActionLog(terminalId, clientTs)`,
  `CREATE INDEX IF NOT EXISTS idx_tal_customer_ts ON TerminalActionLog(customerId, clientTs)`,
  `CREATE INDEX IF NOT EXISTS idx_tal_mess_ts ON TerminalActionLog(messId, clientTs)`,
  `CREATE INDEX IF NOT EXISTS idx_tal_event_ts ON TerminalActionLog(eventType, clientTs)`
];

async function ensureTelemetryTable(executor, isCloud = false) {
  if ((isCloud && cloudTableEnsured) || (!isCloud && localTableEnsured)) return;
  await executor.execute(TABLE_DDL);
  for (const idxSql of INDEX_DDLS) {
    await executor.execute(idxSql).catch(() => {});
  }
  if (isCloud) cloudTableEnsured = true;
  else localTableEnsured = true;
}

function normalizeEvent(raw, serverTs) {
  if (!raw || typeof raw !== 'object') return null;
  const eventType = String(raw.eventType || raw.type || '').trim().slice(0, 80);
  if (!eventType) return null;

  const terminalId = String(raw.terminalId || 'T1').trim().slice(0, 32) || 'T1';
  const clientTs = String(raw.clientTs || raw.timestamp || serverTs).slice(0, 48);
  const id = String(raw.id || `tal_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`).slice(0, 96);
  const detailsJson = raw.detailsJson
    ? String(raw.detailsJson).slice(0, 4000)
    : (raw.details ? JSON.stringify(raw.details).slice(0, 4000) : null);

  const amountVal = raw.amount !== undefined && raw.amount !== null && !Number.isNaN(Number(raw.amount))
    ? Number(Number(raw.amount).toFixed(3))
    : null;

  return {
    id,
    tenantId: String(raw.tenantId || 'tenant_askar_01').slice(0, 64),
    storeId: String(raw.storeId || 'store_askar_01').slice(0, 64),
    terminalId,
    sessionId: raw.sessionId ? String(raw.sessionId).slice(0, 64) : null,
    eventType,
    actionLabel: raw.actionLabel ? String(raw.actionLabel).slice(0, 240) : null,
    screen: raw.screen ? String(raw.screen).slice(0, 80) : null,
    customerId: raw.customerId ? String(raw.customerId).slice(0, 80) : null,
    customerName: raw.customerName ? String(raw.customerName).slice(0, 120) : null,
    messId: raw.messId ? String(raw.messId).slice(0, 80) : null,
    messName: raw.messName ? String(raw.messName).slice(0, 120) : null,
    invoiceNo: raw.invoiceNo ? String(raw.invoiceNo).slice(0, 80) : null,
    amount: amountVal,
    status: String(raw.status || 'INFO').toUpperCase().slice(0, 24),
    detailsJson,
    appVersion: raw.appVersion ? String(raw.appVersion).slice(0, 32) : null,
    clientTs,
    serverTs
  };
}

/**
 * Persist terminal UI clicks, NFC taps, checkout attempts, blocks, and sync failures
 * durably to local SQLite and asynchronously mirror them to Turso Cloud.
 */
export async function recordTerminalActions(rawEvents = []) {
  const list = Array.isArray(rawEvents) ? rawEvents : [rawEvents];
  const serverTs = new Date().toISOString();
  const normalized = list.map((e) => normalizeEvent(e, serverTs)).filter(Boolean);
  if (normalized.length === 0) {
    return { success: true, stored: 0 };
  }

  await ensureTelemetryTable(db, false);

  const insertSql = `
    INSERT INTO TerminalActionLog (
      id, tenantId, storeId, terminalId, sessionId, eventType, actionLabel,
      screen, customerId, customerName, messId, messName, invoiceNo, amount,
      status, detailsJson, appVersion, clientTs, serverTs, syncStatus
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO NOTHING
  `;

  const localStmts = normalized.map((ev) => ({
    sql: insertSql,
    args: [
      ev.id, ev.tenantId, ev.storeId, ev.terminalId, ev.sessionId, ev.eventType, ev.actionLabel,
      ev.screen, ev.customerId, ev.customerName, ev.messId, ev.messName, ev.invoiceNo, ev.amount,
      ev.status, ev.detailsJson, ev.appVersion, ev.clientTs, ev.serverTs, 'PENDING'
    ]
  }));

  await db.batch(localStmts, 'write');

  // Mirror high-signal terminal events into in-memory flight recorder too
  for (const ev of normalized) {
    if (ev.eventType !== 'UI_CLICK' || ev.status === 'ERROR' || ev.status === 'BLOCKED') {
      flightRecorder.recordEvent({
        type: `TERM_${ev.eventType}`,
        category: ev.status === 'ERROR' ? 'ERROR' : 'SYNC',
        level: ev.status === 'ERROR' ? 'WARN' : 'INFO',
        correlationId: ev.id,
        details: {
          terminalId: ev.terminalId,
          actionLabel: ev.actionLabel,
          customerName: ev.customerName,
          messId: ev.messId,
          invoiceNo: ev.invoiceNo,
          amount: ev.amount,
          status: ev.status
        }
      });
    }
  }

  // Non-blocking background mirror to Turso Cloud
  if (tursoCloudClient) {
    void (async () => {
      try {
        await ensureTelemetryTable(tursoCloudClient, true);
        const cloudStmts = normalized.map((ev) => ({
          sql: insertSql,
          args: [
            ev.id, ev.tenantId, ev.storeId, ev.terminalId, ev.sessionId, ev.eventType, ev.actionLabel,
            ev.screen, ev.customerId, ev.customerName, ev.messId, ev.messName, ev.invoiceNo, ev.amount,
            ev.status, ev.detailsJson, ev.appVersion, ev.clientTs, ev.serverTs, 'SYNCED'
          ]
        }));
        await tursoCloudClient.batch(cloudStmts, 'write');
        const idPlaceholders = normalized.map(() => '?').join(',');
        await db.execute({
          sql: `UPDATE TerminalActionLog SET syncStatus = 'SYNCED' WHERE id IN (${idPlaceholders})`,
          args: normalized.map((ev) => ev.id)
        });
      } catch (err) {
        console.warn('⚠️ [TerminalTelemetry] Turso cloud mirror deferred:', err?.message);
      }
    })();
  }

  return { success: true, stored: normalized.length };
}

/**
 * Query persisted terminal clicks and cashier actions with optional filters.
 */
export async function queryTerminalActions(filters = {}) {
  await ensureTelemetryTable(db, false);

  const conditions = [];
  const args = [];
  if (filters.terminalId) {
    conditions.push(`terminalId = ?`);
    args.push(String(filters.terminalId).trim());
  }
  if (filters.customerId) {
    conditions.push(`customerId = ?`);
    args.push(String(filters.customerId).trim());
  }
  if (filters.messId) {
    conditions.push(`messId = ?`);
    args.push(String(filters.messId).trim());
  }
  if (filters.eventType) {
    conditions.push(`eventType = ?`);
    args.push(String(filters.eventType).trim());
  }
  if (filters.status) {
    conditions.push(`status = ?`);
    args.push(String(filters.status).trim().toUpperCase());
  }
  if (filters.from) {
    conditions.push(`clientTs >= ?`);
    args.push(String(filters.from).trim());
  }
  if (filters.to) {
    conditions.push(`clientTs <= ?`);
    args.push(String(filters.to).trim());
  }
  if (filters.q) {
    const q = `%${String(filters.q).trim()}%`;
    conditions.push(`(COALESCE(actionLabel, '') LIKE ? OR COALESCE(customerName, '') LIKE ? OR COALESCE(messName, '') LIKE ? OR COALESCE(invoiceNo, '') LIKE ? OR COALESCE(detailsJson, '') LIKE ?)`);
    args.push(q, q, q, q, q);
  }

  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const limit = Math.min(Math.max(parseInt(filters.limit || '100', 10) || 100, 1), 500);

  const res = await db.execute({
    sql: `SELECT * FROM TerminalActionLog ${whereSql} ORDER BY clientTs DESC, serverTs DESC LIMIT ?`,
    args: [...args, limit]
  });

  return res.rows || [];
}
