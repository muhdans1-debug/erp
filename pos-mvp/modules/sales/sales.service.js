// ====================================================================
// ASKAR SUPERMARKET ERP - SALES DOMAIN SERVICE
// Encapsulates checkout execution, sequential invoice generation,
// atomic stock deductions, credit sales delegation to Khata, and void rollbacks.
// ====================================================================

import crypto from 'crypto';
import { db } from '../../db.js';
import { SalesRepository } from './sales.repository.js';
import { KhataService } from '../khata/khata.service.js';
import { getNextInvoiceSequence, formatInvoiceNumber, normalizeTerminalId } from '../../services/invoiceSequence.js';
import { ensureRegionalIso } from '../../utils/time.js';
import { mirrorSaleToCloud, recordOutboxEvent } from '../../services/cloudSync.js';

export const SalesService = {
  /**
   * Process and finalize a checkout atomically.
   * Decrements stock, inserts Sale & SaleItems, and delegates Khata credit charge.
   */
  createSale: async ({ saleData, items = [], tx = null }) => {
    const isStandalone = !tx;
    const executor = tx || (await db.transaction('write'));

    try {
      const nowIso = ensureRegionalIso(saleData.createdAt || new Date().toISOString());
      const terminalId = normalizeTerminalId(saleData.terminalId || saleData.terminal_id || 'T1');
      const storeId = saleData.storeId || saleData.store_id || 'store_askar_01';
      const tenantId = saleData.tenantId || 'tenant_askar_01';

      // Strictly sequential gapless invoice sequence
      let seq = Number(saleData.invoiceSeq) > 0 ? Number(saleData.invoiceSeq) : await getNextInvoiceSequence(terminalId, executor);
      let invoiceNo =
        saleData.invoiceNo &&
        !saleData.invoiceNo.includes('NaN') &&
        !saleData.invoiceNo.startsWith('INV-17') &&
        saleData.invoiceNo !== '0' &&
        saleData.invoiceNo !== 'INV-0'
          ? saleData.invoiceNo
          : formatInvoiceNumber(seq, terminalId);

      // Verify invoice uniqueness; if collision, advance sequence
      let collisionAttempts = 0;
      while (collisionAttempts < 10) {
        const existing = await executor.execute({
          sql: `SELECT id FROM Sale WHERE invoiceNo = ? LIMIT 1`,
          args: [invoiceNo]
        });
        if (!existing.rows || existing.rows.length === 0) break;
        collisionAttempts++;
        seq = await getNextInvoiceSequence(terminalId, executor);
        invoiceNo = formatInvoiceNumber(seq, terminalId);
      }

      // Compute totals if not fully provided
      let computedSubtotal = 0;
      let computedVat = 0;
      const normalizedItems = [];

      for (const item of items) {
        const qty = Number(item.quantity ?? item.qty ?? 1);
        const price = Number(item.priceAtSale ?? item.sellingPrice ?? item.price ?? 0);
        const cost = Number(item.costAtSale ?? item.purchasePrice ?? item.costPrice ?? 0);
        const lineTotal = Number(item.total_price ?? item.totalAmount ?? (qty * price).toFixed(3));
        const vatRate = Number(item.vatRateAtSale ?? 10.0);
        const vatAmt = Number(item.vatAmount ?? ((lineTotal * vatRate) / (100 + vatRate)).toFixed(3));

        computedSubtotal += (lineTotal - vatAmt);
        computedVat += vatAmt;

        normalizedItems.push({
          id: item.id || `si_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          tenantId,
          productId: item.productId || item.id,
          quantity: qty,
          priceAtSale: price,
          costAtSale: cost,
          vatRateAtSale: vatRate,
          vatAmount: vatAmt,
          total_price: lineTotal
        });
      }

      const totalVal = Math.round(Number(saleData.total ?? saleData.totalAmount ?? (computedSubtotal + computedVat)) * 1000) / 1000;
      const vatVal = Math.round(Number(saleData.totalVat ?? saleData.vatTotal ?? computedVat) * 1000) / 1000;
      const subtotalVal = Math.round(Number(saleData.subtotal ?? (totalVal - vatVal)) * 1000) / 1000;

      const saleId = saleData.id || `sale_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

      // Insert Sale
      await SalesRepository.insertSale({
        id: saleId,
        tenantId,
        invoiceNo,
        invoiceSeq: seq,
        customerId: saleData.customerId || null,
        shiftId: saleData.shiftId || null,
        employeeId: saleData.employeeId || null,
        subtotal: subtotalVal,
        vatTotal: vatVal,
        totalVat: vatVal,
        total: totalVal,
        totalAmount: totalVal,
        paymentType: saleData.paymentType || 'CASH',
        status: saleData.status || 'COMPLETED',
        syncStatus: saleData.syncStatus || 'PENDING',
        createdAt: nowIso,
        storeId,
        terminalId
      }, executor);

      // Insert Line Items & deduct stock
      for (const item of normalizedItems) {
        item.saleId = saleId;
      }
      await SalesRepository.insertSaleItems(normalizedItems, executor);

      for (const item of normalizedItems) {
        if (item.productId && item.productId !== 'prod_quick') {
          await executor.execute({
            sql: `UPDATE Product 
                  SET stockQuantity = MAX(0, stockQuantity - ?), updatedAt = datetime('now')
                  WHERE id = ? OR barcode = ?`,
            args: [item.quantity, item.productId, item.productId]
          });
        }
      }

      // If credit sale, delegate to KhataService within this transaction
      let khataResult = null;
      const isCredit = ['CREDIT', 'NFC_CREDIT', 'MESS_KHATA', 'KHATA'].includes(saleData.paymentType);
      if (isCredit && saleData.customerId) {
        khataResult = await KhataService.chargeCustomer({
          customerId: saleData.customerId,
          amount: totalVal,
          invoiceNo,
          saleId,
          subledgerType: saleData.subledgerType || 'PERSONAL',
          messId: saleData.messId || null,
          tenantId,
          storeId,
          timestamp: nowIso,
          tx: executor
        });
      }

      if (isStandalone) {
        await executor.commit();
      }

      const result = {
        success: true,
        id: saleId,
        saleId,
        invoiceNo,
        invoiceSeq: seq,
        subtotal: subtotalVal,
        total: totalVal,
        vatTotal: vatVal,
        paymentType: saleData.paymentType || 'CASH',
        status: 'COMPLETED',
        items: normalizedItems,
        khata: khataResult
      };

      if (isStandalone) {
        mirrorSaleToCloud(result).catch(() => {});
      }

      return result;
    } catch (error) {
      if (isStandalone) {
        await executor.rollback().catch(() => {});
      }
      throw error;
    }
  },

  /**
   * Void a sale atomically:
   * Restocks inventory, marks Sale status as VOIDED, and reverses Khata debt via KhataService.
   */
  voidSale: async ({
    saleId = null,
    invoiceNo = null,
    reason = 'Voided by cashier/manager',
    employeeId = null,
    tx = null
  }) => {
    const isStandalone = !tx;
    const executor = tx || (await db.transaction('write'));

    try {
      let sale = null;
      if (saleId) {
        sale = await SalesRepository.findSaleWithItems(saleId, executor);
      }
      if (!sale && invoiceNo) {
        sale = await SalesRepository.findSaleWithItems(invoiceNo, executor);
      }

      // If sale record found in Sale table:
      if (sale) {
        if (sale.status === 'VOIDED') {
          return { success: false, message: 'Sale is already voided', alreadyVoided: true };
        }

        // Restock inventory for each line item
        const items = sale.items || [];
        for (const item of items) {
          const qty = Number(item.quantity || 1);
          const prodId = item.productId;
          if (prodId && prodId !== 'prod_quick') {
            await executor.execute({
              sql: `UPDATE Product 
                    SET stockQuantity = stockQuantity + ?, updatedAt = datetime('now')
                    WHERE id = ? OR barcode = ?`,
              args: [qty, prodId, prodId]
            });
          }
        }

        // Mark Sale as VOIDED
        await SalesRepository.updateSaleStatus(sale.id, 'VOIDED', executor);

        // Reverse Khata debt if credit or ledger entry exists
        const khataVoid = await KhataService.voidEntry({
          saleId: sale.id,
          invoiceNo: sale.invoiceNo,
          reason,
          tx: executor
        });

        if (isStandalone) {
          await executor.commit();
        }

        return {
          success: true,
          saleId: sale.id,
          invoiceNo: sale.invoiceNo,
          restockedItemsCount: items.length,
          reversedKhata: khataVoid.success,
          reversedKhataCount: khataVoid.reversedCount || 0
        };
      }

      // Fallback: If sale record is not in Sale table, check KhataLedger directly
      const khataVoidFallback = await KhataService.voidEntry({
        saleId,
        invoiceNo,
        reason,
        tx: executor
      });

      if (khataVoidFallback.success && khataVoidFallback.reversedCount > 0) {
        if (isStandalone) {
          await executor.commit();
        }
        return {
          success: true,
          saleId,
          invoiceNo,
          restockedItemsCount: 0,
          reversedKhata: true,
          reversedKhataCount: khataVoidFallback.reversedCount,
          note: 'Ledger-only transaction voided'
        };
      }

      throw new Error(`Sale or Invoice #${invoiceNo || saleId} not found`);
    } catch (error) {
      if (isStandalone) {
        await executor.rollback().catch(() => {});
      }
      throw error;
    }
  },

  /**
   * Get Sale by ID or Invoice Number
   */
  getSale: async (idOrInvoiceNo) => {
    return SalesRepository.findSaleWithItems(idOrInvoiceNo);
  }
};
