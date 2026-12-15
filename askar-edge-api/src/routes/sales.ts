import { Hono } from 'hono';
import { getRequestDb, type Env } from '../db.ts';
import { tenantMiddleware, getSaleTenantSql, type TenantContext } from '../middleware/tenant.ts';
import { requirePosOrManagerAuth, requireManagerAuth, isManagerAuthorizedEdge } from '../middleware/auth.ts';
import { ensureRegionalIso, getRegionalIsoString, getRegionalDayRange } from '../utils/time.ts';
import { calculateVatAndSubtotal, calculateNewBalance } from '../shared/domainRules.ts';
import { EdgeDeadlockResolver } from '../services/deadlockResolver.ts';
import { dispatchEdgeCustomerNotification } from '../services/pushNotifications.ts';
import { ensureStockMovementTable, buildStockMovementFromProductSelect } from '../utils/stockMovement.ts';

export const salesRouter = new Hono<{ Bindings: Env; Variables: TenantContext }>();

salesRouter.use('*', tenantMiddleware);

/**
 * High-Speed Batched Sales Ingestion (Offline Drain & Online POS Checkouts)
 */
const handleSalesSyncOrCheckout = async (c: any) => {
  const db = getRequestDb(c);
  const tenantId = c.get('tenantId') || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01';
  const contextStoreId = c.get('storeId') || c.env.DEFAULT_STORE_ID || 'store_askar_01';
  const contextTerminalId = c.get('terminalId') || 'R01';

  try {
    const body = await c.req.json();
    const rawSales = Array.isArray(body) ? body : (body.sales || [body]);
    const salesToSync = rawSales.filter(Boolean);

    if (salesToSync.length === 0) {
      return c.json({ success: true, processed: 0, message: 'Empty batch provided' });
    }

    // Query already-synced sales by both id and invoiceNo to prevent double-deduction OR cross-bill overwrites
    const incomingInvoices = salesToSync.map((s: any) => s.invoiceNo || s.invoice_number).filter(Boolean);
    const incomingIds = salesToSync
      .map((s: any) => {
        const inv = s.invoiceNo || s.invoice_number;
        return s.id || (inv ? `sale_${String(inv).replace(/[^a-zA-Z0-9_-]/g, '_')}` : null);
      })
      .filter(Boolean);
    const alreadySyncedInvoices = new Set<string>();
    const existingIdSet = new Set<string>();
    const existingInvoiceOwner = new Map<string, { id: string; syncStatus: string }>();

    if (incomingInvoices.length > 0 || incomingIds.length > 0) {
      const clauses: string[] = [];
      const args: any[] = [];
      if (incomingInvoices.length > 0) {
        clauses.push(`invoiceNo IN (${incomingInvoices.map(() => '?').join(',')})`);
        args.push(...incomingInvoices);
      }
      if (incomingIds.length > 0) {
        clauses.push(`id IN (${incomingIds.map(() => '?').join(',')})`);
        args.push(...incomingIds);
      }
      try {
        const existingRes = await db.execute({
          sql: `SELECT id, invoiceNo, syncStatus FROM Sale WHERE ${clauses.join(' OR ')}`,
          args
        });
        for (const r of (existingRes.rows || [])) {
          const rId = String(r.id);
          const rInv = String(r.invoiceNo || '');
          const rSync = String(r.syncStatus || '');
          existingIdSet.add(rId);
          if (rInv) {
            existingInvoiceOwner.set(rInv, { id: rId, syncStatus: rSync });
            if (rSync === 'SYNCED') alreadySyncedInvoices.add(rInv);
          }
        }
      } catch {}
    }

    await ensureStockMovementTable(db, contextStoreId);

    let processedCount = 0;
    const affectedCustomerIds = new Set<string>();
    const batchStatements: { sql: string; args: any[] }[] = [];

    for (const sale of salesToSync) {
      if (!sale || (!sale.id && !sale.invoiceNo)) continue;

      const total = Number(sale.total || sale.totalAmount || 0);
      const { subtotal: roundedSubtotal, vatAmount: calculatedVat } = calculateVatAndSubtotal(total);
      const finalVat = Number((sale.totalVat ?? sale.vatTotal ?? calculatedVat).toFixed(3));

      // Process line items
      const items = (Array.isArray(sale.items) && sale.items.length > 0)
        ? sale.items
        : (Array.isArray(sale.cart) && sale.cart.length > 0 ? sale.cart : []);

      // Safeguard against corrupted phantom zero-price sales
      if (total <= 0 && items.length === 0) {
        continue;
      }

      const storeId = sale.storeId || contextStoreId;
      const terminalId = sale.terminalId || contextTerminalId;
      const providedInvoiceNo = sale.invoiceNo || sale.invoice_number;
      let invoiceNo = providedInvoiceNo || `INV-${storeId.slice(-3).toUpperCase()}-${terminalId}-${Date.now()}`;
      // Deterministic saleId ensures idempotency across offline sync retries
      const saleId = sale.id || `sale_${invoiceNo.replace(/[^a-zA-Z0-9_-]/g, '_')}`;

      // Guard: idempotent retry skips re-inserting; distinct sale colliding on invoiceNo gets isolated suffix instead of overwriting
      const owner = existingInvoiceOwner.get(invoiceNo);
      if (existingIdSet.has(saleId) || (owner && owner.id === saleId)) {
        if (alreadySyncedInvoices.has(invoiceNo)) {
          processedCount++;
          continue;
        }
      } else if (owner && owner.id !== saleId) {
        const suffix = saleId.replace(/[^a-zA-Z0-9]/g, '').slice(-4) || String(processedCount);
        invoiceNo = `${invoiceNo}-C${suffix}`;
      }
      existingInvoiceOwner.set(invoiceNo, { id: saleId, syncStatus: 'SYNCED' });
      existingIdSet.add(saleId);

      const paymentType = sale.paymentType || sale.payment_type || 'CASH';
      const status = sale.status || 'COMPLETED';
      const createdAt = ensureRegionalIso(sale.createdAt || sale.created_at || sale.offlineTimestamp);
      const customerId = sale.customerId || sale.khata_id || null;
      const employeeId = sale.employeeId || sale.employee_id || null;
      const shiftId = sale.shiftId || sale.shift_id || null;
      const rawSeq = Number(sale.invoiceSeq || sale.sequence || 0);
      const seqMatch = String(invoiceNo || '').trim().match(/^INV-[A-Z0-9]{1,4}-(\d{1,7})$/i);
      const invoiceSeq = rawSeq > 0 ? rawSeq : (seqMatch ? parseInt(seqMatch[1], 10) || 0 : 0);

      // 1. Queue master Sale record insert (idempotent on id — never overwrites another bill on invoiceNo collision)
      batchStatements.push({
        sql: `INSERT INTO Sale (
                id, tenantId, storeId, terminalId, invoiceNo, invoiceSeq,
                total, totalAmount, subtotal, totalVat, vatTotal, paymentType, status, syncStatus,
                customerId, employeeId, shiftId, createdAt
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SYNCED', ?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET
                syncStatus = 'SYNCED'`,
        args: [
          saleId, tenantId, storeId, terminalId, invoiceNo, invoiceSeq,
          total, total, roundedSubtotal, finalVat, finalVat, paymentType, status,
          customerId, employeeId, shiftId, createdAt
        ]
      });

      // 2. Queue Khata Credit Ledger if credit transaction
      const isCreditSale =
        paymentType === 'CREDIT' ||
        paymentType === 'CREDIT_PERSONAL' ||
        paymentType === 'CREDIT_MESS' ||
        paymentType === 'NFC_CREDIT' ||
        paymentType === 'MESS_KHATA';

      const isMessSync =
        paymentType === 'MESS_KHATA' ||
        paymentType === 'CREDIT_MESS' ||
        Boolean(sale.messId || sale.mess_id);

      // Strict Lost-Card Freeze Defense on Live Edge Checkouts (offline drains keep idempotent ingestion)
      const isLiveEdgeCheckout = !c.req.path.includes('/sync') && !sale.offlineTimestamp;
      if (isLiveEdgeCheckout && isCreditSale && !isMessSync && customerId) {
        const freezeRes = await db.execute({
          sql: `SELECT name, is_active, COALESCE(is_frozen, 0) as is_frozen FROM Customer WHERE id = ? LIMIT 1`,
          args: [customerId]
        });
        const custCheck: any = freezeRes.rows?.[0];
        if (custCheck && (custCheck.is_frozen === 1 || Number(custCheck.is_frozen) === 1 || custCheck.is_active === 0 || String(custCheck.is_active) === '0')) {
          return c.json({
            success: false,
            code: 'ACCOUNT_FROZEN',
            error: `Cannot complete credit sale: Customer "${custCheck.name}" account is frozen (Lost/Stolen Card Protection).`
          }, 400);
        }
      }

      if (isMessSync) {
        let targetMessId = sale.messId || sale.mess_id;
        if (!targetMessId && customerId) {
          try {
            const cCheck = await db.execute({
              sql: 'SELECT mess_id FROM Customer WHERE id = ? LIMIT 1',
              args: [customerId]
            });
            if (cCheck.rows && cCheck.rows.length > 0 && cCheck.rows[0].mess_id) {
              targetMessId = cCheck.rows[0].mess_id as string;
            }
          } catch {}
        }

        let groupName = 'Mess Group';
        let memberRows: any[] = [];
        if (targetMessId) {
          try {
            const [gRes, mRes] = await Promise.all([
              db.execute({ sql: 'SELECT group_name FROM MessGroup WHERE id = ? LIMIT 1', args: [targetMessId] }),
              db.execute({
                sql: `SELECT DISTINCT c.id, c.name FROM Customer c
                      JOIN MessMember mm ON mm.customer_id = c.id
                      WHERE mm.mess_id = ? AND mm.is_active = 1 AND (c.is_active = 1 OR c.is_active IS NULL)
                      UNION
                      SELECT c.id, c.name FROM Customer c
                      WHERE c.mess_id = ? AND (c.is_active = 1 OR c.is_active IS NULL)
                        AND NOT EXISTS (SELECT 1 FROM MessMember WHERE mess_id = ?)`,
                args: [targetMessId, targetMessId, targetMessId]
              })
            ]);
            if (gRes.rows && gRes.rows.length > 0) {
              groupName = (gRes.rows[0].group_name as string) || groupName;
            }
            memberRows = mRes.rows || [];
          } catch {}
        }

        if (memberRows.length > 0) {
          const splitAmount = parseFloat((total / memberRows.length).toFixed(3));
          const remainder = parseFloat((total - (splitAmount * memberRows.length)).toFixed(3));
          const shopperTag = sale.shopperName ? ` (Shopper: ${sale.shopperName})` : '';

          for (let i = 0; i < memberRows.length; i++) {
            const member = memberRows[i];
            const memberCharge = parseFloat((i === 0 ? splitAmount + remainder : splitAmount).toFixed(3));
            const ledgerId = `khata_${invoiceNo.replace(/[^a-zA-Z0-9_-]/g, '_')}_${member.id}`;
            const ledgerRef = `Mess Split: ${groupName} (${memberRows.length} members)${shopperTag} - ${invoiceNo}`;

            batchStatements.push({
              sql: `INSERT INTO KhataLedger (
                      id, tenantId, storeId, customerId, amount, type, reference,
                      running_balance, syncStatus, timestamp, created_at, mess_id, sale_id, group_total, member_count, subledger_type
                    ) VALUES (
                      ?, ?, ?, ?, ?, 'CHARGE', ?,
                      (SELECT ROUND(COALESCE(SUM(amount), 0) + ?, 3) FROM KhataLedger WHERE customerId = ?),
                      'SYNCED', ?, ?, ?, ?, ?, ?, 'MESS_SHARE'
                    )
                    ON CONFLICT(id) DO NOTHING`,
              args: [ledgerId, tenantId, storeId, member.id, memberCharge, ledgerRef, memberCharge, member.id, createdAt, createdAt, targetMessId, saleId, total, memberRows.length]
            });

            affectedCustomerIds.add(member.id);
          }
        } else if (customerId) {
          const deterministicLedgerId = `tx_inv_${invoiceNo.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
          batchStatements.push({
            sql: `INSERT INTO KhataLedger (
                    id, tenantId, storeId, customerId, amount, type, reference,
                    running_balance, syncStatus, timestamp, created_at, subledger_type
                  ) VALUES (
                    ?, ?, ?, ?, ?, 'CHARGE', ?,
                    (SELECT ROUND(COALESCE(SUM(amount), 0) + ?, 3) FROM KhataLedger WHERE customerId = ?),
                    'SYNCED', ?, ?, 'PERSONAL'
                  )
                  ON CONFLICT(id) DO NOTHING`,
            args: [deterministicLedgerId, tenantId, storeId, customerId, total, invoiceNo, total, customerId, createdAt, createdAt]
          });
          affectedCustomerIds.add(customerId);
        }
      } else if (customerId && isCreditSale) {
        const deterministicLedgerId = `tx_inv_${invoiceNo.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
        batchStatements.push({
          sql: `INSERT INTO KhataLedger (
                  id, tenantId, storeId, customerId, amount, type, reference,
                  running_balance, syncStatus, timestamp, created_at, subledger_type
                ) VALUES (
                  ?, ?, ?, ?, ?, 'CHARGE', ?,
                  (SELECT ROUND(COALESCE(SUM(amount), 0) + ?, 3) FROM KhataLedger WHERE customerId = ?),
                  'SYNCED', ?, ?, 'PERSONAL'
                )
                ON CONFLICT(id) DO NOTHING`,
            args: [deterministicLedgerId, tenantId, storeId, customerId, total, invoiceNo, total, customerId, createdAt, createdAt]
        });
        affectedCustomerIds.add(customerId);
      }

      // 3. Queue line items and stock deduction
      for (let itemIdx = 0; itemIdx < items.length; itemIdx++) {
        const item = items[itemIdx];
        const prodId = item.productId || item.product_id || item.id || `custom_${Date.now()}`;
        const rawItemId = item.id ? String(item.id).trim() : '';
        const itemId = (rawItemId && rawItemId !== String(prodId))
          ? rawItemId
          : `si_${saleId}_${itemIdx}`;
        const qty = Number(item.qty ?? item.quantity ?? 1);
        const price = Number(item.priceAtSale ?? item.sellingPrice ?? item.price ?? item.unitPrice ?? 0);
        const totalPrice = Number((item.total_price ?? (qty * price)).toFixed(3));
        const vatRate = item.vatRateAtSale !== undefined ? Number(item.vatRateAtSale) : 10.0;
        const vatAmount = Number((item.vatAmount ?? (vatRate === 10 ? (totalPrice - (totalPrice / 1.10)) : 0)).toFixed(3));
        const costPrice = Number(item.costAtSale ?? item.unitCost ?? 0);

        // Auto-provision product record in Product table if it's an ad-hoc, loose produce, or scale item
        // Completely immunizes SaleItem from FOREIGN KEY constraint failures
        batchStatements.push({
          sql: `INSERT INTO Product (id, tenantId, name, sellingPrice, unitCost, purchasePrice, category, updatedAt)
                VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
                ON CONFLICT(id) DO NOTHING`,
          args: [
            prodId,
            tenantId,
            item.name || item.nameAr || 'Item',
            price,
            costPrice,
            costPrice,
            item.category || 'GROCERY'
          ]
        });

        batchStatements.push({
          sql: `INSERT INTO SaleItem (
                  id, tenantId, saleId, productId, quantity, priceAtSale,
                  costAtSale, vatRateAtSale, vatAmount, total_price
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                  quantity = excluded.quantity,
                  priceAtSale = excluded.priceAtSale,
                  total_price = excluded.total_price`,
          args: [itemId, tenantId, saleId, prodId, qty, price, costPrice, vatRate, vatAmount, totalPrice]
        });

        // Deduct inventory only if this invoice was NOT already synced (idempotent stock protection)
        const isAlreadySynced = alreadySyncedInvoices.has(invoiceNo);
        if (!isAlreadySynced && prodId) {
          batchStatements.push(
            buildStockMovementFromProductSelect({
              tenantId,
              storeId,
              productLookup: prodId,
              signedDeltaQty: -qty,
              reasonCode: 'SALE',
              refType: 'SALE',
              refId: saleId,
              actorId: employeeId || 'cashier',
              terminalId,
              createdAt
            })
          );

          batchStatements.push({
            sql: `UPDATE StoreInventory 
                  SET stockQuantity = MAX(0, stockQuantity - ?), updated_at = CURRENT_TIMESTAMP
                  WHERE storeId = ? AND (productId = ? OR productId IN (SELECT id FROM Product WHERE barcode = ?))`,
            args: [qty, storeId, prodId, prodId]
          });

          batchStatements.push({
            sql: `UPDATE Product 
                  SET stockQuantity = MAX(0, stockQuantity - ?), updatedAt = CURRENT_TIMESTAMP
                  WHERE id = ? OR barcode = ?`,
            args: [qty, prodId, prodId]
          });
        }
      }

      processedCount++;
    }

    // 4. Queue atomic Khata balance reconciliation for affected customers
    for (const custId of affectedCustomerIds) {
      batchStatements.push({
        sql: `UPDATE Customer 
              SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?),
                  updatedAt = CURRENT_TIMESTAMP 
              WHERE id = ?`,
        args: [custId, custId]
      });
    }

    // 5. Execute all queued operations in a single atomic LibSQL batch round-trip
    if (batchStatements.length > 0) {
      const CHUNK_SIZE = 100;
      for (let i = 0; i < batchStatements.length; i += CHUNK_SIZE) {
        const chunk = batchStatements.slice(i, i + CHUNK_SIZE);
        await db.batch(chunk, 'write');
      }
    }

    // 5b. Dispatch Real-time Push Notifications ONLY for brand-new unsynced sales
    const pushPromises: Promise<any>[] = [];
    try {
      for (const sale of salesToSync) {
        const custId = sale.customerId || null;
        const totalNum = Number(sale.total || sale.totalAmount || 0);
        const invNo = sale.invoiceNo || sale.invoice_number || `INV-${sale.id}`;

        // STRICT GUARD: Only push for registered customer accounts with positive total, and skip if already synced
        if (!custId || totalNum <= 0 || alreadySyncedInvoices.has(invNo) || sale.syncStatus === 'SYNCED') {
          continue;
        }
        const itemsList = (Array.isArray(sale.items) && sale.items) || (Array.isArray(sale.cart) && sale.cart) || [];
        const itemsCount = itemsList.reduce((acc: number, it: any) => acc + Number(it.quantity || it.qty || 1), 0) || itemsList.length || 1;
        const paymentMode = String(sale.paymentType || sale.paymentMethod || 'CASH').toUpperCase();
        const isKhata = paymentMode === 'CREDIT' || paymentMode === 'KHATA' || paymentMode === 'KHATA_CREDIT';
        const txType = isKhata ? 'SALE_KHATA' : (paymentMode === 'CASH' ? 'SALE_CASH' : 'SALE_BANK');
        const amtStr = totalNum.toFixed(3);

        const p = dispatchEdgeCustomerNotification(db, c.env, {
          eventId: `sale_${invNo}_${custId}`,
          customerId: custId,
          txType,
          channel: 'transactions_high',
          amount: totalNum,
          paymentMethod: paymentMode,
          invoiceNo: invNo,
          reference: invNo,
          titleEn: isKhata ? `Khata Purchase • BD ${amtStr}` : `Purchase Receipt • BD ${amtStr} (${paymentMode})`,
          bodyEn: `${itemsCount} items at Askar Supermarket (Inv #${invNo}).`,
          titleAr: isKhata ? `مشتريات آجل • ${amtStr} د.ب` : `إيصال شراء • ${amtStr} د.ب (${paymentMode})`,
          bodyAr: `${itemsCount} أصناف في أسواق عسكر (فاتورة #${invNo}).`,
          metadata: { invoiceNo: invNo, itemCount: itemsCount, paymentMethod: paymentMode }
        }).catch((e: any) => console.warn('[Edge Push] Dispatch notice:', e?.message));

        pushPromises.push(p);
      }
    } catch (e: any) {
      console.warn('[Edge Push] Loop error:', e?.message);
    }

    if (pushPromises.length > 0) {
      if (c.executionCtx && typeof c.executionCtx.waitUntil === 'function') {
        c.executionCtx.waitUntil(Promise.allSettled(pushPromises));
      }
      try {
        await Promise.race([
          Promise.allSettled(pushPromises),
          new Promise((resolve) => setTimeout(resolve, 2000))
        ]);
      } catch (_) {}
    }

    const firstSale = salesToSync[0];
    const primaryInvoiceNo = firstSale?.invoiceNo || firstSale?.invoice_number;
    const primaryInvoiceSeq = firstSale?.invoiceSeq || firstSale?.sequence || 0;
    const primaryTotal = Number(firstSale?.total || firstSale?.totalAmount || 0);
    const primarySubtotal = Number(firstSale?.subtotal || (primaryTotal > 0 ? (primaryTotal / 1.10) : 0));
    const primaryVat = Number(firstSale?.totalVat ?? firstSale?.vatTotal ?? (primaryTotal - primarySubtotal));

    return c.json({
      success: true,
      processed: processedCount,
      batchedStatements: batchStatements.length,
      invoice: primaryInvoiceNo,
      invoiceNo: primaryInvoiceNo,
      invoiceNumber: primaryInvoiceSeq,
      formattedInvoice: primaryInvoiceNo,
      subtotal: Number(primarySubtotal.toFixed(3)),
      totalVat: Number(primaryVat.toFixed(3)),
      totalAmount: Number(primaryTotal.toFixed(3))
    });
  } catch (err: any) {
    return c.json({ error: 'Sync failed on Cloudflare Edge', details: err?.message }, 500);
  }
};

// Direct routes for sync & checkout (No internal subrequest dispatch)
salesRouter.post('/sync', requirePosOrManagerAuth, handleSalesSyncOrCheckout);
salesRouter.post('/checkout', requirePosOrManagerAuth, handleSalesSyncOrCheckout);
salesRouter.post('/', requirePosOrManagerAuth, handleSalesSyncOrCheckout);

/**
 * Dedicated Split-Billing Checkout for Mess Groups (Labor Camp Accommodations)
 * Automatically distributes total groceries evenly across all active workers in the Mess Group
 */
salesRouter.post('/mess-checkout', requirePosOrManagerAuth, async (c) => {
  const db = getRequestDb(c);
  const tenantId = c.get('tenantId') || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01';
  const storeId = c.get('storeId') || c.env.DEFAULT_STORE_ID || 'store_askar_01';
  const terminalId = c.get('terminalId') || 'R01';

  try {
    const body = await c.req.json();
    const {
      cart, items, subtotal, vatTotal, total, totalAmount,
      messId, cardUid, invoiceNo, cashierName, shopperName, shopperId
    } = body || {};

    const rawItems = items || cart || [];
    const finalTotal = Number((totalAmount !== undefined ? totalAmount : (total !== undefined ? total : 0)).toFixed(3));

    if (!messId) {
      return c.json({ success: false, error: 'messId is required for Mess checkout' }, 400);
    }

    // Engine 7: Compute cart signature and check for dual-card tap collisions
    const cartSig = await EdgeDeadlockResolver.computeCartSignature(messId, finalTotal, rawItems);
    const tapCollision = EdgeDeadlockResolver.checkDualTapCollision(cartSig);

    if (tapCollision.collision) {
      if (tapCollision.status === 'COMPLETED' && tapCollision.result) {
        return c.json({
          ...tapCollision.result,
          duplicateTapPrevented: true,
          message: 'Dual-card tap detected: bill already settled by roommate. Single charge preserved.'
        });
      }
      if (tapCollision.status === 'IN_FLIGHT' && tapCollision.inFlightPromise) {
        try {
          const sharedResult = await tapCollision.inFlightPromise;
          return c.json({
            ...sharedResult,
            duplicateTapPrevented: true,
            message: 'Dual-card tap detected: bill already settled by roommate. Single charge preserved.'
          });
        } catch (_) {
          // If first tap failed, allow current request to proceed
        }
      }
    }

    // Engine 7: Acquire exclusive lease for this Mess Group
    const lockResult = await EdgeDeadlockResolver.acquireMessMutex(messId, cashierName || shopperName || 'Edge_POS');
    if (!lockResult.acquired) {
      return c.json({
        success: false,
        code: 'MESS_LOCK_CONFLICT',
        error: lockResult.error || 'Communal checkout in progress. Please wait a moment.',
        heldBy: lockResult.heldBy
      }, 409);
    }

    let resolveTap: any, rejectTap: any;
    let tapSettled = false;
    const checkoutPromise = new Promise((res, rej) => {
      resolveTap = res;
      rejectTap = rej;
    });
    checkoutPromise.catch(() => {});
    EdgeDeadlockResolver.registerInFlightTap(cartSig, checkoutPromise);

    try {
      // 1. Fetch group & active members
      const gRes = await db.execute({
        sql: `SELECT id, group_name FROM MessGroup WHERE id = ? AND id NOT IN (SELECT id FROM DisbandedMessGroup) LIMIT 1`,
        args: [messId]
      });

      if (!gRes.rows || gRes.rows.length === 0) {
        return c.json({ success: false, error: 'Mess group not found' }, 404);
      }
      const group = gRes.rows[0];

      const mRes = await db.execute({
        sql: `SELECT DISTINCT c.id, c.name, c.phone, c.cpr, c.balance, COALESCE(c.is_active, 1) as is_active, COALESCE(c.credit_limit, 30.0) as credit_limit
              FROM Customer c
              JOIN MessMember mm ON c.id = mm.customer_id
              WHERE mm.mess_id = ? AND mm.is_active = 1
              UNION
              SELECT c.id, c.name, c.phone, c.cpr, c.balance, COALESCE(c.is_active, 1) as is_active, COALESCE(c.credit_limit, 30.0) as credit_limit
              FROM Customer c
              WHERE c.mess_id = ? AND (c.is_active = 1 OR c.is_active IS NULL)
                AND NOT EXISTS (SELECT 1 FROM MessMember WHERE mess_id = ?)`,
        args: [messId, messId, messId]
      });
      let memberRows = mRes.rows || [];

      if (memberRows.length === 0) {
        return c.json({ success: false, error: `Mess Group "${group.group_name}" has no registered members to split bill` }, 400);
      }

      // Engine 7: Sort members in deterministic linear order (Havender deadlock-freedom)
      memberRows = EdgeDeadlockResolver.sortMembersDeterministically(memberRows);

      // 1.5. Strict Invariant A: Frozen Account Defense Check (Lost/Stolen Card Protection)
      const frozenMembers = memberRows.filter((m: any) => m.is_active === 0 || m.is_active === false || String(m.is_active) === '0');
      if (frozenMembers.length > 0) {
        if (body?.excludeFrozen === true) {
          memberRows = memberRows.filter((m: any) => m.is_active !== 0 && m.is_active !== false && String(m.is_active) !== '0');
          if (memberRows.length === 0) {
            return c.json({
              success: false,
              code: 'ALL_MEMBERS_FROZEN',
              error: 'Cannot complete communal checkout: All members in this mess group have frozen their accounts.'
            }, 400);
          }
        } else {
          return c.json({
            success: false,
            code: 'FROZEN_ACCOUNT_DETECTED',
            error: `Communal checkout blocked: Member "${frozenMembers.map((f: any) => f.name).join(', ')}" has frozen their Khata account (Lost/Stolen Card Protection). Pass excludeFrozen=true to split among remaining active members or unfreeze the account first.`,
            frozenMembers: frozenMembers.map((f: any) => ({ id: f.id, name: f.name }))
          }, 400);
        }
      }

      // 2. Mathematical equal split (Bahraini Dinars 3 decimal places)
      const splitAmount = parseFloat((finalTotal / memberRows.length).toFixed(3));
      const remainder = parseFloat((finalTotal - (splitAmount * memberRows.length)).toFixed(3));

      // 2.5. Strict Invariant B: Pre-Split Collective Solvency Check
      const exceededMembers: any[] = [];
      for (let i = 0; i < memberRows.length; i++) {
        const member = memberRows[i];
        const memberCharge = parseFloat((i === 0 ? splitAmount + remainder : splitAmount).toFixed(3));
        const curDebt = Math.max(0, Number(member.balance || 0));
        const memberLimitNum = Number(member.credit_limit || 0);
        const limit = memberLimitNum > 0 ? memberLimitNum : 30.0;
        const projectedDebt = parseFloat((curDebt + memberCharge).toFixed(3));

        if (limit > 0 && projectedDebt > limit) {
          exceededMembers.push({
            id: member.id,
            name: member.name,
            currentDebt: curDebt,
            splitShare: memberCharge,
            projectedDebt,
            creditLimit: limit,
            excessAmount: parseFloat((projectedDebt - limit).toFixed(3))
          });
        }
      }

      if (exceededMembers.length > 0 && !body?.managerOverride) {
        return c.json({
          success: false,
          code: 'CREDIT_LIMIT_EXCEEDED',
          error: `Communal checkout rejected: ${exceededMembers.map((m: any) => `Member "${m.name}" (Current Debt: BD ${m.currentDebt.toFixed(3)} + Share: BD ${m.splitShare.toFixed(3)} = BD ${m.projectedDebt.toFixed(3)} > Limit: BD ${m.creditLimit.toFixed(3)})`).join(', ')}. Manager PIN override required.`,
          exceededMembers,
          requiresManagerPin: true
        }, 400);
      }

      // 3. Sequential invoice numbering (collision-safe — never overwrites an existing Sale row)
      let verifiedInvoiceNo = invoiceNo || `INV-${storeId.slice(-3).toUpperCase()}-${terminalId}-${Date.now()}`;
      try {
        const collisionCheck = await db.execute({
          sql: `SELECT id FROM Sale WHERE invoiceNo = ? LIMIT 1`,
          args: [verifiedInvoiceNo]
        });
        if (collisionCheck.rows && collisionCheck.rows.length > 0) {
          verifiedInvoiceNo = `${verifiedInvoiceNo}-${Date.now().toString().slice(-4)}`;
        }
      } catch {}
      const saleId = `sale_${verifiedInvoiceNo.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
      const nowIso = getRegionalIsoString();

      const roundedSubtotal = Number((subtotal !== undefined ? subtotal : (finalTotal / 1.10)).toFixed(3));
      const finalVat = Number((vatTotal !== undefined ? vatTotal : (finalTotal - roundedSubtotal)).toFixed(3));

      const batchStatements: { sql: string; args: any[] }[] = [];

      // Master Sale record
      batchStatements.push({
        sql: `INSERT INTO Sale (
                id, tenantId, storeId, terminalId, invoiceNo,
                total, totalAmount, subtotal, totalVat, vatTotal, paymentType, status, syncStatus,
                customerId, createdAt
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'MESS_KHATA', 'COMPLETED', 'SYNCED', ?, ?)
              ON CONFLICT(id) DO NOTHING`,
        args: [
          saleId, tenantId, storeId, terminalId, verifiedInvoiceNo,
          finalTotal, finalTotal, roundedSubtotal, finalVat, finalVat,
          shopperId || memberRows[0].id, nowIso
        ]
      });

      // Line items
      for (const item of rawItems) {
        const prodId = item.productId || item.product_id || item.id || `custom_${Date.now()}`;
        const itemId = item.id || `si_${saleId}_${prodId}`;
        const qty = Number(item.qty ?? item.quantity ?? 1);
        const price = Number(item.priceAtSale ?? item.sellingPrice ?? item.price ?? 0);
        const totalPrice = Number((item.total_price ?? (qty * price)).toFixed(3));
        const vatRate = item.vatRateAtSale !== undefined ? Number(item.vatRateAtSale) : 10.0;
        const vatAmount = Number((item.vatAmount ?? (vatRate === 10 ? (totalPrice - (totalPrice / 1.10)) : 0)).toFixed(3));
        const costPrice = Number(item.costAtSale ?? item.unitCost ?? 0);

        batchStatements.push({
          sql: `INSERT INTO Product (id, tenantId, name, sellingPrice, unitCost, purchasePrice, category, updatedAt)
                VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
                ON CONFLICT(id) DO NOTHING`,
          args: [
            prodId,
            tenantId,
            item.name || item.nameAr || 'Item',
            price,
            costPrice,
            costPrice,
            item.category || 'GROCERY'
          ]
        });

        batchStatements.push({
          sql: `INSERT INTO SaleItem (
                  id, tenantId, saleId, productId, quantity, priceAtSale,
                  costAtSale, vatRateAtSale, vatAmount, total_price
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO NOTHING`,
          args: [itemId, tenantId, saleId, prodId, qty, price, costPrice, vatRate, vatAmount, totalPrice]
        });
      }

      // Split charges across each member
      const memberSplits: { id: string; name: string; amount: number; balance: number }[] = [];
      const shopperTag = shopperName ? ` (Shopper: ${shopperName})` : '';

      for (let i = 0; i < memberRows.length; i++) {
        const member = memberRows[i];
        const memberCharge = parseFloat((i === 0 ? splitAmount + remainder : splitAmount).toFixed(3));
        const ledgerEntryId = `khata_${verifiedInvoiceNo}_${member.id}`;
        const ledgerRef = `Mess Split: ${group.group_name} (${memberRows.length} members)${shopperTag} - ${verifiedInvoiceNo}`;

        batchStatements.push({
          sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, tenantId, mess_id, sale_id, group_total, member_count, subledger_type)
                VALUES (?, ?, ?, 'CHARGE', ?, (SELECT ROUND(COALESCE(SUM(amount), 0) + ?, 3) FROM KhataLedger WHERE customerId = ?), 'SYNCED', ?, ?, ?, ?, ?, ?, ?, 'MESS_SHARE')
                ON CONFLICT(id) DO NOTHING`,
          args: [ledgerEntryId, member.id, memberCharge, ledgerRef, memberCharge, member.id, nowIso, nowIso, tenantId, messId, saleId, finalTotal, memberRows.length]
        });

        batchStatements.push({
          sql: `UPDATE Customer 
                SET balance = ROUND(COALESCE(balance, 0) + ?, 3), updatedAt = CURRENT_TIMESTAMP 
                WHERE id = ?`,
          args: [memberCharge, member.id]
        });

        const oldBal = Number(member.balance ?? 0);
        memberSplits.push({
          id: member.id as string,
          name: member.name as string,
          amount: memberCharge,
          balance: Number((oldBal + memberCharge).toFixed(3))
        });
      }

      // Execute atomic batch
      await db.batch(batchStatements, 'write');

      // Dispatch real-time push notification to each mess room member
      const messPushPromises: Promise<any>[] = [];
      try {
        for (const split of memberSplits) {
          const shareStr = Number(split.amount).toFixed(3);
          const totalStr = Number(finalTotal).toFixed(3);
          const pushPromise = dispatchEdgeCustomerNotification(db, c.env, {
            eventId: `SALE_MESS_SPLIT_${verifiedInvoiceNo}_${split.id}`,
            customerId: split.id,
            customerName: split.name,
            txType: 'SALE_MESS_SPLIT',
            channel: 'transactions_high',
            amount: Number(split.amount),
            paymentMethod: 'MESS_KHATA',
            invoiceNo: verifiedInvoiceNo,
            reference: verifiedInvoiceNo,
            titleEn: `Mess Bill Split • Your Share BD ${shareStr}`,
            bodyEn: `${group.group_name}: Total BD ${totalStr} (${memberRows.length} members) • Inv #${verifiedInvoiceNo}`,
            titleAr: `فاتورة ميس مشتركة • حصتك ${shareStr} د.ب`,
            bodyAr: `${group.group_name}: الإجمالي ${totalStr} د.ب (${memberRows.length} أعضاء) • فاتورة #${verifiedInvoiceNo}`,
            metadata: { messId, groupName: group.group_name, groupTotal: finalTotal, memberCount: memberRows.length }
          }).catch((e: any) => console.warn('[Edge Mess Push] Dispatch notice:', e?.message));

          messPushPromises.push(pushPromise);
        }
      } catch (_) {}

      if (messPushPromises.length > 0) {
        if (c.executionCtx && typeof c.executionCtx.waitUntil === 'function') {
          c.executionCtx.waitUntil(Promise.allSettled(messPushPromises));
        }
        try {
          await Promise.race([
            Promise.allSettled(messPushPromises),
            new Promise((resolve) => setTimeout(resolve, 2000))
          ]);
        } catch (_) {}
      }

      const responsePayload = {
        success: true,
        invoiceNo: verifiedInvoiceNo,
        formattedInvoice: verifiedInvoiceNo,
        isMess: true,
        messId,
        groupName: group.group_name,
        shopperName: shopperName || null,
        totalAmount: finalTotal,
        splitAmount,
        memberCount: memberRows.length,
        splits: memberSplits
      };

      tapSettled = true;
      EdgeDeadlockResolver.recordCompletedTap(cartSig, responsePayload);
      resolveTap(responsePayload);

      return c.json(responsePayload);
    } catch (innerErr: any) {
      tapSettled = true;
      EdgeDeadlockResolver.clearTap(cartSig);
      if (rejectTap) rejectTap(innerErr);
      throw innerErr;
    } finally {
      if (!tapSettled) {
        EdgeDeadlockResolver.clearTap(cartSig);
        if (rejectTap) rejectTap(new Error('Mess checkout exited early'));
      }
      if (lockResult && lockResult.release) {
        lockResult.release();
      }
    }
  } catch (err: any) {
    return c.json({ success: false, error: 'Mess checkout failed', details: err?.message }, 500);
  }
});

/**
 * Process Sale Refund & Credit Note Generation (Protected)
 */
salesRouter.post('/refund', requirePosOrManagerAuth, async (c) => {
  const db = getRequestDb(c);
  const tenantId = c.get('tenantId') || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01';
  const storeId = c.get('storeId') || c.env.DEFAULT_STORE_ID || 'store_askar_01';

  try {
    const body = await c.req.json();
    const invoiceNo = (body.invoiceNo || body.invoice_no || '').trim();
    const items = body.items || [];
    const reason = body.reason || 'MISTAKE';
    const destination = body.destination || 'CASH'; // CASH or KHATA_CREDIT
    const processedBy = body.processedBy || 'Manager';

    if (!invoiceNo || items.length === 0) {
      return c.json({ error: 'Invoice number and items to refund are required' }, 400);
    }

    const saleRes = await db.execute({
      sql: `SELECT * FROM Sale WHERE invoiceNo = ? OR id = ? LIMIT 1`,
      args: [invoiceNo, invoiceNo]
    });

    if (!saleRes.rows || saleRes.rows.length === 0) {
      return c.json({ error: `Invoice #${invoiceNo} not found` }, 404);
    }

    const sale = saleRes.rows[0];
    let totalRefundAmount = 0;
    const processedItems: any[] = [];
    const batchStatements: { sql: string; args: any[] }[] = [];
    const refundId = crypto.randomUUID();
    const creditNoteNo = `CN-${String(sale.invoiceNo).replace(/^INV-?/i, '')}-${Date.now().toString().slice(-4)}`;
    const nowRegionalIso = getRegionalIsoString();

    for (const item of items) {
      const qty = Math.max(1, parseInt(item.quantity || item.qty) || 1);
      const unitPrice = Number(item.unitPrice || item.priceAtSale || item.price || 0);
      const lineTotal = Number((qty * unitPrice).toFixed(3));
      totalRefundAmount += lineTotal;
      const prodId = item.productId || item.id;
      const isDamaged = Boolean(item.isDamaged || reason === 'DAMAGED' || reason === 'EXPIRED');

      processedItems.push({
        saleItemId: item.saleItemId || null,
        productId: prodId,
        productName: item.productName || item.name || 'Returned Item',
        quantity: qty,
        unitPrice,
        totalAmount: lineTotal,
        isDamaged
      });

      // Stock routing: Restock if not damaged, or route to WastageLog
      if (isDamaged) {
        batchStatements.push({
          sql: `INSERT INTO WastageLog (id, tenantId, productId, productName, quantity, unitCost, totalLoss, reason, loggedBy, createdAt)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            crypto.randomUUID(), tenantId, prodId,
            item.productName || item.name || 'Damaged Return',
            qty, unitPrice, lineTotal, reason, processedBy, nowRegionalIso
          ]
        });
      } else if (prodId) {
        await ensureStockMovementTable(db, storeId);
        batchStatements.push(
          buildStockMovementFromProductSelect({
            tenantId,
            storeId,
            productLookup: String(prodId),
            signedDeltaQty: qty,
            reasonCode: 'REFUND',
            refType: 'REFUND',
            refId: refundId,
            actorId: processedBy,
            createdAt: nowRegionalIso
          })
        );
        batchStatements.push({
          sql: `UPDATE Product SET stockQuantity = stockQuantity + ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ? OR barcode = ?`,
          args: [qty, prodId, prodId]
        });
        batchStatements.push({
          sql: `UPDATE StoreInventory SET stockQuantity = stockQuantity + ?, updated_at = CURRENT_TIMESTAMP WHERE storeId = ? AND (productId = ? OR productId IN (SELECT id FROM Product WHERE barcode = ?))`,
          args: [qty, storeId, prodId, prodId]
        });
      }
    }

    totalRefundAmount = Number(totalRefundAmount.toFixed(3));

    // 1. Master Refund Record (Must be inserted BEFORE RefundItems to satisfy FK constraints)
    batchStatements.push({
      sql: `INSERT INTO Refund (id, tenantId, saleId, invoiceNo, refundedAmount, reason, destination, itemsJson, processedBy, createdAt)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        refundId, tenantId, sale.id, sale.invoiceNo, totalRefundAmount,
        reason, destination, JSON.stringify(processedItems), processedBy, nowRegionalIso
      ]
    });

    // 2. Insert granular RefundItems referencing the parent Refund
    for (const pi of processedItems) {
      batchStatements.push({
        sql: `INSERT INTO RefundItem (id, tenantId, refundId, saleItemId, productId, productName, quantity, unitPrice, totalAmount, isDamaged)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          crypto.randomUUID(), tenantId, refundId, pi.saleItemId || null,
          pi.productId, pi.productName, pi.quantity, pi.unitPrice, pi.totalAmount, pi.isDamaged ? 1 : 0
        ]
      });
    }

    const refundedMembers: { customerId: string; amount: number }[] = [];
    if (destination === 'KHATA_CREDIT') {
      if (sale.paymentType === 'MESS_KHATA' || !sale.customerId) {
        // Mess Sale refund: split credit note across original participating members
        const linkedRes = await db.execute({
          sql: `SELECT DISTINCT customerId, mess_id FROM KhataLedger WHERE sale_id = ? OR reference LIKE ?`,
          args: [sale.id, `%${sale.invoiceNo}%`]
        });
        const originalMembers = linkedRes.rows || [];
        if (originalMembers.length > 0) {
          const splitRefund = parseFloat((totalRefundAmount / originalMembers.length).toFixed(3));
          const refundRem = parseFloat((totalRefundAmount - (splitRefund * originalMembers.length)).toFixed(3));

          for (let i = 0; i < originalMembers.length; i++) {
            const m: any = originalMembers[i];
            const mCredit = parseFloat((i === 0 ? splitRefund + refundRem : splitRefund).toFixed(3));
            refundedMembers.push({ customerId: String(m.customerId), amount: mCredit });
            const ledgerId = `tx_ref_${refundId.slice(0, 8)}_${m.customerId}`;

            batchStatements.push({
              sql: `INSERT INTO KhataLedger (
                      id, tenantId, storeId, customerId, amount, type, reference,
                      running_balance, syncStatus, timestamp, created_at, mess_id, sale_id
                    ) VALUES (
                      ?, ?, ?, ?, ?, 'CREDIT', ?,
                      (SELECT ROUND(COALESCE(SUM(amount), 0) - ?, 3) FROM KhataLedger WHERE customerId = ?),
                      'SYNCED', ?, ?, ?, ?
                    )`,
              args: [
                ledgerId, tenantId, storeId, m.customerId, -mCredit,
                `Refund Credit Note: ${creditNoteNo} (Inv #${sale.invoiceNo})`,
                mCredit, m.customerId, nowRegionalIso, nowRegionalIso, m.mess_id || null, sale.id
              ]
            });
            batchStatements.push({
              sql: `UPDATE Customer SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?) WHERE id = ?`,
              args: [m.customerId, m.customerId]
            });
          }
        }
      } else if (sale.customerId) {
        const ledgerId = `tx_ref_${refundId.slice(0, 8)}`;
        batchStatements.push({
          sql: `INSERT INTO KhataLedger (
                  id, tenantId, storeId, customerId, amount, type, reference,
                  running_balance, syncStatus, timestamp, created_at, sale_id
                ) VALUES (
                  ?, ?, ?, ?, ?, 'CREDIT', ?,
                  (SELECT ROUND(COALESCE(SUM(amount), 0) - ?, 3) FROM KhataLedger WHERE customerId = ?),
                  'SYNCED', ?, ?, ?
                )`,
          args: [ledgerId, tenantId, storeId, sale.customerId, -totalRefundAmount, creditNoteNo, totalRefundAmount, sale.customerId, nowRegionalIso, nowRegionalIso, sale.id]
        });
        batchStatements.push({
          sql: `UPDATE Customer SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?) WHERE id = ?`,
          args: [sale.customerId, sale.customerId]
        });
      }
    } else {
      // Cash refund expense
      batchStatements.push({
        sql: `INSERT INTO Expense (id, type, category, amount, vatPaid, description, recordedBy, createdAt)
              VALUES (?, 'REFUND', 'CASH_REFUND', ?, 0.0, ?, ?, ?)`,
        args: [
          crypto.randomUUID(), totalRefundAmount,
          `Cash Refund for Invoice #${sale.invoiceNo} [${reason}] (Credit Note: ${creditNoteNo})`, processedBy, nowRegionalIso
        ]
      });
    }

    await db.batch(batchStatements, 'write');

    const refundPushTargets = refundedMembers.length > 0
      ? refundedMembers
      : (sale.customerId ? [{ customerId: String(sale.customerId), amount: totalRefundAmount }] : []);
    if (refundPushTargets.length > 0) {
      const rp = Promise.allSettled(refundPushTargets.map((t) => dispatchEdgeCustomerNotification(db, c.env, {
        eventId: `REFUND_${creditNoteNo}_${t.customerId}`,
        customerId: t.customerId,
        txType: 'REFUND_ISSUED',
        channel: 'payments_high',
        amount: t.amount,
        paymentMethod: destination,
        invoiceNo: String(sale.invoiceNo),
        reference: creditNoteNo,
        titleEn: `Refund Credited • BD ${t.amount.toFixed(3)}`,
        bodyEn: `Refund via ${destination} for Inv #${sale.invoiceNo} (Note ${creditNoteNo}).`,
        titleAr: `تم استرجاع مبلغ • ${t.amount.toFixed(3)} د.ب`,
        bodyAr: `تم الاسترجاع عبر ${destination} للفاتورة #${sale.invoiceNo} (${creditNoteNo}).`
      })));
      if (c.executionCtx?.waitUntil) c.executionCtx.waitUntil(rp);
    }

    return c.json({
      success: true,
      refund: {
        id: refundId,
        invoiceNo: sale.invoiceNo,
        refundedAmount: totalRefundAmount,
        creditNoteNo,
        reason,
        destination,
        processedBy
      },
      creditNoteNo,
      refundedAmount: totalRefundAmount,
      destination,
      reason
    });
  } catch (err: any) {
    return c.json({ error: 'Failed to process refund', details: err?.message }, 500);
  }
});

// (Note: Void Sale is canonicalized below via handleVoidSaleEdge)

/**
 * List Refund History
 */
salesRouter.get('/refunds', requireManagerAuth, async (c) => {
  const db = getRequestDb(c);
  const tenantId = c.get('tenantId') || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01';
  try {
    const res = await db.execute({
      sql: `SELECT * FROM Refund WHERE tenantId = ? ORDER BY datetime(createdAt) DESC LIMIT 100`,
      args: [tenantId]
    });
    return c.json({ success: true, refunds: res.rows });
  } catch (err: any) {
    return c.json({ error: 'Failed to fetch refunds', details: err?.message }, 500);
  }
});

/**
 * Fetch Today's Transactions for Drawer / Shift Review and Cashier Previous Bills (with optional Date Query)
 */
salesRouter.get('/today', async (c) => {
  const db = getRequestDb(c);
  const tenantId = c.get('tenantId') || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01';
  const storeId = c.req.query('storeId') || c.get('storeId') || c.env.DEFAULT_STORE_ID || 'store_askar_01';
  const targetDate = c.req.query('date') || null;
  const isAll = c.req.query('all') === 'true' || c.req.query('all') === '1' || targetDate === 'all' || targetDate === 'ALL' || c.req.path.includes('/history');
  const limit = parseInt(c.req.query('limit') || (isAll ? '500' : '100'), 10);

  let dateWhereClause = '';
  let dateArgs: any[] = [];

  if (targetDate && !isAll) {
    const { startIso, endIso } = getRegionalDayRange(targetDate);
    dateWhereClause = `((s.createdAt >= ? AND s.createdAt <= ?) OR (datetime(s.createdAt) >= datetime(?) AND datetime(s.createdAt) <= datetime(?)) OR (s.createdAt LIKE ?) OR (date(s.createdAt) = ?)) AND `;
    dateArgs = [startIso, endIso, startIso, endIso, `${targetDate}%`, targetDate];
  } else if (isAll) {
    dateWhereClause = '';
    dateArgs = [];
  } else {
    const { startIso } = getRegionalDayRange();
    dateWhereClause = `(s.createdAt >= ? OR datetime(s.createdAt) >= datetime(?)) AND `;
    dateArgs = [startIso, startIso];
  }

  try {
    const res = await db.execute({
      sql: `SELECT s.*, 
                   c.name as customerName,
                   COALESCE(
                     json_group_array(
                       CASE WHEN i.id IS NOT NULL THEN
                         json_object(
                           'id', i.id,
                           'saleId', i.saleId,
                           'productId', i.productId,
                           'quantity', i.quantity,
                           'qty', i.quantity,
                           'priceAtSale', i.priceAtSale,
                           'price', i.priceAtSale,
                           'sellingPrice', i.priceAtSale,
                           'unitPrice', i.priceAtSale,
                           'total_price', i.total_price,
                           'costAtSale', i.costAtSale,
                           'unitCost', i.costAtSale,
                           'name', COALESCE(p.name, 'Item #' || i.productId),
                           'productName', COALESCE(p.name, 'Item #' || i.productId),
                           'nameAr', p.name_ar,
                           'is_weighed_item', p.is_weighed_item,
                           'barcode', COALESCE(p.barcode, i.productId)
                         )
                       ELSE NULL END
                     ), '[]'
                   ) as items_json
            FROM Sale s
            LEFT JOIN Customer c ON s.customerId = c.id
            LEFT JOIN SaleItem i ON s.id = i.saleId
            LEFT JOIN Product p ON i.productId = p.id OR i.productId = p.barcode
            WHERE ${dateWhereClause}${getSaleTenantSql(tenantId, 's')}
              AND (s.storeId = ? OR ? = 'all' OR s.storeId IS NULL)
            GROUP BY s.id
            ORDER BY s.createdAt DESC
            LIMIT ?`,
      args: [...dateArgs, tenantId, storeId, storeId, limit]
    });

    const formattedSales = res.rows.map((row: any) => {
      let items = [];
      try {
        items = typeof row.items_json === 'string'
          ? JSON.parse(row.items_json).filter((it: any) => it && it.id !== null)
          : (Array.isArray(row.items_json) ? row.items_json : []);
      } catch {
        items = [];
      }
      return {
        ...row,
        items
      };
    });

    return c.json({ success: true, sales: formattedSales, count: formattedSales.length });
  } catch (err: any) {
    return c.json({ error: 'Failed to query today sales', details: err?.message }, 500);
  }
});

salesRouter.get('/history', async (c) => {
  return salesRouter.fetch(new Request(new URL(`/today${c.req.url.includes('?') ? c.req.url.substring(c.req.url.indexOf('?')) : ''}`, c.req.url).toString(), c.req.raw), c.env);
});

/**
 * Fetch Full Invoice Details by Invoice Number
 */
salesRouter.get('/invoice/:invoiceNo', async (c) => {
  const db = getRequestDb(c);
  const invoiceNo = c.req.param('invoiceNo');

  try {
    const saleRes = await db.execute({
      sql: `SELECT s.*, c.name as customerName, c.phone as customerPhone, c.cpr as customerCpr
            FROM Sale s
            LEFT JOIN Customer c ON s.customerId = c.id
            WHERE s.invoiceNo = ? OR s.id = ? LIMIT 1`,
      args: [invoiceNo, invoiceNo]
    });

    if (!saleRes.rows || saleRes.rows.length === 0) {
      // Fallback: check KhataLedger for ledger-recorded charges/bills
      const lRes = await db.execute({
        sql: `SELECT * FROM KhataLedger WHERE reference = ? OR id = ? OR sale_id = ? OR reference LIKE ? LIMIT 1`,
        args: [invoiceNo, invoiceNo, invoiceNo, `%${invoiceNo}%`]
      });
      if (lRes.rows && lRes.rows.length > 0) {
        const lRow = lRes.rows[0];
        if (lRow.sale_id) {
          const sFallback = await db.execute({
            sql: `SELECT s.*, c.name as customerName, c.phone as customerPhone, c.cpr as customerCpr
                  FROM Sale s
                  LEFT JOIN Customer c ON s.customerId = c.id
                  WHERE s.id = ? LIMIT 1`,
            args: [lRow.sale_id]
          });
          if (sFallback.rows && sFallback.rows.length > 0) {
            const sale = sFallback.rows[0];
            const itemsRes = await db.execute({
              sql: `SELECT i.*, p.name, p.name as productName, p.barcode
                    FROM SaleItem i
                    LEFT JOIN Product p ON i.productId = p.id OR i.productId = p.barcode
                    WHERE i.saleId = ?`,
              args: [sale.id]
            });
            const items = itemsRes.rows.map((item: any) => ({
              ...item,
              price: item.priceAtSale,
              sellingPrice: item.priceAtSale,
              unitPrice: item.priceAtSale,
              qty: item.quantity,
              total: item.total_price
            }));
            return c.json({
              success: true,
              sale: {
                ...sale,
                items,
                group_total: lRow.group_total ? Number(lRow.group_total) : null,
                member_count: lRow.member_count ? Number(lRow.member_count) : null,
                split_share: lRow.group_total ? Number(lRow.amount) : null
              }
            });
          }
        }
      }
      return c.json({ error: 'Invoice not found' }, 404);
    }

    const sale = saleRes.rows[0];
    const itemsRes = await db.execute({
      sql: `SELECT i.*, p.name, p.name as productName, p.barcode
            FROM SaleItem i
            LEFT JOIN Product p ON i.productId = p.id OR i.productId = p.barcode
            WHERE i.saleId = ?`,
      args: [sale.id]
    });

    const items = itemsRes.rows.map((item: any) => ({
      ...item,
      price: item.priceAtSale,
      sellingPrice: item.priceAtSale,
      unitPrice: item.priceAtSale,
      qty: item.quantity,
      total: item.total_price
    }));

    return c.json({ success: true, sale: { ...sale, items } });
  } catch (err: any) {
    return c.json({ error: 'Failed to fetch invoice', details: err?.message }, 500);
  }
});

/**
 * Query Highest Sequential Invoice Number for NBR Compliance
 */
salesRouter.get('/max-seq', async (c) => {
  const db = getRequestDb(c);
  const storeId = c.req.query('storeId') || c.get('storeId');
  const terminalId = c.req.query('terminalId') || c.get('terminalId');

  try {
    const res = await db.execute({
      sql: `SELECT MAX(invoiceSeq) as maxSeq FROM Sale WHERE storeId = ? AND terminalId = ?`,
      args: [storeId, terminalId]
    });
    const maxSeq = (res.rows && res.rows[0] && typeof res.rows[0].maxSeq === 'number') ? res.rows[0].maxSeq : 0;
    return c.json({ success: true, maxSeq, storeId, terminalId });
  } catch {
    return c.json({ success: true, maxSeq: 0 });
  }
});

/**
 * Void Sale / Invoice & Reverse Customer Khata Balance (Edge Master)
 */
const handleVoidSaleEdge = async (c: any) => {
  const isAuth = await isManagerAuthorizedEdge(c);
  if (!isAuth) {
    return c.json({ error: 'Manager authorization required. Access Denied.' }, 403);
  }

  const db = getRequestDb(c);
  const targetId = c.req.param('invoiceNo') || c.req.param('id');
  const cleanId = String(targetId || '').trim();
  let body: any = {};
  try { body = await c.req.json(); } catch {}
  const reason = String(body.reason || 'Manager Voided Invoice').trim();

  try {
    const explicitSaleId = body.saleId || body.sale_id;
    const explicitTxId = body.txId || body.tx_id;

    let saleRes = await db.execute({
      sql: `SELECT * FROM Sale WHERE UPPER(invoiceNo) = UPPER(?) OR id = ? OR id = ? OR CAST(invoiceSeq AS TEXT) = ? LIMIT 1`,
      args: [cleanId, cleanId, explicitSaleId || cleanId, cleanId]
    });

    let sale = saleRes.rows?.[0];

    // Fallback: Check KhataLedger by reference, id, or sale_id to resolve the linked sale
    if (!sale) {
      const ledgerRes = await db.execute({
        sql: `SELECT * FROM KhataLedger WHERE UPPER(reference) = UPPER(?) OR id = ? OR id = ? OR sale_id = ? OR sale_id = ? LIMIT 1`,
        args: [cleanId, cleanId, explicitTxId || cleanId, cleanId, explicitSaleId || cleanId]
      });
      const ledgerEntry = ledgerRes.rows?.[0];

      if (ledgerEntry) {
        if (ledgerEntry.sale_id) {
          const linkedSaleRes = await db.execute({
            sql: `SELECT * FROM Sale WHERE id = ? LIMIT 1`,
            args: [ledgerEntry.sale_id]
          });
          if (linkedSaleRes.rows && linkedSaleRes.rows.length > 0) {
            sale = linkedSaleRes.rows[0];
          }
        }

        // If there is no Sale record (pure ledger transaction or unmirrored sale), void ledger entry directly
        if (!sale) {
          if (ledgerEntry.type === 'VOIDED' || ledgerEntry.type === 'VOID_REVERSAL') {
            return c.json({
              success: true,
              alreadyVoided: true,
              message: `Ledger entry #${ledgerEntry.id} is already voided.`,
              ledgerId: ledgerEntry.id
            });
          }

          const rawAmt = Number(ledgerEntry.amount || 0);
          const reversalDelta = Number((-rawAmt).toFixed(3));
          const customerId = String(ledgerEntry.customerId || '');
          const subType = ledgerEntry.subledger_type || (ledgerEntry.mess_id ? 'MESS_SHARE' : 'PERSONAL');
          const revId = `tx_void_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

          const statements: { sql: string; args: any[] }[] = [
            {
              sql: `UPDATE KhataLedger SET type = 'VOIDED', reference = 'VOIDED-' || reference, syncStatus = 'SYNCED' WHERE id = ?`,
              args: [ledgerEntry.id]
            },
            {
              sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, running_balance, timestamp, created_at, tenantId, syncStatus, subledger_type, sale_id, mess_id)
                    VALUES (?, ?, ?, 'VOID_REVERSAL', ?, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, ?, 'SYNCED', ?, ?, ?)`,
              args: [revId, customerId, reversalDelta, `VOID-${ledgerEntry.reference || cleanId}`, ledgerEntry.tenantId || 'tenant_askar_01', subType, ledgerEntry.sale_id || null, ledgerEntry.mess_id || null]
            },
            {
              sql: `UPDATE Customer SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?), updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
              args: [customerId, customerId]
            }
          ];

          await db.batch(statements, 'write');

          if (customerId && c.executionCtx?.waitUntil) {
            const absAmt = Math.abs(rawAmt).toFixed(3);
            c.executionCtx.waitUntil(dispatchEdgeCustomerNotification(db, c.env, {
              eventId: `VOID_${revId}`,
              customerId,
              txType: 'VOID_REVERSAL',
              channel: 'payments_high',
              amount: Math.abs(rawAmt),
              reference: String(ledgerEntry.reference || cleanId),
              titleEn: `Transaction Cancelled • BD ${absAmt}`,
              bodyEn: `Entry #${ledgerEntry.reference || cleanId} was reversed.`,
              titleAr: `إلغاء معاملة • ${absAmt} د.ب`,
              bodyAr: `تم عكس القيد #${ledgerEntry.reference || cleanId}.`
            }));
          }

          return c.json({
            success: true,
            isLedgerFallback: true,
            message: `Ledger entry #${ledgerEntry.reference || cleanId} successfully voided and reversed.`,
            reversedAmount: rawAmt,
            customerId
          });
        }
      }
    }

    if (!sale) {
      return c.json({ error: `Sale or Invoice #${cleanId} not found` }, 404);
    }

    if (sale.status === 'VOIDED') {
      return c.json({
        success: true,
        alreadyVoided: true,
        message: `Invoice #${sale.invoiceNo} is already marked as VOIDED.`,
        invoiceNo: sale.invoiceNo,
        saleId: sale.id
      });
    }

    const statements: { sql: string; args: any[] }[] = [];

    statements.push({
      sql: `UPDATE Sale SET status = 'VOIDED', syncStatus = 'SYNCED' WHERE id = ?`,
      args: [sale.id]
    });

    // Reverse ALL linked KhataLedger rows (handles Personal AND multi-member Mess splits)
    const linkedLedgersRes = await db.execute({
      sql: `SELECT * FROM KhataLedger WHERE (sale_id = ? OR (? != '' AND reference LIKE ?)) AND amount > 0 AND type NOT IN ('VOIDED', 'VOID_REVERSAL')`,
      args: [sale.id, sale.invoiceNo || '', `%${sale.invoiceNo || ''}%`]
    });
    const linkedEntries = linkedLedgersRes.rows || [];
    const saleTotal = Number(sale.total || sale.totalAmount || 0);

    if (linkedEntries.length > 0) {
      const affectedCustomerIds = new Set<string>();
      for (const lEntry of linkedEntries) {
        const entryAmt = Number(lEntry.amount || 0);
        const targetCustId = String(lEntry.customerId || '');
        if (!targetCustId || entryAmt <= 0) continue;
        affectedCustomerIds.add(targetCustId);
        const subType = lEntry.subledger_type || (lEntry.mess_id ? 'MESS_SHARE' : 'PERSONAL');
        const revId = `tx_void_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

        statements.push({
          sql: `UPDATE KhataLedger SET reference = CASE WHEN reference LIKE 'VOIDED-%' THEN reference ELSE 'VOIDED-' || reference END, syncStatus = 'SYNCED' WHERE id = ?`,
          args: [lEntry.id]
        });
        statements.push({
          sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, running_balance, timestamp, created_at, tenantId, syncStatus, subledger_type, sale_id, mess_id, group_total, member_count)
                VALUES (?, ?, ?, 'VOID_REVERSAL', ?, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, ?, 'SYNCED', ?, ?, ?, ?, ?)`,
          args: [
            revId,
            targetCustId,
            Number((-entryAmt).toFixed(3)),
            `VOID-${sale.invoiceNo || sale.id}`,
            lEntry.tenantId || sale.tenantId || 'tenant_askar_01',
            subType,
            sale.id,
            lEntry.mess_id || null,
            lEntry.group_total || null,
            lEntry.member_count || null
          ]
        });
      }
      for (const custId of affectedCustomerIds) {
        statements.push({
          sql: `UPDATE Customer SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?), updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
          args: [custId, custId]
        });
      }
    } else if (sale.customerId && saleTotal > 0) {
      const isMess = String(sale.paymentType || '').toUpperCase() === 'MESS_KHATA' && Boolean(sale.mess_id);
      const reversalId = `tx_void_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      statements.push({
        sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, running_balance, timestamp, created_at, tenantId, syncStatus, subledger_type, sale_id, mess_id)
              VALUES (?, ?, ?, 'VOID_REVERSAL', ?, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, ?, 'SYNCED', ?, ?, ?)`,
        args: [
          reversalId,
          sale.customerId,
          -saleTotal,
          `VOID-${sale.invoiceNo}`,
          sale.tenantId || 'tenant_askar_01',
          isMess ? 'MESS_SHARE' : 'PERSONAL',
          sale.id,
          isMess ? sale.mess_id : null
        ]
      });

      statements.push({
        sql: `UPDATE Customer SET balance = MAX(0, balance - ?), updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
        args: [saleTotal, sale.customerId]
      });
    }

    const itemsRes = await db.execute({
      sql: `SELECT productId, quantity FROM SaleItem WHERE saleId = ?`,
      args: [sale.id]
    });

    if (itemsRes.rows && itemsRes.rows.length > 0) {
      const voidStoreId = String(sale.storeId || c.get('storeId') || c.env.DEFAULT_STORE_ID || 'store_askar_01');
      await ensureStockMovementTable(db, voidStoreId);
      for (const item of itemsRes.rows) {
        const pId = String(item.productId || '');
        const qty = Number(item.quantity || 0);
        if (pId && qty > 0) {
          statements.push(
            buildStockMovementFromProductSelect({
              tenantId: String(sale.tenantId || c.get('tenantId') || 'tenant_askar_01'),
              storeId: voidStoreId,
              productLookup: pId,
              signedDeltaQty: qty,
              reasonCode: 'REFUND',
              refType: 'SALE_VOID',
              refId: String(sale.id),
              actorId: 'Manager'
            })
          );
          statements.push({
            sql: `UPDATE Product SET stockQuantity = stockQuantity + ? WHERE id = ? OR barcode = ?`,
            args: [qty, pId, pId]
          });
          if (sale.storeId) {
            statements.push({
              sql: `UPDATE StoreInventory SET stockQuantity = stockQuantity + ? WHERE (productId = ? OR productId = ?) AND storeId = ?`,
              args: [qty, pId, pId, sale.storeId]
            });
          }
        }
      }
    }

    await db.batch(statements, 'write');

    if (sale.customerId && c.executionCtx?.waitUntil) {
      const absTotal = Math.abs(saleTotal).toFixed(3);
      c.executionCtx.waitUntil(dispatchEdgeCustomerNotification(db, c.env, {
        eventId: `VOID_SALE_${sale.id}`,
        customerId: String(sale.customerId),
        txType: 'VOID_REVERSAL',
        channel: 'payments_high',
        amount: Math.abs(saleTotal),
        invoiceNo: String(sale.invoiceNo || ''),
        reference: String(sale.invoiceNo || sale.id),
        titleEn: `Transaction Cancelled • BD ${absTotal}`,
        bodyEn: `Invoice #${sale.invoiceNo} was voided and balance reversed.`,
        titleAr: `إلغاء فاتورة • ${absTotal} د.ب`,
        bodyAr: `تم إلغاء الفاتورة #${sale.invoiceNo} وعكس المبلغ.`
      }));
    }

    return c.json({
      success: true,
      message: `Invoice #${sale.invoiceNo} successfully voided and reversed.`,
      invoiceNo: sale.invoiceNo,
      saleId: sale.id,
      reversedTotal: saleTotal,
      restockedCount: itemsRes.rows?.length || 0
    });
  } catch (err: any) {
    return c.json({ error: 'Failed to void sale', details: err?.message }, 500);
  }
};

salesRouter.post('/invoice/:invoiceNo/void', handleVoidSaleEdge);
salesRouter.post('/:id/void', handleVoidSaleEdge);
salesRouter.post('/api/sales/invoice/:invoiceNo/void', handleVoidSaleEdge);
salesRouter.post('/api/sales/:id/void', handleVoidSaleEdge);

