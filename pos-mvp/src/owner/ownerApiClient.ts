import {
  DEFAULT_EDGE_API_URL,
  getActiveStoreId,
  getResilientApiCandidates,
} from '../utils/apiConfig';
import { createManagerAuthHeaders, getManagerPin } from '../utils/authUtils';

export type OwnerApiSourceLabel = 'LAN Master' | 'Cloud Edge' | 'Localhost' | 'Offline';

export interface OwnerFetchResult<T = any> {
  data: T;
  baseUrl: string;
  sourceLabel: OwnerApiSourceLabel;
}

const POS_API_KEY = '457738d4f57ef4ccdd606b4cbf78aa7de5c5e27327ce32b53e0a5fc4bf7f9d06';

export function classifyApiSource(baseUrl?: string | null): OwnerApiSourceLabel {
  const clean = String(baseUrl || '').trim().toLowerCase();
  if (!clean) return 'Offline';
  if (clean.includes('workers.dev') || clean.startsWith('https://')) return 'Cloud Edge';
  if (clean.includes('localhost') || clean.includes('127.0.0.1')) return 'Localhost';
  return 'LAN Master';
}

export function buildOwnerApiCandidates(primaryBase?: string): string[] {
  const isHttpsPage =
    typeof window !== 'undefined' && window.location?.protocol === 'https:';
  const raw = [
    primaryBase,
    ...getResilientApiCandidates(),
    DEFAULT_EDGE_API_URL,
  ];
  const out: string[] = [];
  for (const entry of raw) {
    const clean = String(entry || '').trim().replace(/\/+$/, '');
    if (!clean) continue;
    // Browsers on HTTPS (e.g. Vercel) block http:// LAN/localhost requests via Mixed Content / PNA
    if (isHttpsPage && clean.startsWith('http://')) continue;
    if (!out.includes(clean)) {
      out.push(clean);
    }
  }
  return out;
}

export function getActiveOwnerPin(): string {
  if (typeof sessionStorage !== 'undefined') {
    const plan1Pin = sessionStorage.getItem('askar_plan1_mgr_pin');
    if (plan1Pin && plan1Pin.trim()) return plan1Pin.trim();
  }
  return getManagerPin();
}

export async function buildOwnerHeaders(
  extra: Record<string, string> = {}
): Promise<Record<string, string>> {
  const activePin = getActiveOwnerPin();
  const mgrHeaders = await createManagerAuthHeaders(activePin || undefined);
  const storeId = getActiveStoreId();
  return {
    'x-pos-client': 'store-pos',
    'x-pos-key': POS_API_KEY,
    ...(storeId ? { 'x-store-id': storeId } : {}),
    ...mgrHeaders,
    ...extra,
  };
}

/**
 * Resilient multi-host fetch across LAN Master -> localhost -> Cloud Edge.
 * Zero fake/dummy fallback data: throws an actionable Error when all hosts fail.
 */
export async function ownerFetchJson<T = any>(
  path: string,
  options: RequestInit & { apiBase?: string; timeoutMs?: number } = {}
): Promise<OwnerFetchResult<T>> {
  const { apiBase, timeoutMs, headers = {}, ...rest } = options;
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  const candidates = buildOwnerApiCandidates(apiBase);
  const authHeaders = await buildOwnerHeaders(headers as Record<string, string>);
  const currentOrigin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin.replace(/\/+$/, '')
      : '';

  let lastError: Error | null = null;
  for (const base of candidates) {
    const srcLabel = classifyApiSource(base);
    const isForeignLocal =
      Boolean(currentOrigin) &&
      base !== currentOrigin &&
      (base.startsWith('http://192.168.') || base.startsWith('http://localhost') || base.startsWith('http://127.0.0.1'));
    const effectiveTimeout = timeoutMs ?? (isForeignLocal ? 2500 : 12000);

    const controller = new AbortController();
    const timeoutErr = new Error(`Request timed out contacting ${srcLabel} (${effectiveTimeout}ms)`);
    const timer = setTimeout(() => {
      try {
        controller.abort(timeoutErr);
      } catch {
        controller.abort();
      }
    }, effectiveTimeout);

    try {
      const res = await fetch(`${base}${cleanPath}`, {
        ...rest,
        headers: authHeaders,
        signal: options.signal || controller.signal,
      });
      const text = await res.text();
      let parsed: any = null;
      try {
        parsed = text ? JSON.parse(text) : {};
      } catch {
        parsed = { error: text || `HTTP ${res.status}` };
      }
      if (res.ok) {
        return {
          data: parsed as T,
          baseUrl: base,
          sourceLabel: srcLabel,
        };
      }
      const msg = parsed?.error || parsed?.message || `HTTP ${res.status}`;
      lastError = new Error(msg);
      // Do not retry auth or feature-gate rejections across other hosts unless 404/5xx
      if (res.status === 401 || res.status === 403 || res.status === 400 || res.status === 409) {
        throw lastError;
      }
    } catch (err: any) {
      const rawMsg = String(err?.message || err || 'Network error');
      if (
        err?.name === 'AbortError' ||
        /aborted without reason/i.test(rawMsg)
      ) {
        lastError = timeoutErr;
      } else {
        lastError = err instanceof Error ? err : new Error(rawMsg);
      }
      // Propagate immediate explicit 4xx validation/auth errors without confusing retries
      if (
        lastError.message.includes('Invalid Manager') ||
        lastError.message.includes('Unauthorized') ||
        lastError.message.includes('Plan ')
      ) {
        throw lastError;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError || new Error('Unable to reach LAN Master or Cloud Edge server.');
}

export function formatBhd(value: number | string | null | undefined): string {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n)) return '0.000';
  return n.toFixed(3);
}

export function calcMarginPct(sellingPrice: number, purchasePrice: number): number {
  const sell = Number(sellingPrice) || 0;
  const cost = Number(purchasePrice) || 0;
  if (sell <= 0) return 0;
  return ((sell - cost) / sell) * 100;
}

export function downloadCsvFile(
  filename: string,
  headers: string[],
  rows: Array<Array<string | number>>
): void {
  const escape = (v: string | number) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const csv = [headers.map(escape).join(','), ...rows.map((r) => r.map(escape).join(','))].join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
