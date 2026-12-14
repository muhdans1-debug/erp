import { createClient } from '@libsql/client/web';

export type DbClient = ReturnType<typeof createClient>;

export interface StoreBrandProfile {
  displayName: string;
  tagline: string;
  phone: string;
  whatsappSender: string;
  crNumber: string;
  vatTrn: string;
  benefitPayIban: string;
  benefitPayMobile?: string;
  benefitPayAccountName?: string;
  currencyCode: string;
  countryCode: string;
  accentColor: string;
}

export interface StoreRuntimeConfig {
  storeId: string;
  tenantId: string;
  storeName: string;
  region: string;
  licensed: boolean;
  billingStatus?: string;
  trialEndsAt?: string | null;
  activeSeatCount?: number;
  provisioningSource?: string;
  planTier: string;
  deploymentMode: string;
  maxCounters: number;
  supplierBillLimit: number;
  tursoDbUrl: string | null;
  tursoAuthToken: string | null;
  brandProfile: StoreBrandProfile;
  featureFlags: Record<string, boolean>;
  db: DbClient;
  isDefaultFlagship?: boolean;
}

export const DEFAULT_FLAGSHIP_BRAND: StoreBrandProfile = {
  displayName: 'Layali Askar Supermarket',
  tagline: 'Fresh Daily Supermarket & Khata Ledger',
  phone: '+973 3341 9252',
  whatsappSender: '+97333419252',
  crNumber: '',
  vatTrn: '',
  benefitPayIban: 'BH77SBIN02740045310001',
  benefitPayMobile: '+973 33843855',
  benefitPayAccountName: 'layali sbi',
  currencyCode: 'BHD',
  countryCode: 'BH',
  accentColor: '#10b981'
};

export interface Env {
  TURSO_URL: string;
  TURSO_AUTH_TOKEN: string;
  CUSTOMER_STREAM_HUB?: DurableObjectNamespace;
  CONTROL_API?: Fetcher;
  ENVIRONMENT?: string;
  DEFAULT_TENANT_ID?: string;
  DEFAULT_STORE_ID?: string;
  PRODUCE_BUCKET?: R2Bucket;
  MANAGER_PIN?: string;
  DEV_SECRET?: string;
  MANAGER_SECRET?: string;
  POS_AUTH_SECRET?: string;
  DR_SYNC_SECRET?: string;
  DEVICE_TOKEN_SECRET?: string;
  BENEFIT_WEBHOOK_SECRET?: string;
  WHATSAPP_TOKEN?: string;
  WHATSAPP_PHONE_NUMBER_ID?: string;
  WHATSAPP_WABA_ID?: string;
  WHATSAPP_SENDER_PHONE?: string;
  WHATSAPP_PWA_BASE_URL?: string;
  WHATSAPP_WEBHOOK_VERIFY_TOKEN?: string;
}

let cachedClient: DbClient | null = null;
let cachedToken: string | null = null;

const tenantClientPool = new Map<string, DbClient>();
const storeRuntimeCache = new Map<string, { config: StoreRuntimeConfig; expiresAt: number }>();

/**
 * Creates or retrieves a cached lightweight HTTP LibSQL client tuned for Cloudflare Worker edge execution.
 */
export function getDb(env: Env): DbClient {
  if (!env.TURSO_URL || !env.TURSO_AUTH_TOKEN) {
    throw new Error('TURSO_URL and TURSO_AUTH_TOKEN must be configured in environment bindings.');
  }

  if (cachedClient && cachedToken === env.TURSO_AUTH_TOKEN) {
    return cachedClient;
  }

  cachedToken = env.TURSO_AUTH_TOKEN;
  cachedClient = createClient({
    url: env.TURSO_URL,
    authToken: env.TURSO_AUTH_TOKEN,
  });

  return cachedClient;
}

/**
 * Resolves a Store-isolated Turso LibSQL client and white-label brand configuration via Control Plane binding.
 * Guarantees Store #1 (store_askar_01) uses env.TURSO_URL directly with zero external hop or runtime impact.
 */
export async function resolveStoreRuntime(
  c: { env: Env },
  requestedStoreId: string
): Promise<{ status: 'ok'; runtime: StoreRuntimeConfig } | { status: 'not_found' | 'suspended' | 'misconfigured'; error: string }> {
  const defaultStoreId = c.env.DEFAULT_STORE_ID || 'store_askar_01';
  const defaultTenantId = c.env.DEFAULT_TENANT_ID || 'tenant_askar_01';
  const cleanId = String(requestedStoreId || defaultStoreId).trim();

  if (!cleanId || cleanId === defaultStoreId) {
    return {
      status: 'ok',
      runtime: {
        storeId: defaultStoreId,
        tenantId: defaultTenantId,
        storeName: DEFAULT_FLAGSHIP_BRAND.displayName,
        region: 'Bahrain',
        licensed: true,
        planTier: 'PLAN3_AUTOPILOT',
        deploymentMode: 'HYBRID_EDGE',
        maxCounters: 5,
        supplierBillLimit: 50,
        tursoDbUrl: c.env.TURSO_URL,
        tursoAuthToken: null,
        brandProfile: DEFAULT_FLAGSHIP_BRAND,
        featureFlags: {},
        db: getDb(c.env),
        isDefaultFlagship: true
      }
    };
  }

  const now = Date.now();
  const cached = storeRuntimeCache.get(cleanId);
  if (cached && now < cached.expiresAt) {
    if (!cached.config.licensed) {
      return { status: 'suspended', error: 'Store subscription suspended.' };
    }
    return { status: 'ok', runtime: cached.config };
  }

  const controlApi = c.env.CONTROL_API;
  if (!controlApi) {
    return { status: 'misconfigured', error: 'CONTROL_API service binding missing for multi-tenant routing.' };
  }

  try {
    const res = await controlApi.fetch(
      `https://control-internal/internal/store-runtime?storeId=${encodeURIComponent(cleanId)}`,
      { signal: AbortSignal.timeout(2500) }
    );
    if (res.status === 404) {
      return { status: 'not_found', error: `Store '${cleanId}' is not provisioned.` };
    }
    if (!res.ok) {
      return { status: 'misconfigured', error: `Control runtime lookup failed (${res.status}).` };
    }
    const data = (await res.json()) as any;
    if (!data?.success || !data?.tursoDbUrl || !data?.tursoAuthToken) {
      return { status: 'misconfigured', error: 'Provisioned store is missing Turso credentials.' };
    }

    const httpUrl = String(data.tursoDbUrl).replace(/^libsql:\/\//i, 'https://');
    const authToken = String(data.tursoAuthToken);
    const poolKey = `${httpUrl}|${authToken}`;
    let client = tenantClientPool.get(poolKey);
    if (!client) {
      client = createClient({ url: httpUrl, authToken });
      if (tenantClientPool.size > 150) tenantClientPool.clear();
      tenantClientPool.set(poolKey, client);
    }

    const brandProfile: StoreBrandProfile = {
      ...DEFAULT_FLAGSHIP_BRAND,
      displayName: String(data.brandProfile?.displayName || data.storeName || cleanId),
      tagline: String(data.brandProfile?.tagline || 'Fresh Daily Supermarket & Khata Ledger'),
      phone: String(data.brandProfile?.phone || ''),
      whatsappSender: String(data.brandProfile?.whatsappSender || data.brandProfile?.phone || ''),
      crNumber: String(data.brandProfile?.crNumber || ''),
      vatTrn: String(data.brandProfile?.vatTrn || ''),
      benefitPayIban: String(data.brandProfile?.benefitPayIban || ''),
      benefitPayMobile: String(data.brandProfile?.phone || ''),
      benefitPayAccountName: String(data.brandProfile?.displayName || data.storeName || cleanId),
      currencyCode: String(data.brandProfile?.currencyCode || 'BHD'),
      countryCode: String(data.brandProfile?.countryCode || 'BH'),
      accentColor: String(data.brandProfile?.accentColor || '#10b981')
    };

    const config: StoreRuntimeConfig = {
      storeId: String(data.storeId),
      tenantId: String(data.tenantId),
      storeName: String(data.storeName || brandProfile.displayName),
      region: String(data.region || 'Bahrain'),
      licensed: Boolean(data.licensed),
      billingStatus: String(data.billingStatus || 'ACTIVE'),
      trialEndsAt: data.trialEndsAt ? String(data.trialEndsAt) : null,
      activeSeatCount: Number(data.activeSeatCount ?? 0),
      provisioningSource: String(data.provisioningSource || 'FOUNDER'),
      planTier: String(data.planTier || 'PLAN1_STARTER'),
      deploymentMode: String(data.deploymentMode || 'SERVERLESS'),
      maxCounters: Number(data.maxCounters || 1),
      supplierBillLimit: Number(data.supplierBillLimit ?? 0),
      tursoDbUrl: httpUrl,
      tursoAuthToken: authToken,
      brandProfile,
      featureFlags: (data.featureFlags && typeof data.featureFlags === 'object') ? data.featureFlags : {},
      db: client,
      isDefaultFlagship: false
    };

    storeRuntimeCache.set(cleanId, { config, expiresAt: now + 60_000 });
    storeRuntimeCache.set(config.storeId, { config, expiresAt: now + 60_000 });
    if (storeRuntimeCache.size > 200) storeRuntimeCache.clear();

    if (!config.licensed) {
      return { status: 'suspended', error: 'Store subscription suspended.' };
    }
    return { status: 'ok', runtime: config };
  } catch (err: any) {
    return { status: 'misconfigured', error: err?.message || 'Store runtime lookup timed out.' };
  }
}

/**
 * Returns the active store's isolated LibSQL DB client resolved by tenantMiddleware,
 * falling back cleanly to Store #1's static env binding.
 */
export function getRequestDb(c: any): DbClient {
  const storeDb = c?.get?.('storeDb') as DbClient | undefined;
  return storeDb || getDb(c.env);
}

/**
 * Returns the active store's white-label brand profile (defaulting cleanly to Store #1's Layali branding).
 */
export function getStoreBrand(c: any): StoreBrandProfile {
  return (c?.get?.('storeBrand') as StoreBrandProfile | undefined) || DEFAULT_FLAGSHIP_BRAND;
}
