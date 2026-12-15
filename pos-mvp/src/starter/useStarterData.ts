// pos-mvp/src/starter/useStarterData.ts
// Shared authenticated fetchers and catalog hook for Plan 1 Starter views.
// Zero hardcoded dummy fallback rows — returns genuine empty states or actionable errors.

import { useState, useEffect, useCallback } from 'react';
import { createManagerAuthHeaders, getManagerPin } from '../utils/authUtils';

export interface StarterProduct {
  id: string;
  name: string;
  name_ar?: string;
  barcode: string;
  plu_code: string;
  category: string;
  sellingPrice: number;
  purchasePrice: number;
  unitCost: number;
  stockQuantity: number;
  minThreshold: number;
  maxThreshold: number;
  vatRate: number;
  is_weighed_item: boolean;
  image_url?: string;
}

export const getActiveStarterPin = (): string => {
  if (typeof sessionStorage !== 'undefined') {
    const plan1Pin = sessionStorage.getItem('askar_plan1_mgr_pin');
    if (plan1Pin && plan1Pin.trim()) return plan1Pin.trim();
  }
  return getManagerPin();
};

export const getStarterHeaders = async (
  extra: Record<string, string> = {}
): Promise<Record<string, string>> => {
  const activePin = getActiveStarterPin();
  const mgrHeaders = await createManagerAuthHeaders(activePin || undefined);
  return {
    'x-pos-client': 'store-pos',
    ...mgrHeaders,
    ...extra,
  };
};

export const normalizeStarterProduct = (raw: any): StarterProduct => {
  const sell = Number(raw?.sellingPrice ?? raw?.price ?? 0);
  const cost = Number(raw?.purchasePrice ?? raw?.unitCost ?? raw?.costPrice ?? 0);
  return {
    id: String(raw?.id ?? ''),
    name: String(raw?.name ?? 'Unnamed Item'),
    name_ar: raw?.name_ar ? String(raw.name_ar) : undefined,
    barcode: String(raw?.barcode ?? raw?.id ?? ''),
    plu_code: raw?.plu_code ? String(raw.plu_code) : '',
    category: String(raw?.category ?? 'GROCERY').toUpperCase(),
    sellingPrice: Number.isFinite(sell) ? sell : 0,
    purchasePrice: Number.isFinite(cost) ? cost : 0,
    unitCost: Number.isFinite(Number(raw?.unitCost)) ? Number(raw.unitCost) : (Number.isFinite(cost) ? cost : 0),
    stockQuantity: Number(raw?.stockQuantity ?? 0) || 0,
    minThreshold: Number(raw?.minThreshold ?? 10) || 10,
    maxThreshold: Number(raw?.maxThreshold ?? 50) || 50,
    vatRate: raw?.vatRate !== undefined && raw?.vatRate !== null ? Number(raw.vatRate) : 10,
    is_weighed_item: Boolean(raw?.is_weighed_item === 1 || raw?.is_weighed_item === true || raw?.isScaleItem === true),
    image_url: raw?.image_url ? String(raw.image_url) : undefined,
  };
};

export async function starterFetchJson<T = any>(
  url: string,
  options: RequestInit & { timeoutMs?: number } = {}
): Promise<T> {
  const { timeoutMs = 12000, headers = {}, ...rest } = options;
  const authHeaders = await getStarterHeaders(headers as Record<string, string>);
  const controller = new AbortController();
  const timeoutErr = new Error(`Request timed out after ${timeoutMs}ms`);
  const timer = setTimeout(() => {
    try {
      controller.abort(timeoutErr);
    } catch {
      controller.abort();
    }
  }, timeoutMs);

  try {
    const res = await fetch(url, {
      ...rest,
      headers: authHeaders,
      signal: options.signal || controller.signal,
    });
    const text = await res.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { error: text || `HTTP ${res.status}` };
    }
    if (!res.ok) {
      const msg = data?.error || data?.message || `Request failed (${res.status})`;
      throw new Error(msg);
    }
    return data as T;
  } catch (err: any) {
    if (err?.name === 'AbortError' || /aborted without reason/i.test(String(err?.message || ''))) {
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export function useStarterProducts(apiBase: string) {
  const [products, setProducts] = useState<StarterProduct[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    const base = (apiBase || '').replace(/\/+$/, '');
    const endpoints = [`${base}/api/products`, `${base}/products`];

    let lastErr = 'Failed to load products';
    for (const url of endpoints) {
      try {
        const data = await starterFetchJson<any>(url);
        const list = Array.isArray(data)
          ? data
          : Array.isArray(data?.products)
            ? data.products
            : Array.isArray(data?.data)
              ? data.data
              : null;
        if (list) {
          setProducts(list.map(normalizeStarterProduct));
          setLoading(false);
          return;
        }
      } catch (err: any) {
        lastErr = err?.message || lastErr;
      }
    }

    setError(lastErr);
    setLoading(false);
  }, [apiBase]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  return { products, setProducts, loading, error, refresh };
}
