import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { pipeline } from 'stream/promises';
import { db, dataDir, recordStockMovement } from '../db.js';
import { managerAuth, isManagerAuthorized, posOrManagerAuth, isPosOrStaffAuthorized } from '../middleware/auth.js';
import { mirrorProductToCloud, mirrorProductTombstoneToCloud } from '../services/cloudSync.js';
import { l1ProductCache } from '../services/l1ProductCache.js';
import { isForbiddenProductBarcode } from '../shared/scanClassifier.js';
import { recordFinancialAudit } from '../services/financialAuditService.js';
import { validatePriceChange, enqueuePriceChange } from '../services/stockHandlingService.js';
import { parseUniversalBarcode } from '../shared/barcodeStandards.js';

export default async function productRoutes(fastify, options) {
  const uploadsStaticDir = path.join(dataDir, 'public', 'uploads');
  if (!fs.existsSync(uploadsStaticDir)) {
    fs.mkdirSync(uploadsStaticDir, { recursive: true });
  }

  // Safe additive schema columns for Cold Store Split Onboarding & Counter Safety Guard
  const ensurePriceDeskColumns = async () => {
    const cols = [
      "priceStatus TEXT DEFAULT 'LIVE'",
      'holdReason TEXT',
      'holdPriority INTEGER DEFAULT 0',
      'counterRequestedAt TEXT',
      'shelfZone TEXT',
      'priceHintBhd REAL',
      'costEstimated INTEGER DEFAULT 0',
      "entrySource TEXT DEFAULT 'MANUAL'",
      'stockCountStatus TEXT',
      'image_url_thumb TEXT',
      'imageSource TEXT',
      'photoLookupTriedAt TEXT'
    ];
    for (const def of cols) {
      try { await db.execute(`ALTER TABLE Product ADD COLUMN ${def}`); } catch {}
    }
    try {
      await db.execute(`
        UPDATE Product
        SET stockCountStatus = 'UNCOUNTED'
        WHERE stockCountStatus IS NULL
          AND (COALESCE(sellingPrice, 0) <= 0 OR UPPER(COALESCE(priceStatus, 'LIVE')) = 'PRICE_PENDING')
          AND COALESCE(stockQuantity, 0) <= 0
      `);
    } catch {}
  };
  await ensurePriceDeskColumns();

  const roundBhd3 = (n) => Number((Number(n) || 0).toFixed(3));
  const broadcastWs = (msgObj) => {
    try {
      const json = JSON.stringify(msgObj);
      if (fastify.websocketServer?.clients) {
        fastify.websocketServer.clients.forEach((client) => {
          if (client.readyState === 1) client.send(json);
        });
      }
      if (typeof globalThis.__askarBroadcastWs === 'function') {
        globalThis.__askarBroadcastWs(msgObj);
      }
    } catch {}
  };

  // GET /api/products/price-pending — Owner Armchair Price Desk Queue
  fastify.get('/api/products/price-pending', async (request, reply) => {
    try {
      const scope = String(request.query?.scope || 'all').toLowerCase();
      const zone = String(request.query?.zone || '').trim().toUpperCase();
      const category = String(request.query?.category || '').trim().toUpperCase();
      const q = String(request.query?.q || '').trim().toLowerCase();

      const res = await db.execute(`
        SELECT id, name, name_ar, barcode, category, image_url,
               COALESCE(purchasePrice, unitCost, 0) AS cost,
               COALESCE(sellingPrice, 0) AS sell,
               COALESCE(stockQuantity, 0) AS stockQuantity,
               COALESCE(vatRate, 0) AS vatRate,
               distributorId, supplierName,
               COALESCE(priceStatus, 'LIVE') AS priceStatus,
               holdReason,
               COALESCE(holdPriority, 0) AS holdPriority,
               counterRequestedAt, shelfZone, priceHintBhd,
               COALESCE(costEstimated, 0) AS costEstimated,
               COALESCE(entrySource, 'MANUAL') AS entrySource,
               COALESCE(stockCountStatus, 'COUNTED') AS stockCountStatus,
               updatedAt
        FROM Product
      `);

      // Last 30 days' sales revenue per product so owner fixes biggest money-makers first
      const rev30dMap = new Map();
      const qty30dMap = new Map();
      try {
        const revRes = await db.execute(`
          SELECT i.productId,
                 COALESCE(SUM(COALESCE(i.total_price, i.priceAtSale * i.quantity)), 0) AS rev30d,
                 COALESCE(SUM(i.quantity), 0) AS qty30d
          FROM SaleItem i
          JOIN Sale s ON i.saleId = s.id
          WHERE datetime(s.createdAt) >= datetime('now', '-30 days')
          GROUP BY i.productId
        `);
        for (const row of revRes.rows || []) {
          const pid = String(row.productId || '');
          if (!pid) continue;
          rev30dMap.set(pid, roundBhd3(Number(row.rev30d || 0)));
          qty30dMap.set(pid, roundBhd3(Number(row.qty30d || 0)));
        }
      } catch {}

      const all = (res.rows || []).map((r) => {
        const sell = roundBhd3(Number(r.sell || 0));
        const cost = roundBhd3(Number(r.cost || 0));
        const ps = String(r.priceStatus || 'LIVE').toUpperCase();
        const hr = r.holdReason ? String(r.holdReason).toUpperCase() : null;
        const isCounter = hr === 'COUNTER_WAIT' && (ps === 'PRICE_PENDING' || sell <= 0);
        const isPending = ps === 'PRICE_PENDING';
        const isZero = sell <= 0;
        const isMissingCost = sell > 0 && cost <= 0;
        const effectiveReason = isCounter
          ? 'COUNTER_WAIT'
          : isZero && !isPending
            ? 'POS_ZERO_PRICE'
            : (hr || (isPending ? 'LEGACY_CAPTURE' : null));
        return {
          ...r,
          cost,
          sell,
          stockQuantity: roundBhd3(Number(r.stockQuantity || 0)),
          vatRate: Number(r.vatRate ?? 0),
          priceStatus: ps,
          holdReason: effectiveReason,
          holdPriority: isCounter ? 1 : Number(r.holdPriority || 0),
          isCounter,
          isPending,
          isZero,
          isMissingCost,
          rev30d: rev30dMap.get(String(r.id)) || 0,
          qty30d: qty30dMap.get(String(r.id)) || 0
        };
      });

      const counts = {
        totalCount: all.length,
        pricedCount: all.filter((x) => !x.isPending && !x.isZero).length,
        counter: all.filter((x) => x.isCounter).length,
        zero: all.filter((x) => x.isZero && !x.isPending).length,
        pending: all.filter((x) => x.isPending && !x.isCounter).length,
        missingCost: all.filter((x) => x.isMissingCost).length,
        allActionable: all.filter((x) => x.isCounter || x.isPending || x.isZero).length
      };

      const zones = Array.from(new Set(all.map((x) => String(x.shelfZone || '').trim().toUpperCase()).filter(Boolean))).sort();

      let items = all.filter((x) => {
        if (scope === 'counter') return x.isCounter;
        if (scope === 'zero') return x.isZero && !x.isPending;
        if (scope === 'pending') return x.isPending;
        if (scope === 'missingcost') return x.isMissingCost;
        return x.isCounter || x.isPending || x.isZero;
      });

      if (zone) items = items.filter((x) => String(x.shelfZone || '').trim().toUpperCase() === zone);
      if (category) items = items.filter((x) => String(x.category || '').trim().toUpperCase() === category);
      if (q) {
        items = items.filter((x) => `${x.name || ''} ${x.barcode || ''} ${x.category || ''} ${x.shelfZone || ''}`.toLowerCase().includes(q));
      }

      items.sort((a, b) => {
        if (scope === 'missingcost') {
          if (b.rev30d !== a.rev30d) return b.rev30d - a.rev30d;
          return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
        }
        if (a.holdPriority !== b.holdPriority) return b.holdPriority - a.holdPriority;
        if (a.isCounter && b.isCounter) {
          return String(b.counterRequestedAt || '').localeCompare(String(a.counterRequestedAt || ''));
        }
        if (a.isZero !== b.isZero) return a.isZero ? -1 : 1;
        if (b.rev30d !== a.rev30d) return b.rev30d - a.rev30d;
        return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
      });

      return reply.send({ success: true, counts, zones, items });
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err?.message || 'Failed to load price-pending queue' });
    }
  });

  // POST /api/products/:id/hold-for-pricing — Counter Safety Guard: auto-hold existing unpriced POS item (#1 priority)
  fastify.post('/api/products/:id/hold-for-pricing', async (request, reply) => {
    try {
      const id = String(request.params?.id || '').trim();
      const b = request.body || {};
      if (!id) return reply.status(400).send({ success: false, error: 'Product ID required' });

      const found = await db.execute({
        sql: `SELECT id, name, barcode, category, image_url, stockQuantity, sellingPrice, purchasePrice, shelfZone, priceHintBhd FROM Product WHERE id = ? OR barcode = ? LIMIT 1`,
        args: [id, id]
      });
      const prod = found.rows?.[0];
      if (!prod) return reply.status(404).send({ success: false, error: 'Product not found' });

      const nowIso = new Date().toISOString();
      const shelfZone = b.shelfZone ? String(b.shelfZone).trim().toUpperCase() : (prod.shelfZone || null);
      const hint = b.priceHintBhd != null && Number(b.priceHintBhd) > 0 ? roundBhd3(Number(b.priceHintBhd)) : (prod.priceHintBhd || null);

      await db.execute({
        sql: `UPDATE Product
              SET priceStatus = 'PRICE_PENDING',
                  holdReason = 'COUNTER_WAIT',
                  holdPriority = 1,
                  counterRequestedAt = ?,
                  shelfZone = COALESCE(?, shelfZone),
                  priceHintBhd = COALESCE(?, priceHintBhd),
                  updatedAt = ?
              WHERE id = ?`,
        args: [nowIso, shelfZone, hint, nowIso, String(prod.id)]
      });
      try { l1ProductCache?.invalidate?.(); } catch {}
      if (typeof globalThis.__invalidateReadCaches === 'function') globalThis.__invalidateReadCaches();

      const alertPayload = {
        type: 'PRICE_REQUEST_ALERT',
        productId: String(prod.id),
        name: String(prod.name || ''),
        barcode: String(prod.barcode || prod.id),
        category: prod.category || '',
        image_url: prod.image_url || null,
        stockQuantity: Number(prod.stockQuantity || 0),
        terminalId: String(request.headers?.['x-terminal-id'] || b.terminalId || 'T1'),
        counterRequestedAt: nowIso,
        timestamp: Date.now()
      };
      broadcastWs(alertPayload);

      return reply.send({ success: true, held: true, item: alertPayload });
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err?.message || 'Failed to hold item for pricing' });
    }
  });

  // POST /api/products/price-pending/batch-price — Save & Next + Same-Price Bulk Copy + Instant WS Unlock
  fastify.post('/api/products/price-pending/batch-price', { preHandler: managerAuth }, async (request, reply) => {
    try {
      const b = request.body || {};
      const primaryId = String(b.id || '').trim();
      const applyToIds = Array.isArray(b.applyToIds)
        ? b.applyToIds.map((x) => String(x || '').trim()).filter(Boolean)
        : [];
      const allIds = Array.from(new Set([primaryId, ...applyToIds].filter(Boolean)));
      if (allIds.length === 0) {
        return reply.status(400).send({ success: false, error: 'At least one product id is required.' });
      }
      const sell = roundBhd3(Number(b.sellingPrice ?? 0));
      const cost = roundBhd3(Number(b.purchasePrice ?? b.unitCost ?? 0));
      const vatRate = b.vatRate !== undefined ? Number(b.vatRate) : 0;
      const taxRate = vatRate / 100.0;
      const costEstimated = b.costEstimated ? 1 : 0;
      const distId = b.distributorId ? String(b.distributorId).trim() : null;

      if (sell <= 0) {
        return reply.status(400).send({ success: false, error: 'Selling price must be greater than BD 0.000.' });
      }

      const nowIso = new Date().toISOString();
      const updated = [];
      for (const pid of allIds) {
        const prevRes = await db.execute({
          sql: `SELECT id, name, barcode, category, image_url, stockQuantity, sellingPrice, purchasePrice, vatRate, distributorId FROM Product WHERE id = ? LIMIT 1`,
          args: [pid]
        });
        const prev = prevRes.rows?.[0];
        if (!prev) continue;
        await db.execute({
          sql: `UPDATE Product
                SET purchasePrice = ?,
                    unitCost = ?,
                    sellingPrice = ?,
                    vatRate = ?,
                    taxRate = ?,
                    priceStatus = 'LIVE',
                    holdReason = NULL,
                    holdPriority = 0,
                    counterRequestedAt = NULL,
                    costEstimated = ?,
                    distributorId = COALESCE(?, distributorId),
                    updatedAt = ?
                WHERE id = ?`,
          args: [cost, cost, sell, vatRate, taxRate, costEstimated, distId, nowIso, pid]
        });
        try {
          await enqueuePriceChange(db, {
            productId: pid,
            productName: prev.name,
            oldPrice: Number(prev.sellingPrice || 0),
            newPrice: sell,
            changedBy: request.manager?.name || 'OWNER'
          });
        } catch {}
        const updatedObj = {
          ...prev,
          purchasePrice: cost,
          unitCost: cost,
          sellingPrice: sell,
          price: sell,
          vatRate,
          taxRate,
          priceStatus: 'LIVE',
          holdReason: null,
          holdPriority: 0,
          costEstimated,
          distributorId: distId || prev.distributorId || null,
          updatedAt: nowIso
        };
        updated.push(updatedObj);
        mirrorProductToCloud(updatedObj).catch(() => {});
        broadcastWs({
          type: 'PRODUCT_PRICE_READY',
          productId: pid,
          product: updatedObj,
          timestamp: Date.now()
        });
        broadcastWs({
          type: 'CATALOG_UPDATED',
          payload: updatedObj,
          timestamp: nowIso
        });
      }

      try { l1ProductCache?.invalidate?.(); } catch {}
      if (typeof globalThis.__invalidateReadCaches === 'function') globalThis.__invalidateReadCaches();

      return reply.send({ success: true, count: updated.length, updated });
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err?.message || 'Failed to save price' });
    }
  });

  // ── 4-Tier Intelligent Cost Suggestion Engine (BILL → STORE → AI → CATEGORY MEDIAN) ──
  const normalizeCostName = (s) =>
    String(s || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  const costStopWords = new Set(['the', 'and', 'with', 'for', 'pcs', 'pc', 'pack', 'box', 'bag', 'btl', 'can', 'new', 'mix', 'item', 'items', 'ml', 'gm', 'kg', 'ltr', 'lt', 'oz']);
  const costTokens = (s) =>
    Array.from(
      new Set(
        normalizeCostName(s)
          .split(' ')
          .filter((t) => t.length >= 3 && !costStopWords.has(t) && !/^\d+$/.test(t))
      )
    );

  const clampMargin = (m) => Math.max(5, Math.min(65, Number(m) || 25));

  fastify.post('/api/products/suggest-costs', { preHandler: managerAuth }, async (request, reply) => {
    try {
      const b = request.body || {};
      const reqIds = Array.isArray(b.productIds)
        ? new Set(b.productIds.map((x) => String(x || '').trim()).filter(Boolean))
        : null;
      const useAi = b.useAi !== false;
      const maxAi = Math.max(0, Math.min(80, Number(b.maxAi ?? 60)));

      const prodRes = await db.execute(`
        SELECT id, name, barcode, category,
               COALESCE(purchasePrice, unitCost, 0) AS cost,
               COALESCE(sellingPrice, 0) AS sell,
               COALESCE(costEstimated, 0) AS costEstimated,
               COALESCE(priceStatus, 'LIVE') AS priceStatus
        FROM Product
      `);
      const all = (prodRes.rows || []).map((r) => ({
        id: String(r.id),
        name: String(r.name || ''),
        barcode: r.barcode ? String(r.barcode).trim() : '',
        category: String(r.category || 'UNCATEGORIZED').toUpperCase(),
        cost: roundBhd3(Number(r.cost || 0)),
        sell: roundBhd3(Number(r.sell || 0)),
        norm: normalizeCostName(r.name),
        tokens: costTokens(r.name)
      }));

      // Real store margin medians from products with valid cost & sell
      const catMargins = {};
      const allMargins = [];
      const pricedSiblings = [];
      for (const p of all) {
        if (p.sell > 0 && p.cost > 0 && p.cost < p.sell * 0.98) {
          const m = ((p.sell - p.cost) / p.sell) * 100;
          if (m >= 3 && m <= 70) {
            allMargins.push(m);
            if (!catMargins[p.category]) catMargins[p.category] = [];
            catMargins[p.category].push(m);
            pricedSiblings.push({ ...p, marginPct: m });
          }
        }
      }
      const calcMedian = (arr, fallback = 25) => {
        if (!arr || arr.length === 0) return fallback;
        const s = [...arr].sort((x, y) => x - y);
        return Number(s[Math.floor(s.length / 2)].toFixed(1));
      };
      const globalMedian = calcMedian(allMargins, 25);
      const categoryMedians = {};
      for (const [c, arr] of Object.entries(catMargins)) {
        if (arr.length >= 2) categoryMedians[c] = calcMedian(arr, globalMedian);
      }

      // Tier 1 indexes: DistributorProduct + GoodsReceiptLine
      const billByProductId = new Map();
      const billByBarcode = new Map();
      const billByName = new Map();
      try {
        const dpRes = await db.execute(`
          SELECT productId, COALESCE(lastUnitCost, avgCostWac, 0) AS cost
          FROM DistributorProduct
          WHERE COALESCE(lastUnitCost, avgCostWac, 0) > 0
          ORDER BY COALESCE(lastBillDate, '') DESC
        `);
        for (const r of dpRes.rows || []) {
          const pid = String(r.productId || '').trim();
          const c = roundBhd3(Number(r.cost || 0));
          if (pid && c > 0 && !billByProductId.has(pid)) {
            billByProductId.set(pid, { cost: c, src: 'Supplier catalog (DistributorProduct)' });
          }
        }
      } catch {}
      try {
        const glRes = await db.execute(`
          SELECT productId, barcode, productName, COALESCE(effectiveUnitCost, unitCost, 0) AS cost
          FROM GoodsReceiptLine
          WHERE COALESCE(effectiveUnitCost, unitCost, 0) > 0
          ORDER BY rowid DESC
          LIMIT 2000
        `);
        for (const r of glRes.rows || []) {
          const c = roundBhd3(Number(r.cost || 0));
          if (c <= 0) continue;
          const pid = String(r.productId || '').trim();
          const bc = String(r.barcode || '').trim();
          const nm = normalizeCostName(r.productName);
          if (pid && !billByProductId.has(pid)) billByProductId.set(pid, { cost: c, src: 'Supplier bill line (GRN)' });
          if (bc && !billByBarcode.has(bc)) billByBarcode.set(bc, { cost: c, src: `Bill barcode ${bc}` });
          if (nm && nm.length >= 4 && !billByName.has(nm)) billByName.set(nm, { cost: c, src: 'Matched bill item name' });
        }
      } catch {}

      const targets = all.filter((p) => {
        if (p.sell <= 0 || p.cost > 0) return false;
        if (reqIds && reqIds.size > 0) return reqIds.has(p.id);
        return true;
      });

      const resolved = new Map();
      const needAi = [];

      for (const p of targets) {
        // Tier 1: Real bill / distributor invoice cost
        const bHit =
          billByProductId.get(p.id) ||
          (p.barcode ? billByBarcode.get(p.barcode) : null) ||
          (p.norm ? billByName.get(p.norm) : null);
        if (bHit && bHit.cost > 0 && bHit.cost < p.sell * 1.25) {
          const marginPct = p.sell > 0 ? Number((((p.sell - bHit.cost) / p.sell) * 100).toFixed(1)) : 0;
          resolved.set(p.id, {
            id: p.id,
            name: p.name,
            barcode: p.barcode,
            category: p.category,
            inferredCategory: null,
            sellBhd: p.sell,
            costBhd: roundBhd3(bHit.cost),
            marginPct,
            markupPct: bHit.cost > 0 ? Number((((p.sell - bHit.cost) / bHit.cost) * 100).toFixed(1)) : 0,
            source: 'BILL',
            confidence: 'HIGH',
            costEstimated: 0,
            reason: bHit.src
          });
          continue;
        }

        // Tier 2: Similar sibling product in this store
        if (p.tokens.length > 0) {
          let best = null;
          let bestScore = 0;
          const pTokSet = new Set(p.tokens);
          for (const sib of pricedSiblings) {
            if (sib.id === p.id || sib.tokens.length === 0) continue;
            let overlap = 0;
            for (const tk of sib.tokens) {
              if (pTokSet.has(tk)) overlap++;
            }
            if (overlap === 0) continue;
            const sameBrand = p.tokens[0] === sib.tokens[0] ? 1 : 0;
            const score = overlap * 2 + (sib.category === p.category ? 0.5 : 0) + sameBrand;
            if ((overlap >= 2 || (sameBrand && p.tokens[0].length >= 5)) && score > bestScore) {
              bestScore = score;
              best = sib;
            }
          }
          if (best && bestScore >= 2.5) {
            const m = clampMargin(best.marginPct);
            const estCost = roundBhd3(p.sell * (1 - m / 100));
            if (estCost > 0 && estCost < p.sell) {
              resolved.set(p.id, {
                id: p.id,
                name: p.name,
                barcode: p.barcode,
                category: p.category,
                inferredCategory: best.category !== 'ESSENTIALS' && best.category !== 'UNCATEGORIZED' ? best.category : null,
                sellBhd: p.sell,
                costBhd: estCost,
                marginPct: Number((((p.sell - estCost) / p.sell) * 100).toFixed(1)),
                markupPct: Number((((p.sell - estCost) / estCost) * 100).toFixed(1)),
                source: 'STORE',
                confidence: 'MEDIUM',
                costEstimated: 1,
                reason: `Similar to ${best.name.slice(0, 28)} (${Math.round(m)}% margin)`
              });
              continue;
            }
          }
        }

        needAi.push(p);
      }

      // Tier 3: Gemini AI batch cost & category intelligence (grounded in store's real medians)
      const apiKey = process.env.GEMINI_API_KEY;
      let aiUsed = false;
      const aiQueue = useAi && apiKey && maxAi > 0 ? needAi.slice(0, maxAi) : [];
      const models = [process.env.GEMINI_OCR_MODEL, 'gemini-3-flash-preview', 'gemini-3.1-flash-lite', 'gemini-flash-latest'].filter(Boolean);

      for (let i = 0; i < aiQueue.length; i += 20) {
        const chunk = aiQueue.slice(i, i + 20);
        const payloadItems = chunk.map((x) => ({
          id: x.id,
          name: x.name,
          barcode: x.barcode && !x.barcode.includes('-') ? x.barcode : '',
          category: x.category,
          sellBhd: x.sell
        }));
        const prompt = [
          'You are a Bahrain cold-store (mini-supermarket) retail pricing & wholesale cost expert.',
          'For each product below, estimate the realistic Bahrain wholesale BUYING COST in BHD (3 decimals) given its selling price (sellBhd),',
          'typical Bahrain cold-store category margin, and the store real median margins below.',
          'If a barcode or name is recognizable (e.g. GCC dairy, beverage, snack, household), identify its real category.',
          'Rules:',
          '- estimatedCostBhd MUST be strictly > 0 and < sellBhd (usually 55% to 86% of sellBhd depending on category).',
          '- Cigarettes/tobacco/recharge cards have lower margin (5-15%); dairy/bread 18-24%; grocery/snacks 25-32%; beverages/household/produce 28-38%.',
          '- Return ONLY a JSON array: [{"id":"...","estimatedCostBhd":0.220,"inferredCategory":"DAIRY","reason":"short <=45 chars"}]',
          `Store real category medians (gross margin %): ${JSON.stringify(categoryMedians)} (global ${globalMedian}%).`,
          `Products: ${JSON.stringify(payloadItems)}`
        ].join('\n');

        let aiRows = null;
        for (const model of models) {
          try {
            const ac = new AbortController();
            const timer = setTimeout(() => ac.abort(), 14000);
            const r = await fetch(
              `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  contents: [{ parts: [{ text: prompt }] }],
                  generationConfig: { response_mime_type: 'application/json', temperature: 0.1 }
                }),
                signal: ac.signal
              }
            );
            clearTimeout(timer);
            if (!r.ok) continue;
            const d = await r.json();
            const rawText = d?.candidates?.[0]?.content?.parts?.[0]?.text || '';
            const parsed = JSON.parse(rawText);
            if (Array.isArray(parsed)) {
              aiRows = parsed;
              aiUsed = true;
              break;
            }
          } catch {}
        }
        if (Array.isArray(aiRows)) {
          const byId = new Map(chunk.map((x) => [x.id, x]));
          for (const row of aiRows) {
            const p = byId.get(String(row?.id || ''));
            if (!p || resolved.has(p.id)) continue;
            const est = roundBhd3(Number(row?.estimatedCostBhd || 0));
            // Safety clamp: reject absurd estimates so Tier 4 median handles them cleanly
            if (!(est > 0 && est >= p.sell * 0.30 && est <= p.sell * 0.97)) continue;
            const inferredCat = row?.inferredCategory ? String(row.inferredCategory).trim().toUpperCase().slice(0, 24) : null;
            resolved.set(p.id, {
              id: p.id,
              name: p.name,
              barcode: p.barcode,
              category: p.category,
              inferredCategory: inferredCat,
              sellBhd: p.sell,
              costBhd: est,
              marginPct: Number((((p.sell - est) / p.sell) * 100).toFixed(1)),
              markupPct: Number((((p.sell - est) / est) * 100).toFixed(1)),
              source: 'AI',
              confidence: 'MEDIUM',
              costEstimated: 1,
              reason: String(row?.reason || 'Bahrain cold-store AI estimate').slice(0, 60)
            });
          }
        }
      }

      // Tier 4: Deterministic store category median fallback
      for (const p of targets) {
        if (resolved.has(p.id)) continue;
        const m = clampMargin(categoryMedians[p.category] ?? globalMedian);
        const estCost = roundBhd3(Math.max(0.005, p.sell * (1 - m / 100)));
        if (estCost >= p.sell) continue;
        resolved.set(p.id, {
          id: p.id,
          name: p.name,
          barcode: p.barcode,
          category: p.category,
          inferredCategory: null,
          sellBhd: p.sell,
          costBhd: estCost,
          marginPct: Number((((p.sell - estCost) / p.sell) * 100).toFixed(1)),
          markupPct: Number((((p.sell - estCost) / estCost) * 100).toFixed(1)),
          source: 'CAT',
          confidence: 'LOW',
          costEstimated: 1,
          reason: `${p.category} store median (${m}% margin)`
        });
      }

      const suggestions = targets.map((p) => resolved.get(p.id)).filter(Boolean);
      const summary = {
        total: suggestions.length,
        bill: suggestions.filter((x) => x.source === 'BILL').length,
        store: suggestions.filter((x) => x.source === 'STORE').length,
        ai: suggestions.filter((x) => x.source === 'AI').length,
        cat: suggestions.filter((x) => x.source === 'CAT').length,
        aiRemaining: Math.max(0, needAi.length - aiQueue.length)
      };

      return reply.send({
        success: true,
        aiEnabled: Boolean(apiKey),
        aiUsed,
        globalMedian,
        categoryMedians,
        summary,
        suggestions
      });
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err?.message || 'Failed to suggest costs' });
    }
  });

  // POST /api/products/apply-suggested-costs — Safe Cost-Only Batch Apply (never touches sellingPrice!)
  fastify.post('/api/products/apply-suggested-costs', { preHandler: managerAuth }, async (request, reply) => {
    try {
      const b = request.body || {};
      const items = Array.isArray(b.items) ? b.items : [];
      const applyCategories = b.applyCategories !== false;
      if (items.length === 0) {
        return reply.status(400).send({ success: false, error: 'No items provided.' });
      }
      const nowIso = new Date().toISOString();
      const changedBy = request.manager?.name || 'OWNER';
      let appliedCount = 0;
      const updated = [];

      for (const it of items) {
        const pid = String(it?.id || '').trim();
        const costBhd = roundBhd3(Number(it?.costBhd || 0));
        if (!pid || costBhd <= 0) continue;

        const prevRes = await db.execute({
          sql: `SELECT id, name, barcode, category, sellingPrice, purchasePrice, unitCost, vatRate, distributorId FROM Product WHERE id = ? LIMIT 1`,
          args: [pid]
        });
        const prev = prevRes.rows?.[0];
        if (!prev) continue;

        const sell = roundBhd3(Number(prev.sellingPrice || 0));
        if (sell > 0 && costBhd >= sell) continue; // safety guard: never invert margin

        const oldCost = roundBhd3(Number(prev.purchasePrice ?? prev.unitCost ?? 0));
        const curCat = String(prev.category || 'UNCATEGORIZED').toUpperCase();
        const nextCat =
          applyCategories &&
          it.inferredCategory &&
          (curCat === 'ESSENTIALS' || curCat === 'UNCATEGORIZED')
            ? String(it.inferredCategory).trim().toUpperCase().slice(0, 24)
            : curCat;
        const costEst = it.costEstimated === 0 || it.source === 'BILL' ? 0 : 1;

        await db.execute({
          sql: `UPDATE Product
                SET purchasePrice = ?,
                    unitCost = ?,
                    costEstimated = ?,
                    category = ?,
                    updatedAt = ?
                WHERE id = ?`,
          args: [costBhd, costBhd, costEst, nextCat, nowIso, pid]
        });

        try {
          await db.orm.ProductPriceHistory.create({
            id: crypto.randomUUID(),
            productId: pid,
            productName: String(prev.name || ''),
            oldPrice: sell,
            newPrice: sell,
            oldCost,
            newCost: costBhd,
            changeReason: `Smart Cost (${it.source || 'EST'})`,
            changedBy,
            createdAt: new Date(),
            tenantId: 'tenant_askar_01'
          });
        } catch {}

        const updatedObj = {
          ...prev,
          purchasePrice: costBhd,
          unitCost: costBhd,
          sellingPrice: sell,
          price: sell,
          costEstimated: costEst,
          category: nextCat,
          updatedAt: nowIso
        };
        updated.push(updatedObj);
        appliedCount++;
        mirrorProductToCloud(updatedObj).catch(() => {});
        broadcastWs({ type: 'CATALOG_UPDATED', payload: updatedObj, timestamp: nowIso });
      }

      try { l1ProductCache?.invalidate?.(); } catch {}
      if (typeof globalThis.__invalidateReadCaches === 'function') globalThis.__invalidateReadCaches();

      return reply.send({ success: true, appliedCount, updatedCount: updated.length });
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err?.message || 'Failed to apply suggested costs' });
    }
  });

  // Persistent Quick Products Configuration
  const QUICK_CONFIG_FILE = path.join(dataDir, 'quick_products_config.json');

  const loadQuickConfig = () => {
    try {
      if (fs.existsSync(QUICK_CONFIG_FILE)) {
        return JSON.parse(fs.readFileSync(QUICK_CONFIG_FILE, 'utf-8'));
      }
    } catch (e) {
      // fallback
    }
    return { overrides: {}, removedIds: [] };
  };

  const saveQuickConfig = (config) => {
    try {
      const tmpFile = `${QUICK_CONFIG_FILE}.tmp.${Date.now()}`;
      fs.writeFileSync(tmpFile, JSON.stringify(config, null, 2), 'utf-8');
      fs.renameSync(tmpFile, QUICK_CONFIG_FILE);
    } catch (e) {
      fastify.log.error('Error saving quick config:', e);
    }
  };

  // 1. Zero-Heap Hardware Photo Upload Endpoint (Feitian F100 PIM) - Hardened against Path Traversal & Shells
  const ALLOWED_PHOTO_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
  fastify.post('/api/products/upload-photo', { preHandler: managerAuth }, async (request, reply) => {
    try {
      if (typeof request.isMultipart === 'function' && !request.isMultipart()) {
        return reply.status(400).send({ error: 'Multipart form-data request with file is required' });
      }
      const data = await request.file();
      if (!data) {
        return reply.status(400).send({ error: 'No file attached' });
      }

      const rawBarcode = (data.fields?.barcode?.value || request.query?.barcode || '').trim();
      const cleanBarcode = rawBarcode.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);

      const productUploadsDir = path.resolve(uploadsStaticDir, 'products');
      if (!fs.existsSync(productUploadsDir)) {
        fs.mkdirSync(productUploadsDir, { recursive: true });
      }

      const rawExt = (path.extname(data.filename) || '.jpg').toLowerCase();
      if (!ALLOWED_PHOTO_EXTS.has(rawExt)) {
        return reply.status(400).send({ error: 'Invalid file type. Only JPG, PNG, and WEBP images are allowed.' });
      }

      const ext = rawExt === '.jpeg' ? '.jpg' : rawExt;
      const fileName = `prod_${cleanBarcode || 'f100'}_${Date.now()}${ext}`;
      const filePath = path.resolve(productUploadsDir, fileName);

      // Verify safe path containment
      if (!filePath.startsWith(productUploadsDir)) {
        return reply.status(403).send({ error: 'Path traversal detected. Upload rejected.' });
      }

      await pipeline(data.file, fs.createWriteStream(filePath));
      const publicUrl = `/uploads/products/${fileName}`;

      if (cleanBarcode) {
        try {
          await db.execute({
            sql: `UPDATE Product SET image_url = ?, updatedAt = CURRENT_TIMESTAMP WHERE barcode = ? OR id = ?`,
            args: [publicUrl, cleanBarcode, cleanBarcode]
          });
        } catch { }
      }

      return { success: true, url: publicUrl, fileName };
    } catch (err) {
      fastify.log.error('Photo upload error:', err);
      return reply.status(500).send({ error: 'Upload failed', message: err.message });
    }
  });

  // 1b. Dual-Asset Photo Upload Endpoint: Master HD JPEG + Micro 80x80 WebP (Offline & R2 Ready)
  fastify.post('/api/products/upload-dual-photo', { preHandler: posOrManagerAuth }, async (request, reply) => {
    try {
      const body = request.body || {};
      const rawBarcode = String(body.barcode || body.id || '').trim();
      const rawId = String(body.id || body.barcode || '').trim();
      const cleanBarcode = rawBarcode.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
      if (!cleanBarcode && !rawId) {
        return reply.status(400).send({ error: 'Valid Barcode, Product ID, or PLU required' });
      }

      const productUploadsDir = path.resolve(uploadsStaticDir, 'products');
      if (!fs.existsSync(productUploadsDir)) {
        fs.mkdirSync(productUploadsDir, { recursive: true });
      }

      const timestamp = Date.now();
      let fullUrl = null;
      let thumbUrl = null;

      // 1. Process Master High-Res JPEG
      if (body.masterBase64) {
        const fullFileName = `prod_${cleanBarcode}_${timestamp}_full.jpg`;
        const fullFilePath = path.resolve(productUploadsDir, fullFileName);
        if (fullFilePath.startsWith(productUploadsDir)) {
          const cleanB64 = body.masterBase64.replace(/^data:image\/[a-zA-Z0-9]+;base64,/, '');
          fs.writeFileSync(fullFilePath, Buffer.from(cleanB64, 'base64'));
          fullUrl = `/uploads/products/${fullFileName}`;
        }
      }

      // 2. Process Micro 80x80 WebP Thumbnail for Sunmi POS
      if (body.thumbBase64) {
        const thumbFileName = `prod_${cleanBarcode}_${timestamp}_thumb.webp`;
        const thumbFilePath = path.resolve(productUploadsDir, thumbFileName);
        if (thumbFilePath.startsWith(productUploadsDir)) {
          const cleanB64 = body.thumbBase64.replace(/^data:image\/[a-zA-Z0-9]+;base64,/, '');
          fs.writeFileSync(thumbFilePath, Buffer.from(cleanB64, 'base64'));
          thumbUrl = `/uploads/products/${thumbFileName}`;
        }
      }

      // 3. Update Local SQLite Database
      const sets = ['updatedAt = CURRENT_TIMESTAMP'];
      const args = [];
      if (fullUrl) { sets.push('image_url = ?'); args.push(fullUrl); }
      if (thumbUrl) { sets.push('image_url_thumb = ?'); args.push(thumbUrl); }
      if (body.source) { sets.push('imageSource = ?'); args.push(String(body.source).trim().toUpperCase().slice(0, 24)); }
      args.push(cleanBarcode, rawId, cleanBarcode);

      await db.execute({
        sql: `UPDATE Product SET ${sets.join(', ')} WHERE barcode = ? OR id = ? OR plu_code = ?`,
        args
      });

      // 4. Background Sync to Cloudflare Edge API (R2) if configured
      const cloudflareEdgeUrl = process.env.CLOUDFLARE_EDGE_URL || 'https://askar-edge-api.layali-askar-pos.workers.dev';
      if (cloudflareEdgeUrl && (body.masterBase64 || body.thumbBase64)) {
        setTimeout(async () => {
          try {
            await fetch(`${cloudflareEdgeUrl}/api/images/upload`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-manager-pin': '1234',
                'x-pos-client': 'store-pos'
              },
              body: JSON.stringify({
                barcode: cleanBarcode,
                masterBase64: body.masterBase64,
                thumbBase64: body.thumbBase64
              }),
              signal: AbortSignal.timeout(5000)
            });
          } catch {}
        }, 100);
      }

      return {
        success: true,
        imageUrl: fullUrl,
        imageUrlThumb: thumbUrl,
        barcode: cleanBarcode
      };
    } catch (err) {
      fastify.log.error('Dual photo upload error:', err);
      return reply.status(500).send({ error: 'Dual upload failed', message: err.message });
    }
  });

  // ── 1c. Multi-Channel SKU Photo Queue & Auto-Fetch Pipeline ─────────────────────────
  const isRealEanUpc = (bc) => /^\d{8,14}$/.test(String(bc || '').trim());
  const isUnsplashUrl = (u) => String(u || '').toLowerCase().includes('unsplash.com');

  const loadRev30dMap = async () => {
    const revMap = new Map();
    const qtyMap = new Map();
    try {
      const revRes = await db.execute(`
        SELECT i.productId,
               COALESCE(SUM(COALESCE(i.total_price, i.priceAtSale * i.quantity)), 0) AS rev30d,
               COALESCE(SUM(i.quantity), 0) AS qty30d
        FROM SaleItem i
        JOIN Sale s ON i.saleId = s.id
        WHERE datetime(s.createdAt) >= datetime('now', '-30 days')
        GROUP BY i.productId
      `);
      for (const r of revRes.rows || []) {
        const pid = String(r.productId || '');
        if (!pid) continue;
        revMap.set(pid, roundBhd3(Number(r.rev30d || 0)));
        qtyMap.set(pid, roundBhd3(Number(r.qty30d || 0)));
      }
    } catch {}
    return { revMap, qtyMap };
  };

  fastify.get('/api/products/photo-queue', async (request, reply) => {
    try {
      const includeUnsplash = String(request.query?.includeUnsplash || '') === '1';
      const { revMap, qtyMap } = await loadRev30dMap();
      const res = await db.execute(`
        SELECT id, name, barcode, category, image_url, image_url_thumb, imageSource, photoLookupTriedAt,
               COALESCE(stockQuantity, 0) AS stockQuantity,
               COALESCE(stockCountStatus, 'COUNTED') AS stockCountStatus,
               COALESCE(sellingPrice, 0) AS sellingPrice
        FROM Product
      `);
      const all = (res.rows || []).map((r) => {
        const img = String(r.image_url || '').trim();
        const hasPhoto = img.length > 5;
        const unsplash = hasPhoto && isUnsplashUrl(img);
        const realBarcode = isRealEanUpc(r.barcode);
        return {
          id: String(r.id),
          name: String(r.name || ''),
          barcode: r.barcode ? String(r.barcode).trim() : '',
          category: String(r.category || ''),
          image_url: img || null,
          image_url_thumb: r.image_url_thumb || null,
          imageSource: r.imageSource || (unsplash ? 'UNSPLASH' : null),
          photoLookupTriedAt: r.photoLookupTriedAt || null,
          stockQuantity: roundBhd3(Number(r.stockQuantity || 0)),
          stockCountStatus: String(r.stockCountStatus || 'COUNTED'),
          sellingPrice: roundBhd3(Number(r.sellingPrice || 0)),
          hasPhoto,
          isUnsplash: unsplash,
          isRealBarcode: realBarcode,
          rev30d: revMap.get(String(r.id)) || 0,
          qty30d: qtyMap.get(String(r.id)) || 0
        };
      });

      const missing = all.filter((x) => !x.hasPhoto);
      const counts = {
        total: all.length,
        withPhoto: all.length - missing.length,
        missing: missing.length,
        missingBarcode: missing.filter((x) => x.isRealBarcode).length,
        missingLocal: missing.filter((x) => !x.isRealBarcode).length,
        untriedBarcode: missing.filter((x) => x.isRealBarcode && !x.photoLookupTriedAt).length,
        autoFilled: all.filter((x) => x.imageSource === 'AUTO_API').length,
        unsplash: all.filter((x) => x.isUnsplash).length
      };

      const queue = all
        .filter((x) => !x.hasPhoto || (includeUnsplash && x.isUnsplash))
        .sort((a, b) => {
          if (b.rev30d !== a.rev30d) return b.rev30d - a.rev30d;
          if (a.isRealBarcode !== b.isRealBarcode) return a.isRealBarcode ? -1 : 1;
          return a.name.localeCompare(b.name);
        });

      return reply.send({ success: true, counts, items: queue });
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err?.message || 'Failed to load photo queue' });
    }
  });

  const OPEN_FACTS_HOSTS = [
    'https://world.openfoodfacts.org',
    'https://world.openproductsfacts.org',
    'https://world.openbeautyfacts.org'
  ];

  const fetchOpenFactsProduct = async (barcode) => {
    for (const host of OPEN_FACTS_HOSTS) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 4500);
      try {
        const r = await fetch(
          `${host}/api/v2/product/${encodeURIComponent(barcode)}.json?fields=image_front_url,image_front_small_url,image_front_thumb_url,image_url,product_name_ar,categories_tags`,
          { signal: ac.signal, headers: { 'User-Agent': 'AskarColdStorePOS/1.0 (Bahrain)' } }
        );
        clearTimeout(timer);
        if (!r.ok) continue;
        const d = await r.json();
        const p = d?.product;
        if (d?.status !== 1 || !p) continue;
        const fullUrl = p.image_front_small_url || p.image_front_url || p.image_url || '';
        const thumbUrl = p.image_front_thumb_url || p.image_front_small_url || fullUrl;
        if (!fullUrl || !/^https?:\/\//i.test(fullUrl)) continue;
        const rawCat = Array.isArray(p.categories_tags) && p.categories_tags[0]
          ? String(p.categories_tags[0]).replace(/^[a-z]{2}:/, '').replace(/-/g, ' ').toUpperCase().slice(0, 24)
          : null;
        return {
          fullUrl,
          thumbUrl,
          arabicName: p.product_name_ar ? String(p.product_name_ar).trim() : null,
          category: rawCat,
          sourceHost: host.replace('https://world.', '')
        };
      } catch {
        clearTimeout(timer);
      }
    }
    return null;
  };

  const downloadImageToDisk = async (url, targetPath) => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 6000);
    try {
      const r = await fetch(url, { signal: ac.signal, headers: { 'User-Agent': 'AskarColdStorePOS/1.0 (Bahrain)' } });
      clearTimeout(timer);
      if (!r.ok) return false;
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length < 400 || buf.length > 4 * 1024 * 1024) return false;
      fs.writeFileSync(targetPath, buf);
      return true;
    } catch {
      clearTimeout(timer);
      return false;
    }
  };

  fastify.post('/api/products/auto-fetch-photos', { preHandler: managerAuth }, async (request, reply) => {
    try {
      const b = request.body || {};
      const batchSize = Math.max(1, Math.min(40, Number(b.batchSize ?? 25)));
      const retryMissed = Boolean(b.retryMissed);
      const { revMap } = await loadRev30dMap();

      const res = await db.execute(`
        SELECT id, name, barcode, category, name_ar, image_url, photoLookupTriedAt
        FROM Product
        WHERE (image_url IS NULL OR TRIM(image_url) = '')
      `);
      const candidates = (res.rows || [])
        .map((r) => ({
          id: String(r.id),
          name: String(r.name || ''),
          barcode: String(r.barcode || '').trim(),
          category: r.category ? String(r.category).trim() : '',
          name_ar: r.name_ar ? String(r.name_ar).trim() : '',
          tried: Boolean(r.photoLookupTriedAt),
          rev30d: revMap.get(String(r.id)) || 0
        }))
        .filter((x) => isRealEanUpc(x.barcode) && (retryMissed || !x.tried))
        .sort((a, b2) => b2.rev30d - a.rev30d);

      const batch = candidates.slice(0, batchSize);
      const productUploadsDir = path.resolve(uploadsStaticDir, 'products');
      if (!fs.existsSync(productUploadsDir)) {
        fs.mkdirSync(productUploadsDir, { recursive: true });
      }

      let filled = 0;
      let missed = 0;
      const sampleFilled = [];
      const nowIso = new Date().toISOString();

      const processOne = async (item) => {
        const hit = await fetchOpenFactsProduct(item.barcode);
        if (!hit) {
          await db.execute({
            sql: `UPDATE Product SET photoLookupTriedAt = ? WHERE id = ?`,
            args: [nowIso, item.id]
          });
          missed++;
          return;
        }
        const safeBc = item.barcode.replace(/[^a-zA-Z0-9_-]/g, '');
        const ext = /\.webp(\?|$)/i.test(hit.fullUrl) ? '.webp' : /\.png(\?|$)/i.test(hit.fullUrl) ? '.png' : '.jpg';
        const fullName = `prod_${safeBc}_auto${ext}`;
        const fullPath = path.resolve(productUploadsDir, fullName);
        if (!fullPath.startsWith(productUploadsDir)) {
          missed++;
          return;
        }
        const okFull = await downloadImageToDisk(hit.fullUrl, fullPath);
        if (!okFull) {
          await db.execute({
            sql: `UPDATE Product SET photoLookupTriedAt = ? WHERE id = ?`,
            args: [nowIso, item.id]
          });
          missed++;
          return;
        }
        const thumbExt = /\.webp(\?|$)/i.test(hit.thumbUrl) ? '.webp' : /\.png(\?|$)/i.test(hit.thumbUrl) ? '.png' : '.jpg';
        const thumbName = `prod_${safeBc}_auto_thumb${thumbExt}`;
        const thumbPath = path.resolve(productUploadsDir, thumbName);
        let thumbPublic = `/uploads/products/${fullName}`;
        if (hit.thumbUrl !== hit.fullUrl && thumbPath.startsWith(productUploadsDir)) {
          const okThumb = await downloadImageToDisk(hit.thumbUrl, thumbPath);
          if (okThumb) thumbPublic = `/uploads/products/${thumbName}`;
        }
        const fullPublic = `/uploads/products/${fullName}`;

        await db.execute({
          sql: `UPDATE Product
                SET image_url = ?,
                    image_url_thumb = ?,
                    imageSource = 'AUTO_API',
                    photoLookupTriedAt = ?,
                    name_ar = COALESCE(NULLIF(TRIM(name_ar), ''), ?),
                    updatedAt = ?
                WHERE id = ?`,
          args: [fullPublic, thumbPublic, nowIso, hit.arabicName || null, nowIso, item.id]
        });
        filled++;
        if (sampleFilled.length < 10) {
          sampleFilled.push({ id: item.id, name: item.name, barcode: item.barcode, url: fullPublic, source: hit.sourceHost });
        }
      };

      // Concurrency pool of 5 to be fast yet polite to OpenFoodFacts APIs
      const concurrency = 5;
      for (let i = 0; i < batch.length; i += concurrency) {
        await Promise.all(batch.slice(i, i + concurrency).map(processOne));
      }

      if (filled > 0) {
        try { l1ProductCache?.invalidate?.(); } catch {}
        if (typeof globalThis.__invalidateReadCaches === 'function') globalThis.__invalidateReadCaches();
        broadcastWs({ type: 'CATALOG_UPDATED', timestamp: nowIso });
      }

      return reply.send({
        success: true,
        checked: batch.length,
        filled,
        missed,
        remaining: Math.max(0, candidates.length - batch.length),
        sampleFilled
      });
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err?.message || 'Auto-fetch failed' });
    }
  });

  // 2. Catalog listing routes (supports optional ?since=<epochMs|iso> lightweight delta)
  let catalogVersionTs = Date.now();
  const bumpCatalogVersion = () => { catalogVersionTs = Date.now(); };
  if (typeof globalThis.__registerReadCacheInvalidator === 'function') {
    globalThis.__registerReadCacheInvalidator(bumpCatalogVersion);
  }
  fastify.get('/api/products', async (request) => {
    const rawSince = request.query?.since;
    if (rawSince !== undefined && rawSince !== '') {
      const sinceNum = Number(rawSince);
      const sinceMs = Number.isFinite(sinceNum) && sinceNum > 0 ? sinceNum : Date.parse(String(rawSince));
      if (Number.isFinite(sinceMs) && sinceMs >= catalogVersionTs) {
        return { unchanged: true, catalogVersion: catalogVersionTs, products: [] };
      }
    }
    const [products, distributors] = await Promise.all([
      db.orm.Product.all(),
      db.orm.Distributor.all()
    ]);
    const distMap = new Map(distributors.map(d => [d.id, d]));
    const mapped = products.map(p => ({
      ...p,
      distributor: p.distributorId ? distMap.get(p.distributorId) || null : null
    }));
    if (rawSince !== undefined && rawSince !== '') {
      return { unchanged: false, catalogVersion: catalogVersionTs, products: mapped };
    }
    return mapped;
  });

  // 3. Quick Products Grid - 100% Explicit Choice (Zero Auto-Fill)
  fastify.get('/api/quick-products', async () => {
    try {
      const allProducts = await db.orm.Product.all();
      const config = loadQuickConfig();
      const removedSet = new Set((config.removedIds || []).map(String));
      const overrides = config.overrides || {};

      const productMap = new Map();
      allProducts.forEach(p => {
        if (p.id) productMap.set(String(p.id), p);
        if (p.barcode) productMap.set(String(p.barcode), p);
      });

      const explicitQuickProducts = [];
      const seenIds = new Set();

      for (const [key, override] of Object.entries(overrides)) {
        if (override && override.isQuickProduct === true && !removedSet.has(String(key))) {
          const prod = productMap.get(String(key));
          if (prod && !seenIds.has(String(prod.id))) {
            seenIds.add(String(prod.id));
            explicitQuickProducts.push({
              ...prod,
              category: override.category || prod.category || 'ESSENTIALS',
              quickColor: override.quickColor || null,
              isQuickProduct: true,
            });
          }
        }
      }

      return explicitQuickProducts;
    } catch (err) {
      fastify.log.error(err);
      return [];
    }
  });

  fastify.post('/api/quick-products/update', async (request, reply) => {
    const auth = await isPosOrStaffAuthorized(request);
    if (!auth.authorized) {
      return reply.status(401).send({ error: 'Manager or POS terminal authorization required to modify quick products' });
    }
    const { id, barcode, category, quickColor, isQuickProduct } = request.body || {};
    if (!id && !barcode) {
      return reply.status(400).send({ error: 'Missing product id or barcode' });
    }
    const config = loadQuickConfig();
    const targetId = String(id || barcode);
    config.overrides = config.overrides || {};
    config.removedIds = config.removedIds || [];

    if (isQuickProduct === false) {
      config.overrides[targetId] = { ...config.overrides[targetId], isQuickProduct: false };
      if (!config.removedIds.includes(targetId)) config.removedIds.push(targetId);
      if (id && !config.removedIds.includes(String(id))) config.removedIds.push(String(id));
      if (barcode && !config.removedIds.includes(String(barcode))) config.removedIds.push(String(barcode));
    } else {
      config.removedIds = config.removedIds.filter((item) => item !== targetId && item !== String(id) && (!barcode || item !== String(barcode)));
      config.overrides[targetId] = {
        ...config.overrides[targetId],
        isQuickProduct: true,
        category: category || config.overrides[targetId]?.category || 'ESSENTIALS',
        quickColor: quickColor !== undefined ? quickColor : config.overrides[targetId]?.quickColor
      };
      if (id && barcode) {
        config.overrides[String(barcode)] = { ...config.overrides[targetId] };
      }
    }
    saveQuickConfig(config);

    // Non-blocking mirror to Cloudflare Edge API with POS auth key
    try {
      fetch('https://askar-edge-api.layali-askar-pos.workers.dev/api/quick-products/update', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-pos-key': process.env.POS_AUTH_SECRET || process.env.DEV_SECRET || ''
        },
        body: JSON.stringify({ id, barcode, category, quickColor, isQuickProduct })
      }).catch(() => { });
    } catch { }

    return { success: true, message: 'Quick product updated successfully', config: config.overrides[targetId] };
  });

  fastify.post('/api/quick-products/swap', async (request, reply) => {
    const auth = await isManagerAuthorized(request);
    if (!auth.authorized) {
      return reply.status(401).send({ error: 'Manager authorization required to swap quick products' });
    }
    const { oldId, newId, category, quickColor } = request.body || {};
    if (!oldId || !newId) {
      return reply.status(400).send({ error: 'Missing oldId or newId' });
    }
    const config = loadQuickConfig();
    config.overrides = config.overrides || {};
    config.removedIds = config.removedIds || [];

    const oldKey = String(oldId);
    config.overrides[oldKey] = { ...config.overrides[oldKey], isQuickProduct: false };
    if (!config.removedIds.includes(oldKey)) config.removedIds.push(oldKey);

    const newKey = String(newId);
    config.removedIds = config.removedIds.filter((item) => item !== newKey);
    config.overrides[newKey] = {
      isQuickProduct: true,
      category: category || config.overrides[oldKey]?.category || 'ESSENTIALS',
      quickColor: quickColor || config.overrides[oldKey]?.quickColor || null
    };

    saveQuickConfig(config);

    // Non-blocking mirror to Cloudflare Edge API with POS auth key
    try {
      fetch('https://askar-edge-api.layali-askar-pos.workers.dev/api/quick-products/swap', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-pos-key': process.env.POS_AUTH_SECRET || process.env.DEV_SECRET || ''
        },
        body: JSON.stringify({ oldId, newId, category, quickColor })
      }).catch(() => { });
    } catch { }

    return { success: true, message: `Swapped ${oldId} with ${newId}` };
  });

  fastify.post('/api/quick-products/remove', async (request, reply) => {
    const auth = await isManagerAuthorized(request);
    if (!auth.authorized) {
      return reply.status(401).send({ error: 'Manager authorization required to remove quick products' });
    }
    const { id, barcode } = request.body || {};
    const targetId = String(id || barcode || '');
    if (!targetId) {
      return reply.status(400).send({ error: 'Missing id or barcode' });
    }
    const config = loadQuickConfig();
    config.overrides = config.overrides || {};
    config.removedIds = config.removedIds || [];

    config.overrides[targetId] = { ...config.overrides[targetId], isQuickProduct: false };
    if (!config.removedIds.includes(targetId)) config.removedIds.push(targetId);
    if (id && !config.removedIds.includes(String(id))) config.removedIds.push(String(id));
    if (barcode && !config.removedIds.includes(String(barcode))) config.removedIds.push(String(barcode));

    saveQuickConfig(config);

    // Non-blocking mirror to Cloudflare Edge API with POS auth key
    try {
      fetch('https://askar-edge-api.layali-askar-pos.workers.dev/api/quick-products/remove', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-pos-key': process.env.POS_AUTH_SECRET || process.env.DEV_SECRET || ''
        },
        body: JSON.stringify({ id, barcode })
      }).catch(() => { });
    } catch { }

    return { success: true, message: `Removed ${targetId} from quick products` };
  });

  const DEFAULT_QUICK_CATEGORIES = [
    { id: 'ALL', label: 'All Items', color: 'slate' },
    { id: 'PRODUCE', label: 'Produce 🥦', color: 'emerald' },
    { id: 'BAKERY', label: 'Bakery 🥖', color: 'amber' },
    { id: 'DAIRY', label: 'Dairy 🥛', color: 'sky' },
    { id: 'MEAT', label: 'Meat / Deli 🥩', color: 'rose' },
    { id: 'ESSENTIALS', label: 'Essentials ⚡', color: 'slate' }
  ];

  fastify.get('/api/quick-categories', async () => {
    const config = loadQuickConfig();
    return {
      success: true,
      categories: config.categories && Array.isArray(config.categories) && config.categories.length > 0
        ? config.categories
        : DEFAULT_QUICK_CATEGORIES
    };
  });

  fastify.post('/api/quick-categories', async (request, reply) => {
    const { categories } = request.body || {};
    if (!categories || !Array.isArray(categories)) {
      return reply.status(400).send({ error: 'Categories array is required' });
    }
    const config = loadQuickConfig();
    config.categories = categories;
    saveQuickConfig(config);
    return { success: true, message: 'Quick categories updated successfully', categories };
  });

  // 4. Product Search & Barcode Lookup (High-Speed Parameterized SQL with Limit)
  fastify.get('/api/products/search', async (request) => {
    const { distributorId, q = '' } = request.query || {};
    const query = q.toLowerCase().trim();
    const searchPattern = `%${query}%`;

    let sql = `
      SELECT p.*, d.name as distributorName, d.contactEmail as distributorEmail, d.whatsappNumber as distributorPhone
      FROM Product p
      LEFT JOIN Distributor d ON p.distributorId = d.id
    `;
    const args = [];
    const conditions = [];

    if (distributorId) {
      conditions.push(`p.distributorId = ?`);
      args.push(distributorId);
    }

    if (query) {
      conditions.push(`(LOWER(p.name) LIKE ? OR LOWER(p.id) LIKE ? OR LOWER(p.barcode) LIKE ?)`);
      args.push(searchPattern, searchPattern, searchPattern);
    }

    if (conditions.length > 0) {
      sql += ` WHERE ${conditions.join(' AND ')}`;
    }

    sql += ` ORDER BY p.name ASC LIMIT 50`;

    const res = await db.execute({ sql, args });

    return (res.rows || []).map((p) => ({
      ...p,
      unitCost: Number(p.purchasePrice || p.unitCost || 1.0),
      distributor: p.distributorId ? {
        id: p.distributorId,
        name: p.distributorName || p.supplierName || 'Distributor',
        contactEmail: p.distributorEmail || p.supplierEmail || null,
        whatsappNumber: p.distributorPhone || null
      } : null
    }));
  });

  fastify.get('/api/products/barcode/:barcode', async (request, reply) => {
    const { barcode } = request.params;
    const clean = String(barcode || '').trim().toLowerCase();
    if (!clean) return reply.status(400).send({ error: 'Barcode is required' });

    // 0. L1 RAM Product Cache Fast Path (< 0.1ms lookup)
    const cached = l1ProductCache.lookup(clean);
    if (cached) {
      return cached;
    }

    const prodRes = await db.execute({
      sql: `SELECT * FROM Product WHERE LOWER(barcode) = ? OR LOWER(id) = ? LIMIT 1`,
      args: [clean, clean]
    });
    let found = prodRes.rows?.[0];
    let aliasMeta = null;

    // Fallback: Universal GCC/UPC/ITF-14/GS1-128/2D QR + ProductBarcodeAlias lookup!
    if (!found) {
      const parsed = parseUniversalBarcode(barcode);
      const candidates = parsed?.candidates || [String(barcode || '').trim()];
      for (const cand of candidates) {
        const cLow = String(cand || '').trim().toLowerCase();
        if (!cLow) continue;
        const aRes = await db.execute({
          sql: `SELECT a.multiplier AS _aliasMultiplier, a.label AS _aliasLabel, p.*
                FROM ProductBarcodeAlias a
                JOIN Product p ON p.id = a.productId
                WHERE LOWER(a.barcode) = ? LIMIT 1`,
          args: [cLow]
        }).catch(() => ({ rows: [] }));
        if (aRes.rows?.length) {
          found = aRes.rows[0];
          aliasMeta = {
            multiplier: Number(parsed.cartonCount || found._aliasMultiplier || 1),
            packLabel: String(found._aliasLabel || 'CARTON'),
            viaAlias: true,
            barcodeMeta: parsed
          };
          break;
        }
        const p2Res = await db.execute({
          sql: `SELECT * FROM Product WHERE LOWER(barcode) = ? LIMIT 1`,
          args: [cLow]
        }).catch(() => ({ rows: [] }));
        if (p2Res.rows?.length) {
          found = p2Res.rows[0];
          aliasMeta = {
            multiplier: Number(parsed.cartonCount || 1),
            packLabel: parsed.isCarton ? 'CARTON' : parsed.isVariableWeight ? 'SCALE' : 'UNIT',
            viaAlias: false,
            barcodeMeta: parsed
          };
          break;
        }
      }
    }

    if (!found) return reply.status(404).send({ error: 'Product not found', barcodeMeta: parseUniversalBarcode(barcode) });
    if (aliasMeta) {
      return reply.send({ ...found, ...aliasMeta });
    }

    let dist = null;
    if (found.distributorId) {
      const distRes = await db.execute({
        sql: `SELECT * FROM Distributor WHERE id = ? LIMIT 1`,
        args: [found.distributorId]
      });
      dist = distRes.rows?.[0] || null;
    }
    const fullProd = { ...found, distributor: dist };
    l1ProductCache.set(fullProd);
    return fullProd;
  });

  let isBulkUpsertLocked = false;

  // 5. Bulk CSV Upsert (Protected by managerAuth & Concurrency Mutex)
  fastify.post('/api/products/bulk-upsert', { preHandler: managerAuth }, async (request, reply) => {
    if (isBulkUpsertLocked) {
      return reply.status(409).send({ success: false, error: 'A bulk product import is already in progress. Please wait.' });
    }
    isBulkUpsertLocked = true;

    try {
      const { products } = request.body || {};
      if (!Array.isArray(products) || products.length === 0) {
        return reply.status(400).send({ error: 'No products provided' });
      }

      const allDistributors = await db.orm.Distributor.all();
      const distByName = new Map(allDistributors.map(d => [d.name.toLowerCase().trim(), d]));
      const defaultDist = allDistributors[0]?.id || 'dist_local';

      let createdCount = 0;
      let updatedCount = 0;

      await db.transaction(async (tx) => {
        for (const p of products) {
          const pid = String(p.id || p.barcode || crypto.randomUUID()).trim();
          const existing = await tx.orm.Product.where({ id: pid }).all().first();

          let distId = p.distributorId;
          if (!distId && p.supplierName) {
            const matched = distByName.get(String(p.supplierName).toLowerCase().trim());
            if (matched) distId = matched.id;
          }
          if (!distId) distId = defaultDist;

          const cost = Number(p.purchasePrice || p.costPrice || p.unitCost || 0);
          const sell = Number(p.sellingPrice || p.price || 0);
          const finalVat = p.vatRate !== undefined ? Number(p.vatRate) : 10.0;
          const finalTax = p.taxRate !== undefined ? Number(p.taxRate) : finalVat / 100.0;

          const prodRecord = {
            name: p.name || 'Unnamed Product',
            purchasePrice: cost,
            unitCost: cost,
            sellingPrice: sell,
            stockQuantity: Number(p.stockQuantity ?? 0),
            category: p.category ? String(p.category).toUpperCase() : (existing?.category || 'GROCERY'),
            minThreshold: Number(p.minThreshold ?? 20),
            maxThreshold: Number(p.maxThreshold ?? 100),
            distributorId: distId,
            supplierName: p.supplierName || 'Local Distributor',
            supplierEmail: p.supplierEmail || 'supplier@askar.bh',
            barcode: p.barcode ? String(p.barcode).trim() : null,
            vatRate: finalVat,
            taxRate: finalTax,
            is_weighed_item: (p.is_weighed_item === true || p.is_weighed_item === 1 || p.is_weighed_item === 'true') ? 1 : 0,
            tenantId: p.tenantId || 'tenant_askar_01',
            updatedAt: new Date()
          };

          if (existing) {
            const beforeQty = Number(existing.stockQuantity || 0);
            const afterQty = Number(prodRecord.stockQuantity || 0);
            await tx.orm.Product.where({ id: pid }).update(prodRecord);
            if (Math.abs(afterQty - beforeQty) > 0.0001) {
              await recordStockMovement(tx, {
                tenantId: prodRecord.tenantId,
                productId: pid,
                deltaQty: Number((afterQty - beforeQty).toFixed(3)),
                balanceBefore: beforeQty,
                balanceAfter: afterQty,
                reasonCode: 'ADJUSTMENT',
                refType: 'BULK_UPSERT',
                actorId: 'Manager'
              });
            }
            updatedCount++;
          } else {
            await tx.orm.Product.create({ id: pid, ...prodRecord });
            if (Number(prodRecord.stockQuantity || 0) !== 0) {
              await recordStockMovement(tx, {
                tenantId: prodRecord.tenantId,
                productId: pid,
                deltaQty: Number(prodRecord.stockQuantity || 0),
                balanceBefore: 0,
                balanceAfter: Number(prodRecord.stockQuantity || 0),
                reasonCode: 'RECEIVE',
                refType: 'BULK_UPSERT',
                actorId: 'Manager'
              });
            }
            createdCount++;
          }
        }
      });

      return { success: true, createdCount, updatedCount, total: products.length };
    } finally {
      isBulkUpsertLocked = false;
    }
  });

  // 6. Feitian F100 PIM Native Push Sync Endpoint (Secured with Manager Auth & Path Traversal Guards)
  fastify.post('/api/sync/pim-push', { preHandler: managerAuth }, async (request, reply) => {
    const { batch } = request.body || {};
    if (!Array.isArray(batch) || batch.length === 0) {
      return reply.status(400).send({ error: 'No batch items provided' });
    }

    const allDistributors = await db.orm.Distributor.all();
    const distByName = new Map(allDistributors.map(d => [d.name.toLowerCase().trim(), d]));
    const defaultDist = allDistributors[0]?.id || 'dist_local';

    // Ensure public uploads directory exists for photos
    const uploadsDir = path.resolve(dataDir, 'public', 'uploads', 'products');
    if (!fs.existsSync(uploadsDir)) {
      fs.mkdirSync(uploadsDir, { recursive: true });
    }

    const syncedLocalIds = [];
    let processedCount = 0;

    try {
      await db.transaction(async (tx) => {
        for (const item of batch) {
          const localId = item.local_id || item.id;
          const cleanBarcode = item.barcode ? String(item.barcode).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) : '';
          const data = item.data || item;
          const rawImage = item.image || data.image;

          let imagePath = null;
          if (rawImage && typeof rawImage === 'string') {
            if (rawImage.startsWith('/uploads/') || rawImage.startsWith('http://') || rawImage.startsWith('https://')) {
              imagePath = rawImage;
            } else if (rawImage.startsWith('data:image/')) {
              try {
                const matches = rawImage.match(/^data:image\/([a-zA-Z0-9]+);base64,(.+)$/);
                if (matches) {
                  const rawMime = matches[1].toLowerCase();
                  const allowedMimes = ['jpg', 'jpeg', 'png', 'webp'];
                  if (allowedMimes.includes(rawMime)) {
                    const ext = rawMime === 'jpeg' ? 'jpg' : rawMime;
                    const fileName = `f100_${cleanBarcode || Date.now()}_${Math.random().toString(36).substring(2, 6)}.${ext}`;
                    const filePath = path.resolve(uploadsDir, fileName);
                    if (filePath.startsWith(uploadsDir)) {
                      fs.writeFileSync(filePath, Buffer.from(matches[2], 'base64'));
                      imagePath = `/uploads/products/${fileName}`;
                    }
                  }
                }
              } catch (imgErr) {
                fastify.log.warn('Could not save F100 product image:', imgErr);
              }
            }
          }

          // Find existing product by barcode first, then by ID
          let existing = null;
          if (cleanBarcode) {
            existing = await tx.orm.Product.where({ barcode: cleanBarcode }).all().first();
          }
          if (!existing && data.id) {
            existing = await tx.orm.Product.where({ id: data.id }).all().first();
          }

          // Resolve distributor
          let distId = data.distributorId;
          if (!distId && data.supplierName) {
            const matched = distByName.get(String(data.supplierName).toLowerCase().trim());
            if (matched) distId = matched.id;
          }
          if (!distId) distId = defaultDist;

          const costVal = Number(data.purchasePrice ?? data.unitCost ?? 0);
          const sellVal = Number(data.sellingPrice ?? data.price ?? (costVal > 0 ? Number((costVal * 1.3).toFixed(3)) : 1.0));
          const intakeQty = Number(data.intakeQty ?? 1);
          const stockMode = data.stockMode || 'ADD'; // ADD = additive, SET = cycle count override

          const finalVatRate = data.vatRate !== undefined ? Number(data.vatRate) : 10.0;
          const finalTaxRate = finalVatRate / 100.0;

          const isWeighedVal = (data.is_weighed_item === true || data.is_weighed_item === 1 || data.is_weighed_item === 'true') ? 1 : 0;

          if (existing) {
            // Calculate updated stock based on intake mode
            const currentStock = Number(existing.stockQuantity) || 0;
            const updatedStock = stockMode === 'ADD' ? currentStock + intakeQty : intakeQty;

            const updateRecord = {
              name: data.name?.trim() || existing.name,
              purchasePrice: costVal > 0 ? costVal : existing.purchasePrice,
              unitCost: costVal > 0 ? costVal : existing.unitCost,
              sellingPrice: sellVal > 0 ? sellVal : existing.sellingPrice,
              stockQuantity: updatedStock,
              category: data.category ? String(data.category).toUpperCase() : (existing.category || 'GROCERY'),
              minThreshold: Number(data.minThreshold ?? existing.minThreshold ?? 20),
              maxThreshold: Number(data.maxThreshold ?? existing.maxThreshold ?? 100),
              distributorId: distId,
              supplierName: data.supplierName || existing.supplierName || 'Local Distributor',
              supplierEmail: data.supplierEmail || existing.supplierEmail || 'supplier@askar.bh',
              vatRate: finalVatRate,
              taxRate: finalTaxRate,
              is_weighed_item: isWeighedVal,
              updatedAt: new Date()
            };
            if (imagePath) updateRecord.image_url = imagePath;

            await tx.orm.Product.where({ id: existing.id }).update(updateRecord);

            // Log immutable StockMovement inside transaction
            if (Math.abs(updatedStock - currentStock) > 0.0001) {
              await recordStockMovement(tx, {
                tenantId: existing.tenantId || 'tenant_askar_01',
                productId: existing.id,
                deltaQty: Number((updatedStock - currentStock).toFixed(3)),
                balanceBefore: currentStock,
                balanceAfter: updatedStock,
                reasonCode: 'RECEIVE',
                refType: 'PIM_PUSH',
                actorId: data.changedBy || 'F100 Warehouse Staff'
              });
            }

            // Mirror to Turso if active
            try {
              await db.execute({
                sql: `UPDATE Product SET name = ?, purchasePrice = ?, unitCost = ?, sellingPrice = ?, stockQuantity = ?, minThreshold = ?, maxThreshold = ?, supplierName = ?, supplierEmail = ?, distributorId = ?, vatRate = ?, taxRate = ?, is_weighed_item = ?, updatedAt = ? WHERE id = ?`,
                args: [
                  updateRecord.name,
                  updateRecord.purchasePrice,
                  updateRecord.unitCost,
                  updateRecord.sellingPrice,
                  updateRecord.stockQuantity,
                  updateRecord.minThreshold,
                  updateRecord.maxThreshold,
                  updateRecord.supplierName,
                  updateRecord.supplierEmail,
                  updateRecord.distributorId,
                  updateRecord.vatRate,
                  updateRecord.taxRate,
                  isWeighedVal,
                  updateRecord.updatedAt.toISOString(),
                  existing.id
                ]
              });
            } catch { }

          } else {
            // Brand New Product Creation
            const newId = data.id || `f100_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
            const initialStock = stockMode === 'ADD' ? intakeQty : intakeQty;

            const createRecord = {
              id: newId,
              name: data.name?.trim() || `Item ${cleanBarcode || 'Bulk'}`,
              purchasePrice: costVal,
              unitCost: costVal,
              sellingPrice: sellVal,
              stockQuantity: initialStock,
              category: data.category ? String(data.category).toUpperCase() : 'GROCERY',
              minThreshold: Number(data.minThreshold ?? 20),
              maxThreshold: Number(data.maxThreshold ?? 100),
              distributorId: distId,
              supplierName: data.supplierName || 'Local Distributor',
              supplierEmail: data.supplierEmail || 'supplier@askar.bh',
              barcode: cleanBarcode || null,
              vatRate: finalVatRate,
              taxRate: finalTaxRate,
              is_weighed_item: isWeighedVal,
              tenantId: 'tenant_askar_01',
              updatedAt: new Date()
            };
            if (imagePath) createRecord.image_url = imagePath;

            await tx.orm.Product.create(createRecord);

            // Save quick product override only if explicitly requested
            if (data.isQuickProduct === true) {
              try {
                const config = loadQuickConfig();
                config.overrides = config.overrides || {};
                config.overrides[newId] = {
                  isQuickProduct: true,
                  category: String(data.category || 'ESSENTIALS').toUpperCase(),
                  quickColor: data.quickColor || null
                };
                saveQuickConfig(config);
              } catch { }
            }

            // Initial Stock Movement inside transaction
            if (Number(initialStock || 0) !== 0) {
              await recordStockMovement(tx, {
                tenantId: createRecord.tenantId,
                productId: newId,
                deltaQty: Number(initialStock || 0),
                balanceBefore: 0,
                balanceAfter: Number(initialStock || 0),
                reasonCode: 'RECEIVE',
                refType: 'PIM_PUSH',
                actorId: data.changedBy || 'F100 Warehouse Staff'
              });
            }

            // Initial Price History
            try {
              await db.orm.ProductPriceHistory.create({
                id: crypto.randomUUID(),
                productId: newId,
                productName: createRecord.name,
                oldPrice: sellVal,
                newPrice: sellVal,
                oldCost: costVal,
                newCost: costVal,
                changeReason: 'F100 Handheld Onboarding',
                changedBy: data.changedBy || 'F100 Warehouse Staff',
                createdAt: new Date(),
                tenantId: 'tenant_askar_01'
              });
            } catch { }

            // Mirror to Turso if active
            try {
              await db.execute({
                sql: `INSERT OR REPLACE INTO Product (id, tenantId, name, purchasePrice, unitCost, sellingPrice, stockQuantity, minThreshold, maxThreshold, supplierName, supplierEmail, distributorId, vatRate, taxRate, barcode, is_weighed_item, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                args: [
                  createRecord.id,
                  createRecord.tenantId,
                  createRecord.name,
                  createRecord.purchasePrice,
                  createRecord.unitCost,
                  createRecord.sellingPrice,
                  createRecord.stockQuantity,
                  createRecord.minThreshold,
                  createRecord.maxThreshold,
                  createRecord.supplierName,
                  createRecord.supplierEmail,
                  createRecord.distributorId,
                  createRecord.vatRate,
                  createRecord.taxRate,
                  createRecord.barcode,
                  isWeighedVal,
                  createRecord.updatedAt.toISOString()
                ]
              });
            } catch { }
          }

          if (localId !== undefined && localId !== null) {
            syncedLocalIds.push(localId);
          }
          processedCount++;
        }
      });

      fastify.log.info(`[F100 PIM Sync] Successfully ingested ${processedCount} products from F100 terminal.`);
      return {
        success: true,
        processedCount,
        syncedIds: syncedLocalIds
      };
    } catch (error) {
      fastify.log.error('F100 PIM Sync Batch Failed:', error);
      return reply.status(500).send({
        success: false,
        error: 'Sync transaction failed',
        details: error.message
      });
    }
  });

  // 7. Thresholds and Supplier Details (Secured with Manager Auth)
  fastify.put('/api/products/:id/thresholds', { preHandler: managerAuth }, async (request, reply) => {
    const { id } = request.params;
    const {
      name,
      sellingPrice,
      purchasePrice,
      unitCost,
      stockQuantity,
      minThreshold,
      maxThreshold,
      barcode,
      supplierName,
      supplierEmail,
      distributorId,
      category,
      vatRate,
      is_weighed_item,
      reason,
      changedBy = 'Manager'
    } = request.body || {};

    const existing = await db.orm.Product.where({ id }).all().first();
    if (!existing) {
      return reply.status(404).send({ error: 'Product not found' });
    }

    const updateData = { updatedAt: new Date() };

    if (name !== undefined) updateData.name = name.trim();
    if (minThreshold !== undefined) updateData.minThreshold = Number(minThreshold);
    if (maxThreshold !== undefined) updateData.maxThreshold = Number(maxThreshold);
    if (supplierName !== undefined) updateData.supplierName = supplierName;
    if (supplierEmail !== undefined) updateData.supplierEmail = supplierEmail;
    if (distributorId !== undefined) {
      updateData.distributorId = distributorId;
      if (distributorId) {
        const dist = await db.orm.Distributor.where({ id: distributorId }).all().first();
        if (dist) {
          updateData.supplierName = dist.name;
          updateData.supplierEmail = dist.contactEmail;
        }
      }
    }
    if (barcode !== undefined) updateData.barcode = barcode ? String(barcode).trim() : null;
    if (category !== undefined) updateData.category = String(category).toUpperCase();
    if (vatRate !== undefined) updateData.vatRate = Number(vatRate);
    if (is_weighed_item !== undefined) updateData.is_weighed_item = (is_weighed_item === true || is_weighed_item === 1 || is_weighed_item === 'true') ? 1 : 0;
    if (stockQuantity !== undefined) updateData.stockQuantity = Number(stockQuantity);

    const oldPrice = Number(existing.sellingPrice);
    const oldCost = Number(existing.purchasePrice ?? existing.unitCost ?? 0);
    const newPrice = sellingPrice !== undefined ? Number(sellingPrice) : oldPrice;
    const newCost = purchasePrice !== undefined ? Number(purchasePrice) : (unitCost !== undefined ? Number(unitCost) : oldCost);

    if (sellingPrice !== undefined) updateData.sellingPrice = newPrice;
    if (purchasePrice !== undefined || unitCost !== undefined) {
      updateData.purchasePrice = newCost;
      updateData.unitCost = newCost;
    }

    if (Math.abs(oldPrice - newPrice) > 0.0001 || Math.abs(oldCost - newCost) > 0.0001) {
      try {
        await db.orm.ProductPriceHistory.create({
          id: crypto.randomUUID(),
          productId: id,
          productName: updateData.name || existing.name,
          oldPrice,
          newPrice,
          oldCost,
          newCost,
          changeReason: reason || 'Inventory threshold / product configuration adjusted',
          changedBy,
          createdAt: new Date(),
          tenantId: 'tenant_askar_01'
        });
      } catch (err) {
        fastify.log.warn('Could not save price history:', err.message);
      }
    }

    await db.transaction(async (tx) => {
      await tx.orm.Product.where({ id }).update(updateData);
      if (stockQuantity !== undefined) {
        await tx.execute({
          sql: `UPDATE Product SET stockCountStatus = 'COUNTED' WHERE id = ?`,
          args: [id]
        });
        const beforeQty = Number(existing.stockQuantity || 0);
        const afterQty = Number(updateData.stockQuantity || 0);
        if (Math.abs(afterQty - beforeQty) > 0.0001) {
          await recordStockMovement(tx, {
            tenantId: existing.tenantId || 'tenant_askar_01',
            productId: id,
            deltaQty: Number((afterQty - beforeQty).toFixed(3)),
            balanceBefore: beforeQty,
            balanceAfter: afterQty,
            reasonCode: 'ADJUSTMENT',
            refType: 'THRESHOLD_UPDATE',
            actorId: changedBy
          });
        }
      }
    });
    const updated = await db.orm.Product.where({ id }).all().first();
    return { success: true, product: updated };
  });

  // 8. Create Product Handler
  const handleCreateProduct = async (request, reply) => {
    try {
      const body = request.body || {};
      const {
        id,
        name,
        unitCost,
        purchasePrice,
        sellingPrice,
        stockQuantity,
        minThreshold,
        maxThreshold,
        distributorId,
        barcode,
        supplierName,
        supplierEmail,
        vatRate,
        is_weighed_item,
        category,
        plu_code,
        name_ar,
        image_url
      } = body;

      if (!name || !name.trim()) {
        return reply.status(400).send({ success: false, error: 'Product name is required' });
      }

      const prodId = (id || barcode || crypto.randomUUID()).trim();
      const cleanBarcode = (barcode || id || prodId).trim();
      if (barcode && isForbiddenProductBarcode(barcode)) {
        return reply.status(400).send({
          success: false,
          error: 'Invalid product barcode: scanned code belongs to a Customer Badge or Receipt Invoice.'
        });
      }

      let existing = await db.orm.Product.where({ id: prodId }).all().first();
      if (!existing && cleanBarcode) {
        existing = await db.orm.Product.where({ barcode: cleanBarcode }).all().first();
      }
      if (!existing && name && name.trim()) {
        const allProds = await db.orm.Product.all();
        existing = allProds.find(p => (p.name || '').trim().toLowerCase() === name.trim().toLowerCase());
      }
      if (existing) {
        request.params = { id: existing.id };
        return handleUpdateProduct(request, reply);
      }

      let sName = supplierName || 'Local Supplier';
      let sEmail = supplierEmail || 'supplier@askar.bh';
      let validDistId = distributorId || null;

      if (distributorId) {
        const dist = await db.orm.Distributor.where({ id: distributorId }).all().first();
        if (dist) {
          sName = dist.name;
          sEmail = dist.contactEmail;
          validDistId = dist.id;
        }
      }

      const isPricePending = String(body.priceStatus || 'LIVE').toUpperCase() === 'PRICE_PENDING';
      const cost = isPricePending ? 0 : Number(unitCost ?? purchasePrice ?? 0);
      const price = isPricePending
        ? 0
        : Number(sellingPrice ?? (cost > 0 ? Number((cost * 1.3).toFixed(3)) : 1.0));
      const finalVatRate = vatRate !== undefined ? Number(vatRate) : 10.0;
      const finalTaxRate = finalVatRate / 100.0;
      const shelfZoneVal = body.shelfZone ? String(body.shelfZone).trim().toUpperCase() : null;
      const priceHintVal = body.priceHintBhd != null && Number(body.priceHintBhd) > 0 ? roundBhd3(Number(body.priceHintBhd)) : null;
      const holdReasonVal = isPricePending ? String(body.holdReason || 'LEGACY_CAPTURE').toUpperCase() : null;
      const entrySourceVal = String(body.entrySource || (isPricePending ? 'LEGACY_COUNT' : 'MANUAL')).toUpperCase();
      const costEstimatedVal = body.costEstimated ? 1 : 0;

      const newProd = {
        id: prodId,
        name: name.trim(),
        purchasePrice: cost,
        unitCost: cost,
        sellingPrice: price,
        stockQuantity: Number(stockQuantity ?? 1),
        minThreshold: Number(minThreshold ?? 10),
        maxThreshold: Number(maxThreshold ?? 50),
        distributorId: validDistId,
        supplierName: sName,
        supplierEmail: sEmail,
        barcode: cleanBarcode,
        category: category ? String(category).toUpperCase() : 'GROCERY',
        is_weighed_item: (is_weighed_item === true || is_weighed_item === 1 || is_weighed_item === 'true') ? 1 : 0,
        plu_code: body.plu_code ? String(body.plu_code).trim() : null,
        name_ar: body.name_ar ? String(body.name_ar).trim() : null,
        image_url: body.image_url ? String(body.image_url).trim() : null,
        vatRate: finalVatRate,
        taxRate: finalTaxRate,
        tenantId: 'tenant_askar_01',
        updatedAt: new Date()
      };

      await db.transaction(async (tx) => {
        await tx.orm.Product.create(newProd);
        await tx.execute({
          sql: `UPDATE Product
                SET priceStatus = ?, holdReason = ?, holdPriority = 0, shelfZone = ?, priceHintBhd = ?, costEstimated = ?, entrySource = ?, stockCountStatus = ?
                WHERE id = ?`,
          args: [
            isPricePending ? 'PRICE_PENDING' : 'LIVE',
            holdReasonVal,
            shelfZoneVal,
            priceHintVal,
            costEstimatedVal,
            entrySourceVal,
            isPricePending && Number(newProd.stockQuantity || 0) <= 0 ? 'UNCOUNTED' : 'COUNTED',
            prodId
          ]
        });
        if (Number(newProd.stockQuantity || 0) !== 0) {
          await recordStockMovement(tx, {
            tenantId: newProd.tenantId,
            productId: prodId,
            deltaQty: Number(newProd.stockQuantity || 0),
            balanceBefore: 0,
            balanceAfter: Number(newProd.stockQuantity || 0),
            reasonCode: 'ADJUSTMENT',
            refType: 'PRODUCT_CREATE',
            actorId: 'Cashier / Manager'
          });
        }
      });

      if (body.isQuickProduct === true) {
        try {
          const config = loadQuickConfig();
          config.overrides = config.overrides || {};
          config.overrides[prodId] = {
            isQuickProduct: true,
            category: String(category || 'ESSENTIALS').toUpperCase(),
            quickColor: body.quickColor || null
          };
          saveQuickConfig(config);
        } catch (err) {
          fastify.log.warn('Could not save quick category override:', err);
        }
      }

      // Broadcast catalog update to all active POS terminals
      if (fastify.websocketServer?.clients) {
        fastify.websocketServer.clients.forEach((client) => {
          if (client.readyState === 1) {
            client.send(JSON.stringify({
              type: 'CATALOG_UPDATED',
              payload: newProd,
              timestamp: new Date().toISOString()
            }));
          }
        });
      }

      // Asynchronous non-blocking mirror to Turso Cloud (Zero-SPOF)
      mirrorProductToCloud(newProd).catch(() => { });

      try {
        await db.orm.ProductPriceHistory.create({
          id: crypto.randomUUID(),
          productId: prodId,
          productName: name.trim(),
          oldPrice: price,
          newPrice: price,
          oldCost: cost,
          newCost: cost,
          changeReason: 'Initial Catalog Onboarding (Quick Add / PIM)',
          changedBy: 'Cashier / Manager',
          createdAt: new Date(),
          tenantId: 'tenant_askar_01'
        });
      } catch (e) { }

      return {
        success: true,
        message: 'Product added to catalog and inventory!',
        product: {
          ...newProd,
          category: category || 'ESSENTIALS'
        },
        ...newProd,
        category: category || 'ESSENTIALS'
      };
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ success: false, error: 'Failed to create product', details: error.message });
    }
  };

  fastify.post('/api/products', { preHandler: posOrManagerAuth }, handleCreateProduct);

  // 9. Barcode Binding (Secured with Manager Auth)
  fastify.post('/api/products/:id/bind-barcode', { preHandler: managerAuth }, async (request, reply) => {
    const { id } = request.params;
    const { barcode } = request.body || {};

    const cleanBarcode = (barcode !== undefined && barcode !== null) ? String(barcode).trim() : '';
    if (cleanBarcode && isForbiddenProductBarcode(cleanBarcode)) {
      return reply.status(400).send({
        success: false,
        error: 'Cannot bind a Customer Badge / Pass or Receipt Invoice as a product barcode.'
      });
    }
    if (!cleanBarcode) {
      await db.orm.Product.where({ id }).update({
        barcode: null,
        updatedAt: new Date()
      });
      const updated = await db.orm.Product.where({ id }).all().first();
      return { success: true, product: updated, unassigned: true };
    }

    const allProds = await db.orm.Product.all();
    const conflict = allProds.find(
      (p) => p.id !== id && (
        (p.barcode || '').trim().toLowerCase() === cleanBarcode.toLowerCase() ||
        p.id.trim().toLowerCase() === cleanBarcode.toLowerCase()
      )
    );

    if (conflict) {
      return reply.status(400).send({
        error: `Barcode [${cleanBarcode}] is already assigned to "${conflict.name}"`
      });
    }

    const target = allProds.find((p) => p.id === id);
    if (!target) {
      return reply.status(404).send({ error: 'Product not found' });
    }

    await db.orm.Product.where({ id }).update({
      barcode: cleanBarcode,
      updatedAt: new Date()
    });

    const updated = await db.orm.Product.where({ id }).all().first();
    return { success: true, product: updated };
  });

  // 10. Update Product Handler
  const handleUpdateProduct = async (request, reply) => {
    const { id } = request.params;
    const {
      name,
      sellingPrice,
      purchasePrice,
      unitCost,
      stockQuantity,
      minThreshold,
      maxThreshold,
      barcode,
      distributorId,
      supplierName,
      supplierEmail,
      vatRate,
      category,
      is_weighed_item,
      plu_code,
      name_ar,
      image_url,
      reason,
      changedBy = 'Manager'
    } = request.body || {};

    try {
      const existing = await db.orm.Product.where({ id }).all().first();
      if (!existing) {
        return reply.status(404).send({ success: false, error: 'Product not found' });
      }

      const updateData = { updatedAt: new Date() };

      if (name !== undefined) updateData.name = String(name).trim();
      if (stockQuantity !== undefined) updateData.stockQuantity = Number(stockQuantity);
      if (minThreshold !== undefined) updateData.minThreshold = Number(minThreshold);
      if (maxThreshold !== undefined) updateData.maxThreshold = Number(maxThreshold);
      if (barcode !== undefined) {
        const nextBarcode = barcode ? String(barcode).trim() : null;
        if (nextBarcode && isForbiddenProductBarcode(nextBarcode)) {
          return reply.status(400).send({
            success: false,
            error: 'Cannot save a Customer Badge / Pass or Receipt Invoice as a product barcode.'
          });
        }
        updateData.barcode = nextBarcode;
      }
      if (distributorId !== undefined) {
        updateData.distributorId = distributorId || null;
        if (distributorId) {
          const dist = await db.orm.Distributor.where({ id: distributorId }).all().first();
          if (dist) {
            updateData.supplierName = dist.name;
            updateData.supplierEmail = dist.contactEmail;
          }
        }
      } else if (supplierName !== undefined) {
        updateData.supplierName = supplierName || null;
      }
      if (supplierEmail !== undefined) updateData.supplierEmail = supplierEmail || null;
      if (category !== undefined) updateData.category = String(category).toUpperCase();
      if (is_weighed_item !== undefined) updateData.is_weighed_item = (is_weighed_item === true || is_weighed_item === 1 || is_weighed_item === 'true') ? 1 : 0;
      if (plu_code !== undefined) updateData.plu_code = plu_code ? String(plu_code).trim() : null;
      if (name_ar !== undefined) updateData.name_ar = name_ar ? String(name_ar).trim() : null;
      if (image_url !== undefined) updateData.image_url = image_url ? String(image_url).trim() : null;
      if (vatRate !== undefined) updateData.vatRate = Number(vatRate);

      const oldPrice = Number(existing.sellingPrice);
      const oldCost = Number(existing.purchasePrice ?? existing.unitCost ?? 0);
      const newPrice = sellingPrice !== undefined ? Number(sellingPrice) : oldPrice;
      const newCost = purchasePrice !== undefined ? Number(purchasePrice) : (unitCost !== undefined ? Number(unitCost) : oldCost);

      if (sellingPrice !== undefined) updateData.sellingPrice = newPrice;
      if (purchasePrice !== undefined || unitCost !== undefined) {
        updateData.purchasePrice = newCost;
        updateData.unitCost = newCost;
      }

      const priceChanged = Math.abs(oldPrice - newPrice) > 0.0001;
      const costChanged = Math.abs(oldCost - newCost) > 0.0001;

      if (priceChanged) {
        const guard = validatePriceChange({
          oldPrice,
          newPrice,
          costPrice: newCost,
          override: Boolean(request.body?.marginOverride),
          overrideReason: request.body?.overrideReason || ''
        });
        if (!guard.allowed) {
          return reply.code(400).send({ success: false, productId: id, ...guard });
        }
      }

      if (priceChanged || costChanged) {
        if (priceChanged) {
          await enqueuePriceChange(db, {
            productId: id,
            productName: updateData.name || existing.name,
            barcode: updateData.barcode || existing.barcode || null,
            oldPrice,
            newPrice,
            source: 'CATALOG_EDIT',
            changedBy
          }).catch(() => {});
        }
        const historyEntry = {
          id: crypto.randomUUID(),
          productId: id,
          productName: updateData.name || existing.name,
          oldPrice,
          newPrice,
          oldCost,
          newCost,
          changeReason: reason || (priceChanged && costChanged ? 'Price & Cost Adjusted' : (priceChanged ? 'Retail Price Adjusted' : 'Supplier Cost Updated')),
          changedBy,
          createdAt: new Date(),
          tenantId: 'tenant_askar_01'
        };
        try {
          await db.orm.ProductPriceHistory.create(historyEntry);
        } catch (err) {
          console.warn('Failed to record price history:', err.message);
        }
      }

      await db.transaction(async (tx) => {
        await tx.orm.Product.where({ id }).update(updateData);
        if (stockQuantity !== undefined) {
          await tx.execute({
            sql: `UPDATE Product SET stockCountStatus = 'COUNTED' WHERE id = ?`,
            args: [id]
          });
          const beforeQty = Number(existing.stockQuantity || 0);
          const afterQty = Number(updateData.stockQuantity || 0);
          if (Math.abs(afterQty - beforeQty) > 0.0001) {
            await recordStockMovement(tx, {
              tenantId: existing.tenantId || 'tenant_askar_01',
              productId: id,
              deltaQty: Number((afterQty - beforeQty).toFixed(3)),
              balanceBefore: beforeQty,
              balanceAfter: afterQty,
              reasonCode: 'ADJUSTMENT',
              refType: 'PRODUCT_UPDATE',
              actorId: changedBy
            });
          }
        }
      });
      const updated = await db.orm.Product.where({ id }).all().first();

      // Broadcast catalog update to all active POS terminals
      if (fastify.websocketServer?.clients) {
        fastify.websocketServer.clients.forEach((client) => {
          if (client.readyState === 1) {
            client.send(JSON.stringify({
              type: 'CATALOG_UPDATED',
              action: 'UPDATE',
              payload: updated,
              timestamp: new Date().toISOString()
            }));
          }
        });
      }

      // Asynchronous non-blocking mirror to Turso Cloud (Zero-SPOF)
      if (updated) {
        mirrorProductToCloud(updated).catch(() => { });
      }

      if (priceChanged || costChanged || stockQuantity !== undefined) {
        void recordFinancialAudit({
          actorId: request.manager?.name || changedBy || 'STAFF',
          actorRole: request.manager ? 'MANAGER' : 'STAFF',
          terminalId: String(request.headers?.['x-terminal-id'] || 'T1'),
          action: priceChanged || costChanged ? 'PRODUCT_PRICE_UPDATED' : 'STOCK_ADJUSTED',
          entityType: 'PRODUCT',
          entityId: String(id),
          amountBhd: Number(updated?.sellingPrice ?? 0),
          beforeState: {
            sellingPrice: Number(existing?.sellingPrice ?? 0),
            purchasePrice: Number(existing?.purchasePrice ?? 0),
            stockQuantity: Number(existing?.stockQuantity ?? 0)
          },
          afterState: {
            name: updated?.name || existing?.name,
            sellingPrice: Number(updated?.sellingPrice ?? 0),
            purchasePrice: Number(updated?.purchasePrice ?? 0),
            stockQuantity: Number(updated?.stockQuantity ?? 0)
          },
          reasonCode: reason || 'CATALOG_UPDATE'
        }).catch(() => {});
      }

      const marginPct = updated.sellingPrice > 0
        ? Number((((updated.sellingPrice - updated.purchasePrice) / updated.sellingPrice) * 100).toFixed(1))
        : 0;

      return {
        success: true,
        message: 'Product updated successfully',
        product: {
          ...updated,
          marginPercent: marginPct,
          profitAmount: Number((updated.sellingPrice - updated.purchasePrice).toFixed(3)),
          isNegativeMargin: marginPct < 0,
          isLowMargin: marginPct >= 0 && marginPct < 5.0
        }
      };
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ success: false, error: 'Failed to update product', details: error.message });
    }
  };

  fastify.put('/api/products/:id', { preHandler: posOrManagerAuth }, handleUpdateProduct);
  fastify.patch('/api/products/:id', { preHandler: posOrManagerAuth }, handleUpdateProduct);
  fastify.post('/api/products/:id', { preHandler: posOrManagerAuth }, handleUpdateProduct);

  // 10b. Delete Product Handler (Guaranteed 100% Deletable with Tombstone Sync)
  const handleDeleteProduct = async (request, reply) => {
    const { id } = request.params;
    try {
      const existing = await db.orm.Product.where({ id }).all().first() ||
        (await db.execute({ sql: `SELECT * FROM Product WHERE id = ? OR barcode = ? LIMIT 1`, args: [id, id] })).rows[0];

      if (!existing) {
        // Record tombstone anyway for clean state convergence
        await db.execute({
          sql: `INSERT INTO DeletedProduct (id, barcode, tenantId, name, deletedAt)
                VALUES (?, ?, 'tenant_askar_01', 'Deleted Item', CURRENT_TIMESTAMP)
                ON CONFLICT(id) DO UPDATE SET deletedAt = CURRENT_TIMESTAMP`,
          args: [id, id]
        }).catch(() => { });
        return reply.status(200).send({ success: true, message: 'Product already deleted', deletedId: id });
      }

      const realId = String(existing.id);
      const barcode = existing.barcode ? String(existing.barcode) : null;
      const name = existing.name ? String(existing.name) : 'Deleted Item';
      const tenantId = existing.tenantId || 'tenant_askar_01';

      // 1. Record Tombstone in DeletedProduct for fleet-wide sync
      await db.execute({
        sql: `INSERT INTO DeletedProduct (id, barcode, tenantId, name, deletedAt)
              VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
              ON CONFLICT(id) DO UPDATE SET deletedAt = CURRENT_TIMESTAMP`,
        args: [realId, barcode, tenantId, name]
      }).catch(() => { });

      // 2. Cascade delete dependent child records
      await db.execute({ sql: `DELETE FROM QuickProduct WHERE productId = ? OR productId = ? OR id = ?`, args: [realId, barcode || realId, `qp_${realId}`] }).catch(() => { });
      await db.execute({ sql: `DELETE FROM StoreInventory WHERE productId = ? OR productId = ?`, args: [realId, barcode || realId] }).catch(() => { });
      await db.execute({ sql: `DELETE FROM ProductPriceHistory WHERE productId = ?`, args: [realId] }).catch(() => { });

      // 3. Delete from Product table
      await db.execute({
        sql: `DELETE FROM Product WHERE id = ? OR barcode = ?`,
        args: [realId, realId]
      });
      await db.orm.Product.where({ id: realId }).delete().catch(() => { });

      // 4. Cleanup quick config and mark removed
      try {
        const config = loadQuickConfig();
        if (config.overrides && config.overrides[realId]) {
          delete config.overrides[realId];
        }
        if (barcode && config.overrides && config.overrides[barcode]) {
          delete config.overrides[barcode];
        }
        if (!config.removedIds) config.removedIds = [];
        if (!config.removedIds.includes(realId)) {
          config.removedIds.push(realId);
        }
        if (barcode && !config.removedIds.includes(barcode)) {
          config.removedIds.push(barcode);
        }
        saveQuickConfig(config);
      } catch (e) {
        fastify.log.warn('Could not update quick config on delete:', e.message);
      }

      // 5. Broadcast deletion to all active POS terminals
      if (fastify.websocketServer?.clients) {
        fastify.websocketServer.clients.forEach((client) => {
          if (client.readyState === 1) {
            client.send(JSON.stringify({
              type: 'CATALOG_UPDATED',
              action: 'DELETE',
              deletedId: realId,
              productId: realId,
              barcode: barcode,
              name: name,
              timestamp: new Date().toISOString()
            }));
          }
        });
      }

      // Asynchronous non-blocking mirror of tombstone to Turso Cloud
      mirrorProductTombstoneToCloud(realId, barcode, name).catch(() => { });

      fastify.log.info(`[Catalog] Deleted product ${realId} (${name})`);
      return {
        success: true,
        message: `Product "${name}" deleted successfully`,
        deletedId: realId,
        barcode
      };
    } catch (error) {
      fastify.log.error('Delete product failed:', error);
      return reply.status(500).send({ success: false, error: 'Failed to delete product', details: error.message });
    }
  };

  const handleBulkDeleteProducts = async (request, reply) => {
    const { productIds = [] } = request.body || {};
    if (!Array.isArray(productIds) || productIds.length === 0) {
      return reply.status(400).send({ success: false, error: 'No products selected for deletion.' });
    }

    try {
      let deletedCount = 0;
      const config = loadQuickConfig();
      if (!config.removedIds) config.removedIds = [];
      config.overrides = config.overrides || {};

      for (const id of productIds) {
        try {
          const existing = await db.orm.Product.where({ id }).all().first() ||
            (await db.execute({ sql: `SELECT * FROM Product WHERE id = ? OR barcode = ? LIMIT 1`, args: [id, id] })).rows[0];

          const realId = existing?.id ? String(existing.id) : String(id);
          const barcode = existing?.barcode ? String(existing.barcode) : null;
          const name = existing?.name ? String(existing.name) : 'Deleted Item';
          const tenantId = existing?.tenantId || 'tenant_askar_01';

          // 1. Tombstone
          await db.execute({
            sql: `INSERT INTO DeletedProduct (id, barcode, tenantId, name, deletedAt)
                  VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
                  ON CONFLICT(id) DO UPDATE SET deletedAt = CURRENT_TIMESTAMP`,
            args: [realId, barcode, tenantId, name]
          }).catch(() => { });

          mirrorProductTombstoneToCloud(realId, barcode, name).catch(() => { });

          // 2. Cascade delete dependent child records
          await db.execute({ sql: `DELETE FROM QuickProduct WHERE productId = ? OR productId = ? OR id = ?`, args: [realId, barcode || realId, `qp_${realId}`] }).catch(() => { });
          await db.execute({ sql: `DELETE FROM StoreInventory WHERE productId = ? OR productId = ?`, args: [realId, barcode || realId] }).catch(() => { });
          await db.execute({ sql: `DELETE FROM ProductPriceHistory WHERE productId = ?`, args: [realId] }).catch(() => { });

          // 3. Delete from Product
          await db.execute({
            sql: `DELETE FROM Product WHERE id = ? OR barcode = ?`,
            args: [realId, realId]
          });
          await db.orm.Product.where({ id: realId }).delete().catch(() => { });

          // 4. Update Quick Config
          delete config.overrides[realId];
          if (barcode) {
            delete config.overrides[barcode];
            if (!config.removedIds.includes(barcode)) {
              config.removedIds.push(barcode);
            }
          }
          if (!config.removedIds.includes(realId)) {
            config.removedIds.push(realId);
          }
          deletedCount++;
        } catch (e) {
          fastify.log.warn(`Failed to delete product ${id}:`, e.message);
        }
      }

      saveQuickConfig(config);

      // Broadcast bulk deletion to all active POS terminals
      if (fastify.websocketServer?.clients) {
        fastify.websocketServer.clients.forEach((client) => {
          if (client.readyState === 1) {
            client.send(JSON.stringify({
              type: 'CATALOG_UPDATED',
              action: 'BULK_DELETE',
              deletedIds: productIds,
              timestamp: new Date().toISOString()
            }));
          }
        });
      }

      return {
        success: true,
        message: `Successfully deleted ${deletedCount} products.`,
        deletedCount,
        deletedIds: productIds
      };
    } catch (error) {
      fastify.log.error('Bulk delete failed:', error);
      return reply.status(500).send({ success: false, error: 'Bulk delete failed', details: error.message });
    }
  };

  fastify.delete('/api/products/:id', { preHandler: managerAuth }, handleDeleteProduct);
  fastify.post('/api/products/:id/delete', { preHandler: managerAuth }, handleDeleteProduct);
  fastify.post('/api/products/bulk-delete', { preHandler: managerAuth }, handleBulkDeleteProducts);

  // 11. Bulk Update & Price Hike (Protected by managerAuth)
  fastify.post('/api/products/bulk-update', { preHandler: managerAuth }, async (request, reply) => {
    const {
      productIds = [],
      action,
      value,
      roundToFils,
      reason,
      changedBy = 'Manager'
    } = request.body || {};

    if (!Array.isArray(productIds) || productIds.length === 0) {
      return reply.status(400).send({ success: false, error: 'No products selected for bulk update.' });
    }

    try {
      const numVal = parseFloat(value);
      const updatedList = [];

      const applyRounding = (price) => {
        if (!roundToFils || roundToFils <= 0) return Number(price.toFixed(3));
        const step = roundToFils / 1000;
        return Number((Math.ceil(price / step) * step).toFixed(3));
      };

      for (const pid of productIds) {
        const existing = await db.orm.Product.where({ id: pid }).all().first();
        if (!existing) continue;

        const oldPrice = Number(existing.sellingPrice);
        const oldCost = Number(existing.purchasePrice ?? existing.unitCost ?? 0);
        let newPrice = oldPrice;
        let newCost = oldCost;
        const updateData = { updatedAt: new Date() };
        let defaultReason = reason || 'Bulk Price Adjustment';

        if (action === 'PERCENT_INCREASE' && !isNaN(numVal)) {
          newPrice = applyRounding(oldPrice * (1 + numVal / 100));
          updateData.sellingPrice = newPrice;
          defaultReason = reason || `Bulk Price Hike (+${numVal}%)`;
        } else if (action === 'PERCENT_DECREASE' && !isNaN(numVal)) {
          newPrice = applyRounding(Math.max(0.005, oldPrice * (1 - numVal / 100)));
          updateData.sellingPrice = newPrice;
          defaultReason = reason || `Bulk Price Discount (-${numVal}%)`;
        } else if (action === 'FIXED_MARKUP' && !isNaN(numVal)) {
          newPrice = applyRounding(Math.max(0.005, oldPrice + numVal));
          updateData.sellingPrice = newPrice;
          defaultReason = reason || `Bulk Fixed Markup (+BD ${numVal.toFixed(3)})`;
        } else if (action === 'SET_VAT_RATE' && !isNaN(numVal)) {
          updateData.vatRate = numVal;
          updateData.taxRate = numVal / 100;
          defaultReason = reason || `Set VAT Rate to ${numVal}%`;
        } else if (action === 'SET_STOCK' && !isNaN(numVal)) {
          updateData.stockQuantity = Math.max(0, Math.floor(numVal));
          defaultReason = reason || `Bulk Stock Adjustment to ${numVal}`;
        } else if (action === 'ASSIGN_DISTRIBUTOR' && value) {
          updateData.distributorId = String(value);
          defaultReason = reason || `Assigned to Distributor ${value}`;
        }

        if (Math.abs(oldPrice - newPrice) > 0.0001 || Math.abs(oldCost - newCost) > 0.0001) {
          try {
            await db.orm.ProductPriceHistory.create({
              id: crypto.randomUUID(),
              productId: pid,
              productName: existing.name,
              oldPrice,
              newPrice,
              oldCost,
              newCost,
              changeReason: defaultReason,
              changedBy,
              createdAt: new Date(),
              tenantId: 'tenant_askar_01'
            });
          } catch (e) {
            console.warn('Failed to log bulk price history:', e.message);
          }
        }

        await db.transaction(async (tx) => {
          await tx.orm.Product.where({ id: pid }).update(updateData);
          if (action === 'SET_STOCK' && updateData.stockQuantity !== undefined) {
            const beforeQty = Number(existing.stockQuantity || 0);
            const afterQty = Number(updateData.stockQuantity || 0);
            if (Math.abs(afterQty - beforeQty) > 0.0001) {
              await recordStockMovement(tx, {
                tenantId: existing.tenantId || 'tenant_askar_01',
                productId: pid,
                deltaQty: Number((afterQty - beforeQty).toFixed(3)),
                balanceBefore: beforeQty,
                balanceAfter: afterQty,
                reasonCode: 'ADJUSTMENT',
                refType: 'BULK_UPDATE',
                actorId: changedBy
              });
            }
          }
        });
        const updated = await db.orm.Product.where({ id: pid }).all().first();
        updatedList.push(updated);
      }

      void recordFinancialAudit({
        actorId: request.manager?.name || changedBy || 'MANAGER',
        actorRole: 'MANAGER',
        terminalId: String(request.headers?.['x-terminal-id'] || 'T1'),
        action: 'BULK_CATALOG_UPDATE',
        entityType: 'CATALOG',
        entityId: String(action || 'BULK'),
        amountBhd: 0,
        afterState: { action, updatedCount: updatedList.length, reason: defaultReason },
        reasonCode: defaultReason || 'BULK_UPDATE'
      }).catch(() => {});

      return {
        success: true,
        message: `Successfully executed ${action} on ${updatedList.length} products.`,
        updatedCount: updatedList.length,
        products: updatedList
      };
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ success: false, error: 'Bulk update failed', details: error.message });
    }
  });

  // 12. Price History Audit
  fastify.get('/api/products/:id/price-history', async (request, reply) => {
    const { id } = request.params;
    try {
      const history = await db.orm.ProductPriceHistory.where({ productId: id }).all();
      history.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
      return {
        success: true,
        productId: id,
        count: history.length,
        history
      };
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ success: false, error: 'Failed to fetch price history' });
    }
  });

  // 13. Shelf Tags
  fastify.post('/api/products/shelf-tags', async (request, reply) => {
    const { productIds = [] } = request.body || {};
    try {
      const all = await db.orm.Product.all();
      const distributors = await db.orm.Distributor.all();
      const distMap = new Map(distributors.map(d => [d.id, d.name]));

      const targetProducts = productIds.length > 0
        ? all.filter(p => productIds.includes(p.id))
        : all;

      const tags = targetProducts.map(p => {
        const margin = p.sellingPrice > 0
          ? Number((((p.sellingPrice - p.purchasePrice) / p.sellingPrice) * 100).toFixed(1))
          : 0;
        return {
          id: p.id,
          name: p.name,
          barcode: p.barcode || p.id,
          sellingPrice: Number(p.sellingPrice || 0).toFixed(3),
          purchasePrice: Number(p.purchasePrice || 0).toFixed(3),
          marginPercent: margin,
          vatRate: p.vatRate ?? 10.0,
          supplierName: p.distributorId ? distMap.get(p.distributorId) || p.supplierName || 'General' : p.supplierName || 'General',
          printedAt: new Date().toLocaleDateString()
        };
      });

      return { success: true, count: tags.length, tags };
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ success: false, error: 'Failed to prepare shelf tags' });
    }
  });

  // 14. Delta Sync for Products (Pull-based delta changes)
  fastify.get('/api/sync/products', async (request, reply) => {
    const { lastSyncDate } = request.query || {};

    // NEW: Optimized Delta Sync Query
    try {
      let updatedProducts = [];

      if (!lastSyncDate) {
        // Initial sync: fetch all (Only happens once per terminal install)
        const result = await db.execute('SELECT * FROM Product');
        updatedProducts = result.rows || [];
      } else {
        // Delta sync: fetch strictly what changed since the last poll
        const result = await db.execute({
          sql: 'SELECT * FROM Product WHERE updatedAt > ?',
          args: [new Date(lastSyncDate).toISOString()]
        });
        updatedProducts = result.rows || [];
      }

      return { success: true, products: updatedProducts };
    } catch (err) {
      fastify.log.error('Delta sync products failed:', err);
      return reply.code(500).send({ error: 'Failed to sync products' });
    }
  });

  // 15. Daily Fresh Produce & Veggies (Strictly Weighted Scale Items Only)
  fastify.get('/api/products/produce', async (request, reply) => {
    try {
      const res = await db.execute(`
        SELECT 
          p.id, p.name, p.name_ar, p.barcode, p.plu_code, p.image_url, p.image_url_thumb,
          COALESCE(p.sellingPrice, 0.0) as sellingPrice,
          COALESCE(p.purchasePrice, p.unitCost, 0.0) as purchasePrice,
          COALESCE(p.unitCost, p.purchasePrice, 0.0) as unitCost,
          COALESCE(p.stockQuantity, 0) as stockQuantity,
          p.is_weighed_item,
          p.category,
          p.updatedAt,
          (
            SELECT h.oldPrice 
            FROM ProductPriceHistory h 
            WHERE h.productId = p.id 
            ORDER BY h.createdAt DESC 
            LIMIT 1
          ) as previousPrice,
          (
            SELECT h.oldCost 
            FROM ProductPriceHistory h 
            WHERE h.productId = p.id 
            ORDER BY h.createdAt DESC 
            LIMIT 1
          ) as previousCost,
          (
            SELECT h.createdAt 
            FROM ProductPriceHistory h 
            WHERE h.productId = p.id 
            ORDER BY h.createdAt DESC 
            LIMIT 1
          ) as lastPriceChangeDate
        FROM Product p
        WHERE (p.is_weighed_item = 1 OR p.is_weighed_item = true)
        ORDER BY 
          CASE WHEN p.plu_code IS NOT NULL AND p.plu_code != '' THEN 0 ELSE 1 END,
          CAST(p.plu_code AS INTEGER) ASC,
          p.name ASC;
      `);

      const items = (res.rows || []).map((row) => {
        const sell = Number(row.sellingPrice || 0);
        const cost = Number(row.purchasePrice || row.unitCost || 0);
        const prev = row.previousPrice !== null && row.previousPrice !== undefined ? Number(row.previousPrice) : sell;
        const profitPerKg = Math.round((sell - cost) * 1000) / 1000;
        const margin = sell > 0 ? Math.round(((sell - cost) / sell) * 1000) / 10 : 0;
        const priceDelta = Math.round((sell - prev) * 1000) / 1000;

        return {
          id: String(row.id),
          name: String(row.name),
          name_ar: row.name_ar || null,
          nameAr: row.name_ar || null,
          barcode: row.barcode ? String(row.barcode) : '',
          plu_code: row.plu_code ? String(row.plu_code) : null,
          pluCode: row.plu_code ? String(row.plu_code) : null,
          image_url: row.image_url || null,
          imageUrl: row.image_url || null,
          image_url_thumb: row.image_url_thumb || null,
          imageUrlThumb: row.image_url_thumb || null,
          sellingPrice: sell,
          purchasePrice: cost,
          unitCost: cost,
          stockQuantity: Number(row.stockQuantity || 0),
          is_weighed_item: Boolean(row.is_weighed_item),
          category: row.category || 'PRODUCE',
          previousPrice: prev,
          previousCost: row.previousCost !== null ? Number(row.previousCost) : cost,
          marginPercent: margin,
          profitPerKg,
          priceDelta,
          updatedAt: row.updatedAt,
          lastPriceChangeDate: row.lastPriceChangeDate
        };
      });

      return { success: true, count: items.length, items };
    } catch (err) {
      fastify.log.error(err);
      return reply.code(500).send({ error: 'Failed to fetch produce items', details: err?.message });
    }
  });

  // 16. Fast Batch Produce Price & Omni-Pad Updates
  fastify.post('/api/products/produce/batch-update', { preHandler: managerAuth }, async (request, reply) => {
    try {
      const { updates = [], reason = 'Daily Morning Produce Market Adjustment', changedBy = 'Store Manager' } = request.body || {};
      if (!Array.isArray(updates) || updates.length === 0) {
        return reply.code(400).send({ error: 'No updates provided' });
      }

      for (const item of updates) {
        const pid = String(item.id || '').trim();
        if (!pid) {
          return reply.code(400).send({ error: 'Product ID is required for each produce update item.' });
        }
        const newSell = Number(item.sellingPrice || 0);
        const newCost = Number(item.purchasePrice !== undefined ? item.purchasePrice : (item.unitCost || 0));
        if (isNaN(newSell) || newSell < 0 || isNaN(newCost) || newCost < 0) {
          return reply.code(400).send({
            error: `Invalid price for product "${item.name || pid}": selling price (BD ${item.sellingPrice}) and cost cannot be negative.`
          });
        }
        const oldSell = Number(item.oldPrice || item.previousPrice || newSell);
        const oldCost = Number(item.oldCost || newCost);
        // Margin Typo Guardrail (blocks below-cost or >40% drop unless override + reason provided)
        if (Math.abs(newSell - oldSell) > 0.0001) {
          const guard = validatePriceChange({
            oldPrice: oldSell,
            newPrice: newSell,
            costPrice: newCost > 0 ? newCost : oldCost,
            override: Boolean(item.marginOverride || request.body?.marginOverride),
            overrideReason: item.overrideReason || request.body?.overrideReason || ''
          });
          if (!guard.allowed) {
            return reply.code(400).send({
              success: false,
              productId: pid,
              productName: item.name || pid,
              ...guard
            });
          }
        }
        const wastageKg = Number(item.wastageKg || 0);
        const pluCode = item.plu_code !== undefined ? (item.plu_code ? String(item.plu_code).trim() : null) : undefined;
        const imageUrl = item.image_url !== undefined ? (item.image_url ? String(item.image_url).trim() : null) : undefined;
        const nameAr = item.name_ar !== undefined ? (item.name_ar ? String(item.name_ar).trim() : null) : undefined;

        const sets = ['sellingPrice = ?', 'purchasePrice = ?', 'unitCost = ?', 'updatedAt = CURRENT_TIMESTAMP'];
        const args = [newSell, newCost, newCost];
        if (pluCode !== undefined) { sets.push('plu_code = ?'); args.push(pluCode); }
        if (imageUrl !== undefined) { sets.push('image_url = ?'); args.push(imageUrl); }
        if (nameAr !== undefined) { sets.push('name_ar = ?'); args.push(nameAr); }
        args.push(pid);

        await db.execute({
          sql: `UPDATE Product SET ${sets.join(', ')} WHERE id = ?`,
          args
        });

        // Record history & enqueue Changed Shelf Tag
        if (Math.abs(newSell - oldSell) > 0.0001 || Math.abs(newCost - oldCost) > 0.0001) {
          if (Math.abs(newSell - oldSell) > 0.0001) {
            await enqueuePriceChange(db, {
              productId: pid,
              productName: item.name || pid,
              barcode: item.barcode || null,
              oldPrice: oldSell,
              newPrice: newSell,
              source: reason && String(reason).toLowerCase().includes('60') ? 'FLASH_60S' : 'PRODUCE_BATCH',
              changedBy
            }).catch(() => {});
          }
          try {
            await db.orm.ProductPriceHistory.create({
              id: crypto.randomUUID(),
              productId: pid,
              productName: item.name || pid,
              oldPrice: oldSell,
              newPrice: newSell,
              oldCost: oldCost,
              newCost: newCost,
              changeReason: reason,
              changedBy,
              createdAt: new Date(),
              tenantId: 'tenant_askar_01'
            });
          } catch { }
        }
      }

      // Broadcast instant live update to all POS terminals and Omni-Pads
      if (fastify.websocketServer?.clients) {
        const broadcastPayload = JSON.stringify({
          type: 'PRODUCE_PRICES_UPDATED',
          updates,
          timestamp: Date.now()
        });
        fastify.websocketServer.clients.forEach((client) => {
          if (client.readyState === 1) {
            client.send(broadcastPayload);
          }
        });
      }

      return {
        success: true,
        message: `Successfully updated ${updates.length} produce items`,
        updatedCount: updates.length,
        timestamp: Date.now()
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.code(500).send({ error: 'Failed to batch update produce', details: err?.message });
    }
  });

  // 17. Single Item Produce / Omni-Pad Quick Update
  fastify.post('/api/products/produce/update-item', { preHandler: managerAuth }, async (request, reply) => {
    try {
      const body = request.body || {};
      const id = String(body.id || '').trim();
      if (!id) return reply.code(400).send({ error: 'Product ID required' });

      const pluCode = body.plu_code !== undefined ? (body.plu_code ? String(body.plu_code).trim() : null) : undefined;
      const imageUrl = body.image_url !== undefined ? (body.image_url ? String(body.image_url).trim() : null) : undefined;
      const name = body.name ? String(body.name).trim() : undefined;
      const nameAr = body.name_ar !== undefined ? (body.name_ar ? String(body.name_ar).trim() : null) : undefined;
      const sellingPrice = body.sellingPrice !== undefined ? Number(body.sellingPrice) : undefined;
      const purchasePrice = body.purchasePrice !== undefined ? Number(body.purchasePrice) : undefined;
      const isWeighed = body.is_weighed_item !== undefined ? (body.is_weighed_item ? 1 : 0) : undefined;

      // Capture existing price/cost for Margin Typo Guardrail + PriceChangeQueue
      let existingRow = null;
      if (sellingPrice !== undefined) {
        const eRes = await db.execute({ sql: `SELECT name, barcode, sellingPrice, purchasePrice FROM Product WHERE id = ? LIMIT 1`, args: [id] });
        existingRow = eRes.rows?.[0] || null;
        if (existingRow) {
          const guard = validatePriceChange({
            oldPrice: Number(existingRow.sellingPrice || 0),
            newPrice: sellingPrice,
            costPrice: purchasePrice !== undefined ? purchasePrice : Number(existingRow.purchasePrice || 0),
            override: Boolean(body.marginOverride),
            overrideReason: body.overrideReason || ''
          });
          if (!guard.allowed) {
            return reply.code(400).send({ success: false, productId: id, ...guard });
          }
        }
      }

      const sets = ['updatedAt = CURRENT_TIMESTAMP'];
      const args = [];
      if (pluCode !== undefined) { sets.push('plu_code = ?'); args.push(pluCode); }
      if (imageUrl !== undefined) { sets.push('image_url = ?'); args.push(imageUrl); }
      if (name !== undefined) { sets.push('name = ?'); args.push(name); }
      if (nameAr !== undefined) { sets.push('name_ar = ?'); args.push(nameAr); }
      if (sellingPrice !== undefined) { sets.push('sellingPrice = ?'); args.push(sellingPrice); }
      if (purchasePrice !== undefined) { sets.push('purchasePrice = ?'); args.push(purchasePrice); sets.push('unitCost = ?'); args.push(purchasePrice); }
      if (isWeighed !== undefined) { sets.push('is_weighed_item = ?'); args.push(isWeighed); }
      args.push(id);

      await db.execute({
        sql: `UPDATE Product SET ${sets.join(', ')} WHERE id = ?`,
        args
      });

      if (sellingPrice !== undefined && existingRow && Math.abs(sellingPrice - Number(existingRow.sellingPrice || 0)) > 0.0001) {
        await enqueuePriceChange(db, {
          productId: id,
          productName: name || existingRow.name || id,
          barcode: existingRow.barcode || null,
          oldPrice: Number(existingRow.sellingPrice || 0),
          newPrice: sellingPrice,
          source: 'PRODUCE_BATCH',
          changedBy: request.manager?.name || 'MANAGER'
        }).catch(() => {});
      }

      if (isWeighed === 0) {
        await db.execute({
          sql: `DELETE FROM QuickProduct WHERE productId = ? OR id = ?`,
          args: [id, `qp_${id}`]
        }).catch(() => { });
      }

      // Broadcast update
      if (fastify.websocketServer?.clients) {
        fastify.websocketServer.clients.forEach((client) => {
          if (client.readyState === 1) {
            client.send(JSON.stringify({
              type: 'PRODUCE_PRICES_UPDATED',
              itemId: id,
              updates: [{
                id,
                plu_code: pluCode,
                image_url: imageUrl,
                name_ar: nameAr,
                sellingPrice,
                is_weighed_item: isWeighed
              }],
              timestamp: Date.now()
            }));
          }
        });
      }

      return {
        success: true,
        message: 'Produce item updated successfully',
        id,
        plu_code: pluCode,
        image_url: imageUrl,
        name_ar: nameAr,
        sellingPrice
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.code(500).send({ error: 'Failed to update produce item', details: err?.message });
    }
  });

  // 18. Quick Add Weighed Produce Item
  fastify.post('/api/products/produce/add', { preHandler: managerAuth }, async (request, reply) => {
    try {
      const body = request.body || {};
      const name = String(body.name || '').trim();
      if (!name) return reply.code(400).send({ error: 'Product name required' });

      const id = body.id || `veg_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      const barcode = body.barcode ? String(body.barcode).trim() : id;
      const pluCode = body.plu_code ? String(body.plu_code).trim() : null;
      const imageUrl = body.image_url ? String(body.image_url).trim() : null;
      const nameAr = body.name_ar ? String(body.name_ar).trim() : null;
      const sellingPrice = Number(body.sellingPrice || 0);
      const purchasePrice = Number(body.purchasePrice || 0);
      const unitCost = Number(body.unitCost || purchasePrice);
      const isWeighed = body.is_weighed_item !== undefined ? Boolean(body.is_weighed_item) : true;
      const category = 'PRODUCE';
      const vatRate = 0.0;

      await db.transaction(async (tx) => {
        const existingRes = await tx.execute({
          sql: `SELECT stockQuantity, tenantId FROM Product WHERE id = ? LIMIT 1`,
          args: [id]
        });
        const existingProd = existingRes.rows?.[0] || null;
        await tx.execute({
          sql: `INSERT INTO Product (id, barcode, name, name_ar, plu_code, image_url, sellingPrice, purchasePrice, unitCost, stockQuantity, minThreshold, maxThreshold, category, vatRate, is_weighed_item, updatedAt)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 9999, 10, 100, ?, ?, ?, CURRENT_TIMESTAMP)
                ON CONFLICT(id) DO UPDATE SET
                  name = excluded.name,
                  name_ar = excluded.name_ar,
                  plu_code = excluded.plu_code,
                  image_url = excluded.image_url,
                  barcode = excluded.barcode,
                  sellingPrice = excluded.sellingPrice,
                  purchasePrice = excluded.purchasePrice,
                  unitCost = excluded.unitCost,
                  category = excluded.category,
                  vatRate = excluded.vatRate,
                  is_weighed_item = excluded.is_weighed_item,
                  updatedAt = CURRENT_TIMESTAMP`,
          args: [id, barcode, name, nameAr, pluCode, imageUrl, sellingPrice, purchasePrice, unitCost, category, vatRate, isWeighed ? 1 : 0]
        });

        if (!existingProd) {
          await recordStockMovement(tx, {
            tenantId: 'tenant_askar_01',
            productId: id,
            deltaQty: 9999,
            balanceBefore: 0,
            balanceAfter: 9999,
            reasonCode: 'ADJUSTMENT',
            refType: 'PRODUCE_ADD',
            actorId: 'Manager'
          });
        }

        if (pluCode && isWeighed) {
          await tx.execute({
            sql: `INSERT INTO QuickProduct (id, productId, category, sortOrder, updatedAt)
                  VALUES (?, ?, 'PRODUCE', ?, CURRENT_TIMESTAMP)
                  ON CONFLICT(productId) DO UPDATE SET
                    category = excluded.category,
                    sortOrder = excluded.sortOrder,
                    updatedAt = CURRENT_TIMESTAMP`,
            args: [`qp_${id}`, id, parseInt(pluCode, 10) || 50]
          }).catch(() => { });
        }

        await tx.execute({
          sql: `INSERT INTO StoreInventory (id, storeId, productId, sellingPrice, unitCost, stockQuantity, updated_at)
                VALUES (?, ?, ?, ?, ?, 9999, CURRENT_TIMESTAMP)
                ON CONFLICT(storeId, productId) DO UPDATE SET
                  sellingPrice = excluded.sellingPrice,
                  unitCost = excluded.unitCost,
                  updated_at = CURRENT_TIMESTAMP`,
          args: [`si_store_askar_01_${id}`, 'store_askar_01', id, sellingPrice, unitCost]
        });
      });

      // Broadcast produce addition to connected hardware terminals
      if (fastify.websocketServer) {
        fastify.websocketServer.clients.forEach((c) => {
          if (c.readyState === 1) {
            c.send(JSON.stringify({
              type: 'PRODUCE_PRICES_UPDATED',
              itemId: id,
              plu_code: pluCode,
              is_weighed_item: isWeighed,
              name,
              sellingPrice
            }));
          }
        });
      }

      return {
        success: true,
        product: {
          id,
          name,
          barcode,
          plu_code: pluCode,
          image_url: imageUrl,
          name_ar: nameAr,
          sellingPrice,
          purchasePrice,
          unitCost,
          is_weighed_item: isWeighed,
          category
        }
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.code(500).send({ error: 'Failed to add produce item', details: err?.message });
    }
  });

  // 19. Immutable Stock Movement History Logbook (Shared by Plan 1 Stock & Qty + Plan 2+ Audit)
  const handleGetStockMovements = async (request, reply) => {
    try {
      const { productId, reasonCode, limit = '150' } = request.query || {};
      const maxRows = Math.min(Math.max(parseInt(limit, 10) || 150, 1), 500);
      const conditions = ['1=1'];
      const args = [];
      if (productId) {
        conditions.push('sm.productId = ?');
        args.push(String(productId).trim());
      }
      if (reasonCode && String(reasonCode).toUpperCase() !== 'ALL') {
        conditions.push('sm.reasonCode = ?');
        args.push(String(reasonCode).toUpperCase().trim());
      }
      args.push(maxRows);

      const res = await db.execute({
        sql: `
          SELECT
            sm.id,
            sm.productId,
            COALESCE(p.name, sm.productId) as productName,
            p.barcode as barcode,
            sm.deltaQty,
            sm.balanceBefore,
            sm.balanceAfter,
            sm.reasonCode,
            sm.refType,
            sm.refId,
            sm.actorId,
            sm.terminalId,
            sm.createdAt
          FROM StockMovement sm
          LEFT JOIN Product p ON p.id = sm.productId
          WHERE ${conditions.join(' AND ')}
          ORDER BY sm.createdAt DESC
          LIMIT ?
        `,
        args
      });

      return {
        success: true,
        count: (res.rows || []).length,
        movements: res.rows || []
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.code(500).send({ success: false, error: 'Failed to fetch stock movements', details: err?.message });
    }
  };
  fastify.get('/api/products/stock-movements', { preHandler: managerAuth }, handleGetStockMovements);
  fastify.get('/api/stock-movements', { preHandler: managerAuth }, handleGetStockMovements);
}
