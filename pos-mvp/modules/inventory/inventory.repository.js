// ====================================================================
// ASKAR SUPERMARKET ERP - INVENTORY DOMAIN REPOSITORY
// High-performance SQLite Parameterized Data Access for Products & Stock
// ====================================================================

import { db } from '../../db.js';

export const InventoryRepository = {
  /**
   * Find product by ID
   */
  findProductById: async (id, executor = db) => {
    const res = await executor.execute({
      sql: `SELECT * FROM Product WHERE id = ? LIMIT 1`,
      args: [id]
    });
    return res.rows?.[0] || null;
  },

  /**
   * Find product by Barcode
   */
  findProductByBarcode: async (barcode, executor = db) => {
    const res = await executor.execute({
      sql: `SELECT * FROM Product WHERE barcode = ? LIMIT 1`,
      args: [barcode]
    });
    return res.rows?.[0] || null;
  },

  /**
   * Find product by ID or Barcode
   */
  findProduct: async (idOrBarcode, executor = db) => {
    const res = await executor.execute({
      sql: `SELECT * FROM Product WHERE barcode = ? OR id = ? LIMIT 1`,
      args: [idOrBarcode, idOrBarcode]
    });
    return res.rows?.[0] || null;
  },

  /**
   * Atomically adjust stock relative to current quantity
   */
  updateStock: async (productId, deltaQty, executor = db) => {
    await executor.execute({
      sql: `UPDATE Product 
            SET stockQuantity = MAX(0, ROUND(COALESCE(stockQuantity, 0) + ?, 3)),
                updatedAt = datetime('now')
            WHERE id = ? OR barcode = ?`,
      args: [deltaQty, productId, productId]
    });
  },

  /**
   * Set stock to an absolute value
   */
  setStock: async (productId, newQty, executor = db) => {
    await executor.execute({
      sql: `UPDATE Product 
            SET stockQuantity = ?, updatedAt = datetime('now')
            WHERE id = ? OR barcode = ?`,
      args: [newQty, productId, productId]
    });
  },

  /**
   * Search catalog products
   */
  searchProducts: async (query, limit = 50, executor = db) => {
    const cleanQ = `%${String(query || '').trim()}%`;
    const res = await executor.execute({
      sql: `SELECT * FROM Product 
            WHERE name LIKE ? OR barcode LIKE ? OR category LIKE ?
            ORDER BY name ASC LIMIT ?`,
      args: [cleanQ, cleanQ, cleanQ, limit]
    });
    return res.rows || [];
  }
};
