import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateCreditFastLane } from '../../src/utils/fastLaneCreditGuard.ts';
import {
  enqueuePrintJob,
  getPrintQueueStats,
  resetPrintQueueStatsForTest
} from '../../src/utils/printQueue.ts';

test('evaluateCreditFastLane approves solvent, fresh, low-risk personal Khata sales', () => {
  const now = 1_700_000_000_000;
  const res = evaluateCreditFastLane({
    customer: {
      id: 'cust_1',
      name: 'Ahmed',
      personalBalance: 5.0,
      creditLimit: 30.0,
      isFrozen: false,
      isActive: true
    },
    saleTotal: 3.5,
    isMessCheckout: false,
    isManagerOverridden: false,
    lastVerifiedAtMs: now - 30_000,
    nowMs: now
  });
  assert.equal(res.approved, true);
  assert.equal(res.reason, 'FAST_LANE_APPROVED');
  assert.equal(res.projectedDebt, 8.5);
  assert.equal(res.safeCap, 27);
});

test('evaluateCreditFastLane forces live server check for frozen, near-limit, stale, high-value, and Mess bills', () => {
  const now = 1_700_000_000_000;
  const baseCust = {
    id: 'cust_1',
    personalBalance: 5.0,
    creditLimit: 30.0,
    isFrozen: false,
    isActive: true
  };

  assert.equal(
    evaluateCreditFastLane({
      customer: { ...baseCust, isFrozen: true },
      saleTotal: 2,
      isMessCheckout: false,
      isManagerOverridden: false,
      lastVerifiedAtMs: now - 1000,
      nowMs: now
    }).reason,
    'ACCOUNT_INACTIVE_OR_FROZEN'
  );

  // Safe cap for BD 30 limit at 90% = BD 27.000; BD 25 + BD 3 = BD 28 > 27 -> must check live!
  assert.equal(
    evaluateCreditFastLane({
      customer: { ...baseCust, personalBalance: 25.0 },
      saleTotal: 3.0,
      isMessCheckout: false,
      isManagerOverridden: false,
      lastVerifiedAtMs: now - 1000,
      nowMs: now
    }).reason,
    'NEAR_OR_OVER_CREDIT_LIMIT'
  );

  // Dual/Multi-Mess account with BD 18.100 personal + BD 7.735 mess share (25.835 consolidated)
  // Buying BD 2.000 puts consolidated at 27.835 > 27.000 safe cap -> must route to live check!
  assert.equal(
    evaluateCreditFastLane({
      customer: { ...baseCust, personalBalance: 18.1, currentBalance: 25.835, balance: 25.835 },
      saleTotal: 2.0,
      isMessCheckout: false,
      isManagerOverridden: false,
      lastVerifiedAtMs: now - 1000,
      nowMs: now
    }).reason,
    'NEAR_OR_OVER_CREDIT_LIMIT'
  );

  // Stale (>10m) snapshot must check live!
  assert.equal(
    evaluateCreditFastLane({
      customer: baseCust,
      saleTotal: 2.0,
      isMessCheckout: false,
      isManagerOverridden: false,
      lastVerifiedAtMs: now - 11 * 60 * 1000,
      nowMs: now
    }).reason,
    'STALE_CUSTOMER_SNAPSHOT'
  );

  // Bill > BD 15 must check live!
  assert.equal(
    evaluateCreditFastLane({
      customer: { ...baseCust, creditLimit: 100 },
      saleTotal: 18.0,
      isMessCheckout: false,
      isManagerOverridden: false,
      lastVerifiedAtMs: now - 1000,
      nowMs: now
    }).reason,
    'EXCEEDS_BILL_CAP'
  );

  // Mess checkout requires live split
  assert.equal(
    evaluateCreditFastLane({
      customer: baseCust,
      saleTotal: 2.0,
      isMessCheckout: true,
      isManagerOverridden: false,
      lastVerifiedAtMs: now - 1000,
      nowMs: now
    }).reason,
    'MESS_CHECKOUT_REQUIRES_LIVE_SPLIT'
  );
});

test('enqueuePrintJob executes thermal jobs strictly one-at-a-time in FIFO order and isolates errors', async () => {
  resetPrintQueueStatsForTest();
  const events = [];

  enqueuePrintJob(async () => {
    events.push('start:1');
    await new Promise((r) => setTimeout(r, 25));
    events.push('end:1');
    return true;
  }, 'INV-1');

  enqueuePrintJob(async () => {
    events.push('start:2');
    throw new Error('Paper out simulated');
  }, 'INV-2');

  enqueuePrintJob(async () => {
    events.push('start:3');
    events.push('end:3');
    return true;
  }, 'INV-3');

  // Wait for serial queue drain
  await new Promise((r) => setTimeout(r, 120));

  assert.deepEqual(events, ['start:1', 'end:1', 'start:2', 'start:3', 'end:3']);
  const stats = getPrintQueueStats();
  assert.equal(stats.pending, 0);
  assert.equal(stats.isPrinting, false);
  assert.equal(stats.completed, 2);
  assert.equal(stats.failed, 1);
});
