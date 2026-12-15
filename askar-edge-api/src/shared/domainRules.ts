// ====================================================================
// ASKAR SUPERMARKET ERP - ISOMORPHIC SHARED DOMAIN RULES
// Pure calculation and invariant rules shared between Windows POS
// and Cloudflare Workers Edge API (Zero-Drift Execution).
// ====================================================================

/**
 * Deterministically compute subtotal and 10% VAT from gross total
 */
export function calculateVatAndSubtotal(grossTotal: number, vatRate = 10.0): {
  grossTotal: number;
  subtotal: number;
  vatAmount: number;
} {
  const total = Math.max(0, Math.round(Number(grossTotal || 0) * 1000) / 1000);
  if (total <= 0) {
    return { grossTotal: 0, subtotal: 0, vatAmount: 0 };
  }
  const factor = 1 + (vatRate / 100.0);
  const subtotal = Math.round((total / factor) * 1000) / 1000;
  const vatAmount = Math.round((total - subtotal) * 1000) / 1000;
  return { grossTotal: total, subtotal, vatAmount };
}

/**
 * Compute proportional mess split across N members with 3-decimal rounding
 * and zero remainder drift (last member absorbs fractional difference).
 */
export function calculateProportionalSplit(totalAmount: number, memberCount: number): number[] {
  const total = Math.max(0, Math.round(Number(totalAmount || 0) * 1000) / 1000);
  if (memberCount <= 0 || total <= 0) return [];
  if (memberCount === 1) return [total];

  const rawShare = Math.floor((total / memberCount) * 1000) / 1000;
  let distributed = 0;
  const splits: number[] = [];

  for (let i = 0; i < memberCount; i++) {
    const isLast = (i === memberCount - 1);
    const share = isLast ? Math.round((total - distributed) * 1000) / 1000 : rawShare;
    distributed = Math.round((distributed + share) * 1000) / 1000;
    splits.push(share);
  }

  return splits;
}

/**
 * Standardize and clean NFC UIDs across QR passes, physical cards, and URL fragments
 */
export function normalizeNfcUid(rawUid: string | null | undefined): string {
  if (!rawUid || typeof rawUid !== 'string') return '';
  let clean = rawUid.trim();
  if (clean.includes('/tab/')) {
    clean = clean.split('/tab/')[1].split('?')[0].split('/')[0];
  } else if (clean.toUpperCase().startsWith('KHATA:')) {
    clean = clean.slice(6).trim();
  }
  return clean.replace(/^#+|#+$/g, '').toUpperCase();
}

/**
 * Strip colons and separators from NFC UIDs
 */
export function stripNfcSeparators(uid: string): string {
  return (uid || '').replace(/[:\-\s]/g, '').toUpperCase();
}

/**
 * Calculate updated customer balance with debt floors
 */
export function calculateNewBalance(currentBalance: number, deltaAmount: number): number {
  const current = Number(currentBalance || 0);
  const delta = Number(deltaAmount || 0);
  const next = Math.max(0, current + delta);
  return Math.round(next * 1000) / 1000;
}

/**
 * Validate customer credit limit
 */
export function checkCreditLimit(
  currentBalance: number,
  creditLimit: number,
  chargeAmount: number
): { allowed: boolean; projectedBalance: number; remainingCredit: number } {
  const cur = Number(currentBalance || 0);
  const lim = Number(creditLimit || 0);
  const chg = Number(chargeAmount || 0);
  const proj = Math.round((cur + chg) * 1000) / 1000;

  if (lim <= 0) {
    return { allowed: true, projectedBalance: proj, remainingCredit: Infinity };
  }

  const allowed = proj <= lim;
  const remaining = Math.max(0, Math.round((lim - cur) * 1000) / 1000);
  return { allowed, projectedBalance: proj, remainingCredit: remaining };
}

export function toFils(bhd: number | string | null | undefined): number {
  if (bhd === null || bhd === undefined || bhd === '') return 0;
  const num = typeof bhd === 'number' ? bhd : parseFloat(String(bhd));
  if (Number.isNaN(num)) return 0;
  return Math.round(num * 1000);
}

export function fromFils(fils: number): number {
  return Number((fils / 1000).toFixed(3));
}

export function calcExpectedDrawerCash({
  openingFloat = 0,
  cashSales = 0,
  khataCashIn = 0,
  cashRefunds = 0,
  cashPayouts = 0
}: {
  openingFloat?: number;
  cashSales?: number;
  khataCashIn?: number;
  cashRefunds?: number;
  cashPayouts?: number;
}): number {
  const expectedFils =
    toFils(openingFloat) +
    toFils(cashSales) +
    toFils(khataCashIn) -
    toFils(cashRefunds) -
    toFils(cashPayouts);
  return fromFils(expectedFils);
}

export function calcDrawerVariance(actualCountedCash: number, expectedDrawerCash: number) {
  const declaredFils = toFils(actualCountedCash);
  const expectedFils = toFils(expectedDrawerCash);
  const varFils = declaredFils - expectedFils;
  const variance = fromFils(varFils);
  return {
    expectedDrawerCash: fromFils(expectedFils),
    declaredCash: fromFils(declaredFils),
    variance,
    isBalanced: varFils === 0,
    status: varFils === 0 ? 'BALANCED' : (varFils < 0 ? 'SHORT' : 'OVER')
  };
}
