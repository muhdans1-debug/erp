import { createManagerAuthHeaders, getManagerPin } from './authUtils.ts';

export interface CreditRejectFallback {
  currentBalance: number;
  saleAmount: number;
  projectedBalance: number;
  creditLimit: number;
}

export type CreditRejectAction =
  | {
      kind: 'CREDIT_LIMIT';
      currentBalance: number;
      saleAmount: number;
      projectedBalance: number;
      creditLimit: number;
      exceededBy: number;
      blockedMemberName?: string;
      blockedMembers?: Array<{
        id?: string;
        name: string;
        currentDebt: number;
        splitShare?: number;
        projectedDebt: number;
        creditLimit: number;
        excessAmount?: number;
      }>;
      serverError?: string;
    }
  | { kind: 'ACCOUNT_FROZEN'; message: string }
  | { kind: 'REJECTED'; message: string };

/**
 * Builds request headers for credit/mess checkout, forwarding zero-plaintext
 * HMAC + PIN manager authorization headers whenever an override PIN is active.
 */
export async function buildCreditCheckoutHeaders(opts: {
  drSecret?: string | null;
  overrideManagerPin?: string;
  isManagerOverridden?: boolean;
}): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-pos-client': 'store-pos'
  };

  if (opts.drSecret) {
    headers['x-dr-secret'] = opts.drSecret;
  }

  const effectivePin = (
    opts.overrideManagerPin ||
    (opts.isManagerOverridden ? getManagerPin() : '')
  ).trim();

  if (effectivePin) {
    try {
      const mgrHeaders = await createManagerAuthHeaders(effectivePin);
      Object.assign(headers, mgrHeaders);
    } catch {
      headers['x-manager-pin'] = effectivePin;
    }
  }

  return headers;
}

/**
 * Returns true when an HTTP status represents an explicit business/policy rejection
 * that must not fail over to Edge or offline queuing.
 */
export function isNonRetryableCreditRejectStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 404 && status !== 408 && status !== 429;
}

/**
 * Classifies a failed credit checkout JSON payload into a UI action so business
 * rejections surface accurately instead of failing over silently.
 */
export function classifyCreditRejectResponse(
  data: any,
  fallback: CreditRejectFallback
): CreditRejectAction | null {
  if (!data || data.success) {
    return null;
  }

  const code = String(data.code || '');
  if (code === 'CREDIT_LIMIT_EXCEEDED' || data.requiresManagerPin) {
    const exceededMembers = Array.isArray(data.exceededMembers) ? data.exceededMembers : undefined;
    const srvCust = data.customer || (exceededMembers ? exceededMembers[0] : null) || {};
    const currentBalance = Number(srvCust.currentDebt ?? fallback.currentBalance ?? 0);
    const creditLimit = Number(srvCust.creditLimit ?? (fallback.creditLimit > 0 ? fallback.creditLimit : 30.0));
    const saleAmount = Number(srvCust.billAmount ?? srvCust.splitShare ?? fallback.saleAmount ?? 0);
    const projectedBalance = Number(
      srvCust.projectedDebt ?? fallback.projectedBalance ?? (currentBalance + saleAmount)
    );
    const exceededBy = Number(
      srvCust.excessAmount ?? Math.max(0, Number((projectedBalance - creditLimit).toFixed(3)))
    );
    const blockedMemberName = !data.customer && exceededMembers?.[0]?.name
      ? String(exceededMembers[0].name)
      : undefined;

    return {
      kind: 'CREDIT_LIMIT',
      currentBalance,
      saleAmount,
      projectedBalance,
      creditLimit,
      exceededBy,
      blockedMemberName,
      blockedMembers: exceededMembers,
      serverError: typeof data.error === 'string' ? data.error : undefined
    };
  }

  if (code === 'ACCOUNT_FROZEN') {
    return {
      kind: 'ACCOUNT_FROZEN',
      message: data.error || 'Khata account is frozen.'
    };
  }

  return {
    kind: 'REJECTED',
    message: data.error || 'Credit checkout rejected by server.'
  };
}
