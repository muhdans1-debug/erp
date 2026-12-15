import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createClient } from '@libsql/client';
import {
  enqueueCounterBeaconEdge,
  listPendingCounterQueueEdge,
  updateCounterBeaconStateEdge,
  setCustomerFreezeStateEdge
} from '../../../askar-edge-api/src/services/counterAndFreeze.ts';
import {
  enqueueLocalCounterBeacon,
  listLocalCounterQueue,
  updateLocalCounterBeaconState,
  applyEdgeFreezeDeltaLocal
} from '../../services/counterBridge.js';

async function createCustomerTable(client) {
  await client.execute(`
    CREATE TABLE IF NOT EXISTS Customer (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      phone TEXT,
      is_active INTEGER DEFAULT 1,
      isActive INTEGER DEFAULT 1,
      is_frozen INTEGER NOT NULL DEFAULT 0,
      freeze_reason TEXT,
      frozen_at TEXT,
      freeze_updated_ms INTEGER NOT NULL DEFAULT 0,
      updatedAt TEXT
    )
  `);
}

test('CounterBeaconQueue preserves concurrent customers, dedups 15s double-taps, and prevents DELIVERED downgrading LINKED', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'askar-cntq-'));
  const edgeDb = createClient({ url: `file:${path.join(tmpDir, 'edge.db').replace(/\\/g, '/')}` });
  const localDb = createClient({ url: `file:${path.join(tmpDir, 'local.db').replace(/\\/g, '/')}` });

  try {
    await createCustomerTable(edgeDb);
    await createCustomerTable(localDb);

    const now = Date.now();
    const b1 = await enqueueCounterBeaconEdge(edgeDb, {
      customer: { id: 'cust_a', name: 'Ali' },
      terminalId: 'T1',
      nowMs: now
    });
    // Rapid double tap within 15s reuses same beacon ID
    const b1Repeat = await enqueueCounterBeaconEdge(edgeDb, {
      customer: { id: 'cust_a', name: 'Ali' },
      terminalId: 'T1',
      nowMs: now + 3000
    });
    assert.equal(b1Repeat.id, b1.id);

    // Second customer standing behind Ali must stack cleanly (never overwrite Ali)
    const b2 = await enqueueCounterBeaconEdge(edgeDb, {
      customer: { id: 'cust_b', name: 'Hassan' },
      terminalId: 'T1',
      nowMs: now + 4000
    });
    assert.notEqual(b2.id, b1.id);

    const edgePending = await listPendingCounterQueueEdge(edgeDb, now + 5000);
    assert.equal(edgePending.length, 2);

    // Pull into local Lenovo SQLite queue
    for (const item of edgePending) {
      await enqueueLocalCounterBeacon(localDb, {
        id: item.id,
        customer: item.customer,
        terminalId: item.terminalId,
        nowMs: item.timestamp,
        ttlMs: item.expiresAtMs - item.timestamp
      });
    }
    const localPending = await listLocalCounterQueue(localDb, now + 5000);
    assert.equal(localPending.length, 2);

    // Phase 1 DELIVERED -> Phase 2 LINKED -> redundant DELIVERED must not overwrite LINKED
    await updateLocalCounterBeaconState(localDb, { id: b1.id, status: 'DELIVERED', terminalId: 'T1' });
    await updateLocalCounterBeaconState(localDb, { id: b1.id, status: 'LINKED', terminalId: 'T1' });
    await updateLocalCounterBeaconState(localDb, { id: b1.id, status: 'DELIVERED', terminalId: 'T1' });

    const remainingLocal = await listLocalCounterQueue(localDb, now + 6000);
    assert.equal(remainingLocal.length, 1);
    assert.equal(remainingLocal[0].customerId, 'cust_b');
  } finally {
    await Promise.resolve(edgeDb.close?.()).catch(() => {});
    await Promise.resolve(localDb.close?.()).catch(() => {});
    await new Promise((r) => setTimeout(r, 50));
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
  }
});

test('Bidirectional Card Freeze writes SecurityAuditLog, enforces LWW timestamps, and syncs Edge -> Local SQLite', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'askar-frz-'));
  const edgeDb = createClient({ url: `file:${path.join(tmpDir, 'edge.db').replace(/\\/g, '/')}` });
  const localDb = createClient({ url: `file:${path.join(tmpDir, 'local.db').replace(/\\/g, '/')}` });

  try {
    await createCustomerTable(edgeDb);
    await createCustomerTable(localDb);

    await edgeDb.execute({
      sql: `INSERT INTO Customer (id, name, phone, is_active, isActive, is_frozen) VALUES ('cust_f1', 'Nasser', '+97333001122', 1, 1, 0)`
    });
    await localDb.execute({
      sql: `INSERT INTO Customer (id, name, phone, is_active, isActive, is_frozen) VALUES ('cust_f1', 'Nasser', '+97333001122', 1, 1, 0)`
    });

    const t1 = 1796500001000;
    const locked = await setCustomerFreezeStateEdge(edgeDb, {
      customerId: 'cust_f1',
      freeze: true,
      reason: 'CUSTOMER_LOST_CARD',
      actor: 'cust_f1',
      channel: 'PWA',
      freezeUpdatedMs: t1
    });
    assert.equal(locked.applied, true);
    assert.equal(locked.is_frozen, 1);
    assert.equal(locked.is_active, 0);

    // Stale unfreeze timestamp (older than t1) must be rejected cleanly by LWW guard
    const staleUnlock = await setCustomerFreezeStateEdge(edgeDb, {
      customerId: 'cust_f1',
      freeze: false,
      actor: 'cust_f1',
      channel: 'PWA',
      freezeUpdatedMs: t1 - 5000
    });
    assert.equal(staleUnlock.applied, false);
    assert.equal(staleUnlock.is_frozen, 1);

    // Audit log recorded the freeze action
    const auditRes = await edgeDb.execute(`SELECT action, channel, reason FROM CustomerSecurityAuditLog WHERE customer_id = 'cust_f1'`);
    assert.equal(auditRes.rows.length, 1);
    assert.equal(auditRes.rows[0].action, 'CARD_FREEZE');
    assert.equal(auditRes.rows[0].reason, 'CUSTOMER_LOST_CARD');

    // Sync delta down into local POS SQLite
    const changed = await applyEdgeFreezeDeltaLocal(localDb, {
      id: 'cust_f1',
      is_frozen: locked.is_frozen,
      is_active: locked.is_active,
      freeze_reason: locked.freeze_reason,
      frozen_at: locked.frozen_at,
      freeze_updated_ms: locked.freeze_updated_ms
    });
    assert.equal(changed, true);

    const localCust = await localDb.execute(`SELECT is_frozen, is_active, freeze_reason FROM Customer WHERE id = 'cust_f1'`);
    assert.equal(Number(localCust.rows[0].is_frozen), 1);
    assert.equal(Number(localCust.rows[0].is_active), 0);
    assert.equal(localCust.rows[0].freeze_reason, 'CUSTOMER_LOST_CARD');

    // Stale local sync attempt does not revert newer lock
    const staleLocalChanged = await applyEdgeFreezeDeltaLocal(localDb, {
      id: 'cust_f1',
      is_frozen: 0,
      is_active: 1,
      freeze_updated_ms: t1 - 1000
    });
    assert.equal(staleLocalChanged, false);
  } finally {
    await Promise.resolve(edgeDb.close?.()).catch(() => {});
    await Promise.resolve(localDb.close?.()).catch(() => {});
    await new Promise((r) => setTimeout(r, 50));
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
  }
});
