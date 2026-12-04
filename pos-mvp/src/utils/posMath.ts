/**
 * ASKAR POS & ERP - UNIFIED MATHEMATICAL ENGINE (posMath)
 * Standardized 3-decimal Bahrain Dinar (BHD) and integer Fils precision calculations.
 *
 * Axiom 1: Conservation of Fils - No transaction creates or destroys fils.
 * Axiom 2: Tax-Inclusive Reverse Calculation - Net = round(Total / 1.10), VAT = Total - Net.
 * Axiom 3: Cash Drawer Isolation - Physical till math strictly isolates cash mediums.
 */

// --- 1. CORE FILS & BHD PRIMITIVES ---

/**
 * Converts any BHD amount to exact integer Fils (1 BHD = 1000 fils).
 * Resolves IEEE-754 floating-point inaccuracies.
 */
export function toFils(bhd: number | string | null | undefined): number {
  if (bhd === null || bhd === undefined || bhd === '') return 0;
  const num = typeof bhd === 'number' ? bhd : parseFloat(String(bhd));
  if (isNaN(num)) return 0;
  return Math.round(num * 1000);
}

/**
 * Converts integer Fils back to a 3-decimal BHD number.
 */
export function fromFils(fils: number): number {
  return Number((fils / 1000).toFixed(3));
}

/**
 * Rounds any number or string to a strict 3-decimal BHD number.
 */
export function roundBhd(bhd: number | string | null | undefined): number {
  return fromFils(toFils(bhd));
}

/**
 * Formats a BHD amount as a string with exactly 3 decimal places (e.g. "1.500").
 */
export function formatBhd(bhd: number | string | null | undefined): string {
  return roundBhd(bhd).toFixed(3);
}

// --- 2. LINE ITEM & CART TAX ENGINE ---

export interface LineItemResult {
  grossTotalFils: number;
  netFils: number;
  vatFils: number;
  grossTotal: number;
  netAmount: number;
  vatAmount: number;
}

/**
 * Calculates line-item totals and Bahrain NBR VAT (10% standard or 0% zero-rated).
 * Standard rate prices in Bahrain are tax-inclusive on the shelf.
 */
export function calcLineItem(
  unitPrice: number | string,
  quantity: number | string = 1,
  vatRate: number | string = 10
): LineItemResult {
  const priceFils = toFils(unitPrice);
  const qty = typeof quantity === 'number' ? quantity : parseFloat(String(quantity)) || 1;
  const rate = typeof vatRate === 'number' ? vatRate : parseFloat(String(vatRate));

  // Quantity can be decimal for weighted scale items (e.g. 0.355 kg)
  const grossTotalFils = Math.round(priceFils * qty);

  let netFils = grossTotalFils;
  let vatFils = 0;

  if (rate === 10) {
    // Bahrain NBR Tax-Inclusive: Net is rounded to nearest fil, VAT is exact remainder
    netFils = Math.round(grossTotalFils / 1.10);
    vatFils = grossTotalFils - netFils;
  }

  return {
    grossTotalFils,
    netFils,
    vatFils,
    grossTotal: fromFils(grossTotalFils),
    netAmount: fromFils(netFils),
    vatAmount: fromFils(vatFils)
  };
}

export interface CartTotalsResult {
  subtotal: number;
  totalVat: number;
  finalTotal: number;
  totalSavings: number;
  subtotalStr: string;
  totalVatStr: string;
  finalTotalStr: string;
  totalSavingsStr: string;
}

/**
 * Pure calculator for cart items. Guarantees that subtotal + totalVat === finalTotal.
 */
export function calcCartTotals(
  items: Array<{
    price?: number | string;
    sellingPrice?: number | string;
    qty?: number | string;
    quantity?: number | string;
    vatRate?: number | string;
    taxRate?: number | string;
    originalPrice?: number | string;
  }>
): CartTotalsResult {
  let subtotalFils = 0;
  let totalVatFils = 0;
  let finalTotalFils = 0;
  let totalSavingsFils = 0;

  for (const item of items) {
    const qty = Number(item.qty ?? item.quantity ?? 1);
    const unitPrice = Number(item.price ?? item.sellingPrice ?? 0);
    const origPrice = Number(item.originalPrice ?? unitPrice);

    if (origPrice > unitPrice) {
      totalSavingsFils += Math.round((origPrice - unitPrice) * qty * 1000);
    }

    const rate = item.vatRate !== undefined
      ? Number(item.vatRate)
      : (item.taxRate !== undefined && Number(item.taxRate) === 0 ? 0 : 10);

    const line = calcLineItem(unitPrice, qty, rate);
    finalTotalFils += line.grossTotalFils;
    totalVatFils += line.vatFils;
    subtotalFils += line.netFils;
  }

  const subtotal = fromFils(subtotalFils);
  const totalVat = fromFils(totalVatFils);
  const finalTotal = fromFils(finalTotalFils);
  const totalSavings = fromFils(totalSavingsFils);

  return {
    subtotal,
    totalVat,
    finalTotal,
    totalSavings,
    subtotalStr: subtotal.toFixed(3),
    totalVatStr: totalVat.toFixed(3),
    finalTotalStr: finalTotal.toFixed(3),
    totalSavingsStr: totalSavings.toFixed(3)
  };
}

// --- 3. TENDER & CHANGE DUE CALCULATOR ---

export interface ChangeDueResult {
  tenderedAmount: number;
  cartTotal: number;
  changeDue: number;
  isShort: boolean;
  shortage: number;
  changeDueStr: string;
  shortageStr: string;
}

/**
 * Calculates change to return to customer. Eliminates IEEE-754 precision errors.
 */
export function calcChangeDue(
  cashTendered: number | string | null | undefined,
  cartTotal: number | string | null | undefined
): ChangeDueResult {
  const tenderFils = toFils(cashTendered);
  const totalFils = toFils(cartTotal);

  const isShort = tenderFils > 0 && tenderFils < totalFils;
  const shortageFils = isShort ? totalFils - tenderFils : 0;
  const changeFils = tenderFils > totalFils ? tenderFils - totalFils : 0;

  const changeDue = fromFils(changeFils);
  const shortage = fromFils(shortageFils);

  return {
    tenderedAmount: fromFils(tenderFils),
    cartTotal: fromFils(totalFils),
    changeDue,
    isShort,
    shortage,
    changeDueStr: changeDue.toFixed(3),
    shortageStr: shortage.toFixed(3)
  };
}

// --- 4. SHIFT RECONCILIATION & TILL CASH ENGINE ---

export interface DrawerReconciliationResult {
  expectedDrawerCash: number;
  declaredCash: number;
  variance: number;
  isBalanced: boolean;
  isShortage: boolean;
  isOverage: boolean;
  expectedDrawerCashStr: string;
  varianceStr: string;
}

/**
 * Calculates expected physical drawer cash based on till cash flow.
 * Expected = Float + Cash Sales + Khata Cash Collections - Cash Refunds - Cash Payouts
 */
export function calcExpectedDrawerCash(params: {
  openingFloat: number | string;
  cashSales: number | string;
  khataCashIn?: number | string;
  cashRefunds?: number | string;
  cashPayouts?: number | string;
}): number {
  const floatFils = toFils(params.openingFloat);
  const salesFils = toFils(params.cashSales);
  const khataFils = toFils(params.khataCashIn || 0);
  const refundsFils = toFils(params.cashRefunds || 0);
  const payoutsFils = toFils(params.cashPayouts || 0);

  const expectedFils = floatFils + salesFils + khataFils - refundsFils - payoutsFils;
  return fromFils(expectedFils);
}

/**
 * Calculates drawer variance (Difference between counted cash and expected cash).
 */
export function calcDrawerVariance(
  actualCountedCash: number | string,
  expectedDrawerCash: number | string
): DrawerReconciliationResult {
  const declaredFils = toFils(actualCountedCash);
  const expectedFils = toFils(expectedDrawerCash);
  const varFils = declaredFils - expectedFils;

  const declaredCash = fromFils(declaredFils);
  const expected = fromFils(expectedFils);
  const variance = fromFils(varFils);

  return {
    expectedDrawerCash: expected,
    declaredCash,
    variance,
    isBalanced: varFils === 0,
    isShortage: varFils < 0,
    isOverage: varFils > 0,
    expectedDrawerCashStr: expected.toFixed(3),
    varianceStr: variance.toFixed(3)
  };
}

// --- 5. KHATA MESS SPLIT & ALLOCATION ENGINE ---

export interface MessSplitResult {
  baseShare: number;
  firstMemberShare: number;
  remainderFils: number;
  memberShares: number[];
}

/**
 * Deterministically splits a mess bill among N members.
 * Distributes remainder fils to the first member so sum(shares) === total.
 */
export function calcMessSplit(
  totalAmount: number | string,
  memberCount: number
): MessSplitResult {
  const count = Math.max(1, Math.floor(memberCount));
  const totalFils = toFils(totalAmount);

  const baseShareFils = Math.floor(totalFils / count);
  const remainderFils = totalFils - (baseShareFils * count);

  const baseShare = fromFils(baseShareFils);
  const firstMemberShare = fromFils(baseShareFils + remainderFils);

  const memberShares: number[] = [];
  for (let i = 0; i < count; i++) {
    memberShares.push(i === 0 ? firstMemberShare : baseShare);
  }

  return {
    baseShare,
    firstMemberShare,
    remainderFils,
    memberShares
  };
}

// --- 6. PROFIT & LOSS (P&L) ACCOUNTING ENGINE ---

export interface PnlSummaryResult {
  totalRevenue: number;
  totalVat: number;
  netRevenue: number;
  cogs: number;
  grossProfit: number;
  businessExpenses: number;
  operatingProfit: number;
  personalWithdrawals: number;
  netRetainedCash: number;
  grossMarginPct: string;
  operatingMarginPct: string;
}

/**
 * Calculates comprehensive P&L strictly isolating Business Expenses from Owner Personal Withdrawals.
 */
export function calcProfitAndLoss(params: {
  grossRevenue: number | string;
  totalVat?: number | string;
  cogs: number | string;
  businessExpenses?: number | string;
  personalWithdrawals?: number | string;
}): PnlSummaryResult {
  const revFils = toFils(params.grossRevenue);
  const vatFils = toFils(params.totalVat || 0);
  const cogsFils = toFils(params.cogs || 0);
  const bizExpFils = toFils(params.businessExpenses || 0);
  const personalFils = toFils(params.personalWithdrawals || 0);

  const netRevFils = revFils - vatFils;
  const grossProfitFils = netRevFils - cogsFils;
  const opProfitFils = grossProfitFils - bizExpFils;
  const retainedFils = opProfitFils - personalFils;

  const netRevenue = fromFils(netRevFils);
  const grossProfit = fromFils(grossProfitFils);
  const operatingProfit = fromFils(opProfitFils);

  const grossMarginPct = netRevFils > 0 ? `${((grossProfitFils / netRevFils) * 100).toFixed(1)}%` : '0%';
  const operatingMarginPct = netRevFils > 0 ? `${((opProfitFils / netRevFils) * 100).toFixed(1)}%` : '0%';

  return {
    totalRevenue: fromFils(revFils),
    totalVat: fromFils(vatFils),
    netRevenue,
    cogs: fromFils(cogsFils),
    grossProfit,
    businessExpenses: fromFils(bizExpFils),
    operatingProfit,
    personalWithdrawals: fromFils(personalFils),
    netRetainedCash: fromFils(retainedFils),
    grossMarginPct,
    operatingMarginPct
  };
}
