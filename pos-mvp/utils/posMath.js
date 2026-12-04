/**
 * ASKAR POS & ERP - BACKEND MATHEMATICAL ENGINE (posMath)
 * Standardized 3-decimal Bahrain Dinar (BHD) and integer Fils precision calculations.
 *
 * Axiom 1: Conservation of Fils - No transaction creates or destroys fils.
 * Axiom 2: Tax-Inclusive Reverse Calculation - Net = round(Total / 1.10), VAT = Total - Net.
 * Axiom 3: Cash Drawer Isolation - Physical till math strictly isolates cash mediums.
 */

// --- 1. CORE FILS & BHD PRIMITIVES ---

export function toFils(bhd) {
  if (bhd === null || bhd === undefined || bhd === '') return 0;
  const num = typeof bhd === 'number' ? bhd : parseFloat(String(bhd));
  if (isNaN(num)) return 0;
  return Math.round(num * 1000);
}

export function fromFils(fils) {
  return Number((fils / 1000).toFixed(3));
}

export function roundBhd(bhd) {
  return fromFils(toFils(bhd));
}

export function formatBhd(bhd) {
  return roundBhd(bhd).toFixed(3);
}

// --- 2. LINE ITEM & CART TAX ENGINE ---

export function calcLineItem(unitPrice, quantity = 1, vatRate = 10) {
  const priceFils = toFils(unitPrice);
  const qty = typeof quantity === 'number' ? quantity : parseFloat(String(quantity)) || 1;
  const rate = typeof vatRate === 'number' ? vatRate : parseFloat(String(vatRate));

  const grossTotalFils = Math.round(priceFils * qty);

  let netFils = grossTotalFils;
  let vatFils = 0;

  if (rate === 10) {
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

export function calcCartTotals(items = []) {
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

export function calcChangeDue(cashTendered, cartTotal) {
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

export function calcExpectedDrawerCash({
  openingFloat = 0,
  cashSales = 0,
  khataCashIn = 0,
  cashRefunds = 0,
  cashPayouts = 0
}) {
  const floatFils = toFils(openingFloat);
  const salesFils = toFils(cashSales);
  const khataFils = toFils(khataCashIn);
  const refundsFils = toFils(cashRefunds);
  const payoutsFils = toFils(cashPayouts);

  const expectedFils = floatFils + salesFils + khataFils - refundsFils - payoutsFils;
  return fromFils(expectedFils);
}

export function calcDrawerVariance(actualCountedCash, expectedDrawerCash) {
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

export function calcMessSplit(totalAmount, memberCount) {
  const count = Math.max(1, Math.floor(memberCount));
  const totalFils = toFils(totalAmount);

  const baseShareFils = Math.floor(totalFils / count);
  const remainderFils = totalFils - (baseShareFils * count);

  const baseShare = fromFils(baseShareFils);
  const firstMemberShare = fromFils(baseShareFils + remainderFils);

  const memberShares = [];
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

export function calcProfitAndLoss({
  grossRevenue = 0,
  totalVat = 0,
  cogs = 0,
  businessExpenses = 0,
  personalWithdrawals = 0
}) {
  const revFils = toFils(grossRevenue);
  const vatFils = toFils(totalVat);
  const cogsFils = toFils(cogs);
  const bizExpFils = toFils(businessExpenses);
  const personalFils = toFils(personalWithdrawals);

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
