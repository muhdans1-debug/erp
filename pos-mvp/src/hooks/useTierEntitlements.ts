import { useEffect, useState, useCallback } from 'react';

export interface StoreBrandProfile {
  displayName?: string;
  displayNameAr?: string;
  receiptHeader?: string;
  vatNumber?: string;
  phone?: string;
}

export interface TierEntitlementsState {
  storeId: string;
  planTier: string;
  planLabel: string;
  brandProfile: StoreBrandProfile | null;
  flags: Record<string, boolean>;
  loading: boolean;
  hasEntitlement: (flagKey?: string) => boolean;
  refresh: () => Promise<void>;
}

const CACHE_KEY = 'askar_pos_tier_entitlements_v1';

const PLAN_LABELS: Record<string, string> = {
  PLAN1_STARTER: 'Starter (BD 15/mo)',
  PLAN2_LIVE_EYE: 'Live Eye (BD 29/mo)',
  PLAN3_AUTOPILOT: 'Auto-Pilot (BD 69/mo)',
  ENTERPRISE: 'Enterprise (BD 139/mo)'
};

const DEFAULT_PLAN1_FLAGS: Record<string, boolean> = {
  corePosAndKhata: true,
  counterReportsAndDatedTx: true,
  catalogStockAndProduce: true,
  DualWalletMess: true,
  BenefitPay: true,
  ScaleBarcodeParser: true,
  localEdgeServer: false,
  registerSpyAndRemoteCtrl: false,
  shiftCashAudit: false,
  ownerWhatsappPulse: false,
  stockWastageAndRadar: false,
  VoiceCheckout: false,
  nbrVatAndLivePnl: false,
  twoWayWhatsappApprovals: false,
  predictiveRestockAndReceiving: false,
  automatedKhataRecovery: false,
  produceMarginGuard: false,
  pwaDirectOrdering: false,
  managedAccountantDesk: false,
  aiAndIotSuite: false,
  multiBranchFleet: false,
  MaintenanceMode: false,
  SubscriptionSuspended: false
};

const DEFAULT_PLAN3_FLAGS: Record<string, boolean> = {
  ...DEFAULT_PLAN1_FLAGS,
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
  pwaDirectOrdering: true
};

function loadCached() {
  const isFlagshipLanHost =
    typeof window !== 'undefined' &&
    (window.location?.hostname === '192.168.8.45' || window.location?.hostname === 'askar-master.local');
  if (isFlagshipLanHost) {
    return {
      storeId: 'store_askar_01',
      planTier: 'PLAN3_AUTOPILOT',
      brandProfile: null,
      flags: DEFAULT_PLAN3_FLAGS
    };
  }
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.flags) {
        return parsed;
      }
    }
    const storedId = localStorage.getItem('askar_pos_store_id');
    const storedTier = localStorage.getItem('askar_pos_store_tier');
    if ((storedId && storedId !== 'store_askar_01') || storedTier === 'PLAN1_STARTER') {
      return {
        storeId: storedId || 'store_starter',
        planTier: storedTier || 'PLAN1_STARTER',
        brandProfile: null,
        flags: DEFAULT_PLAN1_FLAGS
      };
    }
  } catch {}
  return {
    storeId: 'store_askar_01',
    planTier: 'PLAN3_AUTOPILOT',
    brandProfile: null,
    flags: DEFAULT_PLAN3_FLAGS
  };
}

/**
 * Loads synced SaaS tier & feature flags from Master / Edge Server with offline cache.
 * Defaults safely to PLAN3_AUTOPILOT on Store #1 so active flagship stores remain untouched.
 */
export function useTierEntitlements(apiBase = ''): TierEntitlementsState {
  const initial = loadCached();
  const [storeId, setStoreId] = useState<string>(initial.storeId || 'store_askar_01');
  const [planTier, setPlanTier] = useState<string>(initial.planTier || 'PLAN3_AUTOPILOT');
  const [brandProfile, setBrandProfile] = useState<StoreBrandProfile | null>(initial.brandProfile || null);
  const [flags, setFlags] = useState<Record<string, boolean>>(initial.flags || DEFAULT_PLAN3_FLAGS);
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    const cleanBase = String(apiBase || '').replace(/\/$/, '');
    const candidates = [
      `${cleanBase}/api/system/entitlements`,
      `${cleanBase}/api/store/config`
    ];
    let allNotFound = true;
    for (const url of candidates) {
      try {
        const res = await fetch(url, { cache: 'no-store' });
        if (res.status !== 404) allNotFound = false;
        if (!res.ok) continue;
        const data = await res.json();
        const resolvedFlags = data?.flags || data?.featureFlags;
        if (data?.success && resolvedFlags && typeof resolvedFlags === 'object' && Object.keys(resolvedFlags).length > 0) {
          const nextTier = String(data?.planTier || 'PLAN3_AUTOPILOT');
          const nextStore = String(data?.storeId || 'store_askar_01');
          const nextBrand: StoreBrandProfile | null = data?.brandProfile || null;
          const mergedFlags = { ...DEFAULT_PLAN3_FLAGS, ...resolvedFlags };
          setStoreId(nextStore);
          setPlanTier(nextTier);
          setBrandProfile(nextBrand);
          setFlags(mergedFlags);
          try {
            const prevStore = localStorage.getItem('askar_pos_store_id') || '';
            localStorage.setItem(CACHE_KEY, JSON.stringify({ storeId: nextStore, planTier: nextTier, brandProfile: nextBrand, flags: mergedFlags }));
            if (nextStore === 'store_askar_01') {
              localStorage.removeItem('askar_pos_store_id');
            } else {
              localStorage.setItem('askar_pos_store_id', nextStore);
            }
            if (nextStore !== 'store_askar_01' && nextBrand?.displayName) {
              localStorage.setItem('askar_pos_store_name', String(nextBrand.displayName).trim());
            }
            // Purge cross-store browser caches if store identity changed (prevents Store #1 data leaking into sandbox)
            if (prevStore !== nextStore && !(prevStore === '' && nextStore === 'store_askar_01')) {
              localStorage.removeItem('askar_catalog_cache');
              localStorage.removeItem('askar_local_db_cache_Product');
              localStorage.removeItem('askar_quick_products_v2');
              localStorage.removeItem('askar_customer_fast_snapshot');
              localStorage.removeItem('layali_customers_fast_snapshot_v1');
              localStorage.removeItem('DURABLE_MAX_INVOICE_SEQ');
              localStorage.removeItem('ASKAR_FALLBACK_IP');
              if (nextStore !== 'store_askar_01') {
                const curMaster = localStorage.getItem('master_server_url') || '';
                if (curMaster.includes('192.168.8.45') || curMaster.includes(':3000')) {
                  localStorage.removeItem('master_server_url');
                  localStorage.removeItem('server_ip');
                }
              }
            }
          } catch {}
          setLoading(false);
          return;
        }
      } catch {
        allNotFound = false;
      }
    }
    // Pre-tier Store #1 Lenovo server (192.168.8.45:3000) returns 404 on entitlement endpoints:
    // ensure no stale Starter cache ever overrides an untouched Plan 3 server.
    if (allNotFound) {
      setStoreId('store_askar_01');
      setPlanTier('PLAN3_AUTOPILOT');
      setFlags(DEFAULT_PLAN3_FLAGS);
      try { localStorage.removeItem(CACHE_KEY); } catch {}
    }
    setLoading(false);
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
    brandProfile,
    flags,
    loading,
    hasEntitlement,
    refresh
  };
}
