// ====================================================================
// ASKAR SUPERMARKET ERP - ISOMORPHIC SHARED DOMAIN RULES (CommonJS/ESM)
// Pure calculation and invariant rules shared between Windows POS
// and Cloudflare Workers Edge API (Zero-Drift Execution).
// ====================================================================

/**
 * Deterministically compute subtotal and 10% VAT from gross total
 */
export function calculateVatAndSubtotal(grossTotal, vatRate = 10.0) {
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
export function calculateProportionalSplit(totalAmount, memberCount) {
  const total = Math.max(0, Math.round(Number(totalAmount || 0) * 1000) / 1000);
  if (memberCount <= 0 || total <= 0) return [];
  if (memberCount === 1) return [total];

  const rawShare = Math.floor((total / memberCount) * 1000) / 1000;
  let distributed = 0;
  const splits = [];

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
export function normalizeNfcUid(rawUid) {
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
export function stripNfcSeparators(uid) {
  return (uid || '').replace(/[:\-\s]/g, '').toUpperCase();
}

/**
 * Calculate updated customer balance with debt floors
 */
export function calculateNewBalance(currentBalance, deltaAmount) {
  const current = Number(currentBalance || 0);
  const delta = Number(deltaAmount || 0);
  const next = Math.max(0, current + delta);
  return Math.round(next * 1000) / 1000;
}

/**
 * Validate customer credit limit
 */
export function checkCreditLimit(currentBalance, creditLimit, chargeAmount) {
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
