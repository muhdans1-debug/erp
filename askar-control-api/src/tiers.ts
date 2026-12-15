/**
 * Canonical 4-Tier SaaS Pricing, Entitlements & Brand Profile Contract.
 * Single Source of Truth used by Control API provisioning, remote flag syncing,
 * analytics MRR aggregation, and Control Plane UI presets.
 */

export type PlanTierId =
  | 'PLAN1_STARTER'
  | 'PLAN2_LIVE_EYE'
  | 'PLAN3_AUTOPILOT'
  | 'ENTERPRISE';

export type DeploymentMode = 'SERVERLESS' | 'HYBRID_EDGE';

export interface TierEntitlementFlags {
  // Plan 1: Starter (BD 15/mo, 1 Counter, Serverless Cloud-Native)
  corePosAndKhata: boolean;
  counterReportsAndDatedTx: boolean;
  catalogStockAndProduce: boolean;
  DualWalletMess: boolean;
  BenefitPay: boolean;
  ScaleBarcodeParser: boolean;

  // Plan 2: Live Eye (BD 29/mo, up to 3 Counters, Hybrid Edge + Shadow Ledger)
  localEdgeServer: boolean;
  registerSpyAndRemoteCtrl: boolean;
  shiftCashAudit: boolean;
  ownerWhatsappPulse: boolean;
  stockWastageAndRadar: boolean;
  VoiceCheckout: boolean;

  // Plan 3: Auto-Pilot & VAT Compliance (BD 69/mo, up to 5 Counters, 50 bills/mo)
  nbrVatAndLivePnl: boolean;
  twoWayWhatsappApprovals: boolean;
  predictiveRestockAndReceiving: boolean;
  automatedKhataRecovery: boolean;
  produceMarginGuard: boolean;
  pwaDirectOrdering: boolean;

  // Enterprise: Owner Freedom + Managed Desk + AI/IoT (BD 139+/mo, unlimited)
  managedAccountantDesk: boolean;
  aiAndIotSuite: boolean;
  multiBranchFleet: boolean;

  // Operational Kill-Switches
  MaintenanceMode: boolean;
  SubscriptionSuspended: boolean;
}

export interface TierPreset {
  id: PlanTierId;
  label: string;
  shortName: string;
  tagline: string;
  monthlyPriceBhd: number;
  setupFeeBhd: number;
  maxCounters: number;
  supplierBillLimit: number; // 0 = disabled, -1 = unlimited
  deploymentMode: DeploymentMode;
  includesManagedAccountant: boolean;
  defaultFlags: TierEntitlementFlags;
}

export interface StoreBrandProfile {
  displayName: string;
  tagline: string;
  phone: string;
  whatsappSender: string;
  crNumber: string;
  vatTrn: string;
  benefitPayIban: string;
  currencyCode: string;
  countryCode: string;
  accentColor: string;
}

const PLAN1_FLAGS: TierEntitlementFlags = {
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

const PLAN2_FLAGS: TierEntitlementFlags = {
  ...PLAN1_FLAGS,
  localEdgeServer: true,
  registerSpyAndRemoteCtrl: true,
  shiftCashAudit: true,
  ownerWhatsappPulse: true,
  stockWastageAndRadar: true,
  VoiceCheckout: true
};

const PLAN3_FLAGS: TierEntitlementFlags = {
  ...PLAN2_FLAGS,
  nbrVatAndLivePnl: true,
  twoWayWhatsappApprovals: true,
  predictiveRestockAndReceiving: true,
  automatedKhataRecovery: true,
  produceMarginGuard: true,
  pwaDirectOrdering: true
};

const ENTERPRISE_FLAGS: TierEntitlementFlags = {
  ...PLAN3_FLAGS,
  managedAccountantDesk: true,
  aiAndIotSuite: true,
  multiBranchFleet: true
};

export const TIER_PRESETS: Record<PlanTierId, TierPreset> = {
  PLAN1_STARTER: {
    id: 'PLAN1_STARTER',
    label: 'Plan 1 — Starter (Digital Ledger & Counter)',
    shortName: 'Starter',
    tagline: '1 Counter Serverless POS + Counter Reports + Catalog/Produce/Barcodes + Khata',
    monthlyPriceBhd: 15,
    setupFeeBhd: 40,
    maxCounters: 1,
    supplierBillLimit: 0,
    deploymentMode: 'SERVERLESS',
    includesManagedAccountant: false,
    defaultFlags: PLAN1_FLAGS
  },
  PLAN2_LIVE_EYE: {
    id: 'PLAN2_LIVE_EYE',
    label: 'Plan 2 — Live Eye (Owner Surveillance)',
    shortName: 'Live Eye',
    tagline: 'Up to 3 Counters + Hybrid Edge Sync + Register Spy + Shift Audit + Owner WhatsApp',
    monthlyPriceBhd: 29,
    setupFeeBhd: 95,
    maxCounters: 3,
    supplierBillLimit: 0,
    deploymentMode: 'HYBRID_EDGE',
    includesManagedAccountant: false,
    defaultFlags: PLAN2_FLAGS
  },
  PLAN3_AUTOPILOT: {
    id: 'PLAN3_AUTOPILOT',
    label: 'Plan 3 — Auto-Pilot & VAT Compliance',
    shortName: 'Auto-Pilot',
    tagline: 'Up to 5 Counters + NBR VAT + 2-Way WhatsApp Approvals + Auto Recovery + Direct PWA',
    monthlyPriceBhd: 69,
    setupFeeBhd: 150,
    maxCounters: 5,
    supplierBillLimit: 50,
    deploymentMode: 'HYBRID_EDGE',
    includesManagedAccountant: true,
    defaultFlags: PLAN3_FLAGS
  },
  ENTERPRISE: {
    id: 'ENTERPRISE',
    label: 'Enterprise — Owner Freedom + AI/IoT Fleet',
    shortName: 'Enterprise',
    tagline: 'Unlimited Counters & Bills + Dedicated Accountant Pod + AI/IoT + Multi-Branch Fleet',
    monthlyPriceBhd: 139,
    setupFeeBhd: 299,
    maxCounters: 99,
    supplierBillLimit: -1,
    deploymentMode: 'HYBRID_EDGE',
    includesManagedAccountant: true,
    defaultFlags: ENTERPRISE_FLAGS
  }
};

export const ORDERED_TIER_IDS: PlanTierId[] = [
  'PLAN1_STARTER',
  'PLAN2_LIVE_EYE',
  'PLAN3_AUTOPILOT',
  'ENTERPRISE'
];

/** Normalizes legacy or alias tier strings into canonical PlanTierId values. */
export function normalizePlanTier(raw?: string | null): PlanTierId {
  const clean = String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '_');

  if (clean === 'PLAN1_STARTER' || clean === 'PLAN1' || clean === 'STARTER') {
    return 'PLAN1_STARTER';
  }
  if (clean === 'PLAN2_LIVE_EYE' || clean === 'PLAN2' || clean === 'LIVE_EYE' || clean === 'GROWTH') {
    return 'PLAN2_LIVE_EYE';
  }
  if (
    clean === 'PLAN3_AUTOPILOT' ||
    clean === 'PLAN3' ||
    clean === 'AUTOPILOT' ||
    clean === 'SAAS_PRO' ||
    clean === 'PRO'
  ) {
    return 'PLAN3_AUTOPILOT';
  }
  if (
    clean === 'ENTERPRISE' ||
    clean === 'FOUNDER_FLAGSHIP' ||
    clean === 'OWNER_FREEDOM' ||
    clean === 'PLAN4'
  ) {
    return 'ENTERPRISE';
  }
  return 'PLAN1_STARTER';
}

/** Returns the full canonical tier preset object for a tier identifier. */
export function getTierPreset(raw?: string | null): TierPreset {
  return TIER_PRESETS[normalizePlanTier(raw)];
}

/** Returns a mutable copy of default feature flags for the given tier with optional overrides. */
export function buildTierFeatureFlags(
  rawTier?: string | null,
  overrides?: Record<string, boolean>
): TierEntitlementFlags & Record<string, boolean> {
  const preset = getTierPreset(rawTier);
  return {
    ...preset.defaultFlags,
    ...(overrides || {})
  };
}

/** Sanitizes white-label store brand identity fields submitted during provisioning or updates. */
export function sanitizeBrandProfile(
  raw: any,
  storeNameFallback: string,
  ownerPhoneFallback = ''
): StoreBrandProfile {
  const clean = (v: unknown, maxLen: number, fallback = '') =>
    String(v ?? fallback)
      .replace(/[\r\n\t]+/g, ' ')
      .trim()
      .slice(0, maxLen);

  return {
    displayName: clean(raw?.displayName, 80, storeNameFallback),
    tagline: clean(raw?.tagline, 120, 'Fresh Daily Supermarket & Khata Ledger'),
    phone: clean(raw?.phone, 32, ownerPhoneFallback),
    whatsappSender: clean(raw?.whatsappSender, 32, ownerPhoneFallback),
    crNumber: clean(raw?.crNumber, 40, ''),
    vatTrn: clean(raw?.vatTrn, 40, ''),
    benefitPayIban: clean(raw?.benefitPayIban, 48, ''),
    currencyCode: clean(raw?.currencyCode, 8, 'BHD') || 'BHD',
    countryCode: clean(raw?.countryCode, 8, 'BH') || 'BH',
    accentColor: clean(raw?.accentColor, 16, '#10b981') || '#10b981'
  };
}
