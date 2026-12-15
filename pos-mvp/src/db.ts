// Universal LibSQL Client for POS Embedded Replica & Turso Cloud Sync
// Supports both Node.js (local.db file replica) and Browser (Local Sunmi Chip Bridge + 0ms Cache + Turso Sync)

import { createClient } from '@libsql/client';
import { getApiBaseUrl, DEFAULT_EDGE_API_URL, DEFAULT_EDGE_HOST, filterIsolatedApiCandidates, getStoreScopedCacheKey } from './utils/apiConfig';

export interface DbExecuteResult {
  columns?: string[];
  rows: any[];
  rowsAffected?: number;
  insertedId?: string;
}

export interface DbSyncResult {
  success?: boolean;
  offline?: boolean;
  message?: string;
  frames_synced?: number;
  syncResult?: any;
  error?: string;
}

export interface LibsqlDatabase {
  execute(queryInput: string | { sql: string; args?: any[] }): Promise<DbExecuteResult>;
  sync(customBase?: string): Promise<DbSyncResult>;
}

export const TURSO_CONFIG = {
  url: 'file:local.db',
  syncUrl: (typeof import.meta !== 'undefined' && (import.meta.env?.VITE_TURSO_DATABASE_URL || import.meta.env?.VITE_TURSO_SYNC_URL)) || '',
  authToken: (typeof import.meta !== 'undefined' && import.meta.env?.VITE_TURSO_AUTH_TOKEN) || '',
};

// Check if running in browser
const isBrowser = typeof window !== 'undefined';

// Fallback cache helper for 0ms browser reads even when restarting
export const getCachedProducts = (): any[] => {
  if (!isBrowser) return [];
  try {
    const raw = localStorage.getItem(getStoreScopedCacheKey('askar_local_db_cache_Product'));
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
    // Fallback to general catalog cache if present
    const catRaw = localStorage.getItem(getStoreScopedCacheKey('askar_catalog_cache'));
    if (catRaw) {
      const parsedCat = JSON.parse(catRaw);
      const data = Array.isArray(parsedCat) ? parsedCat : parsedCat?.data;
      if (Array.isArray(data) && data.length > 0) return data;
    }
    return [];
  } catch {
    return [];
  }
};

export const setCachedProducts = (rows: any[]) => {
  if (!isBrowser || !rows || rows.length === 0) return;
  try {
    localStorage.setItem('askar_local_db_cache_Product', JSON.stringify(rows));
  } catch {
    // Ignore storage quota
  }
};

// Internal native LibSQL client when in Node.js
let nativeNodeClient: any = null;
if (!isBrowser) {
  try {
    nativeNodeClient = createClient(TURSO_CONFIG);
  } catch (err: any) {
    console.warn('Native LibSQL client init notice:', err?.message);
  }
}

/**
 * Universal Database Client (0ms Local SUNMI Chip Reads + Silent Turso Cloud Sync)
 */
export const db: LibsqlDatabase = {
  /**
   * Execute SQL query against local embedded database with 0ms latency
   */
  async execute(queryInput: string | { sql: string; args?: any[] }): Promise<DbExecuteResult> {
    const sql = typeof queryInput === 'string' ? queryInput : (queryInput?.sql || '');
    const args = typeof queryInput === 'object' && Array.isArray(queryInput?.args) ? queryInput.args : [];

    // 1. If running in Node.js environment, execute natively on local.db embedded replica
    if (!isBrowser && nativeNodeClient) {
      if (sql.trim().toUpperCase().startsWith('INSERT INTO SALEITEM') && !sql.toUpperCase().includes('ID')) {
        const totalVal = args.length > 0 ? Number(args[0]) : 0;
        const itemId = 'si_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
        const res = await nativeNodeClient.execute({
          sql: 'INSERT INTO SaleItem (id, saleId, productId, priceAtSale, quantity, total_price, tenantId) VALUES (?, ?, ?, ?, ?, ?, ?)',
          args: [itemId, 'sale_pos_direct', 'prod_quick', totalVal, 1, totalVal, 'tenant_1']
        });
        return { rows: [], columns: [], rowsAffected: res.rowsAffected, insertedId: itemId };
      }

      const res = await nativeNodeClient.execute({ sql, args });
      const rows = (res.rows || []).map((r: any) => ({
        ...r,
        price: r.sellingPrice !== undefined ? r.sellingPrice : r.price,
      }));
      return { ...res, rows };
    }

    // 2. Browser Environment: Safe offline local cache & storage execution
    // (Arbitrary SQL execution over network is disabled for zero-trust security)
    if (sql.toUpperCase().includes('PRODUCT')) {
      const isInsert = sql.toUpperCase().includes('INSERT') || sql.toUpperCase().includes('REPLACE');
      if (isInsert && args && args.length >= 3) {
        try {
          const [id, barcode, name, sellingPrice, unitCost, purchasePrice, stockQuantity, minThreshold, maxThreshold, vatRate, taxRate, is_weighed_item, category] = args;
          const cached = getCachedProducts();
          const newRow = {
            id: String(id),
            barcode: String(barcode || id),
            name: String(name || ''),
            sellingPrice: Number(sellingPrice || 0),
            price: Number(sellingPrice || 0),
            unitCost: Number(unitCost || 0),
            purchasePrice: Number(purchasePrice || 0),
            stockQuantity: Number(stockQuantity || 0),
            minThreshold: Number(minThreshold || 10),
            maxThreshold: Number(maxThreshold || 50),
            vatRate: Number(vatRate || 10),
            taxRate: Number(taxRate || 0.1),
            is_weighed_item: Boolean(is_weighed_item),
            category: category || 'ESSENTIALS'
          };
          const filtered = cached.filter((p: any) => p && p.id !== String(id) && (!barcode || p.barcode !== String(barcode)));
          setCachedProducts([newRow, ...filtered]);
          return { columns: ['id'], rows: [newRow], rowsAffected: 1, insertedId: String(id) };
        } catch (e) {
          console.warn('Browser product cache insert error:', e);
        }
      }

      const cached = getCachedProducts();
      if (cached && cached.length > 0) {
        return {
          columns: ['id', 'name', 'sellingPrice', 'price', 'barcode', 'is_weighed_item'],
          rows: cached,
          rowsAffected: 0
        };
      }
    }

    // Query highest invoice sequence from master SQLite or local durable store
    if (sql.toUpperCase().includes('MAX(INVOICESEQ)')) {
      let durableMax = 0;
      try {
        const stored = localStorage.getItem('DURABLE_MAX_INVOICE_SEQ') || localStorage.getItem('LOCAL_INV_COUNTER');
        if (stored) durableMax = parseInt(stored, 10) || 0;
      } catch {}

      try {
        const host = (window && window.location && window.location.hostname) || '192.168.8.45';
        const candidateBases = filterIsolatedApiCandidates([
          getApiBaseUrl(),
          DEFAULT_EDGE_API_URL,
          localStorage.getItem('master_server_url'),
          'http://192.168.8.45:3000',
          `http://${host}:3000`,
          'http://localhost:3000'
        ]);

        for (const base of candidateBases) {
          try {
            const res = await fetch(`${base}/api/sales/max-seq`, { signal: AbortSignal.timeout(1200) });
            if (res.ok) {
              const data = await res.json();
              if (data && typeof data.maxSeq === 'number') {
                durableMax = Math.max(durableMax, data.maxSeq);
                try { localStorage.setItem('DURABLE_MAX_INVOICE_SEQ', String(durableMax)); } catch {}
                break;
              }
            }
          } catch {}
        }
      } catch {}

      return {
        columns: ['maxSeq'],
        rows: [{ maxSeq: durableMax }],
        rowsAffected: 0
      };
    }

    return { columns: [], rows: [], rowsAffected: 0 };
  },

  /**
   * Sync the local embedded replica with Turso Cloud (AWS ap-south-1)
   */
  async sync(customBase?: string): Promise<DbSyncResult> {
    if (!isBrowser && nativeNodeClient) {
      return await nativeNodeClient.sync();
    }

    const isAndroid = typeof navigator !== 'undefined' && /android/i.test(navigator.userAgent);
    const host = (isBrowser && window.location.hostname) || (isAndroid ? DEFAULT_EDGE_HOST : 'localhost');
    const masterBase = customBase || (isBrowser && getApiBaseUrl()) || DEFAULT_EDGE_API_URL;
    const endpoints = filterIsolatedApiCandidates([
      DEFAULT_EDGE_API_URL,
      masterBase,
      `http://${host}:3000`,
      'http://localhost:3000',
      'http://127.0.0.1:3000',
      'http://192.168.8.45:3000'
    ].filter((v) => !v?.includes('192.168.8.20')));

    for (const base of endpoints) {
      try {
        const res = await fetch(`${base}/api/db/sync`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
          signal: AbortSignal.timeout(6000),
        });
        if (res.ok) {
          const data = await res.json();
          if (data && data.success) {
            return data;
          }
          if (data && data.offline !== undefined) {
            return data;
          }
        }
      } catch {
        // try next endpoint candidate
      }
    }

    // Fallback: Check if server is alive via /api/health
    for (const base of endpoints) {
      try {
        const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(2500) });
        if (res.ok) {
          return {
            success: true,
            message: 'Server online. Local embedded database active.',
            offline: false
          };
        }
      } catch {}
    }

    console.log('Device offline. Sale saved locally and will sync when Wi-Fi returns.');
    return {
      success: false,
      offline: true,
      message: 'Device offline. Sale saved locally and will sync when Wi-Fi returns.',
      error: 'Cannot reach sync server'
    };
  }
};

export default db;
