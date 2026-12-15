/**
 * Unified Dynamic Server IP & API URL Configuration for Sunmi Fleet & Desktop POS
 * Reads/writes both 'server_ip' and 'master_server_url' in localStorage.
 * Defaults to the Sovereign Cloudflare Edge API Gateway (Serverless, zero laptop dependency).
 */

export const DEFAULT_EDGE_API_URL = 'https://askar-edge-api.layali-askar-pos.workers.dev';
export const CLOUD_GATEWAY_URL = DEFAULT_EDGE_API_URL;
export const DEFAULT_EDGE_HOST = 'askar-edge-api.layali-askar-pos.workers.dev';
export const LAN_SERVER_URL = 'http://192.168.8.45:3000';
export const DEFAULT_STORE_ID = 'store_askar_01';

const STORE_ID_KEY = 'askar_pos_store_id';
const STORE_NAME_KEY = 'askar_pos_store_name';
const STORE_TIER_KEY = 'askar_pos_store_tier';
const TERMINAL_ID_KEY = 'askar_pos_terminal_id';

export function isLocalPosBackendOrigin(): boolean {
  if (typeof window === 'undefined' || !window.location) return false;
  const isCapacitorNative = Boolean((window as any).Capacitor?.isNativePlatform?.());
  if (isCapacitorNative) return false;
  const origin = window.location.origin || '';
  if (!origin || origin === 'null' || origin.startsWith('file:')) return false;
  if (!window.location.protocol.startsWith('http')) return false;
  const port = window.location.port || '';
  // Built/packaged Fastify backend port (e.g. 3000, 3099), never Vite dev servers (5173..5179)
  return Boolean(port && !port.startsWith('517'));
}

/**
 * Resolves active Store ID (?store= query param -> localStorage -> Store #1 flagship default).
 * Guarantees live Store #1 stays untouched when no custom store is bound.
 */
export function getActiveStoreId(): string {
  if (typeof window === 'undefined') return DEFAULT_STORE_ID;
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get('resetStore') === '1') {
      clearActiveStoreBinding();
      return DEFAULT_STORE_ID;
    }
    const qStore = (params.get('store') || params.get('storeId') || '').trim();
    if (qStore && /^[a-zA-Z0-9_-]{1,48}$/.test(qStore)) {
      if (qStore === DEFAULT_STORE_ID || qStore === 'layali' || qStore === 'layali-askar') {
        localStorage.removeItem(STORE_ID_KEY);
        return DEFAULT_STORE_ID;
      }
      localStorage.setItem(STORE_ID_KEY, qStore);
      return qStore;
    }
    const saved = localStorage.getItem(STORE_ID_KEY);
    if (saved && /^[a-zA-Z0-9_-]{1,48}$/.test(saved)) {
      return saved;
    }
    const entRaw = localStorage.getItem('askar_pos_tier_entitlements_v1');
    if (entRaw) {
      const parsed = JSON.parse(entRaw);
      if (parsed?.storeId && /^[a-zA-Z0-9_-]{1,48}$/.test(String(parsed.storeId))) {
        return String(parsed.storeId);
      }
    }
  } catch {}
  return DEFAULT_STORE_ID;
}

export function isIsolatedNonFlagshipStore(): boolean {
  if (typeof window === 'undefined') return false;
  const activeStore = getActiveStoreId();
  if (activeStore && activeStore !== DEFAULT_STORE_ID) return true;
  if (isLocalPosBackendOrigin() && window.location.port !== '3000') return true;
  return false;
}

export function getStoreScopedCacheKey(baseKey: string): string {
  if (typeof window === 'undefined') return baseKey;
  const activeStore = getActiveStoreId();
  const port = window.location?.port || '';
  if (activeStore === DEFAULT_STORE_ID && (!port || port === '3000')) {
    return baseKey;
  }
  return `${baseKey}_${activeStore}_${port || 'default'}`;
}

/**
 * Prevents non-Store-#1 stores or isolated local test ports (e.g. :3099) from falling back
 * to real Store #1 (192.168.8.45:3000 or un-scoped Edge API store_askar_01).
 */
export function filterIsolatedApiCandidates(candidates: Array<string | null | undefined>): string[] {
  const unique = candidates
    .map((v) => String(v || '').trim().replace(/\/$/, ''))
    .filter((v, i, a) => Boolean(v) && a.indexOf(v) === i);

  if (!isIsolatedNonFlagshipStore()) return unique;

  if (isLocalPosBackendOrigin()) {
    const localOrigin = window.location.origin.replace(/\/$/, '');
    return [localOrigin];
  }

  return unique.filter(
    (u) =>
      !u.includes('192.168.8.45') &&
      !u.includes('askar-master.local') &&
      !u.includes('localhost:3000') &&
      !u.includes('127.0.0.1:3000')
  );
}

export function getActiveStoreName(): string {
  if (typeof window === 'undefined') return 'Layali Supermarket';
  const id = getActiveStoreId();
  if (id === DEFAULT_STORE_ID) return 'Layali Supermarket';
  return localStorage.getItem(STORE_NAME_KEY) || id;
}

export function getActiveTerminalId(): string {
  if (typeof window === 'undefined') return 'R01';
  return (localStorage.getItem(TERMINAL_ID_KEY) || 'R01').trim() || 'R01';
}

export function setActiveStoreBinding(opts: {
  storeId: string;
  storeName?: string;
  planTier?: string;
  terminalId?: string;
  serverUrl?: string;
}) {
  if (typeof window === 'undefined') return;
  const cleanId = String(opts.storeId || DEFAULT_STORE_ID).trim();
  if (!cleanId || cleanId === DEFAULT_STORE_ID) {
    clearActiveStoreBinding();
    return;
  }
  localStorage.setItem(STORE_ID_KEY, cleanId);
  if (opts.storeName) localStorage.setItem(STORE_NAME_KEY, opts.storeName.trim());
  if (opts.planTier) localStorage.setItem(STORE_TIER_KEY, opts.planTier.trim());
  if (opts.terminalId) localStorage.setItem(TERMINAL_ID_KEY, opts.terminalId.trim());
  if (opts.serverUrl) setServerIp(opts.serverUrl);
}

export function clearActiveStoreBinding() {
  if (typeof window === 'undefined') return;
  localStorage.removeItem(STORE_ID_KEY);
  localStorage.removeItem(STORE_NAME_KEY);
  localStorage.removeItem(STORE_TIER_KEY);
  localStorage.removeItem('askar_pos_tier_entitlements_v1');
}

export async function verifyAndConnectStore(
  rawStoreSlugOrId: string,
  opts: { terminalId?: string; mode?: 'serverless' | 'local'; customUrl?: string } = {}
) {
  const cleanInput = String(rawStoreSlugOrId || '').trim();
  if (!cleanInput) {
    throw new Error('Please enter your Store ID or Slug (e.g. alnoor-riffa).');
  }
  const targetGateway =
    opts.mode === 'local'
      ? (opts.customUrl || 'http://localhost:3000').replace(/\/$/, '')
      : DEFAULT_EDGE_API_URL;

  const res = await fetch(
    `${DEFAULT_EDGE_API_URL}/api/store/config?store=${encodeURIComponent(cleanInput)}`,
    {
      headers: { 'x-store-id': cleanInput },
      signal: AbortSignal.timeout(6000)
    }
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.success) {
    throw new Error(data?.error || `Store '${cleanInput}' not found (${res.status}).`);
  }

  const resolvedId = String(data.storeId || cleanInput);
  const resolvedName = String(data?.brandProfile?.displayName || resolvedId);
  const resolvedTier = String(data.planTier || 'PLAN1_STARTER');

  // Purge stale snapshots from previous store before switching
  try {
    localStorage.removeItem('askar_cached_employees');
    localStorage.removeItem('askar_customer_fast_snapshot');
    localStorage.removeItem('askar_pos_tier_entitlements_v1');
  } catch {}

  setActiveStoreBinding({
    storeId: resolvedId,
    storeName: resolvedName,
    planTier: resolvedTier,
    terminalId: opts.terminalId || 'R01',
    serverUrl: targetGateway
  });

  if (data.featureFlags) {
    try {
      localStorage.setItem(
        'askar_pos_tier_entitlements_v1',
        JSON.stringify({ storeId: resolvedId, planTier: resolvedTier, flags: data.featureFlags })
      );
    } catch {}
  }

  return {
    storeId: resolvedId,
    storeName: resolvedName,
    planTier: resolvedTier,
    deploymentMode: data.deploymentMode || 'SERVERLESS',
    gatewayUrl: targetGateway
  };
}

export function getResilientApiCandidates(): string[] {
  const activeStore = getActiveStoreId();
  const isCustomStore = activeStore !== DEFAULT_STORE_ID;
  const custom = (typeof window !== 'undefined' && (localStorage.getItem('master_server_url') || localStorage.getItem('server_ip'))) || '';
  let cleanCustom = '';
  if (custom && custom.trim() && !custom.includes('askar-khata-pwa.vercel.app')) {
    cleanCustom = custom.trim();
    if (!cleanCustom.startsWith('http://') && !cleanCustom.startsWith('https://')) {
      cleanCustom = cleanCustom.includes('.') ? `https://${cleanCustom}` : `http://${cleanCustom}:3000`;
    }
  }

  // Auto-detect browser origin ONLY when running directly from a real Fastify POS backend (:3000, :3099)
  // NEVER treat Capacitor WebView (http://localhost) or Vite/static frontends as a backend API candidate!
  const isCapacitorNative =
    typeof window !== 'undefined' && Boolean((window as any).Capacitor?.isNativePlatform?.());
  const originCandidate =
    isLocalPosBackendOrigin() && typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin.replace(/\/$/, '')
      : '';

  const isLocalHostMachine =
    !isCapacitorNative &&
    typeof window !== 'undefined' &&
    (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');

  // FAST LOCAL RETAIL PRIORITY: Isolated local backend or custom SaaS store never falls back to Store #1 192.168.8.45
  return filterIsolatedApiCandidates([
    originCandidate,
    isLocalHostMachine && !isLocalPosBackendOrigin() ? 'http://localhost:3000' : '',
    isCustomStore ? '' : LAN_SERVER_URL,
    cleanCustom,
    DEFAULT_EDGE_API_URL
  ]);
}

export function getServerIp(): string {
  if (typeof window === 'undefined') return DEFAULT_EDGE_HOST;
  if (isLocalPosBackendOrigin() && window.location.hostname) {
    return window.location.hostname;
  }
  const custom = localStorage.getItem('server_ip') || localStorage.getItem('master_server_url');
  if (custom && custom.trim()) {
    if (custom.includes('askar-khata-pwa.vercel.app')) {
      localStorage.setItem('master_server_url', DEFAULT_EDGE_API_URL);
      localStorage.setItem('server_ip', DEFAULT_EDGE_HOST);
      return DEFAULT_EDGE_HOST;
    }
    return custom
      .trim()
      .replace(/^https?:\/\//, '')
      .replace(/:[0-9]+.*$/, '')
      .replace(/\/.*$/, '');
  }
  return DEFAULT_EDGE_HOST;
}

export function getApiBaseUrl(): string {
  if (typeof window === 'undefined') return DEFAULT_EDGE_API_URL;

  // 1. Web Browser / Laptop Direct Host Auto-Detection:
  // If app is running directly from the local POS backend (e.g. :3000, :3099),
  // ALWAYS prefer this exact origin and avoid cross-port/cloud Store #1 leaks!
  if (isLocalPosBackendOrigin()) {
    return window.location.origin.replace(/\/$/, '');
  }

  const custom = localStorage.getItem('master_server_url') || localStorage.getItem('server_ip');
  if (custom && custom.trim()) {
    let clean = custom.trim();
    // If stale localStorage pointed to Vercel PWA frontend, force upgrade to Edge API
    if (clean.includes('askar-khata-pwa.vercel.app')) {
      localStorage.setItem('master_server_url', DEFAULT_EDGE_API_URL);
      localStorage.setItem('server_ip', DEFAULT_EDGE_HOST);
      return DEFAULT_EDGE_API_URL;
    }
    if (!clean.startsWith('http://') && !clean.startsWith('https://')) {
      if (clean.includes('.workers.dev') || clean.includes('.app') || clean.includes('.com') || clean.includes('.dev') || clean.includes('.net')) {
        clean = `https://${clean}`;
      } else {
        clean = `http://${clean}`;
      }
    }
    const isDomain = clean.includes('.workers.dev') || clean.includes('.app') || clean.includes('.com') || clean.includes('.dev') || clean.includes('.net');
    const isHttps = clean.startsWith('https://');

    // Only append port 3000 to raw IP or localhost if not HTTPS or domain
    if (!isDomain && !isHttps && !clean.includes(':', 7)) {
      clean = `${clean}:3000`;
    }
    return clean.replace(/\/$/, '');
  }

  // 2. Explicit build-time environment target (e.g. staging CI builds via VITE_API_BASE_URL)
  const envApiBase = (import.meta as any).env?.VITE_API_BASE_URL;
  if (envApiBase && typeof envApiBase === 'string' && envApiBase.trim()) {
    return envApiBase.trim().replace(/\/$/, '');
  }

  // 3. Local Vite dev safety: isolate localhost:5173 tests to local :3000 instead of production Edge
  if ((import.meta as any).env?.DEV && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')) {
    return 'http://localhost:3000';
  }

  return DEFAULT_EDGE_API_URL;
}

export function setServerIp(input: string): string {
  let clean = (input || '').trim();
  if (!clean || clean.includes('askar-khata-pwa.vercel.app')) clean = DEFAULT_EDGE_API_URL;

  if (!clean.startsWith('http://') && !clean.startsWith('https://')) {
    if (clean.includes('.workers.dev') || clean.includes('.app') || clean.includes('.com') || clean.includes('.dev') || clean.includes('.net')) {
      clean = `https://${clean}`;
    } else {
      clean = `http://${clean}`;
    }
  }

  const isDomain = clean.includes('.workers.dev') || clean.includes('.app') || clean.includes('.com') || clean.includes('.dev') || clean.includes('.net');
  const isHttps = clean.startsWith('https://');

  if (!isDomain && !isHttps && !clean.includes(':', 7)) {
    clean = `${clean}:3000`;
  }
  clean = clean.replace(/\/$/, '');

  const rawIp = clean
    .replace(/^https?:\/\//, '')
    .replace(/:[0-9]+.*$/, '')
    .replace(/\/.*$/, '');

  localStorage.setItem('master_server_url', clean);
  localStorage.setItem('server_ip', rawIp);

  return clean;
}

/**
 * Autonomous Subnet & mDNS Probe Scanner
 * Sweeps the local subnet and mDNS host to locate the Master PC when the store router
 * reassigns its IP address via DHCP. Updates localStorage silently once found.
 */
let isDiscoveryRunning = false;

export async function discoverMasterServerIp(): Promise<string | null> {
  if (typeof window === 'undefined') return null;
  if (isIsolatedNonFlagshipStore() && isLocalPosBackendOrigin()) {
    return window.location.origin.replace(/\/$/, '');
  }
  // If explicitly configured for Sovereign Cloud Gateway, preserve cloud independence
  const currentTarget = localStorage.getItem('master_server_url') || '';
  if (currentTarget.includes('workers.dev') || currentTarget.includes('layali-askar-pos')) {
    return DEFAULT_EDGE_API_URL;
  }
  if (isDiscoveryRunning) return null;
  isDiscoveryRunning = true;

  try {
    const candidates = [
      'http://askar-master.local:3000',
      LAN_SERVER_URL,
      'http://192.168.8.45:3000',
      'http://192.168.8.2:3000',
      'http://192.168.8.3:3000',
      'http://192.168.8.4:3000',
      'http://192.168.8.5:3000',
      'http://192.168.8.6:3000',
      'http://192.168.8.8:3000',
      'http://192.168.8.9:3000',
      'http://192.168.8.10:3000',
      'http://192.168.8.15:3000',
      'http://192.168.8.20:3000',
      'http://192.168.8.50:3000',
      'http://192.168.8.100:3000',
      'http://localhost:3000'
    ];

    const probeUrl = async (base: string): Promise<string | null> => {
      try {
        const ctrl = new AbortController();
        const timeout = setTimeout(() => ctrl.abort(), 1200);
        const res = await fetch(`${base}/api/health`, { signal: ctrl.signal });
        clearTimeout(timeout);
        if (res.ok) {
          const data = await res.json().catch(() => ({}));
          if (data.service === 'Askar-POS-Master' || data.status === 'ok') {
            return base;
          }
        }
      } catch (_) {}
      return null;
    };

    const results = await Promise.allSettled(candidates.map((c) => probeUrl(c)));
    for (const r of results) {
      if (r.status === 'fulfilled' && r.value) {
        const found = r.value;
        setServerIp(found);
        console.log(`📡 [Auto-Discovery] Master POS located dynamically at: ${found}`);
        return found;
      }
    }
    return null;
  } finally {
    isDiscoveryRunning = false;
  }
}

