import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyExplicitScanToken,
  extractCustomerLookupToken,
  isForbiddenProductBarcode,
  buildCustomerBadgeTokens
} from '../../shared/scanClassifier.js';
import {
  buildCustomerCardIndex,
  findCustomerFast,
  normalizeCardToken
} from '../../src/utils/customerFastIndex.ts';

test('classifyExplicitScanToken distinguishes AKC/AKP/PWA/KHATA badges cleanly while leaving numeric retail barcodes product-first', () => {
  const akc = classifyExplicitScanToken('AKC-cust_nfc_demo_01');
  assert.equal(akc.kind, 'CUSTOMER_BADGE');
  assert.equal(akc.normalizedToken, 'cust_nfc_demo_01');
  assert.equal(akc.reason, 'AKC_CUSTOMER_1D');

  const akp = classifyExplicitScanToken('AKP:store_sss:cust_99');
  assert.equal(akp.kind, 'CUSTOMER_BADGE');
  assert.equal(akp.normalizedToken, 'cust_99');

  const pwaUrl = classifyExplicitScanToken('https://askar-khata-pwa.vercel.app/tab/cust_42?akp=1&store=store_sss');
  assert.equal(pwaUrl.kind, 'CUSTOMER_BADGE');
  assert.equal(pwaUrl.normalizedToken, 'cust_42');

  const khataTs = classifyExplicitScanToken('KHATA-cust_77-4921');
  assert.equal(khataTs.kind, 'CUSTOMER_BADGE');
  assert.equal(khataTs.normalizedToken, 'cust_77');

  const inv = classifyExplicitScanToken('INV-T1-000123');
  assert.equal(inv.kind, 'RECEIPT_INVOICE');

  // CRITICAL: Pure numeric EAN-8, UPC-A, and 29... retail barcodes must stay UNCLASSIFIED so products ALWAYS check first
  const ean8 = classifyExplicitScanToken('40063813');
  assert.equal(ean8.kind, 'UNCLASSIFIED');

  const upca = classifyExplicitScanToken('012345678905');
  assert.equal(upca.kind, 'UNCLASSIFIED');

  const ean29Product = classifyExplicitScanToken('2900001234567');
  assert.equal(ean29Product.kind, 'UNCLASSIFIED');
  assert.equal(ean29Product.isLegacyEan29, true);

  const scaleBarcode = classifyExplicitScanToken('2100101005507');
  assert.equal(scaleBarcode.kind, 'UNCLASSIFIED');
  assert.equal(scaleBarcode.isScaleCandidate, true);
});

test('isForbiddenProductBarcode blocks customer badges & receipts from product catalog binding', () => {
  assert.equal(isForbiddenProductBarcode('AKC-cust_1'), true);
  assert.equal(isForbiddenProductBarcode('https://askar-khata-pwa.vercel.app/tab/cust_1?akp=1'), true);
  assert.equal(isForbiddenProductBarcode('KHATA:cust_1'), true);
  assert.equal(isForbiddenProductBarcode('INV-2026-001'), true);
  assert.equal(isForbiddenProductBarcode('04:A1:B2:C3:D4'), true);

  // Real retail SKUs are allowed
  assert.equal(isForbiddenProductBarcode('40063813'), false);
  assert.equal(isForbiddenProductBarcode('6281007010011'), false);
  assert.equal(isForbiddenProductBarcode('2100101005507'), false);
});

test('customerFastIndex resolves full PWA URLs, AKC-1D badges, and KHATA-<id>-<ts> in O(1)', () => {
  const sampleCust = {
    id: 'cust_nfc_demo_01',
    name: 'Mohammed Yaseen',
    phone: '+973 3999 1234',
    cardUid: '04A1B2C3D4'
  };
  buildCustomerCardIndex([sampleCust]);

  assert.equal(
    normalizeCardToken('https://askar-khata-pwa.vercel.app/tab/cust_nfc_demo_01?akp=1'),
    'cust_nfc_demo_01'
  );
  assert.equal(
    findCustomerFast('https://askar-khata-pwa.vercel.app/tab/cust_nfc_demo_01?akp=1')?.id,
    'cust_nfc_demo_01'
  );
  assert.equal(findCustomerFast('AKC-cust_nfc_demo_01')?.id, 'cust_nfc_demo_01');
  assert.equal(findCustomerFast('KHATA-cust_nfc_demo_01-8812')?.id, 'cust_nfc_demo_01');
  assert.equal(findCustomerFast('39991234')?.id, 'cust_nfc_demo_01');

  const dual = buildCustomerBadgeTokens('cust_nfc_demo_01', { storeId: 'store_sss' });
  assert.equal(dual.code128, 'AKC-cust_nfc_demo_01');
  assert.equal(
    dual.qrUrl,
    'https://askar-khata-pwa.vercel.app/tab/cust_nfc_demo_01?akp=1&store=store_sss'
  );
  assert.equal(extractCustomerLookupToken(dual.code128), 'cust_nfc_demo_01');
  assert.equal(extractCustomerLookupToken(dual.qrUrl), 'cust_nfc_demo_01');
});
