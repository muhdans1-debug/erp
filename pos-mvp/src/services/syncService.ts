// pos-mvp/src/services/syncService.ts
import { db } from '../db';
import { getOfflineSales, markOfflineSalesSynced } from '../utils/nativeDb';
import { getResilientApiCandidates } from '../utils/apiConfig';

import { logTerminalAction } from '../services/terminalTelemetry';

let isFlushing = false;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let consecutiveFailures = 0;

/**
 * Helper: dispatches an array payload to the first healthy sync endpoint (LAN first, Edge failover).
 */
async function postSalesBatchResilient(payload: any[]): Promise<{ ok: boolean; error?: string }> {
  const candidates = getResilientApiCandidates();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-pos-client': 'store-pos'
  };

  let lastErr = 'All sync endpoints unreachable';
  for (const base of candidates) {
    try {
      const timeoutMs = base.includes('.workers.dev') ? 3500 : 2000;
      const response = await fetch(`${base}/api/sales/sync`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (response.ok) {
        return { ok: true };
      }
      const errTxt = await response.text().catch(() => '');
      lastErr = `HTTP ${response.status}${errTxt ? `: ${errTxt.slice(0, 80)}` : ''}`;
    } catch (e: any) {
      lastErr = e?.message || 'Network timeout';
    }
  }
  return { ok: false, error: lastErr };
}

/**
 * Isolated Background Sales Sync Service (Data Access Layer)
 * Reads pending offline/queued sales from local embedded database and native flash storage
 * and pushes them via LAN-first resilient endpoints without blocking checkout UI.
 */
export const pushOfflineSales = async (_masterIp?: string): Promise<number> => {
  if (isFlushing) return 0;
  isFlushing = true;

  try {
    let totalSynced = 0;

    // 1. Check local embedded database via db.execute with bundled line items
    try {
      const offlineSales = await db.execute(`
        SELECT s.*, json_group_array(json_object(
          'id', i.id, 'productId', i.productId, 'quantity', i.quantity,
          'priceAtSale', i.priceAtSale, 'total_price', i.total_price
        )) as items
        FROM Sale s
        LEFT JOIN SaleItem i ON s.id = i.saleId
        WHERE s.status = 'OFFLINE_PENDING' OR s.syncStatus = 'OFFLINE_PENDING' OR s.syncStatus = 'PENDING'
        GROUP BY s.id
      `);

      if (offlineSales && offlineSales.rows && offlineSales.rows.length > 0) {
        const allSalesArray = (offlineSales.rows as any[]).map((rawSale) => {
          let parsedItems = [];
          try {
            parsedItems = typeof rawSale.items === 'string'
              ? JSON.parse(rawSale.items).filter((it: any) => it && it.id !== null)
              : (Array.isArray(rawSale.items) ? rawSale.items : []);
          } catch {
            parsedItems = [];
          }
          return {
            ...rawSale,
            items: parsedItems
          };
        });

        const syncedOk = await postSalesBatchResilient(allSalesArray);
        if (syncedOk.ok) {
          const syncedInvoiceNos = allSalesArray.map((s) => s.invoiceNo).filter(Boolean);
          if (syncedInvoiceNos.length > 0) {
            const placeholders = syncedInvoiceNos.map(() => '?').join(',');
            await db.execute({
              sql: `UPDATE Sale SET status = 'COMPLETED', syncStatus = 'SYNCED' WHERE invoiceNo IN (${placeholders})`,
              args: syncedInvoiceNos
            });
          }
          totalSynced += syncedInvoiceNos.length;
        }
      }
    } catch {
      // Silently continue if table schema is handled via native storage
    }

    // 2. Check Native SQLite durable flash storage and localStorage queue (batched)
    let remainingPending = false;
    let lastSyncErr = '';
    try {
      const nativeQueue = await getOfflineSales();
      if (nativeQueue && nativeQueue.length > 0) {
        const normalizedSales = nativeQueue.map((sale: any) => {
          const rawItems = Array.isArray(sale.items) && sale.items.length > 0
            ? sale.items
            : (Array.isArray(sale.cart) && sale.cart.length > 0 ? sale.cart : []);
          const normalizedItems = rawItems.map((c: any, idx: number) => {
            const qty = Number(c.qty ?? c.quantity ?? 1);
            const unitPrice = Number(c.priceAtSale ?? c.sellingPrice ?? c.price ?? c.unitPrice ?? 0);
            const lineTotal = Number((c.total_price ?? (unitPrice * qty)).toFixed(3));
            const prodId = c.productId || c.id;
            const rawId = c.id ? String(c.id).trim() : '';
            const safeItemId = (!rawId || (prodId && rawId === String(prodId)))
              ? `si_${sale.id}_${idx}`
              : rawId;
            return {
              id: safeItemId,
              productId: prodId,
              name: c.name || c.productName || 'Item',
              productName: c.name || c.productName || 'Item',
              barcode: c.barcode || c.productId || c.id,
              quantity: qty,
              qty,
              price: unitPrice,
              sellingPrice: unitPrice,
              priceAtSale: unitPrice,
              unitPrice: unitPrice,
              total_price: lineTotal,
              costAtSale: Number(c.costAtSale ?? c.unitCost ?? c.purchasePrice ?? 0),
              vatRateAtSale: c.vatRateAtSale !== undefined ? Number(c.vatRateAtSale) : (c.vatRate !== undefined ? Number(c.vatRate) : 10.0),
              vatAmount: Number(c.vatAmount || 0)
            };
          });

          return {
            ...sale,
            items: normalizedItems,
            cart: normalizedItems
          };
        });

        const pushRes = await postSalesBatchResilient(normalizedSales);
        if (pushRes.ok) {
          const ids = nativeQueue.map((s: any) => s.id).filter(Boolean);
          if (ids.length > 0) {
            await markOfflineSalesSynced(ids);
          }
          totalSynced += nativeQueue.length;
          logTerminalAction({
            eventType: 'OFFLINE_QUEUE_SYNC_OK',
            actionLabel: `Synced ${nativeQueue.length} offline bills`,
            status: 'SUCCESS',
            details: { count: nativeQueue.length, ids }
          });
        } else {
          remainingPending = true;
          lastSyncErr = pushRes.error || 'Sync failed';
          logTerminalAction({
            eventType: 'OFFLINE_QUEUE_SYNC_FAILED',
            actionLabel: `Offline sync failed (${nativeQueue.length} bills)`,
            status: 'ERROR',
            details: { count: nativeQueue.length, error: lastSyncErr }
          });
        }
      }
    } catch (e: any) {
      remainingPending = true;
      lastSyncErr = e?.message || 'Queue read error';
    }

    if (totalSynced > 0) {
      consecutiveFailures = 0;
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('pos-outbox-flushed', { detail: { totalSynced } }));
      }
    } else if (remainingPending) {
      consecutiveFailures++;
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('pos-outbox-sync-failed', {
          detail: { failures: consecutiveFailures, reason: lastSyncErr }
        }));
      }
    }

    return totalSynced;
  } catch (error) {
    consecutiveFailures++;
    console.error('Background sync failed:', error);
    return 0;
  } finally {
    isFlushing = false;
  }
};

/**
 * Schedules a non-blocking background flush immediately upon checkout enqueue,
 * retrying automatically with bounded backoff (2s -> 5s -> 15s -> 30s) if network is busy.
 */
export const scheduleOutboxFlush = (delayMs: number = 0): void => {
  if (typeof window === 'undefined') return;
  if (flushTimer) clearTimeout(flushTimer);

  flushTimer = setTimeout(async () => {
    flushTimer = null;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return;
    }
    await pushOfflineSales();
    // If items remain unsynced after an attempt, back off cleanly
    const stillPending = await getOfflineSales().catch(() => []);
    if (stillPending && stillPending.length > 0) {
      const retryDelays = [2000, 5000, 15000, 30000];
      const nextDelay = retryDelays[Math.min(consecutiveFailures, retryDelays.length - 1)];
      scheduleOutboxFlush(nextDelay);
    }
  }, Math.max(0, delayMs));
};
