import { getActiveStoreEntitlements } from '../services/controlCommandExecutor.js';

export const CORE_COUNTER_FLAGS = new Set([
  'corePosAndKhata',
  'DualWalletMess',
  'BenefitPay',
  'ScaleBarcodeParser',
  'catalogStockAndProduce',
  'VoiceCheckout'
]);

/**
 * Pure entitlement evaluator supporting:
 * 1. HARD_SUSPENDED / SubscriptionSuspended -> blocks all gated endpoints (402 STORE_SUSPENDED)
 * 2. SOFT_LOCKED / BillingSoftLocked -> keeps live counter billing online while gating
 *    back-office/report exports cleanly (402 BILLING_SOFT_LOCKED)
 * 3. Plan tier feature flag checks -> (402 TIER_UPGRADE_REQUIRED)
 */
export function evaluateEntitlementAccess(
  flagKey,
  requiredTierLabel = 'Plan 2 — Live Eye (BD 29/mo)',
  { entitlements = getActiveStoreEntitlements(), gateOnSoftLock = false } = {}
) {
  const { planTier, flags = {}, billingStatus: rawStatus, graceEndsAt } = entitlements || {};
  const billingStatus = String(rawStatus || flags?.billingStatus || process.env.BILLING_STATUS || 'ACTIVE').toUpperCase();

  const isHardSuspended = Boolean(flags?.SubscriptionSuspended) || billingStatus === 'HARD_SUSPENDED';
  if (isHardSuspended) {
    return {
      allowed: false,
      statusCode: 402,
      body: {
        success: false,
        code: 'STORE_SUSPENDED',
        billingStatus: 'HARD_SUSPENDED',
        error: 'Store subscription is currently suspended. Please contact support to restore access.',
        currentTier: planTier
      }
    };
  }

  const isSoftLocked =
    Boolean(flags?.BillingSoftLocked || flags?.SoftLocked || flags?.softLocked) ||
    billingStatus === 'SOFT_LOCKED';

  if (isSoftLocked) {
    const isCoreCounter = Boolean(flagKey && CORE_COUNTER_FLAGS.has(flagKey)) && !gateOnSoftLock;
    if (!isCoreCounter) {
      return {
        allowed: false,
        statusCode: 402,
        body: {
          success: false,
          code: 'BILLING_SOFT_LOCKED',
          billingStatus: 'SOFT_LOCKED',
          graceEndsAt: graceEndsAt || null,
          counterBillingActive: true,
          requiredFlag: flagKey,
          currentTier: planTier,
          error:
            'Subscription is in billing grace (Soft-Lock). Live POS counter billing remains active, while Back-Office reports and exports require renewal.'
        }
      };
    }
  }

  if (flagKey && flags && flags[flagKey] === false) {
    return {
      allowed: false,
      statusCode: 402,
      body: {
        success: false,
        code: 'TIER_UPGRADE_REQUIRED',
        requiredFlag: flagKey,
        requiredTier: requiredTierLabel,
        currentTier: planTier,
        error: `This feature requires ${requiredTierLabel}. Current plan: ${planTier}.`
      }
    };
  }

  return {
    allowed: true,
    billingStatus: isSoftLocked ? 'SOFT_LOCKED' : billingStatus,
    graceEndsAt: graceEndsAt || null
  };
}

/**
 * Fastify preHandler factory that enforces SaaS tier entitlements & dunning grace on protected routes.
 * Preserves 100% access for Store #1 (Plan 3 Auto-Pilot) and keeps core counter billing online
 * during SOFT_LOCKED dunning grace while gating back-office/report exports cleanly.
 */
export function requireEntitlement(flagKey, requiredTierLabel = 'Plan 2 — Live Eye (BD 29/mo)', options = {}) {
  return async (request, reply) => {
    const evaluation = evaluateEntitlementAccess(flagKey, requiredTierLabel, {
      gateOnSoftLock: Boolean(options?.gateOnSoftLock)
    });

    if (!evaluation.allowed) {
      return reply.code(evaluation.statusCode).send(evaluation.body);
    }

    if (evaluation.billingStatus === 'SOFT_LOCKED') {
      request.billingGraceWarning = {
        billingStatus: 'SOFT_LOCKED',
        graceEndsAt: evaluation.graceEndsAt
      };
      reply.header('x-billing-status', 'SOFT_LOCKED');
    }
  };
}
