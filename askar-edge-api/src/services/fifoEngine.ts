// ====================================================================
// ASKAR SUPERMARKET ERP - CLOUDFLARE EDGE FIFO ENGINE
// Encapsulates First-In-First-Out (FIFO) invoice matching, open balance
// tracking, invoice payment status, and 3-tier aging buckets on Edge.
// ====================================================================

export interface FifoInvoice {
  id: string;
  saleId: string | null;
  reference: string;
  timestamp: string;
  date: string;
  ageDays: number;
  amount: number;
  total: number;
  settledAmount: number;
  openBalance: number;
  status: 'PAID' | 'PARTIAL' | 'UNPAID';
  subledgerType: string;
  messId: string | null;
  groupTotal: number | null;
  memberCount: number | null;
}

export interface CustomerFifoReport {
  customerId: string;
  totalCharged: number;
  totalPaid: number;
  netBalance: number;
  totalOpen: number;
  openInvoicesCount: number;
  oldestUnpaidDate: string | null;
  maxDebtAgeDays: number;
  agingRisk: 'CLEARED' | 'HEALTHY' | 'WARNING' | 'CRITICAL';
  aging: {
    current: number;    // 0-30 days
    warning: number;    // 31-60 days
    delinquent: number; // 61+ days
    total: number;
  };
  invoices: FifoInvoice[];
}

export const EdgeFifoEngine = {
  /**
   * Compute FIFO invoice allocation and debt aging for a single customer
   */
  computeCustomerFifo: async (
    db: any,
    customerId: string,
    options: { subledgerType?: string | null; messId?: string | null; onlyOpen?: boolean } = {}
  ): Promise<CustomerFifoReport> => {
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
    const queryArgs: any[] = [customerId];

    if (subledgerType) {
      querySql += ` AND subledger_type = ?`;
      queryArgs.push(subledgerType);
    }
    if (messId) {
      querySql += ` AND mess_id = ?`;
      queryArgs.push(messId);
    }

    querySql += ` ORDER BY COALESCE(timestamp, created_at) ASC, id ASC`;

    const res = await db.execute({ sql: querySql, args: queryArgs });
    const rows = res.rows || [];

    const charges: any[] = [];
    const payments: any[] = [];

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
      current: 0,
      warning: 0,
      delinquent: 0
    };

    let oldestUnpaidDate: string | null = null;
    let maxDebtAgeDays = 0;
    const processedInvoices: FifoInvoice[] = [];

    for (const c of charges) {
      const chargeAmt = Math.round(Number(c.amount || 0) * 1000) / 1000;
      let settled = 0;
      let open = 0;
      let status: 'PAID' | 'PARTIAL' | 'UNPAID' = 'UNPAID';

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

      const chargeDateStr = c.timestamp || c.created_at || new Date(nowTime).toISOString();
      const chargeDate = new Date(chargeDateStr);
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

      const invoiceRecord: FifoInvoice = {
        id: c.id,
        saleId: c.sale_id || null,
        reference: c.reference || (c.id ? `INV-${c.id.slice(0, 8)}` : 'Store Purchase'),
        timestamp: chargeDateStr,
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

    let agingRisk: 'CLEARED' | 'HEALTHY' | 'WARNING' | 'CRITICAL' = 'CLEARED';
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
   * Match payment to open invoices chronologically
   */
  matchPaymentToInvoices: (openInvoices: FifoInvoice[], paymentAmount: number) => {
    let cursor = Math.round(Number(paymentAmount || 0) * 1000) / 1000;
    const settlements: any[] = [];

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
        invoiceDate: inv.timestamp,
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
  computeStoreDebtAgingReport: async (db: any, tenantId: string = 'tenant_askar_01') => {
    const custRes = await db.execute({
      sql: `SELECT id, name, phone, balance, credit_limit, is_active, mess_id, cash_advance_balance
            FROM Customer
            WHERE (tenantId = ? OR tenantId = 'tenant_1' OR tenantId = 'tenant_askar_01' OR tenantId IS NULL)
              AND (is_active = 1 OR is_active IS NULL)
            ORDER BY balance DESC`,
      args: [tenantId]
    });
    const customers = custRes.rows || [];

    const summary: any = {
      totalReceivables: 0,
      totalCashAdvances: 0,
      bucketCurrent: 0,
      bucketWarning: 0,
      bucketDelinquent: 0,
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

      const fifo = await EdgeFifoEngine.computeCustomerFifo(db, c.id, { onlyOpen: true });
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

    summary.customersAging.sort((a: any, b: any) => (b.aging.delinquent + b.aging.warning) - (a.aging.delinquent + a.aging.warning));
    return summary;
  }
};
