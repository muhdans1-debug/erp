import { useEffect, useState, useCallback } from 'react';

export interface TierEntitlementsState {
  storeId: string;
  planTier: string;
  planLabel: string;
  flags: Record<string, boolean>;
  hasEntitlement: (flagKey?: string) => boolean;
  refresh: () => Promise<void>;
}

const CACHE_KEY = 'askar_admin_tier_entitlements_v1';

const PLAN_LABELS: Record<string, string> = {
  PLAN1_STARTER: 'Starter (BD 15/mo)',
  PLAN2_LIVE_EYE: 'Live Eye (BD 29/mo)',
  PLAN3_AUTOPILOT: 'Auto-Pilot (BD 69/mo)',
  ENTERPRISE: 'Enterprise (BD 139/mo)'
};

const DEFAULT_PLAN3_FLAGS: Record<string, boolean> = {
  corePosAndKhata: true,
  counterReportsAndDatedTx: true,
  catalogStockAndProduce: true,
  DualWalletMess: true,
  BenefitPay: true,
  ScaleBarcodeParser: true,
  localEdgeServer: true,
  registerSpyAndRemoteCtrl: true,
  shiftCashAudit: true,
  ownerWhatsappPulse: true,
  stockWastageAndRadar: true,
  VoiceCheckout: true,
  nbrVatAndLivePnl: true,
  twoWayWhatsappApprovals: true,
  predictiveRestockAndReceiving: true,
  automatedKhataRecovery: true,
  produceMarginGuard: true,
  pwaDirectOrdering: true,
  managedAccountantDesk: false,
  aiAndIotSuite: false,
  multiBranchFleet: false,
  MaintenanceMode: false,
  SubscriptionSuspended: false
};

function loadCached() {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.flags) {
        return parsed;
      }
    }
  } catch {}
  return {
    storeId: 'store_askar_01',
    planTier: 'PLAN3_AUTOPILOT',
    flags: DEFAULT_PLAN3_FLAGS
  };
}

/**
 * Syncs the store's active SaaS plan tier & entitlements for Askar Back-Office Dashboard.
 * Preserves full Plan 3 Auto-Pilot access for flagship Store #1 with zero disruption.
 */
export function useTierEntitlements(apiBase = ''): TierEntitlementsState {
  const initial = loadCached();
  const [storeId, setStoreId] = useState<string>(initial.storeId || 'store_askar_01');
  const [planTier, setPlanTier] = useState<string>(initial.planTier || 'PLAN3_AUTOPILOT');
  const [flags, setFlags] = useState<Record<string, boolean>>(initial.flags || DEFAULT_PLAN3_FLAGS);

  const refresh = useCallback(async () => {
    const cleanBase = String(apiBase || '').replace(/\/$/, '');
    const candidates = [
      `${cleanBase}/api/system/entitlements`,
      `${cleanBase}/api/store/config`
    ];
    for (const url of candidates) {
      try {
        const res = await fetch(url, { cache: 'no-store' });
        if (!res.ok) continue;
        const data = await res.json();
        const resolvedFlags = data?.flags || data?.featureFlags;
        if (data?.success && resolvedFlags && typeof resolvedFlags === 'object' && Object.keys(resolvedFlags).length > 0) {
          const nextTier = String(data?.planTier || 'PLAN3_AUTOPILOT');
          const nextStore = String(data?.storeId || 'store_askar_01');
          const merged = { ...DEFAULT_PLAN3_FLAGS, ...resolvedFlags };
          setStoreId(nextStore);
          setPlanTier(nextTier);
          setFlags(merged);
          try {
            localStorage.setItem(CACHE_KEY, JSON.stringify({ storeId: nextStore, planTier: nextTier, flags: merged }));
          } catch {}
          return;
        }
      } catch {}
    }
  }, [apiBase]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const hasEntitlement = useCallback(
    (flagKey?: string) => {
      if (!flagKey) return true;
      if (flags?.SubscriptionSuspended) return false;
      return flags?.[flagKey] !== false;
    },
    [flags]
  );

  return {
    storeId,
    planTier,
    planLabel: PLAN_LABELS[planTier] || planTier,
    flags,
    hasEntitlement,
    refresh
  };
}
