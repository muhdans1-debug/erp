import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createClient } from '@libsql/client';
import {
  MAX_CUSTOMER_DEVICES,
  registerCustomerDeviceEdge,
  revokeCustomerSessionsEdge,
  isTokenRevokedEdge
} from '../../../askar-edge-api/src/services/devicePairing.ts';
import { generateKhataDeviceToken, extractKhataTokenIssuedAtMs } from '../../middleware/auth.js';

test('MAX_CUSTOMER_DEVICES is 3 and Auto-LRU replaces oldest idle session instead of blocking', async () => {
  assert.equal(MAX_CUSTOMER_DEVICES, 3);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'askar-devsec-'));
  const client = createClient({ url: `file:${path.join(tmpDir, 'sec.db').replace(/\\/g, '/')}` });

  try {
    // Register 3 devices cleanly
    for (let i = 1; i <= 3; i++) {
      const res = await registerCustomerDeviceEdge(client, {
        customerId: 'cust_sec_1',
        deviceId: `dev_${i}`,
        deviceLabel: `Phone ${i}`,
        boundVia: 'WA_BUTTON'
      });
      assert.equal(res.allowed, true);
      assert.equal(res.activeCount, i);
      // Stagger timestamps slightly so dev_1 is clearly oldest
      await client.execute({
        sql: `UPDATE CustomerDevice SET lastSeenAt = datetime('2026-12-01 00:00:00', '+' || ? || ' minutes') WHERE id = ?`,
        args: [i * 10, `dev_${i}`]
      });
    }

    // 4th verified device must be ALLOWED via Auto-LRU eviction (never DEVICE_LIMIT_REACHED)
    const fourth = await registerCustomerDeviceEdge(client, {
      customerId: 'cust_sec_1',
      deviceId: 'dev_4',
      deviceLabel: 'Phone 4',
      boundVia: 'WA_BUTTON'
    });
    assert.equal(fourth.allowed, true);
    assert.equal(fourth.evictedCount, 1);
    assert.equal(fourth.activeCount, 3);

    const dev1 = await client.execute(`SELECT isRevoked FROM CustomerDevice WHERE id = 'dev_1'`);
    assert.equal(Number(dev1.rows[0].isRevoked), 1);

    const activeCnt = await client.execute(`SELECT COUNT(*) AS cnt FROM CustomerDevice WHERE customerId = 'cust_sec_1' AND isRevoked = 0`);
    assert.equal(Number(activeCnt.rows[0].cnt), 3);
  } finally {
    await Promise.resolve(client.close?.()).catch(() => {});
    await new Promise((r) => setTimeout(r, 50));
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
  }
});

test('revokeCustomerSessionsEdge invalidates older tokens immediately via revokedBeforeMs while allowing fresh tokens', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'askar-tokrev-'));
  const client = createClient({ url: `file:${path.join(tmpDir, 'rev.db').replace(/\\/g, '/')}` });

  try {
    const oldToken = generateKhataDeviceToken('cust_sec_2', '1234');
    const oldIssued = extractKhataTokenIssuedAtMs(oldToken);
    assert.ok(oldIssued && oldIssued > 0);

    // Wait 5ms so revocation epoch is strictly > oldIssued
    await new Promise((r) => setTimeout(r, 15));
    await revokeCustomerSessionsEdge(client, { customerId: 'cust_sec_2', keepDeviceId: 'dev_keep' });

    const oldIsRevoked = await isTokenRevokedEdge(client, 'cust_sec_2', oldToken);
    assert.equal(oldIsRevoked, true);

    await new Promise((r) => setTimeout(r, 15));
    const freshToken = generateKhataDeviceToken('cust_sec_2', '1234');
    const freshIsRevoked = await isTokenRevokedEdge(client, 'cust_sec_2', freshToken);
    assert.equal(freshIsRevoked, false);
  } finally {
    await Promise.resolve(client.close?.()).catch(() => {});
    await new Promise((r) => setTimeout(r, 50));
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
  }
});
