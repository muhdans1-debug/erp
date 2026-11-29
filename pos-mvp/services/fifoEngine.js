// ====================================================================
// ASKAR SUPERMARKET ERP - FIFO INVOICE SETTLEMENT & DEBT AGING ENGINE
// Encapsulates First-In-First-Out (FIFO) invoice matching, open balance
// tracking, invoice payment status, and 3-tier aging buckets.
// Invariant: Zero-Drift deterministic accounting based on ledger sums.
// ====================================================================

import { db } from '../db.js';

export const FifoEngine = {
  /**
   * Compute FIFO invoice allocation and debt aging for a single customer
   */
  computeCustomerFifo: async (customerId, options = {}, executor = db) => {
    const { subledgerType = null, messId = null, onlyOpen = false } = options;

    let querySql = `
      SELECT id, customerId, amount, type, reference, timestamp, created_at,
             subledger_type, mess_id, sale_id, group_total, member_count
      FROM KhataLedger
      WHERE customerId = ?
        AND type != 'VOIDED'
        AND (reference IS NULL OR NOT reference LIKE 'VOIDED-%')
        AND COALESCE(subledger_type, '') NOT IN ('DEPOSIT', 'DEPOSIT_DEFERRED')
        AND type NOT IN ('CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND', 'DEPOSIT_DEFERRED')
    `;
    const queryArgs = [customerId];

    if (subledgerType) {
      querySql += ` AND subledger_type = ?`;
      queryArgs.push(subledgerType);
    }
    if (messId) {
      querySql += ` AND mess_id = ?`;
      queryArgs.push(messId);
    }

    querySql += ` ORDER BY COALESCE(timestamp, created_at) ASC, id ASC`;

    const res = await executor.execute({ sql: querySql, args: queryArgs });
    const rows = res.rows || [];

    const charges = [];
    const payments = [];

    for (const r of rows) {
      const amt = Number(r.amount || 0);
      if (amt > 0) {
        charges.push(r);
      } else if (amt < 0) {
        payments.push(r);
      }
    }

    const totalCharged = Math.round(charges.reduce((sum, c) => sum + Number(c.amount || 0), 0) * 1000) / 1000;
    const totalPaid = Math.round(Math.abs(payments.reduce((sum, p) => sum + Number(p.amount || 0), 0)) * 1000) / 1000;
    const netBalance = Math.round((totalCharged - totalPaid) * 1000) / 1000;

    let paidCursor = totalPaid;
    const nowTime = Date.now();

    const aging = {
      current: 0,    // 0-30 days
      warning: 0,    // 31-60 days
      delinquent: 0  // 61+ days
    };

    let oldestUnpaidDate = null;
    let maxDebtAgeDays = 0;
    const processedInvoices = [];

    for (const c of charges) {
      const chargeAmt = Math.round(Number(c.amount || 0) * 1000) / 1000;
      let settled = 0;
      let open = 0;
      let status = 'UNPAID';

      if (paidCursor >= chargeAmt) {
        settled = chargeAmt;
        open = 0;
        status = 'PAID';
        paidCursor = Math.round((paidCursor - chargeAmt) * 1000) / 1000;
      } else if (paidCursor > 0) {
        settled = paidCursor;
        open = Math.round((chargeAmt - paidCursor) * 1000) / 1000;
        status = 'PARTIAL';
        paidCursor = 0;
      } else {
        settled = 0;
        open = chargeAmt;
        status = 'UNPAID';
      }

      const chargeDateStr = c.timestamp || c.created_at;
      const chargeDate = chargeDateStr ? new Date(chargeDateStr) : new Date(nowTime);
      const ageDays = Math.max(0, Math.floor((nowTime - chargeDate.getTime()) / (1000 * 60 * 60 * 24)));

      if (open > 0) {
        if (!oldestUnpaidDate) {
          oldestUnpaidDate = chargeDateStr;
        }
        if (ageDays > maxDebtAgeDays) {
          maxDebtAgeDays = ageDays;
        }

        if (ageDays <= 30) {
          aging.current = Math.round((aging.current + open) * 1000) / 1000;
        } else if (ageDays <= 60) {
          aging.warning = Math.round((aging.warning + open) * 1000) / 1000;
        } else {
          aging.delinquent = Math.round((aging.delinquent + open) * 1000) / 1000;
        }
      }

      const invoiceRecord = {
        id: c.id,
        saleId: c.sale_id || null,
        reference: c.reference || (c.id ? `INV-${c.id.slice(0, 8)}` : 'Store Purchase'),
        timestamp: chargeDateStr,
        created_at: c.created_at || chargeDateStr,
        date: chargeDateStr,
        ageDays,
        amount: chargeAmt,
        total: chargeAmt,
        settledAmount: settled,
        openBalance: open,
        status,
        subledgerType: c.subledger_type || (c.mess_id ? 'MESS_SHARE' : 'PERSONAL'),
        messId: c.mess_id || null,
        groupTotal: c.group_total ? Number(c.group_total) : null,
        memberCount: c.member_count ? Number(c.member_count) : null
      };

      if (!onlyOpen || status !== 'PAID') {
        processedInvoices.push(invoiceRecord);
      }
    }

    const openInvoices = processedInvoices.filter(i => i.status !== 'PAID');
    const totalOpen = Math.round((aging.current + aging.warning + aging.delinquent) * 1000) / 1000;

    let agingRisk = 'CLEARED';
    if (totalOpen > 0) {
      if (aging.delinquent > 0 || maxDebtAgeDays > 60) {
        agingRisk = 'CRITICAL';
      } else if (aging.warning > 0 || maxDebtAgeDays > 30) {
        agingRisk = 'WARNING';
      } else {
        agingRisk = 'HEALTHY';
      }
    }

    return {
      customerId,
      totalCharged,
      totalPaid,
      netBalance,
      totalOpen,
      openInvoicesCount: openInvoices.length,
      oldestUnpaidDate,
      maxDebtAgeDays,
      agingRisk,
      aging: {
        current: Number(aging.current.toFixed(3)),
        warning: Number(aging.warning.toFixed(3)),
        delinquent: Number(aging.delinquent.toFixed(3)),
        total: Number(totalOpen.toFixed(3))
      },
      invoices: processedInvoices
    };
  },

  /**
   * Simulate applying a payment P to open invoices and return the exact list of cleared invoices
   */
  matchPaymentToInvoices: (openInvoices, paymentAmount) => {
    let cursor = Math.round(Number(paymentAmount || 0) * 1000) / 1000;
    const settlements = [];

    for (const inv of openInvoices) {
      if (cursor <= 0) break;
      const open = Number(inv.openBalance || inv.total || 0);
      if (open <= 0) continue;

      const settledNow = Math.round(Math.min(open, cursor) * 1000) / 1000;
      const remainingOpen = Math.round((open - settledNow) * 1000) / 1000;
      cursor = Math.round((cursor - settledNow) * 1000) / 1000;

      settlements.push({
        id: inv.id,
        reference: inv.reference,
        invoiceDate: inv.timestamp || inv.created_at,
        previousOpen: open,
        settledAmount: settledNow,
        remainingOpen,
        newStatus: remainingOpen === 0 ? 'PAID' : 'PARTIAL'
      });
    }

    return {
      paymentAmount: Math.round(Number(paymentAmount || 0) * 1000) / 1000,
      settledInvoices: settlements,
      unallocatedPayment: cursor
    };
  },

  /**
   * Compute whole-store Debt Aging Radar Report
   */
  computeStoreDebtAgingReport: async (executor = db) => {
    const custRes = await executor.execute(`
      SELECT id, name, phone, balance, credit_limit, is_active, mess_id, cash_advance_balance
      FROM Customer
      WHERE is_active = 1
      ORDER BY balance DESC
    `);
    const customers = custRes.rows || [];

    const summary = {
      totalReceivables: 0,
      totalCashAdvances: 0,
      bucketCurrent: 0,     // 0-30 Days
      bucketWarning: 0,     // 31-60 Days
      bucketDelinquent: 0,  // 61+ Days
      customersCount: customers.length,
      delinquentCount: 0,
      warningCount: 0,
      healthyCount: 0,
      clearedCount: 0,
      customersAging: []
    };

    for (const c of customers) {
      const adv = Number(c.cash_advance_balance || 0);
      summary.totalCashAdvances = Math.round((summary.totalCashAdvances + adv) * 1000) / 1000;

      const fifo = await FifoEngine.computeCustomerFifo(c.id, { onlyOpen: true }, executor);
      const totalDue = fifo.totalOpen;

      summary.totalReceivables = Math.round((summary.totalReceivables + totalDue) * 1000) / 1000;
      summary.bucketCurrent = Math.round((summary.bucketCurrent + fifo.aging.current) * 1000) / 1000;
      summary.bucketWarning = Math.round((summary.bucketWarning + fifo.aging.warning) * 1000) / 1000;
      summary.bucketDelinquent = Math.round((summary.bucketDelinquent + fifo.aging.delinquent) * 1000) / 1000;

      if (fifo.agingRisk === 'CRITICAL') summary.delinquentCount++;
      else if (fifo.agingRisk === 'WARNING') summary.warningCount++;
      else if (fifo.agingRisk === 'HEALTHY') summary.healthyCount++;
      else summary.clearedCount++;

      summary.customersAging.push({
        id: c.id,
        name: c.name,
        phone: c.phone,
        balance: totalDue,
        creditLimit: Number(c.credit_limit || 30.0),
        agingRisk: fifo.agingRisk,
        maxDebtAgeDays: fifo.maxDebtAgeDays,
        oldestUnpaidDate: fifo.oldestUnpaidDate,
        openInvoicesCount: fifo.openInvoicesCount,
        aging: fifo.aging,
        openInvoices: fifo.invoices
      });
    }

    // Sort customers by delinquent debt descending, then warning debt descending
    summary.customersAging.sort((a, b) => (b.aging.delinquent + b.aging.warning) - (a.aging.delinquent + a.aging.warning));

    return summary;
  }
};
