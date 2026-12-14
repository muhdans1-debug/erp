import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ensureAsyncJobQueueTable,
  enqueueAsyncJob,
  drainAsyncJobQueue,
  isTransientOfflineError
} from '../../services/outboxWorker.js';
import { db } from '../../db.js';

test('isTransientOfflineError distinguishes network errors from permanent validation errors', () => {
  assert.equal(isTransientOfflineError(new Error('fetch failed: ENOTFOUND graph.facebook.com')), true);
  assert.equal(isTransientOfflineError(Object.assign(new Error('connect failed'), { code: 'ETIMEDOUT' })), true);
  assert.equal(isTransientOfflineError(new Error('Invalid recipient phone format')), false);
});

test('AsyncJobQueue enqueues and drains non-blocking jobs safely', async () => {
  await ensureAsyncJobQueueTable();
  const jobId = await enqueueAsyncJob('SALE_PUSH_NOTICE', 'test_sale_queue_1', {
    saleId: 'test_sale_queue_1',
    invoiceNo: 'INV-T2-999999',
    total: 0,
    customerId: null
  });
  assert.ok(jobId.startsWith('job_'));

  const processed = await drainAsyncJobQueue({ isCloudOffline: () => false });
  assert.ok(processed >= 1);

  const checkRes = await db.execute({
    sql: `SELECT status FROM AsyncJobQueue WHERE id = ?`,
    args: [jobId]
  });
  assert.equal(checkRes.rows?.[0]?.status, 'PROCESSED');

  await db.execute({
    sql: `DELETE FROM AsyncJobQueue WHERE id = ?`,
    args: [jobId]
  });
});

test('AsyncJobQueue defers transient offline failures without consuming attempts and expires stale jobs', async () => {
  await ensureAsyncJobQueueTable();
  const idFresh = `test_defer_${Date.now()}_a`;
  const idSibling = `test_defer_${Date.now()}_b`;
  const idStale = `test_stale_${Date.now()}_c`;
  const idPerm = `test_perm_${Date.now()}_d`;

  try {
    // Freeze any pre-existing test rows temporarily out of the way by targeting only our synthetic batch
    await db.execute({
      sql: `INSERT INTO AsyncJobQueue (id, topic, entityId, payload, status, attempts, createdAt, nextRunAt)
            VALUES
              (?, 'SALE_PUSH_NOTICE', 'e1', '{}', 'PENDING', 0, datetime('now', '-5 minutes'), datetime('now', '-5 minutes')),
              (?, 'SALE_PUSH_NOTICE', 'e2', '{}', 'PENDING', 0, datetime('now', '-1 minute'), datetime('now', '-1 minute'))`,
      args: [idFresh, idSibling]
    });

    let calls = 0;
    const processed = await drainAsyncJobQueue({
      isCloudOffline: () => false,
      staleTtlHours: 6,
      offlineDeferSec: 120,
      processor: async (job) => {
        calls++;
        throw Object.assign(new Error(`fetch failed on ${job.id}`), { code: 'ENOTFOUND' });
      }
    });

    assert.equal(processed, 0);
    assert.equal(calls, 1, 'should break out of batch on first transient offline failure');

    const freshRes = await db.execute({
      sql: `SELECT status, attempts, nextRunAt > datetime('now') AS deferred FROM AsyncJobQueue WHERE id = ?`,
      args: [idFresh]
    });
    assert.equal(freshRes.rows?.[0]?.status, 'PENDING');
    assert.equal(Number(freshRes.rows?.[0]?.attempts), 0);
    assert.equal(Number(freshRes.rows?.[0]?.deferred), 1);

    // Offline circuit breaker open expires >6h stale jobs quietly without firing processor
    await db.execute({
      sql: `INSERT INTO AsyncJobQueue (id, topic, entityId, payload, status, attempts, createdAt, nextRunAt)
            VALUES (?, 'SALE_PUSH_NOTICE', 'e3', '{}', 'PENDING', 0, datetime('now', '-8 hours'), datetime('now'))`,
      args: [idStale]
    });

    const offlineProcessed = await drainAsyncJobQueue({
      isCloudOffline: () => true,
      staleTtlHours: 6,
      processor: async () => {
        throw new Error('should not execute while offline');
      }
    });
    assert.equal(offlineProcessed, 0);

    const staleRes = await db.execute({
      sql: `SELECT status FROM AsyncJobQueue WHERE id = ?`,
      args: [idStale]
    });
    assert.equal(staleRes.rows?.[0]?.status, 'EXPIRED_STALE');

    // Non-transient permanent failure at attempts=4 still transitions to FAILED
    await db.execute({
      sql: `UPDATE AsyncJobQueue SET nextRunAt = datetime('now', '+10 minutes') WHERE id IN (?, ?)`,
      args: [idFresh, idSibling]
    });
    await db.execute({
      sql: `INSERT INTO AsyncJobQueue (id, topic, entityId, payload, status, attempts, createdAt, nextRunAt)
            VALUES (?, 'SALE_PUSH_NOTICE', 'e4', '{}', 'PENDING', 4, datetime('now'), datetime('now', '-1 minute'))`,
      args: [idPerm]
    });

    await drainAsyncJobQueue({
      isCloudOffline: () => false,
      processor: async () => {
        throw new Error('Bad WhatsApp template parameter');
      }
    });
    const permRes = await db.execute({
      sql: `SELECT status, attempts FROM AsyncJobQueue WHERE id = ?`,
      args: [idPerm]
    });
    assert.equal(permRes.rows?.[0]?.status, 'FAILED');
    assert.equal(Number(permRes.rows?.[0]?.attempts), 5);
  } finally {
    await db.execute({
      sql: `DELETE FROM AsyncJobQueue WHERE id IN (?, ?, ?, ?)`,
      args: [idFresh, idSibling, idStale, idPerm]
    });
  }
});
