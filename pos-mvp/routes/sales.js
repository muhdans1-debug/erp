import { SaleRepository } from '../repositories/SaleRepository.js';
import { SalesService, SalesRepository } from '../modules/sales/index.js';
import { KhataService } from '../modules/khata/index.js';
import crypto from 'crypto';
import bcrypt from 'bcrypt';
import { db, recordStockMovement } from '../db.js';
import { managerAuth, isManagerAuthorized } from '../middleware/auth.js';
import {
  generateNextInvoiceNumber,
  extractInvoiceSeq,
  advanceInvoiceSequenceAtLeast
} from '../services/invoiceSequence.js';
import { ensureRegionalIso, getRegionalIsoString, getRegionalDayRange } from '../utils/time.js';
import { mirrorSaleToCloud, mirrorCustomerToCloud, mirrorLedgerEntryToCloud, recordOutboxEvent } from '../services/cloudSync.js';
import { broadcastTransactionEvent, broadcastMessSplitNotification } from '../services/pushNotificationService.js';
import { raceTimeout } from '../services/realtimeStream.js';
import { TimeTravelService } from '../services/timeTravel.js';
import { IdempotencyService } from '../services/idempotency.js';
import { l1ProductCache } from '../services/l1ProductCache.js';
import { DeadlockResolver } from '../services/deadlockResolver.js';
import { calcLineItem, calcMessSplit, toFils, fromFils, roundBhd } from '../utils/posMath.js';
import { checkDueEnforcementForCustomer, recordKhataChargeCycle, recordKhataPaymentCycles } from '../services/khataDueSyncService.js';
import { notifyRealtimeSale } from '../services/controlRealtimeUplink.js';

export default async function salesRoutes(fastify, options) {

  // 1. Sync Ingestion Route (Master Windows PC catches incoming sales & actively decrements inventory)
  const handleSyncSales = async (request, reply) => {
    const incoming = request.body;
    let sales = [];
    if (Array.isArray(incoming)) {
      sales = incoming;
    } else if (incoming?.sales && Array.isArray(incoming.sales)) {
      sales = incoming.sales;
    } else if (incoming && typeof incoming === 'object' && (incoming.id || incoming.invoiceNo)) {
      sales = [incoming];
    }

    if (!sales || !Array.isArray(sales) || sales.length === 0) {
      return { success: true, processed: 0 };
    }

    // Strict chronological ordering to eliminate running-balance inversion
    sales.sort((a, b) => new Date(a.createdAt || a.created_at || a.offlineTimestamp || 0).getTime() - new Date(b.createdAt || b.created_at || b.offlineTimestamp || 0).getTime());

    // 0ms Fast-Path: Quick check to filter out sales that were already ingested
    const salesToSync = [];
    for (const sale of sales) {
      if (!sale || !sale.id) continue;
      const providedInvoiceNo = sale.invoiceNo || sale.invoice_number;
      try {
        const existing = await db.execute({
          sql: 'SELECT id FROM Sale WHERE id = ? OR invoiceNo = ? LIMIT 1',
          args: [sale.id, providedInvoiceNo || '']
        });
        if (!existing.rows || existing.rows.length === 0) {
          salesToSync.push(sale);
        }
      } catch {
        salesToSync.push(sale); // If check fails, keep in queue to be safe
      }
    }

    if (salesToSync.length === 0) {
      return { success: true, processed: 0, message: 'All sales already synced' };
    }

    // Guard against corrupted mock / zero-price dummy records before opening transaction
    const validSalesToSync = salesToSync.filter(sale => {
      if (!sale || !sale.id) return false;
      const total = Number(sale.total || sale.totalAmount || 0);
      const items = (Array.isArray(sale.items) && sale.items.length > 0)
        ? sale.items
        : (Array.isArray(sale.cart) && sale.cart.length > 0 ? sale.cart : []);
      return !(total <= 0 && items.length === 0);
    });

    if (validSalesToSync.length === 0) {
      return { success: true, processed: 0, message: 'All sales already synced or filtered' };
    }

    // Open a secure transaction so partial failures roll back completely
    const transaction = await db.transaction();
    const affectedCustomerIds = new Set();

    try {
      let processedCount = 0;
      for (const sale of validSalesToSync) {
        if (!sale || !sale.id) continue;

        const providedInvoiceNo = sale.invoiceNo || sale.invoice_number;

        // Strictly preserve and enforce the terminal's sequential NBR Article 53 invoice number
        const invoiceNo = providedInvoiceNo || `INV-${Date.now()}`;
        const total = Number(sale.total || sale.totalAmount || 0);
        const subtotal = Number(sale.subtotal || total);
        const explicitVat = sale.totalVat ?? sale.vatTotal ?? sale.vat;
        const resolvedVat = explicitVat !== undefined && explicitVat !== null && !isNaN(Number(explicitVat))
          ? Number(Number(explicitVat).toFixed(3))
          : (total > subtotal ? Number((total - subtotal).toFixed(3)) : 0);

        // Process line items AND deduct master inventory
        const items = (Array.isArray(sale.items) && sale.items.length > 0)
          ? sale.items
          : (Array.isArray(sale.cart) && sale.cart.length > 0 ? sale.cart : []);

        const paymentType = sale.paymentType || sale.payment_type || 'CASH';
        const status = sale.status || 'COMPLETED';
        let rawTimestamp = sale.createdAt || sale.created_at || sale.offlineTimestamp;
        const serverNow = Date.now();
        const incomingEpoch = rawTimestamp ? new Date(rawTimestamp).getTime() : serverNow;
        if (!isNaN(incomingEpoch)) {
          // If sale timestamp is in the future (> 2 minutes) or from a dead CMOS battery (> 30 days old):
          if (incomingEpoch > serverNow + 120000) {
            fastify.log.warn(`⚠️ [Clock Skew Guard] Sale ${sale.id} (${invoiceNo}) timestamp is in the future (${rawTimestamp}). Clamping to server time.`);
            rawTimestamp = getRegionalIsoString(serverNow);
          } else if (serverNow - incomingEpoch > 30 * 86400000) {
            fastify.log.warn(`⚠️ [Clock Skew Guard] Sale ${sale.id} (${invoiceNo}) timestamp has ancient clock drift (${rawTimestamp}). Re-anchoring to server time.`);
            rawTimestamp = getRegionalIsoString(serverNow);
          }
        }
        const createdAt = ensureRegionalIso(rawTimestamp);
        const customerId = sale.customerId || sale.khata_id || null;
        const employeeId = sale.employeeId || sale.employee_id || null;
        const shiftId = sale.shiftId || sale.shift_id || null;
        const terminalId = sale.terminalId || sale.terminal_id || 'T1';
        const storeId = sale.storeId || sale.store_id || 'store_askar_01';
        const tenantId = (sale.tenantId && sale.tenantId !== 'tenant_1') ? String(sale.tenantId) : 'tenant_askar_01';
        const invoiceSeq = extractInvoiceSeq(invoiceNo, sale.invoiceSeq || sale.sequence || 0);

        // Insert the main receipt header with full financial, tenant, and sequence fields
        await transaction.execute({
          sql: `INSERT INTO Sale (id, tenantId, invoiceNo, invoiceSeq, total, totalAmount, subtotal, totalVat, vatTotal, paymentType, status, syncStatus, customerId, employeeId, shiftId, createdAt, terminalId, storeId) 
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SYNCED', ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO NOTHING`,
          args: [sale.id, tenantId, invoiceNo, invoiceSeq, total, total, subtotal, resolvedVat, resolvedVat, paymentType, status, customerId, employeeId, shiftId, createdAt, terminalId, storeId]
        });

        if (invoiceSeq > 0) {
          await advanceInvoiceSequenceAtLeast(invoiceSeq, terminalId, transaction).catch(() => {});
        }

        // Record Khata ledger and update customer balance if offline credit transaction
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

        if (isMessSync) {
          // Resolve Mess Group and split across registered members
          let targetMessId = sale.messId || sale.mess_id;
          if (!targetMessId && customerId) {
            try {
              const cCheck = await transaction.execute({
                sql: 'SELECT mess_id FROM Customer WHERE id = ? LIMIT 1',
                args: [customerId]
              });
              if (cCheck.rows && cCheck.rows.length > 0 && cCheck.rows[0].mess_id) {
                targetMessId = cCheck.rows[0].mess_id;
              }
            } catch {}
          }

          let groupName = 'Mess Group';
          let memberRows = [];
          if (targetMessId) {
            try {
              const gRes = await transaction.execute({
                sql: 'SELECT group_name FROM MessGroup WHERE id = ? LIMIT 1',
                args: [targetMessId]
              });
              if (gRes.rows && gRes.rows.length > 0) {
                groupName = gRes.rows[0].group_name || groupName;
              }
              const mRes = await transaction.execute({
                sql: `SELECT DISTINCT c.id, c.name
                      FROM Customer c
                      JOIN MessMember mm ON c.id = mm.customer_id
                      WHERE mm.mess_id = ? AND mm.is_active = 1
                        AND (c.is_active = 1 OR c.is_active IS NULL)
                      UNION
                      SELECT c.id, c.name
                      FROM Customer c
                      WHERE c.mess_id = ?
                        AND NOT EXISTS (SELECT 1 FROM MessMember WHERE mess_id = ? AND is_active = 1)
                        AND NOT EXISTS (SELECT 1 FROM MessMember WHERE mess_id = ? AND customer_id = c.id AND is_active = 0)
                        AND (c.is_active = 1 OR c.is_active IS NULL)`,
                args: [targetMessId, targetMessId, targetMessId, targetMessId]
              });
              memberRows = mRes.rows || [];
            } catch {}
          }

          memberRows = DeadlockResolver.sortMembersDeterministically(memberRows);
          if (memberRows.length > 0) {
            const splitResult = calcMessSplit(total, memberRows.length);
            const shopperTag = sale.shopperName ? ` (Shopper: ${sale.shopperName})` : '';

            for (let i = 0; i < memberRows.length; i++) {
              const member = memberRows[i];
              const memberCharge = splitResult.memberShares[i];
              const ledgerId = `khata_${invoiceNo.replace(/[^a-zA-Z0-9_-]/g, '_')}_${member.id}`;
              const ledgerRef = `Mess Split: ${groupName} (${memberRows.length} members)${shopperTag} - ${invoiceNo}`;

              await transaction.execute({
                sql: `INSERT INTO KhataLedger (
                  id, tenantId, customerId, amount, type, reference, running_balance,
                  syncStatus, timestamp, created_at, mess_id, sale_id, group_total, member_count, subledger_type
                ) VALUES (?, 'tenant_askar_01', ?, ?, 'CHARGE', ?, 0, 'PENDING', ?, ?, ?, ?, ?, ?, 'MESS_SHARE')
                ON CONFLICT(id) DO NOTHING`,
                args: [ledgerId, member.id, memberCharge, ledgerRef, createdAt, createdAt, targetMessId, sale.id, total, memberRows.length],
              });

              await recordOutboxEvent(transaction, 'KHATA_CHARGE', ledgerId, {
                customerId: member.id,
                amount: memberCharge,
                type: 'CHARGE',
                subledger_type: 'MESS_SHARE',
                sale_id: sale.id,
                mess_id: targetMessId,
                reference: ledgerRef,
                created_at: createdAt
              }).catch(() => {});

              affectedCustomerIds.add(member.id);
            }
          } else if (customerId) {
            // Fallback to single customer if group has no registered members
            const deterministicLedgerId = `tx_inv_${invoiceNo.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
            await transaction.execute({
              sql: `INSERT INTO KhataLedger (
                id, tenantId, customerId, amount, type, reference, running_balance,
                syncStatus, timestamp, created_at, sale_id, subledger_type
              ) VALUES (?, 'tenant_askar_01', ?, ?, 'CHARGE', ?, 0, 'PENDING', ?, ?, ?, 'PERSONAL')
              ON CONFLICT(id) DO NOTHING`,
              args: [deterministicLedgerId, customerId, total, invoiceNo, createdAt, createdAt, sale.id],
            });

            await recordOutboxEvent(transaction, 'KHATA_CHARGE', deterministicLedgerId, {
              customerId,
              amount: total,
              type: 'CHARGE',
              subledger_type: 'PERSONAL',
              sale_id: sale.id,
              reference: invoiceNo,
              created_at: createdAt
            }).catch(() => {});

            affectedCustomerIds.add(customerId);
          }
        } else if (customerId && isCreditSale) {
          const deterministicLedgerId = `tx_inv_${invoiceNo.replace(/[^a-zA-Z0-9_-]/g, '_')}`;

          await transaction.execute({
            sql: `INSERT INTO KhataLedger (
              id, tenantId, customerId, amount, type, reference, running_balance,
              syncStatus, timestamp, created_at, sale_id, subledger_type
            ) VALUES (?, 'tenant_askar_01', ?, ?, 'CHARGE', ?, 0, 'PENDING', ?, ?, ?, 'PERSONAL')
            ON CONFLICT(id) DO NOTHING`,
            args: [deterministicLedgerId, customerId, total, invoiceNo, createdAt, createdAt, sale.id],
          });

          await recordOutboxEvent(transaction, 'KHATA_CHARGE', deterministicLedgerId, {
            customerId,
            amount: total,
            type: 'CHARGE',
            subledger_type: 'PERSONAL',
            sale_id: sale.id,
            reference: invoiceNo,
            created_at: createdAt
          }).catch(() => {});

          affectedCustomerIds.add(customerId);
        }

        for (let itemIdx = 0; itemIdx < items.length; itemIdx++) {
          const item = items[itemIdx];
          const prodId = item.productId || item.product_id || item.id;
          // Never reuse Product.id as SaleItem.id — guarantees idempotency without hijacking prior bills
          const rawItemId = item.id ? String(item.id).trim() : '';
          const itemId = (!rawItemId || (prodId && rawItemId === String(prodId)))
            ? `si_${sale.id}_${itemIdx}`
            : rawItemId;
          const qty = Number(item.qty ?? item.quantity ?? 1);
          let price = Number(item.priceAtSale ?? item.sellingPrice ?? item.price ?? item.unitPrice ?? 0);

          // If price was omitted from client payload, recover catalog price from Product table
          if (price <= 0 && prodId) {
            try {
              const pLookup = await transaction.execute({
                sql: 'SELECT sellingPrice, purchasePrice, unitCost, vatRate, taxRate FROM Product WHERE id = ? OR barcode = ? LIMIT 1',
                args: [prodId, prodId]
              });
              if (pLookup.rows && pLookup.rows.length > 0 && pLookup.rows[0].sellingPrice) {
                price = Number(pLookup.rows[0].sellingPrice);
              }
            } catch {}
          }

          const vatRate = item.vatRateAtSale !== undefined ? Number(item.vatRateAtSale) : (item.vatRate !== undefined ? Number(item.vatRate) : 10.0);
          const lineCalc = calcLineItem(price, qty, vatRate);
          const totalPrice = Number((item.total_price ?? lineCalc.grossTotal).toFixed(3));
          const vatAmount = Number((item.vatAmount ?? lineCalc.vatAmount).toFixed(3));
          const costPrice = Number(item.costAtSale ?? item.unitCost ?? item.purchasePrice ?? 0);

          // Auto-register missing product from offline sales to satisfy Foreign Key constraint
          if (prodId) {
            const prodExists = await transaction.execute({
              sql: 'SELECT id FROM Product WHERE id = ? LIMIT 1',
              args: [prodId]
            });
            if (!prodExists.rows || prodExists.rows.length === 0) {
              const cartList = Array.isArray(sale.cart) ? sale.cart : [];
              const cartItem = cartList.find((c) => c && (c.id === prodId || c.productId === prodId)) || item;
              const prodName = cartItem.name || item.name || 'Quick / Produce Item';
              const prodPrice = Number(cartItem.price ?? cartItem.sellingPrice ?? price ?? 0);
              const isWeighed = cartItem.is_weighed_item ? 1 : 0;
              const cat = cartItem.category || 'PRODUCE';

              await transaction.execute({
                sql: `INSERT INTO Product (id, tenantId, name, purchasePrice, unitCost, sellingPrice, stockQuantity, taxRate, vatRate, category, is_weighed_item)
                      VALUES (?, 'tenant_askar_01', ?, ?, 0, ?, 0, 0.1, 10.0, ?, ?)
                      ON CONFLICT(id) DO NOTHING`,
                args: [prodId, prodName, Number((prodPrice * 0.7).toFixed(3)), prodPrice, cat, isWeighed]
              });
              fastify.log.info(`[Sync Sales] Auto-registered missing product from offline sale: ${prodId} (${prodName})`);
            }
          }

          // Insert or update the line item with complete normalized financial columns
          await transaction.execute({
            sql: `INSERT INTO SaleItem (id, saleId, productId, quantity, priceAtSale, costAtSale, vatRateAtSale, vatAmount, total_price, tenantId) 
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'tenant_askar_01')
                  ON CONFLICT(id) DO UPDATE SET 
                    quantity = excluded.quantity,
                    priceAtSale = excluded.priceAtSale,
                    costAtSale = excluded.costAtSale,
                    vatRateAtSale = excluded.vatRateAtSale,
                    vatAmount = excluded.vatAmount,
                    total_price = excluded.total_price`,
            args: [itemId, sale.id, prodId, qty, price, costPrice, vatRate, vatAmount, totalPrice]
          });

          // Actively deduct stock from the Master database & record immutable StockMovement
          if (prodId) {
            const pStockRes = await transaction.execute({
              sql: `SELECT id, stockQuantity, tenantId FROM Product WHERE id = ? OR barcode = ? LIMIT 1`,
              args: [prodId, prodId]
            });
            const pStockRow = pStockRes.rows?.[0];
            const beforeQty = Number(pStockRow?.stockQuantity ?? 0);
            const afterQty = Math.max(0, Number((beforeQty - qty).toFixed(3)));
            await transaction.execute({
              sql: `UPDATE Product 
                    SET stockQuantity = MAX(0, stockQuantity - ?) 
                    WHERE id = ? OR barcode = ?`,
              args: [qty, prodId, prodId]
            });
            if (pStockRow?.id) {
              await recordStockMovement(transaction, {
                tenantId: pStockRow.tenantId || sale.tenantId || 'tenant_askar_01',
                storeId,
                productId: pStockRow.id,
                deltaQty: Number((afterQty - beforeQty).toFixed(3)),
                balanceBefore: beforeQty,
                balanceAfter: afterQty,
                reasonCode: 'SALE',
                refType: 'SALE',
                refId: sale.id,
                actorId: employeeId || 'cashier',
                terminalId,
                createdAt
              });
            }
          }
        }
        processedCount++;
      }

      // Reconcile chronological running balances for all affected Khata customers (Sorted to eliminate deadlocks)
      const sortedCustomerIds = Array.from(affectedCustomerIds).sort();
      for (const custId of sortedCustomerIds) {
        const ledgerRes = await transaction.execute({
          sql: `SELECT id, amount FROM KhataLedger 
                WHERE customerId = ? 
                ORDER BY datetime(COALESCE(created_at, timestamp, '1970-01-01')) ASC, rowid ASC`,
          args: [custId]
        });

        let running = 0;
        for (const entry of (ledgerRes.rows || [])) {
          running += Number(entry.amount || 0);
          await transaction.execute({
            sql: `UPDATE KhataLedger SET running_balance = ? WHERE id = ?`,
            args: [Number(running.toFixed(3)), entry.id]
          });
        }

        const finalBalance = Number(running.toFixed(3));
        await transaction.execute({
          sql: `UPDATE Customer SET balance = ? WHERE id = ?`,
          args: [finalBalance, custId]
        });

        if (fastify.websocketServer?.clients) {
          fastify.websocketServer.clients.forEach(client => {
            if (client.readyState === 1) {
              client.send(JSON.stringify({
                type: 'KHATA_BALANCE_UPDATED',
                customerId: custId,
                balance: finalBalance
              }));
            }
          });
        }
      }

      await transaction.commit();
      console.log(`✅ Synced ${processedCount} sales and reconciled running balances.`);

      // Asynchronously mirror synced sales to Turso Cloud (Zero-SPOF)
      for (const s of salesToSync) {
        if (s?.id) {
          mirrorSaleToCloud(s.id).catch(() => {});
          notifyRealtimeSale({
            saleId: s.id,
            invoiceNo: s.invoiceNo || s.id,
            amount: Number(s.totalAmount ?? s.total ?? 0),
            paymentType: s.paymentType || 'CASH',
            customerId: s.customerId || null,
            itemCount: Array.isArray(s.items) ? s.items.length : 0
          });
        }
      }

      // Broadcast to active Fastify WebSocket clients
      if (fastify.websocketServer?.clients) {
        fastify.websocketServer.clients.forEach((client) => {
          if (client.readyState === 1) { // 1 = OPEN
            client.send(JSON.stringify({ 
              type: 'SALE_COMPLETED', 
              payload: { processed: processedCount }, 
              timestamp: new Date().toISOString() 
            }));
          }
        });
      }

      return { success: true, processed: processedCount };
    } catch (error) {
      await transaction.rollback();
      fastify.log.error(error);
      return reply.status(500).send({ error: 'Sync failed, rolled back changes', details: error.message });
    }
  };

  fastify.post('/api/sync/sales', handleSyncSales);
  fastify.post('/api/sales/sync', handleSyncSales);

  // 2. Manager Secured Sales Reporting Endpoint (Supports Date-to-Date Filtering)
  fastify.get('/api/reports/sales', { preHandler: managerAuth }, async (request, reply) => {
    try {
      const { limit = 200, offset = 0, from, startDate, to, endDate } = request.query || {};
      const fromParam = from || startDate;
      const toParam = to || endDate;

      let sql = `SELECT s.*, c.name as customerName 
                 FROM Sale s 
                 LEFT JOIN Customer c ON s.customerId = c.id 
                 WHERE 1=1`;
      const args = [];

      if (fromParam) {
        const fromIso = fromParam.length === 10 ? `${fromParam}T00:00:00.000+03:00` : fromParam;
        sql += ` AND (s.createdAt >= ? OR datetime(s.createdAt) >= datetime(?))`;
        args.push(fromIso, fromIso);
      }
      if (toParam) {
        const toIso = toParam.length === 10 ? `${toParam}T23:59:59.999+03:00` : toParam;
        sql += ` AND (s.createdAt <= ? OR datetime(s.createdAt) <= datetime(?))`;
        args.push(toIso, toIso);
      }

      sql += ` ORDER BY s.createdAt DESC LIMIT ? OFFSET ?`;
      args.push(Number(limit), Number(offset));

      const salesResult = await db.execute({ sql, args });
      const rows = salesResult.rows || [];

      return { success: true, count: rows.length, sales: rows };
    } catch (err) {
      fastify.log.error('Failed to query sales report:', err);
      return reply.status(500).send({ error: 'Failed to retrieve sales report', message: err.message });
    }
  });

  // 2b. Query durable highest invoice sequence for gapless NBR Article 53 compliance
  fastify.get('/api/sales/max-seq', async (request, reply) => {
    try {
      const rawPrefix = String(request.query?.prefix || request.query?.terminal || 'T1')
        .trim()
        .replace(/[^A-Za-z0-9]/g, '')
        .toUpperCase() || 'T1';
      const [saleRes, seqRes] = await Promise.all([
        db.execute({
          sql: 'SELECT MAX(invoiceSeq) as maxSeq FROM Sale WHERE invoiceNo LIKE ?',
          args: [`INV-${rawPrefix}-%`]
        }),
        db.execute({
          sql: 'SELECT current_seq as curSeq FROM InvoiceSequence WHERE name = ? LIMIT 1',
          args: [`Sale_${rawPrefix}`]
        })
      ]);
      const saleMax = saleRes.rows[0]?.maxSeq ? Number(saleRes.rows[0].maxSeq) : 0;
      const tableMax = seqRes.rows[0]?.curSeq ? Number(seqRes.rows[0].curSeq) : 0;
      return { success: true, maxSeq: Math.max(saleMax, tableMax) };
    } catch (e) {
      return { success: false, maxSeq: 0 };
    }
  });

  // 3. Invoice Lookup by Invoice Number or ID (with /api/invoice alias)
  const handleInvoiceLookup = async (request, reply) => {
    const { invoiceNo } = request.params;
    const cleanInv = String(invoiceNo || '').trim();

    try {
      const exactSaleRes = await db.execute({
        sql: `SELECT * FROM Sale WHERE invoiceNo = ? COLLATE NOCASE OR id = ? LIMIT 1`,
        args: [cleanInv, cleanInv]
      });
      let sale = exactSaleRes.rows?.[0] || null;

      if (!sale) {
        // Fallback: check KhataLedger for ledger-recorded charges/bills
        const ledgerQuery = await db.execute({
          sql: 'SELECT * FROM KhataLedger WHERE reference = ? OR id = ? OR sale_id = ? OR reference LIKE ? LIMIT 1',
          args: [cleanInv, cleanInv, cleanInv, `%${cleanInv}%`]
        });
        const ledgerRow = ledgerQuery.rows[0];
        if (ledgerRow && ledgerRow.sale_id) {
          sale = await db.orm.Sale.where({ id: ledgerRow.sale_id }).all().first();
        }

        if (!sale && ledgerRow) {
          let customer = null;
          if (ledgerRow.customerId) {
            customer = await db.orm.Customer.where({ id: ledgerRow.customerId }).all().first();
          }
          const totalAmt = Math.abs(Number(ledgerRow.group_total || ledgerRow.amount || 0));
          const lineCalc = calcLineItem(totalAmt, 1, 10);
          const subtotalAmt = lineCalc.netAmount;
          const vatAmt = lineCalc.vatAmount;
          return {
            success: true,
            sale: {
              id: ledgerRow.sale_id || ledgerRow.id,
              invoiceNo: ledgerRow.reference || cleanInv,
              invoice_no: ledgerRow.reference || cleanInv,
              total: totalAmt,
              subtotal: subtotalAmt,
              tax: vatAmt,
              vat: vatAmt,
              paymentType: ledgerRow.type || 'CREDIT',
              status: ledgerRow.type === 'VOIDED' ? 'VOIDED' : 'COMPLETED',
              createdAt: ledgerRow.created_at || ledgerRow.timestamp,
              customerId: ledgerRow.customerId,
              customer,
              group_total: ledgerRow.group_total ? Number(ledgerRow.group_total) : null,
              member_count: ledgerRow.member_count ? Number(ledgerRow.member_count) : null,
              split_share: ledgerRow.group_total ? Number(ledgerRow.amount) : null,
              items: [
                {
                  id: ledgerRow.id,
                  productName: ledgerRow.reference || (ledgerRow.type === 'CHARGE' ? 'Store Credit Purchase' : 'Khata Ledger Entry'),
                  name: ledgerRow.reference || (ledgerRow.type === 'CHARGE' ? 'Store Credit Purchase' : 'Khata Ledger Entry'),
                  price: totalAmt,
                  unitPrice: totalAmt,
                  sellingPrice: totalAmt,
                  quantity: 1,
                  qty: 1,
                  total: totalAmt,
                  total_price: totalAmt,
                  barcode: 'KHATA-LEDGER'
                }
              ],
              priorRefunds: []
            }
          };
        }
        if (!sale) {
          return reply.status(404).send({ success: false, error: `Invoice #${cleanInv} not found.` });
        }
      }

      // Fetch line items for this sale + only referenced products via batched IN (...) lookup
      const allSaleItems = await db.orm.SaleItem.where({ saleId: sale.id }).all();
      const prodIds = [...new Set(allSaleItems.map((it) => it.productId).filter(Boolean))];
      const prodMap = new Map();
      if (prodIds.length > 0) {
        const placeholders = prodIds.map(() => '?').join(',');
        const prodRes = await db.execute({
          sql: `SELECT id, name, barcode, sellingPrice, purchasePrice, unitCost FROM Product WHERE id IN (${placeholders})`,
          args: prodIds
        });
        for (const p of prodRes.rows || []) {
          prodMap.set(p.id, p);
        }
      }

      let items = allSaleItems.map((item) => {
        const prod = prodMap.get(item.productId);
        const price = Number(item.priceAtSale ?? item.unitPrice ?? item.price ?? item.sellingPrice ?? prod?.sellingPrice ?? 0);
        const qty = Number(item.quantity ?? item.qty ?? 1);
        const lineTotal = Number(item.total_price ?? (price * qty));
        return {
          ...item,
          price,
          unitPrice: price,
          sellingPrice: price,
          priceAtSale: price,
          quantity: qty,
          qty,
          total_price: lineTotal,
          total: lineTotal,
          productName: prod?.name || item.name || `Item #${item.productId}`,
          name: prod?.name || item.name || `Item #${item.productId}`,
          barcode: prod?.barcode || prod?.id,
          unitCost: Number(item.costAtSale ?? prod?.purchasePrice ?? prod?.unitCost ?? 0),
        };
      });

      if (items.length === 0 && Number(sale.total || sale.totalAmount || 0) > 0) {
        const totalAmt = Number(sale.total || sale.totalAmount || 0);
        items = [
          {
            id: sale.id,
            productName: sale.invoiceNo || 'Store Purchase',
            name: sale.invoiceNo || 'Store Purchase',
            price: totalAmt,
            unitPrice: totalAmt,
            sellingPrice: totalAmt,
            quantity: 1,
            qty: 1,
            total: totalAmt,
            total_price: totalAmt,
            barcode: sale.invoiceNo || 'POS-ITEM'
          }
        ];
      }

      // Customer details if Khata
      let customer = null;
      if (sale.customerId) {
        customer = await db.orm.Customer.where({ id: sale.customerId }).all().first();
      }

      // Prior refunds on this sale
      let priorRefunds = [];
      try {
        priorRefunds = await db.orm.Refund.where({ saleId: sale.id }).all();
      } catch {
        priorRefunds = [];
      }

      return {
        success: true,
        sale: {
          ...sale,
          items,
          customer,
          priorRefunds,
        },
      };
    } catch (error) {
      fastify.log.error('Failed to lookup invoice', error);
      return reply.status(500).send({ success: false, error: 'Failed to lookup invoice' });
    }
  };

  fastify.get('/api/sales/invoice/:invoiceNo', handleInvoiceLookup);
  fastify.get('/api/invoice/:invoiceNo', handleInvoiceLookup);

  // --- Dedicated Mess Group Checkout ---
// Dedicated Split-Billing Checkout for Mess Groups (Engine 7 Deadlock & Dual-Tap Collision Protected)
fastify.post('/api/sales/mess-checkout', async (request, reply) => {
  const { cart, items, subtotal, vat, vatTotal, totalVat, total, totalAmount, messId, cardUid, invoiceNo, cashierName, shopperName, shopperId } = request.body || {};

  const rawItems = items || cart || [];
  const finalTotal = Number((totalAmount !== undefined ? totalAmount : (total !== undefined ? total : 0)).toFixed(3));

  if (!messId) {
    return reply.status(400).send({ success: false, error: 'messId is required for Mess checkout' });
  }

  // Engine 7: Compute cart signature and check for dual-card tap collisions
  const cartSig = DeadlockResolver.computeCartSignature(messId, finalTotal, rawItems);
  const tapCollision = DeadlockResolver.checkDualTapCollision(cartSig);

  if (tapCollision.collision) {
    if (tapCollision.status === 'COMPLETED' && tapCollision.result) {
      request.log.info({ cartSig, messId }, '[Engine 7] Completed dual-card tap collision detected: returning cached sale idempotently.');
      return reply.send({
        ...tapCollision.result,
        duplicateTapPrevented: true,
        message: 'Dual-card tap detected: bill already settled by roommate. Single charge preserved.'
      });
    }
    if (tapCollision.status === 'IN_FLIGHT' && tapCollision.inFlightPromise) {
      request.log.info({ cartSig, messId }, '[Engine 7] In-flight dual-card tap collision detected: awaiting companion tap.');
      try {
        const sharedResult = await tapCollision.inFlightPromise;
        return reply.send({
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
  const lockResult = await DeadlockResolver.acquireMessMutex(messId, cashierName || shopperName || 'POS_Register');
  if (!lockResult.acquired) {
    return reply.status(409).send({
      success: false,
      code: 'MESS_LOCK_CONFLICT',
      error: lockResult.error || 'Communal checkout is currently in progress at another terminal. Please wait a moment.',
      heldBy: lockResult.heldBy
    });
  }

  // Register in-flight tap promise so concurrent roommate taps can join cleanly
  let resolveTap, rejectTap;
  let tapSettled = false;
  const checkoutPromise = new Promise((res, rej) => {
    resolveTap = res;
    rejectTap = rej;
  });
  checkoutPromise.catch(() => {});
  DeadlockResolver.registerInFlightTap(cartSig, checkoutPromise);

  try {
    // 1. Fetch group & members
    let group = null;
    let memberRows = [];

    try {
      const gRes = await db.execute({ sql: `SELECT id, group_name FROM MessGroup WHERE id = ? AND id NOT IN (SELECT id FROM DisbandedMessGroup) LIMIT 1`, args: [messId] });
      group = (gRes.rows && gRes.rows.length > 0) ? gRes.rows[0] : null;
      if (group) {
        const mRes = await db.execute({
          sql: `SELECT DISTINCT c.id, c.name, c.phone, c.batchNo, COALESCE(c.is_active, 1) as is_active, COALESCE(c.balance, 0) as balance, COALESCE(c.credit_limit, 30.0) as credit_limit
                FROM Customer c
                JOIN MessMember mm ON c.id = mm.customer_id
                WHERE mm.mess_id = ? AND mm.is_active = 1
                UNION
                SELECT c.id, c.name, c.phone, c.batchNo, COALESCE(c.is_active, 1) as is_active, COALESCE(c.balance, 0) as balance, COALESCE(c.credit_limit, 30.0) as credit_limit
                FROM Customer c
                WHERE c.mess_id = ? AND NOT EXISTS (SELECT 1 FROM MessMember WHERE mess_id = ?)`,
          args: [messId, messId, messId]
        });
        memberRows = mRes.rows || [];
      }
    } catch { }

    if (!group || memberRows.length === 0) {
      const notFoundErr = new Error('Mess group not found or has no active members');
      notFoundErr.statusCode = 400;
      throw notFoundErr;
    }

    // Engine 7: Sort members in deterministic linear order (Havender deadlock-freedom)
    memberRows = DeadlockResolver.sortMembersDeterministically(memberRows);

    // 1.5. Strict Invariant A: Frozen Account Defense Check (Lost/Stolen Card Protection)
    const frozenMembers = memberRows.filter(m => m.is_active === 0 || m.is_active === false || String(m.is_active) === '0');
    if (frozenMembers.length > 0) {
      if (request.body?.excludeFrozen === true) {
        memberRows = memberRows.filter(m => m.is_active !== 0 && m.is_active !== false && String(m.is_active) !== '0');
        if (memberRows.length === 0) {
          return reply.status(400).send({
            success: false,
            code: 'ALL_MEMBERS_FROZEN',
            error: 'Cannot complete communal checkout: All members in this mess group have frozen their accounts.'
          });
        }
      } else {
        return reply.status(400).send({
          success: false,
          code: 'FROZEN_ACCOUNT_DETECTED',
          error: `Communal checkout blocked: Member "${frozenMembers.map(f => f.name).join(', ')}" has frozen their Khata account (Lost/Stolen Card Protection). Pass excludeFrozen=true to split among remaining active members or unfreeze the account first.`,
          frozenMembers: frozenMembers.map(f => ({ id: f.id, name: f.name }))
        });
      }
    }

    // 1.5b. Due-Date Hard Freeze Policy Check (when ENFORCED)
    const mgrAuth = await isManagerAuthorized(request);
    const dueBlockedMembers = [];
    for (const member of memberRows) {
      const dueRes = await checkDueEnforcementForCustomer(member.id, db, { managerOverride: mgrAuth.authorized });
      if (!dueRes.allowed) {
        dueBlockedMembers.push({ id: member.id, name: member.name, error: dueRes.error, overdueBhd: dueRes.overdueBhd });
      }
    }
    if (dueBlockedMembers.length > 0) {
      return reply.status(400).send({
        success: false,
        code: 'KHATA_OVERDUE_HARD_FROZEN',
        error: dueBlockedMembers.map((m) => `${m.name}: ${m.error}`).join('; '),
        dueBlockedMembers,
        requiresManagerPin: true
      });
    }

    // 2. Mathematical equal split (formatted to 3 decimal places for Bahraini Dinars)
    const splitAmount = parseFloat((finalTotal / memberRows.length).toFixed(3));
    const remainder = parseFloat((finalTotal - (splitAmount * memberRows.length)).toFixed(3));

    // 2.5. Strict Invariant B: Pre-Split Collective Solvency Check
    const exceededMembers = [];
    for (let i = 0; i < memberRows.length; i++) {
      const member = memberRows[i];
      const memberCharge = parseFloat((i === 0 ? splitAmount + remainder : splitAmount).toFixed(3));
      const curDebt = Math.max(0, Number(member.balance || 0));
      const limit = Number(member.credit_limit > 0 ? member.credit_limit : 30.0);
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

    if (exceededMembers.length > 0) {
      if (!mgrAuth.authorized) {
        return reply.status(400).send({
          success: false,
          code: 'CREDIT_LIMIT_EXCEEDED',
          error: `Communal checkout rejected: ${exceededMembers.map(m => `Member "${m.name}" (Current Debt: BD ${m.currentDebt.toFixed(3)} + Share: BD ${m.splitShare.toFixed(3)} = BD ${m.projectedDebt.toFixed(3)} > Limit: BD ${m.creditLimit.toFixed(3)})`).join(', ')}. Manager PIN override required.`,
          exceededMembers,
          requiresManagerPin: true
        });
      }
      fastify.log.warn(`[MessCheckout] Credit limit override approved by ${mgrAuth.employee?.name || 'Manager'} for mess "${group.group_name}" (Sale Total: BD ${finalTotal.toFixed(3)})`);
    }

    // 3. Create Master Sale Record
    const saleId = crypto.randomUUID();
    const storeId = request.body?.storeId || 'store_askar_01';
    let finalInv = invoiceNo;
    let finalInvoiceSeq = undefined;
    if (!finalInv || finalInv.startsWith('INV-17')) {
      const { invoiceNo: genNo, invoiceSeq: genSeq } = await generateNextInvoiceNumber(storeId);
      finalInv = genNo;
      finalInvoiceSeq = genSeq;
    }

    let computedSubtotal = 0;
    let computedTotalVat = 0;
    const lineItems = rawItems.map((item) => {
      const safePrice = Math.max(0, Number(item.priceAtSale ?? item.sellingPrice ?? item.price ?? 0));
      const safeQty = Math.max(0.001, Number(item.quantity || item.qty || 1));
      const lineTotal = safePrice * safeQty;
      const rate = item.vatRateAtSale !== undefined ? Number(item.vatRateAtSale) : 10.0;
      let lineTax = 0;
      if (rate === 10) {
        lineTax = lineTotal - (lineTotal / 1.10);
        computedTotalVat += lineTax;
        computedSubtotal += (lineTotal - lineTax);
      } else {
        computedSubtotal += lineTotal;
      }
      return {
        id: crypto.randomUUID(),
        productId: item.productId || item.id,
        quantity: safeQty,
        priceAtSale: safePrice,
        costAtSale: Math.max(0, Number(item.costAtSale ?? item.purchasePrice ?? 0)),
        total_price: Number((safeQty * safePrice).toFixed(3)),
        vatRateAtSale: rate,
        vatAmount: Number(lineTax.toFixed(3))
      };
    });

    const finalSub = Number((subtotal !== undefined ? subtotal : computedSubtotal).toFixed(3));
    const finalVat = Number((totalVat !== undefined ? totalVat : computedTotalVat).toFixed(3));

    // 4. Atomically Create Master Sale AND Post Split Charges
    const memberSplits = [];
    let verifiedInvoiceNo = finalInv;

    // Snapshot pre-sale stock for immutable StockMovement audit
    const messStockBeforeMap = new Map();
    const messProdIds = [...new Set(lineItems.map(li => li.productId).filter(id => id && id !== 'prod_quick'))];
    if (messProdIds.length > 0) {
      try {
        const ph = messProdIds.map(() => '?').join(',');
        const sRes = await db.execute({ sql: `SELECT id, stockQuantity FROM Product WHERE id IN (${ph})`, args: messProdIds });
        for (const r of sRes.rows || []) messStockBeforeMap.set(String(r.id), Number(r.stockQuantity || 0));
      } catch {}
    }

    const saleResult = await SaleRepository.createSale({
      id: saleId,
      invoiceNo: finalInv,
      invoiceSeq: finalInvoiceSeq,
      customerId: null,
      subtotal: finalSub,
      vatTotal: finalVat,
      totalVat: finalVat,
      total: finalTotal,
      totalAmount: finalTotal,
      paymentType: 'MESS_KHATA',
      createdAt: getRegionalIsoString()
    }, lineItems);

    for (const li of lineItems) {
      if (li.productId && li.productId !== 'prod_quick' && messStockBeforeMap.has(String(li.productId))) {
        const beforeQty = messStockBeforeMap.get(String(li.productId));
        const afterQty = Math.max(0, Number((beforeQty - Number(li.quantity || 0)).toFixed(3)));
        messStockBeforeMap.set(String(li.productId), afterQty);
        await recordStockMovement(db, {
          tenantId: 'tenant_askar_01',
          storeId,
          productId: li.productId,
          deltaQty: Number((afterQty - beforeQty).toFixed(3)),
          balanceBefore: beforeQty,
          balanceAfter: afterQty,
          reasonCode: 'SALE',
          refType: 'MESS_SALE',
          refId: saleResult.id,
          actorId: cashierName || shopperName || 'cashier',
          createdAt: saleResult.createdAt
        }).catch(() => {});
      }
    }

    verifiedInvoiceNo = saleResult.invoiceNo || finalInv;
    const shopperTag = shopperName ? ` (Shopper: ${shopperName})` : '';
    const nowIso = getRegionalIsoString();
    const statements = [];

    for (let i = 0; i < memberRows.length; i++) {
      const member = memberRows[i];
      const memberCharge = parseFloat((i === 0 ? splitAmount + remainder : splitAmount).toFixed(3));
      const ledgerRef = `Mess Split: ${group.group_name} (${memberRows.length} members)${shopperTag} - ${verifiedInvoiceNo}`;
      const ledgerEntryId = crypto.randomUUID();

      statements.push({
        sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, tenantId, mess_id, sale_id, group_total, member_count, subledger_type)
              VALUES (?, ?, ?, 'CHARGE', ?, (SELECT ROUND(COALESCE(SUM(amount), 0) + ?, 3) FROM KhataLedger WHERE customerId = ?), 'PENDING', ?, ?, 'tenant_askar_01', ?, ?, ?, ?, 'MESS_SHARE')`,
        args: [ledgerEntryId, member.id, memberCharge, ledgerRef, memberCharge, member.id, nowIso, nowIso, messId, saleId, finalTotal, memberRows.length]
      });

      statements.push({
        sql: `INSERT INTO OutboxEvent (id, topic, entityId, payload, status, createdAt)
              VALUES (?, 'KHATA_CHARGE', ?, ?, 'PENDING', datetime('now'))`,
        args: [
          `evt_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
          ledgerEntryId,
          JSON.stringify({
            customerId: member.id,
            amount: memberCharge,
            type: 'CHARGE',
            subledger_type: 'MESS_SHARE',
            sale_id: saleId,
            mess_id: messId,
            reference: ledgerRef,
            created_at: nowIso
          })
        ]
      });

      statements.push({
        sql: `UPDATE Customer SET balance = COALESCE(balance, 0) + ?, updatedAt = datetime('now') WHERE id = ?`,
        args: [memberCharge, member.id]
      });

      memberSplits.push({
        id: member.id,
        name: member.name,
        amount: memberCharge
      });
    }

    if (statements.length > 0) {
      await db.batch(statements);
      // Sync Mess group cycle obligations cleanly into KhataBillingCycle / KhataRiskSnapshot
      for (const split of memberSplits) {
        await recordKhataChargeCycle({
          customerId: split.id,
          amount: split.amount,
          subledgerType: 'MESS',
          messId,
          referenceDate: nowIso,
          executor: db
        }).catch(() => {});
      }
      // Ordered non-blocking sync: Mirror Mess sale & splits to Turso Cloud FIRST (up to 1.5s wait), THEN push notifications with updated balances
      setImmediate(async () => {
        await raceTimeout(mirrorSaleToCloud(saleId), 1500);
        try {
          for (const split of memberSplits) {
            try {
              const bRes = await db.execute({ sql: `SELECT balance FROM Customer WHERE id = ? LIMIT 1`, args: [split.id] });
              if (bRes.rows && bRes.rows[0]) split.newBalance = Number(bRes.rows[0].balance || 0);
            } catch {}
          }
          broadcastTransactionEvent({
            txType: 'SALE',
            title: `Mess Sale Completed • Inv #${verifiedInvoiceNo}`,
            message: `${Number(finalTotal).toFixed(3)} BHD split among ${memberRows.length} members (${group.group_name})`,
            amount: finalTotal,
            invoiceNo: verifiedInvoiceNo,
            reference: verifiedInvoiceNo,
            paymentMethod: 'MESS_KHATA',
            metadata: {
              saleId,
              messId,
              groupName: group.group_name,
              memberCount: memberRows.length
            }
          });
          broadcastMessSplitNotification({
            saleId,
            invoiceNo: verifiedInvoiceNo,
            messId,
            messName: group.group_name,
            totalAmount: finalTotal,
            memberRows: memberSplits,
            itemCount: Array.isArray(lineItems) ? lineItems.length : 0
          });
        } catch (_) {}
      });
    }

    notifyRealtimeSale({
      saleId,
      invoiceNo: verifiedInvoiceNo,
      amount: finalTotal,
      paymentType: 'MESS_KHATA',
      itemCount: Array.isArray(lineItems) ? lineItems.length : 0,
      cashierName: group.group_name
    });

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

    // Engine 7: Record completed tap in registry and resolve promise
    tapSettled = true;
    DeadlockResolver.recordCompletedTap(cartSig, responsePayload);
    resolveTap(responsePayload);

    return reply.send(responsePayload);
  } catch (err) {
    tapSettled = true;
    DeadlockResolver.clearTap(cartSig);
    if (rejectTap) rejectTap(err);
    fastify.log.error(err);
    const status = err.statusCode || 500;
    return reply.status(status).send({ success: false, error: err.message || 'Mess checkout failed' });
  } finally {
    if (!tapSettled) {
      DeadlockResolver.clearTap(cartSig);
      if (rejectTap) rejectTap(new Error('Mess checkout exited early'));
    }
    if (lockResult && lockResult.release) {
      lockResult.release();
    }
  }
});

// (Note: Customer card binding & Khata settlement are now served modularly via routes/khata.js)
// 3. Updated Checkout & Sales Routes (Bahrain VAT Compliant Per-Item Calculation)
const handleCheckout = async (request, reply) => {
  const { cart, items, subtotal, vat, vatTotal, totalVat, total, totalAmount, customerId, paymentType, invoiceNo, id, employeeId, shiftId } = request.body || {};

  try {
    const rawItems = Array.isArray(items) ? items : (Array.isArray(cart) ? cart : null);
    if (!rawItems || rawItems.length === 0) {
      return reply.status(400).send({ success: false, error: 'Cannot checkout an empty cart or invalid items array.' });
    }

    // 0. Idempotency Check: Prevent duplicate sales / double charges during network retries
    const clientSaleId = request.headers['x-idempotency-key'] || request.body?.idempotencyKey || request.body?.id;
    if (clientSaleId && typeof clientSaleId === 'string' && clientSaleId.trim()) {
      try {
        const existingIdem = await IdempotencyService.getExisting(clientSaleId.trim());
        if (existingIdem) {
          return reply.status(existingIdem.statusCode || 200).send({
            ...existingIdem.responseBody,
            idempotentReplay: true
          });
        }

        const existing = await db.execute({
          sql: `SELECT id, invoiceNo, invoiceSeq, total, totalAmount, subtotal, totalVat, vatTotal, paymentType, createdAt 
                FROM Sale 
                WHERE id = ? LIMIT 1`,
          args: [clientSaleId.trim()]
        });
        if (existing.rows && existing.rows.length > 0) {
          const s = existing.rows[0];
          return reply.status(200).send({
            success: true,
            idempotentReplay: true,
            invoice: s.invoiceNo,
            invoiceNo: s.invoiceNo,
            invoiceNumber: s.invoiceSeq || 0,
            formattedInvoice: s.invoiceNo,
            subtotal: Number(s.subtotal || 0),
            totalVat: Number(s.totalVat || s.vatTotal || 0),
            totalAmount: Number(s.totalAmount || s.total || 0)
          });
        }
      } catch (checkErr) {
        fastify.log.warn(`[handleCheckout] Idempotency check warning: ${checkErr.message}`);
      }
    }

    const saleId = (clientSaleId && typeof clientSaleId === 'string' && clientSaleId.trim()) 
      ? clientSaleId.trim() 
      : crypto.randomUUID();

    // 1. Fetch catalog data to verify prices server-side (L1 RAM Cache first)
    const productLookupIds = rawItems
      .map(item => item.productId || item.id)
      .filter(Boolean);

    let productMap = new Map();
    const missingIds = [];
    for (const pid of productLookupIds) {
      const cached = l1ProductCache.lookup(pid);
      if (cached) {
        productMap.set(String(cached.id), cached);
        if (cached.barcode) productMap.set(String(cached.barcode), cached);
      } else {
        missingIds.push(pid);
      }
    }

    if (missingIds.length > 0) {
      try {
        const placeholders = missingIds.map(() => '?').join(',');
        const dbProducts = await db.execute({
          sql: `SELECT id, barcode, name, sellingPrice, vatRate, taxRate, purchasePrice, unitCost, is_weighed_item 
                FROM Product 
                WHERE id IN (${placeholders}) OR barcode IN (${placeholders})`,
          args: [...missingIds, ...missingIds]
        });
        if (dbProducts.rows) {
          for (const p of dbProducts.rows) {
            productMap.set(String(p.id), p);
            if (p.barcode) {
              productMap.set(String(p.barcode), p);
            }
            l1ProductCache.set(p);
          }
        }
      } catch (err) {
        fastify.log.warn(`[handleCheckout] Catalog lookup warning: ${err.message}`);
      }
    }

    // 2. Strict Input Sanitation: Validate quantities and prices for all line items
    for (const item of rawItems) {
      const rawQty = item.quantity ?? item.qty;
      const numQty = Number(rawQty);
      if (isNaN(numQty) || numQty <= 0) {
        return reply.status(400).send({
          success: false,
          error: `Invalid quantity for item "${item.name || item.id || 'Unknown'}": must be greater than zero.`
        });
      }

      const rawPrice = item.priceAtSale ?? item.sellingPrice ?? item.price;
      const numPrice = Number(rawPrice);
      if (isNaN(numPrice) || numPrice < 0) {
        return reply.status(400).send({
          success: false,
          error: `Invalid price for item "${item.name || item.id || 'Unknown'}": price cannot be negative.`
        });
      }

      const rawPid = item.productId || item.id;
      const dbProd = rawPid ? productMap.get(String(rawPid)) : null;

      // Discrete non-weighable items must have whole integer quantities
      if (dbProd && !dbProd.is_weighed_item && !Number.isInteger(numQty)) {
        return reply.status(400).send({
          success: false,
          error: `Item "${dbProd.name || item.name}" is a discrete item and requires an integer quantity (${numQty} provided).`
        });
      }
    }

    // Check manager authorization if price overrides or custom discounts are present
    const managerAuth = await isManagerAuthorized(request);
    const isManagerAuthorizedFlag = managerAuth.authorized;

    // Calculate line-item VAT and extract inclusive 10% VAT vs 0% zero-rated
    let computedSubtotal = 0;
    let computedTotalVat = 0;
    let computedFinalTotal = 0;

    const lineItems = rawItems.map((item) => {
      // Strict validation to prevent negative injection tampering
      const safeQty = Math.max(0.001, Number(item.quantity || item.qty || 1));
      let safePrice = Math.max(0, Number(item.priceAtSale ?? item.sellingPrice ?? item.price ?? 0));

      const rawPid = item.productId || item.id;
      const dbProd = rawPid ? productMap.get(String(rawPid)) : null;

      // Price cross-reference against catalog to prevent price tampering
      if (dbProd && dbProd.sellingPrice !== undefined && dbProd.sellingPrice !== null) {
        const catalogPrice = Number(dbProd.sellingPrice);
        if (Math.abs(safePrice - catalogPrice) > 0.001) {
          if (!isManagerAuthorizedFlag) {
            fastify.log.warn(`[handleCheckout] Price tampering prevented for ${rawPid}: client requested BD ${safePrice}, enforced catalog BD ${catalogPrice}`);
            safePrice = catalogPrice;
          }
        }
      } else if (!dbProd && !isManagerAuthorizedFlag) {
        if (safePrice <= 0) {
          throw new Error(`Custom line item "${item.name || 'Custom Item'}" requires manager PIN authorization.`);
        }
      }

      const lineTotal = safePrice * safeQty;
      computedFinalTotal += lineTotal;

      // Determine VAT rate (0% for basic food items, 10% standard rate)
      let rate = 10.0;
      if (dbProd && (dbProd.vatRate !== null && dbProd.vatRate !== undefined)) {
        rate = Number(dbProd.vatRate);
      } else if (dbProd && (dbProd.taxRate !== null && dbProd.taxRate !== undefined)) {
        rate = dbProd.taxRate === 0 ? 0.0 : 10.0;
      } else if (item.vatRateAtSale !== undefined) {
        rate = Number(item.vatRateAtSale);
      } else if (item.vatRate !== undefined) {
        rate = Number(item.vatRate);
      } else if (item.taxRate !== undefined && item.taxRate === 0) {
        rate = 0.0;
      }

      let lineTax = 0;
      if (rate === 10) {
        // Shelf prices in Bahrain retail are Tax-Inclusive: Price - (Price / 1.10)
        lineTax = lineTotal - (lineTotal / 1.10);
        computedTotalVat += lineTax;
        computedSubtotal += (lineTotal - lineTax);
      } else {
        // Zero-Rated 0% (Basic food items: milk, bread, produce, meat)
        computedSubtotal += lineTotal;
      }

      const costPrice = dbProd
        ? Math.max(0, Number(dbProd.purchasePrice ?? dbProd.unitCost ?? 0))
        : Math.max(0, Number(item.costAtSale ?? item.purchasePrice ?? 0));

      return {
        id: crypto.randomUUID(),
        productId: rawPid || null,
        quantity: safeQty,
        priceAtSale: safePrice,
        costAtSale: costPrice,
        total_price: Number((safeQty * safePrice).toFixed(3)),
        vatRateAtSale: rate,
        vatAmount: Number(lineTax.toFixed(3)),
      };
    });

    const finalSubtotal = Number(computedSubtotal.toFixed(3));
    const finalTotalVat = Number(computedTotalVat.toFixed(3));
    const finalTotal = Number(computedFinalTotal.toFixed(3));

    // Resolve effective shift ID & cashier identity: always bind to active OPEN shift
    let effectiveShiftId = shiftId;
    let effectiveEmployeeId = employeeId;
    try {
      const activeShift = await db.orm.Shift.where({ status: 'OPEN' }).all().first();
      if (activeShift) {
        effectiveShiftId = activeShift.id;
        if (!effectiveEmployeeId && activeShift.employeeId) {
          effectiveEmployeeId = activeShift.employeeId;
        }
      } else {
        const openSession = await queryLocalDevDb(`SELECT id, employee_id FROM ShiftSession WHERE status = 'OPEN' ORDER BY opened_at DESC LIMIT 1`);
        if (openSession && openSession.length > 0) {
          effectiveShiftId = openSession[0].id;
          if (!effectiveEmployeeId && openSession[0].employee_id) {
            effectiveEmployeeId = openSession[0].employee_id;
          }
        }
      }
    } catch (err) { }

    const storeId = request.body?.storeId || '001';
    let assignedInvoiceNo = invoiceNo;
    let assignedInvoiceSeq = undefined;
    // If no valid client-assigned invoice, let SaleRepository.createSale atomically assign gapless sequence inside transaction (NBR Article 53)
    if (assignedInvoiceNo && (assignedInvoiceNo.startsWith('INV-17') || assignedInvoiceNo.includes('NaN') || assignedInvoiceNo === '0')) {
      assignedInvoiceNo = undefined;
    }

    // Strict Invariant Check for Individual Credit Sales (CREDIT / NFC_CREDIT)
    const isCreditSale = ['CREDIT', 'NFC_CREDIT'].includes(paymentType);
    if (isCreditSale && customerId) {
      const custRes = await db.execute({
        sql: `SELECT id, name, balance, credit_limit, is_active, COALESCE(is_frozen, 0) as is_frozen FROM Customer WHERE id = ? LIMIT 1`,
        args: [customerId]
      });
      const targetCustomer = custRes.rows?.[0];
      if (targetCustomer) {
        // Freeze check
        if (targetCustomer.is_frozen === 1 || Number(targetCustomer.is_frozen) === 1 || targetCustomer.is_active === 0 || targetCustomer.is_active === false || String(targetCustomer.is_active) === '0') {
          return reply.status(400).send({
            success: false,
            code: 'ACCOUNT_FROZEN',
            error: `Cannot complete credit sale: Customer "${targetCustomer.name}" account is frozen (Lost/Stolen Card Protection).`
          });
        }

        // Due-date policy hard-freeze check (only blocks when ENFORCED and not Manager overridden)
        const dueCheck = await checkDueEnforcementForCustomer(customerId, db, { managerOverride: isManagerAuthorizedFlag });
        if (!dueCheck.allowed) {
          return reply.status(400).send({
            success: false,
            code: dueCheck.code,
            error: dueCheck.error,
            overdueBhd: dueCheck.overdueBhd,
            nextDueDate: dueCheck.nextDueDate,
            requiresManagerPin: true
          });
        }

        // Hard credit limit check
        const curDebt = Math.max(0, Number(targetCustomer.balance || 0));
        const limit = Number(targetCustomer.credit_limit > 0 ? targetCustomer.credit_limit : 30.0);
        const projectedDebt = parseFloat((curDebt + finalTotal).toFixed(3));

        if (limit > 0 && projectedDebt > limit) {
          if (!isManagerAuthorizedFlag) {
            return reply.status(400).send({
              success: false,
              code: 'CREDIT_LIMIT_EXCEEDED',
              error: `Credit limit exceeded for "${targetCustomer.name}": Current Debt BD ${curDebt.toFixed(3)} + Bill BD ${finalTotal.toFixed(3)} = BD ${projectedDebt.toFixed(3)} exceeds limit of BD ${limit.toFixed(3)}. Manager PIN override required.`,
              customer: {
                id: targetCustomer.id,
                name: targetCustomer.name,
                currentDebt: curDebt,
                billAmount: finalTotal,
                projectedDebt,
                creditLimit: limit,
                excessAmount: parseFloat((projectedDebt - limit).toFixed(3))
              },
              requiresManagerPin: true
            });
          }
          fastify.log.warn(`[handleCheckout] Manager override granted for credit limit: "${targetCustomer.name}" (Debt: ${curDebt} + ${finalTotal} > Limit: ${limit})`);
        }
      }
    }

    const saleData = {
      id: saleId,
      invoiceNo: assignedInvoiceNo,
      invoiceSeq: assignedInvoiceSeq,
      customerId: customerId || null,
      subtotal: finalSubtotal,
      vatTotal: finalTotalVat,
      totalVat: finalTotalVat,
      total: finalTotal,
      totalAmount: finalTotal,
      paymentType: paymentType || 'CASH',
      employeeId: effectiveEmployeeId || 'emp_cashier_1',
      shiftId: effectiveShiftId || shiftId || null,
      terminalId: request.body?.terminalId || request.body?.terminal_id || 'T1',
      storeId: request.body?.storeId || request.body?.store_id || 'store_askar_01',
      managerOverride: isManagerAuthorizedFlag,
      createdAt: getRegionalIsoString(),
    };

    // Snapshot pre-checkout stock for immutable StockMovement audit
    const checkoutStockBeforeMap = new Map();
    const checkoutProdIds = [...new Set(lineItems.map(li => li.productId).filter(id => id && id !== 'prod_quick'))];
    if (checkoutProdIds.length > 0) {
      try {
        const ph = checkoutProdIds.map(() => '?').join(',');
        const sRes = await db.execute({ sql: `SELECT id, stockQuantity FROM Product WHERE id IN (${ph})`, args: checkoutProdIds });
        for (const r of sRes.rows || []) checkoutStockBeforeMap.set(String(r.id), Number(r.stockQuantity || 0));
      } catch {}
    }

    const result = await SaleRepository.createSale(saleData, lineItems);

    for (const li of lineItems) {
      if (li.productId && li.productId !== 'prod_quick' && checkoutStockBeforeMap.has(String(li.productId))) {
        const beforeQty = checkoutStockBeforeMap.get(String(li.productId));
        const afterQty = Math.max(0, Number((beforeQty - Number(li.quantity || 0)).toFixed(3)));
        checkoutStockBeforeMap.set(String(li.productId), afterQty);
        await recordStockMovement(db, {
          tenantId: 'tenant_askar_01',
          storeId: saleData.storeId,
          productId: li.productId,
          deltaQty: Number((afterQty - beforeQty).toFixed(3)),
          balanceBefore: beforeQty,
          balanceAfter: afterQty,
          reasonCode: 'SALE',
          refType: 'SALE',
          refId: result.id,
          actorId: saleData.employeeId || 'cashier',
          terminalId: saleData.terminalId,
          createdAt: result.createdAt
        }).catch(() => {});
      }
    }

    // 0. Ordered Cloud Mirror -> Notification & Real-Time Stream (Eliminates Push-Before-Cloud stale read race)
    setImmediate(async () => {
      await raceTimeout(mirrorSaleToCloud(result.id), 1500);
      if (saleData.customerId && Number(finalTotal) > 0) {
        try {
          let custName = null;
          let custBalance = null;
          try {
            const cRes = await db.execute({
              sql: 'SELECT name, balance FROM Customer WHERE id = ? LIMIT 1',
              args: [saleData.customerId]
            });
            if (cRes.rows && cRes.rows.length > 0) {
              custName = cRes.rows[0].name;
              custBalance = cRes.rows[0].balance !== undefined ? Number(cRes.rows[0].balance) : null;
            }
          } catch {}

          broadcastTransactionEvent({
            txType: 'SALE',
            title: custName ? `Layali Supermarket • Purchase Notice` : `Sale Completed • Inv #${result.invoiceNo || 'N/A'}`,
            message: `${custName ? `${custName}: ` : ''}Purchased ${lineItems?.length || 1} items (${Number(finalTotal).toFixed(3)} BHD) via ${saleData.paymentType || 'CASH'}. Inv #${result.invoiceNo}`,
            amount: finalTotal,
            newBalance: custBalance,
            formattedAmount: `${Number(finalTotal).toFixed(3)} BHD`,
            invoiceNo: result.invoiceNo,
            reference: result.invoiceNo,
            paymentMethod: saleData.paymentType || 'CASH',
            customerId: saleData.customerId,
            customerName: custName,
            metadata: {
              saleId: result.id,
              customerId: saleData.customerId,
              itemCount: lineItems?.length || 0
            }
          });
        } catch (_) {}
      }
    });

    notifyRealtimeSale({
      saleId: result.id,
      invoiceNo: result.invoiceNo,
      amount: finalTotal,
      paymentType: saleData.paymentType || 'CASH',
      customerId: saleData.customerId || null,
      itemCount: lineItems?.length || 0
    });

    // 1. Broadcast SALE_COMPLETED to all active Fastify WebSocket clients (Manager Dashboard, secondary POS)
    if (fastify.websocketServer?.clients) {
      fastify.websocketServer.clients.forEach(client => {
        if (client.readyState === 1) {
          client.send(JSON.stringify({
            type: 'SALE_COMPLETED',
            payload: {
              id: result.id,
              invoiceNo: result.invoiceNo,
              total: finalTotal,
              paymentType: saleData.paymentType || 'CASH',
              customerId: saleData.customerId || null
            },
            timestamp: new Date().toISOString()
          }));
        }
      });
    }

    // 2. Broadcast atomic Khata balance delta to all connected POS registers
    if (saleData.customerId && ['CREDIT', 'NFC_CREDIT', 'MESS_KHATA'].includes(saleData.paymentType)) {
      if (fastify.websocketServer?.clients) {
        fastify.websocketServer.clients.forEach(client => {
          if (client.readyState === 1) {
            client.send(JSON.stringify({
              type: 'KHATA_BALANCE_UPDATED',
              customerId: saleData.customerId,
              delta: finalTotal
            }));
          }
        });
      }
    }

    // 3. Real-Time Cloud Sync handled atomically inside step 0 ordered setImmediate above

    const responsePayload = {
      success: true,
      sale: {
        id: result.id,
        invoiceNo: result.invoiceNo,
        employeeId: saleData.employeeId,
        shiftId: saleData.shiftId,
        subtotal: finalSubtotal,
        totalVat: finalTotalVat,
        total: finalTotal,
        totalAmount: finalTotal
      },
      invoice: result.invoiceNo,
      invoiceNo: result.invoiceNo,
      invoiceNumber: result.invoiceSeq || 0,
      formattedInvoice: result.invoiceNo,
      subtotal: finalSubtotal,
      totalVat: finalTotalVat,
      totalAmount: finalTotal
    };

    if (clientSaleId) {
      IdempotencyService.record(clientSaleId, '/api/sales', request.body, 200, responsePayload).catch(() => {});
    }

    return responsePayload;
  } catch (error) {
    fastify.log.error(error);
    reply.status(500).send({ success: false, error: `Database write failed: ${error?.message || error}` });
  }
};

fastify.post('/checkout', handleCheckout);
fastify.post('/api/sales', handleCheckout);

  // --- Refunds, Voiding & Today Sales ---
// 2. Process Item Return & Refund Transaction (Protected by Manager Auth)
const handleRefundSale = async (request, reply) => {
  const { invoiceNo, items, reason, destination, processedBy } = request.body || {};

  if (!invoiceNo) {
    return reply.status(400).send({ success: false, error: 'Invoice number is required.' });
  }
  if (!Array.isArray(items) || items.length === 0) {
    return reply.status(400).send({ success: false, error: 'At least one item must be selected for return.' });
  }

  const cleanInv = String(invoiceNo).trim();

  try {
    const result = await db.transaction(async (tx) => {
      // 1. Locate the original sale via atomic, indexed seek
      let sale = null;
      const exactRes = await tx.execute({
        sql: `SELECT * FROM Sale WHERE UPPER(invoiceNo) = UPPER(?) OR id = ? LIMIT 1`,
        args: [cleanInv, cleanInv]
      });

      if (exactRes.rows && exactRes.rows.length > 0) {
        sale = exactRes.rows[0];
      }

      if (!sale) {
        throw new Error(`Invoice #${cleanInv} not found in database.`);
      }

      // 2. Pre-fetch all returned products in one batched IN (...) query (eliminates N+1 inside TX)
      const uniqueProdIds = [...new Set(items.map((it) => it.productId).filter(Boolean))];
      const refundProdMap = new Map();
      if (uniqueProdIds.length > 0) {
        const ph = uniqueProdIds.map(() => '?').join(',');
        const pRes = await tx.execute({
          sql: `SELECT id, name, purchasePrice, unitCost, stockQuantity, tenantId FROM Product WHERE id IN (${ph})`,
          args: uniqueProdIds
        });
        for (const p of pRes.rows || []) {
          refundProdMap.set(p.id, p);
        }
      }

      let totalRefundAmount = 0;
      const processedItems = [];
      const restockByProduct = new Map();

      for (const item of items) {
        const qty = Math.max(1, parseInt(item.quantity) || 1);
        const unitPrice = Number(item.unitPrice || item.priceAtSale || 0);
        const lineTotal = Number((qty * unitPrice).toFixed(3));
        totalRefundAmount += lineTotal;

        const isDamaged = Boolean(item.isDamaged || reason === 'DAMAGED' || reason === 'EXPIRED');

        processedItems.push({
          saleItemId: item.saleItemId || null,
          productId: item.productId,
          productName: item.productName || 'Returned Item',
          quantity: qty,
          unitPrice,
          totalAmount: lineTotal,
          isDamaged,
        });

        const prod = refundProdMap.get(item.productId) || null;
        const wholesaleCost = Number(prod?.purchasePrice || prod?.unitCost || 0);

        if (isDamaged) {
          await tx.orm.WastageLog.create({
            id: crypto.randomUUID(),
            tenantId: sale.tenantId || 'tenant_1',
            productId: item.productId,
            productName: item.productName || prod?.name || 'Damaged Return',
            quantity: qty,
            unitCost: wholesaleCost,
            totalLoss: Number((wholesaleCost * qty).toFixed(3)),
            reason: reason || 'DAMAGED',
            loggedBy: processedBy || 'Cashier Return',
            createdAt: new Date(),
          });
        } else if (prod) {
          restockByProduct.set(prod.id, (restockByProduct.get(prod.id) || 0) + qty);
        }
      }

      const refundId = crypto.randomUUID();
      for (const [prodId, restockQty] of restockByProduct.entries()) {
        const prodRow = refundProdMap.get(prodId);
        const beforeQty = Number(prodRow?.stockQuantity ?? 0);
        const afterQty = Number((beforeQty + restockQty).toFixed(3));
        await tx.execute({
          sql: `UPDATE Product SET stockQuantity = stockQuantity + ?, updatedAt = datetime('now') WHERE id = ?`,
          args: [restockQty, prodId]
        });
        await recordStockMovement(tx, {
          tenantId: prodRow?.tenantId || sale.tenantId || 'tenant_1',
          storeId: sale.storeId || null,
          productId: prodId,
          deltaQty: restockQty,
          balanceBefore: beforeQty,
          balanceAfter: afterQty,
          reasonCode: 'REFUND',
          refType: 'REFUND',
          refId: refundId,
          actorId: processedBy || 'Cashier'
        });
      }

      totalRefundAmount = Number(totalRefundAmount.toFixed(3));
      const creditNoteNo = `CN-${String(sale.invoiceNo).replace(/^INV-?/i, '')}-${Date.now().toString().slice(-4)}`;
      const refundReason = reason || 'MISTAKE';
      const refundDest = destination || (sale.paymentType === 'CREDIT' ? 'KHATA_CREDIT' : 'CASH');

      // 4. Create master Refund record
      const refundRecord = await tx.orm.Refund.create({
        id: refundId,
        tenantId: sale.tenantId || 'tenant_1',
        saleId: sale.id,
        invoiceNo: sale.invoiceNo,
        refundedAmount: totalRefundAmount,
        reason: refundReason,
        destination: refundDest,
        itemsJson: JSON.stringify(processedItems),
        processedBy: processedBy || 'Cashier',
        createdAt: new Date(),
      });

      // 5. Create granular RefundItem records
      for (const pi of processedItems) {
        await tx.orm.RefundItem.create({
          id: crypto.randomUUID(),
          tenantId: sale.tenantId || 'tenant_1',
          refundId,
          saleItemId: pi.saleItemId,
          productId: pi.productId,
          productName: pi.productName,
          quantity: pi.quantity,
          unitPrice: pi.unitPrice,
          totalAmount: pi.totalAmount,
          isDamaged: pi.isDamaged ? 1 : 0,
        });
      }

      // 6. Handle financial destination: Deduct from Day's Cash OR credit Khata account
      const refundedMessMembers = [];
      if (refundDest === 'KHATA_CREDIT') {
        if (sale.paymentType === 'MESS_KHATA' || !sale.customerId) {
          // Check for linked KhataLedger members for this mess sale
          const linkedRes = await tx.execute({
            sql: `SELECT DISTINCT customerId, mess_id, tenantId FROM KhataLedger WHERE sale_id = ? OR reference LIKE ?`,
            args: [sale.id, `%${sale.invoiceNo}%`]
          });
          const originalMembers = linkedRes.rows || [];
          if (originalMembers.length > 0) {
            const splitRefund = parseFloat((totalRefundAmount / originalMembers.length).toFixed(3));
            const refundRem = parseFloat((totalRefundAmount - (splitRefund * originalMembers.length)).toFixed(3));
            const nowIso = new Date().toISOString();

            for (let i = 0; i < originalMembers.length; i++) {
              const m = originalMembers[i];
              const mCredit = parseFloat((i === 0 ? splitRefund + refundRem : splitRefund).toFixed(3));
              refundedMessMembers.push({ id: m.customerId, amount: mCredit });
              const refId = crypto.randomUUID();
              await tx.execute({
                sql: `INSERT INTO KhataLedger (
                  id, tenantId, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, mess_id, sale_id, subledger_type
                ) VALUES (?, ?, ?, ?, 'PAYMENT_IN', ?, (SELECT ROUND(COALESCE(SUM(amount), 0) - ?, 3) FROM KhataLedger WHERE customerId = ?), 'PENDING', ?, ?, ?, ?, 'MESS_SHARE')`,
                args: [
                  refId,
                  m.tenantId || sale.tenantId || 'tenant_1',
                  m.customerId,
                  -mCredit,
                  `Refund Credit Note: ${creditNoteNo} (Inv #${sale.invoiceNo})`,
                  mCredit,
                  m.customerId,
                  nowIso,
                  nowIso,
                  m.mess_id || null,
                  sale.id
                ]
              });
              await recordOutboxEvent(tx, 'KHATA_PAYMENT', refId, {
                customerId: m.customerId,
                amount: -mCredit,
                type: 'PAYMENT_IN',
                subledger_type: 'MESS_SHARE',
                sale_id: sale.id,
                mess_id: m.mess_id || null,
                reference: `Refund Credit Note: ${creditNoteNo} (Inv #${sale.invoiceNo})`,
                created_at: nowIso
              }).catch(() => {});
              await tx.execute({
                sql: `UPDATE Customer SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?), updatedAt = datetime('now') WHERE id = ?`,
                args: [m.customerId, m.customerId]
              });
            }
          }
        } else if (sale.customerId) {
          // Customer account credit: append negative ledger entry to reduce debt
          const refId = crypto.randomUUID();
          const nowIso = new Date().toISOString();
          await tx.execute({
            sql: `INSERT INTO KhataLedger (
              id, tenantId, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, sale_id, subledger_type
            ) VALUES (?, ?, ?, ?, 'PAYMENT_IN', ?, (SELECT ROUND(COALESCE(SUM(amount), 0) - ?, 3) FROM KhataLedger WHERE customerId = ?), 'PENDING', ?, ?, ?, 'PERSONAL')`,
            args: [
              refId,
              sale.tenantId || 'tenant_1',
              sale.customerId,
              -totalRefundAmount,
              `Refund Credit Note: ${creditNoteNo} (Inv #${sale.invoiceNo})`,
              totalRefundAmount,
              sale.customerId,
              nowIso,
              nowIso,
              sale.id
            ]
          });
          await recordOutboxEvent(tx, 'KHATA_PAYMENT', refId, {
            customerId: sale.customerId,
            amount: -totalRefundAmount,
            type: 'PAYMENT_IN',
            subledger_type: 'PERSONAL',
            sale_id: sale.id,
            reference: `Refund Credit Note: ${creditNoteNo} (Inv #${sale.invoiceNo})`,
            created_at: nowIso
          }).catch(() => {});
          await tx.execute({
            sql: `UPDATE Customer SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?), updatedAt = datetime('now') WHERE id = ?`,
            args: [sale.customerId, sale.customerId]
          });
          await recordKhataPaymentCycles({
            customerId: sale.customerId,
            amount: totalRefundAmount,
            subledgerType: 'PERSONAL',
            referenceDate: nowIso,
            executor: tx
          }).catch(() => {});
        }
      } else {
        // Cash refund: deduct from drawer by logging cash payout expense
        await tx.orm.Expense.create({
          id: crypto.randomUUID(),
          type: 'BUSINESS',
          category: 'REFUND_PAYOUT',
          amount: totalRefundAmount,
          description: `Cash Refund for Invoice #${sale.invoiceNo} [${refundReason}] (Credit Note: ${creditNoteNo})`,
          recordedBy: processedBy || 'Cashier',
          createdAt: new Date(),
        });
      }

      return {
        refund: refundRecord,
        creditNoteNo,
        refundedAmount: totalRefundAmount,
        items: processedItems,
        sale,
        refundedMessMembers,
        destination: refundDest,
        reason: refundReason,
      };
    });

    console.log(
      `↩️ Refund Processed: Invoice #${invoiceNo} -> Credit Note ${result.creditNoteNo} (BD ${result.refundedAmount}) via ${result.destination}`
    );
    // Ordered Cloud Mirror FIRST -> APK & PWA Push Notification for Refund (Customer + Mess Members)
    setImmediate(async () => {
      if (result.sale?.id) {
        await raceTimeout(mirrorSaleToCloud(result.sale.id), 1500);
      }
      try {
        if (Array.isArray(result.refundedMessMembers) && result.refundedMessMembers.length > 0) {
          for (const m of result.refundedMessMembers) {
            let newBal = null;
            try {
              const bRes = await db.execute({ sql: `SELECT balance FROM Customer WHERE id = ? LIMIT 1`, args: [m.id] });
              if (bRes.rows?.[0]) newBal = Number(bRes.rows[0].balance || 0);
            } catch {}
            broadcastTransactionEvent({
              eventId: `REFUND_${result.creditNoteNo}_${m.id}`,
              txType: 'REFUND_ISSUED',
              amount: m.amount,
              newBalance: newBal,
              invoiceNo,
              reference: result.creditNoteNo,
              paymentMethod: result.destination,
              customerId: m.id,
              metadata: { destination: result.destination, reason: result.reason, creditNoteNo: result.creditNoteNo }
            });
          }
        } else {
          let newBal = null;
          if (result.sale?.customerId) {
            try {
              const bRes = await db.execute({ sql: `SELECT balance FROM Customer WHERE id = ? LIMIT 1`, args: [result.sale.customerId] });
              if (bRes.rows?.[0]) newBal = Number(bRes.rows[0].balance || 0);
            } catch {}
          }
          broadcastTransactionEvent({
            txType: 'REFUND_ISSUED',
            title: 'Refund Issued • Credit Note ' + (result.creditNoteNo || ''),
            message: Number(result.refundedAmount || 0).toFixed(3) + ' BHD refunded for Inv #' + invoiceNo + ' via ' + result.destination,
            amount: result.refundedAmount,
            newBalance: newBal,
            invoiceNo,
            reference: result.creditNoteNo,
            paymentMethod: result.destination,
            customerId: result.sale?.customerId || null,
            metadata: {
              destination: result.destination,
              reason: result.reason,
              creditNoteNo: result.creditNoteNo
            }
          });
        }
      } catch (_) {}
    });
    return {
      success: true,
      message: 'Refund processed, stock adjusted, and financial ledger updated.',
      ...result,
    };
  } catch (error) {
    fastify.log.error('Refund transaction failed', error);
    return reply.status(500).send({ success: false, error: error.message || 'Refund processing failed.' });
  }
};

fastify.post('/api/sales/refund', { preHandler: managerAuth }, handleRefundSale);

// 3. Fetch recent refund history (Indexed ORDER BY + LIMIT instead of Refund.all())
fastify.get('/api/sales/refunds', async (request) => {
  try {
    const limit = Math.min(Math.max(parseInt(request.query?.limit, 10) || 200, 1), 1000);
    const res = await db.execute({
      sql: `SELECT * FROM Refund ORDER BY createdAt DESC LIMIT ?`,
      args: [limit]
    });
    return { success: true, refunds: res.rows || [] };
  } catch (error) {
    return { success: false, refunds: [] };
  }
});

// --- BAHRAIN NBR VAT COMPLIANT VOID & CREDIT NOTE ENGINE ---

// 1. Fetch Today's Completed & Voided Transactions for the Manager's Order History Drawer and Cashier Previous Bills (Optimized Single SQL Query with Date Filtering)
const handleGetTodaySales = async (req, reply) => {
  try {
    const targetDate = req.query?.date || null;
    const isAll = req.query?.all === 'true' || req.query?.all === '1' || targetDate === 'all' || targetDate === 'ALL' || req.url.includes('/history');
    const limit = parseInt(req.query?.limit, 10) || (isAll ? 500 : 100);

    let dateWhereClause;
    let queryArgs;

    if (targetDate && targetDate !== 'all' && targetDate !== 'ALL') {
      const { startIso, endIso } = getRegionalDayRange(targetDate);
      dateWhereClause = `WHERE (
        (s.createdAt >= ? AND s.createdAt <= ?)
        OR (datetime(s.createdAt) >= datetime(?) AND datetime(s.createdAt) <= datetime(?))
        OR (s.createdAt LIKE ?)
        OR (date(s.createdAt) = ?)
      )`;
      queryArgs = [startIso, endIso, startIso, endIso, `${targetDate}%`, targetDate];
    } else if (isAll) {
      dateWhereClause = '';
      queryArgs = [];
    } else {
      const { startIso } = getRegionalDayRange();
      dateWhereClause = `WHERE (s.createdAt >= ? OR datetime(s.createdAt) >= datetime(?))`;
      queryArgs = [startIso, startIso];
    }

    const salesRes = await db.execute({
      sql: `WITH recent_sales AS (
              SELECT * FROM Sale s
              ${dateWhereClause}
              ORDER BY s.createdAt DESC
              LIMIT ?
            )
            SELECT s.*, 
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
                           'name', COALESCE(p.name, p2.name, 'Item #' || i.productId),
                           'productName', COALESCE(p.name, p2.name, 'Item #' || i.productId),
                           'nameAr', COALESCE(p.name_ar, p2.name_ar),
                           'is_weighed_item', COALESCE(p.is_weighed_item, p2.is_weighed_item),
                           'barcode', COALESCE(p.barcode, p2.barcode, i.productId)
                         )
                       ELSE NULL END
                     ), '[]'
                   ) as items_json
            FROM recent_sales s
            LEFT JOIN Customer c ON s.customerId = c.id
            LEFT JOIN SaleItem i ON s.id = i.saleId
            LEFT JOIN Product p ON p.id = i.productId
            LEFT JOIN Product p2 ON p2.barcode = i.productId AND p.id IS NULL
            GROUP BY s.id
            ORDER BY s.createdAt DESC`,
      args: [...queryArgs, limit]
    });

    const populated = (salesRes.rows || []).map((sale) => {
      let items = [];
      try {
        if (sale.items_json) {
          const parsed = JSON.parse(sale.items_json);
          items = Array.isArray(parsed) ? parsed.filter(Boolean) : [];
        }
      } catch {
        items = [];
      }
      return {
        ...sale,
        status: sale.status || 'COMPLETED',
        items
      };
    });

    return { success: true, sales: populated, count: populated.length, targetDate: targetDate || 'today' };
  } catch (err) {
    req.log.error(err, 'Failed to fetch sales by date');
    return reply.status(500).send({ success: false, error: err.message });
  }
};

fastify.get('/api/sales/today', handleGetTodaySales);
fastify.get('/api/sales/history', handleGetTodaySales);

// 2. Void & Re-ring / Credit Note Reversal Endpoint
const handleVoidSale = async (req, reply) => {
  const { id } = req.params;
  const cleanId = String(id || '').trim();
  const body = req.body || {};
  const explicitSaleId = body.saleId || body.sale_id;

  try {
    let resolvedSale = null;
    const result = await db.transaction(async (tx) => {
      // 1. Find the original sale via atomic, indexed seek (<5ms without locking DB)
      let sale = null;
      const exactRes = await tx.execute({
        sql: `SELECT * FROM Sale WHERE UPPER(invoiceNo) = UPPER(?) OR id = ? OR id = ? OR CAST(invoiceSeq AS TEXT) = ? LIMIT 1`,
        args: [cleanId, cleanId, explicitSaleId || cleanId, cleanId]
      });

      if (exactRes.rows && exactRes.rows.length > 0) {
        sale = exactRes.rows[0];
      }

      if (!sale) {
        // Fallback: check KhataLedger if this is a ledger-only invoice or transaction
        const ledgerRes = await tx.execute({
          sql: `SELECT * FROM KhataLedger WHERE UPPER(reference) = UPPER(?) OR id = ? OR sale_id = ? LIMIT 1`,
          args: [cleanId, cleanId, cleanId]
        });
        const ledgerEntry = ledgerRes.rows?.[0];
        if (ledgerEntry) {
          if (ledgerEntry.sale_id) {
            const linkedSaleRes = await tx.execute({
              sql: `SELECT * FROM Sale WHERE id = ? LIMIT 1`,
              args: [ledgerEntry.sale_id]
            });
            if (linkedSaleRes.rows && linkedSaleRes.rows.length > 0) {
              sale = linkedSaleRes.rows[0];
            }
          }

          if (!sale) {
            if (ledgerEntry.type === 'VOIDED' || ledgerEntry.type === 'VOID_REVERSAL') {
              return {
                success: true,
                alreadyVoided: true,
                message: `Ledger entry #${ledgerEntry.id} is already voided.`,
                ledgerId: ledgerEntry.id
              };
            }

            const entryAmt = Number(ledgerEntry.amount) || 0;
            const revAmt = -entryAmt;
            const nowIso = new Date().toISOString();
            const revId = `void_rev_${Date.now()}_${crypto.randomUUID().slice(0, 6)}`;
            const subType = ledgerEntry.subledger_type || (ledgerEntry.mess_id ? 'MESS_SHARE' : 'PERSONAL');

            await tx.execute({
              sql: `UPDATE KhataLedger SET type = 'VOIDED', reference = 'VOIDED-' || reference, syncStatus = 'SYNCED' WHERE id = ?`,
              args: [ledgerEntry.id]
            });

            await tx.execute({
              sql: `INSERT INTO KhataLedger (
                id, tenantId, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, mess_id, sale_id, group_total, member_count, subledger_type
              ) VALUES (?, ?, ?, ?, ?, ?, (SELECT ROUND(COALESCE(SUM(amount), 0) + ?, 3) FROM KhataLedger WHERE customerId = ?), 'PENDING', ?, ?, ?, ?, ?, ?, ?)`,
              args: [
                revId,
                ledgerEntry.tenantId || 'tenant_1',
                ledgerEntry.customerId,
                revAmt,
                'VOID_REVERSAL',
                `VOID Reversal: ${ledgerEntry.reference || cleanId}`,
                revAmt,
                ledgerEntry.customerId,
                nowIso,
                nowIso,
                ledgerEntry.mess_id || null,
                ledgerEntry.sale_id || null,
                ledgerEntry.group_total || null,
                ledgerEntry.member_count || null,
                subType
              ]
            });

            await tx.execute({
              sql: `UPDATE Customer SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?), updatedAt = ? WHERE id = ?`,
              args: [ledgerEntry.customerId, nowIso, ledgerEntry.customerId]
            });

            const freshBalRow = await tx.execute({
              sql: `SELECT balance FROM Customer WHERE id = ?`,
              args: [ledgerEntry.customerId]
            });
            const freshBal = Number(freshBalRow.rows?.[0]?.balance || 0);

            return {
              success: true,
              isLedgerFallback: true,
              message: `Ledger entry ${cleanId} successfully voided and reversed`,
              reversedAmount: entryAmt,
              customerId: ledgerEntry.customerId,
              newCustomerBalance: freshBal,
              sale: null
            };
          }
        }
      }

      if (!sale) {
        const notFoundErr = new Error(`Sale with ID/Invoice #${cleanId} not found`);
        notFoundErr.statusCode = 404;
        throw notFoundErr;
      }

      resolvedSale = sale;

      if (sale.status === 'VOIDED') {
        const conflictErr = new Error(`Invoice #${sale.invoiceNo} has already been voided.`);
        conflictErr.statusCode = 409;
        throw conflictErr;
      }

      // 2. Mark the sale as VOIDED (soft-update preserves gapless sequential audit trail for NBR)
      const voidedSale = await tx.orm.Sale.where({ id: sale.id }).update({
        status: 'VOIDED',
      });

      // Post-Tender Phantom Void Sentinel (Anti-Shrinkage Detection)
      const saleCreatedAt = sale.createdAt ? new Date(sale.createdAt).getTime() : 0;
      const voidEpoch = Date.now();
      const timeDeltaSeconds = saleCreatedAt > 0 ? Math.max(0, Math.floor((voidEpoch - saleCreatedAt) / 1000)) : 999;
      const paymentType = String(sale.paymentType || sale.paymentMethod || 'CASH').toUpperCase();
      const isPostTenderCashVoid = paymentType === 'CASH' && timeDeltaSeconds <= 180;

      if (isPostTenderCashVoid) {
        const alertId = `void_alert_${Date.now()}_${crypto.randomUUID().slice(0, 6)}`;
        await tx.execute({
          sql: `INSERT INTO PostTenderVoidAlert (
            id, saleId, invoiceNo, totalAmount, paymentType, cashierId, cashierName, saleCreatedAt, voidedAt, timeDeltaSeconds, reason, status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), ?, 'CASH_SALE_IMMEDIATELY_VOIDED', 'FLAGGED')`,
          args: [
            alertId,
            sale.id,
            sale.invoiceNo,
            Number(sale.total || sale.totalAmount || 0),
            paymentType,
            sale.employeeId || 'unknown',
            sale.cashierName || 'Cashier',
            sale.createdAt,
            timeDeltaSeconds
          ]
        }).catch(() => {});
      }

      // 3. Fetch sale items and restore physical stock without dumping all products
      const saleItems = await tx.orm.SaleItem.where({ saleId: sale.id }).all();

      const restoredProducts = [];
      for (const item of saleItems) {
        const qty = Number(item.quantity) || 1;
        const prodRes = await tx.execute({
          sql: `SELECT id, name, barcode, stockQuantity FROM Product WHERE id = ? OR barcode = ? LIMIT 1`,
          args: [item.productId, item.productId]
        });
        const prod = prodRes.rows?.[0];

        if (prod) {
          const beforeQty = Number(prod.stockQuantity) || 0;
          await tx.execute({
            sql: `UPDATE Product SET stockQuantity = stockQuantity + ?, updatedAt = datetime('now') WHERE id = ?`,
            args: [qty, prod.id]
          });
          const newStock = beforeQty + qty;
          await recordStockMovement(tx, {
            tenantId: sale.tenantId || 'tenant_1',
            storeId: sale.storeId || null,
            productId: prod.id,
            deltaQty: qty,
            balanceBefore: beforeQty,
            balanceAfter: newStock,
            reasonCode: 'REFUND',
            refType: 'SALE_VOID',
            refId: sale.id,
            actorId: req.manager?.name || 'Manager',
            terminalId: sale.terminalId || 'R01'
          });
          restoredProducts.push({
            id: prod.id,
            name: prod.name,
            barcode: prod.barcode,
            restoredQty: qty,
            newStock,
          });
        }
      }

      // 4. Reverse Khata debt if charged to personal credit or communal mess
      const linkedLedgers = await tx.execute({
        sql: `SELECT * FROM KhataLedger WHERE sale_id = ? OR reference LIKE ?`,
        args: [sale.id, `%${sale.invoiceNo}%`]
      });
      const entriesToReverse = (linkedLedgers.rows || []).filter(e => Number(e.amount) > 0);

      if (entriesToReverse.length > 0) {
        const nowIso = new Date().toISOString();
        for (const entry of entriesToReverse) {
          const entryAmt = Number(entry.amount) || 0;
          const revId = crypto.randomUUID();
          const subType = entry.subledger_type || (entry.mess_id ? 'MESS_SHARE' : 'PERSONAL');
          await tx.execute({
            sql: `UPDATE KhataLedger
                  SET reference = CASE WHEN COALESCE(reference, '') LIKE 'VOIDED-%' THEN reference ELSE 'VOIDED-' || COALESCE(reference, 'Sale') END,
                      syncStatus = 'PENDING'
                  WHERE id = ?`,
            args: [entry.id]
          });
          await recordOutboxEvent(tx, 'KHATA_ADJUSTMENT', entry.id, {
            customerId: entry.customerId,
            sale_id: sale.id,
            mess_id: entry.mess_id || null
          }).catch(() => {});
          await tx.execute({
            sql: `INSERT INTO KhataLedger (
              id, tenantId, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, mess_id, sale_id, group_total, member_count, subledger_type
            ) VALUES (?, ?, ?, ?, 'VOID_REVERSAL', ?, (SELECT ROUND(COALESCE(SUM(amount), 0) - ?, 3) FROM KhataLedger WHERE customerId = ?), 'PENDING', ?, ?, ?, ?, ?, ?, ?)`,
            args: [
              revId,
              entry.tenantId || sale.tenantId || 'tenant_1',
              entry.customerId,
              -entryAmt,
              `VOID Reversal: Invoice #${sale.invoiceNo}`,
              entryAmt,
              entry.customerId,
              nowIso,
              nowIso,
              entry.mess_id || null,
              sale.id,
              entry.group_total || null,
              entry.member_count || null,
              subType
            ]
          });
          await recordOutboxEvent(tx, 'KHATA_PAYMENT', revId, {
            customerId: entry.customerId,
            amount: -entryAmt,
            type: 'VOID_REVERSAL',
            subledger_type: subType,
            sale_id: sale.id,
            mess_id: entry.mess_id || null,
            reference: `VOID Reversal: Invoice #${sale.invoiceNo}`,
            created_at: nowIso
          }).catch(() => {});
          await tx.execute({
            sql: `UPDATE Customer SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?), updatedAt = datetime('now') WHERE id = ?`,
            args: [entry.customerId, entry.customerId]
          });
        }
      } else if (sale.customerId && (sale.paymentType === 'CREDIT' || sale.paymentType === 'NFC_CREDIT')) {
        // Fallback for legacy credit sales without linked KhataLedger rows
        const debtReversal = Number(sale.total) || 0;
        const revId = crypto.randomUUID();
        const nowIso = new Date().toISOString();
        await tx.execute({
          sql: `INSERT INTO KhataLedger (
            id, tenantId, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, sale_id, subledger_type
          ) VALUES (?, ?, ?, ?, 'VOID_REVERSAL', ?, (SELECT ROUND(COALESCE(SUM(amount), 0) - ?, 3) FROM KhataLedger WHERE customerId = ?), 'PENDING', ?, ?, ?, 'PERSONAL')`,
          args: [
            revId,
            sale.tenantId || 'tenant_1',
            sale.customerId,
            -debtReversal,
            `VOID Reversal: Invoice #${sale.invoiceNo}`,
            debtReversal,
            sale.customerId,
            nowIso,
            nowIso,
            sale.id
          ]
        });
        await recordOutboxEvent(tx, 'KHATA_PAYMENT', revId, {
          customerId: sale.customerId,
          amount: -debtReversal,
          type: 'VOID_REVERSAL',
          subledger_type: 'PERSONAL',
          sale_id: sale.id,
          reference: `VOID Reversal: Invoice #${sale.invoiceNo}`,
          created_at: nowIso
        }).catch(() => {});
        await tx.execute({
          sql: `UPDATE Customer SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?), updatedAt = datetime('now') WHERE id = ?`,
          args: [sale.customerId, sale.customerId]
        });
      }

      // 5. Generate and record official Bahrain NBR Credit Note
      const creditNoteNo = `CN-${String(sale.invoiceNo).replace(/^INV-?/i, '')}-${Date.now().toString().slice(-4)}`;
      const creditNote = await tx.orm.Refund.create({
        id: crypto.randomUUID(),
        tenantId: sale.tenantId || 'tenant_1',
        saleId: sale.id,
        invoiceNo: sale.invoiceNo,
        refundedAmount: Number(sale.totalAmount || sale.total || 0),
        reason: 'VOID_AND_RE_RING',
        destination: sale.paymentType || 'CASH',
        itemsJson: JSON.stringify(saleItems),
        processedBy: 'Authorized Manager (Void & Re-ring)',
        createdAt: new Date(),
      });

      return {
        voidedSale: {
          ...voidedSale,
          status: 'VOIDED',
          invoiceNo: sale.invoiceNo,
          totalAmount: sale.totalAmount || sale.total,
          vatAmount: sale.totalVat || sale.vatTotal || 0,
          items: saleItems,
        },
        creditNote: {
          id: creditNote.id,
          creditNoteNo,
          invoiceNo: sale.invoiceNo,
          totalRefunded: Number(sale.totalAmount || sale.total || 0),
          vatReversed: Number(sale.totalVat || sale.vatTotal || 0),
          date: new Date().toISOString(),
        },
        restoredProducts,
      };
    });

    if (result?.isLedgerFallback) {
      if (result.customerId) {
        const cRes = await db.execute({ sql: 'SELECT * FROM Customer WHERE id = ? LIMIT 1', args: [result.customerId] });
        const updatedCust = cRes.rows?.[0];
        if (updatedCust) {
          mirrorCustomerToCloud(updatedCust).catch((e) => console.warn('mirrorCustomerToCloud error:', e.message));
        }
        try {
          broadcastTransactionEvent({
            txType: 'VOID_REVERSAL',
            amount: Math.abs(Number(result.reversedAmount || 0)),
            customerId: result.customerId,
            customerName: updatedCust?.name || null,
            newBalance: updatedCust ? Number(updatedCust.balance || 0) : null,
            reference: cleanId
          });
        } catch {}
      }
      return reply.send({
        success: true,
        message: result.message || `Ledger entry #${cleanId} successfully voided and reversed.`,
        reversedAmount: result.reversedAmount,
        result
      });
    }

    if (resolvedSale) {
      TimeTravelService.recordSnapshot({
        entityType: 'SALE',
        entityId: resolvedSale.id,
        mutationType: 'VOID',
        beforeState: resolvedSale,
        afterState: { ...resolvedSale, status: 'VOIDED' },
        authorPin: req.headers?.['x-manager-pin'] || req.manager?.name || 'manager',
        notes: req.body?.reason || 'Manager void request'
      }).catch((e) => console.warn('TimeTravel snapshot error:', e.message));
    }

    let updatedCustomer = null;
    const saleCustId = resolvedSale?.customerId;
    if (saleCustId) {
      const cRes = await db.execute({ sql: 'SELECT * FROM Customer WHERE id = ? LIMIT 1', args: [saleCustId] });
      updatedCustomer = cRes.rows?.[0] || null;
    }

    // Ordered Cloud Mirror -> Push & Real-Time Stream
    setImmediate(async () => {
      const cloudTasks = [];
      if (result.voidedSale?.id) {
        cloudTasks.push(mirrorSaleToCloud(result.voidedSale.id));
      }
      if (updatedCustomer) {
        cloudTasks.push(mirrorCustomerToCloud(updatedCustomer));
      }
      if (cloudTasks.length > 0) {
        await raceTimeout(Promise.allSettled(cloudTasks), 1500);
      }
      if (saleCustId) {
        try {
          broadcastTransactionEvent({
            txType: 'VOID_REVERSAL',
            amount: Math.abs(Number(resolvedSale?.total || resolvedSale?.totalAmount || 0)),
            customerId: saleCustId,
            customerName: updatedCustomer?.name || null,
            newBalance: updatedCustomer ? Number(updatedCustomer.balance || 0) : null,
            invoiceNo: resolvedSale?.invoiceNo || cleanId,
            reference: result.creditNote?.creditNoteNo || resolvedSale?.invoiceNo || cleanId
          });
        } catch {}
      }
    });

    // Real-Time Fleet & Sunmi WebSocket Broadcast
    if (fastify.websocketServer?.clients && resolvedSale) {
      const voidPayload = JSON.stringify({
        type: 'SALE_VOIDED',
        saleId: resolvedSale.id,
        invoiceNo: resolvedSale.invoiceNo,
        customerId: saleCustId || null,
        reversalAmount: Number(resolvedSale.total || resolvedSale.totalAmount || 0)
      });
      const custBalPayload = updatedCustomer ? JSON.stringify({
        type: 'KHATA_BALANCE_UPDATED',
        customerId: saleCustId,
        delta: -Number(resolvedSale.total || resolvedSale.totalAmount || 0),
        balance: Number(updatedCustomer.balance || 0)
      }) : null;
      const catalogPayload = JSON.stringify({
        type: 'CATALOG_UPDATED',
        reason: 'VOID_RESTOCK'
      });

      fastify.websocketServer.clients.forEach((c) => {
        if (c.readyState === 1) {
          c.send(voidPayload);
          if (custBalPayload) c.send(custBalPayload);
          c.send(catalogPayload);
        }
      });
    }

    return reply.send({
      success: true,
      message: `Sale #${result.voidedSale?.invoiceNo || cleanId} successfully voided and inventory restored.`,
      result: result.voidedSale,
      creditNote: result.creditNote,
      restoredProducts: result.restoredProducts,
    });
  } catch (err) {
    if (err?.statusCode === 404 || err?.statusCode === 409) {
      return reply.status(err.statusCode).send({ success: false, error: err.message });
    }
    req.log.error(err, 'Failed to void sale');
    return reply.status(500).send({ success: false, error: err.message });
  }
};

  fastify.post('/api/sales/:id/void', { preHandler: managerAuth }, handleVoidSale);
  fastify.post('/api/sales/invoice/:id/void', { preHandler: managerAuth }, handleVoidSale);
}
