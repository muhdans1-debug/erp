import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildCustomerTxNotification } from '../../services/pushNotificationService.js';

test('buildCustomerTxNotification formats all core sale, payment, refund, and security channels cleanly', () => {
  const khataSale = buildCustomerTxNotification({
    txType: 'SALE',
    paymentMethod: 'CREDIT',
    amount: 4.25,
    newBalance: 18.75,
    invoiceNo: 'INV-1042',
    customerId: 'cust_1',
    itemCount: 5
  });
  assert.equal(khataSale.txType, 'SALE_KHATA');
  assert.equal(khataSale.channel, 'transactions_high');
  assert.match(khataSale.titleEn, /BD 4\.250/);
  assert.match(khataSale.bodyEn, /5 items/);
  assert.match(khataSale.bodyEn, /Balance: BD 18\.750/);
  assert.match(khataSale.titleAr, /4\.250 د\.ب/);

  const cashSale = buildCustomerTxNotification({
    txType: 'SALE',
    paymentMethod: 'CASH',
    amount: 2.1,
    invoiceNo: 'INV-1043',
    customerId: 'cust_1',
    itemCount: 2
  });
  assert.equal(cashSale.txType, 'SALE_CASH');
  assert.match(cashSale.titleEn, /\(Cash\)/);

  const messSplit = buildCustomerTxNotification({
    txType: 'SALE_MESS_SPLIT',
    amount: 1.85,
    groupName: '547 MESS',
    groupTotal: 3.7,
    memberCount: 2,
    invoiceNo: 'INV-1045',
    customerId: 'cust_2'
  });
  assert.equal(messSplit.txType, 'SALE_MESS_SPLIT');
  assert.match(messSplit.titleEn, /Your Share BD 1\.850/);
  assert.match(messSplit.bodyEn, /547 MESS/);
  assert.match(messSplit.bodyEn, /Total BD 3\.700/);

  const payment = buildCustomerTxNotification({
    txType: 'KHATA_PAYMENT',
    amount: 15.0,
    newBalance: 3.75,
    paymentMethod: 'BENEFIT_PAY',
    reference: 'RCPT-901',
    customerId: 'cust_1'
  });
  assert.equal(payment.channel, 'payments_high');
  assert.match(payment.titleEn, /Payment Received • BD 15\.000/);
  assert.match(payment.bodyEn, /BenefitPay/);

  const refund = buildCustomerTxNotification({
    txType: 'REFUND',
    amount: -1.5,
    invoiceNo: 'INV-1042',
    reference: 'CN-019',
    paymentMethod: 'KHATA_CREDIT',
    customerId: 'cust_1'
  });
  assert.equal(refund.txType, 'REFUND_ISSUED');
  assert.equal(refund.channel, 'payments_high');
  assert.match(refund.titleEn, /Refund Credited • BD 1\.500/);

  const voidTx = buildCustomerTxNotification({
    txType: 'VOID_REVERSAL',
    amount: 4.25,
    newBalance: 14.5,
    reference: 'INV-1042',
    customerId: 'cust_1'
  });
  assert.equal(voidTx.channel, 'payments_high');
  assert.match(voidTx.titleEn, /Transaction Cancelled • BD 4\.250/);

  const freezeTx = buildCustomerTxNotification({
    txType: 'ACCOUNT_FREEZE_TOGGLE',
    customerId: 'cust_1',
    amount: 0,
    isFrozen: true,
    reason: 'Lost Card'
  });
  assert.equal(freezeTx.channel, 'security_alerts');
  assert.equal(freezeTx.titleEn, 'Khata Account Paused');
  assert.match(freezeTx.bodyEn, /Lost Card/);

  const depCollect = buildCustomerTxNotification({
    txType: 'DEPOSIT_COLLECTED',
    customerId: 'cust_1',
    amount: 3.0,
    reference: 'DEP-11'
  });
  assert.match(depCollect.titleEn, /NFC Card Deposit Held • BD 3\.000/);

  const claimApproved = buildCustomerTxNotification({
    txType: 'BENEFIT_CLAIM_APPROVED',
    customerId: 'cust_1',
    amount: 12.0,
    newBalance: 0,
    reference: 'BP-8812'
  });
  assert.match(claimApproved.titleEn, /Payment Verified • BD 12\.000/);
  assert.match(claimApproved.bodyEn, /Balance: BD 0\.000/);
});
