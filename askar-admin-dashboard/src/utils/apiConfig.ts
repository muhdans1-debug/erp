const ENV_EDGE_API_URL = (
  (import.meta as any)?.env?.VITE_EDGE_API_URL ||
  (import.meta as any)?.env?.VITE_API_BASE ||
  (import.meta as any)?.env?.VITE_API_URL ||
  ''
)
  .trim()
  .replace(/\/$/, '');

export const DEFAULT_EDGE_API_URL =
  ENV_EDGE_API_URL && !ENV_EDGE_API_URL.includes('askar-khata-pwa.vercel.app')
    ? ENV_EDGE_API_URL
    : 'https://askar-edge-api.layali-askar-pos.workers.dev';
export const CLOUD_GATEWAY_URL = DEFAULT_EDGE_API_URL;
export const LAN_SERVER_URL =
  ((import.meta as any)?.env?.VITE_LAN_SERVER_URL || 'http://192.168.8.45:3000').trim().replace(/\/$/, '');
export const TAILSCALE_SERVER_URL =
  ((import.meta as any)?.env?.VITE_TAILSCALE_SERVER_URL || 'http://100.105.187.46:3000').trim().replace(/\/$/, '');
export const DEFAULT_STORE_ID =
  ((import.meta as any)?.env?.VITE_DEFAULT_STORE_ID || 'store_askar_01').trim() || 'store_askar_01';

const STORE_ID_KEY = 'askar_pos_store_id';
const STORE_NAME_KEY = 'askar_pos_store_name';
const TERMINAL_ID_KEY = 'askar_pos_terminal_id';

export function isCloudHostedOrigin(): boolean {
  if (typeof window === 'undefined') return false;
  const host = window.location.hostname;
  const isLocalHost = host === 'localhost' || host === '127.0.0.1' || host === '0.0.0.0';
  return window.location.protocol === 'https:' || !isLocalHost;
}

export function getQueryPin(): string {
  if (typeof window === 'undefined') return '';
  try {
    const params = new URLSearchParams(window.location.search);
    return (params.get('pin') || params.get('auth') || '').trim();
  } catch {
    return '';
  }
}

/**
 * Resolves the active store ID (?store= -> localStorage -> Store #1 default).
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
      const qStoreName = (params.get('storeName') || '').trim();
      if (qStoreName) {
        localStorage.setItem(STORE_NAME_KEY, qStoreName);
      }
      return qStore;
    }
    const saved = localStorage.getItem(STORE_ID_KEY);
    if (saved && /^[a-zA-Z0-9_-]{1,48}$/.test(saved)) {
      return saved;
    }
  } catch {}
  return DEFAULT_STORE_ID;
}

export function getActiveStoreName(): string {
  if (typeof window === 'undefined') return 'Askar Command';
  const id = getActiveStoreId();
  if (id === DEFAULT_STORE_ID) return 'Askar Command';
  return localStorage.getItem(STORE_NAME_KEY) || id;
}

export function getActiveTerminalId(): string {
  if (typeof window === 'undefined') return 'R01';
  try {
    const params = new URLSearchParams(window.location.search);
    const qTerminal = (params.get('terminal') || params.get('terminalId') || '').trim();
    if (qTerminal && /^[a-zA-Z0-9_-]{1,24}$/.test(qTerminal)) {
      localStorage.setItem(TERMINAL_ID_KEY, qTerminal);
      return qTerminal;
    }
  } catch {}
  return (localStorage.getItem(TERMINAL_ID_KEY) || 'R01').trim() || 'R01';
}

export function clearActiveStoreBinding() {
  if (typeof window === 'undefined') return;
  localStorage.removeItem(STORE_ID_KEY);
  localStorage.removeItem(STORE_NAME_KEY);
  localStorage.removeItem('askar_admin_tier_entitlements_v1');
}

export async function verifyAndConnectStore(
  rawStoreSlugOrId: string,
  mode: 'serverless' | 'local' = 'serverless'
) {
  const cleanInput = String(rawStoreSlugOrId || '').trim();
  if (!cleanInput) throw new Error('Enter Store ID or Slug');
  const res = await fetch(
    `${DEFAULT_EDGE_API_URL}/api/store/config?store=${encodeURIComponent(cleanInput)}`,
    { headers: { 'x-store-id': cleanInput }, signal: AbortSignal.timeout(6000) }
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.success) {
    throw new Error(data?.error || `Store '${cleanInput}' not found.`);
  }
  const resolvedId = String(data.storeId || cleanInput);
  const resolvedName = String(data?.brandProfile?.displayName || resolvedId);
  localStorage.setItem(STORE_ID_KEY, resolvedId);
  localStorage.setItem(STORE_NAME_KEY, resolvedName);
  setMasterEndpoint(mode === 'local' ? 'http://localhost:3000' : DEFAULT_EDGE_API_URL);
  if (data.featureFlags) {
    try {
      localStorage.setItem(
        'askar_admin_tier_entitlements_v1',
        JSON.stringify({ storeId: resolvedId, planTier: data.planTier || 'PLAN1_STARTER', flags: data.featureFlags })
      );
    } catch {}
  }
  return { storeId: resolvedId, storeName: resolvedName, planTier: data.planTier || 'PLAN1_STARTER' };
}

export function normalizeServerUrl(input: string): string {
  let clean = (input || '').trim();
  if (!clean || clean.includes('askar-khata-pwa.vercel.app')) return DEFAULT_EDGE_API_URL;
  if (!clean.startsWith('http://') && !clean.startsWith('https://')) {
    const isDomain = clean.includes('.workers.dev') || clean.includes('.app') || clean.includes('.com') || clean.includes('.dev') || clean.includes('.net');
    clean = isDomain ? `https://${clean}` : `http://${clean}:3000`;
  }
  return clean.replace(/\/$/, '');
}

export function setMasterEndpoint(url: string): string {
  const normalized = normalizeServerUrl(url);
  if (typeof window !== 'undefined') {
    localStorage.setItem('master_server_url', normalized);
    localStorage.removeItem('server_ip');
  }
  return normalized;
}

export function getResilientApiCandidates(): string[] {
  const isCustomStore = getActiveStoreId() !== DEFAULT_STORE_ID;
  const isHttps = typeof window !== 'undefined' && window.location.protocol === 'https:';
  let queryApi = '';
  try {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const rawQ = (params.get('api') || params.get('edgeApi') || params.get('edgeUrl') || '').trim();
      if (rawQ) queryApi = normalizeServerUrl(rawQ);
    }
  } catch {}

  const custom = (typeof window !== 'undefined' && (localStorage.getItem('master_server_url') || localStorage.getItem('server_ip'))) || '';
  const cleanCustom = custom && custom.trim() && !custom.includes('askar-khata-pwa.vercel.app')
    ? normalizeServerUrl(custom)
    : '';

  return [
    queryApi,
    cleanCustom,
    isCustomStore || isHttps ? '' : TAILSCALE_SERVER_URL,
    isCustomStore || isHttps ? '' : LAN_SERVER_URL,
    isHttps ? '' : 'http://localhost:3000',
    DEFAULT_EDGE_API_URL
  ]
    .filter((val) => Boolean(val) && (!isHttps || !val.startsWith('http://')))
    .filter((val, idx, arr): val is string => Boolean(val) && arr.indexOf(val) === idx);
}

export function getApiBaseUrl(): string {
  if (typeof window === 'undefined') return DEFAULT_EDGE_API_URL;
  const isHttps = window.location.protocol === 'https:';

  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get('resetApi') === '1' || params.get('mode') === 'cloud') {
      localStorage.removeItem('master_server_url');
      localStorage.removeItem('server_ip');
      return DEFAULT_EDGE_API_URL;
    }
    const qApi = (params.get('api') || params.get('edgeApi') || params.get('edgeUrl') || '').trim();
    if (qApi) {
      const normalized = normalizeServerUrl(qApi);
      if (!isHttps || !normalized.startsWith('http://')) {
        localStorage.setItem('master_server_url', normalized);
        return normalized;
      }
    }
  } catch {}

  const custom = localStorage.getItem('master_server_url') || localStorage.getItem('server_ip');
  if (custom && custom.trim()) {
    if (custom.includes('askar-khata-pwa.vercel.app')) {
      localStorage.setItem('master_server_url', DEFAULT_EDGE_API_URL);
      return DEFAULT_EDGE_API_URL;
    }
    const normalized = normalizeServerUrl(custom);
    if (!isHttps || !normalized.startsWith('http://')) {
      return normalized;
    }
  }

  if (window.location.origin) {
    const isLocalhost = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1' || window.location.hostname === '0.0.0.0';
    if (window.location.port === '3000' && !window.location.origin.startsWith('file:')) {
      return window.location.origin.replace(/\/$/, '');
    }
    if (isLocalhost) {
      return 'http://localhost:3000';
    }
  }

  return DEFAULT_EDGE_API_URL;
}

/**
 * Resolves a valid WebSocket URL for the active backend.
 * Returns null on Cloudflare Workers Edge or mixed-content HTTPS origins where :3000 WS is unavailable.
 */
export function getWebSocketUrl(baseOverride?: string): string | null {
  if (typeof window === 'undefined') return null;
  const resolved = (baseOverride || getApiBaseUrl() || '').trim().replace(/\/$/, '');
  if (!resolved || resolved.includes('workers.dev') || resolved.includes('vercel.app')) {
    return null;
  }
  if (window.location.protocol === 'https:' && resolved.startsWith('http://')) {
    return null;
  }
  if (resolved.startsWith('https://')) {
    return `${resolved.replace(/^https:\/\//, 'wss://')}/ws`;
  }
  if (resolved.startsWith('http://')) {
    return `${resolved.replace(/^http:\/\//, 'ws://')}/ws`;
  }
  return null;
}
