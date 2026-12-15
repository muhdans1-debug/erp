import type { DbClient } from '../db.ts';

export type StockReasonCode =
  | 'SALE'
  | 'REFUND'
  | 'RECEIVE'
  | 'WASTAGE'
  | 'ADJUSTMENT'
  | 'RTV_CREDIT'
  | 'TRANSFER_IN'
  | 'TRANSFER_OUT';

const ensuredStores = new Set<string>();

/**
 * Ensures StockMovement table exists on the active store database (idempotent, cached per isolate).
 */
export async function ensureStockMovementTable(db: DbClient, storeKey = 'default'): Promise<void> {
  if (ensuredStores.has(storeKey)) return;
  try {
    await db.execute(`CREATE TABLE IF NOT EXISTS "StockMovement" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "tenantId" TEXT NOT NULL DEFAULT 'tenant_1',
      "storeId" TEXT,
      "productId" TEXT NOT NULL,
      "deltaQty" REAL NOT NULL,
      "balanceBefore" REAL NOT NULL DEFAULT 0.0,
      "balanceAfter" REAL NOT NULL DEFAULT 0.0,
      "reasonCode" TEXT NOT NULL CHECK ("reasonCode" IN ('SALE', 'REFUND', 'RECEIVE', 'WASTAGE', 'ADJUSTMENT', 'RTV_CREDIT', 'TRANSFER_IN', 'TRANSFER_OUT')),
      "refType" TEXT,
      "refId" TEXT,
      "actorId" TEXT,
      "terminalId" TEXT DEFAULT 'R01',
      "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    )`);
    await db.execute(`CREATE INDEX IF NOT EXISTS "idx_stock_movement_product" ON "StockMovement" ("productId", "createdAt" DESC)`).catch(() => {});
    await db.execute(`CREATE INDEX IF NOT EXISTS "idx_stock_movement_ref" ON "StockMovement" ("refType", "refId")`).catch(() => {});
    ensuredStores.add(storeKey);
  } catch {
    // Non-fatal fallback
  }
}

/**
 * Builds an atomic INSERT INTO StockMovement ... SELECT statement that reads the current
 * Product.stockQuantity inside the same db.batch write transaction before UPDATE Product.
 * Guarantees balanceBefore + deltaQty === balanceAfter even when clamping at 0.
 */
export function buildStockMovementFromProductSelect(opts: {
  id?: string;
  tenantId: string;
  storeId: string;
  productLookup: string;
  signedDeltaQty: number;
  reasonCode: StockReasonCode;
  refType?: string | null;
  refId?: string | null;
  actorId?: string | null;
  terminalId?: string | null;
  createdAt?: string | null;
}): { sql: string; args: any[] } {
  const id = opts.id || `sm_${crypto.randomUUID()}`;
  const delta = Number(Number(opts.signedDeltaQty || 0).toFixed(3));
  const ts = opts.createdAt || new Date().toISOString();

  return {
    sql: `INSERT INTO StockMovement (
            id, tenantId, storeId, productId, deltaQty, balanceBefore, balanceAfter,
            reasonCode, refType, refId, actorId, terminalId, createdAt
          )
          SELECT
            ?, ?, ?, p.id,
            ROUND(MAX(0, COALESCE(p.stockQuantity, 0) + ?) - COALESCE(p.stockQuantity, 0), 3),
            ROUND(COALESCE(p.stockQuantity, 0), 3),
            ROUND(MAX(0, COALESCE(p.stockQuantity, 0) + ?), 3),
            ?, ?, ?, ?, ?, ?
          FROM Product p
          WHERE p.id = ? OR p.barcode = ?
          LIMIT 1`,
    args: [
      id,
      opts.tenantId,
      opts.storeId,
      delta,
      delta,
      opts.reasonCode,
      opts.refType || null,
      opts.refId || null,
      opts.actorId || 'system',
      opts.terminalId || 'R01',
      ts,
      opts.productLookup,
      opts.productLookup
    ]
  };
}

/**
 * Builds a direct StockMovement INSERT when balanceBefore and balanceAfter are already known.
 */
export function buildStockMovementInsert(opts: {
  id?: string;
  tenantId: string;
  storeId: string;
  productId: string;
  balanceBefore: number;
  balanceAfter: number;
  reasonCode: StockReasonCode;
  refType?: string | null;
  refId?: string | null;
  actorId?: string | null;
  terminalId?: string | null;
  createdAt?: string | null;
}): { sql: string; args: any[] } {
  const id = opts.id || `sm_${crypto.randomUUID()}`;
  const before = Number(Number(opts.balanceBefore || 0).toFixed(3));
  const after = Number(Number(opts.balanceAfter || 0).toFixed(3));
  const delta = Number((after - before).toFixed(3));
  const ts = opts.createdAt || new Date().toISOString();

  return {
    sql: `INSERT INTO StockMovement (
            id, tenantId, storeId, productId, deltaQty, balanceBefore, balanceAfter,
            reasonCode, refType, refId, actorId, terminalId, createdAt
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      id,
      opts.tenantId,
      opts.storeId,
      opts.productId,
      delta,
      before,
      after,
      opts.reasonCode,
      opts.refType || null,
      opts.refId || null,
      opts.actorId || 'system',
      opts.terminalId || 'R01',
      ts
    ]
  };
}
