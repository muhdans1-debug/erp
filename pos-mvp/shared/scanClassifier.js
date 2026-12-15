/**
 * Canonical Scan Namespace Classifier (Single Source of Truth)
 * Shared by POS hardware wedge, CheckoutScreen, customerFastIndex, PWA passes, and Fastify routes.
 * Eliminates collisions between retail product barcodes (EAN-8, UPC-A, EAN-13, Scale PLU)
 * and customer digital passes / NFC cards / receipts.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COLON_HEX_UID_RE = /^([0-9a-f]{2}[:-]){3,9}[0-9a-f]{2}$/i;
const COMPACT_HEX_UID_RE = /^(?=.*[a-f])[0-9a-f]{8,16}$/i;

function stripTrailingKhataTimestamp(rawAfterPrefix) {
  const s = String(rawAfterPrefix || '').trim();
  const m = s.match(/^(.+)-(\d{4})$/);
  if (!m) return s;
  const basePart = m[1];
  // Never strip last 4 chars if basePart is the first 4 segments of a partial UUID without final 12-hex
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}$/i.test(basePart)) {
    return s;
  }
  return basePart;
}

export function extractTabUrlToken(rawCode) {
  const clean = String(rawCode || '').trim();
  const tabMatch = clean.match(/\/tab\/([^/?#]+)/i);
  if (tabMatch && tabMatch[1]) {
    try {
      return decodeURIComponent(tabMatch[1]).trim();
    } catch {
      return tabMatch[1].trim();
    }
  }
  if (/^https?:\/\//i.test(clean) && /[?&]akp=1/i.test(clean)) {
    try {
      const u = new URL(clean);
      const qId = u.searchParams.get('id') || u.searchParams.get('cust') || u.searchParams.get('customerId');
      if (qId) return qId.trim();
    } catch {}
  }
  return null;
}

/**
 * Classify unambiguous protocol-level tokens BEFORE any product catalog lookup.
 * Numeric strings (EAN-8, UPC-A, EAN-13, PLU) remain 'UNCLASSIFIED' so products ALWAYS match first!
 */
export function classifyExplicitScanToken(rawCode) {
  const clean = String(rawCode || '').trim();
  if (!clean) {
    return { kind: 'UNCLASSIFIED', rawCode: '', normalizedToken: '' };
  }

  const upper = clean.toUpperCase();

  // 1. Receipt / Return / Credit-Note barcodes
  if (upper.startsWith('INV-') || upper.startsWith('REF-') || upper.startsWith('CN-')) {
    return {
      kind: 'RECEIPT_INVOICE',
      rawCode: clean,
      normalizedToken: clean,
      reason: 'INVOICE_PREFIX'
    };
  }

  // 2. Canonical Askar Customer 1D Code128 Namespace (AKC-<id> / AKC:<id>)
  if (upper.startsWith('AKC-') || upper.startsWith('AKC:')) {
    const token = clean.slice(4).trim().replace(/^#+|#+$/g, '');
    return {
      kind: 'CUSTOMER_BADGE',
      rawCode: clean,
      normalizedToken: token,
      reason: 'AKC_CUSTOMER_1D'
    };
  }

  // 3. Canonical Askar Customer 2D Pass Namespace (AKP:<id> or AKP:<store>:<id>)
  if (upper.startsWith('AKP:') || upper.startsWith('AKP-')) {
    const body = clean.slice(4).trim();
    const parts = body.split(':').filter(Boolean);
    const token = (parts.length > 1 ? parts[parts.length - 1] : body).replace(/^#+|#+$/g, '');
    return {
      kind: 'CUSTOMER_BADGE',
      rawCode: clean,
      normalizedToken: token,
      reason: 'AKP_CUSTOMER_2D'
    };
  }

  // 4. PWA / Tab URL Badges (e.g. https://askar-khata-pwa.vercel.app/tab/<id>?akp=1 or /tab/<id>)
  const tabToken = extractTabUrlToken(clean);
  if (tabToken) {
    return {
      kind: 'CUSTOMER_BADGE',
      rawCode: clean,
      normalizedToken: tabToken.replace(/^#+|#+$/g, ''),
      reason: 'PWA_TAB_URL'
    };
  }

  // 5. Legacy Explicit Customer Prefixes (KHATA:, KHATA-, CUST-, CUST:)
  if (upper.startsWith('KHATA:')) {
    const token = stripTrailingKhataTimestamp(clean.slice(6).trim()).replace(/^#+|#+$/g, '');
    return { kind: 'CUSTOMER_BADGE', rawCode: clean, normalizedToken: token, reason: 'KHATA_PREFIX' };
  }
  if (upper.startsWith('KHATA-')) {
    const token = stripTrailingKhataTimestamp(clean.slice(6).trim()).replace(/^#+|#+$/g, '');
    return { kind: 'CUSTOMER_BADGE', rawCode: clean, normalizedToken: token, reason: 'KHATA_DASH_PREFIX' };
  }
  if (upper.startsWith('CUST-') || upper.startsWith('CUST:')) {
    const token = clean.slice(5).trim().replace(/^#+|#+$/g, '');
    return { kind: 'CUSTOMER_BADGE', rawCode: clean, normalizedToken: token, reason: 'CUST_PREFIX' };
  }

  // 6. Standard UUID or Hex NFC Card UID
  if (UUID_RE.test(clean)) {
    return { kind: 'CUSTOMER_BADGE', rawCode: clean, normalizedToken: clean, reason: 'UUID' };
  }
  if (COLON_HEX_UID_RE.test(clean) || COMPACT_HEX_UID_RE.test(clean)) {
    return { kind: 'CUSTOMER_BADGE', rawCode: clean, normalizedToken: clean, reason: 'NFC_HEX_UID' };
  }

  // 7. Numeric / Catalog Candidate (MUST check Product catalog BEFORE legacy 29... or phone fallback)
  return {
    kind: 'UNCLASSIFIED',
    rawCode: clean,
    normalizedToken: clean,
    isLegacyEan29: /^\d{13}$/.test(clean) && clean.startsWith('29'),
    isScaleCandidate: /^\d{13}$/.test(clean) && /^(20|21|22)/.test(clean)
  };
}

/**
 * Extracts normalized customer identifier from explicit badge tokens OR legacy 29... EAN-13 passes.
 */
export function extractCustomerLookupToken(rawCode) {
  const clean = String(rawCode || '').trim();
  if (!clean) return '';
  const explicit = classifyExplicitScanToken(clean);
  if (explicit.kind === 'CUSTOMER_BADGE') {
    return explicit.normalizedToken;
  }
  if (explicit.isLegacyEan29) {
    return String(parseInt(clean.slice(2, 12), 10));
  }
  return clean.replace(/^#+|#+$/g, '').trim();
}

/**
 * Prevents binding a Customer Badge token or Receipt Invoice barcode onto a Product SKU.
 */
export function isForbiddenProductBarcode(rawCode) {
  const res = classifyExplicitScanToken(rawCode);
  return res.kind === 'CUSTOMER_BADGE' || res.kind === 'RECEIPT_INVOICE';
}

/**
 * Builds canonical dual 1D+2D scannable tokens for Customer Digital Badges & Wallpapers.
 */
export function buildCustomerBadgeTokens(customerId, opts = {}) {
  const cleanId = String(customerId || '').trim();
  const baseUrl = String(opts.baseUrl || 'https://askar-khata-pwa.vercel.app').replace(/\/$/, '');
  const storeId = String(opts.storeId || '').trim();
  const storeQuery =
    storeId && storeId !== 'store_askar_01' ? `&store=${encodeURIComponent(storeId)}` : '';
  return {
    code128: `AKC-${cleanId}`,
    qrUrl: `${baseUrl}/tab/${encodeURIComponent(cleanId)}?akp=1${storeQuery}`
  };
}
