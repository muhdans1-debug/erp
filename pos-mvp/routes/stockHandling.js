import { db, recordStockMovement } from '../db.js';
import crypto from 'crypto';
import { managerAuth } from '../middleware/auth.js';
import { recordFinancialAudit } from '../services/financialAuditService.js';
import {
  ensureStockHandlingSchema,
  computeCatalogHealth,
  enqueuePriceChange,
  broadcastCatalogUpdated,
  computeOwnerStockPulse
} from '../services/stockHandlingService.js';
import { mirrorProductToCloud } from '../services/cloudSync.js';

export default async function stockHandlingRoutes(fastify) {
  await ensureStockHandlingSchema(db).catch((err) => {
    fastify.log.warn({ err }, 'StockHandling schema check warning');
  });

  // ── 1. Golden Record Catalog Health Scan ────────────────────────────────────
  fastify.get('/api/stock-handling/catalog/health', async (_request, reply) => {
    try {
      const health = await computeCatalogHealth(db);
      return reply.send({ success: true, ...health });
    } catch (err) {
      fastify.log.error(err, 'Failed to compute catalog health');
      return reply.code(500).send({ success: false, error: 'Failed to scan catalog health' });
    }
  });

  // ── 2. Atomic Duplicate SKU Merge (Manager PIN protected) ───────────────────
  fastify.post('/api/stock-handling/catalog/merge', { preHandler: managerAuth }, async (request, reply) => {
    const survivorId = String(request.body?.survivorId || '').trim();
    const duplicateId = String(request.body?.duplicateId || '').trim();
    if (!survivorId || !duplicateId || survivorId === duplicateId) {
      return reply.code(400).send({ success: false, error: 'Distinct survivorId and duplicateId are required.' });
    }

    const sRes = await db.execute({ sql: 'SELECT * FROM Product WHERE id = ? LIMIT 1', args: [survivorId] });
    const dRes = await db.execute({ sql: 'SELECT * FROM Product WHERE id = ? LIMIT 1', args: [duplicateId] });
    const survivor = sRes.rows?.[0];
    const duplicate = dRes.rows?.[0];
    if (!survivor || !duplicate) {
      return reply.code(404).send({ success: false, error: 'Survivor or duplicate product not found.' });
    }

    const sQty = Number(survivor.stockQuantity || 0);
    const dQty = Number(duplicate.stockQuantity || 0);
    const combinedQty = Number((sQty + dQty).toFixed(3));
    const now = new Date().toISOString();

    await db.transaction(async (tx) => {
      // 1. Add duplicate stock into survivor
      await tx.execute({
        sql: `UPDATE Product SET stockQuantity = ?, updatedAt = ? WHERE id = ?`,
        args: [combinedQty, now, survivorId]
      });

      // 2. Re-point aliases, batches, distributor links, and stock movements safely
      await tx.execute({ sql: `UPDATE ProductBarcodeAlias SET productId = ? WHERE productId = ?`, args: [survivorId, duplicateId] }).catch(() => {});
      await tx.execute({ sql: `UPDATE StockBatch SET productId = ? WHERE productId = ?`, args: [survivorId, duplicateId] }).catch(() => {});
      await tx.execute({ sql: `UPDATE StockMovement SET productId = ? WHERE productId = ?`, args: [survivorId, duplicateId] }).catch(() => {});
      await tx.execute({ sql: `UPDATE PriceChangeQueue SET productId = ? WHERE productId = ?`, args: [survivorId, duplicateId] }).catch(() => {});
      await tx.execute({
        sql: `DELETE FROM DistributorProduct WHERE productId = ? AND distributorId IN (SELECT distributorId FROM DistributorProduct WHERE productId = ?)`,
        args: [duplicateId, survivorId]
      }).catch(() => {});
      await tx.execute({ sql: `UPDATE DistributorProduct SET productId = ? WHERE productId = ?`, args: [survivorId, duplicateId] }).catch(() => {});

      // 3. Preserve duplicate's barcode as an alias on survivor if distinct
      const dupBarcode = String(duplicate.barcode || '').trim();
      if (dupBarcode && dupBarcode !== String(survivor.barcode || '').trim()) {
        await tx.execute({
          sql: `INSERT OR IGNORE INTO ProductBarcodeAlias (id, productId, barcode, multiplier, label, createdAt)
                VALUES (?, ?, ?, 1, 'OLD_PKG', ?)`,
          args: [`balias_m_${Date.now().toString(36)}`, survivorId, dupBarcode, now]
        }).catch(() => {});
      }

      // 4. Delete duplicate SKU & record movement
      await tx.execute({ sql: `DELETE FROM Product WHERE id = ?`, args: [duplicateId] });

      await recordStockMovement(tx, {
        tenantId: 'tenant_askar_01',
        productId: survivorId,
        deltaQty: dQty,
        balanceBefore: sQty,
        balanceAfter: combinedQty,
        reasonCode: 'ADJUSTMENT',
        referenceId: duplicateId,
        referenceType: 'CATALOG_MERGE',
        notes: `Merged duplicate SKU "${duplicate.name}" (${duplicateId})`,
        createdBy: request.manager?.name || 'MANAGER'
      }).catch(() => {});
    });

    void recordFinancialAudit({
      actorId: request.manager?.name || 'MANAGER',
      actorRole: 'MANAGER',
      terminalId: request.headers?.['x-terminal-id'] || 'T1',
      action: 'CATALOG_SKU_MERGE',
      entityType: 'PRODUCT',
      entityId: survivorId,
      beforeState: { survivorQty: sQty, duplicateId, duplicateName: duplicate.name, duplicateQty: dQty },
      afterState: { combinedQty },
      reasonCode: 'DUPLICATE_MERGE'
    }).catch(() => {});

    return reply.send({
      success: true,
      survivorId,
      removedId: duplicateId,
      combinedStock: combinedQty
    });
  });

  // ── 3. PriceChangeQueue ("Print Changed Shelf Tags Only") ───────────────────
  fastify.get('/api/stock-handling/price-queue', async (request, reply) => {
    const status = String(request.query?.status || 'PENDING').toUpperCase();
    const res = await db.execute({
      sql: `SELECT * FROM PriceChangeQueue WHERE status = ? ORDER BY createdAt DESC LIMIT 200`,
      args: [status]
    });
    return reply.send({ success: true, status, count: (res.rows || []).length, items: res.rows || [] });
  });

  fastify.post('/api/stock-handling/price-queue/mark-printed', async (request, reply) => {
    const ids = Array.isArray(request.body?.ids) ? request.body.ids.map(String) : null;
    const now = new Date().toISOString();
    let count = 0;

    if (ids && ids.length > 0) {
      await db.batch(ids.map((id) => ({
        sql: `UPDATE PriceChangeQueue SET status = 'PRINTED', printedAt = ? WHERE id = ? AND status = 'PENDING'`,
        args: [now, id]
      })));
      count = ids.length;
    } else {
      const cRes = await db.execute({ sql: `SELECT COUNT(*) AS cnt FROM PriceChangeQueue WHERE status = 'PENDING'`, args: [] });
      count = Number(cRes.rows?.[0]?.cnt || 0);
      await db.execute({
        sql: `UPDATE PriceChangeQueue SET status = 'PRINTED', printedAt = ? WHERE status = 'PENDING'`,
        args: [now]
      });
    }

    if (count > 0) {
      void recordFinancialAudit({
        actorId: request.manager?.name || 'STAFF',
        actorRole: request.manager ? 'MANAGER' : 'STAFF',
        terminalId: request.headers?.['x-terminal-id'] || 'T1',
        action: 'PRICE_TAG_SYNC',
        entityType: 'PRICE_QUEUE',
        entityId: `batch_${Date.now().toString(36)}`,
        afterState: { printedCount: count },
        reasonCode: 'CHANGED_TAGS_PRINTED'
      }).catch(() => {});
    }

    return reply.send({ success: true, printedCount: count });
  });

  fastify.delete('/api/stock-handling/price-queue/:id', async (request, reply) => {
    const id = String(request.params?.id || '').trim();
    await db.execute({ sql: `UPDATE PriceChangeQueue SET status = 'DISMISSED' WHERE id = ?`, args: [id] });
    return reply.send({ success: true, dismissedId: id });
  });

  // ── 4. FEFO Expiry Radar (StockBatch) ───────────────────────────────────────
  fastify.get('/api/stock-handling/expiry-radar', async (request, reply) => {
    const days = Math.min(90, Math.max(1, Number(request.query?.days || 14)));
    const todayStr = new Date().toISOString().slice(0, 10);
    const cutoffStr = new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);

    const res = await db.execute({
      sql: `SELECT b.id, b.productId, b.grnId, b.distributorId, b.batchNo, b.expiryDate,
                   b.qtyReceived, b.qtyRemaining, b.unitCost,
                   p.name AS productName, p.barcode, p.category, p.sellingPrice, p.purchasePrice,
                   d.name AS distributorName
            FROM StockBatch b
            LEFT JOIN Product p ON p.id = b.productId
            LEFT JOIN Distributor d ON d.id = b.distributorId
            WHERE b.qtyRemaining > 0.0005
              AND b.expiryDate IS NOT NULL
              AND b.expiryDate <= ?
            ORDER BY b.expiryDate ASC`,
      args: [cutoffStr]
    }).catch(() => ({ rows: [] }));

    const todayMs = new Date(todayStr).getTime();
    const expired = [];
    const critical3d = [];
    const soon7d = [];
    const upcoming = [];
    let atRiskValue = 0;

    for (const r of (res.rows || [])) {
      const expMs = new Date(String(r.expiryDate)).getTime();
      const daysLeft = Math.floor((expMs - todayMs) / 86400000);
      const qty = Number(r.qtyRemaining || 0);
      const cost = Number(r.unitCost || r.purchasePrice || 0);
      const valueAtRisk = Number((qty * cost).toFixed(3));
      atRiskValue += valueAtRisk;
      const item = { ...r, daysLeft, valueAtRisk };
      if (daysLeft < 0) expired.push(item);
      else if (daysLeft <= 3) critical3d.push(item);
      else if (daysLeft <= 7) soon7d.push(item);
      else upcoming.push(item);
    }

    return reply.send({
      success: true,
      days,
      atRiskValue: Number(atRiskValue.toFixed(3)),
      counts: {
        expired: expired.length,
        critical3d: critical3d.length,
        soon7d: soon7d.length,
        upcoming: upcoming.length,
        total: expired.length + critical3d.length + soon7d.length + upcoming.length
      },
      expired,
      critical3d,
      soon7d,
      upcoming
    });
  });

  // 1-Tap Markdown (e.g. -20% / -50%) -> updates price + queues Yellow Clearance Tag
  fastify.post('/api/stock-handling/expiry-radar/:batchId/markdown', { preHandler: managerAuth }, async (request, reply) => {
    const batchId = String(request.params?.batchId || '').trim();
    const discountPct = Number(request.body?.discountPct || 0);
    const customPrice = request.body?.newSellingPrice !== undefined ? Number(request.body.newSellingPrice) : null;

    const bRes = await db.execute({
      sql: `SELECT b.*, p.name AS productName, p.barcode, p.sellingPrice
            FROM StockBatch b
            JOIN Product p ON p.id = b.productId
            WHERE b.id = ? LIMIT 1`,
      args: [batchId]
    });
    const row = bRes.rows?.[0];
    if (!row) return reply.code(404).send({ success: false, error: 'Stock batch not found.' });

    const oldPrice = Number(row.sellingPrice || 0);
    const newPrice = customPrice !== null && Number.isFinite(customPrice) && customPrice > 0
      ? Number(customPrice.toFixed(3))
      : Number(Math.max(0.05, oldPrice * (1 - Math.min(90, Math.max(5, discountPct)) / 100)).toFixed(3));
    const now = new Date().toISOString();

    await db.execute({
      sql: `UPDATE Product SET sellingPrice = ?, updatedAt = ? WHERE id = ?`,
      args: [newPrice, now, row.productId]
    });

    await enqueuePriceChange(db, {
      productId: row.productId,
      productName: `${row.productName} (EXP ${row.expiryDate})`,
      barcode: row.barcode || null,
      oldPrice,
      newPrice,
      source: 'EXPIRY_MARKDOWN',
      changedBy: request.manager?.name || 'MANAGER'
    }).catch(() => {});
    const updatedProdRes = await db.execute({ sql: `SELECT * FROM Product WHERE id = ? LIMIT 1`, args: [row.productId] }).catch(() => ({ rows: [] }));
    if (updatedProdRes.rows?.[0]) {
      broadcastCatalogUpdated(fastify, updatedProdRes.rows[0]);
      mirrorProductToCloud(updatedProdRes.rows[0]).catch(() => {});
    }

    void recordFinancialAudit({
      actorId: request.manager?.name || 'MANAGER',
      actorRole: 'MANAGER',
      terminalId: request.headers?.['x-terminal-id'] || 'T1',
      action: 'EXPIRY_MARKDOWN',
      entityType: 'STOCK_BATCH',
      entityId: batchId,
      amountBhd: Number((newPrice - oldPrice).toFixed(3)),
      beforeState: { sellingPrice: oldPrice, expiryDate: row.expiryDate },
      afterState: { sellingPrice: newPrice, discountPct },
      reasonCode: 'YELLOW_STICKER_CLEARANCE'
    }).catch(() => {});

    return reply.send({ success: true, batchId, productId: row.productId, oldPrice, newPrice });
  });

  // Log expired batch as wastage (reduces batch + product stock)
  fastify.post('/api/stock-handling/expiry-radar/:batchId/wastage', { preHandler: managerAuth }, async (request, reply) => {
    const batchId = String(request.params?.batchId || '').trim();
    const bRes = await db.execute({ sql: `SELECT * FROM StockBatch WHERE id = ? LIMIT 1`, args: [batchId] });
    const batch = bRes.rows?.[0];
    if (!batch) return reply.code(404).send({ success: false, error: 'Stock batch not found.' });

    const qty = Number(request.body?.qty ?? batch.qtyRemaining ?? 0);
    if (!Number.isFinite(qty) || qty <= 0) {
      return reply.code(400).send({ success: false, error: 'Valid wastage qty required.' });
    }
    const pRes = await db.execute({ sql: `SELECT stockQuantity FROM Product WHERE id = ? LIMIT 1`, args: [batch.productId] });
    const beforeQty = Number(pRes.rows?.[0]?.stockQuantity || 0);
    const actualDeduct = Math.min(qty, Number(batch.qtyRemaining || 0));
    const afterQty = Number(Math.max(0, beforeQty - actualDeduct).toFixed(3));
    const lossBhd = Number((actualDeduct * Number(batch.unitCost || 0)).toFixed(3));
    const now = new Date().toISOString();

    await db.transaction(async (tx) => {
      await tx.execute({
        sql: `UPDATE StockBatch SET qtyRemaining = MAX(0, ROUND(qtyRemaining - ?, 3)) WHERE id = ?`,
        args: [actualDeduct, batchId]
      });
      await tx.execute({
        sql: `UPDATE Product SET stockQuantity = ?, updatedAt = ? WHERE id = ?`,
        args: [afterQty, now, batch.productId]
      });
      await recordStockMovement(tx, {
        tenantId: 'tenant_askar_01',
        productId: batch.productId,
        deltaQty: -actualDeduct,
        balanceBefore: beforeQty,
        balanceAfter: afterQty,
        reasonCode: 'WASTAGE',
        referenceId: batchId,
        referenceType: 'EXPIRY_WASTAGE',
        notes: `Expired batch ${batch.expiryDate || ''}`,
        createdBy: request.manager?.name || 'MANAGER'
      }).catch(() => {});
    });

    void recordFinancialAudit({
      actorId: request.manager?.name || 'MANAGER',
      actorRole: 'MANAGER',
      terminalId: request.headers?.['x-terminal-id'] || 'T1',
      action: 'EXPIRY_WASTAGE',
      entityType: 'STOCK_BATCH',
      entityId: batchId,
      amountBhd: -lossBhd,
      afterState: { qtyWasted: actualDeduct, lossBhd, expiryDate: batch.expiryDate },
      reasonCode: 'EXPIRED_WRITE_OFF'
    }).catch(() => {});

    return reply.send({ success: true, batchId, qtyWasted: actualDeduct, lossBhd, afterQty });
  });

  // ── 5. RTV (Return-to-Vendor) Expired-Swap Tracker ──────────────────────────
  fastify.get('/api/stock-handling/rtv', async (request, reply) => {
    const status = request.query?.status ? String(request.query.status).toUpperCase() : null;
    const res = status
      ? await db.execute({
          sql: `SELECT r.*, d.name AS distributorName FROM RtvClaim r LEFT JOIN Distributor d ON d.id = r.distributorId WHERE r.status = ? ORDER BY r.createdAt DESC LIMIT 100`,
          args: [status]
        })
      : await db.execute({
          sql: `SELECT r.*, d.name AS distributorName FROM RtvClaim r LEFT JOIN Distributor d ON d.id = r.distributorId ORDER BY r.createdAt DESC LIMIT 100`,
          args: []
        });
    const claims = res.rows || [];
    const totalPendingValue = Number(claims
      .filter((c) => c.status === 'PENDING')
      .reduce((s, c) => s + Number(c.totalValue || 0), 0)
      .toFixed(3));
    return reply.send({ success: true, count: claims.length, totalPendingValue, claims });
  });

  fastify.post('/api/stock-handling/rtv', async (request, reply) => {
    const body = request.body || {};
    const productId = body.productId ? String(body.productId).trim() : null;
    const batchId = body.batchId ? String(body.batchId).trim() : null;
    const distributorId = body.distributorId ? String(body.distributorId).trim() : null;
    const qty = Number(body.qty || 0);
    if (!Number.isFinite(qty) || qty <= 0) {
      return reply.code(400).send({ success: false, error: 'Positive qty is required for RTV claim.' });
    }
    const unitCost = Number(body.unitCost || 0);
    const totalValue = Number((qty * unitCost).toFixed(3));
    const id = `rtv_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`;
    const now = new Date().toISOString();

    await db.transaction(async (tx) => {
      await tx.execute({
        sql: `INSERT INTO RtvClaim (id, distributorId, productId, productName, batchId, qty, unitCost, totalValue, reason, status, notes, createdBy, createdAt)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?)`,
        args: [
          id,
          distributorId,
          productId,
          String(body.productName || 'Returned Item'),
          batchId,
          qty,
          unitCost,
          totalValue,
          String(body.reason || 'EXPIRED_SWAP').toUpperCase(),
          body.notes || null,
          request.manager?.name || 'STAFF',
          now
        ]
      });

      if (batchId) {
        await tx.execute({
          sql: `UPDATE StockBatch SET qtyRemaining = MAX(0, ROUND(qtyRemaining - ?, 3)) WHERE id = ?`,
          args: [qty, batchId]
        }).catch(() => {});
      }

      if (productId) {
        const pRes = await tx.execute({ sql: `SELECT stockQuantity FROM Product WHERE id = ? LIMIT 1`, args: [productId] });
        const beforeQty = Number(pRes.rows?.[0]?.stockQuantity || 0);
        const afterQty = Number(Math.max(0, beforeQty - qty).toFixed(3));
        await tx.execute({
          sql: `UPDATE Product SET stockQuantity = ?, updatedAt = ? WHERE id = ?`,
          args: [afterQty, now, productId]
        });
        await recordStockMovement(tx, {
          tenantId: 'tenant_askar_01',
          productId,
          deltaQty: -qty,
          balanceBefore: beforeQty,
          balanceAfter: afterQty,
          reasonCode: 'RTV_CREDIT',
          referenceId: id,
          referenceType: 'RTV_CLAIM',
          notes: body.notes || 'Returned to driver (pending credit)',
          createdBy: request.manager?.name || 'STAFF'
        }).catch(() => {});
      }
    });

    void recordFinancialAudit({
      actorId: request.manager?.name || 'STAFF',
      actorRole: request.manager ? 'MANAGER' : 'STAFF',
      terminalId: request.headers?.['x-terminal-id'] || 'T1',
      action: 'RTV_CREATED',
      entityType: 'RTV_CLAIM',
      entityId: id,
      amountBhd: totalValue,
      afterState: { distributorId, productId, qty, unitCost, totalValue },
      reasonCode: String(body.reason || 'EXPIRED_SWAP').toUpperCase()
    }).catch(() => {});

    return reply.send({ success: true, id, totalValue, status: 'PENDING' });
  });

  fastify.post('/api/stock-handling/rtv/:id/resolve', { preHandler: managerAuth }, async (request, reply) => {
    const id = String(request.params?.id || '').trim();
    const resolution = String(request.body?.resolution || 'CREDITED').toUpperCase(); // CREDITED | REPLACED
    if (!['CREDITED', 'REPLACED'].includes(resolution)) {
      return reply.code(400).send({ success: false, error: 'resolution must be CREDITED or REPLACED.' });
    }

    const rRes = await db.execute({ sql: `SELECT * FROM RtvClaim WHERE id = ? LIMIT 1`, args: [id] });
    const claim = rRes.rows?.[0];
    if (!claim) return reply.code(404).send({ success: false, error: 'RTV claim not found.' });
    if (claim.status !== 'PENDING') return reply.code(409).send({ success: false, error: `RTV claim already ${claim.status}.` });

    const now = new Date().toISOString();
    await db.transaction(async (tx) => {
      await tx.execute({
        sql: `UPDATE RtvClaim SET status = ?, resolvedAt = ? WHERE id = ?`,
        args: [resolution, now, id]
      });

      if (resolution === 'CREDITED' && claim.distributorId && Number(claim.totalValue) > 0) {
        await tx.execute({
          sql: `INSERT INTO SupplierLedger (id, tenantId, distributorId, invoiceNo, entryType, amount, paymentMethod, reference, createdBy, createdAt)
                VALUES (?, 'tenant_askar_01', ?, ?, 'RTV_CREDIT', ?, 'CREDIT', ?, ?, ?)`,
          args: [
            `sleg_rtv_${crypto.randomUUID().slice(0, 8)}`,
            claim.distributorId,
            id,
            -Number(claim.totalValue),
            `RTV Driver Swap Credit (${claim.productName})`,
            request.manager?.name || 'MANAGER',
            now
          ]
        });
      } else if (resolution === 'REPLACED' && claim.productId && Number(claim.qty) > 0) {
        const pRes = await tx.execute({ sql: `SELECT stockQuantity FROM Product WHERE id = ? LIMIT 1`, args: [claim.productId] });
        const beforeQty = Number(pRes.rows?.[0]?.stockQuantity || 0);
        const afterQty = Number((beforeQty + Number(claim.qty)).toFixed(3));
        await tx.execute({
          sql: `UPDATE Product SET stockQuantity = ?, updatedAt = ? WHERE id = ?`,
          args: [afterQty, now, claim.productId]
        });
        await recordStockMovement(tx, {
          tenantId: 'tenant_askar_01',
          productId: claim.productId,
          deltaQty: Number(claim.qty),
          balanceBefore: beforeQty,
          balanceAfter: afterQty,
          reasonCode: 'RECEIVE',
          referenceId: id,
          referenceType: 'RTV_REPLACEMENT',
          notes: `Driver replaced ${claim.qty} fresh unit(s)`,
          createdBy: request.manager?.name || 'MANAGER'
        }).catch(() => {});
      }
    });

    void recordFinancialAudit({
      actorId: request.manager?.name || 'MANAGER',
      actorRole: 'MANAGER',
      terminalId: request.headers?.['x-terminal-id'] || 'T1',
      action: 'RTV_RESOLVED',
      entityType: 'RTV_CLAIM',
      entityId: id,
      amountBhd: Number(claim.totalValue || 0),
      afterState: { resolution },
      reasonCode: resolution
    }).catch(() => {});

    return reply.send({ success: true, id, status: resolution });
  });

  // ── 6. Phase 2D: Blind ABC Cycle Counts ─────────────────────────────────────
  fastify.get('/api/stock-handling/cycle-counts', async (request, reply) => {
    const status = request.query?.status ? String(request.query.status).toUpperCase() : null;
    const res = status
      ? await db.execute({ sql: `SELECT * FROM CycleCountItem WHERE status = ? ORDER BY createdAt DESC LIMIT 100`, args: [status] })
      : await db.execute({ sql: `SELECT * FROM CycleCountItem ORDER BY createdAt DESC LIMIT 100`, args: [] });
    const rows = res.rows || [];
    // Hide systemQty on OPEN blind counts so staff count honestly without confirmation bias
    const items = rows.map((r) => (r.status === 'OPEN' ? { ...r, systemQty: null } : r));
    return reply.send({ success: true, count: items.length, items });
  });

  // Auto-queue all zero/negative stock products for blind recount
  fastify.post('/api/stock-handling/cycle-counts/seed-zero', async (_request, reply) => {
    const pRes = await db.execute({
      sql: `SELECT id, name, barcode, stockQuantity FROM Product WHERE COALESCE(stockQuantity, 0) <= 0 LIMIT 100`,
      args: []
    });
    const now = new Date().toISOString();
    let queued = 0;
    for (const p of (pRes.rows || [])) {
      const existing = await db.execute({
        sql: `SELECT id FROM CycleCountItem WHERE productId = ? AND status IN ('OPEN', 'COUNTED') LIMIT 1`,
        args: [p.id]
      });
      if (existing.rows?.length) continue;
      await db.execute({
        sql: `INSERT INTO CycleCountItem (id, productId, productName, barcode, abcClass, systemQty, reason, status, createdAt)
              VALUES (?, ?, ?, ?, 'A', ?, 'ZERO_NEG_TRIGGER', 'OPEN', ?)`,
        args: [`cc_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`, p.id, p.name, p.barcode || null, Number(p.stockQuantity || 0), now]
      });
      queued++;
    }
    return reply.send({ success: true, queued });
  });

  fastify.post('/api/stock-handling/cycle-counts', async (request, reply) => {
    const { productId, abcClass = 'A', reason = 'MANUAL' } = request.body || {};
    if (!productId) return reply.code(400).send({ success: false, error: 'productId required.' });
    const pRes = await db.execute({ sql: `SELECT id, name, barcode, stockQuantity FROM Product WHERE id = ? LIMIT 1`, args: [String(productId)] });
    const p = pRes.rows?.[0];
    if (!p) return reply.code(404).send({ success: false, error: 'Product not found.' });
    const id = `cc_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`;
    const now = new Date().toISOString();
    await db.execute({
      sql: `INSERT INTO CycleCountItem (id, productId, productName, barcode, abcClass, systemQty, reason, status, createdAt)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'OPEN', ?)`,
      args: [id, p.id, p.name, p.barcode || null, String(abcClass).toUpperCase(), Number(p.stockQuantity || 0), String(reason).toUpperCase(), now]
    });
    return reply.send({ success: true, id, productId: p.id, productName: p.name, status: 'OPEN' });
  });

  fastify.post('/api/stock-handling/cycle-counts/:id/submit', async (request, reply) => {
    const id = String(request.params?.id || '').trim();
    const countedQty = Number(request.body?.countedQty);
    if (!Number.isFinite(countedQty) || countedQty < 0) {
      return reply.code(400).send({ success: false, error: 'Valid non-negative countedQty required.' });
    }
    const cRes = await db.execute({ sql: `SELECT * FROM CycleCountItem WHERE id = ? LIMIT 1`, args: [id] });
    const row = cRes.rows?.[0];
    if (!row) return reply.code(404).send({ success: false, error: 'Cycle count item not found.' });
    if (row.status !== 'OPEN') return reply.code(409).send({ success: false, error: `Already ${row.status}.` });

    const pRes = await db.execute({ sql: `SELECT stockQuantity, purchasePrice FROM Product WHERE id = ? LIMIT 1`, args: [row.productId] });
    const sysQty = Number(pRes.rows?.[0]?.stockQuantity ?? row.systemQty ?? 0);
    const unitCost = Number(pRes.rows?.[0]?.purchasePrice || 0);
    const varianceQty = Number((countedQty - sysQty).toFixed(3));
    const varianceValueBhd = Number((varianceQty * unitCost).toFixed(3));
    const now = new Date().toISOString();

    await db.execute({
      sql: `UPDATE CycleCountItem
            SET systemQty = ?, countedQty = ?, varianceQty = ?, varianceValueBhd = ?,
                status = 'COUNTED', countedBy = ?, countedAt = ?
            WHERE id = ?`,
      args: [sysQty, countedQty, varianceQty, varianceValueBhd, request.manager?.name || 'STAFF', now, id]
    });

    return reply.send({ success: true, id, systemQty: sysQty, countedQty, varianceQty, varianceValueBhd, status: 'COUNTED' });
  });

  fastify.post('/api/stock-handling/cycle-counts/:id/approve', { preHandler: managerAuth }, async (request, reply) => {
    const id = String(request.params?.id || '').trim();
    const cRes = await db.execute({ sql: `SELECT * FROM CycleCountItem WHERE id = ? LIMIT 1`, args: [id] });
    const row = cRes.rows?.[0];
    if (!row) return reply.code(404).send({ success: false, error: 'Cycle count item not found.' });
    if (row.status !== 'COUNTED') return reply.code(409).send({ success: false, error: `Cannot approve status ${row.status}.` });

    const countedQty = Number(row.countedQty || 0);
    const now = new Date().toISOString();

    await db.transaction(async (tx) => {
      const pRes = await tx.execute({ sql: `SELECT stockQuantity FROM Product WHERE id = ? LIMIT 1`, args: [row.productId] });
      const beforeQty = Number(pRes.rows?.[0]?.stockQuantity || 0);
      const deltaQty = Number((countedQty - beforeQty).toFixed(3));

      await tx.execute({
        sql: `UPDATE Product SET stockQuantity = ?, stockCountStatus = 'COUNTED', updatedAt = ? WHERE id = ?`,
        args: [countedQty, now, row.productId]
      });
      await tx.execute({
        sql: `UPDATE CycleCountItem SET status = 'APPROVED', approvedBy = ?, approvedAt = ? WHERE id = ?`,
        args: [request.manager?.name || 'MANAGER', now, id]
      });
      await recordStockMovement(tx, {
        tenantId: 'tenant_askar_01',
        productId: row.productId,
        deltaQty,
        balanceBefore: beforeQty,
        balanceAfter: countedQty,
        reasonCode: 'ADJUSTMENT',
        referenceId: id,
        referenceType: 'CYCLE_COUNT',
        notes: `Blind cycle count approved (var ${deltaQty})`,
        createdBy: request.manager?.name || 'MANAGER'
      }).catch(() => {});
    });

    void recordFinancialAudit({
      actorId: request.manager?.name || 'MANAGER',
      actorRole: 'MANAGER',
      terminalId: request.headers?.['x-terminal-id'] || 'T1',
      action: 'CYCLE_COUNT_ADJUST',
      entityType: 'PRODUCT',
      entityId: row.productId,
      amountBhd: Number(row.varianceValueBhd || 0),
      beforeState: { stockQuantity: Number(row.systemQty || 0) },
      afterState: { stockQuantity: countedQty, varianceQty: Number(row.varianceQty || 0) },
      reasonCode: 'BLIND_CYCLE_COUNT'
    }).catch(() => {});

    return reply.send({ success: true, id, productId: row.productId, newStockQuantity: countedQty, status: 'APPROVED' });
  });

  // ── 7. Phase 2D: In-Store Repacking / Yield (25kg -> 500g / 1kg packs) ───────
  fastify.get('/api/stock-handling/repack', async (_request, reply) => {
    const res = await db.execute({ sql: `SELECT * FROM RepackLog ORDER BY createdAt DESC LIMIT 50`, args: [] });
    return reply.send({ success: true, count: (res.rows || []).length, logs: res.rows || [] });
  });

  fastify.post('/api/stock-handling/repack', { preHandler: managerAuth }, async (request, reply) => {
    const { parentProductId, parentQtyUsed, childProductId, childQtyProduced, packCostBhd = 0, notes = '' } = request.body || {};
    const pUsed = Number(parentQtyUsed);
    const cProd = Number(childQtyProduced);
    if (!parentProductId || !childProductId || parentProductId === childProductId || pUsed <= 0 || cProd <= 0) {
      return reply.code(400).send({ success: false, error: 'Distinct parent/child SKUs and positive quantities required.' });
    }

    const pRes = await db.execute({ sql: `SELECT * FROM Product WHERE id = ? LIMIT 1`, args: [String(parentProductId)] });
    const cRes = await db.execute({ sql: `SELECT * FROM Product WHERE id = ? LIMIT 1`, args: [String(childProductId)] });
    const parent = pRes.rows?.[0];
    const child = cRes.rows?.[0];
    if (!parent || !child) return reply.code(404).send({ success: false, error: 'Parent or child product not found.' });

    const id = `rpk_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`;
    const now = new Date().toISOString();
    const pBefore = Number(parent.stockQuantity || 0);
    const pAfter = Number(Math.max(0, pBefore - pUsed).toFixed(3));
    const cBefore = Number(child.stockQuantity || 0);
    const cAfter = Number((cBefore + cProd).toFixed(3));
    const unitPackCost = cProd > 0 ? Number(((pUsed * Number(parent.purchasePrice || 0) + Number(packCostBhd || 0)) / cProd).toFixed(3)) : Number(child.purchasePrice || 0);

    await db.transaction(async (tx) => {
      await tx.execute({ sql: `UPDATE Product SET stockQuantity = ?, updatedAt = ? WHERE id = ?`, args: [pAfter, now, parent.id] });
      await tx.execute({ sql: `UPDATE Product SET stockQuantity = ?, purchasePrice = ?, updatedAt = ? WHERE id = ?`, args: [cAfter, unitPackCost > 0 ? unitPackCost : Number(child.purchasePrice || 0), now, child.id] });
      await tx.execute({
        sql: `INSERT INTO RepackLog (id, parentProductId, parentName, parentQtyUsed, childProductId, childName, childQtyProduced, packCostBhd, notes, createdBy, createdAt)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [id, parent.id, parent.name, pUsed, child.id, child.name, cProd, Number(packCostBhd || 0), notes || null, request.manager?.name || 'MANAGER', now]
      });
      await recordStockMovement(tx, {
        tenantId: 'tenant_askar_01',
        productId: parent.id,
        deltaQty: -pUsed,
        balanceBefore: pBefore,
        balanceAfter: pAfter,
        reasonCode: 'TRANSFER_OUT',
        referenceId: id,
        referenceType: 'REPACK',
        notes: `Repacked into ${cProd} × ${child.name}`,
        createdBy: request.manager?.name || 'MANAGER'
      }).catch(() => {});
      await recordStockMovement(tx, {
        tenantId: 'tenant_askar_01',
        productId: child.id,
        deltaQty: cProd,
        balanceBefore: cBefore,
        balanceAfter: cAfter,
        reasonCode: 'TRANSFER_IN',
        referenceId: id,
        referenceType: 'REPACK',
        notes: `Repacked from ${pUsed} × ${parent.name}`,
        createdBy: request.manager?.name || 'MANAGER'
      }).catch(() => {});
    });

    void recordFinancialAudit({
      actorId: request.manager?.name || 'MANAGER',
      actorRole: 'MANAGER',
      terminalId: request.headers?.['x-terminal-id'] || 'T1',
      action: 'REPACK_RUN',
      entityType: 'REPACK',
      entityId: id,
      amountBhd: Number((pUsed * Number(parent.purchasePrice || 0) + Number(packCostBhd || 0)).toFixed(3)),
      afterState: { parentId: parent.id, pUsed, pAfter, childId: child.id, cProd, cAfter, unitPackCost },
      reasonCode: 'IN_STORE_REPACK'
    }).catch(() => {});

    return reply.send({ success: true, id, parentStockAfter: pAfter, childStockAfter: cAfter, unitPackCost });
  });

  // ── 8. Phase 2D: Returnable Water / Gas Cylinder Dual Tracker ───────────────
  fastify.get('/api/stock-handling/returnables', async (_request, reply) => {
    const res = await db.execute({ sql: `SELECT * FROM ReturnableAsset ORDER BY name ASC`, args: [] });
    return reply.send({ success: true, count: (res.rows || []).length, assets: res.rows || [] });
  });

  fastify.post('/api/stock-handling/returnables', async (request, reply) => {
    const { name, assetType = 'WATER_5GAL', fullQty = 0, emptyQty = 0, depositBhd = 0 } = request.body || {};
    if (!String(name || '').trim()) return reply.code(400).send({ success: false, error: 'Asset name required.' });
    const id = `ret_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 5)}`;
    const now = new Date().toISOString();
    await db.execute({
      sql: `INSERT INTO ReturnableAsset (id, name, assetType, fullQty, emptyQty, depositBhd, updatedAt)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: [id, String(name).trim(), String(assetType).toUpperCase(), Number(fullQty || 0), Number(emptyQty || 0), Number(depositBhd || 0), now]
    });
    return reply.send({ success: true, id, name: String(name).trim(), fullQty: Number(fullQty || 0), emptyQty: Number(emptyQty || 0), depositBhd: Number(depositBhd || 0) });
  });

  fastify.post('/api/stock-handling/returnables/:id/move', async (request, reply) => {
    const id = String(request.params?.id || '').trim();
    const action = String(request.body?.action || '').toUpperCase(); // SALE_SWAP | SALE_NEW | REFILL_DELIVERY | RETURN_EMPTY
    const qty = Math.max(1, Number(request.body?.qty || 1));

    const aRes = await db.execute({ sql: `SELECT * FROM ReturnableAsset WHERE id = ? LIMIT 1`, args: [id] });
    const asset = aRes.rows?.[0];
    if (!asset) return reply.code(404).send({ success: false, error: 'Returnable asset not found.' });

    let full = Number(asset.fullQty || 0);
    let empty = Number(asset.emptyQty || 0);

    if (action === 'SALE_SWAP') {
      full = Math.max(0, full - qty);
      empty += qty;
    } else if (action === 'SALE_NEW') {
      full = Math.max(0, full - qty);
    } else if (action === 'REFILL_DELIVERY') {
      full += qty;
      empty = Math.max(0, empty - qty);
    } else if (action === 'RETURN_EMPTY') {
      empty += qty;
    } else {
      return reply.code(400).send({ success: false, error: 'Invalid action. Use SALE_SWAP | SALE_NEW | REFILL_DELIVERY | RETURN_EMPTY.' });
    }

    const now = new Date().toISOString();
    await db.execute({
      sql: `UPDATE ReturnableAsset SET fullQty = ?, emptyQty = ?, updatedAt = ? WHERE id = ?`,
      args: [full, empty, now, id]
    });

    return reply.send({ success: true, id, action, qty, fullQty: full, emptyQty: empty });
  });

  // ── 9. Closed-Loop Owner Stock & Supplier Pulse ─────────────────────────────
  fastify.get('/api/stock-handling/owner-pulse', async (_request, reply) => {
    const pulse = await computeOwnerStockPulse(db);
    return reply.send({ success: true, ...pulse });
  });

  // ── 10. Batch Auto-Fill Missing Arabic Names (OpenFoodFacts) ────────────────
  fastify.post('/api/stock-handling/catalog/auto-fill-arabic', { preHandler: managerAuth }, async (request, reply) => {
    const limit = Math.min(40, Math.max(1, Number(request.body?.limit || 15)));
    const colsRes = await db.execute('PRAGMA table_info(Product)').catch(() => ({ rows: [] }));
    const colNames = new Set((colsRes.rows || []).map((r) => String(r.name)));
    const arCol = colNames.has('name_ar') ? 'name_ar' : colNames.has('arabicName') ? 'arabicName' : null;
    if (!arCol) {
      return reply.code(400).send({ success: false, error: 'Arabic name column not found on Product table.' });
    }
    const res = await db.execute({
      sql: `SELECT id, name, barcode FROM Product
            WHERE (${arCol} IS NULL OR TRIM(${arCol}) = '')
              AND barcode IS NOT NULL AND LENGTH(TRIM(barcode)) >= 8
            LIMIT ?`,
      args: [limit]
    });
    const targets = res.rows || [];
    let updated = 0;
    const filled = [];
    for (const p of targets) {
      const code = String(p.barcode || '').trim();
      if (!/^\d{8,14}$/.test(code)) continue;
      try {
        const ac = new AbortController();
        const t = setTimeout(() => ac.abort(), 3000);
        const r = await fetch(`https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(code)}.json?fields=product_name_ar`, { signal: ac.signal });
        clearTimeout(t);
        if (!r.ok) continue;
        const d = await r.json();
        const ar = String(d?.product?.product_name_ar || '').trim();
        if (d?.status === 1 && ar) {
          await db.execute({
            sql: `UPDATE Product SET ${arCol} = ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
            args: [ar, p.id]
          });
          updated++;
          filled.push({ id: p.id, name: p.name, name_ar: ar });
        }
      } catch {}
    }
    return reply.send({ success: true, scanned: targets.length, updated, filled });
  });
}
