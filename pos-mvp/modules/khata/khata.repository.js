// ====================================================================
// ASKAR SUPERMARKET ERP - KHATA DOMAIN REPOSITORY
// High-performance SQLite Parameterized Data Access for Khata Ledger,
// Customers, Mess Groups, and Sub-ledger Accounts.
// ====================================================================

import { db } from '../../db.js';

export const KhataRepository = {
  /**
   * Find a customer by ID
   */
  findCustomerById: async (id, executor = db) => {
    const res = await executor.execute({
      sql: `SELECT * FROM Customer WHERE id = ? LIMIT 1`,
      args: [id]
    });
    return res.rows?.[0] || null;
  },

  /**
   * Find a customer by Phone
   */
  findCustomerByPhone: async (phone, executor = db) => {
    const res = await executor.execute({
      sql: `SELECT * FROM Customer WHERE phone = ? LIMIT 1`,
      args: [phone]
    });
    return res.rows?.[0] || null;
  },

  /**
   * Find a customer by NFC Card UID
   */
  findCustomerByCardUid: async (cardUid, executor = db) => {
    const res = await executor.execute({
      sql: `SELECT * FROM Customer WHERE cardUid = ? LIMIT 1`,
      args: [cardUid]
    });
    return res.rows?.[0] || null;
  },

  /**
   * Update Customer Balance atomically
   */
  updateCustomerBalance: async (id, deltaAmount, executor = db) => {
    await executor.execute({
      sql: `UPDATE Customer 
            SET balance = MAX(0, ROUND(COALESCE(balance, 0) + ?, 3)),
                updatedAt = datetime('now') 
            WHERE id = ?`,
      args: [deltaAmount, id]
    });
  },

  /**
   * Insert a new Ledger Entry
   */
  insertLedgerEntry: async (entry, executor = db) => {
    const {
      id,
      customerId,
      amount,
      type = 'CHARGE',
      reference = '',
      running_balance = null,
      syncStatus = 'PENDING',
      tenantId = 'tenant_askar_01',
      storeId = 'store_askar_01',
      sale_id = null,
      subledger_type = 'PERSONAL',
      mess_id = null,
      notes = null,
      timestamp = new Date().toISOString(),
      created_at = new Date().toISOString()
    } = entry;

    await executor.execute({
      sql: `INSERT INTO KhataLedger (
              id, customerId, amount, type, reference, running_balance,
              syncStatus, tenantId, storeId, sale_id, subledger_type,
              mess_id, timestamp, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        id, customerId, amount, type, reference, running_balance,
        syncStatus, tenantId, storeId, sale_id, subledger_type,
        mess_id, timestamp, created_at
      ]
    });
  },

  /**
   * Find Ledger entries linked to a sale, invoice, or reference
   */
  findLedgerBySaleOrReference: async ({ saleId, invoiceNo, reference, id }, executor = db) => {
    const conditions = [];
    const args = [];

    if (saleId) {
      conditions.push('sale_id = ?');
      args.push(saleId);
    }
    if (invoiceNo) {
      conditions.push('UPPER(reference) = UPPER(?) OR UPPER(reference) = UPPER(?)');
      args.push(invoiceNo, `INV-${invoiceNo}`);
    }
    if (reference) {
      conditions.push('UPPER(reference) = UPPER(?)');
      args.push(reference);
    }
    if (id) {
      conditions.push('id = ?');
      args.push(id);
    }

    if (conditions.length === 0) return [];

    const res = await executor.execute({
      sql: `SELECT * FROM KhataLedger WHERE ${conditions.join(' OR ')} ORDER BY timestamp ASC`,
      args
    });
    return res.rows || [];
  },

  /**
   * Get statement / ledger transactions for a customer
   */
  getCustomerLedger: async (customerId, { limit = 100, offset = 0, subledgerType = null } = {}, executor = db) => {
    let sql = `SELECT * FROM KhataLedger WHERE customerId = ?`;
    const args = [customerId];

    if (subledgerType) {
      sql += ` AND subledger_type = ?`;
      args.push(subledgerType);
    }

    sql += ` ORDER BY timestamp DESC, id DESC LIMIT ? OFFSET ?`;
    args.push(limit, offset);

    const res = await executor.execute({ sql, args });
    return res.rows || [];
  },

  /**
   * Recalculate customer running balances chronologically
   */
  recalculateCustomerRunningBalance: async (customerId, executor = db) => {
    const ledgerRowsRes = await executor.execute({
      sql: `SELECT id, amount, type FROM KhataLedger 
            WHERE customerId = ? 
            ORDER BY timestamp ASC, id ASC`,
      args: [customerId]
    });

    let running = 0.0;
    for (const row of ledgerRowsRes.rows || []) {
      const amt = Number(row.amount || 0);
      if (!['CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND'].includes(row.type)) {
        running += amt;
      }
      running = Math.round(running * 1000) / 1000;
      await executor.execute({
        sql: `UPDATE KhataLedger SET running_balance = ? WHERE id = ?`,
        args: [running, row.id]
      });
    }

    const cleanBal = Math.max(0, running);
    await executor.execute({
      sql: `UPDATE Customer SET balance = ?, updatedAt = datetime('now') WHERE id = ?`,
      args: [cleanBal, customerId]
    });

    return cleanBal;
  },

  /**
   * Get Mess Group by ID with members
   */
  getMessGroupWithMembers: async (messId, executor = db) => {
    const groupRes = await executor.execute({
      sql: `SELECT * FROM MessGroup WHERE id = ? LIMIT 1`,
      args: [messId]
    });
    const group = groupRes.rows?.[0] || null;
    if (!group) return null;

    const membersRes = await executor.execute({
      sql: `SELECT DISTINCT c.id, c.name, c.phone, c.balance, mm.is_active
            FROM Customer c
            LEFT JOIN MessMember mm ON c.id = mm.customer_id
            WHERE (mm.mess_id = ? AND mm.is_active = 1) OR c.mess_id = ?`,
      args: [messId, messId]
    });

    return {
      ...group,
      members: membersRes.rows || []
    };
  },

  /**
   * Get all active customers with balances, aging analysis, and mess info
   */
  getAllCustomersWithBalances: async (includeArchived = false, executor = db) => {
    const sql = `
      SELECT c.id, c.tenantId, c.name, c.phone, c.credit_limit, c.credit_limit AS creditLimit, c.is_active,
             c.cardUid, c.mess_id, mg.group_name AS messName, mg.group_name AS mess_name, c.batchNo, c.description, c.createdAt,
             COALESCE(c.card_deposit_amount, 0.0) AS card_deposit_amount,
             COALESCE(c.card_deposit_amount, 0.0) AS depositAmount,
             COALESCE(c.card_deposit_status, 'NONE') AS card_deposit_status,
             c.card_deposit_receipt_no,
             c.card_deposit_date,
             COALESCE(c.card_type, 'PHYSICAL_NFC') AS card_type,
             COALESCE(c.payday_day_of_month, 28) AS payday_day_of_month,
             COALESCE(c.cash_advance_balance, 0.0) AS cash_advance_balance,
             ROUND(COALESCE(SUM(CASE WHEN l.type NOT IN ('CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND') AND COALESCE(l.subledger_type, '') NOT IN ('DEPOSIT', 'DEPOSIT_DEFERRED', 'CASH_ADVANCE') THEN l.amount ELSE 0 END), 0), 3) AS currentBalance,
             ROUND(COALESCE(SUM(CASE WHEN (l.mess_id IS NULL OR l.mess_id = '' OR l.mess_id NOT IN (SELECT id FROM MessGroup)) AND l.type NOT IN ('CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND') AND COALESCE(l.subledger_type, '') NOT IN ('DEPOSIT', 'DEPOSIT_DEFERRED', 'CASH_ADVANCE') THEN l.amount ELSE 0 END), 0), 3) AS personalBalance,
             ROUND(COALESCE(SUM(CASE WHEN (l.mess_id IS NOT NULL AND l.mess_id != '' AND l.mess_id IN (SELECT id FROM MessGroup)) AND l.type NOT IN ('CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND') AND COALESCE(l.subledger_type, '') NOT IN ('DEPOSIT', 'DEPOSIT_DEFERRED', 'CASH_ADVANCE') THEN l.amount ELSE 0 END), 0), 3) AS messShare,
             ROUND(COALESCE(SUM(CASE WHEN l.type NOT IN ('CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND') AND COALESCE(l.subledger_type, '') NOT IN ('DEPOSIT', 'DEPOSIT_DEFERRED', 'CASH_ADVANCE') THEN l.amount ELSE 0 END), 0), 3) AS groceryBalance,
             MAX(CASE WHEN l.amount < 0 THEN l.timestamp END) AS lastPaymentDate,
             (SELECT ABS(amount) FROM KhataLedger WHERE customerId = c.id AND amount < 0 ORDER BY timestamp DESC LIMIT 1) AS lastPaymentAmount,
             MAX(l.timestamp) AS lastActivityDate,
             COUNT(l.id) AS ledgerCount
      FROM Customer c
      LEFT JOIN MessGroup mg ON c.mess_id = mg.id
      LEFT JOIN KhataLedger l ON c.id = l.customerId
      ${!includeArchived ? 'WHERE c.is_active = 1' : ''}
      GROUP BY c.id;
    `;
    const res = await executor.execute(sql);
    return res.rows || [];
  }
};
