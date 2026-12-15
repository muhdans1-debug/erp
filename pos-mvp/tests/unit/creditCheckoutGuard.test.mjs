import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  buildCreditCheckoutHeaders,
  classifyCreditRejectResponse,
  isNonRetryableCreditRejectStatus
} from '../../src/utils/creditCheckoutGuard.ts';
import { isManagerAuthorized } from '../../middleware/auth.js';

test('Credit Checkout Guard Suite', async (t) => {
  await t.test('forwards HMAC & PIN manager auth headers when override PIN is supplied', async () => {
    const headers = await buildCreditCheckoutHeaders({
      drSecret: 'secret_dr_123',
      overrideManagerPin: '1234',
      isManagerOverridden: true
    });

    assert.equal(headers['Content-Type'], 'application/json');
    assert.equal(headers['x-pos-client'], 'store-pos');
    assert.equal(headers['x-dr-secret'], 'secret_dr_123');
    assert.equal(headers['x-manager-pin'], '1234');
    assert.match(headers['x-manager-auth'], /^t=\d+,n=[a-f0-9]+,s=[a-f0-9]{64}$/);
  });

  await t.test('omits manager auth headers for standard non-overridden checkout', async () => {
    const headers = await buildCreditCheckoutHeaders({
      isManagerOverridden: false
    });

    assert.equal(headers['x-manager-pin'], undefined);
    assert.equal(headers['x-manager-auth'], undefined);
  });

  await t.test('treats explicit 4xx business rejections as non-retryable while allowing 404/408/429/5xx failover', () => {
    assert.equal(isNonRetryableCreditRejectStatus(400), true);
    assert.equal(isNonRetryableCreditRejectStatus(403), true);
    assert.equal(isNonRetryableCreditRejectStatus(409), true);
    assert.equal(isNonRetryableCreditRejectStatus(404), false);
    assert.equal(isNonRetryableCreditRejectStatus(408), false);
    assert.equal(isNonRetryableCreditRejectStatus(429), false);
    assert.equal(isNonRetryableCreditRejectStatus(500), false);
    assert.equal(isNonRetryableCreditRejectStatus(502), false);
  });

  await t.test('classifies CREDIT_LIMIT_EXCEEDED using server live balances', () => {
    const action = classifyCreditRejectResponse(
      {
        success: false,
        code: 'CREDIT_LIMIT_EXCEEDED',
        requiresManagerPin: true,
        customer: {
          currentDebt: 50.075,
          billAmount: 0.35,
          projectedDebt: 50.425,
          creditLimit: 30,
          excessAmount: 20.425
        }
      },
      {
        currentBalance: 29.0,
        saleAmount: 0.35,
        projectedBalance: 29.35,
        creditLimit: 30
      }
    );

    assert.equal(action?.kind, 'CREDIT_LIMIT');
    if (action?.kind === 'CREDIT_LIMIT') {
      assert.equal(action.currentBalance, 50.075);
      assert.equal(action.projectedBalance, 50.425);
      assert.equal(action.creditLimit, 30);
      assert.equal(action.exceededBy, 20.425);
    }
  });

  await t.test('classifies Mess CREDIT_LIMIT_EXCEEDED using exceededMembers fallback', () => {
    const action = classifyCreditRejectResponse(
      {
        success: false,
        code: 'CREDIT_LIMIT_EXCEEDED',
        requiresManagerPin: true,
        exceededMembers: [
          {
            id: 'm1',
            name: 'Roommate A',
            currentDebt: 29.8,
            splitShare: 0.4,
            projectedDebt: 30.2,
            creditLimit: 30,
            excessAmount: 0.2
          }
        ]
      },
      {
        currentBalance: 5.0,
        saleAmount: 0.8,
        projectedBalance: 5.8,
        creditLimit: 30
      }
    );

    assert.equal(action?.kind, 'CREDIT_LIMIT');
    if (action?.kind === 'CREDIT_LIMIT') {
      assert.equal(action.currentBalance, 29.8);
      assert.equal(action.saleAmount, 0.4);
      assert.equal(action.projectedBalance, 30.2);
      assert.equal(action.creditLimit, 30);
      assert.equal(action.exceededBy, 0.2);
      assert.equal(action.blockedMemberName, 'Roommate A');
      assert.equal(action.blockedMembers?.length, 1);
    }
  });

  await t.test('classifies ACCOUNT_FROZEN to prevent silent Edge/offline bypass', () => {
    const action = classifyCreditRejectResponse(
      {
        success: false,
        code: 'ACCOUNT_FROZEN',
        error: 'Account frozen'
      },
      {
        currentBalance: 10,
        saleAmount: 1,
        projectedBalance: 11,
        creditLimit: 30
      }
    );

    assert.deepEqual(action, {
      kind: 'ACCOUNT_FROZEN',
      message: 'Account frozen'
    });
  });

  await t.test('isManagerAuthorized allows repeated checks within one HTTP request while blocking cross-request HMAC replay', async () => {
    const headers = await buildCreditCheckoutHeaders({
      overrideManagerPin: '9999',
      isManagerOverridden: true
    });
    const hmacOnlyReq = {
      headers: {
        'x-manager-auth': headers['x-manager-auth'] || `t=${Date.now()},n=${crypto.randomUUID()},s=${'0'.repeat(64)}`
      },
      body: {}
    };

    const first = await isManagerAuthorized(hmacOnlyReq);
    const secondSameRequest = await isManagerAuthorized(hmacOnlyReq);
    const replayDifferentRequest = await isManagerAuthorized({ headers: { ...hmacOnlyReq.headers }, body: {} });

    assert.equal(first.authorized, true);
    assert.equal(secondSameRequest.authorized, true);
    assert.equal(replayDifferentRequest.authorized, false);
    assert.equal(replayDifferentRequest.reason, 'REPLAY_DETECTED');
  });
});
