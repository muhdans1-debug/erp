import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { db, dataDir, recordStockMovement } from '../db.js';
import { isManagerAuthorized, managerAuth } from '../middleware/auth.js';
import { recordFinancialAudit } from '../services/financialAuditService.js';
import { computeFifoAllocation } from '../services/srmService.js';
import {
  ensureStockInSchema,
  VALID_ENTRY_MODES,
  isPerishableCategory,
  round3,
  computeWeightedAverageCost,
  computeLineTotals,
  validateThreeWayMatch,
  resolveBarcodeWithAlias,
  sha256Hex,
  extractBillWithGeminiVision,
  getStockInCapabilities,
  mirrorBillToCloudIfConfigured,
  matchDistributorByPhone,
  sendPriceCreepWhatsAppAlert,
  sendPdcMaturityReminders
} from '../services/stockInService.js';
import { parseUniversalBarcode } from '../shared/barcodeStandards.js';
import { validatePriceChange, enqueuePriceChange, broadcastCatalogUpdated } from '../services/stockHandlingService.js';
import { mirrorProductToCloud } from '../services/cloudSync.js';

const activeCaptureSessions = new Map(); // token -> { grnId, distributorId, expiresAt }

function getBillsDir() {
  const dir = path.join(dataDir || process.cwd(), 'bills');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {}
  return dir;
}

function getStockInCashCap() {
  const val = Number(process.env.STOCK_IN_CASH_CAP_BHD || 30);
  return Number.isFinite(val) && val > 0 ? val : 30;
}

function parseImagePayload(rawDataUrl = '') {
  const str = String(rawDataUrl || '').trim();
  const match = str.match(/^data:(image\/[a-zA-Z0-9.+-]+|application\/pdf);base64,(.+)$/);
  if (match) {
    return { mimeType: match[1], base64: match[2], buffer: Buffer.from(match[2], 'base64') };
  }
  if (/^[A-Za-z0-9+/=\r\n]+$/.test(str) && str.length > 64) {
    return { mimeType: 'image/jpeg', base64: str, buffer: Buffer.from(str, 'base64') };
  }
  return null;
}

function extForMime(mimeType = '') {
  if (mimeType.includes('png')) return '.png';
  if (mimeType.includes('webp')) return '.webp';
  if (mimeType.includes('pdf')) return '.pdf';
  return '.jpg';
}

export default async function stockInRoutes(fastify) {
  await ensureStockInSchema(db).catch((err) => {
    fastify.log.warn({ err }, 'StockIn schema check warning');
  });

  // Self-learning Bill-Text -> Barcode / SKU alias memory
  await db.execute(`
    CREATE TABLE IF NOT EXISTS SupplierBillAlias (
      id TEXT PRIMARY KEY,
      distributorId TEXT,
      billTextNorm TEXT NOT NULL,
      billTextRaw TEXT,
      productId TEXT NOT NULL,
      barcode TEXT,
      packMultiplier REAL DEFAULT 1,
      hitCount INTEGER DEFAULT 1,
      createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
      updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `).catch(() => {});

  const normBillText = (v) => String(v || '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
  const billTokenScore = (billText, query) => {
    const qNorm = normBillText(query);
    const bNorm = normBillText(billText);
    if (!qNorm || !bNorm) return 0;
    if (qNorm === bNorm) return 100;
    if (bNorm.includes(qNorm) || qNorm.includes(bNorm)) return 80;
    const qTokens = qNorm.split(' ').filter((t) => t.length >= 2);
    const bTokens = bNorm.split(' ').filter((t) => t.length >= 2);
    if (!qTokens.length || !bTokens.length) return 0;
    let hits = 0;
    for (const qt of qTokens) {
      if (bTokens.some((bt) => bt === qt || (qt.length >= 3 && (bt.startsWith(qt) || qt.startsWith(bt))))) {
        hits++;
      }
    }
    return Math.round((hits / qTokens.length) * 70);
  };

  // ── 0. Live Automation Capabilities (OCR / R2 / WhatsApp / Cash Cap) ────────
  fastify.get('/api/stock-in/capabilities', async (_request, reply) => {
    return reply.send({ success: true, ...getStockInCapabilities() });
  });

  // 1-Tap Price-Creep Retail Price Approval
  fastify.post('/api/stock-in/products/:id/approve-price', { preHandler: managerAuth }, async (request, reply) => {
    const productId = String(request.params?.id || '').trim();
    const newPrice = round3(Number(request.body?.newSellingPrice));
    if (!productId || !Number.isFinite(newPrice) || newPrice <= 0) {
      return reply.code(400).send({ success: false, error: 'Valid productId and positive newSellingPrice required' });
    }
    const pRes = await db.execute({ sql: `SELECT id, name, barcode, sellingPrice, purchasePrice FROM Product WHERE id = ? LIMIT 1`, args: [productId] });
    const prod = pRes.rows?.[0];
    if (!prod) return reply.code(404).send({ success: false, error: 'Product not found' });
    const oldPrice = round3(prod.sellingPrice || 0);
    const guard = validatePriceChange({
      oldPrice,
      newPrice,
      costPrice: round3(prod.purchasePrice || 0),
      override: Boolean(request.body?.marginOverride),
      overrideReason: request.body?.overrideReason || ''
    });
    if (!guard.allowed) {
      return reply.code(400).send({ success: false, ...guard });
    }
    const now = new Date().toISOString();
    await db.execute({
      sql: `UPDATE Product SET sellingPrice = ?, updatedAt = ? WHERE id = ?`,
      args: [newPrice, now, productId]
    });
    await enqueuePriceChange(db, {
      productId,
      productName: prod.name,
      barcode: prod.barcode || null,
      oldPrice,
      newPrice,
      source: 'PRICE_CREEP_APPROVE',
      changedBy: request.manager?.name || 'MANAGER'
    }).catch(() => {});
    const updatedRes = await db.execute({ sql: `SELECT * FROM Product WHERE id = ? LIMIT 1`, args: [productId] }).catch(() => ({ rows: [] }));
    const updatedProd = updatedRes.rows?.[0];
    if (updatedProd) {
      broadcastCatalogUpdated(fastify, updatedProd);
      mirrorProductToCloud(updatedProd).catch(() => {});
    }
    void recordFinancialAudit({
      actorId: request.manager?.name || 'MANAGER',
      actorRole: 'MANAGER',
      terminalId: request.headers?.['x-terminal-id'] || 'T1',
      action: 'PRICE_CREEP_APPROVED',
      entityType: 'PRODUCT',
      entityId: productId,
      amountBhd: round3(newPrice - oldPrice),
      beforeState: { sellingPrice: oldPrice, purchasePrice: round3(prod.purchasePrice || 0) },
      afterState: { sellingPrice: newPrice },
      reasonCode: 'STOCK_IN_REPRICE'
    }).catch(() => {});
    return reply.send({ success: true, productId, oldSellingPrice: oldPrice, newSellingPrice: newPrice });
  });

  // ── 1. Barcode Alias Engine (Piece ↔ 6-Pack ↔ Outer Carton) ─────────────────
  fastify.get('/api/stock-in/barcode/:barcode', async (request, reply) => {
    const code = String(request.params?.barcode || '').trim();
    const resolved = await resolveBarcodeWithAlias(db, code);
    if (!resolved) {
      return reply.code(404).send({
        success: false,
        error: `Barcode "${code}" not found`,
        unknownBarcode: code,
        barcodeMeta: parseUniversalBarcode(code)
      });
    }
    return reply.send({ success: true, ...resolved });
  });

  // Auto-enrich unknown EAN/UPC barcodes from OpenFoodFacts (EN/AR + brand + image + category)
  fastify.get('/api/stock-in/barcode-enrich/:barcode', async (request, reply) => {
    const meta = parseUniversalBarcode(String(request.params?.barcode || '').trim());
    const ean = meta.ean13 || (/^\d{8,14}$/.test(meta.raw) ? meta.raw : null);
    if (!ean) return reply.send({ success: true, found: false, barcodeMeta: meta });
    try {
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), 4500);
      const r = await fetch(`https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(ean)}.json?fields=product_name,product_name_en,product_name_ar,brands,categories_tags,image_front_small_url,image_url,quantity`, {
        signal: ac.signal
      });
      clearTimeout(t);
      if (!r.ok) return reply.send({ success: true, found: false, barcodeMeta: meta });
      const data = await r.json();
      const p = data?.product;
      if (data?.status !== 1 || !p) return reply.send({ success: true, found: false, barcodeMeta: meta });
      const name = String(p.product_name_en || p.product_name || p.product_name_ar || '').trim();
      const brand = String(p.brands || '').split(',')[0].trim();
      const qtyLabel = String(p.quantity || '').trim();
      let fullName = brand && name && !name.toLowerCase().includes(brand.toLowerCase()) ? `${brand} ${name}` : (name || brand);
      if (qtyLabel && fullName && !fullName.toLowerCase().includes(qtyLabel.toLowerCase())) {
        fullName = `${fullName} ${qtyLabel}`;
      }
      const tags = Array.isArray(p.categories_tags) ? p.categories_tags.join(' ').toLowerCase() : '';
      let suggestedCategory = 'Dry Grocery';
      if (tags.includes('dairy') || tags.includes('milk') || tags.includes('yogurt') || tags.includes('cheese')) suggestedCategory = 'Dairy';
      else if (tags.includes('bread') || tags.includes('bakery') || tags.includes('pastry')) suggestedCategory = 'Bakery';
      else if (tags.includes('beverage') || tags.includes('drink') || tags.includes('juice') || tags.includes('soda') || tags.includes('water')) suggestedCategory = 'Beverages';
      else if (tags.includes('meat') || tags.includes('chilled') || tags.includes('frozen')) suggestedCategory = 'Chilled';
      else if (tags.includes('fruit') || tags.includes('vegetable') || tags.includes('produce')) suggestedCategory = 'Produce';

      return reply.send({
        success: true,
        found: Boolean(fullName),
        name: fullName,
        brand,
        arabicName: p.product_name_ar || null,
        category: suggestedCategory,
        imageUrl: p.image_front_small_url || p.image_url || null,
        quantity: qtyLabel || null,
        barcodeMeta: meta
      });
    } catch {
      return reply.send({ success: true, found: false, barcodeMeta: meta });
    }
  });

  // Gemini Vision AI Pack-Photo Recognition (for local GCC/Indian items missing from OpenFoodFacts)
  fastify.post('/api/stock-in/barcode-enrich/ai-photo', async (request, reply) => {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return reply.code(400).send({ success: false, error: 'GEMINI_API_KEY not configured on server.' });
    }
    const parsed = parseImagePayload(request.body?.dataUrl || '');
    if (!parsed) {
      return reply.code(400).send({ success: false, error: 'Valid image dataUrl required.' });
    }
    const prompt = [
      'You are a supermarket product catalog assistant in Bahrain.',
      'Read this product packaging photo and return ONLY raw JSON:',
      '{ "name": string, "arabicName": string|null, "brand": string|null, "category": "Dairy"|"Bakery"|"Beverages"|"Chilled"|"Produce"|"Dry Grocery", "size": string|null }',
      'Include size/volume inside name when visible (e.g. "Almarai Fresh Milk 2L"). No markdown fences.'
    ].join('\n');
    const models = [process.env.GEMINI_OCR_MODEL, 'gemini-3-flash-preview', 'gemini-3.1-flash-lite', 'gemini-flash-latest'].filter(Boolean);
    for (const model of models) {
      try {
        const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: parsed.mimeType, data: parsed.base64 } }] }],
            generationConfig: { response_mime_type: 'application/json', temperature: 0.1 }
          })
        });
        if (!res.ok) continue;
        const data = await res.json();
        const raw = (data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}').replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();
        const obj = JSON.parse(raw);
        return reply.send({ success: true, model, product: obj });
      } catch {}
    }
    return reply.code(502).send({ success: false, error: 'AI pack recognition unavailable right now.' });
  });

  fastify.post('/api/stock-in/products/:id/aliases', { preHandler: managerAuth }, async (request, reply) => {
    const productId = String(request.params?.id || '').trim();
    const { barcode, multiplier = 1, label = 'CARTON' } = request.body || {};
    const cleanBarcode = String(barcode || '').trim();
    const mult = Number(multiplier);
    if (!productId || !cleanBarcode || !Number.isFinite(mult) || mult <= 0) {
      return reply.code(400).send({ success: false, error: 'Valid productId, barcode, and positive multiplier required' });
    }
    const id = `balias_${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    await db.execute({
      sql: `INSERT INTO ProductBarcodeAlias (id, productId, barcode, multiplier, label, createdAt)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(barcode) DO UPDATE SET productId = excluded.productId, multiplier = excluded.multiplier, label = excluded.label`,
      args: [id, productId, cleanBarcode, mult, String(label || 'CARTON').toUpperCase(), now]
    });
    return reply.send({ success: true, alias: { id, productId, barcode: cleanBarcode, multiplier: mult, label } });
  });

  // ── 2. Distributor CRM, Catalog Sheet & AP Ledger (Khata-in-Reverse) ────────
  fastify.get('/api/stock-in/suppliers/:id/catalog', async (request, reply) => {
    const distributorId = String(request.params?.id || '').trim();
    const res = await db.execute({
      sql: `SELECT p.id, p.name, p.barcode, p.category, p.stockQuantity, p.purchasePrice, p.sellingPrice,
                   COALESCE(dp.casePackSize, 1) AS casePackSize,
                   COALESCE(dp.lastUnitCost, p.purchasePrice, 0) AS lastUnitCost,
                   COALESCE(dp.avgCostWac, p.purchasePrice, 0) AS avgCostWac,
                   dp.supplierSku, dp.lastBillDate,
                   COALESCE(dp.deliveryCount, 0) AS deliveryCount
            FROM Product p
            LEFT JOIN DistributorProduct dp ON dp.productId = p.id AND dp.distributorId = ?
            WHERE p.distributorId = ? OR dp.distributorId = ?
            ORDER BY COALESCE(dp.deliveryCount, 0) DESC, p.name ASC`,
      args: [distributorId, distributorId, distributorId]
    });
    const items = (res.rows || []).map((r) => ({
      ...r,
      isPerishable: isPerishableCategory(r.category, r.name)
    }));
    return reply.send({ success: true, distributorId, count: items.length, items });
  });

  fastify.get('/api/stock-in/suppliers/:id/ledger', async (request, reply) => {
    const distributorId = String(request.params?.id || '').trim();
    const distRes = await db.execute({ sql: `SELECT * FROM Distributor WHERE id = ? LIMIT 1`, args: [distributorId] });
    const distributor = distRes.rows?.[0] || null;
    if (!distributor) return reply.code(404).send({ success: false, error: 'Distributor not found' });

    const ledgerRes = await db.execute({
      sql: `SELECT * FROM SupplierLedger WHERE distributorId = ? ORDER BY createdAt DESC LIMIT 100`,
      args: [distributorId]
    });
    const entries = ledgerRes.rows || [];
    const fifo = computeFifoAllocation(entries);
    const balanceOwed = fifo.totalRemaining;

    // AP Aging buckets across FIFO remaining unpaid invoice amounts
    const nowMs = Date.now();
    let bucket0to7 = 0;
    let bucket8to30 = 0;
    let bucket30plus = 0;
    for (const r of fifo.openBills) {
      const ageDays = Math.floor((nowMs - new Date(r.createdAt).getTime()) / 86400000);
      if (ageDays <= 7) bucket0to7 += Number(r.remaining);
      else if (ageDays <= 30) bucket8to30 += Number(r.remaining);
      else bucket30plus += Number(r.remaining);
    }

    const pdcRes = await db.execute({
      sql: `SELECT * FROM SupplierPdcCheque WHERE distributorId = ? AND status = 'PENDING' ORDER BY maturityDate ASC`,
      args: [distributorId]
    });

    const grnRes = await db.execute({
      sql: `SELECT id, supplierInvoiceNo, entryMode, status, declaredInvoiceTotal, rtvTotal, paymentMode, createdAt, postedAt
            FROM GoodsReceipt WHERE distributorId = ? ORDER BY createdAt DESC LIMIT 20`,
      args: [distributorId]
    });

    return reply.send({
      success: true,
      distributor,
      balanceOwed,
      aging: {
        days0to7: round3(bucket0to7),
        days8to30: round3(bucket8to30),
        days30plus: round3(bucket30plus)
      },
      pendingCheques: pdcRes.rows || [],
      recentGrns: grnRes.rows || [],
      entries
    });
  });

  fastify.post('/api/stock-in/suppliers/:id/payments', async (request, reply) => {
    const distributorId = String(request.params?.id || '').trim();
    const {
      amount,
      paymentMethod = 'CASH_TILL', // CASH_TILL | BENEFIT_PAY | BANK | CHEQUE_PDC
      reference = '',
      chequeNo = null,
      bankName = null,
      maturityDate = null,
      billAttachmentId = null
    } = request.body || {};

    const payAmount = round3(Number(amount));
    if (!Number.isFinite(payAmount) || payAmount <= 0) {
      return reply.code(400).send({ success: false, error: 'Valid positive payment amount required' });
    }

    const method = String(paymentMethod || 'CASH_TILL').toUpperCase();
    const cashCap = getStockInCashCap();
    if (method === 'CASH_TILL' && payAmount > cashCap) {
      const auth = await isManagerAuthorized(request);
      if (!auth?.authorized) {
        return reply.code(403).send({
          success: false,
          requiresManagerPin: true,
          error: `Manager PIN required for supplier till payouts above BD ${cashCap.toFixed(3)}`
        });
      }
    }

    const distRes = await db.execute({ sql: `SELECT id, name FROM Distributor WHERE id = ? LIMIT 1`, args: [distributorId] });
    if (!distRes.rows?.length) return reply.code(404).send({ success: false, error: 'Distributor not found' });

    const now = new Date().toISOString();
    const ledgerId = `sleg_${crypto.randomUUID().slice(0, 10)}`;
    const statements = [
      {
        sql: `INSERT INTO SupplierLedger (id, tenantId, distributorId, entryType, amount, paymentMethod, reference, createdBy, createdAt)
              VALUES (?, 'tenant_askar_01', ?, 'PAYMENT', ?, ?, ?, ?, ?)`,
        args: [ledgerId, distributorId, -payAmount, method, reference || `Supplier payment (${method})`, request.manager?.name || 'STAFF', now]
      }
    ];

    let pdcId = null;
    if (method === 'CHEQUE_PDC') {
      if (!chequeNo || !maturityDate) {
        return reply.code(400).send({ success: false, error: 'chequeNo and maturityDate are required for CHEQUE_PDC' });
      }
      pdcId = `pdc_${crypto.randomUUID().slice(0, 8)}`;
      statements.push({
        sql: `INSERT INTO SupplierPdcCheque (id, distributorId, chequeNo, bankName, amount, maturityDate, status, notes, createdAt)
              VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`,
        args: [pdcId, distributorId, String(chequeNo), bankName || null, payAmount, String(maturityDate), reference || null, now]
      });
    }

    await db.batch(statements);

    void recordFinancialAudit({
      actorId: request.manager?.name || 'STAFF',
      actorRole: request.manager ? 'MANAGER' : 'STAFF',
      terminalId: request.headers?.['x-terminal-id'] || 'T1',
      action: 'SUPPLIER_PAYMENT',
      entityType: 'DISTRIBUTOR',
      entityId: distributorId,
      amountBhd: -payAmount,
      afterState: { ledgerId, paymentMethod: method, chequeNo, maturityDate, pdcId, billAttachmentId },
      reasonCode: reference || method
    }).catch(() => {});

    return reply.send({ success: true, ledgerId, pdcId, paidAmount: payAmount, paymentMethod: method });
  });

  fastify.get('/api/stock-in/pdc/upcoming', async (request, reply) => {
    const days = Math.min(90, Math.max(1, Number(request.query?.days || 14)));
    const cutoff = new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
    const res = await db.execute({
      sql: `SELECT p.*, d.name AS distributorName
            FROM SupplierPdcCheque p
            LEFT JOIN Distributor d ON d.id = p.distributorId
            WHERE p.status = 'PENDING' AND p.maturityDate <= ?
            ORDER BY p.maturityDate ASC`,
      args: [cutoff]
    });
    return reply.send({ success: true, days, count: (res.rows || []).length, cheques: res.rows || [] });
  });

  fastify.post('/api/stock-in/pdc/send-reminders', { preHandler: managerAuth }, async (request, reply) => {
    const days = Math.min(30, Math.max(1, Number(request.body?.daysAhead || 3)));
    const result = await sendPdcMaturityReminders(db, days);
    return reply.send({ success: true, ...result });
  });

  // ── 3. Multi-Device Bill Photo Hub (QR Phone-Snap + Scanner + Inbox) ────────
  const storeBillUpload = async ({ dataUrl, fileName, sourceDevice, distributorId, grnId, sessionToken }) => {
    const parsed = parseImagePayload(dataUrl);
    if (!parsed || !parsed.buffer?.length) {
      return { error: 'Invalid image/PDF payload', statusCode: 400 };
    }
    const sha256Hash = sha256Hex(parsed.buffer);
    const dupRes = await db.execute({
      sql: `SELECT id, grnId, distributorId, createdAt FROM BillAttachment WHERE sha256Hash = ? LIMIT 1`,
      args: [sha256Hash]
    });
    if (dupRes.rows?.length) {
      return {
        error: `Duplicate bill photo detected (already uploaded as ${dupRes.rows[0].id}).`,
        duplicate: true,
        existing: dupRes.rows[0],
        statusCode: 409
      };
    }

    const id = `bill_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`;
    const ext = extForMime(parsed.mimeType);
    const safeFileName = `${id}${ext}`;
    const fullPath = path.join(getBillsDir(), safeFileName);
    fs.writeFileSync(fullPath, parsed.buffer);
    const now = new Date().toISOString();

    await db.execute({
      sql: `INSERT INTO BillAttachment (id, tenantId, grnId, distributorId, sessionToken, sourceDevice, fileName, mimeType, localPath, fileSizeBytes, sha256Hash, ocrStatus, createdAt)
            VALUES (?, 'tenant_askar_01', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)`,
      args: [
        id,
        grnId || null,
        distributorId || null,
        sessionToken || null,
        String(sourceDevice || 'POS_CAMERA').toUpperCase(),
        fileName || safeFileName,
        parsed.mimeType,
        fullPath,
        parsed.buffer.length,
        sha256Hash,
        now
      ]
    });

    // Non-blocking optional Cloudflare R2 cloud mirror for Owner remote viewing
    void mirrorBillToCloudIfConfigured({ id, buffer: parsed.buffer, mimeType: parsed.mimeType, fileName: safeFileName })
      .then((res) => {
        if (res?.mirrored && res.r2Url) {
          return db.execute({ sql: `UPDATE BillAttachment SET r2Url = ? WHERE id = ?`, args: [res.r2Url, id] });
        }
      })
      .catch(() => {});

    return {
      ok: true,
      attachment: {
        id,
        grnId: grnId || null,
        distributorId: distributorId || null,
        sourceDevice: String(sourceDevice || 'POS_CAMERA').toUpperCase(),
        fileName: fileName || safeFileName,
        mimeType: parsed.mimeType,
        fileSizeBytes: parsed.buffer.length,
        sha256Hash,
        ocrStatus: 'PENDING',
        imageUrl: `/api/stock-in/bills/${id}/image`,
        createdAt: now
      }
    };
  };

  fastify.post('/api/stock-in/capture-sessions', async (request, reply) => {
    const { grnId = null, distributorId = null } = request.body || {};
    const token = crypto.randomBytes(8).toString('hex');
    const expiresAt = Date.now() + 20 * 60 * 1000;
    activeCaptureSessions.set(token, { grnId, distributorId, expiresAt });
    return reply.send({
      success: true,
      token,
      expiresAt: new Date(expiresAt).toISOString(),
      snapPath: `/stock-in/snap/${token}`
    });
  });

  fastify.get('/stock-in/snap/:token', async (request, reply) => {
    const token = String(request.params?.token || '');
    const session = activeCaptureSessions.get(token);
    if (!session || session.expiresAt < Date.now()) {
      return reply.type('text/html').code(404).send('<h3>Session expired. Generate a new QR code on POS.</h3>');
    }
    const html = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Askar Bill Snap</title><style>body{background:#0b090a;color:#f8f9fa;font-family:system-ui;padding:24px;text-align:center}
.btn{display:inline-block;background:#10b981;color:#052e16;font-weight:800;padding:16px 28px;border-radius:14px;border:0;font-size:18px;margin-top:16px}
input[type=file]{display:none}#msg{margin-top:16px;font-size:15px}</style></head>
<body><h2>Snap Distributor Bill</h2><p>Take a sharp photo — it appears live on the POS screen.</p>
<label class="btn">Open Camera / Upload<input id="f" type="file" accept="image/*" capture="environment" multiple/></label>
<div id="msg"></div><script>
const f=document.getElementById('f'),msg=document.getElementById('msg');
f.onchange=async()=>{for(const file of f.files){msg.textContent='Uploading '+file.name+'...';
const r=new FileReader();r.onload=async()=>{const res=await fetch('/api/stock-in/capture-sessions/${token}/upload',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({dataUrl:r.result,fileName:file.name})});
const j=await res.json();msg.textContent=j.success?'Sent! Ready for next page.':'Error: '+(j.error||'failed');};r.readAsDataURL(file);}};
</script></body></html>`;
    return reply.type('text/html').send(html);
  });

  fastify.post('/api/stock-in/capture-sessions/:token/upload', async (request, reply) => {
    const token = String(request.params?.token || '');
    const session = activeCaptureSessions.get(token);
    if (!session || session.expiresAt < Date.now()) {
      return reply.code(404).send({ success: false, error: 'Capture session expired or invalid' });
    }
    const { dataUrl, fileName } = request.body || {};
    const out = await storeBillUpload({
      dataUrl,
      fileName,
      sourceDevice: 'PHONE_QR',
      distributorId: session.distributorId,
      grnId: session.grnId,
      sessionToken: token
    });
    if (out.error) return reply.code(out.statusCode || 400).send({ success: false, ...out });
    return reply.send({ success: true, ...out });
  });

  fastify.post('/api/stock-in/bills/upload', async (request, reply) => {
    const { dataUrl, fileName, sourceDevice = 'POS_CAMERA', distributorId = null, grnId = null } = request.body || {};
    const out = await storeBillUpload({ dataUrl, fileName, sourceDevice, distributorId, grnId, sessionToken: null });
    if (out.error) return reply.code(out.statusCode || 400).send({ success: false, ...out });
    return reply.send({ success: true, ...out });
  });

  // WhatsApp Forwarded Bill Inbox Bridge (auto-matches distributor by sender phone!)
  fastify.post('/api/stock-in/bills/ingest-whatsapp', async (request, reply) => {
    const { dataUrl, fileName, senderPhone } = request.body || {};
    const matched = await matchDistributorByPhone(db, senderPhone);
    const out = await storeBillUpload({
      dataUrl,
      fileName: fileName || `whatsapp_bill_${Date.now()}.jpg`,
      sourceDevice: 'WHATSAPP',
      distributorId: matched?.id || null,
      grnId: null,
      sessionToken: null
    });
    if (out.error) return reply.code(out.statusCode || 400).send({ success: false, ...out });
    return reply.send({
      success: true,
      matchedDistributor: matched ? { id: matched.id, name: matched.name } : null,
      ...out
    });
  });

  fastify.get('/api/stock-in/bills/pending', async (request, reply) => {
    const res = await db.execute({
      sql: `SELECT b.id, b.grnId, b.distributorId, b.sourceDevice, b.fileName, b.mimeType, b.fileSizeBytes, b.sha256Hash, b.ocrStatus, b.createdAt,
                   d.name AS distributorName
            FROM BillAttachment b
            LEFT JOIN Distributor d ON d.id = b.distributorId
            WHERE b.grnId IS NULL
            ORDER BY b.createdAt DESC LIMIT 50`,
      args: []
    });
    const bills = (res.rows || []).map((b) => ({ ...b, imageUrl: `/api/stock-in/bills/${b.id}/image` }));
    return reply.send({ success: true, count: bills.length, bills });
  });

  fastify.get('/api/stock-in/bills/:id/image', async (request, reply) => {
    const id = String(request.params?.id || '');
    const res = await db.execute({ sql: `SELECT localPath, mimeType FROM BillAttachment WHERE id = ? LIMIT 1`, args: [id] });
    const row = res.rows?.[0];
    if (!row || !row.localPath || !fs.existsSync(row.localPath)) {
      return reply.code(404).send({ success: false, error: 'Bill image not found' });
    }
    return reply.type(row.mimeType || 'image/jpeg').send(fs.readFileSync(row.localPath));
  });

  fastify.delete('/api/stock-in/bills/:id', async (request, reply) => {
    const id = String(request.params?.id || '');
    const res = await db.execute({ sql: `SELECT id, grnId, localPath FROM BillAttachment WHERE id = ? LIMIT 1`, args: [id] });
    const row = res.rows?.[0];
    if (!row) return reply.code(404).send({ success: false, error: 'Bill photo not found' });
    if (row.grnId) {
      const gRes = await db.execute({ sql: `SELECT status FROM GoodsReceipt WHERE id = ? LIMIT 1`, args: [String(row.grnId)] }).catch(() => ({ rows: [] }));
      if (String(gRes.rows?.[0]?.status || '').toUpperCase() === 'POSTED') {
        return reply.code(400).send({ success: false, error: 'Cannot delete a bill photo attached to a posted GRN.' });
      }
    }
    await db.execute({ sql: `DELETE FROM BillAttachment WHERE id = ?`, args: [id] });
    if (row.localPath && fs.existsSync(row.localPath)) {
      try { fs.unlinkSync(row.localPath); } catch {}
    }
    return reply.send({ success: true, deletedId: id });
  });

  fastify.post('/api/stock-in/bills/:id/ocr', async (request, reply) => {
    const id = String(request.params?.id || '');
    const res = await db.execute({ sql: `SELECT * FROM BillAttachment WHERE id = ? LIMIT 1`, args: [id] });
    const row = res.rows?.[0];
    if (!row || !row.localPath || !fs.existsSync(row.localPath)) {
      return reply.code(404).send({ success: false, error: 'Bill image not found' });
    }
    const base64Data = fs.readFileSync(row.localPath).toString('base64');
    const ocr = await extractBillWithGeminiVision({ base64Data, mimeType: row.mimeType || 'image/jpeg' });

    if (ocr.ok) {
      await db.execute({
        sql: `UPDATE BillAttachment SET ocrStatus = 'EXTRACTED', ocrRawJson = ? WHERE id = ?`,
        args: [JSON.stringify(ocr.extracted), id]
      });
      return reply.send({ success: true, mode: ocr.mode, extracted: ocr.extracted });
    }

    await db.execute({
      sql: `UPDATE BillAttachment SET ocrStatus = 'SKIPPED' WHERE id = ?`,
      args: [id]
    }).catch(() => {});
    return reply.send({ success: true, mode: ocr.mode, reason: ocr.reason, extracted: null });
  });

  // ── 4. Unified Draft GRN Engine (All Entry Modes) ───────────────────────────
  const loadFullGrn = async (grnId) => {
    const hRes = await db.execute({ sql: `SELECT * FROM GoodsReceipt WHERE id = ? LIMIT 1`, args: [grnId] });
    const header = hRes.rows?.[0];
    if (!header) return null;
    const lRes = await db.execute({ sql: `SELECT * FROM GoodsReceiptLine WHERE grnId = ? ORDER BY sortOrder ASC`, args: [grnId] });
    const aRes = await db.execute({
      sql: `SELECT id, sourceDevice, fileName, mimeType, fileSizeBytes, sha256Hash, ocrStatus, createdAt FROM BillAttachment WHERE grnId = ? ORDER BY createdAt ASC`,
      args: [grnId]
    });
    return {
      ...header,
      lines: lRes.rows || [],
      attachments: (aRes.rows || []).map((a) => ({ ...a, imageUrl: `/api/stock-in/bills/${a.id}/image` }))
    };
  };

  fastify.get('/api/stock-in/grn', async (request, reply) => {
    const status = request.query?.status ? String(request.query.status).toUpperCase() : null;
    const res = status
      ? await db.execute({ sql: `SELECT * FROM GoodsReceipt WHERE status = ? ORDER BY createdAt DESC LIMIT 100`, args: [status] })
      : await db.execute({ sql: `SELECT * FROM GoodsReceipt ORDER BY createdAt DESC LIMIT 100`, args: [] });
    return reply.send({ success: true, count: (res.rows || []).length, grns: res.rows || [] });
  });

  fastify.get('/api/stock-in/grn/:id', async (request, reply) => {
    const grn = await loadFullGrn(String(request.params?.id || ''));
    if (!grn) return reply.code(404).send({ success: false, error: 'GRN not found' });
    return reply.send({ success: true, grn });
  });

  const resolveProductIdForLine = async (l, distributorId = null) => {
    if (l.productId) return { productId: String(l.productId), multiplier: null };
    const bc = String(l.barcode || '').trim();
    if (bc) {
      const byBc = await db.execute({ sql: `SELECT id FROM Product WHERE barcode = ? LIMIT 1`, args: [bc] }).catch(() => ({ rows: [] }));
      if (byBc.rows?.[0]?.id) return { productId: String(byBc.rows[0].id), multiplier: null };
      const byAlias = await db.execute({ sql: `SELECT productId FROM ProductAlias WHERE aliasBarcode = ? LIMIT 1`, args: [bc] }).catch(() => ({ rows: [] }));
      if (byAlias.rows?.[0]?.productId) return { productId: String(byAlias.rows[0].productId), multiplier: null };
    }
    const nm = String(l.productName || l.name || '').trim();
    const nmNorm = normBillText(nm);
    if (nmNorm) {
      // Self-learning supplier bill alias match (exact distributor first, then any)
      if (distributorId) {
        const ba = await db.execute({
          sql: `SELECT productId, packMultiplier FROM SupplierBillAlias WHERE distributorId = ? AND billTextNorm = ? LIMIT 1`,
          args: [String(distributorId), nmNorm]
        }).catch(() => ({ rows: [] }));
        if (ba.rows?.[0]?.productId) {
          return { productId: String(ba.rows[0].productId), multiplier: Number(ba.rows[0].packMultiplier || 1) };
        }
      }
      const baAny = await db.execute({
        sql: `SELECT productId, packMultiplier FROM SupplierBillAlias WHERE billTextNorm = ? LIMIT 1`,
        args: [nmNorm]
      }).catch(() => ({ rows: [] }));
      if (baAny.rows?.[0]?.productId) {
        return { productId: String(baAny.rows[0].productId), multiplier: Number(baAny.rows[0].packMultiplier || 1) };
      }
    }
    if (nm.length >= 2) {
      const byName = await db.execute({ sql: `SELECT id FROM Product WHERE LOWER(TRIM(name)) = LOWER(?) LIMIT 1`, args: [nm] }).catch(() => ({ rows: [] }));
      if (byName.rows?.[0]?.id) return { productId: String(byName.rows[0].id), multiplier: null };
    }
    return { productId: null, multiplier: null };
  };

  const saveGrnLines = async (grnId, lines = [], distributorId = null) => {
    const stmts = [{ sql: `DELETE FROM GoodsReceiptLine WHERE grnId = ?`, args: [grnId] }];
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      const resolved = await resolveProductIdForLine(l, distributorId);
      const effectiveLine = (resolved.multiplier && (!l.multiplier || Number(l.multiplier) === 1))
        ? { ...l, multiplier: resolved.multiplier }
        : l;
      const c = computeLineTotals(effectiveLine);
      stmts.push({
        sql: `INSERT INTO GoodsReceiptLine (
                id, grnId, productId, barcode, productName, qty, multiplier, focQty, rtvQty,
                unitCost, vatRate, effectiveUnitCost, expiryDate, batchNo, ocrConfidence, sortOrder
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          `grnl_${crypto.randomUUID().slice(0, 10)}`,
          grnId,
          resolved.productId,
          l.barcode || null,
          String(l.productName || l.name || 'Unnamed Item'),
          c.qty,
          c.multiplier,
          c.focQty,
          c.rtvQty,
          c.unitCost,
          c.vatRate,
          c.effectiveUnitCost,
          l.expiryDate || null,
          l.batchNo || null,
          l.ocrConfidence ?? null,
          i
        ]
      });
    }
    await db.batch(stmts);
  };

  fastify.post('/api/stock-in/grn', async (request, reply) => {
    const body = request.body || {};
    const entryMode = VALID_ENTRY_MODES.has(String(body.entryMode || 'VAN_DIRECT').toUpperCase())
      ? String(body.entryMode || 'VAN_DIRECT').toUpperCase()
      : 'VAN_DIRECT';
    const grnId = `grn_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`;
    const now = new Date().toISOString();
    const lines = Array.isArray(body.lines) ? body.lines : [];
    const match = validateThreeWayMatch({
      lines,
      invoiceTotal: body.declaredInvoiceTotal || 0,
      invoiceDiscount: body.discountTotal || 0
    });

    await db.execute({
      sql: `INSERT INTO GoodsReceipt (
              id, tenantId, distributorId, supplierName, poId, supplierInvoiceNo, entryMode, status,
              invoiceDate, dueDate, subtotal, vatTotal, discountTotal, rtvTotal, declaredInvoiceTotal,
              matchVariance, paymentMode, cashPayoutAmount, shiftId, notes, createdBy, createdAt, updatedAt
            ) VALUES (?, 'tenant_askar_01', ?, ?, ?, ?, ?, 'DRAFT', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        grnId,
        body.distributorId || null,
        body.supplierName || null,
        body.poId || null,
        body.supplierInvoiceNo ? String(body.supplierInvoiceNo).trim() : null,
        entryMode,
        body.invoiceDate || now.slice(0, 10),
        body.dueDate || null,
        match.subtotal,
        match.vatTotal,
        match.discount,
        match.rtvTotal,
        match.declaredTotal,
        match.variance,
        String(body.paymentMode || 'CREDIT').toUpperCase(),
        round3(body.cashPayoutAmount || 0),
        body.shiftId || null,
        body.notes || null,
        request.manager?.name || 'STAFF',
        now,
        now
      ]
    });

    if (lines.length > 0) await saveGrnLines(grnId, lines, body.distributorId || null);
    if (Array.isArray(body.attachmentIds) && body.attachmentIds.length > 0) {
      await db.batch(body.attachmentIds.map((aid) => ({
        sql: `UPDATE BillAttachment SET grnId = ?, distributorId = COALESCE(distributorId, ?) WHERE id = ?`,
        args: [grnId, body.distributorId || null, String(aid)]
      })));
    }

    const grn = await loadFullGrn(grnId);
    return reply.send({ success: true, match, grn });
  });

  fastify.put('/api/stock-in/grn/:id', async (request, reply) => {
    const grnId = String(request.params?.id || '');
    const existing = await loadFullGrn(grnId);
    if (!existing) return reply.code(404).send({ success: false, error: 'GRN not found' });
    if (existing.status === 'POSTED') {
      return reply.code(400).send({ success: false, error: 'Posted GRN is immutable and cannot be edited.' });
    }
    const body = request.body || {};
    const lines = Array.isArray(body.lines) ? body.lines : existing.lines;
    const declaredInvoiceTotal = body.declaredInvoiceTotal ?? existing.declaredInvoiceTotal;
    const discountTotal = body.discountTotal ?? existing.discountTotal;
    const match = validateThreeWayMatch({ lines, invoiceTotal: declaredInvoiceTotal, invoiceDiscount: discountTotal });
    const now = new Date().toISOString();

    await db.execute({
      sql: `UPDATE GoodsReceipt
            SET distributorId = ?, supplierName = ?, supplierInvoiceNo = ?, invoiceDate = ?, dueDate = ?,
                subtotal = ?, vatTotal = ?, discountTotal = ?, rtvTotal = ?, declaredInvoiceTotal = ?,
                matchVariance = ?, paymentMode = ?, cashPayoutAmount = ?, notes = ?, updatedAt = ?
            WHERE id = ?`,
      args: [
        body.distributorId ?? existing.distributorId,
        body.supplierName ?? existing.supplierName,
        body.supplierInvoiceNo !== undefined ? (body.supplierInvoiceNo ? String(body.supplierInvoiceNo).trim() : null) : existing.supplierInvoiceNo,
        body.invoiceDate ?? existing.invoiceDate,
        body.dueDate ?? existing.dueDate,
        match.subtotal,
        match.vatTotal,
        match.discount,
        match.rtvTotal,
        match.declaredTotal,
        match.variance,
        body.paymentMode ? String(body.paymentMode).toUpperCase() : existing.paymentMode,
        body.cashPayoutAmount !== undefined ? round3(body.cashPayoutAmount) : existing.cashPayoutAmount,
        body.notes ?? existing.notes,
        now,
        grnId
      ]
    });
    if (Array.isArray(body.lines)) await saveGrnLines(grnId, lines, body.distributorId ?? existing.distributorId);
    if (Array.isArray(body.attachmentIds) && body.attachmentIds.length > 0) {
      await db.batch(body.attachmentIds.map((aid) => ({
        sql: `UPDATE BillAttachment SET grnId = ? WHERE id = ?`,
        args: [grnId, String(aid)]
      })));
    }
    return reply.send({ success: true, match, grn: await loadFullGrn(grnId) });
  });

  // ── 4c. Revise Posted or Draft GRN (Manager PIN Protected + Syncs SupplierLedger) ──
  fastify.put('/api/stock-in/grn/:id/revise', { preHandler: managerAuth }, async (request, reply) => {
    const grnId = String(request.params?.id || '').trim();
    const existing = await loadFullGrn(grnId);
    if (!existing) return reply.code(404).send({ success: false, error: 'GRN not found' });

    const body = request.body || {};
    const lines = Array.isArray(body.lines) ? body.lines : existing.lines;
    const declaredInvoiceTotal = body.declaredInvoiceTotal !== undefined ? Number(body.declaredInvoiceTotal) : Number(existing.declaredInvoiceTotal || 0);
    const discountTotal = body.discountTotal !== undefined ? Number(body.discountTotal) : Number(existing.discountTotal || 0);
    const match = validateThreeWayMatch({ lines, invoiceTotal: declaredInvoiceTotal, invoiceDiscount: discountTotal });
    const now = new Date().toISOString();

    const newDistId = body.distributorId !== undefined ? (body.distributorId || null) : existing.distributorId;
    const newSuppName = body.supplierName !== undefined ? (body.supplierName ? String(body.supplierName).trim() : null) : existing.supplierName;
    const newInvNo = body.supplierInvoiceNo !== undefined ? (body.supplierInvoiceNo ? String(body.supplierInvoiceNo).trim() : null) : existing.supplierInvoiceNo;
    const newInvDate = body.invoiceDate ?? existing.invoiceDate;
    const newDueDate = body.dueDate !== undefined ? (body.dueDate || null) : existing.dueDate;
    const newPayMode = body.paymentMode ? String(body.paymentMode).toUpperCase() : existing.paymentMode;
    const newCashOut = body.cashPayoutAmount !== undefined ? round3(body.cashPayoutAmount) : existing.cashPayoutAmount;
    const newNotes = body.notes !== undefined ? (body.notes || null) : existing.notes;
    const finalTotal = match.declaredTotal > 0 ? match.declaredTotal : round3(match.subtotal + match.vatTotal - match.discount);

    await db.execute({
      sql: `UPDATE GoodsReceipt
            SET distributorId = ?, supplierName = ?, supplierInvoiceNo = ?, invoiceDate = ?, dueDate = ?,
                subtotal = ?, vatTotal = ?, discountTotal = ?, rtvTotal = ?, declaredInvoiceTotal = ?,
                matchVariance = ?, paymentMode = ?, cashPayoutAmount = ?, notes = ?, updatedAt = ?
            WHERE id = ?`,
      args: [
        newDistId, newSuppName, newInvNo, newInvDate, newDueDate,
        match.subtotal, match.vatTotal, match.discount, match.rtvTotal, finalTotal,
        match.variance, newPayMode, newCashOut, newNotes, now, grnId
      ]
    });

    if (Array.isArray(body.lines)) {
      await saveGrnLines(grnId, lines, newDistId);
    }
    if (Array.isArray(body.attachmentIds) && body.attachmentIds.length > 0) {
      await db.batch(body.attachmentIds.map((aid) => ({
        sql: `UPDATE BillAttachment SET grnId = ?, distributorId = COALESCE(?, distributorId) WHERE id = ?`,
        args: [grnId, newDistId, String(aid)]
      })));
    }

    // Keep SupplierLedger INVOICE row synchronized with revised GRN header
    if (String(existing.status || '').toUpperCase() === 'POSTED') {
      await db.execute({
        sql: `UPDATE SupplierLedger
              SET distributorId = COALESCE(?, distributorId),
                  invoiceNo = COALESCE(?, invoiceNo),
                  amount = ?,
                  paymentMethod = ?,
                  dueDate = ?
              WHERE grnId = ? AND entryType = 'INVOICE'`,
        args: [newDistId, newInvNo, finalTotal, newPayMode, newDueDate, grnId]
      }).catch(() => {});
    }

    await recordFinancialAudit({
      actorId: request.manager?.name || 'Manager',
      actorRole: request.manager?.role || 'MANAGER',
      action: 'GRN_REVISED',
      entityType: 'GoodsReceipt',
      entityId: grnId,
      amountBhd: finalTotal,
      beforeState: {
        distributorId: existing.distributorId,
        supplierInvoiceNo: existing.supplierInvoiceNo,
        declaredInvoiceTotal: existing.declaredInvoiceTotal,
        dueDate: existing.dueDate,
        paymentMode: existing.paymentMode
      },
      afterState: {
        distributorId: newDistId,
        supplierInvoiceNo: newInvNo,
        declaredInvoiceTotal: finalTotal,
        dueDate: newDueDate,
        paymentMode: newPayMode
      },
      reasonCode: 'OWNER_BILL_CORRECTION'
    }).catch(() => {});

    return reply.send({ success: true, match, grn: await loadFullGrn(grnId) });
  });

  // ── 4b. Delete Draft GRN (Posted GRNs are immutable!) ───────────────────────
  fastify.delete('/api/stock-in/grn/:id', { preHandler: managerAuth }, async (request, reply) => {
    const grnId = String(request.params?.id || '').trim();
    const existing = await loadFullGrn(grnId);
    if (!existing) return reply.code(404).send({ success: false, error: 'GRN not found' });
    if (String(existing.status || '').toUpperCase() === 'POSTED') {
      return reply.code(400).send({ success: false, error: 'Posted GRN is immutable and cannot be deleted.' });
    }
    const atts = await db.execute({
      sql: `SELECT id, localPath FROM BillAttachment WHERE grnId = ?`,
      args: [grnId]
    }).catch(() => ({ rows: [] }));
    await db.execute({ sql: `DELETE FROM GoodsReceiptLine WHERE grnId = ?`, args: [grnId] });
    await db.execute({ sql: `DELETE FROM SupplierBillApproval WHERE grnId = ? AND status = 'PENDING'`, args: [grnId] }).catch(() => {});
    await db.execute({ sql: `DELETE FROM BillAttachment WHERE grnId = ?`, args: [grnId] }).catch(() => {});
    await db.execute({ sql: `DELETE FROM GoodsReceipt WHERE id = ?`, args: [grnId] });
    for (const a of (atts.rows || [])) {
      if (a.localPath && fs.existsSync(a.localPath)) {
        try { fs.unlinkSync(a.localPath); } catch {}
      }
    }
    return reply.send({ success: true, deletedGrnId: grnId, removedPhotos: (atts.rows || []).length });
  });

  // ── 4b. Bill-to-Barcode Staging Queue & Self-Learning Alias Linking ─────────
  fastify.get('/api/stock-in/bill-lines/pending', async (request, reply) => {
    const q = String(request.query?.q || '').trim();
    const limit = Math.max(5, Math.min(100, parseInt(String(request.query?.limit || 40), 10) || 40));
    const res = await db.execute({
      sql: `SELECT l.id, l.grnId, l.productName, l.barcode, l.qty, l.focQty, l.rtvQty, l.multiplier,
                   l.unitCost, l.vatRate, l.effectiveUnitCost, l.expiryDate,
                   g.distributorId, g.supplierName, g.supplierInvoiceNo, g.invoiceDate, g.status AS grnStatus, g.createdAt
            FROM GoodsReceiptLine l
            INNER JOIN GoodsReceipt g ON g.id = l.grnId
            WHERE (l.productId IS NULL OR l.productId = '')
            ORDER BY g.createdAt DESC, l.sortOrder ASC
            LIMIT 150`,
      args: []
    }).catch(() => ({ rows: [] }));

    const scored = (res.rows || []).map((row) => ({
      ...row,
      matchScore: q ? billTokenScore(row.productName, q) : 0
    }));
    if (q) {
      scored.sort((a, b) => (b.matchScore - a.matchScore) || (new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()));
    }
    return reply.send({ success: true, count: scored.length, lines: scored.slice(0, limit) });
  });

  fastify.post('/api/stock-in/bill-lines/:lineId/link', async (request, reply) => {
    const lineId = String(request.params?.lineId || '').trim();
    const b = request.body || {};
    const barcode = String(b.barcode || '').trim();
    if (!barcode) return reply.code(400).send({ success: false, error: 'Barcode is required.' });

    const lRes = await db.execute({
      sql: `SELECT l.*, g.distributorId, g.supplierName, g.supplierInvoiceNo, g.invoiceDate
            FROM GoodsReceiptLine l
            INNER JOIN GoodsReceipt g ON g.id = l.grnId
            WHERE l.id = ? LIMIT 1`,
      args: [lineId]
    });
    const line = lRes.rows?.[0];
    if (!line) return reply.code(404).send({ success: false, error: 'Bill line not found.' });

    const packMultiplier = Math.max(1, Number(b.packMultiplier || line.multiplier || 1));
    const netUnits = Math.max(0, Number(line.qty || 0) + Number(line.focQty || 0) - Number(line.rtvQty || 0));
    const addedQty = round3(netUnits * packMultiplier);
    const rawLineCost = Number(line.effectiveUnitCost || line.unitCost || 0);
    const pieceCost = packMultiplier > 0 ? round3(rawLineCost / packMultiplier) : round3(rawLineCost);
    const now = new Date().toISOString();

    // Locate existing SKU by explicit productId, barcode, or ProductAlias
    let prod = null;
    if (b.productId) {
      const r = await db.execute({ sql: `SELECT * FROM Product WHERE id = ? LIMIT 1`, args: [String(b.productId)] });
      prod = r.rows?.[0] || null;
    }
    if (!prod) {
      const r = await db.execute({ sql: `SELECT * FROM Product WHERE barcode = ? LIMIT 1`, args: [barcode] });
      prod = r.rows?.[0] || null;
    }
    if (!prod) {
      const ra = await db.execute({ sql: `SELECT p.* FROM ProductAlias a INNER JOIN Product p ON p.id = a.productId WHERE a.aliasBarcode = ? LIMIT 1`, args: [barcode] }).catch(() => ({ rows: [] }));
      prod = ra.rows?.[0] || null;
    }

    let createdNew = false;
    let priceCreep = null;
    if (prod) {
      const beforeQty = round3(Number(prod.stockQuantity || 0));
      const afterQty = round3(beforeQty + addedQty);
      const prevCost = round3(Number(prod.purchasePrice || 0));
      const newWac = computeWeightedAverageCost({
        currentQty: beforeQty,
        currentCost: prevCost,
        receivedBaseQty: addedQty,
        effectiveUnitCost: pieceCost
      });
      await db.execute({
        sql: `UPDATE Product SET stockQuantity = ?, purchasePrice = ?, stockCountStatus = 'COUNTED', costEstimated = CASE WHEN ? > 0 THEN 0 ELSE costEstimated END, updatedAt = ? WHERE id = ?`,
        args: [afterQty, newWac > 0 ? newWac : prevCost, newWac > 0 ? newWac : pieceCost, now, String(prod.id)]
      });
      if (prevCost > 0 && pieceCost > prevCost * 1.02) {
        priceCreep = {
          previousCost: prevCost,
          newCost: pieceCost,
          pct: Number((((pieceCost - prevCost) / prevCost) * 100).toFixed(1))
        };
      }
      prod = { ...prod, stockQuantity: afterQty, purchasePrice: newWac > 0 ? newWac : prevCost };
    } else if (b.createIfMissing !== false) {
      const newId = barcode;
      const cleanName = String(b.productName || line.productName || `Item ${barcode}`).trim();
      const sellPrice = round3(Number(b.sellingPrice || (pieceCost > 0 ? pieceCost * 1.25 : 0)));
      const cat = String(b.category || 'Dry Grocery').trim();
      await db.execute({
        sql: `INSERT INTO Product (id, name, barcode, category, purchasePrice, sellingPrice, stockQuantity, distributorId, tenantId, createdAt, updatedAt)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'tenant_1', ?, ?)`,
        args: [newId, cleanName, barcode, cat, pieceCost, sellPrice, addedQty, line.distributorId || null, now, now]
      });
      prod = { id: newId, name: cleanName, barcode, category: cat, purchasePrice: pieceCost, sellingPrice: sellPrice, stockQuantity: addedQty };
      createdNew = true;
    } else {
      return reply.code(404).send({ success: false, error: 'Product not found for that barcode.' });
    }

    // Link GRN line permanently
    await db.execute({
      sql: `UPDATE GoodsReceiptLine SET productId = ?, barcode = ?, multiplier = ?, effectiveUnitCost = ? WHERE id = ?`,
      args: [String(prod.id), barcode, packMultiplier, pieceCost, lineId]
    });

    // Save self-learning SupplierBillAlias rule (forever automatic next time!)
    const btNorm = normBillText(line.productName);
    if (btNorm) {
      const existingAlias = await db.execute({
        sql: `SELECT id FROM SupplierBillAlias WHERE COALESCE(distributorId, '') = ? AND billTextNorm = ? LIMIT 1`,
        args: [String(line.distributorId || ''), btNorm]
      }).catch(() => ({ rows: [] }));
      if (existingAlias.rows?.[0]?.id) {
        await db.execute({
          sql: `UPDATE SupplierBillAlias SET productId = ?, barcode = ?, packMultiplier = ?, hitCount = hitCount + 1, updatedAt = ? WHERE id = ?`,
          args: [String(prod.id), barcode, packMultiplier, now, String(existingAlias.rows[0].id)]
        }).catch(() => {});
      } else {
        await db.execute({
          sql: `INSERT INTO SupplierBillAlias (id, distributorId, billTextNorm, billTextRaw, productId, barcode, packMultiplier, createdAt, updatedAt)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [`sba_${crypto.randomUUID().slice(0, 10)}`, line.distributorId || null, btNorm, String(line.productName || ''), String(prod.id), barcode, packMultiplier, now, now]
        }).catch(() => {});
      }
    }

    // Update DistributorProduct link if supplier is known
    if (line.distributorId) {
      await db.execute({
        sql: `INSERT INTO DistributorProduct (id, distributorId, productId, casePackSize, lastUnitCost, avgCostWac, lastBillDate, deliveryCount)
              VALUES (?, ?, ?, ?, ?, ?, ?, 1)
              ON CONFLICT(distributorId, productId) DO UPDATE SET
                casePackSize = excluded.casePackSize,
                lastUnitCost = excluded.lastUnitCost,
                avgCostWac = excluded.avgCostWac,
                lastBillDate = excluded.lastBillDate,
                deliveryCount = DistributorProduct.deliveryCount + 1`,
        args: [
          `dp_${crypto.randomUUID().slice(0, 8)}`,
          String(line.distributorId),
          String(prod.id),
          packMultiplier,
          rawLineCost,
          pieceCost,
          line.invoiceDate || now.slice(0, 10)
        ]
      }).catch(() => {});
    }

    return reply.send({
      success: true,
      createdNew,
      aliasSaved: Boolean(btNorm),
      addedQty,
      pieceCost,
      packMultiplier,
      priceCreep,
      product: prod
    });
  });

  fastify.post('/api/stock-in/grn/:id/post', async (request, reply) => {
    const grnId = String(request.params?.id || '');
    const { overrideReason = null, requireBillPhoto = true } = request.body || {};
    const grn = await loadFullGrn(grnId);
    if (!grn) return reply.code(404).send({ success: false, error: 'GRN not found' });
    if (grn.status === 'POSTED') {
      return reply.code(409).send({ success: false, error: 'GRN is already posted.' });
    }
    if (!grn.lines || grn.lines.length === 0) {
      return reply.code(400).send({ success: false, error: 'GRN has no line items.' });
    }

    // GUARD 1: Duplicate (distributorId, supplierInvoiceNo) invoice block
    if (grn.distributorId && grn.supplierInvoiceNo) {
      const dupInv = await db.execute({
        sql: `SELECT id FROM GoodsReceipt WHERE distributorId = ? AND supplierInvoiceNo = ? AND status = 'POSTED' AND id != ? LIMIT 1`,
        args: [grn.distributorId, grn.supplierInvoiceNo, grnId]
      });
      if (dupInv.rows?.length) {
        return reply.code(409).send({
          success: false,
          error: `Duplicate invoice "${grn.supplierInvoiceNo}" already posted as ${dupInv.rows[0].id}.`
        });
      }
    }

    const paymentMode = String(grn.paymentMode || 'CREDIT').toUpperCase();
    const cashPayout = round3(grn.cashPayoutAmount || (paymentMode === 'CASH_TILL' ? grn.declaredInvoiceTotal : 0));

    // GUARD 2: Bill-Before-Cash Rule
    if (paymentMode === 'CASH_TILL' && requireBillPhoto && (!grn.attachments || grn.attachments.length === 0)) {
      return reply.code(400).send({
        success: false,
        error: 'Bill-Before-Cash rule: attach at least 1 bill photo before paying cash from till.'
      });
    }

    // GUARD 3: Till Cash-Out Manager PIN Cap
    const cashCap = getStockInCashCap();
    const auth = await isManagerAuthorized(request);
    if (paymentMode === 'CASH_TILL' && cashPayout > cashCap && !auth?.authorized) {
      return reply.code(403).send({
        success: false,
        requiresManagerPin: true,
        error: `Manager PIN required for cash payouts above BD ${cashCap.toFixed(3)}.`
      });
    }

    // GUARD 4: 3-Way Math Lock (unless Manager override + reason)
    const match = validateThreeWayMatch({
      lines: grn.lines,
      invoiceTotal: grn.declaredInvoiceTotal,
      invoiceDiscount: grn.discountTotal
    });
    if (!match.matches) {
      if (!auth?.authorized || !overrideReason) {
        return reply.code(400).send({
          success: false,
          code: 'THREE_WAY_MISMATCH',
          error: `3-Way Math mismatch: lines+VAT-RTV-discount = BD ${match.expectedTotal.toFixed(3)} vs declared bill BD ${match.declaredTotal.toFixed(3)} (diff BD ${match.variance.toFixed(3)}).`,
          match
        });
      }
    }

    // GUARD 5: Perishable Expiry Check (only on perishable categories!)
    const missingExpiry = [];
    const productCache = new Map();
    for (const line of grn.lines) {
      if (!line.productId) continue;
      const pRes = await db.execute({ sql: `SELECT * FROM Product WHERE id = ? LIMIT 1`, args: [line.productId] });
      const prod = pRes.rows?.[0];
      if (prod) {
        productCache.set(line.productId, prod);
        if (isPerishableCategory(prod.category, prod.name) && Number(line.qty) > 0 && !line.expiryDate) {
          missingExpiry.push(prod.name);
        }
      }
    }
    if (missingExpiry.length > 0) {
      return reply.code(400).send({
        success: false,
        code: 'EXPIRY_REQUIRED',
        error: `Expiry date required for perishable item(s): ${missingExpiry.join(', ')}`,
        missingExpiry
      });
    }

    const now = new Date().toISOString();
    const priceCreepAlerts = [];

    await db.transaction(async (tx) => {
      for (const line of grn.lines) {
        const calc = computeLineTotals(line);
        const prod = line.productId ? productCache.get(line.productId) : null;
        if (!prod) continue;

        const beforeQty = round3(prod.stockQuantity || 0);
        const afterQty = round3(Math.max(0, beforeQty + calc.netBaseQty));
        const prevCost = round3(prod.purchasePrice || 0);
        const incomingCostPerBase = calc.multiplier > 0 ? round3(calc.effectiveUnitCost / calc.multiplier) : calc.effectiveUnitCost;
        const newWac = computeWeightedAverageCost({
          currentQty: beforeQty,
          currentCost: prevCost,
          receivedBaseQty: calc.paidBaseQty + calc.focBaseQty,
          effectiveUnitCost: incomingCostPerBase
        });

        // Price-creep detection (> 2% cost increase)
        let costChangePct = 0;
        let priceCreepFlag = 0;
        let suggestedPrice = Number(prod.sellingPrice || 0);
        if (prevCost > 0 && incomingCostPerBase > prevCost * 1.02) {
          costChangePct = Number((((incomingCostPerBase - prevCost) / prevCost) * 100).toFixed(1));
          priceCreepFlag = 1;
          const oldMarginRatio = Number(prod.sellingPrice || 0) > prevCost
            ? (Number(prod.sellingPrice) - prevCost) / Number(prod.sellingPrice)
            : 0.20;
          suggestedPrice = round3(incomingCostPerBase / Math.max(0.05, 1 - oldMarginRatio));
          priceCreepAlerts.push({
            productId: prod.id,
            productName: prod.name,
            previousCost: prevCost,
            newCost: incomingCostPerBase,
            costChangePct,
            currentSellingPrice: round3(prod.sellingPrice || 0),
            suggestedSellingPrice: suggestedPrice
          });
        }

        await tx.execute({
          sql: `UPDATE GoodsReceiptLine
                SET previousCost = ?, costChangePct = ?, suggestedPrice = ?, priceCreepFlag = ?
                WHERE id = ?`,
          args: [prevCost, costChangePct, suggestedPrice, priceCreepFlag, line.id]
        });

        await tx.execute({
          sql: `UPDATE Product SET stockQuantity = ?, purchasePrice = ?, stockCountStatus = 'COUNTED', costEstimated = CASE WHEN ? > 0 THEN 0 ELSE costEstimated END, updatedAt = ? WHERE id = ?`,
          args: [afterQty, newWac > 0 ? newWac : prevCost, newWac > 0 ? newWac : pieceCost, now, prod.id]
        });

        await recordStockMovement(tx, {
          tenantId: 'tenant_askar_01',
          productId: prod.id,
          deltaQty: round3(afterQty - beforeQty),
          balanceBefore: beforeQty,
          balanceAfter: afterQty,
          reasonCode: calc.netBaseQty >= 0 ? 'RECEIVE' : 'RTV_CREDIT',
          referenceId: grnId,
          referenceType: 'GRN',
          notes: `${grn.entryMode}${grn.supplierInvoiceNo ? ` #${grn.supplierInvoiceNo}` : ''}`,
          createdBy: auth?.manager?.name || 'STAFF'
        }).catch(() => {});

        if (line.expiryDate && (calc.paidBaseQty + calc.focBaseQty) > 0) {
          await tx.execute({
            sql: `INSERT INTO StockBatch (id, productId, grnId, distributorId, batchNo, expiryDate, qtyReceived, qtyRemaining, unitCost, createdAt)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            args: [
              `batch_${crypto.randomUUID().slice(0, 8)}`,
              prod.id,
              grnId,
              grn.distributorId || null,
              line.batchNo || null,
              String(line.expiryDate),
              calc.paidBaseQty + calc.focBaseQty,
              calc.paidBaseQty + calc.focBaseQty,
              incomingCostPerBase,
              now
            ]
          });
        }

        if (grn.distributorId) {
          await tx.execute({
            sql: `INSERT INTO DistributorProduct (id, distributorId, productId, casePackSize, lastUnitCost, avgCostWac, lastBillDate, deliveryCount, isPrimarySupplier)
                  VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1)
                  ON CONFLICT(distributorId, productId) DO UPDATE SET
                    casePackSize = excluded.casePackSize,
                    lastUnitCost = excluded.lastUnitCost,
                    avgCostWac = excluded.avgCostWac,
                    lastBillDate = excluded.lastBillDate,
                    deliveryCount = DistributorProduct.deliveryCount + 1`,
            args: [
              `dp_${crypto.randomUUID().slice(0, 8)}`,
              grn.distributorId,
              prod.id,
              calc.multiplier,
              calc.unitCost,
              newWac,
              grn.invoiceDate || now.slice(0, 10)
            ]
          });
        }
      }

      // Auto-resolve / auto-create Distributor when GRN was saved with OCR supplierName only
      if (!grn.distributorId && grn.supplierName && String(grn.supplierName).trim()) {
        const cleanSuppName = String(grn.supplierName).trim();
        const foundDist = await tx.execute({
          sql: `SELECT id FROM Distributor WHERE LOWER(name) = LOWER(?) LIMIT 1`,
          args: [cleanSuppName]
        });
        if (foundDist.rows?.[0]?.id) {
          grn.distributorId = String(foundDist.rows[0].id);
        } else {
          const newDistId = `dist_${crypto.randomUUID().slice(0, 8)}`;
          const inferredType = paymentMode === 'CASH_TILL' ? 'READY_CASH' : 'CREDIT';
          const inferredCycle = inferredType === 'READY_CASH' ? 'IMMEDIATE' : 'MONTHLY';
          const inferredDays = inferredType === 'READY_CASH' ? 0 : 15;
          await tx.execute({
            sql: `INSERT INTO Distributor (id, name, whatsappNumber, contactEmail, minimumOrderValue, tenantId, createdAt, supplierType, creditTermsDays, creditLimitBhd, settlementCycle, score, addedVia)
                  VALUES (?, ?, '97339000000', 'supplier@askar.bh', 0, 'tenant_1', ?, ?, ?, 0, ?, 80, 'BILL_AUTO')`,
            args: [newDistId, cleanSuppName, now, inferredType, inferredDays, inferredCycle]
          }).catch(() => {});
          grn.distributorId = newDistId;
        }
        await tx.execute({
          sql: `UPDATE GoodsReceipt SET distributorId = ? WHERE id = ?`,
          args: [grn.distributorId, grnId]
        }).catch(() => {});
        await tx.execute({
          sql: `UPDATE BillAttachment SET distributorId = ? WHERE grnId = ? AND (distributorId IS NULL OR distributorId = '')`,
          args: [grn.distributorId, grnId]
        }).catch(() => {});
      }

      // Post AP entries to SupplierLedger
      if (grn.distributorId) {
        const grossInvoice = round3(match.subtotal + match.vatTotal - match.discount);
        if (grossInvoice > 0) {
          await tx.execute({
            sql: `INSERT INTO SupplierLedger (id, tenantId, distributorId, grnId, invoiceNo, entryType, amount, paymentMethod, reference, dueDate, createdBy, createdAt)
                  VALUES (?, 'tenant_askar_01', ?, ?, ?, 'INVOICE', ?, 'CREDIT', ?, ?, ?, ?)`,
            args: [
              `sleg_inv_${crypto.randomUUID().slice(0, 8)}`,
              grn.distributorId,
              grnId,
              grn.supplierInvoiceNo || grnId,
              grossInvoice,
              `GRN Invoice (${grn.entryMode})`,
              grn.dueDate || null,
              auth?.manager?.name || 'STAFF',
              now
            ]
          });
        }
        if (match.rtvTotal > 0) {
          await tx.execute({
            sql: `INSERT INTO SupplierLedger (id, tenantId, distributorId, grnId, invoiceNo, entryType, amount, paymentMethod, reference, createdBy, createdAt)
                  VALUES (?, 'tenant_askar_01', ?, ?, ?, 'RTV_CREDIT', ?, 'CREDIT', ?, ?, ?)`,
            args: [
              `sleg_rtv_${crypto.randomUUID().slice(0, 8)}`,
              grn.distributorId,
              grnId,
              grn.supplierInvoiceNo || grnId,
              -match.rtvTotal,
              `RTV Swap Credit (${grn.entryMode})`,
              auth?.manager?.name || 'STAFF',
              now
            ]
          });
        }
        if (paymentMode === 'CASH_TILL' && cashPayout > 0) {
          await tx.execute({
            sql: `INSERT INTO SupplierLedger (id, tenantId, distributorId, grnId, invoiceNo, entryType, amount, paymentMethod, reference, createdBy, createdAt)
                  VALUES (?, 'tenant_askar_01', ?, ?, ?, 'PAYMENT', ?, 'CASH_TILL', ?, ?, ?)`,
            args: [
              `sleg_pay_${crypto.randomUUID().slice(0, 8)}`,
              grn.distributorId,
              grnId,
              grn.supplierInvoiceNo || grnId,
              -cashPayout,
              `Paid cash from till on delivery`,
              auth?.manager?.name || 'STAFF',
              now
            ]
          });
        } else if (['BANK_TRANSFER', 'BENEFIT_PAY', 'OWNER_EXTERNAL'].includes(paymentMode)) {
          const paidNow = round3(Number(grn.cashPayoutAmount || grossInvoice));
          if (paidNow > 0) {
            await tx.execute({
              sql: `INSERT INTO SupplierLedger (id, tenantId, distributorId, grnId, invoiceNo, entryType, amount, paymentMethod, reference, createdBy, createdAt)
                    VALUES (?, 'tenant_askar_01', ?, ?, ?, 'PAYMENT', ?, ?, ?, ?, ?)`,
              args: [
                `sleg_pay_${crypto.randomUUID().slice(0, 8)}`,
                grn.distributorId,
                grnId,
                grn.supplierInvoiceNo || grnId,
                -paidNow,
                paymentMode,
                `Paid via ${paymentMode} (outside drawer)`,
                auth?.manager?.name || 'OWNER',
                now
              ]
            });
          }
        }
      }

      await tx.execute({
        sql: `UPDATE GoodsReceipt
              SET status = 'POSTED', subtotal = ?, vatTotal = ?, rtvTotal = ?, matchVariance = ?,
                  overrideReason = ?, postedBy = ?, postedAt = ?, updatedAt = ?
              WHERE id = ?`,
        args: [
          match.subtotal,
          match.vatTotal,
          match.rtvTotal,
          match.variance,
          overrideReason || null,
          auth?.manager?.name || 'STAFF',
          now,
          now,
          grnId
        ]
      });
    });

    void recordFinancialAudit({
      actorId: auth?.manager?.name || 'STAFF',
      actorRole: auth?.authorized ? 'MANAGER' : 'STAFF',
      terminalId: request.headers?.['x-terminal-id'] || 'T1',
      action: 'GRN_POST',
      entityType: 'GOODS_RECEIPT',
      entityId: grnId,
      amountBhd: match.expectedTotal,
      afterState: {
        distributorId: grn.distributorId,
        supplierInvoiceNo: grn.supplierInvoiceNo,
        entryMode: grn.entryMode,
        paymentMode,
        cashPayout,
        priceCreepCount: priceCreepAlerts.length,
        overrideReason
      },
      reasonCode: overrideReason || grn.entryMode
    }).catch(() => {});

    if (priceCreepAlerts.length > 0) {
      void sendPriceCreepWhatsAppAlert({
        supplierName: grn.supplierName,
        invoiceNo: grn.supplierInvoiceNo,
        alerts: priceCreepAlerts
      }).catch(() => {});
    }

    return reply.send({
      success: true,
      grn: await loadFullGrn(grnId),
      match,
      priceCreepAlerts
    });
  });
}
