export interface FastLaneCreditInput {
  customer: any;
  saleTotal: number;
  isMessCheckout: boolean;
  isManagerOverridden: boolean;
  lastVerifiedAtMs?: number | null;
  nowMs?: number;
  maxFastLaneBillBhd?: number;
  freshnessWindowMs?: number;
  headroomRatio?: number;
}

export interface FastLaneCreditDecision {
  approved: boolean;
  reason:
    | 'FAST_LANE_APPROVED'
    | 'MESS_CHECKOUT_REQUIRES_LIVE_SPLIT'
    | 'MANAGER_OVERRIDE_REQUIRES_AUDIT'
    | 'MISSING_CUSTOMER'
    | 'INVALID_AMOUNT'
    | 'ACCOUNT_INACTIVE_OR_FROZEN'
    | 'EXCEEDS_BILL_CAP'
    | 'STALE_CUSTOMER_SNAPSHOT'
    | 'NEAR_OR_OVER_CREDIT_LIMIT';
  currentDebt: number;
  projectedDebt: number;
  creditLimit: number;
  safeCap: number;
}

const DEFAULT_MAX_FAST_LANE_BILL_BHD = 15.0;
const DEFAULT_FRESHNESS_WINDOW_MS = 10 * 60 * 1000;
const DEFAULT_HEADROOM_RATIO = 0.9;

/**
 * Evaluates whether a Khata credit bill can safely clear in <30ms using locally verified
 * RAM solvency without waiting for a blocking HTTP round-trip.
 */
export function evaluateCreditFastLane(input: FastLaneCreditInput): FastLaneCreditDecision {
  const {
    customer,
    saleTotal,
    isMessCheckout,
    isManagerOverridden,
    lastVerifiedAtMs = null,
    nowMs = Date.now(),
    maxFastLaneBillBhd = DEFAULT_MAX_FAST_LANE_BILL_BHD,
    freshnessWindowMs = DEFAULT_FRESHNESS_WINDOW_MS,
    headroomRatio = DEFAULT_HEADROOM_RATIO
  } = input;

  const rawLimit = Number(customer?.creditLimit ?? customer?.credit_limit);
  const creditLimit = rawLimit > 0 ? rawLimit : 30.0;
  // Server hard-limit enforces against Customer.balance (consolidated personal + mess share).
  // Use the highest reported balance so dual/multi-mess customers near total limit route through live check cleanly.
  const currentDebt = Math.max(
    Number(customer?.currentBalance ?? customer?.balance ?? 0),
    Number(customer?.personalBalance ?? 0)
  );
  const projectedDebt = Number((currentDebt + Number(saleTotal || 0)).toFixed(3));
  const safeCap = Number((creditLimit * headroomRatio).toFixed(3));

  const deny = (reason: FastLaneCreditDecision['reason']): FastLaneCreditDecision => ({
    approved: false,
    reason,
    currentDebt,
    projectedDebt,
    creditLimit,
    safeCap
  });

  if (!customer || (!customer.id && !customer.customerId)) return deny('MISSING_CUSTOMER');
  if (isMessCheckout) return deny('MESS_CHECKOUT_REQUIRES_LIVE_SPLIT');
  if (isManagerOverridden) return deny('MANAGER_OVERRIDE_REQUIRES_AUDIT');
  if (!Number.isFinite(saleTotal) || saleTotal <= 0) return deny('INVALID_AMOUNT');

  const isFrozen = Boolean(customer.isFrozen || customer.is_frozen || customer.isNfcLocked);
  const isInactive = customer.isActive === false || customer.is_active === 0;
  if (isFrozen || isInactive) return deny('ACCOUNT_INACTIVE_OR_FROZEN');

  if (saleTotal > maxFastLaneBillBhd) return deny('EXCEEDS_BILL_CAP');

  const snapshotTs =
    typeof lastVerifiedAtMs === 'number' && Number.isFinite(lastVerifiedAtMs) && lastVerifiedAtMs > 0
      ? lastVerifiedAtMs
      : Number(customer.lastNfcTapAt || 0);
  if (!snapshotTs || nowMs - snapshotTs > freshnessWindowMs) {
    return deny('STALE_CUSTOMER_SNAPSHOT');
  }

  if (projectedDebt > safeCap) return deny('NEAR_OR_OVER_CREDIT_LIMIT');

  return {
    approved: true,
    reason: 'FAST_LANE_APPROVED',
    currentDebt,
    projectedDebt,
    creditLimit,
    safeCap
  };
}
