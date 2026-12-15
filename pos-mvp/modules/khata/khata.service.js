// ====================================================================
// ASKAR SUPERMARKET ERP - KHATA DOMAIN SERVICE
// Encapsulates all Khata credit operations, customer debt calculations,
// ledger audit trails, mess group splits, and void reversals.
// ====================================================================

import crypto from 'crypto';
import { db } from '../../db.js';
import { KhataRepository } from './khata.repository.js';
import { mirrorCustomerToCloud, mirrorLedgerEntryToCloud } from '../../services/cloudSync.js';
import {
  checkDueEnforcementForCustomer,
  recordKhataChargeCycle,
  recordKhataPaymentCycles
} from '../../services/khataDueSyncService.js';

export const KhataService = {
  /**
   * Charge a customer on credit (Khata Credit Sale)
   * Can run standalone or within an existing transaction (pass tx).
   */
  chargeCustomer: async ({
    customerId,
    amount,
    invoiceNo = '',
    saleId = null,
    subledgerType = 'PERSONAL',
    messId = null,
    tenantId = 'tenant_askar_01',
    storeId = 'store_askar_01',
    notes = null,
    timestamp = new Date().toISOString(),
    managerOverride = false,
    tx = null
  }) => {
    const numericAmount = Math.round(Number(amount || 0) * 1000) / 1000;
    if (numericAmount <= 0) {
      throw new Error(`Invalid credit charge amount: ${amount}`);
    }

    const executor = tx || db;
    const customer = await KhataRepository.findCustomerById(customerId, executor);
    if (!customer) {
      throw new Error(`Customer ${customerId} not found`);
    }

    // 1. Account Freeze Defense Invariant (Lost/Stolen Card Protection)
    if (customer.is_active === 0 || customer.is_active === false || String(customer.is_active) === '0') {
      throw new Error(`Cannot charge credit: Customer "${customer.name}" account is frozen (Lost/Stolen Card Protection).`);
    }

    // 1b. Due-Date Cycle Policy Enforcement Guard (Active only in ENFORCED mode; SHADOW passes safely)
    const dueGuard = await checkDueEnforcementForCustomer(customerId, executor, { managerOverride });
    if (!dueGuard.allowed) {
      throw new Error(dueGuard.error);
    }

    // 2. Pre-Check Hard Credit Limit Invariant
    const currentBal = Number(customer.balance || 0);
    const creditLimit = Number(customer.credit_limit || 0);
    if (creditLimit > 0 && (currentBal + numericAmount) > creditLimit) {
      if (!managerOverride) {
        throw new Error(`Credit limit exceeded for "${customer.name}": Current debt BD ${currentBal.toFixed(3)} + Charge BD ${numericAmount.toFixed(3)} = BD ${(currentBal + numericAmount).toFixed(3)} exceeds limit of BD ${creditLimit.toFixed(3)}. Manager PIN override required.`);
      }
      console.warn(`[KhataService] Credit limit override applied for ${customer.name}: current ${currentBal} + ${numericAmount} > limit ${creditLimit}`);
    }

    const cleanInvoiceNo = invoiceNo || `INV-${Date.now()}`;
    const ledgerId = `tx_inv_${cleanInvoiceNo.replace(/[^a-zA-Z0-9_-]/g, '_')}_${customerId.slice(-6)}`;
    const newRunningBalance = Math.round((currentBal + numericAmount) * 1000) / 1000;

    const entry = {
      id: ledgerId,
      customerId,
      amount: numericAmount,
      type: 'CHARGE',
      reference: cleanInvoiceNo,
      running_balance: newRunningBalance,
      syncStatus: 'PENDING',
      tenantId,
      storeId,
      sale_id: saleId,
      subledger_type: subledgerType,
      mess_id: messId,
      notes,
      timestamp,
      created_at: timestamp
    };

    await KhataRepository.insertLedgerEntry(entry, executor);
    await KhataRepository.updateCustomerBalance(customerId, numericAmount, executor);
    await recordKhataChargeCycle({
      customerId,
      amount: numericAmount,
      subledgerType,
      messId,
      referenceDate: timestamp,
      executor
    }).catch((err) => {
      console.warn('[KhataService] Non-fatal charge cycle sync notice:', err?.message || err);
    });

    // Asynchronously trigger cloud sync mirror if running standalone
    if (!tx) {
      Promise.allSettled([
        mirrorCustomerToCloud({ ...customer, balance: newRunningBalance }),
        mirrorLedgerEntryToCloud(entry)
      ]).catch(() => {});
    }

    return {
      success: true,
      ledgerId,
      customerId,
      amount: numericAmount,
      newBalance: newRunningBalance,
      reference: cleanInvoiceNo
    };
  },

  /**
   * Record a customer payment / credit reduction
   */
  recordPayment: async ({
    customerId,
    amount,
    paymentMethod = 'CASH',
    reference = null,
    subledgerType = 'PERSONAL',
    messId = null,
    tenantId = 'tenant_askar_01',
    storeId = 'store_askar_01',
    notes = null,
    timestamp = new Date().toISOString(),
    tx = null
  }) => {
    const numericAmount = Math.round(Number(amount || 0) * 1000) / 1000;
    if (numericAmount <= 0) {
      throw new Error(`Invalid payment amount: ${amount}`);
    }

    const executor = tx || db;
    const customer = await KhataRepository.findCustomerById(customerId, executor);
    if (!customer) {
      throw new Error(`Customer ${customerId} not found`);
    }

    const currentBal = Number(customer.balance || 0);
    const newBal = Math.max(0, Math.round((currentBal - numericAmount) * 1000) / 1000);
    const payRef = reference || `PAY-${Date.now().toString().slice(-6)}`;
    const ledgerId = `tx_pay_${Date.now()}_${customerId.slice(-4)}`;

    const entry = {
      id: ledgerId,
      customerId,
      amount: -numericAmount, // Negative amount denotes payment / debt decrease
      type: 'PAYMENT',
      reference: payRef,
      running_balance: newBal,
      syncStatus: 'PENDING',
      tenantId,
      storeId,
      sale_id: null,
      subledger_type: subledgerType,
      mess_id: messId,
      notes: notes || `Payment via ${paymentMethod}`,
      timestamp,
      created_at: timestamp
    };

    await KhataRepository.insertLedgerEntry(entry, executor);
    await KhataRepository.updateCustomerBalance(customerId, -numericAmount, executor);
    await recordKhataPaymentCycles({
      customerId,
      amount: numericAmount,
      subledgerType,
      messId,
      referenceDate: timestamp,
      executor
    }).catch((err) => {
      console.warn('[KhataService] Non-fatal payment cycle sync notice:', err?.message || err);
    });

    if (!tx) {
      Promise.allSettled([
        mirrorCustomerToCloud({ ...customer, balance: newBal }),
        mirrorLedgerEntryToCloud(entry)
      ]).catch(() => {});
    }

    return {
      success: true,
      ledgerId,
      customerId,
      amountPaid: numericAmount,
      newBalance: newBal,
      reference: payRef
    };
  },

  /**
   * Void an existing Khata ledger charge or sale-linked transaction.
   * Finds matching entries and atomically creates VOID_REVERSAL entries,
   * decrementing the customer's balance back to prior state.
   */
  voidEntry: async ({
    saleId = null,
    invoiceNo = null,
    reference = null,
    ledgerId = null,
    reason = 'Voided by cashier/manager',
    tenantId = 'tenant_askar_01',
    tx = null
  }) => {
    const executor = tx || db;
    const entries = await KhataRepository.findLedgerBySaleOrReference(
      { saleId, invoiceNo, reference, id: ledgerId },
      executor
    );

    if (!entries || entries.length === 0) {
      return { success: false, message: 'No matching ledger entry found to void', reversedCount: 0 };
    }

    const reversedEntries = [];
    const affectedCustomerIds = new Set();
    const nowIso = new Date().toISOString();

    for (const original of entries) {
      // Skip if this is already a void reversal or deposit
      if (original.type === 'VOID_REVERSAL' || original.type === 'CARD_DEPOSIT') {
        continue;
      }

      const origAmt = Number(original.amount || 0);
      if (origAmt === 0) continue;

      const cust = await KhataRepository.findCustomerById(original.customerId, executor);
      const curBal = cust ? Number(cust.balance || 0) : 0;
      const reversalAmt = -origAmt; // Exact mathematical negation
      const newBal = Math.max(0, Math.round((curBal + reversalAmt) * 1000) / 1000);
      const revId = `tx_void_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

      const revEntry = {
        id: revId,
        customerId: original.customerId,
        amount: reversalAmt,
        type: 'VOID_REVERSAL',
        reference: `VOID-${original.reference || original.id}`,
        running_balance: newBal,
        syncStatus: 'PENDING',
        tenantId: original.tenantId || tenantId,
        storeId: original.storeId || 'store_askar_01',
        sale_id: original.sale_id || saleId,
        subledger_type: original.subledger_type || 'PERSONAL',
        mess_id: original.mess_id,
        notes: reason,
        timestamp: nowIso,
        created_at: nowIso
      };

      await KhataRepository.insertLedgerEntry(revEntry, executor);
      await KhataRepository.updateCustomerBalance(original.customerId, reversalAmt, executor);

      affectedCustomerIds.add(original.customerId);
      reversedEntries.push(revEntry);

      if (!tx && cust) {
        Promise.allSettled([
          mirrorCustomerToCloud({ ...cust, balance: newBal }),
          mirrorLedgerEntryToCloud(revEntry)
        ]).catch(() => {});
      }
    }

    return {
      success: true,
      reversedCount: reversedEntries.length,
      affectedCustomerIds: Array.from(affectedCustomerIds),
      reversals: reversedEntries
    };
  },

  /**
   * Proportional Mess Split Allocation
   * Splits a grocery purchase across all active members of a mess group.
   */
  allocateMessExpense: async ({
    messId,
    totalAmount,
    invoiceNo,
    saleId = null,
    tenantId = 'tenant_askar_01',
    tx = null
  }) => {
    const executor = tx || db;
    const mess = await KhataRepository.getMessGroupWithMembers(messId, executor);
    if (!mess) {
      throw new Error(`Mess group ${messId} not found`);
    }

    const members = mess.members || [];
    if (members.length === 0) {
      throw new Error(`Mess group ${messId} has no active members`);
    }

    const total = Math.round(Number(totalAmount || 0) * 1000) / 1000;
    const rawShare = Math.floor((total / members.length) * 1000) / 1000;
    let distributed = 0;

    const splits = [];
    for (let i = 0; i < members.length; i++) {
      const isLast = (i === members.length - 1);
      const share = isLast ? Math.round((total - distributed) * 1000) / 1000 : rawShare;
      distributed = Math.round((distributed + share) * 1000) / 1000;
      splits.push({ member: members[i], amount: share });
    }

    const nowIso = new Date().toISOString();
    const results = [];

    for (const split of splits) {
      const res = await KhataService.chargeCustomer({
        customerId: split.member.id,
        amount: split.amount,
        invoiceNo: `Mess: ${invoiceNo}`,
        saleId,
        subledgerType: 'MESS_SHARE',
        messId,
        tenantId,
        notes: `Mess Split: ${mess.group_name || messId}`,
        timestamp: nowIso,
        tx: executor
      });
      results.push(res);
    }

    return {
      success: true,
      messId,
      totalAmount: total,
      memberCount: members.length,
      splits: results
    };
  },

  /**
   * Fetch customer statement
   */
  getStatement: async (customerId, options = {}) => {
    const customer = await KhataRepository.findCustomerById(customerId);
    if (!customer) {
      throw new Error(`Customer ${customerId} not found`);
    }
    const entries = await KhataRepository.getCustomerLedger(customerId, options);
    return {
      customer,
      balance: Number(customer.balance || 0),
      entries
    };
  },

  /**
   * Fetch all active customers with aggregated balances & aging analysis
   */
  getAllCustomers: async (includeArchived = false) => {
    return KhataRepository.getAllCustomersWithBalances(includeArchived);
  }
};
