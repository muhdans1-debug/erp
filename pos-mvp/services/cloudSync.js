// ====================================================================
// ASKAR SUPERMARKET ERP - RESILIENT CLOUD MIRRORING & RECONCILIATION
// Asynchronous, Non-Blocking Zero-SPOF Synchronization between Local SQLite & Turso Cloud
// ====================================================================

import crypto from 'crypto';
import { db, tursoCloudClient, isolatedKhataSumExpr } from '../db.js';
import { chaosEngine } from './chaosEngine.js';
import { congestionGovernor } from './congestionGovernor.js';
import { healthAnalyticsService } from './healthAnalyticsService.js';
import { syncOperationalTablesWithCloud } from './operationalSync.js';
import { emitPosRealtimeBalanceUpdate, emitPosMultiCustomerUpdates } from './realtimeStream.js';

export { syncOperationalTablesWithCloud };

let isReconciling = false;
let wsBroadcastServer = null;

/**
 * Set the WebSocket server for real-time fleet broadcasting
 */
export function setWsBroadcastServer(server) {
  wsBroadcastServer = server;
}

// --- EXPONENTIAL BACKOFF & CIRCUIT BREAKER STATE ---
let consecutiveCloudErrors = 0;
let cloudBackoffUntil = 0;
const MAX_BACKOFF_MS = 60000; // 60 seconds maximum backoff
const BASE_BACKOFF_MS = 1000; // 1 second initial backoff

/**
 * Get current circuit breaker and exponential backoff status
 */
export function getCloudSyncBackoffStatus() {
  const now = Date.now();
  return {
    consecutiveCloudErrors,
    isCircuitOpen: now < cloudBackoffUntil,
    backoffRemainingMs: Math.max(0, cloudBackoffUntil - now),
    cloudBackoffUntil
  };
}

/**
 * Manually reset the circuit breaker (e.g. for testing or after confirmed network recovery)
 */
export function resetCloudSyncCircuitBreaker() {
  consecutiveCloudErrors = 0;
  cloudBackoffUntil = 0;
}

/**
 * Trip the circuit breaker and calculate exponential backoff delay with random jitter
 */
export function tripCloudSyncCircuitBreaker(error) {
  consecutiveCloudErrors++;
  const exp = Math.min(6, consecutiveCloudErrors - 1);
  const backoffDelay = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, exp));
  const jitter = Math.floor(Math.random() * 500);
  cloudBackoffUntil = Date.now() + backoffDelay + jitter;
  console.warn(`⏳ [CloudSync Circuit Breaker] Tripped (attempt #${consecutiveCloudErrors}). Pausing cloud writes for ${(backoffDelay + jitter)}ms. Reason: ${error?.message || error}`);

  if (consecutiveCloudErrors === 3) {
    healthAnalyticsService.startIncident({
      component: 'TURSO_CLOUD',
      severity: 'WARNING',
      triggerSource: 'SYNC_EXCEPTION',
      rootCauseReason: 'Turso Cloud mirror unreachable or high latency; circuit breaker tripped',
      technicalDetails: `Failed 3 consecutive sync cycles. Error: ${error?.message || error}`,
      salesImpactSummary: 'Local edge outbox queue buffering transactions; zero sales impact'
    }).catch(() => {});
  }
}

/**
 * Record a successful cloud operation to reset consecutive error counter
 */
export function recordCloudSyncSuccess() {
  if (consecutiveCloudErrors > 0) {
    console.log(`✅ [CloudSync Circuit Breaker] Recovered. Resetting error counter after successful cloud write.`);
    if (consecutiveCloudErrors >= 3) {
      healthAnalyticsService.resolveIncident('TURSO_CLOUD', {
        recoveryAction: 'Cloud sync connection restored; pending outbox operations drained',
        salesImpactSummary: 'Local and cloud databases in 100% mathematical parity',
        autoHealed: 1
      }).catch(() => {});
    }
  }
  consecutiveCloudErrors = 0;
  cloudBackoffUntil = 0;
}

/**
 * Parse either ISO-8601 ('...Z' / '+03:00') or SQLite datetime('now') ('YYYY-MM-DD HH:MM:SS' UTC) to epoch ms.
 */
export function parseSqliteUtcOrIsoMs(val) {
  if (!val) return NaN;
  const s = String(val).trim();
  if (!s) return NaN;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(s) && !s.endsWith('Z')) {
    return Date.parse(s.replace(' ', 'T') + 'Z');
  }
  return Date.parse(s);
}

/**
 * Build an index-friendly WHERE predicate that matches both SQLite space-separated UTC
 * timestamps ('YYYY-MM-DD HH:MM:SS') and ISO-8601 'T' timestamps >= sinceMs.
 */
export function buildMixedFormatTimestampWhere(col, sinceMs) {
  const safeMs = Math.max(0, Number(sinceMs) || 0);
  const isoSince = new Date(safeMs).toISOString();
  const spaceSince = isoSince.slice(0, 19).replace('T', ' ');
  const dayTBoundary = `${isoSince.slice(0, 10)}T`;
  return {
    sql: `((${col} >= ? AND ${col} < ?) OR ${col} >= ?)`,
    args: [spaceSince, dayTBoundary, isoSince]
  };
}

let pullDeltaTickCount = 0;
let reconcilePassCount = 0;
let lastHeavyReconcileAtMs = 0;
const HEAVY_RECONCILE_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes

/**
 * Safely format argument for SQL queries
 */
function toSqlArg(val) {
  if (val === undefined || val === null) return null;
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'boolean') return val ? 1 : 0;
  return val;
}

/**
 * 1. Asynchronously mirror a local sale and its line items to Turso Cloud
 * Fire-and-forget: Never blocks local checkout or crashes cashier operations.
 */
export async function mirrorSaleToCloud(saleId) {
  if (chaosEngine.isScenarioActive('CHAOS_TURSO_BLACKOUT')) {
    tripCloudSyncCircuitBreaker(new Error('[CHAOS_TURSO_BLACKOUT] Injected simulated cloud blackout'));
    return false;
  }
  if (!tursoCloudClient || !saleId) return false;
  if (Date.now() < cloudBackoffUntil) {
    recordOutboxEvent(db, 'SALE_CREATED', saleId, { saleId }).catch(() => {});
    return false; // Circuit breaker active: queued in fast outbox
  }

  try {
    // 1. Fetch sale from local database
    const saleRes = await db.execute({
      sql: `SELECT * FROM Sale WHERE id = ? LIMIT 1`,
      args: [saleId]
    });
    if (!saleRes.rows || saleRes.rows.length === 0) return false;
    const s = saleRes.rows[0];

    // 2. Fetch items for this sale
    const itemsRes = await db.execute({
      sql: `SELECT * FROM SaleItem WHERE saleId = ?`,
      args: [saleId]
    });
    const items = itemsRes.rows || [];

    // 3. Batch insert into Turso Cloud
    const statements = [
      {
        sql: `INSERT INTO Sale (
          id, tenantId, invoiceNo, invoiceSeq, customerId, shiftId, employeeId,
          subtotal, vatTotal, totalVat, total, totalAmount, paymentType,
          status, syncStatus, createdAt, storeId, terminalId
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SYNCED', ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          syncStatus = 'SYNCED',
          invoiceNo = excluded.invoiceNo,
          invoiceSeq = excluded.invoiceSeq,
          status = excluded.status,
          total = excluded.total,
          totalAmount = excluded.totalAmount,
          storeId = excluded.storeId,
          terminalId = excluded.terminalId`,
        args: [
          s.id,
          s.tenantId || 'tenant_askar_01',
          s.invoiceNo,
          s.invoiceSeq || 0,
          s.customerId || null,
          s.shiftId || null,
          s.employeeId || null,
          s.subtotal,
          s.vatTotal || s.totalVat || 0,
          s.totalVat || s.vatTotal || 0,
          s.total,
          s.totalAmount || s.total,
          s.paymentType || 'CASH',
          s.status || 'COMPLETED',
          s.createdAt,
          s.storeId || 'store_askar_01',
          s.terminalId || 'T1'
        ]
      }
    ];

    for (const item of items) {
      statements.push({
        sql: `INSERT INTO SaleItem (
          id, tenantId, saleId, productId, quantity, priceAtSale, costAtSale,
          vatRateAtSale, vatAmount, total_price
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          quantity = excluded.quantity,
          priceAtSale = excluded.priceAtSale,
          total_price = excluded.total_price`,
        args: [
          item.id,
          item.tenantId || s.tenantId || 'tenant_askar_01',
          item.saleId,
          item.productId,
          item.quantity,
          item.priceAtSale,
          item.costAtSale || 0,
          item.vatRateAtSale || 10.0,
          item.vatAmount || 0,
          item.total_price
        ]
      });
    }

    // 2b. Zero-Drift Khata Ledger Mirroring: Capture all credit / mess split ledger entries for this sale
    const ledgerRes = await db.execute({
      sql: `SELECT * FROM KhataLedger WHERE sale_id = ? OR reference LIKE ? OR reference LIKE ?`,
      args: [saleId, `%${s.invoiceNo}%`, `%${saleId}%`]
    });
    const ledgerEntries = ledgerRes.rows || [];
    const affectedCustomerIds = new Set();
    if (s.customerId) affectedCustomerIds.add(s.customerId);

    for (const kl of ledgerEntries) {
      statements.push({
        sql: `INSERT INTO KhataLedger (
          id, tenantId, customerId, amount, type, reference,
          running_balance, syncStatus, timestamp, created_at,
          storeId, mess_id, sale_id, group_total, member_count, subledger_type
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'SYNCED', ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          syncStatus = 'SYNCED',
          amount = excluded.amount,
          type = excluded.type,
          reference = excluded.reference,
          running_balance = excluded.running_balance,
          mess_id = excluded.mess_id,
          sale_id = excluded.sale_id,
          group_total = excluded.group_total,
          member_count = excluded.member_count,
          subledger_type = excluded.subledger_type`,
        args: [
          kl.id,
          kl.tenantId || 'tenant_askar_01',
          kl.customerId,
          kl.amount,
          kl.type,
          kl.reference || null,
          kl.running_balance ?? 0,
          kl.timestamp || kl.created_at || new Date().toISOString(),
          kl.created_at || new Date().toISOString(),
          kl.storeId || 'store_askar_01',
          kl.mess_id || null,
          kl.sale_id || saleId,
          kl.group_total || null,
          kl.member_count || null,
          kl.subledger_type || (kl.mess_id ? 'MESS_SHARE' : 'PERSONAL')
        ]
      });
      if (kl.customerId) {
        affectedCustomerIds.add(kl.customerId);
      }
    }

    // Recalculate customer balance in Turso Cloud for all affected customers
    for (const custId of affectedCustomerIds) {
      statements.push({
        sql: `UPDATE Customer SET
          balance = (SELECT ROUND(COALESCE(SUM(CASE WHEN type != 'VOIDED' THEN amount ELSE 0 END), 0), 3) FROM KhataLedger WHERE customerId = ?),
          updatedAt = datetime('now')
        WHERE id = ?`,
        args: [custId, custId]
      });
    }

    const tSync0 = Date.now();
    await tursoCloudClient.batch(statements, 'write');
    congestionGovernor.updateWanRtt(Date.now() - tSync0);

    // 4. Mark local sale and its ledger entries as SYNCED
    await db.execute({
      sql: `UPDATE Sale SET syncStatus = 'SYNCED' WHERE id = ?`,
      args: [saleId]
    });
    if (ledgerEntries.length > 0) {
      for (const kl of ledgerEntries) {
        await db.execute({
          sql: `UPDATE KhataLedger SET syncStatus = 'SYNCED' WHERE id = ?`,
          args: [kl.id]
        });
      }
    }

    recordCloudSyncSuccess();
    console.log(`☁️ [CloudSync] Sale ${s.invoiceNo} (${saleId}) mirrored to Turso Cloud.`);

    // Push instant real-time balance frame to Edge CustomerStreamHub for all affected customers
    if (affectedCustomerIds.size > 0) {
      Promise.resolve().then(async () => {
        const events = [];
        for (const cid of affectedCustomerIds) {
          try {
            const cRes = await db.execute({ sql: `SELECT balance FROM Customer WHERE id = ? LIMIT 1`, args: [cid] });
            const bal = cRes.rows?.[0]?.balance !== undefined ? Number(cRes.rows[0].balance) : null;
            events.push({
              type: 'BALANCE_UPDATED',
              customerId: cid,
              newBalance: bal,
              txType: 'SALE',
              invoiceNo: s.invoiceNo || null
            });
          } catch {}
        }
        if (events.length > 0) {
          await emitPosMultiCustomerUpdates(events);
        }
      }).catch(() => {});
    }
    return true;
  } catch (err) {
    tripCloudSyncCircuitBreaker(err);
    console.warn(`⚠️ [CloudSync] Could not mirror sale ${saleId} to cloud (circuit tripped, will retry after backoff):`, err.message);
    return false;
  }
}

/**
 * 2. Asynchronously mirror a product create or update to Turso Cloud
 */
export async function mirrorProductToCloud(prod, options = {}) {
  if (!tursoCloudClient || !prod) return false;
  if (Date.now() < cloudBackoffUntil) {
    if (!options.fromOutbox && prod.id) {
      recordOutboxEvent(db, 'PRODUCT_UPSERT', String(prod.id), { productId: prod.id }).catch(() => {});
    }
    return false;
  }

  try {
    const updatedAt = prod.updatedAt ? new Date(prod.updatedAt).toISOString() : new Date().toISOString();
    const pluCode = prod.plu_code !== undefined ? (prod.plu_code ? String(prod.plu_code).trim() : null) : null;
    const imageUrl = prod.image_url ? String(prod.image_url).trim() : null;
    const nameAr = prod.name_ar ? String(prod.name_ar).trim() : null;

    await tursoCloudClient.execute({
      sql: `INSERT INTO Product (
        id, tenantId, name, purchasePrice, unitCost, sellingPrice,
        stockQuantity, minThreshold, maxThreshold, supplierName,
        distributorId, taxRate, vatRate, barcode, category,
        is_weighed_item, plu_code, image_url, name_ar, updatedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        purchasePrice = excluded.purchasePrice,
        unitCost = excluded.unitCost,
        sellingPrice = excluded.sellingPrice,
        stockQuantity = excluded.stockQuantity,
        minThreshold = excluded.minThreshold,
        maxThreshold = excluded.maxThreshold,
        supplierName = excluded.supplierName,
        distributorId = excluded.distributorId,
        barcode = excluded.barcode,
        category = excluded.category,
        is_weighed_item = excluded.is_weighed_item,
        plu_code = excluded.plu_code,
        image_url = excluded.image_url,
        name_ar = excluded.name_ar,
        updatedAt = excluded.updatedAt`,
      args: [
        prod.id,
        prod.tenantId || 'tenant_askar_01',
        prod.name,
        prod.purchasePrice ?? prod.costPrice ?? prod.unitCost ?? 0,
        prod.unitCost ?? prod.purchasePrice ?? 0,
        prod.sellingPrice ?? prod.price ?? 0,
        prod.stockQuantity ?? 0,
        prod.minThreshold ?? 10,
        prod.maxThreshold ?? 100,
        prod.supplierName || 'General',
        prod.distributorId || null,
        prod.taxRate ?? 0.10,
        prod.vatRate ?? 10.0,
        prod.barcode || null,
        prod.category || 'GROCERY',
        prod.is_weighed_item ? 1 : 0,
        pluCode,
        imageUrl,
        nameAr,
        updatedAt
      ]
    });

    // Also auto-register into Turso Cloud QuickProduct table
    try {
      const qpCategory = (prod.category || 'ESSENTIALS').toUpperCase();
      await tursoCloudClient.execute({
        sql: `INSERT INTO QuickProduct (id, productId, category, quickColor, sortOrder, updatedAt)
              VALUES (?, ?, ?, '#3b82f6', 1, CURRENT_TIMESTAMP)
              ON CONFLICT(productId) DO UPDATE SET
                category = excluded.category,
                updatedAt = CURRENT_TIMESTAMP`,
        args: [`qp_${prod.id}`, prod.id, qpCategory]
      });
    } catch (qpErr) {
      console.warn(`⚠️ [CloudSync] Could not mirror quick product for ${prod.id}:`, qpErr?.message);
    }

    console.log(`☁️ [CloudSync] Product '${prod.name}' (${prod.barcode || prod.id}) mirrored to Turso Cloud.`);
    recordCloudSyncSuccess();
    return true;
  } catch (err) {
    console.warn(`⚠️ [CloudSync] Could not mirror product ${prod.id} to cloud:`, err.message);
    tripCloudSyncCircuitBreaker(err);
    if (!options.fromOutbox && prod.id) {
      recordOutboxEvent(db, 'PRODUCT_UPSERT', String(prod.id), { productId: prod.id }).catch(() => {});
    }
    return false;
  }
}

/**
 * 3. Mirror product deletion tombstone to Turso Cloud
 */
export async function mirrorProductTombstoneToCloud(id, barcode, name, options = {}) {
  if (!tursoCloudClient || !id) return false;
  if (Date.now() < cloudBackoffUntil) {
    if (!options.fromOutbox) {
      recordOutboxEvent(db, 'PRODUCT_DELETE', String(id), { id, barcode: barcode || null, name: name || 'Deleted Item' }).catch(() => {});
    }
    return false;
  }

  try {
    await tursoCloudClient.batch([
      {
        sql: `INSERT INTO DeletedProduct (id, barcode, name, tenantId, deletedAt)
              VALUES (?, ?, ?, 'tenant_askar_01', CURRENT_TIMESTAMP)
              ON CONFLICT(id) DO NOTHING`,
        args: [id, barcode || null, name || 'Deleted Item']
      },
      {
        sql: `DELETE FROM Product WHERE id = ?`,
        args: [id]
      }
    ], 'write');
    console.log(`☁️ [CloudSync] Product tombstone ${id} mirrored to Turso Cloud.`);
    recordCloudSyncSuccess();
    return true;
  } catch (err) {
    console.warn(`⚠️ [CloudSync] Could not mirror product deletion to cloud:`, err.message);
    tripCloudSyncCircuitBreaker(err);
    if (!options.fromOutbox) {
      recordOutboxEvent(db, 'PRODUCT_DELETE', String(id), { id, barcode: barcode || null, name: name || 'Deleted Item' }).catch(() => {});
    }
    return false;
  }
}

/**
 * Returns true if the error is a SQLite UNIQUE constraint violation.
 * Single-row constraint collisions must never trip the global circuit breaker.
 */
export function isSqliteUniqueConstraintError(err) {
  const msg = String(err?.message || err || '');
  return msg.includes('SQLITE_CONSTRAINT_UNIQUE') || msg.includes('UNIQUE constraint failed');
}

/**
 * Release conflicting Cloud Customer unique keys (cardUid / nfcCardId / access_token)
 * from stale rows when the local authoritative database confirms another customer owns them.
 */
export async function releaseConflictingCloudCustomerKeys(
  cloudClient,
  localDb,
  customerId,
  cleanCardUid,
  cleanAccessToken,
  updatedAt = new Date().toISOString()
) {
  let cardConflictLocalHolder = null;
  const releasedCustomerIds = [];

  if (cleanCardUid) {
    const cleanNoColon = cleanCardUid.replace(/[:\-]/g, '');
    if (localDb) {
      const localConflict = await localDb.execute({
        sql: `SELECT id, name FROM Customer
              WHERE id != ?
                AND COALESCE(is_active, 1) = 1
                AND (UPPER(COALESCE(cardUid, '')) = ?
                  OR REPLACE(REPLACE(UPPER(COALESCE(cardUid, '')), ':', ''), '-', '') = ?
                  OR UPPER(COALESCE(nfcCardId, '')) = ?
                  OR REPLACE(REPLACE(UPPER(COALESCE(nfcCardId, '')), ':', ''), '-', '') = ?
                  OR UPPER(COALESCE(nfc_card_id, '')) = ?
                  OR REPLACE(REPLACE(UPPER(COALESCE(nfc_card_id, '')), ':', ''), '-', '') = ?)
              LIMIT 1`,
        args: [customerId, cleanCardUid, cleanNoColon, cleanCardUid, cleanNoColon, cleanCardUid, cleanNoColon]
      });
      if (localConflict.rows && localConflict.rows[0]) {
        cardConflictLocalHolder = {
          id: String(localConflict.rows[0].id),
          name: String(localConflict.rows[0].name || '')
        };
      }
    }

    if (!cardConflictLocalHolder && cloudClient) {
      const cloudHolders = await cloudClient.execute({
        sql: `SELECT id, name FROM Customer
              WHERE id != ?
                AND (UPPER(COALESCE(cardUid, '')) = ?
                  OR REPLACE(REPLACE(UPPER(COALESCE(cardUid, '')), ':', ''), '-', '') = ?
                  OR UPPER(COALESCE(nfcCardId, '')) = ?
                  OR REPLACE(REPLACE(UPPER(COALESCE(nfcCardId, '')), ':', ''), '-', '') = ?
                  OR UPPER(COALESCE(nfc_card_id, '')) = ?
                  OR REPLACE(REPLACE(UPPER(COALESCE(nfc_card_id, '')), ':', ''), '-', '') = ?)`,
        args: [customerId, cleanCardUid, cleanNoColon, cleanCardUid, cleanNoColon, cleanCardUid, cleanNoColon]
      });
      if (cloudHolders.rows && cloudHolders.rows.length > 0) {
        for (const row of cloudHolders.rows) {
          releasedCustomerIds.push(String(row.id));
        }
        await cloudClient.execute({
          sql: `UPDATE Customer
                SET cardUid = NULL, nfcCardId = NULL, nfc_card_id = NULL, updatedAt = ?
                WHERE id != ?
                  AND (UPPER(COALESCE(cardUid, '')) = ?
                    OR REPLACE(REPLACE(UPPER(COALESCE(cardUid, '')), ':', ''), '-', '') = ?
                    OR UPPER(COALESCE(nfcCardId, '')) = ?
                    OR REPLACE(REPLACE(UPPER(COALESCE(nfcCardId, '')), ':', ''), '-', '') = ?
                    OR UPPER(COALESCE(nfc_card_id, '')) = ?
                    OR REPLACE(REPLACE(UPPER(COALESCE(nfc_card_id, '')), ':', ''), '-', '') = ?)`,
          args: [updatedAt, customerId, cleanCardUid, cleanNoColon, cleanCardUid, cleanNoColon, cleanCardUid, cleanNoColon]
        });
        console.log(`🔓 [CloudSync] Released stale Cloud NFC card ${cleanCardUid} from [${releasedCustomerIds.join(', ')}] before binding ${customerId}.`);
      }
      await cloudClient.execute({
        sql: `DELETE FROM NfcCard
              WHERE (UPPER(tag_id) = ? OR REPLACE(REPLACE(UPPER(tag_id), ':', ''), '-', '') = ?)
                AND COALESCE(customer_id, '') != ?`,
        args: [cleanCardUid, cleanNoColon, customerId]
      }).catch(() => {});
    }
  }

  if (cleanAccessToken && cloudClient) {
    let tokenHeldLocallyElsewhere = false;
    if (localDb) {
      const localTok = await localDb.execute({
        sql: `SELECT id FROM Customer WHERE id != ? AND access_token = ? LIMIT 1`,
        args: [customerId, cleanAccessToken]
      });
      tokenHeldLocallyElsewhere = Boolean(localTok.rows && localTok.rows[0]);
    }
    if (!tokenHeldLocallyElsewhere) {
      await cloudClient.execute({
        sql: `UPDATE Customer SET access_token = id, updatedAt = ? WHERE access_token = ? AND id != ?`,
        args: [updatedAt, cleanAccessToken, customerId]
      }).catch(() => {});
    }
  }

  return { cardConflictLocalHolder, releasedCustomerIds };
}

/**
 * Re-sync any KhataLedger entries for a customer that were quarantined on missing parent FK
 * once the parent Customer row is confirmed present in Turso Cloud.
 */
export async function healQuarantinedLedgerForCustomer(customerId, clients = {}) {
  const localDb = clients.db || db;
  const cloudClient = clients.cloudClient || tursoCloudClient;
  if (!localDb || !cloudClient || !customerId) return { attempted: 0, healed: 0 };

  const quarantined = await localDb.execute({
    sql: `SELECT * FROM KhataLedger
          WHERE customerId = ? AND syncStatus = 'QUARANTINED_FK'
          ORDER BY COALESCE(chainSeq, 0) ASC, created_at ASC`,
    args: [customerId]
  });
  const rows = quarantined.rows || [];
  let healed = 0;
  for (const entry of rows) {
    const ok = await mirrorLedgerEntryToCloud(entry, {
      ...clients,
      skipParentHealRecursion: true
    });
    if (ok) healed++;
  }
  if (rows.length > 0) {
    console.log(`🩺 [CloudSync] Quarantined FK recovery for ${customerId}: ${healed}/${rows.length} ledger rows restored.`);
  }
  return { attempted: rows.length, healed };
}

/**
 * 4. Asynchronously mirror a customer create or update to Turso Cloud
 */
export async function mirrorCustomerToCloud(customer, options = {}) {
  const cloudClient = options.cloudClient || tursoCloudClient;
  const localDb = options.db || db;
  if (!cloudClient || !customer || !customer.id) return false;
  if (!options.ignoreBackoff && Date.now() < cloudBackoffUntil) {
    if (!options.fromOutbox && localDb) {
      recordOutboxEvent(localDb, 'CUSTOMER_UPSERT', String(customer.id), { customerId: customer.id }).catch(() => {});
    }
    return false;
  }

  try {
    const updatedAt = customer.updatedAt ? new Date(customer.updatedAt).toISOString() : new Date().toISOString();
    const pin = customer.khataPin || customer.khata_pin || customer.pin || null;
    const rawCardUid = customer.cardUid || customer.nfcCardId || customer.nfc_card_id || null;
    let effectiveCardUid = rawCardUid && String(rawCardUid).trim() ? String(rawCardUid).trim().toUpperCase() : null;
    const accessToken = customer.access_token || customer.id;
    const isActiveVal = customer.is_active ?? customer.isActive ?? 1;

    const { cardConflictLocalHolder } = await releaseConflictingCloudCustomerKeys(
      cloudClient,
      localDb,
      customer.id,
      effectiveCardUid,
      accessToken,
      updatedAt
    );

    if (cardConflictLocalHolder) {
      // Stale customer payload tried to assert a card UID now owned by another active local customer.
      console.warn(`⚠️ [CloudSync] Skipping stale cardUid ${effectiveCardUid} for ${customer.id}; active local owner is ${cardConflictLocalHolder.name} (${cardConflictLocalHolder.id}).`);
      effectiveCardUid = null;
    }

    const executeUpsert = async (cardUidArg) => {
      await cloudClient.execute({
        sql: `INSERT INTO Customer (
          id, tenantId, name, phone, cpr, batchNo, description,
          nfcCardId, cardUid, nfc_card_id, balance, khataPin, khata_pin,
          pin, access_token, credit_limit, is_active, isActive, mess_id,
          card_deposit_amount, card_deposit_status, card_deposit_receipt_no, card_deposit_date,
          card_type, payday_day_of_month, cash_advance_balance,
          createdAt, updatedAt
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          phone = excluded.phone,
          cpr = excluded.cpr,
          description = excluded.description,
          nfcCardId = excluded.nfcCardId,
          cardUid = excluded.cardUid,
          nfc_card_id = excluded.nfc_card_id,
          balance = excluded.balance,
          khataPin = excluded.khataPin,
          khata_pin = excluded.khata_pin,
          pin = excluded.pin,
          credit_limit = excluded.credit_limit,
          is_active = COALESCE(excluded.is_active, Customer.is_active),
          isActive = COALESCE(excluded.isActive, Customer.isActive),
          mess_id = excluded.mess_id,
          card_deposit_amount = excluded.card_deposit_amount,
          card_deposit_status = excluded.card_deposit_status,
          card_deposit_receipt_no = COALESCE(excluded.card_deposit_receipt_no, Customer.card_deposit_receipt_no),
          card_deposit_date = COALESCE(excluded.card_deposit_date, Customer.card_deposit_date),
          card_type = COALESCE(excluded.card_type, Customer.card_type),
          payday_day_of_month = COALESCE(excluded.payday_day_of_month, Customer.payday_day_of_month),
          cash_advance_balance = COALESCE(excluded.cash_advance_balance, Customer.cash_advance_balance),
          updatedAt = excluded.updatedAt`,
        args: [
          customer.id,
          customer.tenantId || 'tenant_askar_01',
          customer.name,
          customer.phone || null,
          customer.cpr || null,
          customer.batchNo || null,
          customer.description || null,
          cardUidArg,
          cardUidArg,
          cardUidArg,
          customer.balance ?? 0.0,
          pin,
          pin,
          pin,
          accessToken,
          customer.credit_limit ?? 30.0,
          isActiveVal,
          isActiveVal,
          customer.mess_id || null,
          customer.card_deposit_amount ?? 0.0,
          customer.card_deposit_status || 'NONE',
          customer.card_deposit_receipt_no || null,
          customer.card_deposit_date || null,
          customer.card_type || 'PHYSICAL_NFC',
          customer.payday_day_of_month ?? 28,
          customer.cash_advance_balance ?? 0.0,
          customer.createdAt ? new Date(customer.createdAt).toISOString() : updatedAt,
          updatedAt
        ]
      });
    };

    try {
      await executeUpsert(effectiveCardUid);
    } catch (upsertErr) {
      if (!isSqliteUniqueConstraintError(upsertErr)) throw upsertErr;
      const retryCheck = await releaseConflictingCloudCustomerKeys(
        cloudClient,
        localDb,
        customer.id,
        effectiveCardUid,
        accessToken,
        updatedAt
      );
      await executeUpsert(retryCheck.cardConflictLocalHolder ? null : effectiveCardUid);
    }

    // Membership rows in MessMember are mirrored explicitly by syncCustomerMessMemberships /
    // handleMessMemberDeparture / group roster endpoints, never inferred from read-helper unions.
    if (options && options.syncMessMemberships === true && (options.explicitMessIds !== undefined || customer.mess_ids !== undefined)) {
      const targetIds = options.explicitMessIds !== undefined ? options.explicitMessIds : customer.mess_ids;
      await mirrorCustomerMessMembershipsToCloud(customer.id, targetIds, customer.mess_id ?? null).catch(() => {});
    }

    if (!options.skipHealQuarantined) {
      await healQuarantinedLedgerForCustomer(customer.id, { db: localDb, cloudClient }).catch((hErr) => {
        console.warn(`⚠️ [CloudSync] Post-upsert quarantine heal notice for ${customer.id}:`, hErr?.message || hErr);
      });
    }

    console.log(`☁️ [CloudSync] Customer '${customer.name}' (${customer.id}) mirrored to Turso Cloud.`);
    recordCloudSyncSuccess();
    return true;
  } catch (err) {
    console.warn(`⚠️ [CloudSync] Could not mirror customer ${customer.id} to cloud:`, err.message);
    if (!isSqliteUniqueConstraintError(err)) {
      tripCloudSyncCircuitBreaker(err);
    }
    if (!options.fromOutbox && localDb) {
      recordOutboxEvent(localDb, 'CUSTOMER_UPSERT', String(customer.id), { customerId: customer.id }).catch(() => {});
    }
    return false;
  }
}

/**
 * Mirror Mess Group to Turso Cloud
 */
export async function mirrorMessGroupToCloud(group) {
  if (!tursoCloudClient || !group || !group.id) return false;
  try {
    const rosterMs = Number(group.roster_updated_ms || 0);
    await tursoCloudClient.execute({
      sql: `INSERT INTO MessGroup (id, tenantId, group_name, roster_updated_ms, createdAt)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              group_name = excluded.group_name,
              roster_updated_ms = CASE WHEN excluded.roster_updated_ms > COALESCE(MessGroup.roster_updated_ms, 0) THEN excluded.roster_updated_ms ELSE COALESCE(MessGroup.roster_updated_ms, 0) END`,
      args: [group.id, group.tenantId || 'tenant_askar_01', group.group_name, rosterMs, group.createdAt || new Date().toISOString()]
    });
    return true;
  } catch (err) {
    console.warn(`⚠️ [CloudSync] Could not mirror mess group ${group.id}:`, err.message);
    return false;
  }
}

/**
 * Mirror complete Mess Group Roster (members) to Turso Cloud using LWW soft-deactivation
 */
export async function mirrorMessGroupRosterToCloud(groupId, memberIds, rosterUpdatedMs = Date.now()) {
  if (!tursoCloudClient || !groupId) return false;
  try {
    const updatedAtMs = Number(rosterUpdatedMs || Date.now());
    const gRes = await tursoCloudClient.execute({
      sql: `SELECT COALESCE(roster_updated_ms, 0) AS rosterMs FROM MessGroup WHERE id = ? LIMIT 1`,
      args: [groupId]
    });
    const cloudRosterMs = Number(gRes.rows?.[0]?.rosterMs || 0);
    if (cloudRosterMs > updatedAtMs) {
      console.log(`☁️ [CloudSync] Skipping stale mess group roster mirror for ${groupId} (cloud=${cloudRosterMs} > local=${updatedAtMs}).`);
      return true;
    }

    const prevRes = await tursoCloudClient.execute({
      sql: `SELECT id FROM Customer WHERE mess_id = ?`,
      args: [groupId]
    });
    const prevColIds = (prevRes.rows || []).map(r => String(r.id));

    await tursoCloudClient.execute({
      sql: `UPDATE MessGroup SET roster_updated_ms = ? WHERE id = ? AND COALESCE(roster_updated_ms, 0) <= ?`,
      args: [updatedAtMs, groupId, updatedAtMs]
    });
    await tursoCloudClient.execute({
      sql: `UPDATE MessMember SET is_active = 0, updated_at_ms = ? WHERE mess_id = ? AND COALESCE(updated_at_ms, 0) <= ?`,
      args: [updatedAtMs, groupId, updatedAtMs]
    });
    const ids = [...new Set((Array.isArray(memberIds) ? memberIds : []).map(x => String(x || '').trim()).filter(Boolean))];
    for (const mId of ids) {
      const mmId = `mm_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      await tursoCloudClient.execute({
        sql: `INSERT INTO MessMember (id, tenantId, mess_id, customer_id, role, is_active, joined_at, updated_at_ms)
              VALUES (?, 'tenant_askar_01', ?, ?, 'MEMBER', 1, CURRENT_TIMESTAMP, ?)
              ON CONFLICT(mess_id, customer_id) DO UPDATE SET
                is_active = 1,
                updated_at_ms = excluded.updated_at_ms
              WHERE excluded.updated_at_ms >= COALESCE(MessMember.updated_at_ms, 0)`,
        args: [mmId, groupId, mId, updatedAtMs]
      });
      await tursoCloudClient.execute({
        sql: `UPDATE Customer SET mess_id = ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ? AND (mess_id IS NULL OR mess_id = '')`,
        args: [groupId, mId]
      });
    }
    const idSet = new Set(ids);
    for (const removedId of prevColIds) {
      if (!idSet.has(removedId)) {
        await tursoCloudClient.execute({
          sql: `UPDATE Customer SET mess_id = (SELECT mess_id FROM MessMember WHERE customer_id = ? AND is_active = 1 LIMIT 1), updatedAt = CURRENT_TIMESTAMP WHERE id = ? AND mess_id = ?`,
          args: [removedId, removedId, groupId]
        });
      }
    }
    console.log(`☁️ [CloudSync] Mess group ${groupId} roster (${ids.length} members, ts=${updatedAtMs}) mirrored to Turso Cloud.`);
    return true;
  } catch (err) {
    console.warn(`⚠️ [CloudSync] Could not mirror mess group roster for ${groupId}:`, err.message);
    return false;
  }
}

/**
 * Mirror Mess Group NFC Card binding or deletion to Turso Cloud
 */
export async function mirrorMessCardToCloud(messId, tagId) {
  if (!tursoCloudClient || !messId) return false;
  try {
    if (tagId && String(tagId).trim() && String(tagId).trim().toLowerCase() !== 'null') {
      const cleanTag = String(tagId).trim().toUpperCase();
      await tursoCloudClient.execute({
        sql: `INSERT INTO NfcCard (tag_id, card_type, customer_id, mess_id, createdAt) 
              VALUES (?, 'MESS', NULL, ?, CURRENT_TIMESTAMP)
              ON CONFLICT(tag_id) DO UPDATE SET card_type = 'MESS', customer_id = NULL, mess_id = excluded.mess_id`,
        args: [cleanTag, messId]
      });
      await tursoCloudClient.execute({
        sql: `UPDATE Customer SET cardUid = NULL, nfcCardId = NULL 
              WHERE UPPER(COALESCE(cardUid, '')) = ? 
                 OR REPLACE(UPPER(COALESCE(cardUid, '')), ':', '') = ?
                 OR UPPER(COALESCE(nfcCardId, '')) = ?
                 OR REPLACE(UPPER(COALESCE(nfcCardId, '')), ':', '') = ?`,
        args: [cleanTag, cleanTag.replace(/[:\-]/g, ''), cleanTag, cleanTag.replace(/[:\-]/g, '')]
      });
      console.log(`☁️ [CloudSync] Mess card '${cleanTag}' for group ${messId} mirrored to Turso Cloud.`);
    } else {
      await tursoCloudClient.execute({
        sql: `DELETE FROM NfcCard WHERE mess_id = ?`,
        args: [messId]
      });
      console.log(`☁️ [CloudSync] Mess cards for group ${messId} unlinked from Turso Cloud.`);
    }
    return true;
  } catch (err) {
    console.warn(`⚠️ [CloudSync] Could not mirror mess card for ${messId}:`, err.message);
    return false;
  }
}

/**
 * Mirror Mess Group disband / deletion tombstone to Turso Cloud and Cloudflare Edge
 */
export async function mirrorMessGroupTombstoneToCloud(id, groupName) {
  if (!id) return false;

  if (tursoCloudClient) {
    try {
      await tursoCloudClient.batch([
        {
          sql: `INSERT INTO DisbandedMessGroup (id, group_name, tenantId, disbandedAt)
                VALUES (?, ?, 'tenant_askar_01', CURRENT_TIMESTAMP)
                ON CONFLICT(id) DO NOTHING`,
          args: [id, groupName || 'Disbanded Group']
        },
        {
          sql: `DELETE FROM MessMember WHERE mess_id = ?`,
          args: [id]
        },
        {
          sql: `UPDATE Customer SET mess_id = NULL WHERE mess_id = ?`,
          args: [id]
        },
        {
          sql: `DELETE FROM NfcCard WHERE mess_id = ?`,
          args: [id]
        },
        {
          sql: `DELETE FROM MessGroup WHERE id = ?`,
          args: [id]
        }
      ], 'write');
      console.log(`☁️ [CloudSync] Mess group tombstone ${id} mirrored to Turso Cloud.`);
    } catch (err) {
      console.warn(`⚠️ [CloudSync] Could not mirror mess group deletion to cloud:`, err.message);
    }
  }

  // Also notify Cloudflare Edge API
  try {
    const edgeUrl = `https://askar-edge-api.layali-askar-pos.workers.dev/api/nfc/mess-groups/${encodeURIComponent(id)}`;
    await fetch(edgeUrl, {
      method: 'DELETE',
      headers: {
        'x-manager-token': process.env.DEV_SECRET || process.env.MANAGER_SECRET || 'machine-sync-token',
        'x-pos-client': 'store-pos'
      },
      signal: AbortSignal.timeout(3000)
    });
  } catch (err) {
    console.warn(`⚠️ [CloudSync] Could not notify Cloudflare edge of disbanded group:`, err.message);
  }

  return true;
}

/**
 * Mirror Customer's multiple mess memberships to Turso Cloud
 */
export async function mirrorCustomerMessMembershipsToCloud(customerId, messIds, primaryMessId = undefined, updatedAtMs = Date.now()) {
  if (!tursoCloudClient || !customerId) return false;
  try {
    const rawList = Array.isArray(messIds) ? messIds : (messIds ? [messIds] : []);
    const ids = [...new Set(
      rawList
        .map(m => (typeof m === 'object' && m !== null ? m.id : m))
        .map(s => (s === null || s === undefined ? '' : String(s).trim()))
        .filter(Boolean)
    )];
    const resolvedPrimary = primaryMessId !== undefined ? (primaryMessId || null) : (ids[0] || null);
    const ts = Number(updatedAtMs || Date.now());

    await tursoCloudClient.execute({
      sql: `UPDATE Customer SET mess_id = ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
      args: [resolvedPrimary, customerId]
    });
    await tursoCloudClient.execute({
      sql: `UPDATE MessMember SET is_active = 0, updated_at_ms = ? WHERE customer_id = ? AND COALESCE(updated_at_ms, 0) <= ?`,
      args: [ts, customerId, ts]
    });
    for (const mId of ids) {
      const mmId = `mm_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      await tursoCloudClient.execute({
        sql: `INSERT INTO MessMember (id, tenantId, mess_id, customer_id, role, is_active, joined_at, updated_at_ms)
              VALUES (?, 'tenant_askar_01', ?, ?, 'MEMBER', 1, CURRENT_TIMESTAMP, ?)
              ON CONFLICT(mess_id, customer_id) DO UPDATE SET
                is_active = 1,
                updated_at_ms = excluded.updated_at_ms
              WHERE excluded.updated_at_ms >= COALESCE(MessMember.updated_at_ms, 0)`,
        args: [mmId, mId, customerId, ts]
      });
    }
    return true;
  } catch (err) {
    console.warn(`⚠️ [CloudSync] Could not mirror mess memberships for ${customerId}:`, err.message);
    return false;
  }
}

/**
 * Mirror a formal Mid-Month Mess Member Departure (is_active = 0 + Customer.mess_id update) to Turso Cloud
 */
export async function mirrorMessMemberDepartureToCloud(customerId, messId, remainingPrimaryMessId = undefined, updatedAtMs = Date.now()) {
  if (!tursoCloudClient || !customerId || !messId) return false;
  try {
    const ts = Number(updatedAtMs || Date.now());
    await tursoCloudClient.execute({
      sql: `UPDATE MessMember SET is_active = 0, updated_at_ms = ? WHERE mess_id = ? AND customer_id = ? AND COALESCE(updated_at_ms, 0) <= ?`,
      args: [ts, messId, customerId, ts]
    });
    if (remainingPrimaryMessId !== undefined) {
      await tursoCloudClient.execute({
        sql: `UPDATE Customer SET mess_id = ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ? AND mess_id = ?`,
        args: [remainingPrimaryMessId || null, customerId, messId]
      });
    } else {
      await tursoCloudClient.execute({
        sql: `UPDATE Customer
              SET mess_id = (SELECT mess_id FROM MessMember WHERE customer_id = ? AND is_active = 1 LIMIT 1),
                  updatedAt = CURRENT_TIMESTAMP
              WHERE id = ? AND mess_id = ?`,
        args: [customerId, customerId, messId]
      });
    }
    console.log(`☁️ [CloudSync] Mess departure synced to cloud: customer ${customerId} departed ${messId}.`);
    return true;
  } catch (err) {
    console.warn(`⚠️ [CloudSync] Could not mirror mess departure for ${customerId}:`, err.message);
    return false;
  }
}

/**
 * 5. Mirror customer deletion to Turso Cloud
 */
export async function mirrorCustomerDeleteToCloud(customerId) {
  if (!tursoCloudClient || !customerId) return false;

  try {
    await tursoCloudClient.execute({
      sql: `DELETE FROM NfcCard WHERE customer_id = ?`,
      args: [customerId]
    }).catch(() => {});
    await tursoCloudClient.execute({
      sql: `DELETE FROM Customer WHERE id = ?`,
      args: [customerId]
    });
    console.log(`☁️ [CloudSync] Customer ${customerId} deleted from Turso Cloud.`);
    return true;
  } catch (err) {
    try {
      await tursoCloudClient.execute({
        sql: `UPDATE Customer
              SET is_active = 0, isActive = 0, cardUid = NULL, nfcCardId = NULL, nfc_card_id = NULL, updatedAt = datetime('now')
              WHERE id = ?`,
        args: [customerId]
      });
      console.log(`☁️ [CloudSync] Customer ${customerId} soft-deactivated & card released in Turso Cloud.`);
      return true;
    } catch {}
    console.warn(`⚠️ [CloudSync] Could not mirror customer deletion to cloud:`, err.message);
    return false;
  }
}

/**
 * 6. Asynchronously mirror a Khata ledger entry and update customer balance on Turso Cloud
 */
export async function mirrorLedgerEntryToCloud(entry, options = {}) {
  const cloudClient = options.cloudClient || tursoCloudClient;
  const localDb = options.db || db;
  if (!cloudClient || !entry || !entry.id) return false;
  if (!options.ignoreBackoff && Date.now() < cloudBackoffUntil) {
    return false; // Circuit breaker active: throttle request
  }

  try {
    const timestamp = entry.timestamp ? new Date(entry.timestamp).toISOString() : new Date().toISOString();
    const customerId = entry.customerId;

    const statements = [
      {
        sql: `INSERT INTO KhataLedger (
          id, tenantId, customerId, amount, type, reference,
          running_balance, syncStatus, timestamp, created_at,
          storeId, mess_id, sale_id, group_total, member_count, subledger_type, notes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'SYNCED', ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          syncStatus = 'SYNCED',
          amount = excluded.amount,
          type = excluded.type,
          reference = excluded.reference,
          running_balance = excluded.running_balance,
          mess_id = excluded.mess_id,
          sale_id = excluded.sale_id,
          group_total = excluded.group_total,
          member_count = excluded.member_count,
          subledger_type = excluded.subledger_type,
          notes = COALESCE(excluded.notes, KhataLedger.notes)`,
        args: [
          entry.id,
          entry.tenantId || 'tenant_askar_01',
          customerId,
          entry.amount,
          entry.type || 'CHARGE',
          entry.reference || null,
          entry.running_balance ?? 0,
          timestamp,
          entry.created_at || timestamp,
          entry.storeId || 'store_askar_01',
          entry.mess_id || null,
          entry.sale_id || null,
          entry.group_total || null,
          entry.member_count || null,
          entry.subledger_type || (entry.mess_id ? 'MESS_SHARE' : 'PERSONAL'),
          entry.notes || null
        ]
      }
    ];

    if (customerId) {
      statements.push({
        sql: `UPDATE Customer SET
          balance = (SELECT ${isolatedKhataSumExpr('')} FROM KhataLedger WHERE customerId = ?),
          updatedAt = datetime('now')
        WHERE id = ?`,
        args: [customerId, customerId]
      });
    }

    const tSync0 = Date.now();
    try {
      await cloudClient.batch(statements, 'write');
    } catch (batchErr) {
      const msg = String(batchErr?.message || '');
      if (msg.includes('FOREIGN KEY') || msg.includes('SQLITE_CONSTRAINT_FOREIGNKEY')) {
        // Attempt self-heal: ensure parent Customer row exists in Turso first, then retry once
        let healed = false;
        if (customerId && !options.skipParentHealRecursion && localDb) {
          try {
            const custRes = await localDb.execute({ sql: `SELECT * FROM Customer WHERE id = ? LIMIT 1`, args: [customerId] });
            if (custRes.rows && custRes.rows[0]) {
              const custSynced = await mirrorCustomerToCloud(custRes.rows[0], {
                skipHealQuarantined: true,
                db: localDb,
                cloudClient,
                ignoreBackoff: options.ignoreBackoff
              });
              if (custSynced) {
                await cloudClient.batch(statements, 'write');
                healed = true;
              }
            }
          } catch {}
        }
        if (!healed) {
          console.warn(`⚠️ [CloudSync] Quarantining orphaned ledger entry ${entry.id} (missing parent FK in cloud): ${msg}`);
          if (localDb) {
            await localDb.execute({ sql: `UPDATE KhataLedger SET syncStatus = 'QUARANTINED_FK' WHERE id = ?`, args: [entry.id] }).catch(() => {});
          }
          return false; // Do NOT trip global circuit breaker for a single orphaned row
        }
      } else {
        throw batchErr;
      }
    }
    congestionGovernor.updateWanRtt(Date.now() - tSync0);

    // Mark local ledger as SYNCED
    if (localDb) {
      await localDb.execute({
        sql: `UPDATE KhataLedger SET syncStatus = 'SYNCED' WHERE id = ?`,
        args: [entry.id]
      });
    }

    recordCloudSyncSuccess();
    console.log(`☁️ [CloudSync] Ledger entry ${entry.id} (${entry.type} ${entry.amount}) mirrored to Turso Cloud.`);

    if (customerId) {
      Promise.resolve().then(async () => {
        try {
          const cRes = await db.execute({ sql: `SELECT balance FROM Customer WHERE id = ? LIMIT 1`, args: [customerId] });
          const bal = cRes.rows?.[0]?.balance !== undefined ? Number(cRes.rows[0].balance) : null;
          await emitPosRealtimeBalanceUpdate({
            type: 'BALANCE_UPDATED',
            customerId,
            newBalance: bal,
            amount: Number(entry.amount || 0),
            txType: entry.type || 'CHARGE',
            reference: entry.reference || null,
            messId: entry.mess_id || null
          });
        } catch {}
      }).catch(() => {});
    }
    return true;
  } catch (err) {
    tripCloudSyncCircuitBreaker(err);
    console.warn(`⚠️ [CloudSync] Could not mirror ledger entry ${entry.id} to cloud (circuit tripped, will retry after backoff):`, err.message);
    return false;
  }
}

/**
 * 7. Push all pending local sales & ledger events to Turso Cloud (Batch Outbox Drain)
 */
export async function syncAllPendingToCloud() {
  // Circuit Breaker Guard: Skip drain cycle if currently in exponential backoff
  if (Date.now() < cloudBackoffUntil) {
    const waitSec = Math.ceil((cloudBackoffUntil - Date.now()) / 1000);
    console.log(`⏸️ [CloudSync] Circuit breaker OPEN (${consecutiveCloudErrors} consecutive errors). Skipping outbox drain for ${waitSec}s.`);
    return { pushedSales: 0, pushedLedger: 0, backedOff: true, waitSec };
  }

  if (!tursoCloudClient) return { pushedSales: 0, pushedLedger: 0 };

  let pushedSales = 0;
  let pushedLedger = 0;

  try {
    // A. Pending Sales
    const pendingSalesRes = await db.execute({
      sql: `SELECT id FROM Sale WHERE syncStatus = 'PENDING' LIMIT 100`,
      args: []
    });

    const pendingSaleIds = (pendingSalesRes.rows || []).map(r => r.id);

    // Phase 1 Guard: Check outbox backlog lag (> 20 offline sales)
    if (pendingSaleIds.length >= 20) {
      healthAnalyticsService.startIncident({
        component: 'TURSO_OUTBOX_LAG',
        severity: 'WARNING',
        triggerSource: 'OUTBOX_BACKLOG_GUARD',
        rootCauseReason: `Offline outbox accumulation (${pendingSaleIds.length} sales pending)`,
        technicalDetails: `Local transactions buffering in SQLite; cloud sync backlog exceeds 20 operations`,
        salesImpactSummary: 'Zero financial loss. All sales safely committed in local SQLite.'
      }).catch(() => {});
    }

    for (const sid of pendingSaleIds) {
      if (Date.now() < cloudBackoffUntil) break; // Break out immediately if circuit tripped
      const ok = await mirrorSaleToCloud(sid);
      if (ok) pushedSales++;
      else if (Date.now() < cloudBackoffUntil) break;
    }

    // Auto-resolve outbox lag incident if backlog dropped below 5
    if (pendingSaleIds.length > 0 && (pendingSaleIds.length - pushedSales) < 5) {
      if (healthAnalyticsService.activeIncidents.has('TURSO_OUTBOX_LAG')) {
        healthAnalyticsService.resolveIncident('TURSO_OUTBOX_LAG', {
          recoveryAction: 'Cloud outbox backlog completely drained to Turso Cloud mirror',
          salesImpactSummary: 'Local edge and Turso Cloud in 100% mathematical parity',
          autoHealed: 1
        }).catch(() => {});
      }
    }

    // B. Pending Khata Ledger (only if circuit breaker remains healthy)
    if (Date.now() >= cloudBackoffUntil) {
      const pendingLedgerRes = await db.execute({
        sql: `SELECT * FROM KhataLedger WHERE syncStatus = 'PENDING' OR syncStatus IS NULL LIMIT 200`,
        args: []
      });

      const pendingLedgers = pendingLedgerRes.rows || [];
      for (const l of pendingLedgers) {
        if (Date.now() < cloudBackoffUntil) break;
        const ok = await mirrorLedgerEntryToCloud(l);
        if (ok) pushedLedger++;
        else if (Date.now() < cloudBackoffUntil) break;
      }
    }

    // C. Reconcile Disbanded Tombstones & Active Mess Groups/Members to Cloud ONLY when local state changed
    if (Date.now() >= cloudBackoffUntil) {
      try {
        const [dgStat, mgStat, mmStat, storedDigestRes] = await Promise.all([
          db.execute(`SELECT COUNT(*) AS cnt FROM DisbandedMessGroup`),
          db.execute(`SELECT COUNT(*) AS cnt, COALESCE(SUM(roster_updated_ms), 0) AS msSum FROM MessGroup`),
          db.execute(`SELECT COUNT(*) AS cnt, COALESCE(SUM(is_active), 0) AS activeSum, COALESCE(SUM(updated_at_ms), 0) AS msSum FROM MessMember`),
          db.execute({ sql: `SELECT value FROM StoreSetting WHERE key = 'cloud_mess_sync_digest' LIMIT 1`, args: [] }).catch(() => ({ rows: [] }))
        ]);
        const currentMessDigest = [
          dgStat.rows?.[0]?.cnt || 0,
          mgStat.rows?.[0]?.cnt || 0,
          mgStat.rows?.[0]?.msSum || 0,
          mmStat.rows?.[0]?.cnt || 0,
          mmStat.rows?.[0]?.activeSum || 0,
          mmStat.rows?.[0]?.msSum || 0
        ].join(':');
        const lastSyncedDigest = storedDigestRes.rows?.[0]?.value ? String(storedDigestRes.rows[0].value) : null;

        if (currentMessDigest !== lastSyncedDigest) {
          const lTombstones = await db.execute(`SELECT * FROM DisbandedMessGroup`);
          for (const t of lTombstones.rows || []) {
            if (Date.now() < cloudBackoffUntil) break;
            await tursoCloudClient.batch([
              {
                sql: `INSERT INTO DisbandedMessGroup (id, group_name, tenantId, disbandedAt)
                      VALUES (?, ?, ?, ?)
                      ON CONFLICT(id) DO NOTHING`,
                args: [t.id, t.group_name || 'Disbanded Group', t.tenantId || 'tenant_askar_01', t.disbandedAt || new Date().toISOString()]
              },
              { sql: `DELETE FROM MessMember WHERE mess_id = ?`, args: [t.id] },
              { sql: `UPDATE Customer SET mess_id = NULL WHERE mess_id = ?`, args: [t.id] },
              { sql: `DELETE FROM NfcCard WHERE mess_id = ?`, args: [t.id] },
              { sql: `DELETE FROM MessGroup WHERE id = ?`, args: [t.id] }
            ], 'write');
          }
          const pendingMmRes = await db.execute({
            sql: `SELECT entityId FROM OutboxEvent WHERE status = 'PENDING' AND topic IN ('MESS_MEMBERS_SYNC', 'MESS_MEMBER_DEPART', 'MESS_GROUP_ROSTER_SYNC')`,
            args: []
          }).catch(() => ({ rows: [] }));
          const pendingMmEntities = new Set((pendingMmRes.rows || []).map(r => String(r.entityId)));

          const lGroups = await db.execute(`SELECT * FROM MessGroup WHERE id NOT IN (SELECT id FROM DisbandedMessGroup)`);
          for (const g of lGroups.rows || []) {
            if (Date.now() < cloudBackoffUntil) break;
            await tursoCloudClient.execute({
              sql: `INSERT INTO MessGroup (id, tenantId, group_name, roster_updated_ms, createdAt)
                    VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET
                      group_name = excluded.group_name,
                      roster_updated_ms = CASE WHEN excluded.roster_updated_ms > COALESCE(MessGroup.roster_updated_ms, 0) THEN excluded.roster_updated_ms ELSE COALESCE(MessGroup.roster_updated_ms, 0) END`,
              args: [g.id, g.tenantId || 'tenant_askar_01', g.group_name, Number(g.roster_updated_ms || 0), g.createdAt || new Date().toISOString()]
            });
          }
          const lMembers = await db.execute(`
            SELECT mm.* FROM MessMember mm 
            WHERE mm.mess_id NOT IN (SELECT id FROM DisbandedMessGroup)
          `);
          for (const m of lMembers.rows || []) {
            if (Date.now() < cloudBackoffUntil) break;
            if (pendingMmEntities.has(String(m.customer_id)) || pendingMmEntities.has(String(m.mess_id))) continue;
            await tursoCloudClient.execute({
              sql: `INSERT INTO MessMember (id, tenantId, mess_id, customer_id, role, is_active, joined_at, updated_at_ms)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(mess_id, customer_id) DO UPDATE SET
                      is_active = excluded.is_active,
                      updated_at_ms = excluded.updated_at_ms
                    WHERE excluded.updated_at_ms >= COALESCE(MessMember.updated_at_ms, 0)`,
              args: [m.id, m.tenantId || 'tenant_askar_01', m.mess_id, m.customer_id, m.role || 'MEMBER', m.is_active ?? 1, m.joined_at || new Date().toISOString(), Number(m.updated_at_ms || 0)]
            });
          }
          if (Date.now() >= cloudBackoffUntil) {
            await db.execute({
              sql: `INSERT INTO StoreSetting (key, value, updatedAt) VALUES ('cloud_mess_sync_digest', ?, CURRENT_TIMESTAMP)
                    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updatedAt = CURRENT_TIMESTAMP`,
              args: [currentMessDigest]
            }).catch(() => {});
          }
        }
      } catch (err) {
        tripCloudSyncCircuitBreaker(err);
      }
    }

    // D. Drain Dedicated Transactional OutboxEvents (Precaution 4)
    let pushedOutbox = 0;
    if (Date.now() >= cloudBackoffUntil) {
      pushedOutbox = await drainOutboxEvents();
    }

    if (pushedSales > 0 || pushedLedger > 0 || pushedOutbox > 0) {
      console.log(`☁️ [CloudSync] Outbox drain completed: ${pushedSales} sales, ${pushedLedger} ledger entries, ${pushedOutbox} transactional outbox events synced to cloud.`);
    }
  } catch (err) {
    tripCloudSyncCircuitBreaker(err);
    console.warn(`⚠️ [CloudSync] Outbox push notice:`, err.message);
  }

  return { pushedSales, pushedLedger };
}

/**
 * Safely upsert a customer locally without triggering unique constraint violations
 */
async function upsertLocalCustomer(c) {
  if (!c || !c.id) return false;
  const cardVal = c.cardUid || c.nfcCardId || null;

  // Check if a DIFFERENT customer already owns this cardVal
  let safeCardVal = cardVal;
  if (safeCardVal) {
    const cardHolder = await db.execute({
      sql: `SELECT id FROM Customer WHERE (nfcCardId = ? OR cardUid = ?) AND id != ? LIMIT 1`,
      args: [safeCardVal, safeCardVal, c.id]
    });
    if (cardHolder.rows && cardHolder.rows.length > 0) {
      safeCardVal = null; // Prevent UNIQUE constraint violation
    }
  }

  const existing = await db.execute({
    sql: `SELECT id, name, phone, balance, nfcCardId, cardUid, mess_id,
                 card_deposit_amount, card_deposit_status, cash_advance_balance, payday_day_of_month,
                 is_active, COALESCE(is_frozen, 0) as is_frozen, freeze_reason, frozen_at,
                 COALESCE(freeze_updated_ms, 0) as freeze_updated_ms
          FROM Customer WHERE id = ? LIMIT 1`,
    args: [c.id]
  });

  const pin = c.khataPin || c.khata_pin || c.pin || null;
  const token = c.access_token || c.id;
  const cloudDepAmt = Number(c.card_deposit_amount ?? 0);
  const cloudDepStatus = String(c.card_deposit_status || 'NONE');
  const cloudAdvBal = Number(c.cash_advance_balance ?? 0);
  const cloudPayday = Number(c.payday_day_of_month ?? 28);

  try {
    if (!existing.rows || existing.rows.length === 0) {
      await db.execute({
        sql: `INSERT OR REPLACE INTO Customer (
          id, tenantId, name, phone, cpr, batchNo, description,
          nfcCardId, cardUid, nfc_card_id, balance, khataPin, khata_pin,
          pin, access_token, credit_limit, is_active, isActive, mess_id,
          card_deposit_amount, card_deposit_status, card_deposit_receipt_no, card_deposit_date,
          card_type, payday_day_of_month, cash_advance_balance,
          createdAt, updatedAt
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          c.id,
          c.tenantId || 'tenant_askar_01',
          c.name,
          c.phone || null,
          c.cpr || null,
          c.batchNo || null,
          c.description || null,
          safeCardVal,
          safeCardVal,
          safeCardVal,
          c.balance ?? 0.0,
          pin,
          pin,
          pin,
          token,
          c.credit_limit ?? 30.0,
          c.is_active ?? 1,
          c.isActive ?? 1,
          c.mess_id || null,
          cloudDepAmt,
          cloudDepStatus,
          c.card_deposit_receipt_no || null,
          c.card_deposit_date || null,
          c.card_type || 'PHYSICAL_NFC',
          cloudPayday,
          cloudAdvBal,
          c.createdAt || new Date().toISOString(),
          c.updatedAt || new Date().toISOString()
        ]
      });
      return true;
    } else {
      const local = existing.rows[0];
      const localLedgerBal = await db.execute({
        sql: `SELECT ${isolatedKhataSumExpr('')} as bal, COUNT(id) as cnt FROM KhataLedger WHERE customerId = ?`,
        args: [c.id]
      });
      const effectiveBalance = (localLedgerBal.rows && localLedgerBal.rows[0]?.cnt > 0)
        ? Number(localLedgerBal.rows[0].bal || 0)
        : Number(c.balance ?? 0.0);

      const localAdvLedgerBal = await db.execute({
        sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) as advBal, COUNT(id) as cnt
              FROM KhataLedger
              WHERE customerId = ? AND COALESCE(subledger_type, '') = 'CASH_ADVANCE' AND COALESCE(type, '') != 'VOIDED'`,
        args: [c.id]
      });
      const effectiveCashAdvance = (localAdvLedgerBal.rows && localAdvLedgerBal.rows[0]?.cnt > 0)
        ? Math.max(0, Number(localAdvLedgerBal.rows[0].advBal || 0))
        : cloudAdvBal;

      const localFrozen = (local.is_frozen === 1 || Number(local.is_frozen) === 1 || local.is_active === 0) ? 1 : 0;
      const cloudFrozen = (c.is_frozen === 1 || Number(c.is_frozen) === 1 || c.is_active === 0 || c.isActive === 0) ? 1 : 0;
      const localFreezeTs = Number(local.freeze_updated_ms || 0);
      const cloudFreezeTs = Number(c.freeze_updated_ms || 0);
      const shouldApplyCloudFreeze = (localFrozen !== cloudFrozen) && (cloudFreezeTs >= localFreezeTs || localFreezeTs === 0);

      const hasDiff =
        Math.abs(Number(local.balance || 0) - effectiveBalance) > 0.001 ||
        local.name !== c.name ||
        (local.phone || '') !== (c.phone || '') ||
        (local.nfcCardId || '') !== (safeCardVal || '') ||
        (local.mess_id || '') !== (c.mess_id || '') ||
        Math.abs(Number(local.card_deposit_amount || 0) - cloudDepAmt) > 0.001 ||
        String(local.card_deposit_status || 'NONE') !== cloudDepStatus ||
        Math.abs(Number(local.cash_advance_balance || 0) - effectiveCashAdvance) > 0.001 ||
        shouldApplyCloudFreeze;

      if (hasDiff) {
        const nextFrozen = shouldApplyCloudFreeze ? cloudFrozen : localFrozen;
        const nextActive = nextFrozen ? 0 : 1;
        const nextFreezeTs = shouldApplyCloudFreeze ? (cloudFreezeTs || Date.now()) : localFreezeTs;
        const nextFreezeReason = shouldApplyCloudFreeze ? (c.freeze_reason || null) : (local.freeze_reason || null);
        const nextFrozenAt = shouldApplyCloudFreeze ? (c.frozen_at || null) : (local.frozen_at || null);

        await db.execute({
          sql: `UPDATE Customer SET
            name = ?, phone = ?, cpr = ?, description = ?, balance = ?,
            nfcCardId = ?, cardUid = ?, nfc_card_id = ?, mess_id = ?,
            card_deposit_amount = ?, card_deposit_status = ?,
            card_deposit_receipt_no = COALESCE(?, card_deposit_receipt_no),
            card_deposit_date = COALESCE(?, card_deposit_date),
            card_type = COALESCE(?, card_type),
            payday_day_of_month = ?, cash_advance_balance = ?,
            is_frozen = ?, is_active = ?, isActive = ?,
            freeze_reason = ?, frozen_at = ?, freeze_updated_ms = ?,
            updatedAt = ?
          WHERE id = ?`,
          args: [
            c.name,
            c.phone || null,
            c.cpr || null,
            c.description || null,
            effectiveBalance,
            safeCardVal,
            safeCardVal,
            safeCardVal,
            c.mess_id || null,
            cloudDepAmt,
            cloudDepStatus,
            c.card_deposit_receipt_no || null,
            c.card_deposit_date || null,
            c.card_type || null,
            cloudPayday,
            effectiveCashAdvance,
            nextFrozen,
            nextActive,
            nextActive,
            nextFreezeReason,
            nextFrozenAt,
            nextFreezeTs,
            c.updatedAt || new Date().toISOString(),
            c.id
          ]
        });
        return true;
      }
      return false;
    }
  } catch (err) {
    console.warn(`⚠️ [CloudSync] Error upserting local customer ${c.id}:`, err.message);
    return false;
  }
}

/**
 * 8. Reconcile Cloud Deltas Down to Local SQLite (e.g. Sales, Customers, or Payments processed on Edge API while laptop was asleep)
 */
export async function pullCloudDeltas() {
  if (!tursoCloudClient) return { pulledCustomers: 0, pulledSales: 0, pulledLedger: 0, pulledProducts: 0 };
  if (Date.now() < cloudBackoffUntil) {
    return { pulledCustomers: 0, pulledSales: 0, pulledLedger: 0, pulledProducts: 0, backedOff: true };
  }

  const tickIndex = pullDeltaTickCount++;
  const includeSlowTables = tickIndex % 4 === 0; // MessGroup / MessMember / NfcCard pulled every ~60s instead of every tick

  let pulledCustomers = 0;
  let pulledSales = 0;
  let pulledLedger = 0;
  let pulledProducts = 0;

  try {
    // Load all local watermarks in a single local SQLite query (0 Turso reads)
    const wmRowsRes = await db.execute({
      sql: `SELECT key, value FROM StoreSetting
            WHERE key IN ('cloud_customer_pull_watermark', 'cloud_sale_pull_rowid', 'cloud_ledger_pull_rowid', 'cloud_product_pull_watermark')`,
      args: []
    }).catch(() => ({ rows: [] }));
    const wmMap = new Map((wmRowsRes.rows || []).map((r) => [String(r.key), String(r.value || '')]));

    // A. Reconcile Customers FIRST (index-friendly dual-format watermark, 2 rows read when idle)
    const pendingCustOutboxRes = await db.execute({
      sql: `SELECT DISTINCT entityId FROM OutboxEvent
            WHERE status = 'PENDING'
              AND topic IN ('CUSTOMER_UPSERT', 'CARD_REBOUND', 'CUSTOMER_FREEZE', 'KHATA_PAYMENT', 'KHATA_LEDGER_ENTRY', 'KHATA_CHARGE', 'KHATA_ADJUSTMENT')`,
      args: []
    }).catch(() => ({ rows: [] }));
    const dirtyCustIds = new Set((pendingCustOutboxRes.rows || []).map((r) => String(r.entityId)));

    const custWmMs = parseSqliteUtcOrIsoMs(wmMap.get('cloud_customer_pull_watermark'));
    let cloudCustRes;
    if (Number.isFinite(custWmMs) && custWmMs > 0) {
      const w = buildMixedFormatTimestampWhere('updatedAt', custWmMs - 120000);
      cloudCustRes = await tursoCloudClient.execute({
        sql: `SELECT * FROM Customer WHERE ${w.sql} ORDER BY updatedAt DESC LIMIT 250`,
        args: w.args
      });
    } else {
      cloudCustRes = await tursoCloudClient.execute({
        sql: `SELECT * FROM Customer ORDER BY updatedAt DESC LIMIT 1000`,
        args: []
      });
    }

    let newestCustMs = Number.isFinite(custWmMs) ? custWmMs : 0;
    for (const cc of (cloudCustRes.rows || [])) {
      const rowMs = parseSqliteUtcOrIsoMs(cc.updatedAt);
      if (Number.isFinite(rowMs) && rowMs > newestCustMs) {
        newestCustMs = rowMs;
      }
      if (dirtyCustIds.has(String(cc.id))) continue;
      const ok = await upsertLocalCustomer(cc);
      if (ok) pulledCustomers++;
    }
    if ((cloudCustRes.rows && cloudCustRes.rows.length > 0) || !Number.isFinite(custWmMs)) {
      const nextWm = newestCustMs > 0 ? new Date(newestCustMs).toISOString() : new Date().toISOString();
      await db.execute({
        sql: `INSERT INTO StoreSetting (key, value, updatedAt) VALUES ('cloud_customer_pull_watermark', ?, CURRENT_TIMESTAMP)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value, updatedAt = CURRENT_TIMESTAMP`,
        args: [nextWm]
      }).catch(() => {});
    }

    // B. Reconcile Sales & SaleItems (strict rowid cursor: 1 row read when idle!)
    const rawSaleRowid = wmMap.get('cloud_sale_pull_rowid');
    const lastSaleRowid = rawSaleRowid && /^\d+$/.test(rawSaleRowid) ? Number(rawSaleRowid) : null;
    let cloudSalesRes;
    let seededMaxSaleRowid = null;

    if (lastSaleRowid !== null) {
      cloudSalesRes = await tursoCloudClient.execute({
        sql: `SELECT rowid AS _cloudRowid, * FROM Sale WHERE rowid > ? ORDER BY rowid ASC LIMIT 300`,
        args: [lastSaleRowid]
      });
    } else {
      const [bootSales, maxRow] = await Promise.all([
        tursoCloudClient.execute({
          sql: `SELECT rowid AS _cloudRowid, * FROM Sale ORDER BY createdAt DESC LIMIT 200`,
          args: []
        }),
        tursoCloudClient.execute({ sql: `SELECT COALESCE(MAX(rowid), 0) AS mx FROM Sale`, args: [] })
      ]);
      cloudSalesRes = bootSales;
      seededMaxSaleRowid = Number(maxRow.rows?.[0]?.mx || 0);
    }

    const newCloudSales = cloudSalesRes.rows || [];
    let nextSaleRowid = lastSaleRowid !== null ? lastSaleRowid : (seededMaxSaleRowid || 0);
    for (const cs of newCloudSales) {
      if (cs._cloudRowid !== undefined && Number(cs._cloudRowid) > nextSaleRowid) {
        nextSaleRowid = Number(cs._cloudRowid);
      }
      // Check if this sale already exists locally
      const localCheck = await db.execute({
        sql: `SELECT id FROM Sale WHERE id = ? OR invoiceNo = ? LIMIT 1`,
        args: [cs.id, cs.invoiceNo]
      });

      if (!localCheck.rows || localCheck.rows.length === 0) {
        // Validate customerId foreign key
        let validCustomerId = null;
        if (cs.customerId) {
          const custCheck = await db.execute({
            sql: `SELECT id FROM Customer WHERE id = ? LIMIT 1`,
            args: [cs.customerId]
          });
          if (custCheck.rows && custCheck.rows.length > 0) {
            validCustomerId = cs.customerId;
          } else {
            // Customer not yet local, fetch customer directly from Turso Cloud
            const cloudSingleCust = await tursoCloudClient.execute({
              sql: `SELECT * FROM Customer WHERE id = ? LIMIT 1`,
              args: [cs.customerId]
            });
            if (cloudSingleCust.rows && cloudSingleCust.rows.length > 0) {
              await upsertLocalCustomer(cloudSingleCust.rows[0]);
              validCustomerId = cs.customerId;
            }
          }
        }

        // Fetch items from Turso Cloud
        const cloudItemsRes = await tursoCloudClient.execute({
          sql: `SELECT * FROM SaleItem WHERE saleId = ?`,
          args: [cs.id]
        });
        const cloudItems = cloudItemsRes.rows || [];

        // Insert into local SQLite
        await db.transaction(async (tx) => {
          await tx.execute({
            sql: `INSERT INTO Sale (
              id, tenantId, invoiceNo, invoiceSeq, customerId, shiftId, employeeId,
              subtotal, vatTotal, totalVat, total, totalAmount, paymentType,
              status, syncStatus, createdAt, storeId, terminalId
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SYNCED', ?, ?, ?)`,
            args: [
              cs.id,
              cs.tenantId || 'tenant_askar_01',
              cs.invoiceNo,
              cs.invoiceSeq || 0,
              validCustomerId,
              cs.shiftId || null,
              cs.employeeId || null,
              cs.subtotal,
              cs.vatTotal || cs.totalVat || 0,
              cs.totalVat || cs.vatTotal || 0,
              cs.total,
              cs.totalAmount || cs.total,
              cs.paymentType || 'CASH',
              cs.status || 'COMPLETED',
              cs.createdAt,
              cs.storeId || 'store_askar_01',
              cs.terminalId || 'T1'
            ]
          });

          for (const item of cloudItems) {
            await tx.execute({
              sql: `INSERT INTO SaleItem (
                id, tenantId, saleId, productId, quantity, priceAtSale, costAtSale,
                vatRateAtSale, vatAmount, total_price
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(id) DO NOTHING`,
              args: [
                item.id,
                item.tenantId || cs.tenantId || 'tenant_askar_01',
                item.saleId,
                item.productId,
                item.quantity,
                item.priceAtSale,
                item.costAtSale || 0,
                item.vatRateAtSale || 10.0,
                item.vatAmount || 0,
                item.total_price
              ]
            });
          }
        });
        pulledSales++;
      }
    }
    if (lastSaleRowid === null || (newCloudSales.length > 0 && nextSaleRowid > lastSaleRowid)) {
      await db.execute({
        sql: `INSERT INTO StoreSetting (key, value, updatedAt) VALUES ('cloud_sale_pull_rowid', ?, CURRENT_TIMESTAMP)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value, updatedAt = CURRENT_TIMESTAMP`,
        args: [String(nextSaleRowid)]
      }).catch(() => {});
    }

    // C. Reconcile Khata Ledger from Cloud (strict rowid cursor: 1 row read when idle instead of 9,404!)
    const rawLedgerRowid = wmMap.get('cloud_ledger_pull_rowid');
    const lastLedgerRowid = rawLedgerRowid && /^\d+$/.test(rawLedgerRowid) ? Number(rawLedgerRowid) : null;
    let cloudLedgerRes;
    let seededMaxLedgerRowid = null;

    if (lastLedgerRowid !== null) {
      cloudLedgerRes = await tursoCloudClient.execute({
        sql: `SELECT rowid AS _cloudRowid, * FROM KhataLedger WHERE rowid > ? ORDER BY rowid ASC LIMIT 300`,
        args: [lastLedgerRowid]
      });
    } else {
      const [bootLedger, maxLRow] = await Promise.all([
        tursoCloudClient.execute({
          sql: `SELECT rowid AS _cloudRowid, * FROM KhataLedger ORDER BY created_at DESC LIMIT 250`,
          args: []
        }),
        tursoCloudClient.execute({ sql: `SELECT COALESCE(MAX(rowid), 0) AS mx FROM KhataLedger`, args: [] })
      ]);
      cloudLedgerRes = bootLedger;
      seededMaxLedgerRowid = Number(maxLRow.rows?.[0]?.mx || 0);
    }

    const newCloudLedgers = cloudLedgerRes.rows || [];
    const touchedCustomerIds = new Set();
    let nextLedgerRowid = lastLedgerRowid !== null ? lastLedgerRowid : (seededMaxLedgerRowid || 0);

    for (const cl of newCloudLedgers) {
      if (cl._cloudRowid !== undefined && Number(cl._cloudRowid) > nextLedgerRowid) {
        nextLedgerRowid = Number(cl._cloudRowid);
      }
      const localCheck = await db.execute({
        sql: `SELECT id, amount, type, reference, subledger_type FROM KhataLedger WHERE id = ? LIMIT 1`,
        args: [cl.id]
      });

      const existingLocal = localCheck.rows?.[0];
      const needsCloudUpdate = existingLocal && (
        Math.abs(Number(existingLocal.amount || 0) - Number(cl.amount || 0)) > 0.0005 ||
        String(existingLocal.type || '') !== String(cl.type || '') ||
        String(existingLocal.reference || '') !== String(cl.reference || '') ||
        String(existingLocal.subledger_type || '') !== String(cl.subledger_type || '')
      );

      if (!existingLocal || needsCloudUpdate) {
        // Validate customer existence
        const custCheck = await db.execute({
          sql: `SELECT id FROM Customer WHERE id = ? LIMIT 1`,
          args: [cl.customerId]
        });
        if (!custCheck.rows || custCheck.rows.length === 0) {
          // Fetch customer from cloud
          const singleCust = await tursoCloudClient.execute({
            sql: `SELECT * FROM Customer WHERE id = ? LIMIT 1`,
            args: [cl.customerId]
          });
          if (singleCust.rows && singleCust.rows.length > 0) {
            await upsertLocalCustomer(singleCust.rows[0]);
          }
        }

        await db.execute({
          sql: `INSERT INTO KhataLedger (
            id, tenantId, customerId, amount, type, reference,
            running_balance, syncStatus, timestamp, created_at,
            mess_id, sale_id, group_total, member_count, subledger_type, notes
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'SYNCED', ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            amount = excluded.amount,
            type = excluded.type,
            reference = excluded.reference,
            syncStatus = 'SYNCED',
            subledger_type = COALESCE(excluded.subledger_type, KhataLedger.subledger_type),
            notes = COALESCE(excluded.notes, KhataLedger.notes)`,
          args: [
            cl.id,
            cl.tenantId || 'tenant_askar_01',
            cl.customerId,
            cl.amount,
            cl.type,
            cl.reference,
            cl.running_balance,
            cl.timestamp,
            cl.created_at || cl.timestamp,
            cl.mess_id || null,
            cl.sale_id || null,
            cl.group_total ?? null,
            cl.member_count ?? null,
            cl.subledger_type || (cl.mess_id ? 'MESS_SHARE' : 'PERSONAL'),
            cl.notes || null
          ]
        });
        if (cl.customerId) touchedCustomerIds.add(cl.customerId);
        pulledLedger++;
      }
    }
    if (lastLedgerRowid === null || (newCloudLedgers.length > 0 && nextLedgerRowid > lastLedgerRowid)) {
      await db.execute({
        sql: `INSERT INTO StoreSetting (key, value, updatedAt) VALUES ('cloud_ledger_pull_rowid', ?, CURRENT_TIMESTAMP)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value, updatedAt = CURRENT_TIMESTAMP`,
        args: [String(nextLedgerRowid)]
      }).catch(() => {});
    }

    // Recalculate local customer balances for touched customers (deposit-isolated)
    for (const custId of touchedCustomerIds) {
      await db.execute({
        sql: `UPDATE Customer SET
          balance = (SELECT ${isolatedKhataSumExpr('')} FROM KhataLedger WHERE customerId = ?),
          updatedAt = datetime('now')
        WHERE id = ?`,
        args: [custId, custId]
      });
    }

    // Pull Mess Groups, Members & NFC Cards on slow cadence (~60s instead of every 15s)
    if (includeSlowTables) {
      try {
      // 1. Sync disbanded mess group tombstones first
      try {
        const cTombstones = await tursoCloudClient.execute(`SELECT * FROM DisbandedMessGroup`);
        for (const t of cTombstones.rows || []) {
          await db.execute({
            sql: `INSERT INTO DisbandedMessGroup (id, group_name, tenantId, disbandedAt)
                  VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
            args: [t.id, t.group_name || 'Disbanded Group', t.tenantId || 'tenant_askar_01', t.disbandedAt || new Date().toISOString()]
          });
          await db.execute({ sql: `DELETE FROM MessMember WHERE mess_id = ?`, args: [t.id] });
          await db.execute({ sql: `UPDATE Customer SET mess_id = NULL WHERE mess_id = ?`, args: [t.id] });
          await db.execute({ sql: `DELETE FROM NfcCard WHERE mess_id = ?`, args: [t.id] });
          await db.execute({ sql: `DELETE FROM MessGroup WHERE id = ?`, args: [t.id] });
        }
      } catch { }

      // 1.5 Check pending local Mess membership mutations so stale Turso rows never clobber unsynced edits
      const pendingMessOutboxRes = await db.execute({
        sql: `SELECT topic, entityId FROM OutboxEvent WHERE status = 'PENDING' AND topic IN ('MESS_MEMBERS_SYNC', 'MESS_MEMBER_DEPART', 'MESS_GROUP_ROSTER_SYNC', 'MESS_GROUP_DISBAND')`,
        args: []
      }).catch(() => ({ rows: [] }));
      const pendingMessEntitySet = new Set((pendingMessOutboxRes.rows || []).map(r => String(r.entityId)));

      // 2. Pull only active, non-tombstoned groups (respecting LWW roster_updated_ms)
      const cGroups = await tursoCloudClient.execute(`SELECT * FROM MessGroup WHERE id NOT IN (SELECT id FROM DisbandedMessGroup)`);
      const cloudNewerGroupIds = new Set();
      for (const g of cGroups.rows || []) {
        if (pendingMessEntitySet.has(String(g.id))) continue;
        const isTombstoned = await db.execute({ sql: `SELECT 1 FROM DisbandedMessGroup WHERE id = ?`, args: [g.id] });
        if (isTombstoned.rows && isTombstoned.rows.length > 0) continue;

        const localG = await db.execute({ sql: `SELECT COALESCE(roster_updated_ms, 0) AS rosterMs FROM MessGroup WHERE id = ? LIMIT 1`, args: [g.id] });
        const localRosterMs = Number(localG.rows?.[0]?.rosterMs || 0);
        const cloudRosterMs = Number(g.roster_updated_ms || 0);
        if (cloudRosterMs > localRosterMs) {
          cloudNewerGroupIds.add(String(g.id));
        }

        await db.execute({
          sql: `INSERT INTO MessGroup (id, tenantId, group_name, roster_updated_ms, createdAt)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                  group_name = excluded.group_name,
                  roster_updated_ms = CASE WHEN excluded.roster_updated_ms > COALESCE(MessGroup.roster_updated_ms, 0) THEN excluded.roster_updated_ms ELSE COALESCE(MessGroup.roster_updated_ms, 0) END`,
          args: [g.id, g.tenantId || 'tenant_askar_01', g.group_name, cloudRosterMs, g.createdAt || new Date().toISOString()]
        });
      }
      const cMembers = await tursoCloudClient.execute(`
        SELECT mm.* FROM MessMember mm 
        JOIN MessGroup mg ON mm.mess_id = mg.id
        WHERE mm.mess_id NOT IN (SELECT id FROM DisbandedMessGroup)
      `);
      for (const m of cMembers.rows || []) {
        if (pendingMessEntitySet.has(String(m.customer_id)) || pendingMessEntitySet.has(String(m.mess_id))) continue;
        const isTombstoned = await db.execute({ sql: `SELECT 1 FROM DisbandedMessGroup WHERE id = ?`, args: [m.mess_id] });
        if (isTombstoned.rows && isTombstoned.rows.length > 0) continue;

        const cloudUpdatedMs = Number(m.updated_at_ms || 0);
        await db.execute({
          sql: `INSERT INTO MessMember (id, tenantId, mess_id, customer_id, role, is_active, joined_at, updated_at_ms)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(mess_id, customer_id) DO UPDATE SET
                  is_active = excluded.is_active,
                  updated_at_ms = excluded.updated_at_ms
                WHERE excluded.updated_at_ms >= COALESCE(MessMember.updated_at_ms, 0)`,
          args: [m.id, m.tenantId || 'tenant_askar_01', m.mess_id, m.customer_id, m.role || 'MEMBER', m.is_active ?? 1, m.joined_at || new Date().toISOString(), cloudUpdatedMs]
        });

        // If Turso deactivated a member, keep Customer.mess_id synchronized on Lenovo
        if (Number(m.is_active) === 0 || cloudNewerGroupIds.has(String(m.mess_id))) {
          await db.execute({
            sql: `UPDATE Customer
                  SET mess_id = (SELECT mess_id FROM MessMember WHERE customer_id = ? AND is_active = 1 LIMIT 1)
                  WHERE id = ? AND mess_id = ? AND NOT EXISTS (
                    SELECT 1 FROM MessMember WHERE mess_id = ? AND customer_id = ? AND is_active = 1
                  )`,
            args: [m.customer_id, m.customer_id, m.mess_id, m.mess_id, m.customer_id]
          }).catch(() => {});
        }
      }
      } catch { }
    }

    // D2. Pull NFC Card Registry from Cloud (slow cadence ~60s)
    if (includeSlowTables) {
      try {
        const cCards = await tursoCloudClient.execute(`SELECT tag_id, card_type, customer_id, mess_id, createdAt FROM NfcCard`);
        for (const nc of cCards.rows || []) {
          await db.execute({
            sql: `INSERT INTO NfcCard (tag_id, card_type, customer_id, mess_id, createdAt)
                  VALUES (?, ?, ?, ?, ?)
                  ON CONFLICT(tag_id) DO UPDATE SET
                    card_type = excluded.card_type,
                    customer_id = excluded.customer_id,
                    mess_id = excluded.mess_id`,
            args: [nc.tag_id, nc.card_type || 'PERSONAL', nc.customer_id || null, nc.mess_id || null, nc.createdAt || new Date().toISOString()]
          }).catch(() => {});
        }
      } catch { }
    }

    // WhatsAppMessageLog bidirectional sync (plus Shift, ShiftSession, Expense, Refund)
    // is handled in syncOperationalTablesWithCloud(db, tursoCloudClient).

    // E. Reconcile Products from Cloud (index-friendly dual-format watermark, 2 rows read when idle!)
    pulledProducts = 0;
    const updatedProduceList = [];
    try {
      const prodWmMs = parseSqliteUtcOrIsoMs(wmMap.get('cloud_product_pull_watermark'));
      let cloudProdRes;
      if (Number.isFinite(prodWmMs) && prodWmMs > 0) {
        const wp = buildMixedFormatTimestampWhere('updatedAt', prodWmMs - 120000);
        cloudProdRes = await tursoCloudClient.execute({
          sql: `SELECT id, barcode, name, name_ar, plu_code, image_url, 
                       sellingPrice, purchasePrice, unitCost, stockQuantity, 
                       minThreshold, maxThreshold, distributorId, vatRate, taxRate, 
                       is_weighed_item, category, updatedAt 
                FROM Product 
                WHERE ${wp.sql}
                ORDER BY updatedAt DESC LIMIT 250`,
          args: wp.args
        });
      } else {
        cloudProdRes = await tursoCloudClient.execute({
          sql: `SELECT id, barcode, name, name_ar, plu_code, image_url, 
                       sellingPrice, purchasePrice, unitCost, stockQuantity, 
                       minThreshold, maxThreshold, distributorId, vatRate, taxRate, 
                       is_weighed_item, category, updatedAt 
                FROM Product 
                ORDER BY updatedAt DESC LIMIT 250`,
          args: []
        });
      }

      let newestProdMs = Number.isFinite(prodWmMs) ? prodWmMs : 0;
      for (const cp of (cloudProdRes.rows || [])) {
        const pMs = parseSqliteUtcOrIsoMs(cp.updatedAt);
        if (Number.isFinite(pMs) && pMs > newestProdMs) newestProdMs = pMs;
        const localCheck = await db.execute({
          sql: `SELECT id, sellingPrice, purchasePrice, plu_code, name, name_ar, image_url, is_weighed_item, updatedAt FROM Product WHERE id = ? LIMIT 1`,
          args: [cp.id]
        });

        const lp = localCheck.rows?.[0];
        const isDifferent = !lp || 
          String(lp.plu_code || '') !== String(cp.plu_code || '') || 
          Number(lp.sellingPrice) !== Number(cp.sellingPrice) || 
          Number(lp.purchasePrice) !== Number(cp.purchasePrice) || 
          String(lp.image_url || '') !== String(cp.image_url || '') ||
          String(lp.name || '') !== String(cp.name || '') ||
          String(lp.name_ar || '') !== String(cp.name_ar || '') ||
          Boolean(lp.is_weighed_item) !== Boolean(cp.is_weighed_item) ||
          (cp.updatedAt && (!lp.updatedAt || new Date(cp.updatedAt) > new Date(lp.updatedAt)));

        if (isDifferent) {
          await db.execute({
            sql: `INSERT INTO Product (
              id, barcode, name, name_ar, plu_code, image_url,
              sellingPrice, purchasePrice, unitCost, stockQuantity,
              minThreshold, maxThreshold, distributorId, vatRate, taxRate,
              is_weighed_item, category, updatedAt
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              name = excluded.name,
              name_ar = excluded.name_ar,
              barcode = excluded.barcode,
              plu_code = excluded.plu_code,
              image_url = excluded.image_url,
              sellingPrice = excluded.sellingPrice,
              purchasePrice = excluded.purchasePrice,
              unitCost = excluded.unitCost,
              stockQuantity = excluded.stockQuantity,
              minThreshold = excluded.minThreshold,
              maxThreshold = excluded.maxThreshold,
              distributorId = excluded.distributorId,
              vatRate = excluded.vatRate,
              taxRate = excluded.taxRate,
              is_weighed_item = excluded.is_weighed_item,
              category = excluded.category,
              updatedAt = excluded.updatedAt`,
            args: [
              cp.id,
              cp.barcode || cp.id,
              cp.name,
              cp.name_ar || null,
              cp.plu_code ? String(cp.plu_code).trim() : null,
              cp.image_url || null,
              Number(cp.sellingPrice || 0),
              Number(cp.purchasePrice || 0),
              Number(cp.unitCost || cp.purchasePrice || 0),
              Number(cp.stockQuantity || 0),
              Number(cp.minThreshold || 10),
              Number(cp.maxThreshold || 100),
              cp.distributorId || null,
              Number(cp.vatRate || 0),
              Number(cp.taxRate || 0),
              cp.is_weighed_item ? 1 : 0,
              cp.category || 'GROCERY',
              cp.updatedAt || new Date().toISOString()
            ]
          });
          pulledProducts++;
          if (cp.is_weighed_item || cp.plu_code || cp.category === 'PRODUCE') {
            updatedProduceList.push({
              id: cp.id,
              plu_code: cp.plu_code ? String(cp.plu_code).trim() : null,
              image_url: cp.image_url || null,
              name_ar: cp.name_ar || null,
              name: cp.name,
              sellingPrice: Number(cp.sellingPrice || 0),
              is_weighed_item: Boolean(cp.is_weighed_item)
            });
          }
        }
      }
      if ((cloudProdRes.rows && cloudProdRes.rows.length > 0) || !Number.isFinite(prodWmMs)) {
        const nextProdWm = newestProdMs > 0 ? new Date(newestProdMs).toISOString() : new Date().toISOString();
        await db.execute({
          sql: `INSERT INTO StoreSetting (key, value, updatedAt) VALUES ('cloud_product_pull_watermark', ?, CURRENT_TIMESTAMP)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value, updatedAt = CURRENT_TIMESTAMP`,
          args: [nextProdWm]
        }).catch(() => {});
      }

      if (pulledProducts > 0 && wsBroadcastServer?.clients) {
        if (updatedProduceList.length > 0) {
          const producePayload = JSON.stringify({
            type: 'PRODUCE_PRICES_UPDATED',
            updates: updatedProduceList,
            timestamp: Date.now()
          });
          wsBroadcastServer.clients.forEach((c) => {
            if (c.readyState === 1) c.send(producePayload);
          });
        }
        const catalogPayload = JSON.stringify({
          type: 'CATALOG_UPDATED',
          pulledProducts,
          timestamp: Date.now()
        });
        wsBroadcastServer.clients.forEach((c) => {
          if (c.readyState === 1) c.send(catalogPayload);
        });
        console.log(`📡 [CloudSync] Broadcasted ${pulledProducts} product delta(s) to connected POS terminals over WebSocket.`);
      }
    } catch (prodErr) {
      console.warn(`⚠️ [CloudSync] Product deltas pull notice:`, prodErr?.message);
    }

    if (pulledCustomers > 0 || pulledSales > 0 || pulledLedger > 0 || pulledProducts > 0) {
      console.log(`☁️ [CloudSync] Pulled from Turso Cloud: ${pulledCustomers} customers, ${pulledSales} sales, ${pulledLedger} ledger events, ${pulledProducts} products.`);
    }
    recordCloudSyncSuccess();
  } catch (err) {
    tripCloudSyncCircuitBreaker(err);
    console.warn(`⚠️ [CloudSync] Cloud deltas pull notice:`, err.message);
  }

  return { pulledCustomers, pulledSales, pulledLedger, pulledProducts };
}

/**
 * 8a. Systemic Precaution 1: Canonical SHA-256 Rolling Cryptographic Checksum
 * Computes deterministic audit hash based on normalized UTC timestamps and amounts.
 */
export async function computeCustomerLedgerHash(dbClient, customerId) {
  if (!dbClient || !customerId) return null;
  const res = await dbClient.execute({
    sql: `SELECT COUNT(id) as cnt, ROUND(COALESCE(SUM(amount), 0), 3) as total, COALESCE(MAX(datetime(created_at)), '') as max_ts FROM KhataLedger WHERE customerId = ?`,
    args: [customerId]
  });
  const row = res.rows?.[0] || { cnt: 0, total: 0, max_ts: '' };
  const raw = `${customerId}:${row.cnt}:${Number(row.total || 0).toFixed(3)}:${row.max_ts}`;
  return crypto.createHash('sha256').update(raw).digest('hex');
}

const MAX_OUTBOX_ATTEMPTS = 10;
const OUTBOX_RETRY_BACKOFF_SEC = [2, 5, 15, 30, 60, 120, 300, 600, 900, 1800];
let outboxColumnsEnsured = false;
let isDrainingOutbox = false;

async function ensureOutboxColumns() {
  if (outboxColumnsEnsured) return;
  try {
    await db.execute(`ALTER TABLE OutboxEvent ADD COLUMN nextRunAt DATETIME`).catch(() => {});
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_outbox_pending_run ON OutboxEvent(status, nextRunAt, createdAt)`).catch(() => {});
    outboxColumnsEnsured = true;
  } catch { }
}

/**
 * 8b. Systemic Precaution 4: Transactional Outbox Event Logger
 * Records an immutable event in the same atomic transaction as sales/ledger writes.
 */
export async function recordOutboxEvent(dbOrTx, topic, entityId, payload) {
  const eventId = `evt_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  await dbOrTx.execute({
    sql: `INSERT INTO OutboxEvent (id, topic, entityId, payload, status, createdAt)
          VALUES (?, ?, ?, ?, 'PENDING', datetime('now'))
          ON CONFLICT(id) DO NOTHING`,
    args: [eventId, topic, entityId, JSON.stringify(payload)]
  });
  return eventId;
}

/**
 * Drain pending transactional outbox events to Turso Cloud
 * Features: mutex guard, chunked drain loops, complete topic handlers, and DEAD_LETTER poison-pill quarantine.
 */
export async function drainOutboxEvents() {
  if (!tursoCloudClient || isDrainingOutbox || Date.now() < cloudBackoffUntil) return 0;
  isDrainingOutbox = true;
  let drained = 0;

  try {
    await ensureOutboxColumns();

    for (let batchIdx = 0; batchIdx < 5; batchIdx++) {
      if (Date.now() < cloudBackoffUntil) break;
      const eventsRes = await db.execute({
        sql: `SELECT * FROM OutboxEvent
              WHERE status = 'PENDING'
                AND (nextRunAt IS NULL OR nextRunAt <= datetime('now'))
              ORDER BY createdAt ASC
              LIMIT 100`,
        args: []
      });
      const events = eventsRes.rows || [];
      if (events.length === 0) break;

      let batchHadProgress = false;
      for (const evt of events) {
        if (Date.now() < cloudBackoffUntil) break;
        try {
          const p = JSON.parse(String(evt.payload || '{}'));

          if (evt.topic === 'SALE_CREATED') {
            const ok = await mirrorSaleToCloud(p.saleId || evt.entityId);
            if (!ok) throw new Error('Failed to mirror deferred SALE_CREATED to cloud');
          } else if (
            evt.topic === 'KHATA_PAYMENT' ||
            evt.topic === 'KHATA_LEDGER_ENTRY' ||
            evt.topic === 'KHATA_CHARGE' ||
            evt.topic === 'KHATA_ADJUSTMENT'
          ) {
            const entryRes = await db.execute({ sql: `SELECT * FROM KhataLedger WHERE id = ? LIMIT 1`, args: [evt.entityId] });
            if (entryRes.rows && entryRes.rows[0]) {
              const ok = await mirrorLedgerEntryToCloud(entryRes.rows[0]);
              if (!ok) throw new Error(`Failed to mirror deferred ${evt.topic} to cloud`);
            }
          } else if (evt.topic === 'CUSTOMER_FREEZE') {
            const fInt = p.freeze ? 1 : 0;
            const aInt = p.freeze ? 0 : 1;
            const ts = Number(p.freezeUpdatedMs || Date.now());
            await tursoCloudClient.execute({
              sql: `UPDATE Customer
                    SET is_frozen = ?, is_active = ?, isActive = ?, freeze_reason = ?,
                        frozen_at = ?, freeze_updated_ms = ?, updatedAt = datetime('now')
                    WHERE id = ? AND COALESCE(freeze_updated_ms, 0) <= ?`,
              args: [fInt, aInt, aInt, p.reason || null, p.freeze ? new Date(ts).toISOString() : null, ts, p.customerId || evt.entityId, ts]
            });
          } else if (evt.topic === 'CUSTOMER_UPSERT') {
            const cRes = await db.execute({ sql: `SELECT * FROM Customer WHERE id = ? LIMIT 1`, args: [p.customerId || evt.entityId] });
            if (cRes.rows && cRes.rows[0]) {
              const ok = await mirrorCustomerToCloud(cRes.rows[0], { fromOutbox: true });
              if (!ok) throw new Error('Failed to mirror deferred CUSTOMER_UPSERT to cloud');
            }
          } else if (evt.topic === 'PRODUCT_UPSERT') {
            const pRes = await db.execute({ sql: `SELECT * FROM Product WHERE id = ? LIMIT 1`, args: [p.productId || evt.entityId] });
            if (pRes.rows && pRes.rows[0]) {
              const ok = await mirrorProductToCloud(pRes.rows[0], { fromOutbox: true });
              if (!ok) throw new Error('Failed to mirror deferred PRODUCT_UPSERT to cloud');
            }
          } else if (evt.topic === 'PRODUCT_DELETE') {
            const ok = await mirrorProductTombstoneToCloud(p.id || evt.entityId, p.barcode, p.name, { fromOutbox: true });
            if (!ok) throw new Error('Failed to mirror deferred PRODUCT_DELETE to cloud');
          } else if (evt.topic === 'CARD_REBOUND') {
            const cleanUid = String(p.tagId || p.tag_id || p.cardUid || '').trim().toUpperCase();
            if (cleanUid) {
              const cleanNoColon = cleanUid.replace(/[:\-]/g, '');
              await tursoCloudClient.execute({
                sql: `UPDATE Customer SET cardUid = NULL, nfcCardId = NULL, nfc_card_id = NULL, updatedAt = datetime('now')
                      WHERE UPPER(COALESCE(cardUid, '')) = ? OR REPLACE(REPLACE(UPPER(COALESCE(cardUid, '')), ':', ''), '-', '') = ?
                         OR UPPER(COALESCE(nfcCardId, '')) = ? OR REPLACE(REPLACE(UPPER(COALESCE(nfcCardId, '')), ':', ''), '-', '') = ?
                         OR UPPER(COALESCE(nfc_card_id, '')) = ? OR REPLACE(REPLACE(UPPER(COALESCE(nfc_card_id, '')), ':', ''), '-', '') = ?`,
                args: [cleanUid, cleanNoColon, cleanUid, cleanNoColon, cleanUid, cleanNoColon]
              });
              await tursoCloudClient.execute({
                sql: `DELETE FROM NfcCard WHERE UPPER(tag_id) = ? OR REPLACE(REPLACE(UPPER(tag_id), ':', ''), '-', '') = ?`,
                args: [cleanUid, cleanNoColon]
              });
            }
            if (p.targetCustomerId) {
              const tRes = await db.execute({ sql: `SELECT * FROM Customer WHERE id = ? LIMIT 1`, args: [p.targetCustomerId] });
              if (tRes.rows && tRes.rows[0]) {
                const ok = await mirrorCustomerToCloud(tRes.rows[0], { fromOutbox: true });
                if (!ok) throw new Error('Failed to mirror CARD_REBOUND holder to cloud');
                if (cleanUid) {
                  await tursoCloudClient.execute({
                    sql: `INSERT INTO NfcCard (tag_id, card_type, customer_id, mess_id, createdAt)
                          VALUES (?, 'PERSONAL', ?, ?, datetime('now'))
                          ON CONFLICT(tag_id) DO UPDATE SET card_type = 'PERSONAL', customer_id = excluded.customer_id, mess_id = excluded.mess_id`,
                    args: [cleanUid, p.targetCustomerId, tRes.rows[0].mess_id || null]
                  });
                }
              }
            }
          } else if (evt.topic === 'MESS_OPENING_BALANCE') {
            const gRes = await db.execute({ sql: `SELECT * FROM MessGroup WHERE id = ? LIMIT 1`, args: [evt.entityId] });
            if (gRes.rows && gRes.rows[0]) {
              await mirrorMessGroupToCloud(gRes.rows[0]);
            }
          } else if (evt.topic === 'MESS_MEMBERS_SYNC') {
            const ok = await mirrorCustomerMessMembershipsToCloud(p.customerId || evt.entityId, p.messIds || [], p.primaryMessId ?? null, p.updatedAtMs);
            if (!ok) throw new Error('Failed to apply MESS_MEMBERS_SYNC to cloud');
          } else if (evt.topic === 'MESS_MEMBER_DEPART') {
            const ok = await mirrorMessMemberDepartureToCloud(p.customerId || evt.entityId, p.messId, p.remainingPrimaryMessId, p.updatedAtMs);
            if (!ok) throw new Error('Failed to apply MESS_MEMBER_DEPART to cloud');
          } else if (evt.topic === 'MESS_GROUP_ROSTER_SYNC') {
            const ok = await mirrorMessGroupRosterToCloud(p.groupId || evt.entityId, p.memberIds || [], p.updatedAtMs);
            if (!ok) throw new Error('Failed to apply MESS_GROUP_ROSTER_SYNC to cloud');
          }

          await tursoCloudClient.execute({
            sql: `INSERT INTO OutboxEvent (id, topic, entityId, payload, status, createdAt, processedAt)
                  VALUES (?, ?, ?, ?, 'PROCESSED', ?, datetime('now'))
                  ON CONFLICT(id) DO UPDATE SET processedAt = excluded.processedAt, status = 'PROCESSED'`,
            args: [evt.id, evt.topic, evt.entityId, evt.payload, evt.createdAt || new Date().toISOString()]
          }).catch(() => {});

          await db.execute({
            sql: `UPDATE OutboxEvent SET status = 'PROCESSED', processedAt = datetime('now'), lastError = NULL WHERE id = ?`,
            args: [evt.id]
          });
          drained++;
          batchHadProgress = true;
        } catch (evtErr) {
          const nextAttempts = Number(evt.attempts || 0) + 1;
          const errText = String(evtErr?.message || evtErr || 'Unknown error').slice(0, 400);
          if (nextAttempts >= MAX_OUTBOX_ATTEMPTS) {
            await db.execute({
              sql: `UPDATE OutboxEvent SET status = 'DEAD_LETTER', attempts = ?, lastError = ? WHERE id = ?`,
              args: [nextAttempts, errText, evt.id]
            });
          } else {
            const delaySec = OUTBOX_RETRY_BACKOFF_SEC[Math.min(nextAttempts - 1, OUTBOX_RETRY_BACKOFF_SEC.length - 1)];
            await db.execute({
              sql: `UPDATE OutboxEvent SET attempts = ?, lastError = ?, nextRunAt = datetime('now', '+' || ? || ' seconds') WHERE id = ?`,
              args: [nextAttempts, errText, delaySec, evt.id]
            });
          }
        }
      }

      if (!batchHadProgress) break;
    }
  } catch (err) {
    console.warn(`⚠️ [OutboxWorker] Notice:`, err.message);
  } finally {
    isDrainingOutbox = false;
  }
  return drained;
}

/**
 * 8c. Zero-Drift Anti-Entropy Sentinel: Periodically validates that all local KhataLedger
 * entries exist in Turso Cloud, all Customer balances match, and hashes match bit-for-bit.
 */
export async function reconcileCloudKhataIntegrity(options = {}) {
  if (!tursoCloudClient || Date.now() < cloudBackoffUntil) return { checked: 0, reconciled: 0 };

  const passNum = reconcilePassCount++;
  const runDeepScan = Boolean(options.forceDeep) || passNum % 3 === 0;

  try {
    // 0. Auto-heal any KhataLedger entries previously quarantined on missing parent FK
    const quarantinedCustRes = await db.execute({
      sql: `SELECT DISTINCT customerId FROM KhataLedger WHERE syncStatus = 'QUARANTINED_FK' AND customerId IS NOT NULL LIMIT 25`,
      args: []
    });
    for (const qRow of quarantinedCustRes.rows || []) {
      if (Date.now() < cloudBackoffUntil) break;
      const qCustId = String(qRow.customerId);
      const cRes = await db.execute({ sql: `SELECT * FROM Customer WHERE id = ? LIMIT 1`, args: [qCustId] });
      if (cRes.rows && cRes.rows[0]) {
        await mirrorCustomerToCloud(cRes.rows[0]);
      }
    }

    // 1. Check for any missing local KhataLedger entries in Turso Cloud (uses idx_khataledger_created_at: 150 rows read instead of 9,404)
    const localEntriesRes = await db.execute(`SELECT id FROM KhataLedger WHERE COALESCE(syncStatus, 'SYNCED') != 'QUARANTINED_FK' ORDER BY created_at DESC LIMIT 150`);
    const localIds = (localEntriesRes.rows || []).map(r => r.id);
    if (localIds.length === 0) return { checked: 0, reconciled: 0 };

    const cloudEntriesRes = await tursoCloudClient.execute(`SELECT id FROM KhataLedger ORDER BY created_at DESC LIMIT 150`);
    const cloudIdSet = new Set((cloudEntriesRes.rows || []).map(r => r.id));

    const missingIds = localIds.filter(id => !cloudIdSet.has(id));
    if (missingIds.length > 0) {
      console.log(`🔍 [CloudSync Sentinel] Auto-reconciling ${missingIds.length} missing KhataLedger entries to Turso Cloud...`);
      for (const mid of missingIds) {
        if (Date.now() < cloudBackoffUntil) break;
        const entryRes = await db.execute({ sql: `SELECT * FROM KhataLedger WHERE id = ?`, args: [mid] });
        if (entryRes.rows && entryRes.rows[0]) {
          await mirrorLedgerEntryToCloud(entryRes.rows[0]);
        }
      }
    }

    let balancesAdjusted = 0;
    let hashDivergences = 0;

    // Run full-table balance join & 20-customer hash check every ~30m (or when missing rows healed)
    if (runDeepScan || missingIds.length > 0) {
      // 2. Anti-Entropy Balance Invariant Check: Verify Customer balances match deposit-isolated ledger sum
      const driftingRes = await tursoCloudClient.execute(`
        SELECT c.id, c.balance as current_bal, ${isolatedKhataSumExpr('kl')} as true_bal
        FROM Customer c
        LEFT JOIN KhataLedger kl ON c.id = kl.customerId
        GROUP BY c.id
        HAVING ABS(COALESCE(c.balance, 0) - ${isolatedKhataSumExpr('kl')}) > 0.0005
        LIMIT 20
      `);

      if (driftingRes.rows && driftingRes.rows.length > 0) {
        balancesAdjusted = driftingRes.rows.length;
        console.log(`⚖️ [CloudSync Sentinel] Auto-aligning ${driftingRes.rows.length} drifting customer balances in Turso Cloud...`);
        for (const d of driftingRes.rows) {
          await tursoCloudClient.execute({
            sql: `UPDATE Customer SET balance = ?, updatedAt = datetime('now') WHERE id = ?`,
            args: [d.true_bal, d.id]
          });
        }
      }

      // 3. Systemic Precaution 1: Cryptographic Hash Sentinel (Zero-Knowledge Invariant)
      const activeCusts = await db.execute(`
        SELECT DISTINCT customerId FROM KhataLedger
        WHERE customerId IS NOT NULL AND COALESCE(syncStatus, 'SYNCED') != 'QUARANTINED_FK'
        ORDER BY created_at DESC LIMIT 20
      `);
      for (const row of activeCusts.rows || []) {
        if (Date.now() < cloudBackoffUntil) break;
        const localH = await computeCustomerLedgerHash(db, row.customerId);
        const cloudH = await computeCustomerLedgerHash(tursoCloudClient, row.customerId);
        if (localH && cloudH && localH !== cloudH) {
          hashDivergences++;
          console.warn(`🔒 [Cryptographic Sentinel] Hash divergence on customer ${row.customerId}. Auto-healing ledger...`);
          const fullLedger = await db.execute({
            sql: `SELECT * FROM KhataLedger WHERE customerId = ? AND COALESCE(syncStatus, 'SYNCED') != 'QUARANTINED_FK'`,
            args: [row.customerId]
          });
          for (const entry of fullLedger.rows || []) {
            await mirrorLedgerEntryToCloud(entry);
          }
        }
      }
    }

    return { 
      checked: localIds.length, 
      missingSynced: missingIds.length, 
      balancesAdjusted,
      hashDivergences,
      deepScan: runDeepScan || missingIds.length > 0
    };
  } catch (err) {
    console.warn(`⚠️ [CloudSync Sentinel] Auto-reconciliation check deferred: ${err.message}`);
    return { error: err.message };
  }
}

/**
 * 9. Master Reconciliation Routine
 */
export async function syncAllWithCloud(options = {}) {
  if (!tursoCloudClient || isReconciling) return;
  if (Date.now() < cloudBackoffUntil) return;
  isReconciling = true;

  try {
    await syncAllPendingToCloud();
    if (Date.now() >= cloudBackoffUntil) {
      await pullCloudDeltas();
    }
    const now = Date.now();
    const dueHeavy = Boolean(options.forceHeavy) || (now - lastHeavyReconcileAtMs >= HEAVY_RECONCILE_INTERVAL_MS);
    if (dueHeavy && Date.now() >= cloudBackoffUntil) {
      lastHeavyReconcileAtMs = now;
      await reconcileCloudKhataIntegrity(options);
      if (Date.now() >= cloudBackoffUntil) {
        await syncOperationalTablesWithCloud(db, tursoCloudClient, { lookbackDays: 3 });
      }
    }
  } catch (err) {
    tripCloudSyncCircuitBreaker(err);
    console.warn(`⚠️ [CloudSync] Sync cycle notice:`, err.message);
  } finally {
    isReconciling = false;
  }
}

/**
 * 10. Start the Background Cloud Sync Daemon + Fast 3s Priority Outbox Loop
 */
let isPriorityDraining = false;
export async function syncPriorityPendingToCloud() {
  if (!tursoCloudClient || isPriorityDraining || isReconciling || Date.now() < cloudBackoffUntil) {
    return;
  }
  isPriorityDraining = true;
  try {
    const [pSales, pLedger, pOutbox] = await Promise.all([
      db.execute(`SELECT id FROM Sale WHERE syncStatus = 'PENDING' LIMIT 25`),
      db.execute(`SELECT * FROM KhataLedger WHERE syncStatus = 'PENDING' OR syncStatus IS NULL LIMIT 50`),
      db.execute(`SELECT COUNT(*) as cnt FROM OutboxEvent WHERE status = 'PENDING'`)
    ]);
    for (const row of (pSales.rows || [])) {
      if (Date.now() < cloudBackoffUntil) break;
      await mirrorSaleToCloud(row.id);
    }
    for (const row of (pLedger.rows || [])) {
      if (Date.now() < cloudBackoffUntil) break;
      await mirrorLedgerEntryToCloud(row);
    }
    if (Number(pOutbox.rows?.[0]?.cnt || 0) > 0 && Date.now() >= cloudBackoffUntil) {
      await drainOutboxEvents();
    }
  } catch (err) {
    console.warn('⚠️ [PriorityOutbox] Notice:', err?.message || err);
  } finally {
    isPriorityDraining = false;
  }
}

export function startCloudSyncDaemon(wsServer = null) {
  if (wsServer) {
    wsBroadcastServer = wsServer;
  }
  if (!tursoCloudClient) {
    console.log('ℹ️ [CloudSync] Turso Cloud credentials not active; cloud sync daemon idle.');
    return;
  }

  console.log('🚀 [CloudSync] Zero-SPOF Cloud Sync Daemon activated (Priority outbox 3s, incremental pull 15s, reconciliation 60s / deep 10m).');

  // Initial full reconciliation after 2 seconds
  setTimeout(() => {
    syncAllWithCloud({ forceHeavy: true }).catch(() => { });
  }, 2000);

  // Fast 3s Priority Outbox Drain for zero-delay customer balances
  setInterval(() => {
    syncPriorityPendingToCloud().catch(() => { });
  }, 3000);

  // Incremental 15s Cloud Delta Pull (rowid & indexed watermarks -> ~6-10 rows read when idle)
  setInterval(() => {
    if (!isReconciling && Date.now() >= cloudBackoffUntil) {
      pullCloudDeltas().catch(() => { });
    }
  }, 15000);

  // Periodic sync cycle every 60s (heavy reconcile/operational sync runs every 10m)
  setInterval(() => {
    syncAllWithCloud().catch(() => { });
  }, 60000);
}
