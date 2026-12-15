// ====================================================================
// ASKAR SUPERMARKET ERP - INVENTORY DOMAIN SERVICE
// Encapsulates catalog management, atomic stock adjustments,
// low-stock detection, and warehouse reconciliation.
// ====================================================================

import { db } from '../../db.js';
import { InventoryRepository } from './inventory.repository.js';
import { l1ProductCache } from '../../services/l1ProductCache.js';

export const InventoryService = {
  /**
   * Get product by ID or Barcode
   */
  getProduct: async (idOrBarcode, executor = db) => {
    return InventoryRepository.findProduct(idOrBarcode, executor);
  },

  /**
   * Atomically deduct stock for checked-out items
   */
  deductStock: async (items, tx = null) => {
    const executor = tx || db;
    for (const item of items) {
      const prodId = item.productId || item.id;
      const qty = Number(item.quantity ?? item.qty ?? 1);
      if (prodId && prodId !== 'prod_quick' && qty > 0) {
        await InventoryRepository.updateStock(prodId, -qty, executor);
        if (l1ProductCache?.invalidate) {
          l1ProductCache.invalidate(prodId);
        }
      }
    }
    return { success: true, deductedCount: items.length };
  },

  /**
   * Atomically restock items upon sale cancellation or void
   */
  restock: async (items, tx = null) => {
    const executor = tx || db;
    for (const item of items) {
      const prodId = item.productId || item.id;
      const qty = Number(item.quantity ?? item.qty ?? 1);
      if (prodId && prodId !== 'prod_quick' && qty > 0) {
        await InventoryRepository.updateStock(prodId, qty, executor);
        if (l1ProductCache?.invalidate) {
          l1ProductCache.invalidate(prodId);
        }
      }
    }
    return { success: true, restockedCount: items.length };
  },

  /**
   * Set physical inventory quantity after stock-take
   */
  adjustStock: async (productId, newQuantity, reason = 'Inventory Count') => {
    const numQty = Math.max(0, Number(newQuantity || 0));
    await InventoryRepository.setStock(productId, numQty);
    if (l1ProductCache?.invalidate) {
      l1ProductCache.invalidate(productId);
    }
    return { success: true, productId, newQuantity: numQty, reason };
  },

  /**
   * Search catalog products
   */
  searchCatalog: async (query, limit = 50) => {
    return InventoryRepository.searchProducts(query, limit);
  }
};
