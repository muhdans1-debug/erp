// pos-mvp/services/timeTravel.js
/**
 * Time-Travel Mutation CDC & Surgical Rollback Engine
 * - Captures atomic pre/post mutation states for Voids, Khata Adjustments, and Price Overrides
 * - Enables single-record surgical rollback without wiping subsequent store transactions
 */

import crypto from 'crypto';
import { db } from '../db.js';
import { flightRecorder } from './flightRecorder.js';

export class TimeTravelService {
  /**
   * Capture an atomic mutation snapshot
   */
  static async recordSnapshot({
    entityType,       // 'SALE' | 'CUSTOMER' | 'KHATA_LEDGER' | 'PRODUCT'
    entityId,
    mutationType,     // 'VOID' | 'LEDGER_ADJUSTMENT' | 'PRICE_OVERRIDE' | 'SETTLEMENT'
    beforeState,      // Object
    afterState,       // Object
    authorPin = 'system',
    notes = ''
  }) {
    const snapshotId = `snap_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const beforeJson = JSON.stringify(beforeState || {});
    const afterJson = JSON.stringify(afterState || {});
    const createdAt = new Date().toISOString();

    try {
      await db.execute({
        sql: `INSERT INTO SystemMutationSnapshot 
              (snapshotId, entityType, entityId, mutationType, beforeState, afterState, authorPin, notes, createdAt, isReverted)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
        args: [snapshotId, entityType, String(entityId), mutationType, beforeJson, afterJson, String(authorPin), notes, createdAt]
      });

      flightRecorder.recordEvent({
        type: 'MUTATION_SNAPSHOT_RECORDED',
        category: 'LEDGER',
        level: 'INFO',
        details: { snapshotId, entityType, entityId, mutationType }
      });

      return { snapshotId, createdAt };
    } catch (err) {
      console.warn('Failed to record time-travel snapshot:', err.message);
      return null;
    }
  }

  /**
   * Get recent mutation snapshots with parsed JSON states
   */
  static async getRecentSnapshots(limit = 50, entityType = null) {
    let sql = `SELECT * FROM SystemMutationSnapshot`;
    const args = [];

    if (entityType) {
      sql += ` WHERE entityType = ?`;
      args.push(entityType);
    }
    sql += ` ORDER BY createdAt DESC LIMIT ?`;
    args.push(limit);

    const res = await db.execute({ sql, args });
    const rows = res.rows || [];

    return rows.map(r => ({
      snapshotId: r.snapshotId,
      entityType: r.entityType,
      entityId: r.entityId,
      mutationType: r.mutationType,
      beforeState: this._safeParse(r.beforeState),
      afterState: this._safeParse(r.afterState),
      authorPin: r.authorPin,
      notes: r.notes,
      createdAt: r.createdAt,
      isReverted: Boolean(r.isReverted),
      revertedAt: r.revertedAt
    }));
  }

  /**
   * Surgically revert a single target entity without collateral damage
   */
  static async rollbackSnapshot(snapshotId, managerPin = 'manager') {
    const fetchRes = await db.execute({
      sql: `SELECT * FROM SystemMutationSnapshot WHERE snapshotId = ? LIMIT 1`,
      args: [snapshotId]
    });

    const snapshot = fetchRes.rows?.[0];
    if (!snapshot) {
      throw new Error(`Mutation snapshot '${snapshotId}' not found`);
    }

    if (snapshot.isReverted) {
      throw new Error(`Snapshot '${snapshotId}' was already rolled back at ${snapshot.revertedAt}`);
    }

    const before = this._safeParse(snapshot.beforeState);
    const { entityType, entityId } = snapshot;

    // 1. Surgical Rollback by Entity Type
    if (entityType === 'SALE') {
      const targetStatus = before.status || 'COMPLETED';
      await db.execute({
        sql: `UPDATE Sale SET status = ? WHERE id = ?`,
        args: [targetStatus, entityId]
      });
    } else if (entityType === 'CUSTOMER') {
      const targetBalance = Number(before.balance || 0);
      await db.execute({
        sql: `UPDATE Customer SET balance = ? WHERE id = ?`,
        args: [targetBalance, entityId]
      });
    } else if (entityType === 'KHATA_LEDGER') {
      // Revert running balance or delete erroneous entry if it was newly inserted
      if (before && before.id) {
        await db.execute({
          sql: `UPDATE KhataLedger SET amount = ?, running_balance = ? WHERE id = ?`,
          args: [before.amount, before.running_balance, entityId]
        });
      } else {
        // Was an insert: delete to revert
        await db.execute({
          sql: `DELETE FROM KhataLedger WHERE id = ?`,
          args: [entityId]
        });
      }
    } else if (entityType === 'PRODUCT') {
      const price = before.price !== undefined ? before.price : null;
      const stock = before.stock !== undefined ? before.stock : null;
      if (price !== null && stock !== null) {
        await db.execute({
          sql: `UPDATE Product SET price = ?, stock = ? WHERE id = ?`,
          args: [price, stock, entityId]
        });
      } else if (price !== null) {
        await db.execute({
          sql: `UPDATE Product SET price = ? WHERE id = ?`,
          args: [price, entityId]
        });
      }
    } else {
      throw new Error(`Unsupported rollback entity type: ${entityType}`);
    }

    // 2. Mark snapshot as reverted
    const nowIso = new Date().toISOString();
    await db.execute({
      sql: `UPDATE SystemMutationSnapshot SET isReverted = 1, revertedAt = ? WHERE snapshotId = ?`,
      args: [nowIso, snapshotId]
    });

    flightRecorder.recordEvent({
      type: 'MUTATION_SURGICAL_ROLLBACK',
      category: 'LEDGER',
      level: 'WARN',
      details: { snapshotId, entityType, entityId, revertedAt: nowIso, authorizedBy: managerPin }
    });

    return {
      success: true,
      message: `Successfully rolled back ${entityType} '${entityId}' to its previous state.`,
      snapshotId,
      entityType,
      entityId,
      revertedAt: nowIso
    };
  }

  static _safeParse(jsonStr) {
    try {
      return JSON.parse(jsonStr || '{}');
    } catch {
      return {};
    }
  }
}

export default TimeTravelService;
