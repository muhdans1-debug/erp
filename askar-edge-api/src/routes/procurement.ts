import { Hono } from 'hono';
import { getRequestDb, type Env } from '../db.ts';
import { tenantMiddleware, requirePlanFeature, type TenantContext } from '../middleware/tenant.ts';
import { requireManagerAuth } from '../middleware/auth.ts';
import { ensureStockMovementTable, buildStockMovementFromProductSelect } from '../utils/stockMovement.ts';

export const procurementRouter = new Hono<{ Bindings: Env; Variables: TenantContext }>();

procurementRouter.use('*', tenantMiddleware);
procurementRouter.use('*', requirePlanFeature('predictiveRestockAndReceiving', 'PLAN3_AUTOPILOT'));

// 1. Fetch pending draft purchase orders
procurementRouter.get('/drafts', async (c) => {
  const db = getRequestDb(c);
  try {
    const res = await db.execute({
      sql: `SELECT po.*, d.whatsappNumber as distWhatsApp, d.minimumOrderValue 
            FROM PurchaseOrder po
            LEFT JOIN Distributor d ON po.distributorId = d.id
            WHERE po.status = 'DRAFT'
            ORDER BY po.createdAt DESC`
    });
    return c.json({ success: true, drafts: res.rows });
  } catch (err: any) {
    return c.json({ error: 'Failed to fetch draft purchase orders', details: err?.message }, 500);
  }
});

// 2. Fetch in-transit purchase orders (for front-counter receiving)
procurementRouter.get('/transit', async (c) => {
  const db = getRequestDb(c);
  try {
    const res = await db.execute({
      sql: `SELECT po.*, d.whatsappNumber as distWhatsApp 
            FROM PurchaseOrder po
            LEFT JOIN Distributor d ON po.distributorId = d.id
            WHERE po.status IN ('IN_TRANSIT', 'SENT', 'APPROVED')
            ORDER BY po.createdAt DESC`
    });
    return c.json({ success: true, orders: res.rows });
  } catch (err: any) {
    return c.json({ error: 'Failed to fetch transit orders', details: err?.message }, 500);
  }
});

// 3. Fetch all purchase orders (history)
procurementRouter.get('/', async (c) => {
  const db = getRequestDb(c);
  try {
    const res = await db.execute({
      sql: `SELECT * FROM PurchaseOrder ORDER BY createdAt DESC LIMIT 100`
    });
    return c.json({ success: true, orders: res.rows });
  } catch (err: any) {
    return c.json({ error: 'Failed to fetch purchase orders', details: err?.message }, 500);
  }
});

// 4. Approve PO
procurementRouter.post('/:id/approve', requireManagerAuth, async (c) => {
  const db = getRequestDb(c);
  const id = String(c.req.param('id') || '');
  try {
    const check = await db.execute({
      sql: `SELECT * FROM PurchaseOrder WHERE id = ?`,
      args: [id]
    });
    if (!check.rows || check.rows.length === 0) {
      return c.json({ error: 'Purchase Order not found' }, 404);
    }

    await db.execute({
      sql: `UPDATE PurchaseOrder SET status = 'APPROVED' WHERE id = ?`,
      args: [id]
    });

    return c.json({ success: true, message: 'Purchase Order approved for dispatch' });
  } catch (err: any) {
    return c.json({ error: 'Failed to approve PO', details: err?.message }, 500);
  }
});

// 5. Receive PO and update Product stock (with blind receiving variance, bill photo, VAT, and StockMovement)
procurementRouter.post('/:id/receive', requireManagerAuth, async (c) => {
  const db = getRequestDb(c);
  const id = String(c.req.param('id') || '');
  const tenantId = (c.get('tenantId') as string) || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01';
  const storeId = (c.get('storeId') as string) || c.env.DEFAULT_STORE_ID || 'store_askar_01';

  try {
    let body: any = {};
    try { body = await c.req.json(); } catch {}
    const receivedItems = body?.receivedItems;
    const blindMode = Boolean(body?.blindReceiving ?? body?.blindMode);
    const varianceNotes = body?.varianceNotes ? String(body.varianceNotes).trim() : null;
    const receiptPhotoUrl = body?.receiptPhotoUrl || body?.billPhotoUrl || null;
    const billImageRef = body?.billImageRef || body?.photoRef || body?.billPhoto || null;
    const vatPaid = body?.vatPaid !== undefined ? Math.max(0, Number(body.vatPaid || 0)) : undefined;
    const recordedBy = String(body?.recordedBy || 'Manager');

    const check = await db.execute({
      sql: `SELECT * FROM PurchaseOrder WHERE id = ?`,
      args: [id]
    });
    if (!check.rows || check.rows.length === 0) {
      return c.json({ error: 'Purchase Order not found' }, 404);
    }

    const po = check.rows[0];
    const originalItems = typeof po.itemsJson === 'string' ? JSON.parse(po.itemsJson) : (po.itemsJson || []);
    const origById = new Map<string, any>();
    for (const oi of originalItems) {
      if (oi?.id) origById.set(String(oi.id), oi);
      if (oi?.barcode) origById.set(String(oi.barcode), oi);
    }

    const itemsToProcess = Array.isArray(receivedItems) && receivedItems.length > 0
      ? receivedItems
      : originalItems;

    await ensureStockMovementTable(db, storeId);

    const batchStatements: { sql: string; args: any[] }[] = [];
    const normalizedItems: any[] = [];
    const shortItems: any[] = [];
    let totalExpected = 0;
    let totalCounted = 0;
    const nowIso = new Date().toISOString();

    for (const item of itemsToProcess) {
      const orig = (item.id && origById.get(String(item.id))) || (item.barcode && origById.get(String(item.barcode))) || null;
      const expectedQty = Number(item.expectedQty ?? item.expected_qty ?? orig?.reorderQuantity ?? item.reorderQuantity ?? 0);
      const countedQty = Number(item.countedQty ?? item.counted_qty ?? item.qty ?? item.received_qty ?? expectedQty);
      const varianceQty = Number((countedQty - expectedQty).toFixed(3));
      const shortDelivery = varianceQty < 0;

      totalExpected += expectedQty;
      totalCounted += countedQty;

      if (shortDelivery) {
        shortItems.push({
          id: item.id || orig?.id || null,
          name: item.name || orig?.name || 'Item',
          barcode: item.barcode || orig?.barcode || null,
          expectedQty,
          countedQty,
          varianceQty
        });
      }

      normalizedItems.push({
        ...orig,
        ...item,
        expected_qty: expectedQty,
        expectedQty,
        received_qty: countedQty,
        countedQty,
        varianceQty,
        shortDelivery
      });

      if (countedQty > 0) {
        let prodId = item.id ? String(item.id) : null;
        if (!prodId && item.barcode) {
          const pRow = await db.execute({
            sql: `SELECT id FROM Product WHERE barcode = ? LIMIT 1`,
            args: [String(item.barcode)]
          });
          if (pRow.rows && pRow.rows.length > 0) {
            prodId = String(pRow.rows[0].id);
          }
        }

        if (prodId) {
          batchStatements.push(
            buildStockMovementFromProductSelect({
              tenantId,
              storeId,
              productLookup: prodId,
              signedDeltaQty: countedQty,
              reasonCode: 'RECEIVE',
              refType: 'PURCHASE_ORDER',
              refId: id,
              actorId: recordedBy,
              createdAt: nowIso
            })
          );

          batchStatements.push({
            sql: `UPDATE Product SET stockQuantity = stockQuantity + ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
            args: [countedQty, prodId]
          });

          batchStatements.push({
            sql: `INSERT INTO StoreInventory (id, tenantId, storeId, productId, stockQuantity, sellingPrice, unitCost, minThreshold, maxThreshold, updated_at)
                  VALUES (?, ?, ?, ?, ?, COALESCE((SELECT sellingPrice FROM Product WHERE id = ?), 0), COALESCE((SELECT unitCost FROM Product WHERE id = ?), 0), 10, 100, CURRENT_TIMESTAMP)
                  ON CONFLICT(storeId, productId) DO UPDATE SET
                    stockQuantity = StoreInventory.stockQuantity + excluded.stockQuantity,
                    updated_at = CURRENT_TIMESTAMP`,
            args: [`si_${storeId}_${prodId}`, tenantId, storeId, prodId, countedQty, prodId, prodId]
          });
        }
      }
    }

    const totalVariance = Number((totalCounted - totalExpected).toFixed(3));
    const varianceSummary = {
      blindMode,
      totalExpected: Number(totalExpected.toFixed(3)),
      totalCounted: Number(totalCounted.toFixed(3)),
      totalVariance,
      hasShortDelivery: shortItems.length > 0,
      shortItems,
      notes: varianceNotes,
      auditedAt: nowIso
    };

    if (batchStatements.length > 0) {
      await db.batch(batchStatements, 'write');
    }

    // Update PO with lazy column healing if remote DB doesn't have Phase 4 columns yet
    try {
      await db.execute({
        sql: `UPDATE PurchaseOrder
              SET status = 'RECEIVED',
                  itemsJson = ?,
                  receivedAt = ?,
                  blindReceiving = ?,
                  varianceJson = ?,
                  hasShortDelivery = ?,
                  vatPaid = COALESCE(?, vatPaid),
                  receiptPhotoUrl = COALESCE(?, receiptPhotoUrl),
                  billImageRef = COALESCE(?, billImageRef)
              WHERE id = ?`,
        args: [
          JSON.stringify(normalizedItems),
          nowIso,
          blindMode ? 1 : 0,
          JSON.stringify(varianceSummary),
          shortItems.length > 0 ? 1 : 0,
          vatPaid !== undefined ? Number(vatPaid.toFixed(3)) : null,
          receiptPhotoUrl ? String(receiptPhotoUrl) : null,
          billImageRef ? String(billImageRef) : null,
          id
        ]
      });
    } catch {
      await db.execute('ALTER TABLE PurchaseOrder ADD COLUMN receivedAt TEXT').catch(() => {});
      await db.execute('ALTER TABLE PurchaseOrder ADD COLUMN blindReceiving INTEGER NOT NULL DEFAULT 0').catch(() => {});
      await db.execute('ALTER TABLE PurchaseOrder ADD COLUMN varianceJson TEXT').catch(() => {});
      await db.execute('ALTER TABLE PurchaseOrder ADD COLUMN hasShortDelivery INTEGER NOT NULL DEFAULT 0').catch(() => {});
      await db.execute('ALTER TABLE PurchaseOrder ADD COLUMN receiptPhotoUrl TEXT').catch(() => {});
      await db.execute('ALTER TABLE PurchaseOrder ADD COLUMN billImageRef TEXT').catch(() => {});
      await db.execute({
        sql: `UPDATE PurchaseOrder SET status = 'RECEIVED', itemsJson = ? WHERE id = ?`,
        args: [JSON.stringify(normalizedItems), id]
      });
    }

    return c.json({
      success: true,
      message: shortItems.length > 0
        ? `Delivery ingested with ${shortItems.length} short-delivery variance alert(s).`
        : 'Delivery successfully ingested and stock updated.',
      varianceSummary,
      receiptPhotoUrl,
      billImageRef
    });
  } catch (err: any) {
    return c.json({ error: 'Failed to receive delivery', details: err?.message }, 500);
  }
});

// 6. Discard or cancel PO
procurementRouter.post('/:id/discard', requireManagerAuth, async (c) => {
  const db = getRequestDb(c);
  const id = String(c.req.param('id') || '');
  try {
    await db.execute({
      sql: `DELETE FROM PurchaseOrder WHERE id = ?`,
      args: [id]
    });
    return c.json({ success: true, message: 'PO discarded' });
  } catch (err: any) {
    return c.json({ error: 'Failed to discard PO', details: err?.message }, 500);
  }
});

