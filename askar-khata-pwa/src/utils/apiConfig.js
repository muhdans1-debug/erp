/**
 * apiConfig.js - Unified Resilient API Client for Layali Khata
 * Seamlessly routes requests whether on standalone Android APK, 4G/5G mobile, or Vercel Web.
 */

import { isApk } from './platform';
import { reportClientTelemetry } from './telemetryBeacon';

export const EDGE_API_URL = 'https://askar-edge-api.layali-askar-pos.workers.dev';
export const VERCEL_API_URL = 'https://askar-khata-pwa.vercel.app';
export const LAN_SERVER_URL = 'http://192.168.8.45:3000';
export const TAILSCALE_SERVER_URL = 'http://100.105.187.46:3000';

export const DEFAULT_STORE_ID = 'store_askar_01';

export const DEFAULT_STORE_BRAND = {
  storeId: DEFAULT_STORE_ID,
  displayName: 'LAYALI SUPERMARKET',
  shortBadge: 'LAYALI',
  khataHeader: 'Layali Khata',
  arabicName: 'أسواق ليالي',
  legalName: 'LAYALI AL-KHARIF SUPERMARKET W.L.L.',
  phone: '+97317000000',
  whatsapp: '97333419252',
  crNumber: '12345-1',
  vatTrn: '200000000000002',
  addressShort: 'Block 951 Askar'
};

/**
 * Resolves the active multi-tenant Store ID / slug from ?store= or sessionStorage,
 * defaulting cleanly to Flagship Store #1 (store_askar_01) with zero impact on existing users.
 */
export function getActiveStoreId() {
  if (typeof window === 'undefined') return DEFAULT_STORE_ID;
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get('resetStore') === '1') {
      sessionStorage.removeItem('askar_active_store_id');
      return DEFAULT_STORE_ID;
    }
    const qStore = (params.get('store') || params.get('storeId') || '').trim();
    if (qStore && /^[a-zA-Z0-9_-]{1,48}$/.test(qStore)) {
      if (qStore === DEFAULT_STORE_ID || qStore === 'layali' || qStore === 'layali-askar') {
        sessionStorage.removeItem('askar_active_store_id');
        return DEFAULT_STORE_ID;
      }
      sessionStorage.setItem('askar_active_store_id', qStore);
      return qStore;
    }
    const stored = sessionStorage.getItem('askar_active_store_id');
    if (stored && /^[a-zA-Z0-9_-]{1,48}$/.test(stored)) {
      return stored;
    }
  } catch {}
  return DEFAULT_STORE_ID;
}

const brandConfigPromiseCache = new Map();

/**
 * Fetches white-label branding info for non-Store-1 merchants via /api/store/config.
 * Immediately returns DEFAULT_STORE_BRAND for Store #1 without any extra network call.
 */
export async function fetchStoreBrandConfig(storeIdOverride = '') {
  const storeId = storeIdOverride || getActiveStoreId();
  if (!storeId || storeId === DEFAULT_STORE_ID) {
    return DEFAULT_STORE_BRAND;
  }
  if (brandConfigPromiseCache.has(storeId)) {
    return brandConfigPromiseCache.get(storeId);
  }
  const p = (async () => {
    try {
      const res = await fetch(`${EDGE_API_URL}/api/store/config?store=${encodeURIComponent(storeId)}`, {
        headers: { 'x-store-id': storeId },
        cache: 'no-store'
      });
      if (!res.ok) return { ...DEFAULT_STORE_BRAND, storeId };
      const data = await res.json();
      const bp = data?.brandProfile || {};
      const displayName = String(bp.displayName || storeId).trim();
      const shortBadge = displayName.split(/\s+/)[0]?.toUpperCase().slice(0, 12) || 'KHATA';
      const whatsappDigits = String(bp.whatsappSender || bp.phone || '').replace(/\D/g, '');
      return {
        storeId: String(data?.storeId || storeId),
        displayName: displayName.toUpperCase(),
        shortBadge,
        khataHeader: `${displayName} Khata`,
        arabicName: bp.tagline || displayName,
        legalName: displayName.toUpperCase(),
        phone: String(bp.phone || ''),
        whatsapp: whatsappDigits || String(bp.phone || '').replace(/\D/g, ''),
        crNumber: String(bp.crNumber || ''),
        vatTrn: String(bp.vatTrn || ''),
        addressShort: 'Kingdom of Bahrain'
      };
    } catch {
      return { ...DEFAULT_STORE_BRAND, storeId };
    }
  })();
  brandConfigPromiseCache.set(storeId, p);
  return p;
}

export function getApiBaseUrl() {
  if (typeof window === 'undefined') return EDGE_API_URL;

  // Standalone APK or local webview / non-production preview hosts route cleanly to Edge API
  if (
    isApk() ||
    window.location.protocol === 'file:' ||
    (window.location.hostname === 'localhost' && window.location.port !== '3000')
  ) {
    return EDGE_API_URL;
  }

  // Normal web app on Vercel or store LAN uses relative or current origin
  return '';
}

export function apiUrl(path) {
  const base = getApiBaseUrl();
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  return base ? `${base}${cleanPath}` : cleanPath;
}

/**
 * Resolves the local-network present-at-counter beacon URL strictly for the active store.
 * Prevents non-Store-1 tenants and isolated localhost sandboxes from sending beacons to Store #1 (192.168.8.45).
 */
export function getLocalStoreBeaconUrl() {
  if (typeof window === 'undefined' || window.location.protocol !== 'http:') return null;
  const host = window.location.hostname;
  if (host === '127.0.0.1' || host === 'localhost') {
    return `${window.location.origin}/api/khata/present-at-counter`;
  }
  if (getActiveStoreId() === DEFAULT_STORE_ID) {
    return `${LAN_SERVER_URL}/api/khata/present-at-counter`;
  }
  return null;
}

export function getRealtimeStreamUrl(customerId, deviceToken = '') {
  const wsBase = EDGE_API_URL.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
  const params = new URLSearchParams();
  if (deviceToken) params.set('dt', deviceToken);
  const activeStore = getActiveStoreId();
  if (activeStore && activeStore !== DEFAULT_STORE_ID) {
    params.set('storeId', activeStore);
  }
  const qs = params.toString() ? `?${params.toString()}` : '';
  return `${wsBase}/api/khata/${encodeURIComponent(String(customerId || '').trim())}/stream${qs}`;
}

export function getRealtimeSseUrl(customerId, deviceToken = '') {
  const params = new URLSearchParams({ mode: 'sse' });
  if (deviceToken) params.set('dt', deviceToken);
  const activeStore = getActiveStoreId();
  if (activeStore && activeStore !== DEFAULT_STORE_ID) {
    params.set('storeId', activeStore);
  }
  return `${EDGE_API_URL}/api/khata/${encodeURIComponent(String(customerId || '').trim())}/stream?${params.toString()}`;
}

/**
 * Resilient multi-gateway fetch:
 * Attempts primary endpoint, falls back to secondary cloud gateway on network failure.
 */
const EDGE_ONLY_PREFIXES = [
  '/api/khata/bind-phone',
  '/api/khata/bind-status/',
  '/api/khata/verify-pair-token',
  '/api/khata/present-at-counter'
];

export async function resilientApiFetch(path, options = {}) {
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  const activeStore = getActiveStoreId();
  const forceEdge =
    (activeStore && activeStore !== DEFAULT_STORE_ID) ||
    EDGE_ONLY_PREFIXES.some((prefix) => cleanPath.startsWith(prefix)) ||
    /^\/api\/(khata|customers)\/[^/]+\/freeze$/.test(cleanPath);
  const base = forceEdge ? EDGE_API_URL : getApiBaseUrl();
  const primaryUrl = base ? `${base}${cleanPath}` : cleanPath;

  const mergedHeaders = new Headers(options?.headers || {});
  if (activeStore && activeStore !== DEFAULT_STORE_ID && !mergedHeaders.has('x-store-id')) {
    mergedHeaders.set('x-store-id', activeStore);
  }
  const finalOptions = { ...options, headers: mergedHeaders };

  const fetchWithTimeout = async (url, opts, timeoutMs = 7000) => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    const externalSignal = opts?.signal;
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    try {
      const res = await fetch(url, { cache: 'no-store', ...opts, signal: controller.signal });
      clearTimeout(timeoutId);
      externalSignal?.removeEventListener('abort', onExternalAbort);
      return res;
    } catch (err) {
      clearTimeout(timeoutId);
      externalSignal?.removeEventListener('abort', onExternalAbort);
      throw err;
    }
  };

  try {
    const res = await fetchWithTimeout(primaryUrl, finalOptions);
    const acceptStatus = res.ok || res.status === 400 || res.status === 401 || res.status === 403 || res.status === 429 || (primaryUrl.includes('workers.dev') && res.status === 404);
    if (acceptStatus) {
      return res;
    }
  } catch (err) {
    console.warn(`Primary API gateway (${primaryUrl}) failed:`, err.message);
  }

  // Fallback candidate 1: Edge API directly
  if (!primaryUrl.includes('workers.dev')) {
    try {
      const fallbackUrl = `${EDGE_API_URL}${cleanPath}`;
      const res = await fetchWithTimeout(fallbackUrl, finalOptions);
      if (res.ok || res.status === 400 || res.status === 401 || res.status === 403 || res.status === 404 || res.status === 429) {
        return res;
      }
    } catch { }
  }

  // Fallback candidate 2: Vercel Cloud directly
  if (!primaryUrl.includes('vercel.app')) {
    try {
      const fallbackUrl = `${VERCEL_API_URL}${cleanPath}`;
      const res = await fetchWithTimeout(fallbackUrl, finalOptions);
      if (res.ok || res.status === 400 || res.status === 401 || res.status === 403 || res.status === 404 || res.status === 429) {
        return res;
      }
    } catch { }
  }

  // Final retry of original — emit client RUM notice if all primary gateways already failed
  reportClientTelemetry({
    errorType: 'API_GATEWAY_FALLBACK_EXHAUSTED',
    message: `All gateways failed before final retry for ${cleanPath}`,
    meta: { primaryUrl }
  });
  return fetch(primaryUrl, { cache: 'no-store', ...finalOptions });
}
