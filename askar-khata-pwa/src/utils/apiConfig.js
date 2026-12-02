/**
 * apiConfig.js - Unified Resilient API Client for Layali Khata
 * Seamlessly routes requests whether on standalone Android APK, 4G/5G mobile, or Vercel Web.
 */

import { isApk } from './platform';

export const EDGE_API_URL = 'https://askar-edge-api.layali-askar-pos.workers.dev';
export const VERCEL_API_URL = 'https://askar-khata-pwa.vercel.app';
export const LAN_SERVER_URL = 'http://192.168.8.7:3000';

export function getApiBaseUrl() {
  if (typeof window === 'undefined') return EDGE_API_URL;

  // Standalone APK or local webview cannot use relative paths to localhost
  if (isApk() || window.location.protocol === 'file:' || (window.location.hostname === 'localhost' && window.location.port !== '3000')) {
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
  const forceEdge = EDGE_ONLY_PREFIXES.some((prefix) => cleanPath.startsWith(prefix));
  const base = forceEdge ? EDGE_API_URL : getApiBaseUrl();
  const primaryUrl = base ? `${base}${cleanPath}` : cleanPath;

  const fetchWithTimeout = async (url, opts, timeoutMs = 7000) => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const mergedSignal = opts.signal ? AbortSignal.any([opts.signal, controller.signal]) : controller.signal;
      const res = await fetch(url, { ...opts, signal: mergedSignal });
      clearTimeout(timeoutId);
      return res;
    } catch (err) {
      clearTimeout(timeoutId);
      throw err;
    }
  };

  try {
    const res = await fetchWithTimeout(primaryUrl, options);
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
      const res = await fetchWithTimeout(fallbackUrl, options);
      if (res.ok || res.status === 400 || res.status === 401 || res.status === 403 || res.status === 404 || res.status === 429) {
        return res;
      }
    } catch { }
  }

  // Fallback candidate 2: Vercel Cloud directly
  if (!primaryUrl.includes('vercel.app')) {
    try {
      const fallbackUrl = `${VERCEL_API_URL}${cleanPath}`;
      const res = await fetchWithTimeout(fallbackUrl, options);
      if (res.ok || res.status === 400 || res.status === 401 || res.status === 403 || res.status === 404 || res.status === 429) {
        return res;
      }
    } catch { }
  }

  // Final retry of original
  return fetch(primaryUrl, options);
}
