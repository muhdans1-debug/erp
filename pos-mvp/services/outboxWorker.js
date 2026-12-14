import crypto from 'crypto';
import { db } from '../db.js';
import { sendWhatsAppInteractiveButtons } from './whatsappService.js';
import { broadcastTransactionEvent, deliverPushEventFromOutbox } from './pushNotificationService.js';
import { getCloudSyncBackoffStatus } from './cloudSync.js';

let jobTableEnsured = false;
let isDraining = false;
let workerTimer = null;

const MAX_ATTEMPTS = 5;
const RETRY_BACKOFF_SEC = [2, 5, 15, 45, 120];
const DEFAULT_OFFLINE_DEFER_SEC = 120;
const DEFAULT_STALE_TTL_HOURS = Math.max(1, Number(process.env.OUTBOX_STALE_TTL_HOURS || 6));

const TRANSIENT_NETWORK_PATTERN =
  /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE|UND_ERR|FETCH_FAILED|CIRCUIT_OPEN|fetch failed|network|socket hang up|timed out|timeout|offline|502|503|504/i;

/**
 * Classify connectivity/outage failures separately from permanent payload errors
 * so offline periods do not exhaust MAX_ATTEMPTS retries.
 */
export function isTransientOfflineError(err) {
  if (!err) return false;
  const code = String(err.code || err?.cause?.code || '');
  const msg = String(err.message || err || '');
  return TRANSIENT_NETWORK_PATTERN.test(`${code} ${msg}`);
}

function isJobStale(createdAt, staleTtlHours, nowMs = Date.now()) {
  if (!createdAt) return false;
  const raw = String(createdAt).trim();
  // SQLite datetime('now') stores UTC as 'YYYY-MM-DD HH:MM:SS' without timezone suffix
  const normalized = raw.includes('T') || raw.endsWith('Z') ? raw : `${raw.replace(' ', 'T')}Z`;
  const createdMs = Date.parse(normalized);
  if (Number.isNaN(createdMs)) return false;
  return nowMs - createdMs > staleTtlHours * 3600 * 1000;
}

export async function ensureAsyncJobQueueTable() {
  if (jobTableEnsured) return;
  try {
    await db.execute(`
      CREATE TABLE IF NOT EXISTS AsyncJobQueue (
        id TEXT PRIMARY KEY,
        topic TEXT NOT NULL,
        entityId TEXT,
        payload TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING',
        attempts INTEGER NOT NULL DEFAULT 0,
        lastError TEXT,
        nextRunAt TEXT NOT NULL DEFAULT (datetime('now')),
        createdAt TEXT NOT NULL DEFAULT (datetime('now')),
        processedAt TEXT
      )
    `);
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_async_job_pending ON AsyncJobQueue(status, nextRunAt);`);
    jobTableEnsured = true;
  } catch (err) {
    console.warn('⚠️ [AsyncJobQueue] Table init notice:', err?.message || err);
  }
}

async function processJob(job) {
  const payload = JSON.parse(job.payload || '{}');

  if (job.topic === 'SALE_PUSH_NOTICE') {
    let custName = payload.customerName || null;
    if (!custName && payload.customerId) {
      try {
        const cRes = await db.execute({
          sql: 'SELECT name FROM Customer WHERE id = ? LIMIT 1',
          args: [payload.customerId]
        });
        if (cRes.rows && cRes.rows.length > 0) {
          custName = cRes.rows[0].name;
        }
      } catch {}
    }

    if (payload.customerId && Number(payload.total || 0) > 0) {
      await broadcastTransactionEvent({
        txType: 'SALE',
        title: custName ? `Layali Supermarket • Purchase Notice` : `Sale Completed • Inv #${payload.invoiceNo || 'N/A'}`,
        message: `${custName ? `${custName}: ` : ''}Purchased ${payload.itemCount || 1} items (${Number(payload.total).toFixed(3)} BHD) via ${payload.paymentType || 'CASH'}. Inv #${payload.invoiceNo}`,
        amount: payload.total,
        formattedAmount: `${Number(payload.total).toFixed(3)} BHD`,
        invoiceNo: payload.invoiceNo,
        reference: payload.invoiceNo,
        paymentMethod: payload.paymentType || 'CASH',
        customerId: payload.customerId,
        customerName: custName,
        metadata: {
          saleId: payload.saleId,
          customerId: payload.customerId,
          itemCount: payload.itemCount || 0
        }
      });
    }
    return;
  }

  if (job.topic === 'CUSTOMER_PUSH_EVENT') {
    await deliverPushEventFromOutbox(payload);
    return;
  }

  if (job.topic === 'WHATSAPP_INTERACTIVE') {
    const res = await sendWhatsAppInteractiveButtons(
      payload.toPhone,
      payload.bodyText,
      payload.buttons || []
    );
    if (!res?.success) {
      throw new Error(res?.error || 'WhatsApp interactive button delivery failed');
    }
    return;
  }
}

export async function drainAsyncJobQueue(options = {}) {
  if (isDraining) return 0;
  isDraining = true;
  let processed = 0;

  const processor = typeof options.processor === 'function' ? options.processor : processJob;
  const staleTtlHours = Number(options.staleTtlHours ?? DEFAULT_STALE_TTL_HOURS);
  const offlineDeferSec = Math.max(5, Number(options.offlineDeferSec ?? DEFAULT_OFFLINE_DEFER_SEC));
  const checkOffline =
    typeof options.isCloudOffline === 'function'
      ? options.isCloudOffline
      : () => Boolean(getCloudSyncBackoffStatus()?.isCircuitOpen);

  try {
    await ensureAsyncJobQueueTable();

    // If cloud/WAN circuit breaker is open, expire stale jobs quietly and skip outbound sends cleanly
    if (checkOffline()) {
      await db.execute({
        sql: `UPDATE AsyncJobQueue
              SET status = 'EXPIRED_STALE',
                  lastError = ?
              WHERE status = 'PENDING'
                AND datetime(createdAt) <= datetime('now', '-' || ? || ' hours')`,
        args: [`Deferred job exceeded ${staleTtlHours}h freshness window while offline`, staleTtlHours]
      }).catch(() => {});
      return 0;
    }

    const res = await db.execute({
      sql: `SELECT * FROM AsyncJobQueue
            WHERE status = 'PENDING' AND nextRunAt <= datetime('now')
            ORDER BY createdAt ASC
            LIMIT 20`,
      args: []
    });

    for (const job of res.rows || []) {
      try {
        await processor(job);
        await db.execute({
          sql: `UPDATE AsyncJobQueue SET status = 'PROCESSED', processedAt = datetime('now'), lastError = NULL WHERE id = ?`,
          args: [job.id]
        });
        processed++;
      } catch (err) {
        const errText = String(err?.message || err).slice(0, 400);

        if (isTransientOfflineError(err)) {
          if (isJobStale(job.createdAt, staleTtlHours)) {
            await db.execute({
              sql: `UPDATE AsyncJobQueue SET status = 'EXPIRED_STALE', lastError = ? WHERE id = ?`,
              args: [`Deferred job exceeded ${staleTtlHours}h freshness window: ${errText}`.slice(0, 400), job.id]
            });
            continue;
          }
          // Preserve attempts count during internet outages; defer cleanly and stop draining this tick
          await db.execute({
            sql: `UPDATE AsyncJobQueue SET lastError = ?, nextRunAt = datetime('now', '+' || ? || ' seconds') WHERE id = ?`,
            args: [errText, offlineDeferSec, job.id]
          });
          break;
        }

        const nextAttempt = Number(job.attempts || 0) + 1;
        if (nextAttempt >= MAX_ATTEMPTS) {
          await db.execute({
            sql: `UPDATE AsyncJobQueue SET status = 'FAILED', attempts = ?, lastError = ? WHERE id = ?`,
            args: [nextAttempt, errText, job.id]
          });
        } else {
          const delaySec = RETRY_BACKOFF_SEC[Math.min(nextAttempt - 1, RETRY_BACKOFF_SEC.length - 1)];
          await db.execute({
            sql: `UPDATE AsyncJobQueue SET attempts = ?, lastError = ?, nextRunAt = datetime('now', '+' || ? || ' seconds') WHERE id = ?`,
            args: [nextAttempt, errText, delaySec, job.id]
          });
        }
      }
    }
  } catch (err) {
    console.warn('⚠️ [AsyncJobQueue] Drain notice:', err?.message || err);
  } finally {
    isDraining = false;
  }

  return processed;
}

export async function enqueueAsyncJob(topic, entityId, payload) {
  await ensureAsyncJobQueueTable();
  const id = `job_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  await db.execute({
    sql: `INSERT INTO AsyncJobQueue (id, topic, entityId, payload, status, createdAt, nextRunAt)
          VALUES (?, ?, ?, ?, 'PENDING', datetime('now'), datetime('now'))`,
    args: [id, topic, entityId || null, JSON.stringify(payload || {})]
  });
  kickAsyncJobWorker();
  return id;
}

export function kickAsyncJobWorker() {
  setImmediate(() => {
    drainAsyncJobQueue().catch(() => {});
  });
}

export function startAsyncJobWorker() {
  if (workerTimer) return workerTimer;
  ensureAsyncJobQueueTable().catch(() => {});
  workerTimer = setInterval(() => {
    drainAsyncJobQueue().catch(() => {});
  }, 3000);
  console.log('✅ Non-Blocking AsyncJobQueue Worker Started (3s drain loop)');
  return workerTimer;
}
