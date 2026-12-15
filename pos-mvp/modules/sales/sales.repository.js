// ====================================================================
// ASKAR SUPERMARKET ERP - SALES DOMAIN REPOSITORY
// High-performance SQLite Parameterized Data Access for Sales,
// Line Items, and Receipt Sequences.
// ====================================================================

import { db } from '../../db.js';
import { ensureRegionalIso } from '../../utils/time.js';

export const SalesRepository = {
  /**
   * Find a sale by ID
   */
  findSaleById: async (id, executor = db) => {
    const res = await executor.execute({
      sql: `SELECT * FROM Sale WHERE id = ? LIMIT 1`,
      args: [id]
    });
    return res.rows?.[0] || null;
  },

  /**
   * Find a sale by Invoice Number
   */
  findSaleByInvoiceNo: async (invoiceNo, executor = db) => {
    const res = await executor.execute({
      sql: `SELECT * FROM Sale WHERE UPPER(invoiceNo) = UPPER(?) OR id = ? LIMIT 1`,
      args: [invoiceNo, invoiceNo]
    });
    return res.rows?.[0] || null;
  },

  /**
   * Fetch line items for a given sale
   */
  getSaleItems: async (saleId, executor = db) => {
    const res = await executor.execute({
      sql: `SELECT si.*, COALESCE(p.name, 'Item #' || si.productId) as productName, COALESCE(p.barcode, si.productId) as barcode
            FROM SaleItem si
            LEFT JOIN Product p ON si.productId = p.id OR si.productId = p.barcode
            WHERE si.saleId = ?`,
      args: [saleId]
    });
    return res.rows || [];
  },

  /**
   * Find a sale along with its line items
   */
  findSaleWithItems: async (idOrInvoiceNo, executor = db) => {
    let sale = await SalesRepository.findSaleById(idOrInvoiceNo, executor);
    if (!sale) {
      sale = await SalesRepository.findSaleByInvoiceNo(idOrInvoiceNo, executor);
    }
    if (!sale) return null;

    const items = await SalesRepository.getSaleItems(sale.id, executor);
    return {
      ...sale,
      items
    };
  },

  /**
   * Insert main Sale record
   */
  insertSale: async (saleData, executor = db) => {
    const {
      id,
      tenantId = 'tenant_askar_01',
      invoiceNo,
      invoiceSeq = null,
      customerId = null,
      shiftId = null,
      employeeId = null,
      subtotal,
      vatTotal = 0,
      totalVat = 0,
      total,
      totalAmount,
      paymentType = 'CASH',
      status = 'COMPLETED',
      syncStatus = 'PENDING',
      createdAt = new Date().toISOString(),
      storeId = 'store_askar_01',
      terminalId = 'T1'
    } = saleData;

    await executor.execute({
      sql: `INSERT INTO Sale (
              id, tenantId, invoiceNo, invoiceSeq, customerId, shiftId, employeeId,
              subtotal, vatTotal, totalVat, total, totalAmount, paymentType,
              status, syncStatus, createdAt, storeId, terminalId
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        id,
        tenantId,
        invoiceNo,
        invoiceSeq,
        customerId,
        shiftId,
        employeeId,
        subtotal,
        vatTotal,
        totalVat,
        total,
        totalAmount || total,
        paymentType,
        status,
        syncStatus,
        createdAt,
        storeId,
        terminalId
      ]
    });
  },

  /**
   * Insert line items in bulk
   */
  insertSaleItems: async (items, executor = db) => {
    for (const item of items) {
      const {
        id,
        tenantId = 'tenant_askar_01',
        saleId,
        productId,
        quantity = 1,
        priceAtSale = 0,
        costAtSale = 0,
        vatRateAtSale = 10.0,
        vatAmount = 0,
        total_price = 0
      } = item;

      await executor.execute({
        sql: `INSERT INTO SaleItem (
                id, tenantId, saleId, productId, quantity, priceAtSale, costAtSale,
                vatRateAtSale, vatAmount, total_price
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          id,
          tenantId,
          saleId,
          productId,
          quantity,
          priceAtSale,
          costAtSale,
          vatRateAtSale,
          vatAmount,
          total_price
        ]
      });
    }
  },

  /**
   * Update Sale status (e.g. to VOIDED or COMPLETED)
   */
  updateSaleStatus: async (saleId, status, executor = db) => {
    await executor.execute({
      sql: `UPDATE Sale SET status = ? WHERE id = ?`,
      args: [status, saleId]
    });
  },

  /**
   * Fetch sales by date range with embedded items json
   */
  getSalesByDateRange: async (startDate, endDate = null, executor = db) => {
    let sql = `
      SELECT s.*,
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
                'costAtSale', i.costAtSale,
                'total_price', i.total_price,
                'vatRateAtSale', i.vatRateAtSale,
                'vatAmount', i.vatAmount,
                'name', COALESCE(p.name, 'Item #' || i.productId),
                'barcode', COALESCE(p.barcode, i.productId)
              )
            ELSE NULL END
          ), '[]'
        ) as items_json
      FROM Sale s
      LEFT JOIN SaleItem i ON s.id = i.saleId
      LEFT JOIN Product p ON i.productId = p.id OR i.productId = p.barcode
      WHERE (s.status IS NULL OR (s.status != 'VOIDED' AND s.status != 'CANCELLED'))
    `;

    const args = [];
    if (startDate) {
      const startStr = ensureRegionalIso(startDate);
      sql += ` AND (s.createdAt >= ? OR datetime(s.createdAt) >= datetime(?))`;
      args.push(startStr, startStr);
    }
    if (endDate) {
      const endStr = ensureRegionalIso(endDate);
      sql += ` AND (s.createdAt <= ? OR datetime(s.createdAt) <= datetime(?))`;
      args.push(endStr, endStr);
    }

    sql += ` GROUP BY s.id ORDER BY s.createdAt DESC`;

    const result = await executor.execute({ sql, args });
    return (result.rows || []).map((row) => {
      let items = [];
      try {
        if (row.items_json) {
          const parsed = JSON.parse(row.items_json);
          items = Array.isArray(parsed) ? parsed.filter(Boolean) : [];
        }
      } catch {
        items = [];
      }
      return { ...row, items };
    });
  }
};
