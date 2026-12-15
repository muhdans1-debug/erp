export interface UnifiedLedgerKpis {
  sales?: number;
  cashSales?: number;
  bankSales?: number;
  creditSales?: number;
  expenses?: number;
  khataCollected?: number;
  wastageLoss?: number;
  grossProfit?: number;
  netCash?: number;
}

export interface UnifiedLedgerTx {
  id?: string;
  rawDate?: string;
  time?: string;
  dateStr?: string;
  type: string;
  paymentType?: string;
  desc?: string;
  amount: number;
  direction?: 'IN' | 'OUT';
}

export interface MasterCashBreakdown {
  cashSales: number;
  khataCashCollected: number;
  cashExpenses: number;
  salfahAndRefunds: number;
  expectedDrawerCash: number;
  benefitPayTotal: number;
  cardTotal: number;
  khataCreditGiven: number;
  wastageLoss: number;
  totalSales: number;
}

export function computeMasterCashReconciliation(
  kpis: UnifiedLedgerKpis | null | undefined,
  transactions: UnifiedLedgerTx[] = []
): MasterCashBreakdown {
  const rows = Array.isArray(transactions) ? transactions : [];
  let benefitPayTotal = 0;
  let cardTotal = 0;
  let refundAndSalfahSum = 0;
  let derivedCashSales = 0;
  let derivedCreditGiven = 0;

  for (const tx of rows) {
    const amt = Math.abs(Number(tx.amount || 0));
    const type = String(tx.type || '').toUpperCase();
    const pay = String(tx.paymentType || '').toUpperCase();
    const desc = String(tx.desc || '').toUpperCase();

    if (type === 'SALE') {
      if (pay.includes('BENEFIT')) {
        benefitPayTotal += amt;
      } else if (pay.includes('CARD') || pay.includes('MADA') || pay.includes('BANK')) {
        cardTotal += amt;
      } else if (pay.includes('CREDIT') || pay.includes('KHATA') || pay.includes('MESS')) {
        derivedCreditGiven += amt;
      } else {
        derivedCashSales += amt;
      }
    } else if (type === 'REFUND') {
      refundAndSalfahSum += amt;
    } else if (type === 'EXPENSE') {
      if (desc.includes('SALFAH') || desc.includes('ADVANCE') || desc.includes('DEPOSIT REFUND')) {
        refundAndSalfahSum += amt;
      }
    }
  }

  const totalSales = Number(kpis?.sales ?? 0) || 0;
  const cashSales = Number(kpis?.cashSales ?? derivedCashSales) || 0;
  const totalOutflows = Number(kpis?.expenses ?? 0) || 0;
  const totalKhataPaid = Number(kpis?.khataCollected ?? 0) || 0;
  const netCash = kpis?.netCash !== undefined && kpis?.netCash !== null
    ? Number(kpis.netCash)
    : cashSales + totalKhataPaid - totalOutflows;

  // Derive cash-only Khata collected when netCash is authoritative from backend
  const inferredCashKhata = kpis?.netCash !== undefined && kpis?.netCash !== null
    ? Math.max(0, Math.min(totalKhataPaid, netCash + totalOutflows - cashSales))
    : totalKhataPaid;

  const salfahAndRefunds = Math.min(totalOutflows, refundAndSalfahSum);
  const cashExpenses = Math.max(0, totalOutflows - salfahAndRefunds);
  const bankSalesFallback = Number(kpis?.bankSales ?? (benefitPayTotal + cardTotal)) || 0;
  if (benefitPayTotal === 0 && cardTotal === 0 && bankSalesFallback > 0) {
    cardTotal = bankSalesFallback;
  }

  return {
    cashSales: Number(cashSales.toFixed(3)),
    khataCashCollected: Number(inferredCashKhata.toFixed(3)),
    cashExpenses: Number(cashExpenses.toFixed(3)),
    salfahAndRefunds: Number(salfahAndRefunds.toFixed(3)),
    expectedDrawerCash: Number(netCash.toFixed(3)),
    benefitPayTotal: Number(benefitPayTotal.toFixed(3)),
    cardTotal: Number(cardTotal.toFixed(3)),
    khataCreditGiven: Number((kpis?.creditSales ?? derivedCreditGiven).toFixed(3)),
    wastageLoss: Number((kpis?.wastageLoss ?? 0).toFixed(3)),
    totalSales: Number(totalSales.toFixed(3)),
  };
}
