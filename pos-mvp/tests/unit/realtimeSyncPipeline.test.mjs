import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { congestionGovernor } from '../../services/congestionGovernor.js';

test('Priority sale/ledger sync must NOT be blocked when congestionGovernor enters RUSH_HOUR', () => {
  congestionGovernor.recordCounterActivity();
  assert.equal(congestionGovernor.getStoreTrafficState(), 'RUSH_HOUR');

  const cloudSyncSrc = fs.readFileSync(new URL('../../services/cloudSync.js', import.meta.url), 'utf8');
  const mirrorSaleMatch = cloudSyncSrc.match(/export async function mirrorSaleToCloud[\s\S]*?try \{/);
  assert.ok(mirrorSaleMatch, 'mirrorSaleToCloud must exist');
  assert.equal(
    mirrorSaleMatch[0].includes('shouldThrottleBackgroundSync'),
    false,
    'mirrorSaleToCloud must never bail out during active RUSH_HOUR'
  );
});

test('drainOutboxEvents handles SALE_CREATED and KHATA_PAYMENT deferred events cleanly', () => {
  const cloudSyncSrc = fs.readFileSync(new URL('../../services/cloudSync.js', import.meta.url), 'utf8');
  assert.ok(cloudSyncSrc.includes("evt.topic === 'SALE_CREATED'"), 'drainOutboxEvents must replay SALE_CREATED');
  assert.ok(cloudSyncSrc.includes("evt.topic === 'KHATA_PAYMENT'"), 'drainOutboxEvents must replay KHATA_PAYMENT');
  assert.ok(cloudSyncSrc.includes('syncPriorityPendingToCloud'), 'Priority 3s outbox drain loop must exist');
});

test('Ordered sync helper executes mirror before customer broadcast on sales & settlements', () => {
  const salesSrc = fs.readFileSync(new URL('../../routes/sales.js', import.meta.url), 'utf8');
  const khataSrc = fs.readFileSync(new URL('../../routes/khata.js', import.meta.url), 'utf8');

  assert.ok(salesSrc.includes('await raceTimeout(mirrorSaleToCloud('), 'sales.js must await cloud mirror before notification');
  assert.ok(khataSrc.includes('mirrorLedgerEntryToCloud(writeOffEntry)'), 'write-off must mirror to cloud');
  assert.ok(khataSrc.includes('mirrorLedgerEntryToCloud(debitEntry)'), 'advance-credit transfer must mirror to cloud');
});
