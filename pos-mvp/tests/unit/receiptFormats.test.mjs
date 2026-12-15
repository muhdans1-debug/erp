import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

async function loadBundledModules() {
  const tmpFile = path.join(os.tmpdir(), `askar_receipt_test_${Date.now()}.mjs`);
  await build({
    stdin: {
      contents: `
        export { generateNBRReceiptHtml } from './src/utils/receiptTemplate';
        export { formatSaleReceiptText, formatCreditNote, formatShiftCloseout, formatKhataReceipt, formatExpenseVoucher, formatCardDepositReceipt, formatCardDepositRefund, formatCashAdvanceReceipt } from './src/utils/printer';
      `,
      resolveDir: rootDir,
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    outfile: tmpFile,
  });
  const mod = await import(pathToFileURL(tmpFile).href);
  fs.rmSync(tmpFile, { force: true });
  return mod;
}

test('All 7 Elder-First 900-Black receipt formats & fixes render accurately', async () => {
  const {
    generateNBRReceiptHtml,
    formatSaleReceiptText,
    formatCreditNote,
    formatShiftCloseout,
    formatKhataReceipt,
    formatExpenseVoucher,
    formatCardDepositReceipt,
    formatCardDepositRefund,
    formatCashAdvanceReceipt,
  } = await loadBundledModules();

  // 1. Credit Personal & Duplicate Reprint HTML
  const creditHtml = generateNBRReceiptHtml({
    invoiceNo: 'INV-000145',
    paymentMode: 'CREDIT_PERSONAL',
    customerName: 'Ahmed Ali Khan',
    previousBalance: 12,
    newBalance: 15.5,
    personalBalance: 15.5,
    messBalance: 4.2,
    hasMessGroup: true,
    items: [{ name: 'Rice 5kg', price: 3.5, qty: 1, vatRate: 0 }],
    total: 3.5,
    isReprint: true,
    origDateStr: '11/12/2026 06:25 PM',
    reprintDateStr: '14/12/2026 09:30 PM',
  });
  assert.match(creditHtml, /font-weight:\s*900/);
  assert.match(creditHtml, /AHMED ALI KHAN/);
  assert.match(creditHtml, /khata-hero-card/);
  assert.match(creditHtml, /inverted-hero-box/);
  assert.match(creditHtml, /ORIG DATE:/);
  assert.match(creditHtml, /REPRINTED:/);
  assert.match(creditHtml, /BD 15\.500/);
  assert.match(creditHtml, /Mess Share: BD 4\.200/);

  // 2. Room Mess Khata Sunmi Formatter
  const messText = formatSaleReceiptText({
    invoiceNo: 'INV-000147',
    paymentMode: 'MESS_KHATA',
    isMess: true,
    groupName: 'Nadeem Mulla Murthaza',
    shopperName: 'Mr Fareed Lala',
    members: [{ id: '1' }, { id: '2' }, { id: '3' }],
    previousBalance: 42.1,
    newBalance: 55.8,
    items: [{ name: 'Chicken 10kg', price: 13.7, qty: 1, vatRate: 0 }],
    subtotal: 13.7,
    vat: 0,
    total: 13.7,
  });
  assert.match(messText, /<<HERO_NAME>>ROOM MESS GROUP[\s\S]*Nadeem Mulla Murthaza/);
  assert.match(messText, /SHOPPER: MR FAREED LALA \(3 Workers\)/);
  assert.match(messText, /<<JUMBO_DEBT>>MESS TOTAL DUE[\s\S]*BD 55\.800/);

  // 3. Partial Refund Slip (with items + destination + customer) vs 4. Full Void Slip
  const refundText = formatCreditNote({
    slipType: 'REFUND',
    invoiceNo: 'INV-000145',
    creditNoteNo: 'CN-000145',
    totalAmount: 0.55,
    vatAmount: 0.05,
    customerName: 'Ahmed Ali Khan',
    reason: 'DAMAGED',
    refundDestination: 'KHATA_CREDIT',
    items: [{ productName: 'Almarai Milk', quantity: 1, unitPrice: 0.55 }],
  });
  assert.match(refundText, /PARTIAL REFUND/);
  assert.doesNotMatch(refundText, /BILL CANCELLED/);
  assert.match(refundText, /AHMED ALI KHAN/);
  assert.match(refundText, /CREDITED TO KHATA/);
  assert.match(refundText, /Almarai Milk/);

  const voidText = formatCreditNote({
    slipType: 'VOID',
    invoiceNo: 'INV-000144',
    creditNoteNo: 'CN-000144-V',
    totalAmount: 0.4,
    vatAmount: 0.036,
    customerName: 'Nadeem Mulla',
    messName: 'Nadeem Mulla Murthaza',
    originalPaymentMode: 'CREDIT_PERSONAL',
    ledgerAction: 'Khata Debt Removed: -BD 0.400',
    isReprint: true,
    items: [{ name: 'Pepsi 330ml', quantity: 2, priceAtSale: 0.15 }],
  });
  assert.match(voidText, /\*\*\* REPRINT CANCEL SLIP \*\*\*/);
  assert.match(voidText, /BILL CANCELLED/);
  assert.match(voidText, /MESS: NADEEM MULLA MURTHAZA/);
  assert.match(voidText, /CANCELLED FOR:\s+NADEEM MULLA/);
  assert.match(voidText, /Cancelled Bill:\s+INV-000144/);
  assert.match(voidText, /Cancel Slip No:\s+CN-000144-V/);
  assert.match(voidText, /Khata Debt Removed: -BD 0\.400/);
  assert.match(voidText, /TOTAL BILL CANCELLED:\s+BD 0\.400/);
  assert.match(voidText, /DO NOT PAY • CANCELLED/);
  assert.match(voidText, /Pepsi 330ml/);

  // 5. Close Shift Slip with all payment channels + refunds + variance
  const shiftText = formatShiftCloseout({
    shiftId: 'shf_001',
    cashierName: 'Cashier 1',
    startingFloat: 50,
    cashSales: 125.4,
    benefitSales: 64.2,
    cardSales: 38.0,
    creditSales: 182.5,
    khataCollected: 45.0,
    orderCount: 148,
    netSales: 408.0,
    refunds: 2.1,
    supplierPayouts: 12.0,
    expectedCash: 206.3,
    actualCash: 206.3,
    variance: 0,
    verdict: 'PERFECT',
  });
  assert.match(shiftText, /SALES SUMMARY \(148 Orders\)/);
  assert.match(shiftText, /BenefitPay \(QR\):/);
  assert.match(shiftText, /Khata Credit Given:/);
  assert.match(shiftText, /Cash Refunds:/);
  assert.match(shiftText, /PERFECT BALANCE/);

  // 6. Pay Settle Receipt with Dual-Wallet + BenefitPay
  const khataPayText = formatKhataReceipt({
    receiptNo: 'KH-891234',
    customerName: 'Ahmed Ali Khan',
    walletTarget: 'Personal Tab',
    previousBalance: 25,
    amountPaid: 15,
    newBalance: 10,
    otherWalletLabel: 'Other Mess Share',
    otherWalletBalance: 4.2,
    combinedBalance: 14.2,
    paymentMethod: 'BENEFIT_PAY',
  });
  assert.match(khataPayText, /Mode: BenefitPay/);
  assert.match(khataPayText, /CUSTOMER: AHMED ALI KHAN/);
  assert.match(khataPayText, /NEW BALANCE DUE:\s+BD 10\.000/);
  assert.match(khataPayText, /Other Mess Share:\s+BD 4\.200/);
  assert.match(khataPayText, /Combined Total Owed:\s+BD 14\.200/);

  // 7. Business Van Driver Expense Voucher
  const vanVoucher = formatExpenseVoucher({
    voucherNo: 'EXP-8A41F2C9',
    type: 'BUSINESS',
    category: 'SUPPLIER',
    paidVanDriver: true,
    amount: 44.0,
    vatPaid: 4.0,
    description: 'Almarai fresh milk cash delivery',
    recordedBy: 'Register 01',
    billRef: 'INV-ALM-9042',
    hasBillPhoto: true,
  });
  assert.match(vanVoucher, /\*\*\* CASH OUT VOUCHER \*\*\*/);
  assert.match(vanVoucher, /SUPPLIER • PAID VAN DRIVER/);
  assert.match(vanVoucher, /Voucher:\s+EXP-8A41F2C9/);
  assert.match(vanVoucher, /Bill Ref:\s+INV-ALM-9042/);
  assert.match(vanVoucher, /Bill Photo:\s+ATTACHED \(PROOF\)/);
  assert.match(vanVoucher, /Net Expense:\s+BD 40\.000/);
  assert.match(vanVoucher, /Input VAT \(10%\):\s+BD 4\.000/);
  assert.match(vanVoucher, /TOTAL CASH OUT:\s+BD 44\.000/);
  assert.match(vanVoucher, /Paid By Sign:/);
  assert.match(vanVoucher, /Received By:/);

  // 8. Personal Owner Draw Voucher + Reprint Header
  const ownerDrawVoucher = formatExpenseVoucher({
    voucherNo: 'EXP-19D04B7E',
    type: 'PERSONAL',
    category: 'OWNER_DRAW',
    amount: 25.0,
    vatPaid: 0,
    description: 'Owner home cash withdrawal',
    recordedBy: 'Register 01',
    isReprint: true,
  });
  assert.match(ownerDrawVoucher, /\*\*\* REPRINT VOUCHER \*\*\*/);
  assert.match(ownerDrawVoucher, /\*\*\* OWNER DRAW \/ PERSONAL \*\*\*/);
  assert.match(ownerDrawVoucher, /Type:\s+PERSONAL DRAW/);
  assert.match(ownerDrawVoucher, /TOTAL CASH OUT:\s+BD 25\.000/);
  assert.match(ownerDrawVoucher, /Owner \/ Receiver:/);
  assert.match(ownerDrawVoucher, /EXCLUDED FROM SHOP P&L EXPENSE/);

  // 9. Card Deposit, Deposit Refund, & Payday Salfah Slips
  const depText = formatCardDepositReceipt({
    receiptNo: 'DEP-100201',
    customerName: 'Salman Worker',
    cardUid: 'AA11BB22',
    depositAmount: 3.0,
  });
  assert.match(depText, /CARD SECURITY DEPOSIT/);
  assert.match(depText, /CUSTOMER:\s+SALMAN WORKER/);
  assert.match(depText, /DEPOSIT HELD:\s+BD 3\.000/);

  const depRefundText = formatCardDepositRefund({
    receiptNo: 'REF-DEP-100202',
    customerName: 'Salman Worker',
    cardUid: 'AA11BB22',
    originalDeposit: 3.0,
    damageDeduction: 1.0,
    refundAmount: 2.0,
  });
  assert.match(depRefundText, /DEPOSIT REFUND VOUCHER/);
  assert.match(depRefundText, /DAMAGE FEE:\s+-BD 1\.000/);
  assert.match(depRefundText, /REFUND PAID CASH:\s+BD 2\.000/);

  const salfahStore = formatCashAdvanceReceipt({
    receiptNo: 'ADV-99100',
    customerName: 'Salman Worker',
    advanceAmount: 10.0,
    newAdvanceBalance: 10.0,
    paydayDueDay: 28,
    slipType: 'STORE_COPY',
  });
  assert.match(salfahStore, /SALFAH ADVANCE \[STORE COPY\]/);
  assert.match(salfahStore, /CASH DISPENSED:\s+BD 10\.000/);
  assert.match(salfahStore, /TOTAL SALFAH DUE:\s+BD 10\.000/);
  assert.match(salfahStore, /Customer Signature:/);
});
