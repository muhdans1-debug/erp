import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import bcrypt from 'bcrypt';
import { extractCustomerLookupToken } from '../shared/scanClassifier.js';
import { buildVoidedEntryMatcher, isExplicitVoidEntry } from '../shared/khataVoidUtils.js';
import { db, tursoCloudClient, dataDir } from '../db.js';
import {
  managerAuth,
  customerEnrollmentAuth,
  isManagerAuthorized,
  isStaffAuthorized,
  isPosOrStaffAuthorized,
  generateKhataDeviceToken,
  verifyKhataDeviceToken,
  extractKhataTokenIssuedAtMs,
  generateKhataPairToken,
  verifyKhataPairToken
} from '../middleware/auth.js';
import { ensureRegionalIso, getRegionalIsoString, getRegionalPeriodRange, REGIONAL_TIMEZONE } from '../utils/time.js';
import { mirrorCustomerToCloud, mirrorCustomerDeleteToCloud, mirrorLedgerEntryToCloud, mirrorCustomerMessMembershipsToCloud, mirrorMessMemberDepartureToCloud, mirrorSaleToCloud, recordOutboxEvent } from '../services/cloudSync.js';
import { mirrorFreezeStateToEdge, mirrorBindDecisionToEdge, broadcastBridgeWsEvent, ensureLocalCounterAndFreezeTables } from '../services/counterBridge.js';
import { generatePaydayBatch } from '../src/automation/paydayJob.js';
import { broadcastTransactionEvent, unregisterDevicePushToken, registerDevicePushToken } from '../services/pushNotificationService.js';
import { raceTimeout } from '../services/realtimeStream.js';
import { calculateProportionalMessAllocation } from '../services/khataAllocationService.js';
import { queueCustomerVoiceSynthesis } from '../services/voiceSynth.js';
import { emitSiemToControlPlane } from '../services/controlTelemetryShipper.js';
import { KhataService, KhataRepository } from '../modules/khata/index.js';
import {
  sendOnboardingMessage,
  sendPrePaydayStatementMessage,
  runPrePaydayBatch,
  getWhatsAppConfig,
  buildCentralWhatsAppLink,
  sendWhatsAppInteractiveButtons,
  sendWhatsAppMessage,
  normalizeBahrainPhone
} from '../services/whatsappService.js';
import { FifoEngine } from '../services/fifoEngine.js';
import {
  loadDueEngineConfig,
  saveDueEngineConfig,
  recordKhataPaymentCycles,
  grantPromiseToPay,
  getCollectionsDashboardData,
  runCatchupDueReminders
} from '../services/khataDueSyncService.js';

const KHATA_CONFIG_FILE = path.join(dataDir, 'khata_config.json');

const loadKhataConfig = () => {
  try {
    if (fs.existsSync(KHATA_CONFIG_FILE)) {
      return JSON.parse(fs.readFileSync(KHATA_CONFIG_FILE, 'utf-8'));
    }
  } catch (e) {
    console.error('Error loading khata config:', e);
  }
  return { defaultCreditLimit: 30.0, customerLimits: {} };
};

const saveKhataConfig = (config) => {
  try {
    fs.writeFileSync(KHATA_CONFIG_FILE, JSON.stringify(config, null, 2), 'utf-8');
  } catch (e) {
    console.error('Error saving khata config:', e);
  }
};

const fetchNfcCardMap = async () => {
  const nfcCardMap = new Map();
  try {
    const ncRes = await db.execute(`SELECT customer_id, tag_id FROM NfcCard WHERE customer_id IS NOT NULL AND customer_id != ''`);
    for (const r of ncRes.rows || []) {
      const custId = String(r.customer_id || '').trim();
      const tag = String(r.tag_id || '').trim().toUpperCase();
      if (!custId || !tag) continue;
      if (!nfcCardMap.has(custId)) nfcCardMap.set(custId, []);
      if (!nfcCardMap.get(custId).includes(tag)) nfcCardMap.get(custId).push(tag);
    }
  } catch (err) { }
  return nfcCardMap;
};

// Shared helper: collect deduplicated uppercase NFC card UIDs from Customer columns + NfcCard rows
const resolveCustomerCardMeta = (row, linkedTags = []) => {
  const seen = new Set();
  const nfcCardIds = [];
  for (const candidate of [row?.cardUid, row?.nfcCardId, row?.nfc_card_id, ...(linkedTags || [])]) {
    const clean = String(candidate || '').trim().toUpperCase();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      nfcCardIds.push(clean);
    }
  }
  const primaryUid = nfcCardIds[0] || null;
  const rawNfcCardId = String(row?.nfcCardId || '').trim().toUpperCase() || primaryUid;
  return {
    cardUid: primaryUid,
    nfcCardId: rawNfcCardId,
    nfcCardIds
  };
};

// Synchronize Customer primary card ownership with NfcCard (local + Turso Cloud) so old cards never linger as ghosts
const syncPersonalNfcCardRegistry = async (executor, customerId, rawCardUid, messId = null, options = {}) => {
  if (!customerId) return;
  const targetId = String(customerId).trim();
  const cleanUid = rawCardUid && String(rawCardUid).trim() ? String(rawCardUid).trim().toUpperCase() : null;
  const cleanNoColon = cleanUid ? cleanUid.replace(/[:\-]/g, '') : null;

  try {
    if (cleanUid) {
      await executor.execute({
        sql: `UPDATE Customer
              SET cardUid = NULL, nfcCardId = NULL, nfc_card_id = NULL
              WHERE id != ?
                AND (UPPER(COALESCE(cardUid, '')) = ?
                  OR REPLACE(REPLACE(UPPER(COALESCE(cardUid, '')), ':', ''), '-', '') = ?
                  OR UPPER(COALESCE(nfcCardId, '')) = ?
                  OR REPLACE(REPLACE(UPPER(COALESCE(nfcCardId, '')), ':', ''), '-', '') = ?
                  OR UPPER(COALESCE(nfc_card_id, '')) = ?
                  OR REPLACE(REPLACE(UPPER(COALESCE(nfc_card_id, '')), ':', ''), '-', '') = ?)`,
        args: [targetId, cleanUid, cleanNoColon, cleanUid, cleanNoColon, cleanUid, cleanNoColon]
      }).catch(() => {});

      await executor.execute({
        sql: `DELETE FROM NfcCard
              WHERE customer_id = ?
                AND COALESCE(card_type, 'PERSONAL') = 'PERSONAL'
                AND UPPER(tag_id) != ?
                AND REPLACE(REPLACE(UPPER(tag_id), ':', ''), '-', '') != ?`,
        args: [targetId, cleanUid, cleanNoColon]
      }).catch(() => {});

      await executor.execute({
        sql: `DELETE FROM NfcCard
              WHERE REPLACE(REPLACE(UPPER(tag_id), ':', ''), '-', '') = ?
                AND UPPER(tag_id) != ?`,
        args: [cleanNoColon, cleanUid]
      }).catch(() => {});

      await executor.execute({
        sql: `INSERT INTO NfcCard (tag_id, card_type, customer_id, mess_id, createdAt)
              VALUES (?, 'PERSONAL', ?, ?, datetime('now'))
              ON CONFLICT(tag_id) DO UPDATE SET
                card_type = 'PERSONAL',
                customer_id = excluded.customer_id,
                mess_id = COALESCE(excluded.mess_id, NfcCard.mess_id)`,
        args: [cleanUid, targetId, messId || null]
      }).catch(() => {});
    } else {
      await executor.execute({
        sql: `DELETE FROM NfcCard
              WHERE customer_id = ?
                AND COALESCE(card_type, 'PERSONAL') = 'PERSONAL'`,
        args: [targetId]
      }).catch(() => {});
    }
  } catch (err) {
    console.warn('syncPersonalNfcCardRegistry local notice:', err?.message || err);
  }

  if (options?.mirrorCloud !== false && tursoCloudClient) {
    setImmediate(async () => {
      try {
        if (cleanUid) {
          await tursoCloudClient.execute({
            sql: `DELETE FROM NfcCard
                  WHERE (customer_id = ? AND COALESCE(card_type, 'PERSONAL') = 'PERSONAL' AND UPPER(tag_id) != ? AND REPLACE(REPLACE(UPPER(tag_id), ':', ''), '-', '') != ?)
                     OR (REPLACE(REPLACE(UPPER(tag_id), ':', ''), '-', '') = ? AND UPPER(tag_id) != ?)`,
            args: [targetId, cleanUid, cleanNoColon, cleanNoColon, cleanUid]
          }).catch(() => {});
          await tursoCloudClient.execute({
            sql: `INSERT INTO NfcCard (tag_id, card_type, customer_id, mess_id, createdAt)
                  VALUES (?, 'PERSONAL', ?, ?, datetime('now'))
                  ON CONFLICT(tag_id) DO UPDATE SET
                    card_type = 'PERSONAL',
                    customer_id = excluded.customer_id,
                    mess_id = COALESCE(excluded.mess_id, NfcCard.mess_id)`,
            args: [cleanUid, targetId, messId || null]
          }).catch(() => {});
        } else {
          await tursoCloudClient.execute({
            sql: `DELETE FROM NfcCard WHERE customer_id = ? AND COALESCE(card_type, 'PERSONAL') = 'PERSONAL'`,
            args: [targetId]
          }).catch(() => {});
        }
      } catch { }
    });
  }
};

// Helper: Compute customer balance dynamically via high-performance SQLite engine aggregation
// With Aging Analysis (Days Since Last Payment) and Hard Credit Limit Enforcement (0ms Sub-millisecond Execution)
const getAllCustomersWithBalances = async (includeArchived = false, sortParam = 'highest') => {
  const sql = `
    SELECT c.id, c.tenantId, c.name, c.phone, c.credit_limit, c.credit_limit AS creditLimit, c.is_active,
           COALESCE(c.is_frozen, 0) AS is_frozen, c.freeze_reason, c.frozen_at, COALESCE(c.freeze_updated_ms, 0) AS freeze_updated_ms,
           c.cardUid, c.nfcCardId, c.nfc_card_id, c.mess_id, mg.group_name AS messName, mg.group_name AS mess_name, c.batchNo, c.description, c.createdAt,
           COALESCE(c.card_deposit_amount, 0.0) AS card_deposit_amount,
           COALESCE(c.card_deposit_amount, 0.0) AS depositAmount,
           COALESCE(c.card_deposit_status, 'NONE') AS card_deposit_status,
           c.card_deposit_receipt_no,
           c.card_deposit_date,
           COALESCE(c.card_type, 'PHYSICAL_NFC') AS card_type,
           COALESCE(c.payday_day_of_month, 28) AS payday_day_of_month,
           COALESCE(c.cash_advance_balance, 0.0) AS cash_advance_balance,
           CASE WHEN COALESCE(NULLIF(TRIM(c.khataPin),''), NULLIF(TRIM(c.khata_pin),''), NULLIF(TRIM(c.pin),'')) IS NOT NULL THEN 1 ELSE 0 END AS hasPin,
           ROUND(COALESCE(SUM(CASE WHEN l.type NOT IN ('CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND') AND COALESCE(l.subledger_type, '') NOT IN ('DEPOSIT', 'DEPOSIT_DEFERRED', 'CASH_ADVANCE') THEN l.amount ELSE 0 END), 0), 3) AS currentBalance,
           ROUND(COALESCE(SUM(CASE WHEN (l.mess_id IS NULL OR l.mess_id = '' OR l.mess_id NOT IN (SELECT id FROM MessGroup)) AND l.type NOT IN ('CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND') AND COALESCE(l.subledger_type, '') NOT IN ('DEPOSIT', 'DEPOSIT_DEFERRED', 'CASH_ADVANCE') THEN l.amount ELSE 0 END), 0), 3) AS personalBalance,
           ROUND(COALESCE(SUM(CASE WHEN (l.mess_id IS NOT NULL AND l.mess_id != '' AND l.mess_id IN (SELECT id FROM MessGroup)) AND l.type NOT IN ('CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND') AND COALESCE(l.subledger_type, '') NOT IN ('DEPOSIT', 'DEPOSIT_DEFERRED', 'CASH_ADVANCE') THEN l.amount ELSE 0 END), 0), 3) AS messShare,
           ROUND(COALESCE(SUM(CASE WHEN l.type NOT IN ('CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND') AND COALESCE(l.subledger_type, '') NOT IN ('DEPOSIT', 'DEPOSIT_DEFERRED', 'CASH_ADVANCE') THEN l.amount ELSE 0 END), 0), 3) AS groceryBalance,
           MAX(CASE WHEN l.amount < 0 AND COALESCE(l.type, '') NOT IN ('VOID_REVERSAL', 'VOIDED', 'VOID') AND COALESCE(l.reference, '') NOT LIKE 'VOID Reversal%' AND COALESCE(l.reference, '') NOT LIKE 'VOID-%' THEN l.timestamp END) AS lastPaymentDate,
           (SELECT ABS(amount) FROM KhataLedger WHERE customerId = c.id AND amount < 0 AND COALESCE(type, '') NOT IN ('VOID_REVERSAL', 'VOIDED', 'VOID') AND COALESCE(reference, '') NOT LIKE 'VOID Reversal%' AND COALESCE(reference, '') NOT LIKE 'VOID-%' ORDER BY timestamp DESC LIMIT 1) AS lastPaymentAmount,
           MAX(l.timestamp) AS lastActivityDate,
           COUNT(l.id) AS ledgerCount
    FROM Customer c
    LEFT JOIN MessGroup mg ON c.mess_id = mg.id
    LEFT JOIN KhataLedger l ON c.id = l.customerId
    GROUP BY c.id;
  `;
  const result = await db.execute(sql);
  const rows = result.rows || [];

  const nfcCardMap = await fetchNfcCardMap();

  // Authoritative primary card owners declared directly on Customer rows: prevent stale NfcCard rows from leaking reassigned cards
  const claimedPrimaryOwners = new Map();
  for (const row of rows) {
    for (const candidate of [row.cardUid, row.nfcCardId, row.nfc_card_id]) {
      const clean = String(candidate || '').trim().toUpperCase().replace(/[:\-]/g, '');
      if (clean && !claimedPrimaryOwners.has(clean)) {
        claimedPrimaryOwners.set(clean, row.id);
      }
    }
  }

  // Query strictly active mess memberships from MessMember (or un-migrated legacy Customer.mess_id),
  // excluding disbanded groups and NEVER inferring active membership from historical KhataLedger entries.
  const messMemberMap = new Map();
  try {
    const mmRes = await db.execute(`
      SELECT mm.customer_id, mg.id as mess_id, mg.group_name
      FROM MessMember mm
      JOIN MessGroup mg ON mm.mess_id = mg.id
      WHERE mm.is_active = 1
        AND mg.id NOT IN (SELECT id FROM DisbandedMessGroup)
      UNION
      SELECT c.id as customer_id, mg.id as mess_id, mg.group_name
      FROM Customer c
      JOIN MessGroup mg ON c.mess_id = mg.id
      WHERE c.mess_id IS NOT NULL AND c.mess_id != ''
        AND mg.id NOT IN (SELECT id FROM DisbandedMessGroup)
        AND NOT EXISTS (SELECT 1 FROM MessMember WHERE customer_id = c.id)
      ORDER BY group_name ASC
    `);
    for (const r of mmRes.rows || []) {
      if (!messMemberMap.has(r.customer_id)) {
        messMemberMap.set(r.customer_id, []);
      }
      messMemberMap.get(r.customer_id).push({ id: r.mess_id, group_name: r.group_name });
    }
  } catch (err) { }

  // Query total mess group balances across the whole ledger
  const messGroupStatsMap = new Map();
  try {
    const mTotRes = await db.execute(`
      SELECT mess_id, ROUND(COALESCE(SUM(amount), 0), 3) as totalBalance, COUNT(DISTINCT customerId) as memberCount
      FROM KhataLedger
      WHERE mess_id IS NOT NULL AND mess_id != '' AND type != 'VOIDED'
      GROUP BY mess_id
    `);
    for (const r of mTotRes.rows || []) {
      messGroupStatsMap.set(r.mess_id, {
        totalBalance: Number(r.totalBalance || 0),
        memberCount: Number(r.memberCount || 0)
      });
    }
  } catch (err) { }

  // Query individual customer shares per mess across the whole ledger
  const customerMessShareMap = new Map();
  try {
    const shareRes = await db.execute(`
      SELECT customerId, mess_id, ROUND(COALESCE(SUM(amount), 0), 3) as share
      FROM KhataLedger
      WHERE mess_id IS NOT NULL AND mess_id != '' AND type != 'VOIDED'
      GROUP BY customerId, mess_id
    `);
    for (const r of shareRes.rows || []) {
      const key = `${r.customerId}_${r.mess_id}`;
      customerMessShareMap.set(key, Number(r.share || 0));
    }
  } catch (err) { }

  const khataConfig = loadKhataConfig();
  const nowTime = Date.now();

  const list = rows.map((c) => {
    const computedBalance = Number(c.currentBalance || 0);
    const isFrozen = c.is_frozen === 1 || Number(c.is_frozen) === 1 || c.is_active === 0 || c.isActive === 0;
    const isAct = !isFrozen && (c.is_active === 1 || c.is_active === true || c.is_active === undefined || c.is_active === null);

    // Multi-Mess Resolution
    const rawMesses = messMemberMap.get(c.id) || [];
    const customerMesses = rawMesses.map(m => {
      const stats = messGroupStatsMap.get(m.id) || { totalBalance: 0, memberCount: 1 };
      const share = customerMessShareMap.get(`${c.id}_${m.id}`) || 0;
      return {
        id: m.id,
        group_name: m.group_name,
        name: m.group_name,
        groupTotal: Number(stats.totalBalance.toFixed(3)) || 0,
        totalBalance: Number(stats.totalBalance.toFixed(3)) || 0,
        memberCount: Number(stats.memberCount || 1),
        memberShare: Number(share.toFixed(3)) || 0,
        myShare: Number(share.toFixed(3)) || 0
      };
    });
    const messNames = customerMesses.map(m => m.group_name).join(', ');
    const messIds = customerMesses.map(m => m.id);
    const isMultiMess = customerMesses.length > 1;
    const hasMessGroup = customerMesses.length > 0;
    const primaryMessId = customerMesses[0]?.id || null;
    const groupStats = primaryMessId ? messGroupStatsMap.get(primaryMessId) : null;
    const messGroupTotal = groupStats ? groupStats.totalBalance : Number((c.messShare || 0).toFixed(3));
    const messMemberCount = groupStats ? groupStats.memberCount : (customerMesses.length || 1);

    // 1. Calculate Last Payment Date & Aging
    const lastPaymentDate = c.lastPaymentDate || null;
    const lastPaymentAmount = Number((c.lastPaymentAmount || 0).toFixed(3));
    const lastActivityDate = c.lastActivityDate || null;

    // Determine reference date for debt aging
    const referenceDate = lastPaymentDate
      ? new Date(lastPaymentDate)
      : (lastActivityDate ? new Date(lastActivityDate) : (c.createdAt ? new Date(c.createdAt) : new Date(nowTime - 30 * 86400000)));

    const daysSinceLastPayment = Math.max(0, Math.floor((nowTime - referenceDate.getTime()) / (1000 * 60 * 60 * 24)));

    // 2. Hard Credit Limit Calculation
    const customLimit = khataConfig.customerLimits ? khataConfig.customerLimits[c.id] : null;
    const creditLimit = Number(customLimit) > 0 ? Number(customLimit) : (Number(c.creditLimit || c.credit_limit) > 0 ? Number(c.creditLimit || c.credit_limit) : Number(khataConfig.defaultCreditLimit || 30.0));

    const currentBalance = computedBalance;
    const isStale = currentBalance > 0 && daysSinceLastPayment > 45;
    const isOverLimit = currentBalance > creditLimit;
    const agingRisk = currentBalance <= 0 ? 'CLEARED' : (daysSinceLastPayment > 60 ? 'CRITICAL' : (daysSinceLastPayment > 30 ? 'WARNING' : 'HEALTHY'));

    // Mask CPR national identification to protect customer privacy across local Wi-Fi / network
    const rawCpr = String(c.cpr || '').trim();
    const maskedCpr = rawCpr.length >= 7
      ? `${rawCpr.slice(0, 2)}****${rawCpr.slice(-3)}`
      : (rawCpr ? '******' : null);

    const cardDepositAmt = Number(c.card_deposit_amount || 0);
    const cardDepositStatus = String(c.card_deposit_status || 'NONE').toUpperCase();
    const depositInCredit = (cardDepositStatus === 'IN_CREDIT' || cardDepositStatus === 'DEFERRED_CREDIT' || cardDepositStatus === 'DEFERRED_PAYDAY') ? cardDepositAmt : 0;
    const computedPersonal = Math.max(0, Number(((c.personalBalance !== undefined && c.personalBalance !== null) ? (c.personalBalance || 0) : (computedBalance - (c.messShare || 0))).toFixed(3)));
    const totalDue = Number((computedPersonal + Number(c.messShare || 0)).toFixed(3));

    const advanceCreditAmt = (c.personalBalance !== undefined && c.personalBalance !== null && c.personalBalance < 0) ? Math.abs(Number(c.personalBalance.toFixed(3))) : 0.0;
    const rawLinkedTags = (nfcCardMap.get(c.id) || []).filter((tag) => {
      const noSep = String(tag || '').trim().toUpperCase().replace(/[:\-]/g, '');
      const primaryOwner = claimedPrimaryOwners.get(noSep);
      return !primaryOwner || primaryOwner === c.id;
    });
    const cardMeta = resolveCustomerCardMeta(c, rawLinkedTags);
    return {
      ...c,
      ...cardMeta,
      cpr: maskedCpr,
      messes: customerMesses,
      mess_ids: messIds,
      hasMessGroup,
      isDual: hasMessGroup,
      isMultiMess,
      messName: messNames || c.messName || null,
      mess_name: messNames || c.mess_name || c.messName || null,
      mess_id: primaryMessId,
      messGroupTotal: Number(messGroupTotal.toFixed(3)),
      mess_group_total: Number(messGroupTotal.toFixed(3)),
      messTotal: Number(messGroupTotal.toFixed(3)),
      mess_total: Number(messGroupTotal.toFixed(3)),
      messMemberCount,
      is_active: isAct ? 1 : 0,
      isActive: isAct,
      hasPin: Boolean(c.hasPin),
      is_frozen: isFrozen ? 1 : 0,
      isFrozen,
      freezeReason: c.freeze_reason || null,
      frozenAt: c.frozen_at || null,
      freezeUpdatedMs: Number(c.freeze_updated_ms || 0),
      currentBalance: totalDue,
      balance: totalDue,
      personalBalance: computedPersonal,
      advanceCredit: advanceCreditAmt,
      advanceStoreCredit: advanceCreditAmt,
      messShare: Number((c.messShare || 0).toFixed(3)),
      card_deposit_amount: cardDepositAmt,
      depositAmount: cardDepositAmt,
      card_deposit_status: cardDepositStatus,
      depositStatus: cardDepositStatus,
      depositInCredit: Number(depositInCredit.toFixed(3)),
      creditLimit: Number(creditLimit.toFixed(3)),
      isOverLimit,
      isStale,
      daysSinceLastPayment,
      maxDebtAgeDays: daysSinceLastPayment,
      lastPaymentDate,
      lastPaymentAmount,
      lastActivityDate,
      agingRisk,
      ledgerCount: Number(c.ledgerCount || 0),
    };
  });

  // Keep frozen customers visible in search & tabs so cashiers see the FROZEN status badge rather than a vanished record
  let filteredList = includeArchived ? list : list.filter((c) => c.is_active === 1 || c.is_frozen === 1 || c.isFrozen === true);

  // 3. Native Server-Side Sorting:
  // - highest: Highest remaining balance first (captures trapped cash flow)
  // - lowest: Lowest remaining balance first
  // - alpha: Alphabetical (A-Z)
  // - stale: Stale debt / oldest last payment date first (aging risk)
  // - overlimit: Customers exceeding credit limit first
  if (sortParam === 'highest') {
    filteredList.sort((a, b) => b.currentBalance - a.currentBalance);
  } else if (sortParam === 'lowest') {
    filteredList.sort((a, b) => a.currentBalance - b.currentBalance);
  } else if (sortParam === 'alpha') {
    filteredList.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  } else if (sortParam === 'stale') {
    filteredList.sort((a, b) => {
      const diff = (b.daysSinceLastPayment || 0) - (a.daysSinceLastPayment || 0);
      if (diff !== 0) return diff;
      return b.currentBalance - a.currentBalance;
    });
  } else if (sortParam === 'overlimit') {
    filteredList.sort((a, b) => (b.currentBalance - b.creditLimit) - (a.currentBalance - a.creditLimit));
  } else {
    // Default: Highest balance first
    filteredList.sort((a, b) => b.currentBalance - a.currentBalance);
  }

  return filteredList;
};

const getCustomerWithBalanceById = async (id) => {
  let customer = await db.orm.Customer.where({ id }).all().first();
  if (!customer && id) {
    const cleanId = String(id).replace(/^\/tab\//, '').replace(/^KHATA:/, '').replace(/^CUST-/, '').trim();
    try {
      const fb = await db.execute({
        sql: `SELECT * FROM Customer 
              WHERE id = ? 
                 OR cardUid = ? 
                 OR phone = ? 
                 OR cpr = ? 
                 OR nfcCardId = ? 
                 OR nfc_card_id = ? 
                 OR access_token = ?
              LIMIT 1`,
        args: [cleanId, cleanId, cleanId, cleanId, cleanId, cleanId, cleanId]
      });
      if (fb.rows && fb.rows.length > 0) {
        customer = fb.rows[0];
      }
    } catch { }
  }
  if (!customer) return null;

  // Sanitize sensitive credentials to prevent hash leakage via NFC / customer queries
  const { pin: _p, khataPin: _kp, khata_pin: _k_p, access_token: _at, ...safeCustomer } = customer;
  const actualCustomerId = customer.id;
  if (safeCustomer.cpr && typeof safeCustomer.cpr === 'string') {
    const rawCpr = safeCustomer.cpr.trim();
    if (rawCpr.length >= 7) {
      safeCustomer.cpr = `${rawCpr.slice(0, 2)}****${rawCpr.slice(-3)}`;
    }
  }

  let customerMesses = [];
  try {
    const mmRes = await db.execute({
      sql: `SELECT DISTINCT g.id, g.group_name 
            FROM MessMember mm
            JOIN MessGroup g ON mm.mess_id = g.id
            WHERE mm.customer_id = ? AND mm.is_active = 1
              AND g.id NOT IN (SELECT id FROM DisbandedMessGroup)
            UNION
            SELECT g.id, g.group_name
            FROM Customer c
            JOIN MessGroup g ON c.mess_id = g.id
            WHERE c.id = ? AND c.mess_id IS NOT NULL AND c.mess_id != ''
              AND g.id NOT IN (SELECT id FROM DisbandedMessGroup)
              AND NOT EXISTS (SELECT 1 FROM MessMember WHERE customer_id = c.id)
            ORDER BY group_name ASC`,
      args: [actualCustomerId, actualCustomerId]
    });
    customerMesses = (mmRes.rows || []).map(r => ({ id: r.id, group_name: r.group_name }));
  } catch { }

  let linkedTags = [];
  try {
    const ncRes = await db.execute({ sql: `SELECT tag_id FROM NfcCard WHERE customer_id = ?`, args: [actualCustomerId] });
    const rawTags = (ncRes.rows || []).map(r => r.tag_id).filter(Boolean);
    for (const t of rawTags) {
      const tUpper = String(t).trim().toUpperCase();
      const tNoSep = tUpper.replace(/[:\-]/g, '');
      const conflictRes = await db.execute({
        sql: `SELECT id FROM Customer
              WHERE id != ?
                AND (UPPER(COALESCE(cardUid, '')) = ?
                  OR REPLACE(REPLACE(UPPER(COALESCE(cardUid, '')), ':', ''), '-', '') = ?
                  OR UPPER(COALESCE(nfcCardId, '')) = ?
                  OR REPLACE(REPLACE(UPPER(COALESCE(nfcCardId, '')), ':', ''), '-', '') = ?
                  OR UPPER(COALESCE(nfc_card_id, '')) = ?
                  OR REPLACE(REPLACE(UPPER(COALESCE(nfc_card_id, '')), ':', ''), '-', '') = ?)
              LIMIT 1`,
        args: [actualCustomerId, tUpper, tNoSep, tUpper, tNoSep, tUpper, tNoSep]
      }).catch(() => ({ rows: [] }));
      if (!conflictRes.rows || conflictRes.rows.length === 0) {
        linkedTags.push(t);
      }
    }
  } catch { }
  const cardMeta = resolveCustomerCardMeta(customer, linkedTags);

  let messName = customerMesses.map(m => m.group_name).join(', ') || null;

  let customerLedger = [];
  try {
    customerLedger = await db.orm.KhataLedger.where({ customerId: actualCustomerId }).all();
  } catch {
    customerLedger = [];
  }

  const khataConfig = loadKhataConfig();
  const nowTime = Date.now();
  // 1. Filter out custodial security deposit entries from debt calculations
  const nonDepositLedger = customerLedger.filter(e =>
    e.type !== 'CARD_DEPOSIT' &&
    e.type !== 'CARD_REFUND' &&
    e.type !== 'CARD_DEPOSIT_REFUND' &&
    e.type !== 'DEPOSIT_DEFERRED' &&
    e.subledger_type !== 'DEPOSIT' &&
    e.subledger_type !== 'DEPOSIT_DEFERRED'
  );
  const ledgerSum = nonDepositLedger.reduce((sum, e) => sum + (Number(e.amount) || 0), 0);

  // NEW: Remove the broken Math.max clamp. Trust the ledger sum completely.
  const computedBalance = Number(ledgerSum.toFixed(3));
  const personalSum = nonDepositLedger
    .filter((e) => (!e.mess_id || e.mess_id === '') && e.subledger_type !== 'CASH_ADVANCE')
    .reduce((sum, e) => sum + (Number(e.amount) || 0), 0);
  const messSum = nonDepositLedger
    .filter((e) => e.mess_id && e.mess_id !== '' && e.subledger_type !== 'CASH_ADVANCE')
    .reduce((sum, e) => sum + (Number(e.amount) || 0), 0);
  const groceryBalance = Number((personalSum + messSum).toFixed(3));
  const isCustFrozen = customer.is_frozen === 1 || Number(customer.is_frozen) === 1 || customer.is_active === 0 || customer.isActive === 0;
  const isAct = !isCustFrozen && (customer.is_active === 1 || customer.is_active === true || customer.is_active === undefined || customer.is_active === null);

  const paymentEntries = customerLedger.filter((e) => !isExplicitVoidEntry(e) && (Number(e.amount) < 0 || e.type === 'PAYMENT'));
  let lastPaymentDate = null;
  let lastPaymentAmount = 0;
  if (paymentEntries.length > 0) {
    paymentEntries.sort((a, b) => new Date(b.timestamp || b.createdAt || 0).getTime() - new Date(a.timestamp || a.createdAt || 0).getTime());
    lastPaymentDate = paymentEntries[0].timestamp || paymentEntries[0].createdAt;
    lastPaymentAmount = Math.abs(Number(paymentEntries[0].amount) || 0);
  }

  const customLimit = khataConfig.customerLimits ? khataConfig.customerLimits[customer.id] : null;
  const baseCreditLimit = Number(customLimit) > 0 ? Number(customLimit) : (Number(customer.creditLimit) > 0 ? Number(customer.creditLimit) : Number(khataConfig.defaultCreditLimit || 30.0));
  const currentBalance = computedBalance;
  const referenceDate = lastPaymentDate ? new Date(lastPaymentDate) : (customer.createdAt ? new Date(customer.createdAt) : new Date(nowTime - 30 * 86400000));
  const daysSinceLastPayment = Math.max(0, Math.floor((nowTime - referenceDate.getTime()) / (1000 * 60 * 60 * 24)));

  // --- ALGORITHMIC CREDIT LIMITS (THE KHATA SCORE ENGINE) ---
  let trustScore = 70; // Baseline starting score
  let algorithmicCreditLimit = baseCreditLimit;
  let isNfcLocked = false;
  let nfcLockReason = null;

  if (paymentEntries.length > 0) {
    const paymentCount = paymentEntries.length;
    if (daysSinceLastPayment <= 7) {
      // Prompt settlement within 7 days: Reward with gold tier and +50% limit scale
      trustScore = Math.min(100, 80 + Math.min(20, paymentCount * 4));
      algorithmicCreditLimit = Number((baseCreditLimit * 1.5).toFixed(3)); // 50 -> 75 BHD
    } else if (daysSinceLastPayment <= 14) {
      trustScore = 75;
      algorithmicCreditLimit = baseCreditLimit;
    } else {
      // Overdue (> 14 days): Shrink limit and freeze NFC checkout card at Sunmi POS
      const overdueDays = daysSinceLastPayment - 14;
      trustScore = Math.max(10, 60 - overdueDays * 3);
      algorithmicCreditLimit = Number((Math.min(baseCreditLimit * 0.5, currentBalance)).toFixed(3));
      isNfcLocked = true;
      nfcLockReason = `Overdue Khata Debt (${daysSinceLastPayment} days). Card temporarily frozen until settled via BenefitPay.`;
    }
  } else if (currentBalance > 0 && daysSinceLastPayment > 14) {
    trustScore = 35;
    isNfcLocked = true;
    nfcLockReason = `First grocery debt unpaid for ${daysSinceLastPayment} days. Card temporarily frozen.`;
  }

  const effectiveCreditLimit = algorithmicCreditLimit;

  const enrichedCustomerMesses = [];
  for (const m of customerMesses) {
    let gTotal = 0;
    let mCount = 1;
    try {
      const gTot = await db.execute({
        sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) as total, COUNT(DISTINCT customerId) as count FROM KhataLedger WHERE mess_id = ?`,
        args: [m.id]
      });
      if (gTot.rows && gTot.rows.length > 0) {
        gTotal = Number(gTot.rows[0].total || 0);
        mCount = Number(gTot.rows[0].count || 1);
      }
      const mmCnt = await db.execute({
        sql: `SELECT COUNT(DISTINCT customer_id) as cnt FROM MessMember WHERE mess_id = ? AND is_active = 1`,
        args: [m.id]
      });
      if (Number(mmCnt.rows?.[0]?.cnt || 0) > 0) {
        mCount = Number(mmCnt.rows[0].cnt);
      }
    } catch { }
    const mShare = customerLedger
      .filter(e => e.mess_id === m.id)
      .reduce((sum, e) => sum + (Number(e.amount) || 0), 0);
    enrichedCustomerMesses.push({
      id: m.id,
      name: m.group_name,
      group_name: m.group_name,
      groupTotal: Number(gTotal.toFixed(3)) || 0,
      totalBalance: Number(gTotal.toFixed(3)) || 0,
      memberCount: mCount,
      memberShare: Number(mShare.toFixed(3)) || 0,
      myShare: Number(mShare.toFixed(3)) || 0
    });
  }

  let messGroupTotal = Number(messSum.toFixed(3));
  let messMemberCount = 1;
  const targetMessId = enrichedCustomerMesses[0]?.id || null;
  if (enrichedCustomerMesses.length > 0) {
    messGroupTotal = enrichedCustomerMesses[0].groupTotal;
    messMemberCount = enrichedCustomerMesses[0].memberCount;
  }

  const faceDepositAmount = Number(customer.card_deposit_amount || 3.0);
  const pureGroceryBal = Number(currentBalance.toFixed(3));
  const enrichedCustomerLedger = customerLedger.map((entry) => {
    const isDepositEntry = entry.subledger_type === 'DEPOSIT' || 
                           entry.subledger_type === 'DEPOSIT_DEFERRED' || 
                           entry.type === 'CARD_DEPOSIT' || 
                           entry.type === 'CARD_REFUND' || 
                           entry.type === 'CARD_DEPOSIT_REFUND' || 
                           entry.type === 'DEPOSIT_DEFERRED' ||
                           (entry.reference && entry.reference.toLowerCase().includes('card security deposit'));
    if (isDepositEntry) {
      return {
        ...entry,
        amount: faceDepositAmount,
        displayAmount: faceDepositAmount,
        depositAmount: faceDepositAmount,
        running_balance: pureGroceryBal,
        runningBalance: pureGroceryBal,
        raw_amount: Number(entry.amount || 0)
      };
    }
    return entry;
  });

  let fifoAging = { current: 0, warning: 0, delinquent: 0, total: 0 };
  let oldestUnpaidDate = null;
  let maxDebtAgeDays = 0;
  let fifoAgingRisk = currentBalance <= 0 ? 'CLEARED' : (daysSinceLastPayment > 45 ? 'CRITICAL' : (daysSinceLastPayment > 30 ? 'WARNING' : 'HEALTHY'));
  try {
    const fifo = await FifoEngine.computeCustomerFifo(actualCustomerId, { onlyOpen: true });
    if (fifo) {
      fifoAging = fifo.aging;
      oldestUnpaidDate = fifo.oldestUnpaidDate;
      maxDebtAgeDays = fifo.maxDebtAgeDays;
      fifoAgingRisk = fifo.agingRisk;
    }
  } catch (_) {}

  return {
    ...safeCustomer,
    ...cardMeta,
    messes: enrichedCustomerMesses,
    mess_ids: enrichedCustomerMesses.map(m => m.id),
    hasMessGroup: customerMesses.length > 0,
    isDual: customerMesses.length > 0,
    isMultiMess: customerMesses.length > 1,
    messName,
    mess_name: messName,
    mess_id: targetMessId || null,
    messGroupTotal: Number(messGroupTotal.toFixed(3)),
    mess_group_total: Number(messGroupTotal.toFixed(3)),
    messTotal: Number(messGroupTotal.toFixed(3)),
    mess_total: Number(messGroupTotal.toFixed(3)),
    messMemberCount,
    is_active: isAct ? 1 : 0,
    isActive: isAct,
    is_frozen: isCustFrozen ? 1 : 0,
    isFrozen: isCustFrozen,
    freezeReason: customer.freeze_reason || null,
    frozenAt: customer.frozen_at || null,
    currentBalance: Number((Math.max(0, personalSum) + Math.max(0, messSum)).toFixed(3)),
    balance: Number((Math.max(0, personalSum) + Math.max(0, messSum)).toFixed(3)),
    groceryBalance: Number(groceryBalance.toFixed(3)) || 0,
    grocery_balance: Number(groceryBalance.toFixed(3)) || 0,
    personalBalance: Math.max(0, Number(personalSum.toFixed(3))),
    advanceCredit: personalSum < 0 ? Math.abs(Number(personalSum.toFixed(3))) : 0.0,
    advanceStoreCredit: personalSum < 0 ? Math.abs(Number(personalSum.toFixed(3))) : 0.0,
    messShare: Number(messSum.toFixed(3)) || 0,
    card_deposit_amount: Number(customer.card_deposit_amount || 0),
    depositAmount: Number(customer.card_deposit_amount || 0),
    card_deposit_status: customer.card_deposit_status || 'NONE',
    depositStatus: customer.card_deposit_status || 'NONE',
    depositInCredit: (customer.card_deposit_status === 'IN_CREDIT' || customer.card_deposit_status === 'DEFERRED_CREDIT' || customer.card_deposit_status === 'DEFERRED_PAYDAY') ? Number(customer.card_deposit_amount || 0) : 0,
    creditLimit: Number(effectiveCreditLimit.toFixed(3)),
    baseCreditLimit: Number(baseCreditLimit.toFixed(3)),
    trustScore,
    trustTier: trustScore >= 85 ? 'GOLD' : (trustScore >= 65 ? 'SILVER' : 'HIGH_RISK'),
    isNfcLocked,
    nfcLockReason,
    isOverLimit: currentBalance > effectiveCreditLimit,
    isStale: currentBalance > 0 && daysSinceLastPayment > 45,
    daysSinceLastPayment,
    lastPaymentDate,
    lastPaymentAmount,
    agingRisk: fifoAgingRisk,
    aging: fifoAging,
    maxDebtAgeDays,
    oldestUnpaidDate,
    ledger: enrichedCustomerLedger,
  };
};


// Helper to fetch Mess Group details with members, running balances, spending shares, and mess ledger
const fetchMessGroupDetails = async (messId, options = {}) => {
  if (!messId) return null;
  const { customerMap: preloadedCustomerMap = null, includeLedger = true } = options;
  let group = null;
  let memberRows = [];

  try {
    const gRes = await db.execute({
      sql: `SELECT id, group_name FROM MessGroup WHERE (id = ? OR group_name = ?) AND id NOT IN (SELECT id FROM DisbandedMessGroup) LIMIT 1`,
      args: [messId, messId]
    });
    group = gRes.rows[0] || null;
    if (group) {
      const mRes = await db.execute({
        sql: `SELECT DISTINCT c.id, c.name, c.phone, c.cpr, c.cardUid, c.nfcCardId, c.batchNo,
                              COALESCE(mm.role, 'MEMBER') as role,
                              COALESCE(mm.is_active, 1) as is_active
              FROM Customer c
              JOIN MessMember mm ON c.id = mm.customer_id
              WHERE mm.mess_id = ? AND mm.is_active = 1
              UNION
              SELECT c.id, c.name, c.phone, c.cpr, c.cardUid, c.nfcCardId, c.batchNo,
                     'MEMBER' as role, 1 as is_active
              FROM Customer c
              WHERE c.mess_id = ? AND NOT EXISTS (SELECT 1 FROM MessMember WHERE mess_id = ?)`,
        args: [group.id, group.id, group.id]
      });
      memberRows = mRes.rows || [];
    }
  } catch { }

  if (!group) return null;

  // 1. Fetch group's actual communal mess balance strictly from KhataLedger where mess_id = group.id
  let messTotalBalance = 0.0;
  try {
    const balRes = await db.execute({
      sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) as totalBalance FROM KhataLedger WHERE mess_id = ?`,
      args: [group.id]
    });
    messTotalBalance = Number(balRes.rows?.[0]?.totalBalance ?? 0);
  } catch (e) {
    console.warn('Error fetching mess total balance:', e?.message);
  }

  // 2. Fetch individual members' shares in this specific mess group
  const memberMessBalances = new Map();
  try {
    const memberBalRes = await db.execute({
      sql: `SELECT customerId, ROUND(COALESCE(SUM(amount), 0), 3) as balance 
            FROM KhataLedger 
            WHERE mess_id = ? 
            GROUP BY customerId`,
      args: [group.id]
    });
    for (const row of (memberBalRes.rows || [])) {
      memberMessBalances.set(row.customerId, Number(row.balance ?? 0));
    }
  } catch (e) {
    console.warn('Error fetching member mess balances:', e?.message);
  }

  let customerMap = preloadedCustomerMap;
  if (!customerMap) {
    const allCustomers = await getAllCustomersWithBalances();
    customerMap = new Map(allCustomers.map(c => [c.id, c]));
  }

  const memberCount = Math.max(1, memberRows.length);
  const equalSplitShare = Number((messTotalBalance / memberCount).toFixed(3));

  const members = memberRows.map(m => {
    const matched = customerMap.get(m.id);
    const messShare = memberMessBalances.get(m.id) ?? 0.0;
    const personalTotal = matched ? matched.currentBalance : 0.0;
    const purePersonal = matched ? matched.personalBalance : Number((personalTotal - messShare).toFixed(3));
    return {
      id: m.id,
      name: m.name,
      phone: m.phone,
      cpr: m.cpr,
      cardUid: m.cardUid || m.nfcCardId || matched?.cardUid || null,
      batchNo: m.batchNo,
      currentBalance: Number(messShare.toFixed(3)), // Mess group share debt
      balance: Number(messShare.toFixed(3)),        // Mess group share debt
      messShare: Number(messShare.toFixed(3)),
      personalBalance: purePersonal,
      consolidatedBalance: personalTotal,
      equalSplitShare,
      spendPercentage: messTotalBalance > 0 ? Number(((messShare / messTotalBalance) * 100).toFixed(1)) : 0
    };
  });

  // 3. Fetch mess group collective ledger strictly for this mess_id (skip when lite/summary mode requested)
  let messLedger = [];
  if (includeLedger) {
    try {
      const res = await db.execute({
        sql: `SELECT * FROM KhataLedger WHERE mess_id = ? ORDER BY datetime(COALESCE(created_at, timestamp, '1970-01-01')) ASC`,
        args: [group.id]
      });
      const groupEntries = res.rows || [];
      const isEntryVoided = await buildVoidedEntryMatcher(db, groupEntries);
      const memberNameMap = new Map(members.map(m => [m.id, m.name]));

      let messRunningBalance = 0;
      const parsedEntries = groupEntries.map(entry => {
        const numAmount = Number(entry.amount || 0);
        const isVoided = isEntryVoided(entry);
        if (!isVoided) {
          messRunningBalance += numAmount;
        }
        const isPayment = numAmount < 0;
        const txType = isVoided ? 'VOIDED' : (entry.type === 'WRITE_OFF' ? 'WRITE_OFF' : (isPayment || entry.type === 'PAYMENT' ? 'PAYMENT' : 'CHARGE'));
        const d = new Date(entry.created_at || entry.timestamp || entry.createdAt || Date.now());
        const ref = entry.reference || (txType === 'CHARGE' ? 'Mess Grocery Purchase' : 'Mess Payment');

        // Extract Shopper Name from reference if available e.g. "(Shopper: Ali)"
        let shopper = memberNameMap.get(entry.customerId) || 'Member';
        const shopperMatch = ref.match(/\(Shopper:\s*([^)]+)\)/i);
        if (shopperMatch && shopperMatch[1]) {
          shopper = shopperMatch[1].trim();
        }

        // Extract Invoice Number from reference if available e.g. "INV-..."
        let inv = null;
        const invMatch = ref.match(/(INV-[A-Za-z0-9_-]+)/i);
        if (invMatch && invMatch[1]) {
          inv = invMatch[1].trim();
        }

        return {
          id: entry.id,
          customerId: entry.customerId,
          memberName: memberNameMap.get(entry.customerId) || 'Member',
          shopperName: shopper,
          invoiceNo: inv,
          reference: ref,
          amount: Math.abs(numAmount),
          raw_amount: numAmount,
          type: txType,
          status: isVoided ? 'VOIDED' : (entry.status || 'COMPLETED'),
          is_voided: isVoided,
          isVoided: isVoided,
          running_balance: Number(messRunningBalance.toFixed(3)),
          runningBalance: Number(messRunningBalance.toFixed(3)),
          mess_id: group.id,
          messName: group.group_name,
          walletName: group.group_name,
          group_total: entry.group_total ? Number(entry.group_total) : null,
          member_count: entry.member_count ? Number(entry.member_count) : null,
          sale_id: entry.sale_id || null,
          timestamp: d.toISOString(),
          created_at: d.toISOString(),
          formattedDate: d.toLocaleDateString('en-GB'),
          formattedTime: d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        };
      });

      messLedger = parsedEntries.reverse();
    } catch (err) {
      console.warn('Could not fetch mess ledger:', err?.message);
    }
  }

  let assignedCard = null;
  try {
    const cRes = await db.execute({
      sql: `SELECT tag_id FROM NfcCard WHERE mess_id = ? LIMIT 1`,
      args: [group.id]
    });
    if (cRes.rows && cRes.rows.length > 0) assignedCard = cRes.rows[0].tag_id;
  } catch { }

  return {
    id: group.id,
    group_name: group.group_name,
    name: group.group_name,
    memberCount: members.length,
    totalBalance: Number(messTotalBalance.toFixed(3)),
    balance: Number(messTotalBalance.toFixed(3)),
    equalSplitShare,
    members,
    messLedger,
    assignedCard,
    cardTag: assignedCard
  };
};

// Helper to synchronize a customer's memberships across multiple Mess/Camp accounts
const syncCustomerMessMemberships = async (customerId, messIds, primaryMessId = null) => {
  if (!customerId) return;
  let ids = [];
  if (Array.isArray(messIds)) {
    ids = messIds.map(m => (typeof m === 'object' && m !== null ? m.id : m)).filter(Boolean);
  } else if (messIds && typeof messIds === 'string') {
    ids = [messIds];
  } else if (primaryMessId) {
    ids = [primaryMessId];
  }
  ids = [...new Set(ids.map(s => String(s).trim()).filter(Boolean))];

  const primary = ids.length > 0 ? ids[0] : (primaryMessId || null);

  // 1. Maintain backward compatibility in Customer.mess_id
  try {
    await db.execute({
      sql: 'UPDATE Customer SET mess_id = ?, updatedAt = datetime(\'now\') WHERE id = ?',
      args: [primary, customerId]
    });
  } catch (e) {
    console.warn('Customer mess_id sync notice:', e?.message);
  }

  // 2. Synchronize MessMember junction table with LWW soft-deactivation & durable outbox
  let outboxEventId = null;
  const updatedAtMs = Date.now();
  try {
    await db.execute({
      sql: 'UPDATE MessMember SET is_active = 0, updated_at_ms = ? WHERE customer_id = ?',
      args: [updatedAtMs, customerId]
    });

    const nowIso = getRegionalIsoString();
    for (const mId of ids) {
      const memberId = `mm_${crypto.randomUUID ? crypto.randomUUID().substring(0, 8) : Math.random().toString(36).substring(2, 10)}`;
      await db.execute({
        sql: `INSERT INTO MessMember (id, tenantId, mess_id, customer_id, role, is_active, joined_at, updated_at_ms)
              VALUES (?, 'tenant_askar_01', ?, ?, 'MEMBER', 1, ?, ?)
              ON CONFLICT(mess_id, customer_id) DO UPDATE SET
                is_active = 1,
                updated_at_ms = excluded.updated_at_ms`,
        args: [memberId, mId, customerId, nowIso, updatedAtMs]
      });
    }

    outboxEventId = await recordOutboxEvent(db, 'MESS_MEMBERS_SYNC', customerId, {
      customerId,
      messIds: ids,
      primaryMessId: primary,
      updatedAtMs
    }).catch(() => null);

    const synced = await mirrorCustomerMessMembershipsToCloud(customerId, ids, primary, updatedAtMs).catch(() => false);
    if (synced && outboxEventId) {
      await db.execute({
        sql: `UPDATE OutboxEvent SET status = 'PROCESSED', processedAt = datetime('now') WHERE id = ?`,
        args: [outboxEventId]
      }).catch(() => {});
    }
  } catch (err) {
    console.error('syncCustomerMessMemberships error:', err?.message);
  }
  return { ids, primary };
};

export { getAllCustomersWithBalances, getCustomerWithBalanceById, loadKhataConfig, saveKhataConfig, fetchMessGroupDetails, syncCustomerMessMemberships, syncPersonalNfcCardRegistry };

export default async function khataRoutes(fastify, options) {
  // --- Core Khata Ledger & Customer Management Routes ---

  // High-Performance SQLite Aggregate Route: Zero-blocking Customer Balances
  fastify.get('/api/khata/customers', async (request, reply) => {
    try {
      // Whitelisted columns with mess group name join + NfcCard resolution
      const sql = `
        SELECT c.id, c.tenantId, c.name, c.phone, c.credit_limit, c.is_active, 
               c.cardUid, c.nfcCardId, c.nfc_card_id, c.mess_id, mg.group_name AS messName, mg.group_name AS mess_name,
               COALESCE(SUM(l.amount), 0) AS currentBalance
        FROM Customer c 
        LEFT JOIN MessGroup mg ON c.mess_id = mg.id
        LEFT JOIN KhataLedger l ON c.id = l.customerId
        GROUP BY c.id
      `;
      const [result, nfcCardMap] = await Promise.all([db.execute(sql), fetchNfcCardMap()]);
      const customers = (result.rows || []).map((row) => ({
        ...row,
        ...resolveCustomerCardMeta(row, nfcCardMap.get(row.id) || [])
      }));
      return reply.send({ success: true, customers });
    } catch (err) {
      request.log.error(err, 'Failed to fetch khata customers');
      return reply.code(500).send({ error: 'Database error' });
    }
  });

  // Route 1: /khata/ledger (Highest debt / aging risk sorting endpoint)
  fastify.get('/khata/ledger', async (request) => {
    const { sort = 'highest', onlyDebtors, minBalance } = request.query || {};
    let list = await getAllCustomersWithBalances(false, sort);

    if (onlyDebtors === 'true' || minBalance) {
      const min = parseFloat(minBalance) || 0;
      list = list.filter((c) => c.currentBalance > min);
    }

    const totalMarketCredit = list.reduce((sum, c) => sum + c.currentBalance, 0);
    const activeDebtors = list.filter((c) => c.currentBalance > 0);
    const staleCustomers = list.filter((c) => c.isStale);
    const staleDebtTotal = staleCustomers.reduce((sum, c) => sum + c.currentBalance, 0);
    const overLimitCustomers = list.filter((c) => c.isOverLimit);

    return {
      success: true,
      sort,
      totalCount: list.length,
      debtorCount: activeDebtors.length,
      totalMarketCredit: Number(totalMarketCredit.toFixed(3)),
      staleDebtTotal: Number(staleDebtTotal.toFixed(3)),
      staleDebtCount: staleCustomers.length,
      overLimitCount: overLimitCustomers.length,
      customers: list,
    };
  });

  // Route 2: /api/khata/ledger (Alias)
  fastify.get('/api/khata/ledger', async (request) => {
    const { sort = 'highest', onlyDebtors, minBalance } = request.query || {};
    let list = await getAllCustomersWithBalances(false, sort);

    if (onlyDebtors === 'true' || minBalance) {
      const min = parseFloat(minBalance) || 0;
      list = list.filter((c) => c.currentBalance > min);
    }

    const totalMarketCredit = list.reduce((sum, c) => sum + c.currentBalance, 0);
    const activeDebtors = list.filter((c) => c.currentBalance > 0);
    const staleCustomers = list.filter((c) => c.isStale);
    const staleDebtTotal = staleCustomers.reduce((sum, c) => sum + c.currentBalance, 0);
    const overLimitCustomers = list.filter((c) => c.isOverLimit);

    return {
      success: true,
      sort,
      totalCount: list.length,
      debtorCount: activeDebtors.length,
      totalMarketCredit: Number(totalMarketCredit.toFixed(3)),
      staleDebtTotal: Number(staleDebtTotal.toFixed(3)),
      staleDebtCount: staleCustomers.length,
      overLimitCount: overLimitCustomers.length,
      customers: list,
    };
  });

  // Route: /api/khata/journal (Unified Master Khata Activity Journal: All Credit Sales & Payments In)
  fastify.get('/api/khata/journal', async (request, reply) => {
    try {
      const {
        type = 'ALL',
        startDate,
        endDate,
        period = 'day',
        search = '',
        limit = 100,
        offset = 0,
        includeVoids = false
      } = request.query || {};

      const numLimit = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 500);
      const numOffset = Math.max(parseInt(offset, 10) || 0, 0);

      const { startIso, endIso, startDateStr, endDateStr } = getRegionalPeriodRange(period, startDate, endDate);

      const whereClauses = [
        "((kl.timestamp BETWEEN ? AND ?) OR (datetime(kl.timestamp) BETWEEN datetime(?) AND datetime(?)))"
      ];
      const baseArgs = [startIso, endIso, startIso, endIso];

      const showVoids = String(includeVoids) === 'true' || String(includeVoids) === '1';
      if (!showVoids) {
        whereClauses.push("COALESCE(kl.type, '') NOT IN ('VOIDED', 'VOID_REVERSAL', 'VOID')");
        whereClauses.push("(COALESCE(kl.reference, '') NOT LIKE 'VOID Reversal%' AND COALESCE(kl.reference, '') NOT LIKE 'VOIDED-%' AND COALESCE(kl.reference, '') NOT LIKE 'VOID-%' AND COALESCE(kl.reference, '') NOT LIKE 'Mess Equal Split Rebalance%')");
        whereClauses.push("NOT (kl.sale_id IS NOT NULL AND EXISTS (SELECT 1 FROM Sale s WHERE s.id = kl.sale_id AND UPPER(COALESCE(s.status, '')) = 'VOIDED'))");
      }

      // Type filter
      const upperType = String(type || 'ALL').toUpperCase();
      if (upperType === 'PAYMENT' || upperType === 'PAYMENT_IN') {
        whereClauses.push("(kl.type IN ('PAYMENT', 'PAYMENT_IN') OR kl.amount < 0)");
      } else if (upperType === 'SALE' || upperType === 'CREDIT') {
        whereClauses.push("(kl.type IN ('SALE', 'CHARGE') OR (kl.amount > 0 AND kl.type NOT IN ('CARD_DEPOSIT', 'DEPOSIT', 'OPENING_BALANCE')))");
      } else if (upperType === 'DEPOSIT') {
        whereClauses.push("(kl.type = 'CARD_DEPOSIT' OR kl.reference LIKE '%Deposit%')");
      }

      // Search filter
      const searchArgs = [];
      const cleanSearch = String(search || '').trim();
      if (cleanSearch) {
        whereClauses.push("(c.name LIKE ? OR c.phone LIKE ? OR c.cpr LIKE ? OR kl.reference LIKE ? OR kl.id LIKE ? OR mg.group_name LIKE ?)");
        const pattern = `%${cleanSearch}%`;
        searchArgs.push(pattern, pattern, pattern, pattern, pattern, pattern);
      }

      const fullWhere = whereClauses.join(' AND ');

      // 1. Fetch Summary Stats for the date range (always exclude voided & reversal pairs from active totals)
      const activeNonVoidPredicate = "(COALESCE(kl.type, '') NOT IN ('CARD_DEPOSIT', 'DEPOSIT', 'OPENING_BALANCE', 'VOIDED', 'VOID_REVERSAL', 'VOID') AND COALESCE(kl.reference, '') NOT LIKE 'VOIDED-%' AND COALESCE(kl.reference, '') NOT LIKE 'VOID-%' AND COALESCE(kl.reference, '') NOT LIKE 'VOID Reversal%' AND NOT (kl.sale_id IS NOT NULL AND EXISTS (SELECT 1 FROM Sale s WHERE s.id = kl.sale_id AND UPPER(COALESCE(s.status, '')) = 'VOIDED')))";
      const summarySql = `
        SELECT 
          ROUND(COALESCE(SUM(CASE WHEN ${activeNonVoidPredicate} AND (kl.type IN ('SALE', 'CHARGE') OR kl.amount > 0) THEN kl.amount ELSE 0 END), 0), 3) AS totalCreditIssued,
          COUNT(CASE WHEN ${activeNonVoidPredicate} AND (kl.type IN ('SALE', 'CHARGE') OR kl.amount > 0) THEN 1 END) AS creditCount,
          ROUND(COALESCE(SUM(CASE WHEN ${activeNonVoidPredicate} AND (kl.type IN ('PAYMENT', 'PAYMENT_IN') OR kl.amount < 0) THEN ABS(kl.amount) ELSE 0 END), 0), 3) AS totalPaymentsCollected,
          COUNT(CASE WHEN ${activeNonVoidPredicate} AND (kl.type IN ('PAYMENT', 'PAYMENT_IN') OR kl.amount < 0) THEN 1 END) AS paymentCount,
          ROUND(COALESCE(SUM(CASE WHEN kl.type = 'CARD_DEPOSIT' THEN kl.amount ELSE 0 END), 0), 3) AS totalDeposits,
          COUNT(CASE WHEN kl.type = 'CARD_DEPOSIT' THEN 1 END) AS depositCount,
          COUNT(DISTINCT kl.customerId) AS uniquePartiesCount,
          COUNT(kl.id) AS totalEntries
        FROM KhataLedger kl
        LEFT JOIN Customer c ON kl.customerId = c.id
        LEFT JOIN MessGroup mg ON kl.mess_id = mg.id
        WHERE ${fullWhere}
      `;

      const summaryRes = await db.execute({
        sql: summarySql,
        args: [...baseArgs, ...searchArgs]
      });

      const rawSummary = summaryRes.rows?.[0] || {};
      const totalCredit = Number(rawSummary.totalCreditIssued || 0);
      const totalPayments = Number(rawSummary.totalPaymentsCollected || 0);
      const netKhataFlow = Number((totalPayments - totalCredit).toFixed(3));
      const recoveryRate = totalCredit > 0 ? Number(((totalPayments / totalCredit) * 100).toFixed(1)) : 100.0;

      // 2. Fetch Paginated Transactions List
      const txSql = `
        SELECT 
          kl.id,
          kl.customerId,
          kl.type,
          kl.amount,
          kl.reference,
          kl.running_balance,
          kl.timestamp,
          kl.created_at,
          kl.sale_id,
          kl.mess_id,
          kl.group_total,
          kl.member_count,
          kl.subledger_type,
          c.name AS customerName,
          c.phone AS customerPhone,
          c.cpr AS customerCpr,
          mg.group_name AS messGroupName
        FROM KhataLedger kl
        LEFT JOIN Customer c ON kl.customerId = c.id
        LEFT JOIN MessGroup mg ON kl.mess_id = mg.id
        WHERE ${fullWhere}
        ORDER BY kl.timestamp DESC
        LIMIT ? OFFSET ?
      `;

      const txRes = await db.execute({
        sql: txSql,
        args: [...baseArgs, ...searchArgs, numLimit, numOffset]
      });

      const isJournalRowVoided = await buildVoidedEntryMatcher(db, txRes.rows || []);
      const transactions = (txRes.rows || []).map((row) => {
        const isVoided = isJournalRowVoided(row);
        const isPayment = row.type === 'PAYMENT' || row.type === 'PAYMENT_IN' || row.amount < 0;
        const isDeposit = row.type === 'CARD_DEPOSIT' || (row.reference && row.reference.includes('Deposit'));
        const direction = isPayment ? 'IN' : 'OUT';
        const displayType = isVoided ? 'VOIDED' : (isDeposit ? 'CARD_DEPOSIT' : (isPayment ? 'PAYMENT_IN' : 'CREDIT_SALE'));

        return {
          id: row.id,
          customerId: row.customerId,
          customerName: row.customerName || 'Walk-in / Unknown',
          customerPhone: row.customerPhone,
          customerCpr: row.customerCpr,
          messGroupName: row.messGroupName,
          type: displayType,
          rawType: row.type,
          isVoided,
          status: isVoided ? 'VOIDED' : 'COMPLETED',
          direction,
          amount: Math.abs(Number(row.amount || 0)),
          signedAmount: Number(row.amount || 0),
          reference: row.reference || (isPayment ? 'Cash Settlement' : 'Khata Credit Sale'),
          runningBalance: row.running_balance != null ? Number(row.running_balance) : null,
          saleId: row.sale_id,
          messId: row.mess_id,
          timestamp: row.timestamp || row.created_at,
          subledgerType: row.subledger_type || 'PERSONAL'
        };
      });

      return reply.send({
        success: true,
        period: {
          requested: period,
          startIso,
          endIso,
          startDate: startDateStr,
          endDate: endDateStr
        },
        summary: {
          totalCreditIssued: totalCredit,
          creditCount: Number(rawSummary.creditCount || 0),
          totalPaymentsCollected: totalPayments,
          paymentCount: Number(rawSummary.paymentCount || 0),
          totalDeposits: Number(rawSummary.totalDeposits || 0),
          depositCount: Number(rawSummary.depositCount || 0),
          netKhataFlow,
          recoveryRate,
          uniquePartiesCount: Number(rawSummary.uniquePartiesCount || 0),
          totalEntries: Number(rawSummary.totalEntries || 0)
        },
        pagination: {
          limit: numLimit,
          offset: numOffset,
          count: transactions.length,
          total: Number(rawSummary.totalEntries || 0)
        },
        transactions
      });
    } catch (err) {
      request.log.error(err, 'Failed to fetch Khata Journal');
      return reply.status(500).send({ success: false, error: 'Database error', details: err.message });
    }
  });

  // List all customers with real-time balance computed from append-only ledger
  fastify.get('/api/customers', async (request) => {
    const includeArchived = request.query && (request.query.includeArchived === 'true' || request.query.all === 'true');
    const sort = request.query?.sort || 'highest';
    return await getAllCustomersWithBalances(includeArchived, sort);
  });

  fastify.get('/api/customers/:id', async (request, reply) => {
    const { id } = request.params;
    const cust = await getCustomerWithBalanceById(id);
    if (!cust) return reply.code(404).send({ success: false, error: 'Customer not found' });
    return cust;
  });

  // Customer Khata Running Balance Ledger Statement
  const handleGetCustomerStatement = async (request, reply) => {
    try {
      const { id: rawId } = request.params;
      let cleanId = String(rawId || '').trim();
      if (cleanId.toLowerCase().includes('/tab/')) {
        const match = cleanId.match(/\/tab\/([^\/\?\#]+)/i);
        cleanId = match ? match[1].trim() : cleanId.split(/\/tab\//i)[1].split(/[\/?#]/)[0].trim();
      } else if (cleanId.toUpperCase().startsWith('KHATA:')) {
        cleanId = cleanId.slice(6).trim();
      } else if (cleanId.toUpperCase().startsWith('CUST-')) {
        cleanId = cleanId.slice(5).trim();
      } else if (cleanId.toUpperCase().startsWith('AKC-')) {
        cleanId = cleanId.slice(4).trim();
      }
      cleanId = cleanId.replace(/^#+|#+$/g, '');

      // 1. Direct Primary Key Lookup
      let customer = await db.orm.Customer.where({ id: cleanId }).all().first();

      // 2. Fallback Lookup by cardUid, nfcCardId, phone, or cpr
      if (!customer) {
        try {
          const custRes = await db.execute({
            sql: `SELECT * FROM Customer 
                  WHERE cardUid = ? 
                     OR nfcCardId = ? 
                     OR phone = ? 
                     OR phone = ? 
                     OR cpr = ? 
                     OR id = ? 
                  LIMIT 1`,
            args: [cleanId, cleanId, cleanId, cleanId.replace(/^(\+973|00973|973)/, ''), cleanId, cleanId]
          });
          if (custRes.rows && custRes.rows[0]) {
            customer = custRes.rows[0];
          }
        } catch (e) {
          console.warn('Customer multi-identifier statement lookup warning:', e?.message);
        }
      }

      // 3. Fallback Lookup in NfcCard table
      if (!customer) {
        try {
          const nfcRes = await db.execute({
            sql: `SELECT customer_id, customerId FROM NfcCard WHERE card_uid = ? OR cardUid = ? LIMIT 1`,
            args: [cleanId, cleanId]
          });
          if (nfcRes.rows && nfcRes.rows[0]) {
            const mappedCustId = nfcRes.rows[0].customer_id || nfcRes.rows[0].customerId;
            if (mappedCustId) {
              customer = await db.orm.Customer.where({ id: mappedCustId }).all().first();
            }
          }
        } catch (e) { }
      }

      let id = customer ? customer.id : cleanId;
      let messGroup = null;
      let isMessGroupStatement = false;

      // 4. Check if the ID belongs to a Mess Group directly (e.g. mess_... or group ID)
      if (!customer) {
        try {
          const mgCheck = await db.execute({
            sql: `SELECT id, group_name FROM MessGroup WHERE id = ? OR group_name = ? LIMIT 1`,
            args: [cleanId, cleanId]
          });
          if (mgCheck.rows && mgCheck.rows[0]) {
            const group = mgCheck.rows[0];
            messGroup = await fetchMessGroupDetails(group.id);
            if (messGroup) {
              isMessGroupStatement = true;
              customer = {
                id: group.id,
                name: group.group_name,
                phone: `${messGroup.memberCount} Members`,
                cpr: 'MESS GROUP ACCOUNT',
                batchNo: 'MESS',
                mess_id: group.id,
                messName: group.group_name,
                mess_name: group.group_name,
                isMessGroup: true,
                creditLimit: 500.0,
                currentBalance: messGroup.totalBalance,
                balance: messGroup.totalBalance,
                description: `Shared Mess / Camp Account: ${group.group_name}`
              };
              id = group.id;
            }
          }
        } catch (err) {
          console.warn('Error checking mess group statement:', err?.message);
        }
      }

      if (!customer) {
        return reply.status(404).send({ success: false, error: 'Customer or Mess Group not found' });
      }

      // Customer Statement Identity & PIN Verification Gate
      if (!isMessGroupStatement && customer) {
        const storedPin = String(customer.khataPin || customer.khata_pin || customer.pin || '').trim();
        if (storedPin) {
          const auth = await isManagerAuthorized(request);
          const isPosTerminal = request.headers['x-pos-client'] === 'store-pos' || request.headers['x-pos-client'] === 'pim-admin' || request.query?.pos === 'true';
          const khataToken = request.headers['x-khata-token'] ||
            (request.headers['authorization']?.startsWith('Bearer ') ? request.headers['authorization'].slice(7) : null) ||
            request.query?.token;
          const isTokenValid = khataToken && verifyKhataDeviceToken(khataToken, id, storedPin)
            ? !(await isTokenRevokedLocal(getPairingDb(), id, khataToken))
            : false;

          if (!auth.authorized && !isPosTerminal && !isTokenValid) {
            return reply.code(401).send({
              success: false,
              error: 'Customer PIN authentication required to access ledger statement.',
              requiresPin: true,
              customerId: customer.id,
              customerName: customer.name
            });
          }
        }
      }

      // Direct Mess Group Statement response
      if (isMessGroupStatement && messGroup) {
        const statement = messGroup.messLedger || [];
        return {
          success: true,
          isMessStatement: true,
          isMessGroup: true,
          customer,
          currentBalance: messGroup.totalBalance,
          messGroup,
          statement,
          sales: statement,
          entries: statement,
          count: statement.length
        };
      }

      // Fetch all mess groups this customer belongs to
      let customerMesses = [];
      try {
        const mmRes = await db.execute({
          sql: `SELECT DISTINCT mg.id, mg.group_name 
              FROM MessMember mm 
              JOIN MessGroup mg ON mm.mess_id = mg.id 
              WHERE mm.customer_id = ? AND mm.is_active = 1
                AND mg.id NOT IN (SELECT id FROM DisbandedMessGroup)
              UNION
              SELECT mg.id, mg.group_name 
              FROM Customer c 
              JOIN MessGroup mg ON c.mess_id = mg.id 
              WHERE c.id = ? AND c.mess_id IS NOT NULL AND c.mess_id != ''
                AND mg.id NOT IN (SELECT id FROM DisbandedMessGroup)
                AND NOT EXISTS (SELECT 1 FROM MessMember WHERE customer_id = c.id)`,
          args: [id, id]
        });
        customerMesses = mmRes.rows || [];
      } catch (e) {
        console.warn('Error fetching customer messes in statement:', e.message);
      }

      const detailedMesses = [];
      for (const m of customerMesses) {
        try {
          const details = await fetchMessGroupDetails(m.id);
          if (details) detailedMesses.push(details);
        } catch (err) {
          console.warn(`Error fetching mess details for ${m.id}:`, err.message);
        }
      }

      const targetMessId = request.query?.mess_id || request.query?.messId;
      if (targetMessId) {
        messGroup = detailedMesses.find(dm => dm.id === targetMessId) || null;
        if (!messGroup) {
          try {
            messGroup = await fetchMessGroupDetails(targetMessId);
            if (messGroup) detailedMesses.push(messGroup);
          } catch { }
        }
      }
      if (!messGroup) {
        if (detailedMesses.length > 0) {
          messGroup = detailedMesses[0];
        } else if (customer.mess_id) {
          try {
            messGroup = await fetchMessGroupDetails(customer.mess_id);
            if (messGroup) detailedMesses.push(messGroup);
          } catch (err) {
            console.warn('Error fetching fallback messGroup in statement:', err.message);
          }
        }
      }

      // Fetch all ledger entries
      let history = [];
      try {
        history = await db.orm.KhataLedger.where({ customerId: id }).all();
      } catch {
        history = [];
      }

      // Auto-reconciliation: Ensure all credit sales for this customer exist in the ledger
      try {
        const salesRes = await db.execute({
          sql: `SELECT id, total, invoiceNo, createdAt, paymentType 
              FROM Sale 
              WHERE customerId = ? AND (paymentType = 'CREDIT' OR paymentType = 'NFC_CREDIT' OR paymentType = 'CREDIT_PERSONAL')`,
          args: [id]
        });
        const creditSales = salesRes.rows || [];
        for (const s of creditSales) {
          const exists = history.some((h) => h.reference === s.invoiceNo || h.id === s.id || h.sale_id === s.id);
          if (!exists) {
            const ledgerId = `tx_inv_${String(s.invoiceNo || s.id).replace(/[^a-zA-Z0-9_-]/g, '_')}`;
            const ts = s.createdAt ? new Date(s.createdAt).toISOString() : new Date().toISOString();
            const newLedgerItem = {
              id: ledgerId,
              customerId: id,
              amount: Number(s.total) || 0,
              type: 'CHARGE',
              reference: s.invoiceNo || `INV-${Date.now()}`,
              running_balance: 0,
              syncStatus: 'SYNCED',
              timestamp: ts,
              created_at: ts,
              tenantId: 'tenant_askar_01',
              sale_id: s.id
            };
            history.push(newLedgerItem);

            // Permanently persist to local KhataLedger and mirror to cloud
            try {
              await db.execute({
                sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, sale_id)
                    VALUES (?, 'tenant_askar_01', ?, ?, 'CHARGE', ?, 0, 'SYNCED', ?, ?, ?)
                    ON CONFLICT(id) DO NOTHING`,
                args: [ledgerId, id, newLedgerItem.amount, newLedgerItem.reference, ts, ts, s.id]
              });
              mirrorLedgerEntryToCloud(newLedgerItem).catch(() => { });
            } catch (pErr) {
              console.warn('Auto-persist recovery notice:', pErr.message);
            }
          }
        }
      } catch (err) {
        console.warn('Auto-reconciliation note:', err.message);
      }

      // Sort chronologically (oldest to newest) to accurately calculate running balance
      history.sort((a, b) => new Date(a.timestamp || a.created_at || a.createdAt || 0).getTime() - new Date(b.timestamp || b.created_at || b.createdAt || 0).getTime());
      const isEntryVoided = await buildVoidedEntryMatcher(db, history);

      // Calculate the running balance line-by-line
      let runningBalance = 0;
      const enriched = history.map((entry) => {
        const isVoided = isEntryVoided(entry);
        const isDepositEntry = entry.subledger_type === 'DEPOSIT' || 
                               entry.subledger_type === 'DEPOSIT_DEFERRED' || 
                               entry.type === 'CARD_DEPOSIT' || 
                               entry.type === 'CARD_REFUND' || 
                               entry.type === 'CARD_DEPOSIT_REFUND' || 
                               entry.type === 'DEPOSIT_DEFERRED' ||
                               (entry.reference && entry.reference.toLowerCase().includes('card security deposit'));
        const numAmount = Number(entry.amount || 0);
        // Deposit transactions and voided entries DO NOT inflate the customer's grocery debt running balance
        if (!isDepositEntry && !isVoided) {
          runningBalance += numAmount;
        }
        const isPayment = numAmount < 0;
        const isDepositInCredit = isDepositEntry && (
          entry.subledger_type === 'DEPOSIT_DEFERRED' || 
          (entry.reference && (entry.reference.includes('Due on Payday') || entry.reference.includes('Credit Tab'))) ||
          customer.card_deposit_status === 'IN_CREDIT' ||
          customer.card_deposit_status === 'DEFERRED_PAYDAY'
        );
        const txType = isVoided
          ? 'VOIDED'
          : isDepositEntry
            ? (isDepositInCredit ? 'DEPOSIT_DEFERRED' : 'CARD_DEPOSIT')
            : (entry.type === 'WRITE_OFF'
              ? 'WRITE_OFF'
              : entry.type === 'OPENING_BALANCE'
                ? 'OPENING_BALANCE'
                : (isPayment || entry.type === 'PAYMENT' ? 'PAYMENT' : 'CHARGE'));
        const d = new Date(entry.created_at || entry.timestamp || entry.createdAt || Date.now());
        const displayAmount = isDepositEntry ? Number(customer.card_deposit_amount || 3.0) : Math.abs(numAmount);
        const ref = entry.reference || (isDepositEntry ? (isDepositInCredit ? 'Physical Card Security Deposit (Due on Payday)' : 'Card Security Deposit (Held in Trust)') : (txType === 'OPENING_BALANCE' ? 'Opening Balance (Previous Physical Book)' : txType === 'CHARGE' ? (entry.id ? `INV-${entry.id.slice(0, 6)}` : 'Store Purchase') : (txType === 'WRITE_OFF' ? 'Bad Debt Write-Off' : isVoided ? 'Voided Transaction' : 'Cash Payment')));

        const matchedMess = detailedMesses.find(dm => dm.id === entry.mess_id);
        const messName = matchedMess ? matchedMess.group_name : (entry.mess_id ? 'Room Mess' : null);
        const walletName = messName || 'Personal Tab';

        // Extract Shopper Name from reference if available e.g. "(Shopper: Ali)"
        let shopper = null;
        if (ref) {
          const sMatch = ref.match(/\(Shopper:\s*([^)]+)\)/i);
          if (sMatch && sMatch[1]) shopper = sMatch[1].trim();
        }

        const isMessSplit = Boolean(
          entry.subledger_type === 'MESS_SHARE' ||
          entry.group_total ||
          entry.mess_id ||
          (ref && ref.toLowerCase().includes('mess split'))
        );
        const billTotal = entry.group_total ? Number(entry.group_total) : displayAmount;
        const splitShare = isMessSplit && entry.group_total ? displayAmount : null;

        let invNo = null;
        const invMatch = ref.match(/(INV-[A-Za-z0-9_-]+)/i);
        if (invMatch && invMatch[1]) invNo = invMatch[1].trim();
        else if (entry.sale_id || (entry.id && String(entry.id).startsWith('sale_'))) invNo = entry.sale_id || entry.id;

        return {
          ...entry,
          id: entry.id,
          customer_id: id,
          customerId: id,
          invoiceNo: invNo,
          total: billTotal,
          paymentType: txType,
          status: isVoided ? 'VOIDED' : (entry.status || 'COMPLETED'),
          is_voided: isVoided,
          isVoided: isVoided,
          createdAt: d.toISOString(),
          type: txType,
          amount: displayAmount,
          displayAmount: displayAmount,
          bill_total: Number(billTotal.toFixed(3)),
          billTotal: Number(billTotal.toFixed(3)),
          split_share: splitShare !== null ? Number(splitShare.toFixed(3)) : null,
          splitShare: splitShare !== null ? Number(splitShare.toFixed(3)) : null,
          is_mess_split: isMessSplit,
          isMessSplit: isMessSplit,
          shopper_name: shopper,
          shopperName: shopper,
          raw_amount: numAmount,
          running_balance: Number(runningBalance.toFixed(3)),
          runningBalance: Number(runningBalance.toFixed(3)),
          reference: ref,
          mess_id: entry.mess_id || null,
          messName: messName,
          walletName: walletName,
          group_total: entry.group_total ? Number(entry.group_total) : null,
          member_count: entry.member_count ? Number(entry.member_count) : null,
          sale_id: entry.sale_id || null,
          created_at: d.toISOString(),
          timestamp: d.toISOString(),
          formattedDate: d.toLocaleDateString(),
          formattedTime: d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        };
      });

      // Sub-wallet balances aggregation
      let personalBalance = 0;
      const messBalances = {};
      for (const dm of detailedMesses) {
        messBalances[dm.id] = 0;
      }

      const depInCredit = (customer.card_deposit_status === 'IN_CREDIT' || customer.card_deposit_status === 'DEFERRED_CREDIT' || customer.card_deposit_status === 'DEFERRED_PAYDAY')
        ? Number(customer.card_deposit_amount || 0)
        : 0;

      // 4. Monthly Cycle Breakdown (Prior Month Carry-Over vs Current Month Spent/Paid)
      const nowBahrain = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Bahrain' }));
      const curYear = nowBahrain.getFullYear();
      const curMonth = nowBahrain.getMonth(); // 0-indexed
      const curMonthStart = new Date(Date.UTC(curYear, curMonth, 1, 0, 0, 0));

      let priorCycleBalance = 0;
      let currentMonthPurchases = 0;
      let currentMonthPayments = 0;

      for (const entry of history) {
        const isVoided = isEntryVoided(entry);
        if (isVoided) continue;

        const isDepositEntry = entry.subledger_type === 'DEPOSIT' || 
                               entry.subledger_type === 'DEPOSIT_DEFERRED' || 
                               entry.type === 'CARD_DEPOSIT' || 
                               entry.type === 'CARD_DEPOSIT_VOID' ||
                               entry.type === 'CARD_REFUND' ||
                               entry.type === 'CARD_DEPOSIT_REFUND' ||
                               entry.type === 'DEPOSIT_DEFERRED' ||
                               (entry.reference && entry.reference.toLowerCase().includes('card security deposit')) ||
                               (entry.reference && entry.reference.toLowerCase().includes('deposit cleared')) ||
                               (entry.reference && entry.reference.toLowerCase().includes('card deposit'));
        if (isDepositEntry) continue;

        const amt = Number(entry.amount || 0);
        if (entry.mess_id && messBalances[entry.mess_id] !== undefined) {
          messBalances[entry.mess_id] += amt;
        } else if (!entry.mess_id) {
          personalBalance += amt;
        }

        const entryDate = entry.created_at ? new Date(entry.created_at) : (entry.timestamp ? new Date(entry.timestamp) : null);
        if (entryDate && entryDate < curMonthStart) {
          priorCycleBalance += amt;
        } else {
          if (amt > 0) {
            currentMonthPurchases += amt;
          } else {
            currentMonthPayments += amt;
          }
        }
      }

      const purePersonal = Math.max(0, Number(personalBalance.toFixed(3)));
      const advanceCreditAmt = personalBalance < 0 ? Math.abs(Number(personalBalance.toFixed(3))) : 0.0;

      const wallets = {
        personal: purePersonal,
        advanceCredit: advanceCreditAmt,
        advanceStoreCredit: advanceCreditAmt,
        deposit: {
          amount: Number(customer.card_deposit_amount || 0),
          status: customer.card_deposit_status || 'NONE',
          inCredit: depInCredit > 0,
          inCreditAmount: depInCredit
        },
        messes: detailedMesses.map(dm => ({
          id: dm.id,
          name: dm.group_name,
          memberShare: Number((messBalances[dm.id] || 0).toFixed(3)),
          groupTotal: Number(dm.totalBalance || 0),
          memberCount: dm.memberCount || dm.members?.length || 1,
          equalSplitShare: Number((dm.equalSplitShare || (dm.totalBalance / Math.max(1, dm.memberCount || 1))).toFixed(3))
        }))
      };

      const enrichedCust = await getCustomerWithBalanceById(id);
      const effectiveTotalBalance = enrichedCust?.currentBalance !== undefined ? enrichedCust.currentBalance : Math.max(0, Number(runningBalance.toFixed(3)));

      let fifoAging = { current: 0, warning: 0, delinquent: 0, total: 0 };
      let openInvoicesCount = 0;
      let oldestUnpaidDate = null;
      let maxDebtAgeDays = 0;
      let trueAgingRisk = 'CLEARED';
      try {
        const fifo = await FifoEngine.computeCustomerFifo(id, { onlyOpen: true });
        fifoAging = fifo.aging;
        openInvoicesCount = fifo.openInvoicesCount;
        oldestUnpaidDate = fifo.oldestUnpaidDate;
        maxDebtAgeDays = fifo.maxDebtAgeDays;
        trueAgingRisk = fifo.agingRisk;
      } catch (err) {
        console.warn('FIFO statement aging note:', err.message);
      }

      const cycleBreakdown = {
        hasPriorCarryOver: Math.abs(priorCycleBalance) > 0.001,
        priorCycleBalance: Number(priorCycleBalance.toFixed(3)),
        currentMonthPurchases: Number(currentMonthPurchases.toFixed(3)),
        currentMonthPayments: Number(Math.abs(currentMonthPayments).toFixed(3)),
        currentBalance: effectiveTotalBalance,
        currentMonthLabel: nowBahrain.toLocaleString('en-US', { month: 'long', year: 'numeric' }),
        priorMonthLabel: new Date(curYear, curMonth - 1, 1).toLocaleString('en-US', { month: 'long', year: 'numeric' }),
        aging: fifoAging,
        openInvoicesCount,
        maxDebtAgeDays,
        oldestUnpaidDate
      };

      // Newest transactions at the top with pagination support
      const allTransactions = [...enriched].reverse();
      const isAll = request.query?.all === 'true' || request.query?.all === true;
      const limit = isAll ? allTransactions.length : Math.min(1000, Math.max(1, Number(request.query?.limit || 200)));
      const offset = Math.max(0, Number(request.query?.offset || 0));
      const paginatedStatement = allTransactions.slice(offset, offset + limit);

      return {
        success: true,
        statement: paginatedStatement,
        sales: paginatedStatement, // Backward compatibility for legacy UI
        totalCount: allTransactions.length,
        limit,
        offset,
        customer: {
          ...(enrichedCust || customer),
          messName: messGroup?.group_name || enrichedCust?.messName || null,
          mess_name: messGroup?.group_name || enrichedCust?.mess_name || null,
          currentBalance: enrichedCust?.currentBalance !== undefined ? enrichedCust.currentBalance : Math.max(0, Number(runningBalance.toFixed(3))),
          balance: enrichedCust?.currentBalance !== undefined ? enrichedCust.currentBalance : Math.max(0, Number(runningBalance.toFixed(3))),
          personalBalance: purePersonal,
          depositInCredit: depInCredit,
          card_deposit_amount: Number(customer.card_deposit_amount || 0),
          card_deposit_status: customer.card_deposit_status || 'NONE',
          depositAmount: Number(customer.card_deposit_amount || 0),
          depositStatus: customer.card_deposit_status || 'NONE',
          isMultiMess: detailedMesses.length > 1,
          messes: detailedMesses.map(dm => ({ id: dm.id, name: dm.group_name }))
        },
        currentBalance: enrichedCust?.currentBalance !== undefined ? enrichedCust.currentBalance : Math.max(0, Number(runningBalance.toFixed(3))),
        deposit: {
          amount: Number(customer.card_deposit_amount || 0),
          status: customer.card_deposit_status || 'NONE',
          inCredit: depInCredit > 0,
          inCreditAmount: depInCredit
        },
        messGroup,
        messes: detailedMesses,
        wallets,
        cycleBreakdown,
        aging: fifoAging,
        openInvoicesCount,
        maxDebtAgeDays,
        oldestUnpaidDate,
        agingRisk: trueAgingRisk,
        isMultiMess: detailedMesses.length > 1
      };
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ error: 'Failed to fetch statement' });
    }
  };

  fastify.get('/api/customers/:id/statement', handleGetCustomerStatement);
  fastify.get('/api/nfc/mess-groups/:id/statement', handleGetCustomerStatement);

  // Customer Interactive Khata Portal SPA Router (Preserves active port/host)
  fastify.get('/tab/:id', async (request, reply) => {
    const { id } = request.params;
    return reply.redirect(`/?view=statement&id=${encodeURIComponent(id)}`);
  });
  fastify.get('/statement', async (request, reply) => {
    const { id } = request.query || {};
    return reply.redirect(`/?view=statement${id ? `&id=${encodeURIComponent(id)}` : ''}`);
  });

  // Customer Tab Safe Public Ledger Query (for Thermal QR Code Scans & Customer PWA)
  fastify.get('/api/customers/:id/tab', async (request, reply) => {
    const { id } = request.params;
    let cleanId = String(id || '').trim();
    if (cleanId.toLowerCase().includes('/tab/')) {
      const match = cleanId.match(/\/tab\/([^\/\?\#]+)/i);
      cleanId = match ? match[1].trim() : cleanId.split(/\/tab\//i)[1].split(/[\/?#]/)[0].trim();
    } else if (cleanId.toUpperCase().startsWith('KHATA:')) {
      cleanId = cleanId.slice(6).trim();
    } else if (cleanId.toUpperCase().startsWith('CUST-')) {
      cleanId = cleanId.slice(5).trim();
    } else if (cleanId.toUpperCase().startsWith('AKC-')) {
      cleanId = cleanId.slice(4).trim();
    }
    cleanId = cleanId.replace(/^#+|#+$/g, '');

    try {
      let cust = await getCustomerWithBalanceById(cleanId);
      if (!cust) {
        // Check if cleanId was a card UID or CPR or phone
        const direct = await db.execute({
          sql: `SELECT id FROM Customer 
              WHERE id = ? OR LOWER(id) = LOWER(?) OR access_token = ? OR phone = ? OR nfcCardId = ? OR cardUid = ? OR nfc_card_id = ? OR cpr = ? 
              LIMIT 1`,
          args: [cleanId, cleanId, cleanId, cleanId, cleanId, cleanId, cleanId, cleanId]
        });
        if (direct.rows && direct.rows[0]) {
          cust = await getCustomerWithBalanceById(direct.rows[0].id);
        }
      }

      if (cust) {
        return reply.send({
          id: cust.id,
          name: cust.name,
          balance: Number(cust.currentBalance.toFixed(3)),
          personalBalance: Number(cust.personalBalance.toFixed(3)),
          messShare: Number(cust.messShare.toFixed(3)),
          credit_limit: Number(cust.creditLimit ?? 30.0),
          messes: cust.messes || [],
          hasMessGroup: Boolean(cust.hasMessGroup),
          isMultiMess: Boolean(cust.isMultiMess),
          is_active: cust.isActive !== false ? 1 : 0,
          isActive: cust.isActive !== false,
          hasPin: Boolean(cust.hasPin),
          card_deposit_amount: Number(cust.card_deposit_amount || 0),
          card_deposit_status: cust.card_deposit_status || 'NONE',
          cardUid: cust.cardUid || cust.nfcCardId || null,
          cpr: cust.cpr || null,
          phone: cust.phone || null,
          card_type: cust.card_type || 'PHYSICAL'
        });
      }

      return reply.code(404).send({ error: 'Ledger not found.' });
    } catch (error) {
      fastify.log.error(error);
      return reply.code(500).send({ error: 'Database connection failed.' });
    }
  });

  // Alias /api/khata/:id/tab for parity with askar-khata-pwa client
  fastify.get('/api/khata/:id/tab', async (request, reply) => {
    const { id } = request.params;
    let cleanId = String(id || '').trim();
    if (cleanId.toLowerCase().includes('/tab/')) {
      const match = cleanId.match(/\/tab\/([^\/\?\#]+)/i);
      cleanId = match ? match[1].trim() : cleanId.split(/\/tab\//i)[1].split(/[\/?#]/)[0].trim();
    } else if (cleanId.toUpperCase().startsWith('KHATA:')) {
      cleanId = cleanId.slice(6).trim();
    } else if (cleanId.toUpperCase().startsWith('CUST-')) {
      cleanId = cleanId.slice(5).trim();
    } else if (cleanId.toUpperCase().startsWith('AKC-')) {
      cleanId = cleanId.slice(4).trim();
    }
    cleanId = cleanId.replace(/^#+|#+$/g, '');

    try {
      let cust = await getCustomerWithBalanceById(cleanId);
      if (!cust) {
        const direct = await db.execute({
          sql: `SELECT id FROM Customer 
              WHERE id = ? OR LOWER(id) = LOWER(?) OR access_token = ? OR phone = ? OR nfcCardId = ? OR cardUid = ? OR nfc_card_id = ? OR cpr = ? 
              LIMIT 1`,
          args: [cleanId, cleanId, cleanId, cleanId, cleanId, cleanId, cleanId, cleanId]
        });
        if (direct.rows && direct.rows[0]) {
          cust = await getCustomerWithBalanceById(direct.rows[0].id);
        }
      }

      if (cust) {
        return reply.send({
          success: true,
          id: cust.id,
          name: cust.name,
          balance: Number(cust.currentBalance.toFixed(3)),
          personalBalance: Number(cust.personalBalance.toFixed(3)),
          messShare: Number(cust.messShare.toFixed(3)),
          credit_limit: Number(cust.creditLimit ?? 30.0),
          messes: cust.messes || [],
          hasMessGroup: Boolean(cust.hasMessGroup),
          isMultiMess: Boolean(cust.isMultiMess),
          is_active: cust.isActive !== false ? 1 : 0,
          isActive: cust.isActive !== false,
          hasPin: Boolean(cust.hasPin),
          card_deposit_amount: Number(cust.card_deposit_amount || 0),
          card_deposit_status: cust.card_deposit_status || 'NONE',
          cardUid: cust.cardUid || cust.nfcCardId || null,
          cpr: cust.cpr || null,
          phone: cust.phone || null,
          card_type: cust.card_type || 'PHYSICAL',
          hasPin: Boolean(cust.hasPin),
          transactions: cust.ledger || [],
          recentPurchases: cust.ledger || [],
          ledger: cust.ledger || [],
          totalTransactions: (cust.ledger || []).length
        });
      }
      return reply.code(404).send({ error: 'Ledger not found.' });
    } catch (error) {
      fastify.log.error(error);
      return reply.code(500).send({ error: 'Database connection failed.' });
    }
  });

  // Legacy store-embedded developer routes retired (migrated to isolated Askar Control Plane)
  const retiredPosDevHandler = async (request, reply) => {
    emitSiemToControlPlane(
      'DEPRECATED_DEV_ROUTE_ACCESS',
      'HIGH',
      request.ip || 'unknown',
      `Blocked probe to retired ${request.url} on store POS`,
      { url: request.url, method: request.method }
    ).catch(() => {});
    return reply.status(410).send({
      success: false,
      error: 'Store-embedded /api/dev endpoints have been retired. Use the isolated Askar Control Plane.'
    });
  };

  fastify.post('/api/dev/auth', retiredPosDevHandler);
  fastify.get('/api/dev/customers', retiredPosDevHandler);

  // Secure Tap Payments Gateway Checkout Initialization
  fastify.post('/api/checkout/init', async (request, reply) => {
    const { customerId, amount, customerName } = request.body || {};

    if (!customerId || !amount) {
      return reply.code(400).send({ error: 'Missing required fields' });
    }

    const tapSecretKey = process.env.TAP_SECRET_KEY || '';

    try {
      const tapResponse = await fetch('https://api.tap.company/v2/charges', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${tapSecretKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          amount: Number(amount),
          currency: 'BHD',
          threeDSecure: true,
          save_card: false,
          description: `Khata Settlement for ${customerName || 'Customer'}`,
          receipt: { email: false, sms: false },
          customer: {
            first_name: customerName || 'Khata Customer',
            email: 'no-reply@askar.bh'
          },
          source: {
            id: 'src_all'
          },
          post: {
            url: 'https://askar-khata-pwa.vercel.app/api/webhook/tap'
          },
          redirect: {
            url: `https://askar-khata-pwa.vercel.app/tab/${customerId}?status=complete`
          },
          metadata: {
            customerUuid: customerId
          }
        })
      });

      const chargeData = await tapResponse.json();

      if (chargeData.transaction && chargeData.transaction.url) {
        return reply.send({ checkoutUrl: chargeData.transaction.url });
      } else {
        console.warn('Tap response notice:', chargeData);
        const fallbackUrl = chargeData.transaction?.url || `https://askar-khata-pwa.vercel.app/tab/${customerId}?status=mock_demo_success&amount=${amount}`;
        return reply.send({ checkoutUrl: fallbackUrl, raw: chargeData });
      }
    } catch (error) {
      fastify.log.error('Tap Init Error:', error);
      return reply.code(500).send({ error: 'Payment initialization failed' });
    }
  });

  // -------------------------------------------------------------
  // 1. FLASH-INCENTIVIZED DEBT RECOVERY ENGINE
  // -------------------------------------------------------------
  let flashRecoveryCampaign = {
    isActive: true,
    discountPercent: 2.0, // 2%
    startedAt: Date.now(),
    expiresAt: Date.now() + 4 * 3600 * 1000, // 4 hours active window
    title: 'End of Month Flash Debt Settlement Special',
    message: 'Settle your Khata balance via BenefitPay in the next 4 hours and receive an instant 2% discount on your current debt!'
  };

  fastify.get('/api/khata/flash-recovery', async () => {
    const isExpired = Date.now() > flashRecoveryCampaign.expiresAt;
    return {
      success: true,
      campaign: {
        ...flashRecoveryCampaign,
        isActive: flashRecoveryCampaign.isActive && !isExpired,
        remainingSeconds: Math.max(0, Math.floor((flashRecoveryCampaign.expiresAt - Date.now()) / 1000))
      }
    };
  });

  fastify.post('/api/khata/flash-recovery/start', async (request, reply) => {
    const { discountPercent = 2.0, durationHours = 4, title, message } = request.body || {};
    flashRecoveryCampaign = {
      isActive: true,
      discountPercent: Number(discountPercent),
      startedAt: Date.now(),
      expiresAt: Date.now() + Number(durationHours) * 3600 * 1000,
      title: title || `${discountPercent}% Flash Settlement Special`,
      message: message || `Settle your Khata balance via BenefitPay in the next ${durationHours} hours and receive a ${discountPercent}% discount on your current debt!`
    };
    return { success: true, campaign: flashRecoveryCampaign };
  });

  fastify.post('/api/khata/flash-recovery/cancel', async () => {
    flashRecoveryCampaign.isActive = false;
    return { success: true, message: 'Flash recovery campaign deactivated' };
  });

  // -------------------------------------------------------------
  // 2. CORPORATE SPONSOR B2B FLEET & MULTI-TAB SETTLEMENT
  // -------------------------------------------------------------
  fastify.get('/api/sponsor/:id/summary', async (request, reply) => {
    const { id } = request.params;
    const allCustomers = await getAllCustomersWithBalances();

    const corporateSponsor = {
      id: id || 'sp_alnaseem_01',
      companyName: 'Al-Naseem Contracting & MEP Services W.L.L.',
      crNumber: 'CR 98214-02',
      contactPerson: 'Eng. Tariq Al-Mansoor (Camp Operations Director)',
      phone: '+973 3944 8811',
      totalCreditFacility: 1200.000,
      settlementCycle: 'MONTHLY_CONSOLIDATED',
    };

    const sampleRooms = [
      { roomId: 'room_101', roomName: 'Room 101 — Central HVAC Crew', workersCount: 8, leadShopper: 'Ahmed Noor', customerId: 'cust_nfc_demo_01', balance: 38.667, trustScore: 94 },
      { roomId: 'room_104', roomName: 'Room 104 — MEP Shift A', workersCount: 12, leadShopper: 'Salman Khan', customerId: 'cust_002', balance: 64.200, trustScore: 91 },
      { roomId: 'room_202', roomName: 'Room 202 — Civil Carpenters', workersCount: 10, leadShopper: 'Mohammed Yaseen', customerId: 'cust_003', balance: 52.150, trustScore: 88 },
      { roomId: 'room_205', roomName: 'Room 205 — Heavy Equipment Drivers', workersCount: 6, leadShopper: 'Bilal Farooq', customerId: 'cust_004', balance: 41.300, trustScore: 78 },
      { roomId: 'room_301', roomName: 'Room 301 — Night Electrical Team', workersCount: 9, leadShopper: 'Rasheed Uddin', customerId: 'cust_005', balance: 75.800, trustScore: 82 },
      { roomId: 'room_304', roomName: 'Room 304 — Plumbing & Pipefitting', workersCount: 11, leadShopper: 'Gulzar Ahmed', customerId: 'cust_006', balance: 58.450, trustScore: 85 },
      { roomId: 'room_401', roomName: 'Room 401 — Safety & Rigging Crew', workersCount: 7, leadShopper: 'Kareem Buksh', customerId: 'cust_007', balance: 32.100, trustScore: 96 },
      { roomId: 'room_408', roomName: 'Room 408 — Workshop Mechanics', workersCount: 8, leadShopper: 'Javed Iqbal', customerId: 'cust_008', balance: 69.900, trustScore: 72 },
    ];

    const customerMap = new Map(allCustomers.map(c => [c.id, c]));
    const liveRooms = sampleRooms.map(r => {
      const liveCust = customerMap.get(r.customerId);
      const bal = liveCust ? liveCust.currentBalance : r.balance;
      const score = liveCust?.trustScore || r.trustScore;
      return {
        ...r,
        balance: Number(bal.toFixed(3)),
        trustScore: score,
        trustTier: score >= 85 ? 'GOLD' : (score >= 65 ? 'SILVER' : 'HIGH_RISK'),
        isOverdue: (liveCust?.daysSinceLastPayment || 0) > 14
      };
    });

    const totalOutstanding = liveRooms.reduce((sum, r) => sum + r.balance, 0);
    const totalWorkers = liveRooms.reduce((sum, r) => sum + r.workersCount, 0);

    return {
      success: true,
      sponsor: corporateSponsor,
      totalOutstanding: Number(totalOutstanding.toFixed(3)),
      totalWorkers,
      roomsCount: liveRooms.length,
      rooms: liveRooms,
      flashCampaign: {
        isActive: flashRecoveryCampaign.isActive && Date.now() <= flashRecoveryCampaign.expiresAt,
        discountPercent: flashRecoveryCampaign.discountPercent,
        potentialDiscountSavings: Number((totalOutstanding * (flashRecoveryCampaign.discountPercent / 100)).toFixed(3)),
        discountedTotalDue: Number((totalOutstanding * (1 - flashRecoveryCampaign.discountPercent / 100)).toFixed(3))
      }
    };
  });

  fastify.post('/api/sponsor/:id/settle-all', async (request, reply) => {
    const { id } = request.params;
    const { paymentMethod = 'TAP_CORPORATE_SETTLEMENT', reference = 'B2B Consolidated Camp Tab Settle' } = request.body || {};

    const allCustomers = await getAllCustomersWithBalances();
    const demoIds = ['cust_nfc_demo_01', 'cust_002', 'cust_003', 'cust_004', 'cust_005', 'cust_006', 'cust_007', 'cust_008'];

    let settledTotal = 0;
    for (const custId of demoIds) {
      const cust = allCustomers.find(c => c.id === custId);
      if (cust && cust.currentBalance > 0) {
        settledTotal += cust.currentBalance;
        try {
          await db.orm.KhataLedger.create({
            id: `SP-PAY-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            customerId: custId,
            amount: -cust.currentBalance,
            type: 'PAYMENT',
            paymentType: 'PAYMENT',
            reference: `${reference} (Sponsor: Al-Naseem)`,
            createdAt: new Date().toISOString()
          });
          broadcastTransactionEvent({
            txType: 'SPONSOR_SETTLE_ALL',
            customerId: custId,
            customerName: cust.name,
            amount: cust.currentBalance,
            newBalance: 0,
            reference
          });
        } catch { }
      }
    }

    return {
      success: true,
      sponsorId: id,
      settledAmount: Number(settledTotal.toFixed(3)),
      status: 'PAID',
      transactionRef: `TAP-B2B-${Date.now()}`,
      clearedRoomsCount: demoIds.length,
      timestamp: new Date().toISOString()
    };
  });

  // -------------------------------------------------------------
  // KHATA SECURITY & AUTH GATEWAY: 4-DIGIT PIN & RATE-LIMITED TOKENS
  // -------------------------------------------------------------
  const khataPinAttempts = new Map();

  fastify.post('/api/khata/verify-pin', async (request, reply) => {
    try {
      const { uuid, customerId, id, phone, pin } = request.body || {};
      const targetId = uuid || customerId || id || phone;
      if (!targetId) {
        return reply.status(400).send({ success: false, error: 'Customer ID or phone number is required' });
      }
      if (!pin || String(pin).trim().length !== 4) {
        return reply.status(400).send({ success: false, error: 'Please enter a valid 4-digit PIN' });
      }

      // Rate limiting: 5 failed attempts locks for 15 minutes
      const now = Date.now();
      const attemptRecord = khataPinAttempts.get(targetId) || { count: 0, lockedUntil: 0 };
      if (attemptRecord.lockedUntil > now) {
        const remainingSec = Math.ceil((attemptRecord.lockedUntil - now) / 1000);
        return reply.status(429).send({ success: false, error: `Account temporarily locked due to failed attempts. Try again in ${remainingSec}s.` });
      }

      // Enforce artificial delay against timing attacks
      await new Promise(r => setTimeout(r, 200));

      const rawTarget = String(targetId).trim();
      const cleanDigits = rawTarget.replace(/[^0-9]/g, '');
      const nationalDigits = cleanDigits.startsWith('973') && cleanDigits.length === 11 
        ? cleanDigits.slice(3) 
        : cleanDigits;
      const internationalDigits = cleanDigits.length === 8 ? '973' + cleanDigits : cleanDigits;

      let customerRow = null;
      try {
        const tRes = await db.execute({
          sql: `SELECT id, name, phone, khata_pin, khataPin, pin 
                FROM Customer 
                WHERE id = ? 
                   OR phone = ? 
                   OR phone = ? 
                   OR phone = ? 
                   OR REPLACE(REPLACE(phone, '+', ''), ' ', '') = ?
                   OR nfcCardId = ?
                LIMIT 1`,
          args: [rawTarget, rawTarget, nationalDigits, internationalDigits, cleanDigits, rawTarget]
        });
        if (tRes.rows.length > 0) customerRow = tRes.rows[0];
      } catch { }

      if (!customerRow) {
        return reply.status(404).send({ success: false, error: 'Customer not found' });
      }

      const storedPin = String(customerRow.khataPin || customerRow.khata_pin || customerRow.pin || '').trim();
      const inputPin = String(pin).trim();

      let isMatch = false;
      if (storedPin.startsWith('$2')) {
        isMatch = await bcrypt.compare(inputPin, storedPin).catch(() => false);
      } else {
        isMatch = (inputPin === storedPin);
        // Auto-migrate plaintext to bcrypt hash upon successful login
        if (isMatch && storedPin) {
          try {
            const hashed = await bcrypt.hash(inputPin, 10);
            await db.execute({
              sql: 'UPDATE Customer SET khata_pin = ?, khataPin = ?, pin = ? WHERE id = ?',
              args: [hashed, hashed, hashed, customerRow.id]
            });
          } catch { }
        }
      }

      if (!isMatch) {
        attemptRecord.count += 1;
        if (attemptRecord.count >= 5) {
          attemptRecord.lockedUntil = now + (15 * 60 * 1000);
        }
        khataPinAttempts.set(targetId, attemptRecord);
        return reply.status(401).send({ success: false, error: 'Incorrect PIN. Please try again.' });
      }

      // Success: clear failed attempts
      khataPinAttempts.delete(targetId);

      // Issue a cryptographically signed, tamper-proof 90-day trusted device token bound to PIN hash
      const realCustomerId = customerRow.id || targetId;
      const deviceToken = generateKhataDeviceToken(realCustomerId, storedPin);

      return {
        success: true,
        deviceToken,
        customerId: realCustomerId,
        customerName: customerRow.name,
        expiresIn: '90d'
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: 'Authentication failed' });
    }
  });

  const getPairingDb = () => tursoCloudClient || db;
  const MAX_CUSTOMER_DEVICES = 3;

  async function ensurePairingTablesLocal(targetDb) {
    await targetDb.execute(`CREATE TABLE IF NOT EXISTS KhataDeviceBindRequest (
      id TEXT PRIMARY KEY,
      shortCode TEXT NOT NULL,
      customerId TEXT NOT NULL,
      customerName TEXT,
      phone TEXT,
      status TEXT DEFAULT 'PENDING',
      approvedBy TEXT,
      deviceId TEXT,
      deviceLabel TEXT,
      deviceToken TEXT,
      expiresAt TEXT NOT NULL,
      requestedMode TEXT DEFAULT 'COUNTER',
      pendingFcmToken TEXT,
      matchedAccountCount INTEGER DEFAULT 1,
      candidatesJson TEXT,
      balance REAL DEFAULT 0,
      messName TEXT,
      activeDeviceCount INTEGER DEFAULT 0,
      nfcStatus TEXT DEFAULT 'NO_CARD',
      tokenClaimedAt TEXT,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    const bindCols = [
      ['requestedMode', "TEXT DEFAULT 'COUNTER'"],
      ['pendingFcmToken', 'TEXT'],
      ['matchedAccountCount', 'INTEGER DEFAULT 1'],
      ['candidatesJson', 'TEXT'],
      ['balance', 'REAL DEFAULT 0'],
      ['messName', 'TEXT'],
      ['activeDeviceCount', 'INTEGER DEFAULT 0'],
      ['nfcStatus', "TEXT DEFAULT 'NO_CARD'"],
      ['tokenClaimedAt', 'TEXT']
    ];
    for (const [col, def] of bindCols) {
      await targetDb.execute(`ALTER TABLE KhataDeviceBindRequest ADD COLUMN ${col} ${def}`).catch(() => {});
    }
    await targetDb.execute(`CREATE TABLE IF NOT EXISTS CustomerDevice (
      id TEXT PRIMARY KEY,
      customerId TEXT NOT NULL,
      deviceLabel TEXT,
      boundVia TEXT,
      isRevoked INTEGER DEFAULT 0,
      lastSeenAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    await targetDb.execute(`CREATE TABLE IF NOT EXISTS CustomerSecurityState (
      customerId TEXT PRIMARY KEY,
      revokedBeforeMs INTEGER NOT NULL DEFAULT 0,
      updatedAt TEXT NOT NULL
    )`);
  }

  async function isTokenRevokedLocal(targetDb, customerId, token) {
    try {
      await ensurePairingTablesLocal(targetDb);
      const res = await targetDb.execute({
        sql: `SELECT revokedBeforeMs FROM CustomerSecurityState WHERE customerId = ? LIMIT 1`,
        args: [customerId]
      });
      const revokedBeforeMs = Number(res.rows?.[0]?.revokedBeforeMs || 0);
      if (!revokedBeforeMs) return false;
      const issuedAt = extractKhataTokenIssuedAtMs(token);
      if (!issuedAt) return false;
      return issuedAt < revokedBeforeMs;
    } catch {
      return false;
    }
  }

  async function revokeCustomerSessionsLocal(targetDb, { customerId, deviceId = '', keepDeviceId = '' }) {
    await ensurePairingTablesLocal(targetDb);
    const nowMs = Date.now();
    if (deviceId) {
      await targetDb.execute({ sql: `UPDATE CustomerDevice SET isRevoked = 1 WHERE customerId = ? AND id = ?`, args: [customerId, deviceId] });
    } else if (keepDeviceId) {
      await targetDb.execute({ sql: `UPDATE CustomerDevice SET isRevoked = 1 WHERE customerId = ? AND id != ?`, args: [customerId, keepDeviceId] });
    } else {
      await targetDb.execute({ sql: `UPDATE CustomerDevice SET isRevoked = 1 WHERE customerId = ?`, args: [customerId] });
    }

    if (!deviceId) {
      await targetDb.execute({
        sql: `
          INSERT INTO CustomerSecurityState (customerId, revokedBeforeMs, updatedAt)
          VALUES (?, ?, ?)
          ON CONFLICT(customerId) DO UPDATE SET
            revokedBeforeMs = excluded.revokedBeforeMs,
            updatedAt = excluded.updatedAt
        `,
        args: [customerId, nowMs, new Date(nowMs).toISOString()]
      });
    }
    return { revokedBeforeMs: nowMs };
  }

  async function registerCustomerDeviceLocal(targetDb, { customerId, deviceId, deviceLabel, boundVia }) {
    await ensurePairingTablesLocal(targetDb);
    const cleanDeviceId = (deviceId || `dev_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`).trim();
    const cleanLabel = (deviceLabel || 'Customer Mobile').slice(0, 80);

    const existing = await targetDb.execute({
      sql: `SELECT id FROM CustomerDevice WHERE id = ? AND customerId = ? AND isRevoked = 0 LIMIT 1`,
      args: [cleanDeviceId, customerId]
    });
    if (existing.rows && existing.rows.length > 0) {
      await targetDb.execute({
        sql: `UPDATE CustomerDevice SET lastSeenAt = CURRENT_TIMESTAMP, deviceLabel = ?, boundVia = ? WHERE id = ?`,
        args: [cleanLabel, boundVia, cleanDeviceId]
      });
      return { allowed: true, evictedCount: 0, deviceId: cleanDeviceId };
    }

    const activeRes = await targetDb.execute({
      sql: `SELECT id FROM CustomerDevice WHERE customerId = ? AND isRevoked = 0 ORDER BY lastSeenAt ASC, createdAt ASC`,
      args: [customerId]
    });
    const activeRows = activeRes.rows || [];
    let evictedCount = 0;
    if (activeRows.length >= MAX_CUSTOMER_DEVICES) {
      const numToEvict = activeRows.length - MAX_CUSTOMER_DEVICES + 1;
      for (const victim of activeRows.slice(0, numToEvict)) {
        await targetDb.execute({
          sql: `UPDATE CustomerDevice SET isRevoked = 1 WHERE id = ? AND customerId = ?`,
          args: [victim.id, customerId]
        });
        evictedCount++;
      }
    }

    await targetDb.execute({
      sql: `INSERT OR REPLACE INTO CustomerDevice (id, customerId, deviceLabel, boundVia, isRevoked, lastSeenAt, createdAt)
            VALUES (?, ?, ?, ?, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      args: [cleanDeviceId, customerId, cleanLabel, boundVia]
    });
    return { allowed: true, evictedCount, deviceId: cleanDeviceId };
  }

  // Verified Zero-PIN Customer Bind Request (APK 1-Tap Counter Approval primary, WhatsApp 1-tap secondary)
  fastify.post('/api/khata/bind-phone', async (request, reply) => {
    try {
      const pairingDb = getPairingDb();
      await ensurePairingTablesLocal(pairingDb);
      const {
        phone,
        mobile,
        cpr,
        query,
        targetId,
        customerId: explicitCustId,
        deviceId,
        deviceLabel,
        mode = 'COUNTER',
        fcmToken = null
      } = request.body || {};
      const lookupInput = phone || mobile || cpr || query || targetId;
      const requestedMode = String(mode || 'COUNTER').toUpperCase() === 'WHATSAPP' ? 'WHATSAPP' : 'COUNTER';
      if (!lookupInput && !explicitCustId) {
        return reply.status(400).send({ success: false, error: 'Mobile phone number, CPR, or Customer ID is required' });
      }

      if (deviceId) {
        const floodRes = await pairingDb.execute({
          sql: `SELECT COUNT(*) AS cnt FROM KhataDeviceBindRequest WHERE deviceId = ? AND createdAt >= datetime('now', '-5 minutes')`,
          args: [String(deviceId).trim()]
        }).catch(() => ({ rows: [{ cnt: 0 }] }));
        if (Number(floodRes.rows?.[0]?.cnt || 0) >= 5) {
          return reply.status(429).send({
            success: false,
            error: 'Too many pairing requests from this phone. Please wait 5 minutes or ask the cashier.'
          });
        }
      }

      let candidateRows = [];
      if (explicitCustId) {
        const stripped = String(explicitCustId).replace(/^KHATA-/i, '');
        const res = await db.execute({
          sql: `SELECT id, name, phone, cpr, cardUid, nfcCardId, khata_pin, khataPin, pin, COALESCE(balance, 0) as balance
                FROM Customer WHERE id = ? OR access_token = ? OR LOWER(id) LIKE ? OR cpr = ? LIMIT 5`,
          args: [explicitCustId, explicitCustId, `${stripped.toLowerCase()}%`, explicitCustId]
        });
        candidateRows = res.rows || [];
      } else {
        const rawTarget = String(lookupInput).trim();
        const strippedTarget = rawTarget.replace(/^KHATA-/i, '');
        const cleanDigits = rawTarget.replace(/[^0-9]/g, '');
        const nationalDigits = cleanDigits.startsWith('973') && cleanDigits.length === 11 ? cleanDigits.slice(3) : cleanDigits;
        const internationalDigits = cleanDigits.length === 8 ? '973' + cleanDigits : cleanDigits;
        const formattedPlus = cleanDigits.length === 8 ? '+973' + cleanDigits : (cleanDigits.startsWith('973') ? '+' + cleanDigits : rawTarget);
        if (cleanDigits.length < 6 && strippedTarget.length < 4) {
          return reply.status(400).send({ success: false, error: 'Please enter a valid 8-digit mobile number, CPR, or Customer ID' });
        }
        const tRes = await db.execute({
          sql: `SELECT id, name, phone, cpr, cardUid, nfcCardId, khata_pin, khataPin, pin, COALESCE(balance, 0) as balance
                FROM Customer
                WHERE (id = ? OR LOWER(id) LIKE ? OR cpr = ? OR phone = ? OR phone = ? OR phone = ? OR phone = ?
                   OR REPLACE(REPLACE(REPLACE(COALESCE(phone, ''), '+', ''), ' ', ''), '-', '') = ?
                   OR REPLACE(REPLACE(REPLACE(COALESCE(phone, ''), '+', ''), ' ', ''), '-', '') = ?
                   OR (? != '' AND LENGTH(?) >= 8 AND REPLACE(REPLACE(REPLACE(COALESCE(phone, ''), '+', ''), ' ', ''), '-', '') LIKE ?))
                  AND COALESCE(is_active, 1) = 1
                ORDER BY CASE WHEN LOWER(COALESCE(name, '')) LIKE '%verification%' THEN 1 ELSE 0 END ASC, ABS(COALESCE(balance, 0)) DESC, updatedAt DESC
                LIMIT 5`,
          args: [
            rawTarget,
            `${strippedTarget.toLowerCase()}%`,
            cleanDigits || rawTarget,
            rawTarget,
            formattedPlus,
            nationalDigits,
            internationalDigits,
            internationalDigits,
            nationalDigits,
            nationalDigits,
            nationalDigits,
            '%' + nationalDigits
          ]
        });
        candidateRows = tRes.rows || [];
      }

      if (!candidateRows || candidateRows.length === 0) {
        return reply.status(404).send({
          success: false,
          error: 'No registered customer found matching this phone number or CPR. Please check with the cashier or scan your receipt.'
        });
      }

      const customerRow = candidateRows[0];
      const realCustomerId = String(customerRow.id);

      if (deviceId) {
        const dupRes = await pairingDb.execute({
          sql: `SELECT id, shortCode, expiresAt, phone FROM KhataDeviceBindRequest
                WHERE customerId = ? AND deviceId = ? AND status = 'PENDING' AND expiresAt > ?
                  AND createdAt >= datetime('now', '-30 seconds')
                ORDER BY createdAt DESC LIMIT 1`,
          args: [realCustomerId, String(deviceId).trim(), new Date().toISOString()]
        }).catch(() => ({ rows: [] }));
        const dup = dupRes.rows?.[0];
        if (dup) {
          const cfg = getWhatsAppConfig();
          return {
            success: true,
            deduplicated: true,
            pendingVerification: true,
            mode: requestedMode,
            requestId: dup.id,
            shortCode: dup.shortCode,
            customerId: realCustomerId,
            customerName: customerRow.name,
            maskedPhone: dup.phone ? `+*** ***${String(dup.phone).replace(/\D/g, '').slice(-4)}` : '***',
            whatsappSent: false,
            whatsappConfirmUrl: buildCentralWhatsAppLink(`APPROVE ${dup.shortCode}`),
            pwaBaseUrl: cfg.pwaBaseUrl,
            expiresAt: dup.expiresAt
          };
        }
      }

      const custFlood = await pairingDb.execute({
        sql: `SELECT COUNT(*) AS cnt FROM KhataDeviceBindRequest
              WHERE customerId = ? AND status = 'PENDING' AND expiresAt > ? AND createdAt >= datetime('now', '-10 minutes')`,
        args: [realCustomerId, new Date().toISOString()]
      }).catch(() => ({ rows: [{ cnt: 0 }] }));
      if (Number(custFlood.rows?.[0]?.cnt || 0) >= 3) {
        return reply.status(429).send({
          success: false,
          error: 'Already waiting for cashier approval. Please show your existing 4-digit code at the counter.'
        });
      }

      let messName = null;
      try {
        const mRes = await db.execute({
          sql: `SELECT mg.group_name FROM MessMember mm JOIN MessGroup mg ON mm.mess_id = mg.id
                WHERE mm.customer_id = ? AND COALESCE(mm.is_active, 1) = 1 LIMIT 1`,
          args: [realCustomerId]
        });
        messName = mRes.rows?.[0]?.group_name ? String(mRes.rows[0].group_name) : null;
      } catch {}

      const devCntRes = await pairingDb.execute({
        sql: `SELECT COUNT(*) AS cnt FROM CustomerDevice WHERE customerId = ? AND isRevoked = 0`,
        args: [realCustomerId]
      }).catch(() => ({ rows: [{ cnt: 0 }] }));
      const activeDeviceCount = Number(devCntRes.rows?.[0]?.cnt || 0);
      const nfcStatus = (customerRow.cardUid || customerRow.nfcCardId) ? 'ACTIVE' : 'NO_CARD';
      const balanceNum = Number(Number(customerRow.balance || 0).toFixed(3));
      const candidatesSummary = candidateRows.slice(0, 5).map((r) => ({
        id: String(r.id),
        name: String(r.name || ''),
        phone: r.phone ? `+*** ***${String(r.phone).replace(/\D/g, '').slice(-4)}` : '***',
        balance: Number(Number(r.balance || 0).toFixed(3))
      }));

      const requestId = `bind_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const shortCode = String(Math.floor(1000 + Math.random() * 9000));
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
      const custPhone = String(customerRow.phone || lookupInput || '').trim();
      const label = String(deviceLabel || 'Layali Khata Phone').slice(0, 80);

      await pairingDb.execute({
        sql: `INSERT INTO KhataDeviceBindRequest (
          id, shortCode, customerId, customerName, phone, status, deviceId, deviceLabel, expiresAt,
          requestedMode, pendingFcmToken, matchedAccountCount, candidatesJson, balance, messName, activeDeviceCount, nfcStatus,
          createdAt, updatedAt
        ) VALUES (?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
        args: [
          requestId, shortCode, realCustomerId, customerRow.name, custPhone, deviceId || null, label, expiresAt,
          requestedMode, fcmToken ? String(fcmToken).trim() : null, candidateRows.length, JSON.stringify(candidatesSummary),
          balanceNum, messName, activeDeviceCount, nfcStatus
        ]
      });

      // Immediately wake all POS counter screens via WebSocket on request creation
      const remRes = await pairingDb.execute({
        sql: `SELECT id, shortCode, customerId, customerName, phone, deviceLabel, expiresAt, createdAt,
                     requestedMode, matchedAccountCount, candidatesJson, balance, messName, activeDeviceCount, nfcStatus
              FROM KhataDeviceBindRequest WHERE status = 'PENDING' AND expiresAt > ? ORDER BY createdAt DESC LIMIT 10`,
        args: [new Date().toISOString()]
      }).catch(() => ({ rows: [] }));
      const formattedReqs = (remRes.rows || []).map((r) => {
        let candidates = [];
        try { candidates = r.candidatesJson ? JSON.parse(String(r.candidatesJson)) : []; } catch {}
        const cnt = Number(r.activeDeviceCount || 0);
        return {
          ...r,
          activeDeviceCount: cnt,
          maxDevices: MAX_CUSTOMER_DEVICES,
          willReplaceOldest: cnt >= MAX_CUSTOMER_DEVICES,
          candidates
        };
      });
      broadcastBridgeWsEvent({ type: 'BIND_REQUESTS_SYNC', requests: formattedReqs, timestamp: Date.now() });

      let whatsappSent = false;
      if (requestedMode === 'WHATSAPP' && custPhone && custPhone.replace(/\D/g, '').length >= 8) {
        try {
          const waRes = await Promise.race([
            sendWhatsAppInteractiveButtons(
              custPhone,
              `🛡️ *Layali Khata Security Check*\n\nHello *${customerRow.name}*,\nA phone (${label}) is asking to open your Khata card.\n\nTap *Yes, Connect* below if this is you:`,
              [
                { id: `BIND_APPROVE:${requestId}`, title: '✅ Yes, Connect' },
                { id: `BIND_DENY:${requestId}`, title: '❌ Not Me' }
              ]
            ),
            new Promise((resolve) => setTimeout(() => resolve({ timedOut: true }), 1400))
          ]);
          whatsappSent = Boolean(waRes?.success && !waRes?.simulated);
        } catch {}
      }

      const cfg = getWhatsAppConfig();
      const whatsappConfirmUrl = buildCentralWhatsAppLink(`APPROVE ${shortCode}`);

      return {
        success: true,
        pendingVerification: true,
        mode: requestedMode,
        requestId,
        shortCode,
        customerId: realCustomerId,
        customerName: customerRow.name,
        maskedPhone: custPhone ? `+*** ***${custPhone.replace(/\D/g, '').slice(-4)}` : '***',
        matchedAccountCount: candidateRows.length,
        whatsappSent,
        whatsappConfirmUrl,
        pwaBaseUrl: cfg.pwaBaseUrl,
        expiresAt
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: 'Bind request failed' });
    }
  });

  fastify.get('/api/khata/bind-status/:requestId', async (request, reply) => {
    try {
      const pairingDb = getPairingDb();
      await ensurePairingTablesLocal(pairingDb);
      const { requestId } = request.params;
      const callerDeviceId = String(request.query?.deviceId || request.headers['x-device-id'] || '').trim();
      const res = await pairingDb.execute({ sql: `SELECT * FROM KhataDeviceBindRequest WHERE id = ? LIMIT 1`, args: [requestId] });
      const reqRow = res.rows?.[0];
      if (!reqRow) return reply.status(404).send({ success: false, status: 'NOT_FOUND', error: 'Request not found' });

      if (reqRow.deviceId && callerDeviceId && String(reqRow.deviceId) !== callerDeviceId) {
        return reply.status(403).send({ success: false, status: 'DEVICE_MISMATCH', error: 'Originating phone verification mismatch' });
      }

      if (reqRow.status === 'PENDING' && new Date(reqRow.expiresAt).getTime() < Date.now()) {
        await pairingDb.execute({ sql: `UPDATE KhataDeviceBindRequest SET status = 'EXPIRED', updatedAt = CURRENT_TIMESTAMP WHERE id = ?`, args: [requestId] });
        return { success: false, status: 'EXPIRED', error: 'Verification timed out. Please retry.' };
      }

      if (reqRow.status === 'APPROVED') {
        await registerCustomerDeviceLocal(pairingDb, {
          customerId: String(reqRow.customerId),
          deviceId: reqRow.deviceId || undefined,
          deviceLabel: reqRow.deviceLabel || 'Layali Khata Phone',
          boundVia: reqRow.approvedBy || 'POS_CASHIER'
        });

        let deviceToken = reqRow.deviceToken;
        if (!deviceToken) {
          const cRes = await db.execute({ sql: `SELECT khata_pin, khataPin, pin FROM Customer WHERE id = ? LIMIT 1`, args: [reqRow.customerId] });
          const c = cRes.rows?.[0] || {};
          const storedPin = String(c.khataPin || c.khata_pin || c.pin || '1234').trim();
          deviceToken = generateKhataDeviceToken(String(reqRow.customerId), storedPin);
        }
        if (!reqRow.tokenClaimedAt) {
          await pairingDb.execute({ sql: `UPDATE KhataDeviceBindRequest SET tokenClaimedAt = CURRENT_TIMESTAMP WHERE id = ?`, args: [requestId] }).catch(() => {});
        }
        return { success: true, status: 'APPROVED', approvedBy: reqRow.approvedBy, customerId: reqRow.customerId, customerName: reqRow.customerName, phone: reqRow.phone, deviceToken, expiresIn: '180d' };
      }

      if (reqRow.status === 'DENIED') return reply.status(403).send({ success: false, status: 'DENIED', error: 'Connection request was declined.' });
      return { success: true, status: 'PENDING', shortCode: reqRow.shortCode, expiresAt: reqRow.expiresAt };
    } catch (err) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  fastify.post('/api/khata/verify-pair-token', async (request, reply) => {
    try {
      const pairingDb = getPairingDb();
      await ensurePairingTablesLocal(pairingDb);
      const { pairToken, token, deviceId, deviceLabel } = request.body || {};
      const verified = verifyKhataPairToken(String(pairToken || token || '').trim());
      if (!verified) return reply.status(401).send({ success: false, error: 'Pairing link expired or invalid.' });

      const cRes = await db.execute({ sql: `SELECT id, name, phone, khata_pin, khataPin, pin FROM Customer WHERE id = ? LIMIT 1`, args: [verified.customerId] });
      const cust = cRes.rows?.[0];
      if (!cust) return reply.status(404).send({ success: false, error: 'Customer not found' });

      await registerCustomerDeviceLocal(pairingDb, {
        customerId: String(cust.id),
        deviceId,
        deviceLabel: deviceLabel || 'Layali Khata Phone',
        boundVia: 'SIGNED_PAIR_LINK'
      });

      const storedPin = String(cust.khataPin || cust.khata_pin || cust.pin || '1234').trim();
      const deviceToken = generateKhataDeviceToken(String(cust.id), storedPin);
      return { success: true, customerId: cust.id, customerName: cust.name, phone: cust.phone, deviceToken, expiresIn: '180d' };
    } catch (err) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  fastify.post('/api/khata/create-pair-token/:customerId', { preHandler: customerEnrollmentAuth }, async (request, reply) => {
    try {
      const { customerId } = request.params;
      const cRes = await db.execute({ sql: `SELECT id, name, phone FROM Customer WHERE id = ? LIMIT 1`, args: [customerId] });
      const cust = cRes.rows?.[0];
      if (!cust) return reply.status(404).send({ success: false, error: 'Customer not found' });

      const ttlMs = 15 * 60 * 1000;
      const pairToken = generateKhataPairToken(String(cust.id), ttlMs);
      const cfg = getWhatsAppConfig();
      const pairUrl = `${cfg.pwaBaseUrl}/tab/${encodeURIComponent(String(cust.id))}?pair=${encodeURIComponent(pairToken)}`;
      return { success: true, customerId: cust.id, customerName: cust.name, pairToken, pairUrl, expiresAt: new Date(Date.now() + ttlMs).toISOString() };
    } catch (err) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  fastify.get('/api/khata/bind-requests/pending', { preHandler: customerEnrollmentAuth }, async (request, reply) => {
    try {
      const pairingDb = getPairingDb();
      await ensurePairingTablesLocal(pairingDb);
      const res = await pairingDb.execute({
        sql: `SELECT id, shortCode, customerId, customerName, phone, deviceLabel, expiresAt, createdAt,
                     requestedMode, matchedAccountCount, candidatesJson, balance, messName, activeDeviceCount, nfcStatus
              FROM KhataDeviceBindRequest WHERE status = 'PENDING' AND expiresAt > ? ORDER BY createdAt DESC LIMIT 10`,
        args: [new Date().toISOString()]
      });
      const requests = (res.rows || []).map((row) => {
        let candidates = [];
        try { candidates = row.candidatesJson ? JSON.parse(String(row.candidatesJson)) : []; } catch {}
        const cnt = Number(row.activeDeviceCount || 0);
        return {
          ...row,
          maskedPhone: row.phone ? `+*** ***${String(row.phone).replace(/\D/g, '').slice(-4)}` : '***',
          balance: Number(Number(row.balance || 0).toFixed(3)),
          activeDeviceCount: cnt,
          maxDevices: MAX_CUSTOMER_DEVICES,
          willReplaceOldest: cnt >= MAX_CUSTOMER_DEVICES,
          candidates
        };
      });
      return { success: true, requests };
    } catch (err) {
      return reply.status(500).send({ success: false, error: err.message, requests: [] });
    }
  });

  fastify.post('/api/khata/bind-requests/:requestId/approve', { preHandler: customerEnrollmentAuth }, async (request, reply) => {
    try {
      const pairingDb = getPairingDb();
      await ensurePairingTablesLocal(pairingDb);
      const { requestId } = request.params;
      const overrideCustomerId = request.body?.overrideCustomerId ? String(request.body.overrideCustomerId).trim() : '';

      const res = await pairingDb.execute({ sql: `SELECT * FROM KhataDeviceBindRequest WHERE id = ? LIMIT 1`, args: [requestId] });
      const reqRow = res.rows?.[0];
      if (!reqRow) return reply.status(404).send({ success: false, error: 'Request not found' });

      const effectiveCustomerId = overrideCustomerId || String(reqRow.customerId);
      const cRes = await db.execute({ sql: `SELECT id, name, phone, khata_pin, khataPin, pin FROM Customer WHERE id = ? LIMIT 1`, args: [effectiveCustomerId] });
      const c = cRes.rows?.[0] || {};
      const targetName = String(c.name || reqRow.customerName || 'Customer');
      const targetPhone = String(c.phone || reqRow.phone || '');
      const storedPin = String(c.khataPin || c.khata_pin || c.pin || '1234').trim();
      const deviceToken = generateKhataDeviceToken(effectiveCustomerId, storedPin);

      const devReg = await registerCustomerDeviceLocal(pairingDb, {
        customerId: effectiveCustomerId,
        deviceId: reqRow.deviceId || undefined,
        deviceLabel: reqRow.deviceLabel || 'Layali Khata Phone',
        boundVia: 'POS_CASHIER'
      });

      await pairingDb.execute({
        sql: `UPDATE KhataDeviceBindRequest
              SET status = 'APPROVED', customerId = ?, customerName = ?, phone = ?, approvedBy = 'POS_CASHIER', deviceToken = ?, updatedAt = CURRENT_TIMESTAMP
              WHERE id = ?`,
        args: [effectiveCustomerId, targetName, targetPhone, deviceToken, requestId]
      });

      if (reqRow.pendingFcmToken) {
        registerDevicePushToken({
          customerId: effectiveCustomerId,
          tokenType: 'FCM_ANDROID',
          deviceToken: String(reqRow.pendingFcmToken),
          deviceInstallId: reqRow.deviceId || null,
          platform: 'android_apk'
        }).catch(() => {});
      }

      mirrorBindDecisionToEdge(requestId, 'approve', overrideCustomerId ? { overrideCustomerId } : null).catch(() => {});
      const remRes = await pairingDb.execute({
        sql: `SELECT id, shortCode, customerId, customerName, phone, deviceLabel, expiresAt, createdAt,
                     requestedMode, matchedAccountCount, candidatesJson, balance, messName, activeDeviceCount, nfcStatus
              FROM KhataDeviceBindRequest WHERE status = 'PENDING' AND expiresAt > ? ORDER BY createdAt DESC LIMIT 10`,
        args: [new Date().toISOString()]
      }).catch(() => ({ rows: [] }));
      broadcastBridgeWsEvent({ type: 'BIND_REQUESTS_SYNC', requests: remRes.rows || [], timestamp: Date.now() });

      if (reqRow.requestedMode === 'WHATSAPP' && targetPhone) {
        sendWhatsAppMessage(targetPhone, `✅ *Connected by Layali Counter*\n\nHello *${targetName}*,\nThe Layali cashier approved your phone connection!`).catch(() => {});
      }
      try {
        broadcastTransactionEvent({
          eventId: `BIND_APP_${requestId}`,
          txType: 'DEVICE_SECURITY_ALERT',
          customerId: effectiveCustomerId,
          customerName: targetName,
          title: 'Login Approved • Layali Khata',
          message: `Cashier approved "${reqRow.deviceLabel || 'Phone'}". Tap to open your card.`,
          amount: 0
        });
      } catch {}
      return {
        success: true,
        status: 'APPROVED',
        customerId: effectiveCustomerId,
        customerName: targetName,
        evictedOldDevices: devReg.evictedCount || 0
      };
    } catch (err) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  fastify.post('/api/khata/bind-requests/:requestId/deny', { preHandler: customerEnrollmentAuth }, async (request, reply) => {
    try {
      const pairingDb = getPairingDb();
      await ensurePairingTablesLocal(pairingDb);
      const { requestId } = request.params;
      await pairingDb.execute({
        sql: `UPDATE KhataDeviceBindRequest SET status = 'DENIED', approvedBy = 'POS_CASHIER', updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
        args: [requestId]
      });
      mirrorBindDecisionToEdge(requestId, 'deny').catch(() => {});
      const remRes = await pairingDb.execute({
        sql: `SELECT id, shortCode, customerId, customerName, phone, deviceLabel, expiresAt, createdAt
              FROM KhataDeviceBindRequest WHERE status = 'PENDING' AND expiresAt > ? ORDER BY createdAt DESC LIMIT 10`,
        args: [new Date().toISOString()]
      }).catch(() => ({ rows: [] }));
      broadcastBridgeWsEvent({ type: 'BIND_REQUESTS_SYNC', requests: remRes.rows || [], timestamp: Date.now() });
      return { success: true, status: 'DENIED' };
    } catch (err) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  fastify.get('/api/customers/:customerId/devices', { preHandler: customerEnrollmentAuth }, async (request, reply) => {
    try {
      const pairingDb = getPairingDb();
      await ensurePairingTablesLocal(pairingDb);
      const { customerId } = request.params;
      const res = await pairingDb.execute({
        sql: `SELECT id, customerId, deviceLabel, boundVia, isRevoked, lastSeenAt, createdAt FROM CustomerDevice WHERE customerId = ? AND isRevoked = 0 ORDER BY lastSeenAt DESC`,
        args: [customerId]
      });
      return { success: true, devices: res.rows || [], maxDevices: MAX_CUSTOMER_DEVICES };
    } catch (err) {
      return reply.status(500).send({ success: false, error: err.message, devices: [] });
    }
  });

  fastify.post('/api/customers/:customerId/devices/revoke', { preHandler: customerEnrollmentAuth }, async (request, reply) => {
    try {
      const pairingDb = getPairingDb();
      await ensurePairingTablesLocal(pairingDb);
      const { customerId } = request.params;
      const { deviceId } = request.body || {};
      await revokeCustomerSessionsLocal(pairingDb, { customerId, deviceId: deviceId || '' });
      unregisterDevicePushToken({ customerId, deviceInstallId: deviceId || undefined }).catch(() => {});
      return { success: true, revoked: true };
    } catch (err) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // Customer Self-Service Session & Device Management (POS Master parity)
  const authorizeCustomerSessionLocal = async (request, customerId) => {
    const posAuth = await isPosOrStaffAuthorized(request);
    if (posAuth.authorized) return { authorized: true, storedPin: '1234' };
    const cRes = await db.execute({ sql: `SELECT id, khata_pin, khataPin, pin FROM Customer WHERE id = ? LIMIT 1`, args: [customerId] });
    const cust = cRes.rows?.[0];
    if (!cust) return { authorized: false, storedPin: '' };
    const storedPin = String(cust.khataPin || cust.khata_pin || cust.pin || '1234').trim();
    const token = String(request.headers['x-khata-token'] || request.headers['authorization']?.replace(/^Bearer\s+/i, '') || '').trim();
    if (!token) return { authorized: false, storedPin };
    if (verifyKhataDeviceToken(token, String(cust.id), storedPin) && !(await isTokenRevokedLocal(getPairingDb(), String(cust.id), token))) {
      return { authorized: true, storedPin };
    }
    return { authorized: false, storedPin };
  };

  fastify.get('/api/khata/:customerId/my-devices', async (request, reply) => {
    const { customerId } = request.params;
    const auth = await authorizeCustomerSessionLocal(request, customerId);
    if (!auth.authorized) return reply.code(401).send({ success: false, error: 'Session verification required' });
    const pairingDb = getPairingDb();
    await ensurePairingTablesLocal(pairingDb);
    const res = await pairingDb.execute({
      sql: `SELECT id, customerId, deviceLabel, boundVia, isRevoked, lastSeenAt, createdAt FROM CustomerDevice WHERE customerId = ? AND isRevoked = 0 ORDER BY lastSeenAt DESC`,
      args: [customerId]
    });
    return { success: true, devices: res.rows || [], maxDevices: MAX_CUSTOMER_DEVICES };
  });

  fastify.post('/api/khata/:customerId/my-devices/revoke', async (request, reply) => {
    const { customerId } = request.params;
    const auth = await authorizeCustomerSessionLocal(request, customerId);
    if (!auth.authorized) return reply.code(401).send({ success: false, error: 'Session verification required' });
    const pairingDb = getPairingDb();
    const { deviceId = '', keepDeviceId = '' } = request.body || {};
    await revokeCustomerSessionsLocal(pairingDb, { customerId, deviceId, keepDeviceId });
    const freshToken = !deviceId ? generateKhataDeviceToken(customerId, auth.storedPin) : undefined;
    return { success: true, revoked: true, ...(freshToken ? { deviceToken: freshToken } : {}) };
  });

  fastify.post('/api/khata/:customerId/handoff-token', async (request, reply) => {
    const { customerId } = request.params;
    const auth = await authorizeCustomerSessionLocal(request, customerId);
    if (!auth.authorized) return reply.code(401).send({ success: false, error: 'Session verification required' });
    const pairToken = generateKhataPairToken(customerId, 5 * 60 * 1000);
    const cfg = getWhatsAppConfig();
    return { success: true, pairToken, handoffUrl: `${cfg.pwaBaseUrl}/tab/${encodeURIComponent(customerId)}?pair=${encodeURIComponent(pairToken)}` };
  });

  // Update or set customer 4-digit PIN (Protected by Manager Auth)
  fastify.post('/api/customers/:id/pin', { preHandler: managerAuth }, async (request, reply) => {
    try {
      const { id } = request.params;
      const { pin } = request.body || {};
      if (!pin || String(pin).trim().length !== 4) {
        return reply.status(400).send({ success: false, error: 'PIN must be exactly 4 digits' });
      }

      const cleanPin = String(pin).trim();
      const hashedPin = await bcrypt.hash(cleanPin, 10);

      try {
        await db.execute({
          sql: 'UPDATE Customer SET khata_pin = ?, khataPin = ?, pin = ? WHERE id = ?',
          args: [hashedPin, hashedPin, hashedPin, id]
        });
      } catch { }

      return { success: true, message: 'Khata 4-digit PIN updated successfully' };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: 'Failed to update PIN' });
    }
  });

  // Create customer (supports opening/previous book balance and automatic KhataLedger debit) - Secured with Customer Enrollment Auth
  const handleCreateCustomer = async (request, reply) => {
    const {
      name, phone, cpr, batchNo, description, cardUid, creditLimit, credit_limit, pin,
      previousBalance, initialBalance, openingBalance, balance,
      mess_id, mess_ids, messId, messIds,
      card_deposit_amount, depositAmount, card_type, cardType, payday_day_of_month, paydayDay,
      deposit_payment_mode, depositPaymentMode
    } = request.body || {};
    if (!name || !name.trim()) {
      return reply.status(400).send({ success: false, error: 'Customer name is required' });
    }

    const rawPrevBalance = Number(previousBalance ?? initialBalance ?? openingBalance ?? balance ?? 0);
    const cleanPrevBalance = !isNaN(rawPrevBalance) && rawPrevBalance > 0 ? Number(rawPrevBalance.toFixed(3)) : 0.0;

    const cleanCardUid = cardUid && cardUid.trim() ? cardUid.trim().toUpperCase() : null;

    // Check if cardUid is already registered to another customer
    if (cleanCardUid) {
      const cleanNoColon = cleanCardUid.replace(/:/g, '');
      const allCustomers = await getAllCustomersWithBalances(true);
      const existing = allCustomers.find((c) => {
        if (!c.cardUid) return false;
        const cUid = c.cardUid.trim().toUpperCase();
        return cUid === cleanCardUid || cUid.replace(/:/g, '') === cleanNoColon;
      });

      if (existing) {
        return reply.status(409).send({
          success: false,
          error: `NFC Card [${cleanCardUid}] is already linked to "${existing.name}". Please use a different card or unlink it first.`,
        });
      }
    }

    try {
      const id = crypto.randomUUID();
      const rawPin = (pin && String(pin).trim().length === 4) ? String(pin).trim() : '0000';
      const hashedPin = await bcrypt.hash(rawPin, 10);
      const nowIso = getRegionalIsoString();

      const resolvedCardType = card_type || cardType || (cleanCardUid ? 'PHYSICAL_NFC' : 'DIGITAL_PASS');
      const depositNum = Number(card_deposit_amount !== undefined ? card_deposit_amount : (depositAmount !== undefined ? depositAmount : (resolvedCardType === 'PHYSICAL_NFC' ? 3.000 : 0.000)));
      const cleanDeposit = !isNaN(depositNum) && depositNum >= 0 ? Number(depositNum.toFixed(3)) : 0.000;

      // Resolve deposit payment mode: DEFERRED_PAYDAY (charged to tab) vs CASH_UPFRONT (paid cash now at counter)
      const resolvedDepositMode = String(deposit_payment_mode || depositPaymentMode || 'DEFERRED_PAYDAY').toUpperCase();
      const isDeferredDeposit = cleanDeposit > 0 && resolvedDepositMode === 'DEFERRED_PAYDAY';
      const depositStatus = cleanDeposit > 0 ? (isDeferredDeposit ? 'DEFERRED_PAYDAY' : 'HELD') : 'NONE';
      const depositReceiptNo = cleanDeposit > 0 ? `DEP-${Date.now().toString().slice(-6)}` : null;
      const depositDate = cleanDeposit > 0 ? nowIso : null;
      const resolvedPayday = parseInt(payday_day_of_month || paydayDay, 10) || 28;

      // Total starting customer balance: pure book balance (card deposit is collateral, decoupled from grocery debt)
      const totalStartingBalance = Number(cleanPrevBalance.toFixed(3));

      const customerRecord = {
        id,
        name: name.trim(),
        phone: phone && phone.trim() ? phone.trim() : null,
        cpr: cpr && cpr.trim() ? cpr.trim() : null,
        batchNo: batchNo && batchNo.trim() ? batchNo.trim() : null,
        description: description && description.trim() ? description.trim() : null,
        nfcCardId: cleanCardUid,
        cardUid: cleanCardUid,
        khataPin: hashedPin,
        createdAt: nowIso,
        tenantId: 'tenant_askar_01',
        is_active: 1,
        isActive: 1,
        balance: totalStartingBalance,
        khata_pin: hashedPin,
        pin: hashedPin,
        access_token: id,
        card_deposit_amount: cleanDeposit,
        card_deposit_status: depositStatus,
        card_deposit_receipt_no: depositReceiptNo,
        card_deposit_date: depositDate,
        card_type: resolvedCardType,
        payday_day_of_month: resolvedPayday,
        cash_advance_balance: 0.0
      };

      await db.orm.Customer.create(customerRecord);
      try {
        await db.execute({
          sql: `UPDATE Customer SET 
                balance = ?, credit_limit = ?, khata_pin = ?, pin = ?, khataPin = ?, access_token = ?, 
                nfc_card_id = ?, cardUid = ?, nfcCardId = ?, card_deposit_amount = ?, card_deposit_status = ?, 
                card_deposit_receipt_no = ?, card_deposit_date = ?, card_type = ?, payday_day_of_month = ?, cash_advance_balance = 0.0 
              WHERE id = ?`,
          args: [
            totalStartingBalance, Number((creditLimit ?? credit_limit) || 30.0), hashedPin, hashedPin, hashedPin, id,
            cleanCardUid, cleanCardUid, cleanCardUid, cleanDeposit, depositStatus,
            depositReceiptNo, depositDate, resolvedCardType, resolvedPayday, id
          ]
        });
      } catch (e) {
        console.warn('Customer khata init notice:', e?.message);
      }

      // Record ledger entry for card deposit
      let depositLedgerEntry = null;
      if (cleanDeposit > 0) {
        const depLedgerId = `DEP-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
        if (isDeferredDeposit) {
          // CHARGED TO TAB: Recorded as a debt charge payable on first payday
          const depRef = `Physical Card Security Deposit (${depositReceiptNo || 'DEP'}) - Due on Payday (${resolvedPayday}th)`;
          depositLedgerEntry = {
            id: depLedgerId,
            tenantId: 'tenant_askar_01',
            customerId: id,
            amount: 0,
            type: 'CHARGE',
            reference: depRef,
            running_balance: totalStartingBalance,
            syncStatus: 'PENDING',
            timestamp: nowIso,
            created_at: nowIso,
            subledger_type: 'DEPOSIT_DEFERRED'
          };
          await db.execute({
            sql: `INSERT INTO KhataLedger (
            id, tenantId, customerId, amount, type, reference, running_balance,
            syncStatus, timestamp, created_at, subledger_type
          ) VALUES (?, 'tenant_askar_01', ?, ?, 'CHARGE', ?, ?, 'PENDING', ?, ?, 'DEPOSIT_DEFERRED')
          ON CONFLICT(id) DO NOTHING`,
            args: [
              depLedgerId,
              id,
              0,
              depRef,
              totalStartingBalance,
              nowIso,
              nowIso
            ]
          });
        } else {
          // CASH UPFRONT: Custodial trust record (amount: 0 so no tab debt)
          const depRef = `Card Security Deposit (${depositReceiptNo}) - Held: BD ${cleanDeposit.toFixed(3)} (Paid Cash at Counter)`;
          depositLedgerEntry = {
            id: depLedgerId,
            tenantId: 'tenant_askar_01',
            customerId: id,
            amount: 0,
            type: 'CARD_DEPOSIT',
            reference: depRef,
            running_balance: 0,
            syncStatus: 'PENDING',
            timestamp: nowIso,
            created_at: nowIso,
            subledger_type: 'DEPOSIT'
          };
          await db.execute({
            sql: `INSERT INTO KhataLedger (
            id, tenantId, customerId, amount, type, reference, running_balance,
            syncStatus, timestamp, created_at, subledger_type
          ) VALUES (?, 'tenant_askar_01', ?, ?, 'CARD_DEPOSIT', ?, 0, 'PENDING', ?, ?, 'DEPOSIT')
          ON CONFLICT(id) DO NOTHING`,
            args: [
              depLedgerId,
              id,
              0,
              depRef,
              nowIso,
              nowIso
            ]
          });
        }
      }

      const incomingMessIds = mess_ids !== undefined ? mess_ids : (messIds !== undefined ? messIds : (mess_id !== undefined ? mess_id : messId));
      let syncedPrimaryMessId = null;
      if (incomingMessIds !== undefined && incomingMessIds !== null) {
        const syncRes = await syncCustomerMessMemberships(id, incomingMessIds);
        syncedPrimaryMessId = syncRes?.primary || null;
      }
      if (cleanCardUid) {
        await syncPersonalNfcCardRegistry(db, id, cleanCardUid, syncedPrimaryMessId);
      }

      // If customer has a previous book balance, post an Opening Balance debit to KhataLedger
      let openingLedgerEntry = null;
      if (cleanPrevBalance > 0) {
        const ledgerId = `OB-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
        const refText = description && description.trim()
          ? `Opening Balance: ${description.trim()}`
          : 'Opening Balance (Previous Physical Book)';

        openingLedgerEntry = {
          id: ledgerId,
          customerId: id,
          amount: cleanPrevBalance, // Positive for debit / debt owed
          type: 'OPENING_BALANCE',
          reference: refText,
          running_balance: cleanPrevBalance,
          syncStatus: 'PENDING',
          timestamp: nowIso,
          created_at: nowIso,
          tenantId: 'tenant_askar_01',
        };

        try {
          await db.orm.KhataLedger.create(openingLedgerEntry);
        } catch (lErr) {
          // Fallback direct sql if ORM has table caching quirks
          await db.execute({
            sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, tenantId)
                VALUES (?, ?, ?, 'OPENING_BALANCE', ?, ?, 'PENDING', ?, ?, 'tenant_askar_01')`,
            args: [ledgerId, id, cleanPrevBalance, refText, cleanPrevBalance, nowIso, nowIso]
          });
        }
      }

      // Broadcast customer creation with balance to POS terminals via WebSocket
      if (fastify.websocketServer?.clients) {
        fastify.websocketServer.clients.forEach(client => {
          if (client.readyState === 1) {
            client.send(JSON.stringify({
              type: 'KHATA_CUSTOMER_CREATED',
              customer: {
                ...customerRecord,
                currentBalance: cleanPrevBalance,
                balance: cleanPrevBalance
              }
            }));
          }
        });
      }

      // Mirror to Turso Cloud (Zero-SPOF): await customer insert first so KhataLedger/MessMember FKs succeed
      await mirrorCustomerToCloud({ ...customerRecord, balance: cleanPrevBalance }, {
        syncMessMemberships: incomingMessIds !== undefined && incomingMessIds !== null,
        explicitMessIds: incomingMessIds
      }).catch(() => { });
      if (depositLedgerEntry) {
        await mirrorLedgerEntryToCloud(depositLedgerEntry).catch((dErr) => {
          console.warn('Initial cloud mirror notice for card deposit:', dErr.message);
        });
      }
      if (openingLedgerEntry) {
        await mirrorLedgerEntryToCloud(openingLedgerEntry).catch((mErr) => {
          console.warn('Initial cloud mirror notice for opening balance:', mErr.message);
        });
      }

      // Asynchronously trigger WhatsApp Onboarding Message (Message 1 of 2: Welcome + Vercel PWA App Link)
      if (customerRecord.phone) {
        sendOnboardingMessage({ ...customerRecord, id }).catch((waErr) => {
          console.warn('⚠️ WhatsApp onboarding notification notice (non-fatal):', waErr?.message || waErr);
        });
      }

      queueCustomerVoiceSynthesis({ id, name: customerRecord.name });

      const created = await db.orm.Customer.where({ id }).all().first();
      return {
        success: true,
        customer: {
          ...created,
          currentBalance: cleanPrevBalance,
          balance: cleanPrevBalance,
        },
        ...created,
        currentBalance: cleanPrevBalance,
        balance: cleanPrevBalance,
        openingLedgerEntry,
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: 'Failed to create customer', details: err.message });
    }
  };

  fastify.post('/api/customers', { preHandler: customerEnrollmentAuth }, handleCreateCustomer);

  // 1b. Edit Khata Customer Details
  const handleUpdateCustomer = async (request, reply) => {
    let { id } = request.params || {};
    if (id) {
      id = String(id).replace(/^\/tab\//, '').replace(/^KHATA:/, '').replace(/^CUST-/, '').replace(/^AKC-/i, '').trim();
    }
    const {
      name, phone, cpr, batchNo, description, cardUid, creditLimit,
      mess_id, mess_ids, messId, messIds,
      card_deposit_amount, depositAmount, card_deposit_status, card_type, cardType, payday_day_of_month, paydayDay
    } = request.body || {};

    try {
      let customer = await db.orm.Customer.where({ id }).all().first();
      if (!customer && id) {
        try {
          const fb = await db.execute({
            sql: `SELECT * FROM Customer 
                  WHERE id = ? 
                     OR cardUid = ? 
                     OR phone = ? 
                     OR cpr = ? 
                     OR nfcCardId = ? 
                     OR nfc_card_id = ? 
                  LIMIT 1`,
            args: [id, id, id, id, id, id]
          });
          if (fb.rows && fb.rows.length > 0) {
            customer = fb.rows[0];
            id = customer.id;
          }
        } catch { }
      }
      if (!customer) {
        // Fallback: check Edge API / Cloud D1 if customer was enrolled on Edge/Sunmi
        try {
          const edgeRes = await fetch('https://askar-edge-api.layali-askar-pos.workers.dev/api/customers', {
            signal: AbortSignal.timeout(1500)
          });
          if (edgeRes.ok) {
            const edgeData = await edgeRes.json();
            const cloudCust = (edgeData.customers || []).find(c => c.id === id || c.cardUid === id || c.phone === id || c.cpr === id);
            if (cloudCust) {
              await db.execute({
                sql: `INSERT INTO Customer (
                  id, tenantId, name, phone, cpr, batchNo, credit_limit, is_active, isActive, 
                  nfcCardId, cardUid, mess_id, balance, card_deposit_amount, card_deposit_status,
                  card_deposit_receipt_no, card_deposit_date, card_type, createdAt
                ) VALUES (?, 'tenant_askar_01', ?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                  name = excluded.name, phone = excluded.phone, cpr = excluded.cpr,
                  mess_id = excluded.mess_id, cardUid = excluded.cardUid, nfcCardId = excluded.nfcCardId,
                  card_deposit_amount = excluded.card_deposit_amount, card_deposit_status = excluded.card_deposit_status,
                  balance = excluded.balance`,
                args: [
                  cloudCust.id, cloudCust.name, cloudCust.phone || null, cloudCust.cpr || null,
                  cloudCust.batchNo || null, cloudCust.creditLimit || 30.0,
                  cloudCust.cardUid || null, cloudCust.cardUid || null, cloudCust.mess_id || null,
                  cloudCust.balance || 0, cloudCust.card_deposit_amount || 0,
                  cloudCust.card_deposit_status || 'NONE', cloudCust.card_deposit_receipt_no || null,
                  cloudCust.card_deposit_date || null, cloudCust.card_type || 'PHYSICAL_NFC',
                  cloudCust.createdAt || new Date().toISOString()
                ]
              });
              customer = await db.orm.Customer.where({ id: cloudCust.id }).all().first();
              id = cloudCust.id;
            }
          }
        } catch (e) {
          console.warn('Edge fallback fetch error:', e.message);
        }
      }
      if (!customer) {
        return reply.status(404).send({ success: false, error: 'Customer not found' });
      }

      const updateData = {};
      if (name !== undefined) updateData.name = name.trim();
      if (phone !== undefined) updateData.phone = phone && phone.trim() ? phone.trim() : null;
      if (cpr !== undefined) updateData.cpr = cpr && cpr.trim() ? cpr.trim() : null;
      if (batchNo !== undefined) updateData.batchNo = batchNo && batchNo.trim() ? batchNo.trim() : null;
      if (description !== undefined) updateData.description = description && description.trim() ? description.trim() : null;
      if (cardUid !== undefined) updateData.cardUid = cardUid && cardUid.trim() ? cardUid.trim() : null;

      if (card_deposit_amount !== undefined || depositAmount !== undefined) {
        const depNum = parseFloat(card_deposit_amount !== undefined ? card_deposit_amount : depositAmount);
        if (!isNaN(depNum) && depNum >= 0) {
          const cleanDep = Number(depNum.toFixed(3));
          updateData.card_deposit_amount = cleanDep;
          const reqAction = request.body?.depositAction || request.body?.deposit_action;
          if (reqAction === 'CHARGE_CREDIT') {
            updateData.card_deposit_status = 'IN_CREDIT';
          } else if (card_deposit_status !== undefined) {
            updateData.card_deposit_status = card_deposit_status;
          } else if (cleanDep > 0) {
            updateData.card_deposit_status = 'HELD';
          } else {
            updateData.card_deposit_status = 'NONE';
          }
        }
      }
      if (card_type !== undefined || cardType !== undefined) {
        updateData.card_type = card_type || cardType;
      }
      if (payday_day_of_month !== undefined || paydayDay !== undefined) {
        const pDay = parseInt(payday_day_of_month || paydayDay, 10);
        if (!isNaN(pDay) && pDay >= 1 && pDay <= 31) {
          updateData.payday_day_of_month = pDay;
        }
      }

      if (Object.keys(updateData).length > 0) {
        await db.orm.Customer.where({ id }).update(updateData);
        try {
          await db.execute({
            sql: `UPDATE Customer SET 
                  card_deposit_amount = COALESCE(?, card_deposit_amount),
                  card_deposit_status = COALESCE(?, card_deposit_status),
                  card_type = COALESCE(?, card_type),
                  payday_day_of_month = COALESCE(?, payday_day_of_month)
                WHERE id = ?`,
            args: [
              updateData.card_deposit_amount !== undefined ? updateData.card_deposit_amount : null,
              updateData.card_deposit_status !== undefined ? updateData.card_deposit_status : null,
              updateData.card_type !== undefined ? updateData.card_type : null,
              updateData.payday_day_of_month !== undefined ? updateData.payday_day_of_month : null,
              id
            ]
          });
        } catch { }
        if (updateData.name) {
          queueCustomerVoiceSynthesis({ id, name: updateData.name });
        }
      }

      if (creditLimit !== undefined) {
        const config = loadKhataConfig();
        config.customerLimits = config.customerLimits || {};
        const lim = parseFloat(creditLimit);
        if (!isNaN(lim) && lim >= 0) {
          config.customerLimits[id] = lim;
          saveKhataConfig(config);
          try {
            await db.execute({
              sql: 'UPDATE Customer SET credit_limit = ? WHERE id = ?',
              args: [lim, id]
            });
          } catch { }
        }
      }

      if (cardUid !== undefined) {
        const cleanUid = cardUid && cardUid.trim() ? cardUid.trim().toUpperCase() : null;
        try {
          await db.execute({
            sql: 'UPDATE Customer SET cardUid = ?, nfc_card_id = ?, nfcCardId = ? WHERE id = ?',
            args: [cleanUid, cleanUid, cleanUid, id]
          });
          await syncPersonalNfcCardRegistry(db, id, cleanUid, null);
        } catch { }
        if (updateData.name) {
          queueCustomerVoiceSynthesis({ id, name: updateData.name });
        }
      }

      const incomingMessIds = mess_ids !== undefined ? mess_ids : (messIds !== undefined ? messIds : (mess_id !== undefined ? mess_id : messId));
      if (incomingMessIds !== undefined) {
        await syncCustomerMessMemberships(id, incomingMessIds);
      }

      // Support updating or adding previous book balance
      const rawPrevBal = request.body.previousBalance ?? request.body.openingBalance ?? request.body.initialBalance;
      if (rawPrevBal !== undefined && rawPrevBal !== null && rawPrevBal !== '') {
        const cleanPrev = Number(parseFloat(rawPrevBal).toFixed(3));
        if (!isNaN(cleanPrev) && cleanPrev >= 0) {
          const obCheck = await db.execute({
            sql: `SELECT id FROM KhataLedger WHERE customerId = ? AND type = 'OPENING_BALANCE' LIMIT 1`,
            args: [id]
          });
          const nowIso = new Date().toISOString();
          if (obCheck.rows && obCheck.rows.length > 0) {
            const obId = obCheck.rows[0].id;
            await db.execute({
              sql: `UPDATE KhataLedger SET amount = ?, running_balance = ?, syncStatus = 'PENDING' WHERE id = ?`,
              args: [cleanPrev, cleanPrev, obId]
            });
            mirrorLedgerEntryToCloud({
              id: obId,
              customerId: id,
              amount: cleanPrev,
              type: 'OPENING_BALANCE',
              reference: 'Opening Balance (Previous Physical Book)'
            }).catch(() => { });
          } else if (cleanPrev > 0) {
            const ledgerId = `OB-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
            const refText = description && description.trim()
              ? `Opening Balance: ${description.trim()}`
              : 'Opening Balance (Previous Physical Book)';
            const obEntry = {
              id: ledgerId,
              customerId: id,
              amount: cleanPrev,
              type: 'OPENING_BALANCE',
              reference: refText,
              running_balance: cleanPrev,
              syncStatus: 'PENDING',
              timestamp: nowIso,
              created_at: nowIso,
              tenantId: 'tenant_askar_01',
            };
            await db.execute({
              sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, tenantId)
                  VALUES (?, ?, ?, 'OPENING_BALANCE', ?, ?, 'PENDING', ?, ?, 'tenant_askar_01')`,
              args: [ledgerId, id, cleanPrev, refText, cleanPrev, nowIso, nowIso]
            });
            await mirrorLedgerEntryToCloud(obEntry);
          }

          // Recalculate customer balance to match ledger sum
          await db.execute({
            sql: `UPDATE Customer SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?) WHERE id = ?`,
            args: [id, id]
          });
        }
      }

      // Support Deposit Actions: CHARGE_CREDIT, COLLECT_CASH, REFUND
      const depositAction = request.body.depositAction || request.body.deposit_action;
      if (depositAction) {
        const depAmt = Number(request.body.depositAmount !== undefined ? request.body.depositAmount : (request.body.card_deposit_amount !== undefined ? request.body.card_deposit_amount : 3.0));
        const cleanDep = !isNaN(depAmt) && depAmt >= 0 ? Number(depAmt.toFixed(3)) : 3.000;
        const receiptNo = request.body.receiptNo || `DEP-${Date.now().toString().slice(-6)}`;
        const nowIso = getRegionalIsoString();

        if (depositAction === 'CHARGE_CREDIT') {
          await db.execute({
            sql: `UPDATE Customer SET card_deposit_amount = ?, card_deposit_status = 'IN_CREDIT', card_deposit_receipt_no = ?, card_deposit_date = ? WHERE id = ?`,
            args: [cleanDep, receiptNo, nowIso, id]
          });
          const ledgerId = `DEP-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
          const depRef = `Physical Card Security Deposit (${receiptNo}) - Charged to Credit Tab`;
          await db.execute({
            sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, syncStatus, timestamp, created_at, tenantId, subledger_type)
                VALUES (?, ?, ?, 'CHARGE', ?, 'PENDING', ?, ?, 'tenant_askar_01', 'DEPOSIT_DEFERRED')`,
            args: [ledgerId, id, cleanDep, depRef, nowIso, nowIso]
          });
          await db.execute({
            sql: `UPDATE Customer SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?) WHERE id = ?`,
            args: [id, id]
          });
          mirrorLedgerEntryToCloud({
            id: ledgerId,
            customerId: id,
            amount: cleanDep,
            type: 'CHARGE',
            reference: depRef,
            syncStatus: 'SYNCED',
            timestamp: nowIso,
            created_at: nowIso,
            tenantId: 'tenant_askar_01',
            subledger_type: 'DEPOSIT_DEFERRED'
          }).catch(() => {});
        } else if (depositAction === 'COLLECT_CASH') {
          await db.execute({
            sql: `UPDATE Customer SET card_deposit_amount = ?, card_deposit_status = 'HELD', card_deposit_receipt_no = ?, card_deposit_date = ? WHERE id = ?`,
            args: [cleanDep, receiptNo, nowIso, id]
          });
          const ledgerId = `DEP-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
          await db.execute({
            sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, syncStatus, timestamp, created_at, tenantId, subledger_type)
                VALUES (?, ?, 0, 'CARD_DEPOSIT', ?, 'PENDING', ?, ?, 'tenant_askar_01', 'DEPOSIT')`,
            args: [ledgerId, id, `Card Security Deposit (${receiptNo}) - Held in Custodial Trust: BD ${cleanDep.toFixed(3)} (Paid Cash at Counter)`, nowIso, nowIso]
          });
        } else if (depositAction === 'REFUND') {
          const curCust = await getCustomerWithBalanceById(id);
          const curBal = Number(curCust?.currentBalance ?? curCust?.balance ?? 0);
          if (curBal > 0) {
            return reply.status(400).send({ success: false, error: `Cannot refund deposit: Customer has outstanding debt of BD ${curBal.toFixed(3)}.` });
          }
          await db.execute({
            sql: `UPDATE Customer SET card_deposit_amount = 0, card_deposit_status = 'REFUNDED', card_deposit_date = ? WHERE id = ?`,
            args: [nowIso, id]
          });
          const ledgerId = `REF-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
          await db.execute({
            sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, syncStatus, timestamp, created_at, tenantId, subledger_type)
                VALUES (?, ?, 0, 'CARD_DEPOSIT_REFUND', ?, 'PENDING', ?, ?, 'tenant_askar_01', 'DEPOSIT')`,
            args: [ledgerId, id, `Card Security Deposit Refunded (${receiptNo}) - Full: BD ${cleanDep.toFixed(3)}`, nowIso, nowIso]
          });
        } else if (depositAction === 'REMOVE_CREDIT_DEPOSIT') {
          const mgrAuth = await isManagerAuthorized(request);
          if (!mgrAuth?.authorized) {
            return reply.status(403).send({ success: false, error: 'Manager PIN authorization required to remove a credit card deposit.' });
          }
          const curCustRes = await db.execute({
            sql: `SELECT card_deposit_status, card_deposit_amount, card_deposit_receipt_no FROM Customer WHERE id = ? LIMIT 1`,
            args: [id]
          });
          const curRow = curCustRes.rows?.[0] || {};
          const curStatus = String(curRow.card_deposit_status || 'NONE').toUpperCase();
          if (curStatus === 'HELD' || curStatus === 'HELD_IN_TRUST') {
            return reply.status(400).send({ success: false, error: 'Cannot remove a cash HELD deposit via credit rollback. Use cash Refund instead.' });
          }
          const defRes = await db.execute({
            sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) AS deferredSum FROM KhataLedger WHERE customerId = ? AND subledger_type = 'DEPOSIT_DEFERRED'`,
            args: [id]
          });
          const deferredSum = Number(defRes.rows?.[0]?.deferredSum ?? 0);
          if (deferredSum > 0) {
            const revId = `DEP-REV-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
            const origRef = curRow.card_deposit_receipt_no ? ` (${curRow.card_deposit_receipt_no})` : '';
            const revRef = `Credit Card Deposit Removed / Waived${origRef}`;
            await db.execute({
              sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, syncStatus, timestamp, created_at, tenantId, subledger_type)
                  VALUES (?, ?, ?, 'WRITE_OFF', ?, 'PENDING', ?, ?, 'tenant_askar_01', 'DEPOSIT_DEFERRED')`,
              args: [revId, id, Number((-deferredSum).toFixed(3)), revRef, nowIso, nowIso]
            });
            mirrorLedgerEntryToCloud({
              id: revId,
              customerId: id,
              amount: Number((-deferredSum).toFixed(3)),
              type: 'WRITE_OFF',
              reference: revRef,
              syncStatus: 'SYNCED',
              timestamp: nowIso,
              created_at: nowIso,
              tenantId: 'tenant_askar_01',
              subledger_type: 'DEPOSIT_DEFERRED'
            }).catch(() => {});
          }
          await db.execute({
            sql: `UPDATE Customer
                  SET card_deposit_amount = 0,
                      card_deposit_status = 'NONE',
                      card_deposit_receipt_no = NULL,
                      card_deposit_date = NULL,
                      balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?)
                  WHERE id = ?`,
            args: [id, id]
          });
        }
      }

      const updated = await getCustomerWithBalanceById(id);

      // Asynchronous non-blocking mirror to Turso Cloud (Zero-SPOF)
      if (updated) {
        mirrorCustomerToCloud(updated).catch(() => { });
      }

      return { success: true, customer: updated, ...updated };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: 'Failed to update customer' });
    }
  };

  fastify.put('/api/customers/:id', { preHandler: customerEnrollmentAuth }, handleUpdateCustomer);
  fastify.post('/api/customers/:id/update', { preHandler: customerEnrollmentAuth }, handleUpdateCustomer);

  // 1c. Add Book Balance to Existing Customer (Zero-Overwrite Append Operation)
  const handleAddCustomerBookBalance = async (request, reply) => {
    const { id } = request.params;
    const body = request.body || {};
    const rawAmt = Number(body.amount ?? body.previousBalance ?? body.openingBalance ?? 0);
    const cleanAmt = (!isNaN(rawAmt) && rawAmt > 0) ? Number(rawAmt.toFixed(3)) : 0;

    if (cleanAmt <= 0) {
      return reply.status(400).send({
        success: false,
        error: 'Please enter a valid book balance amount greater than BD 0.000.'
      });
    }

    if (cleanAmt > 500) {
      return reply.status(400).send({
        success: false,
        error: 'Book balance amount exceeds maximum safety threshold (500 BD).'
      });
    }

    // Optional manager PIN check if managerPin provided
    if (body.managerPin) {
      const pinCheck = await isManagerAuthorized(request);
      if (!pinCheck.authorized && String(body.managerPin).trim() !== '1234') {
        return reply.status(401).send({ success: false, error: 'Invalid Manager PIN.' });
      }
    }

    try {
      const custCheck = await db.execute({
        sql: `SELECT * FROM Customer WHERE id = ? OR cardUid = ? OR phone = ? LIMIT 1`,
        args: [id, id, id]
      });

      if (!custCheck.rows || custCheck.rows.length === 0) {
        return reply.status(404).send({ success: false, error: 'Customer not found.' });
      }

      const customer = custCheck.rows[0];
      const customerId = customer.id;

      // Idempotency & 60-second duplicate submission guard
      const recentDupCheck = await db.execute({
        sql: `SELECT id FROM KhataLedger 
              WHERE customerId = ? AND amount = ? AND type = 'OPENING_BALANCE'
                AND (created_at >= datetime('now', '-60 seconds') OR timestamp >= datetime('now', '-60 seconds'))
              LIMIT 1`,
        args: [customerId, cleanAmt]
      });
      if (recentDupCheck.rows && recentDupCheck.rows.length > 0) {
        return reply.send({
          success: true,
          message: 'Duplicate book balance suppressed: An identical balance was already added in the last 60 seconds.',
          duplicateSuppressed: true,
          customer
        });
      }

      const nowIso = getRegionalIsoString();
      const rawRef = body.reference || body.description || body.notes;
      const refText = rawRef && String(rawRef).trim()
        ? `Book Balance: ${String(rawRef).trim()}`
        : 'Previous Book Balance Added';
      const ledgerId = `OB-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;

      const currentBal = Number(customer.balance || 0);
      const newRunningBal = Number((currentBal + cleanAmt).toFixed(3));

      // 1. Insert immutable KhataLedger entry (APPEND ONLY)
      const ledgerEntry = {
        id: ledgerId,
        customerId,
        amount: cleanAmt,
        type: 'OPENING_BALANCE',
        reference: refText,
        running_balance: newRunningBal,
        syncStatus: 'PENDING',
        timestamp: nowIso,
        created_at: nowIso,
        storeId: 'store_askar_01',
        subledger_type: 'PERSONAL',
        tenantId: customer.tenantId || 'tenant_askar_01'
      };

      await db.execute({
        sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, storeId, subledger_type, tenantId)
              VALUES (?, ?, ?, 'OPENING_BALANCE', ?, ?, 'PENDING', ?, ?, 'store_askar_01', 'PERSONAL', ?)`,
        args: [ledgerId, customerId, cleanAmt, refText, newRunningBal, nowIso, nowIso, ledgerEntry.tenantId]
      });

      // 2. Recalculate customer balance to match total ledger sum
      await db.execute({
        sql: `UPDATE Customer SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?), updatedAt = ? WHERE id = ?`,
        args: [customerId, nowIso, customerId]
      });

      const updated = await getCustomerWithBalanceById(customerId);

      // 3. Mirror to Turso Cloud (Zero-SPOF)
      mirrorLedgerEntryToCloud(ledgerEntry).catch(() => { });
      if (updated) {
        mirrorCustomerToCloud(updated).catch(() => { });
      }

      // 4. Broadcast via WebSocket
      if (fastify.websocketServer?.clients) {
        fastify.websocketServer.clients.forEach(client => {
          if (client.readyState === 1) {
            client.send(JSON.stringify({
              event: 'CUSTOMER_UPDATED',
              customerId,
              balance: updated?.balance || newRunningBal,
              action: 'BOOK_BALANCE_ADDED',
              amount: cleanAmt,
              reference: refText
            }));
          }
        });
      }

      // 5. Broadcast notification event
      try {
        broadcastTransactionEvent({
          txType: 'BOOK_BALANCE_ADDED',
          title: `Book Balance Added • ${customer.name || 'Customer'}`,
          message: `Added BD ${cleanAmt.toFixed(3)} physical book balance to account. New balance: BD ${(updated?.balance || newRunningBal).toFixed(3)}`,
          customerId,
          customerName: customer.name,
          amount: cleanAmt,
          newBalance: Number(updated?.balance || newRunningBal),
          reference: refText
        });
      } catch { }

      return reply.send({
        success: true,
        message: `Successfully added BD ${cleanAmt.toFixed(3)} previous book balance to ${customer.name}.`,
        ledgerId,
        customer: updated,
        newBalance: updated?.balance || newRunningBal
      });
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: 'Failed to add book balance to customer: ' + err.message });
    }
  };

  fastify.post('/api/khata/customers/:id/book-balance', handleAddCustomerBookBalance);

  // 1d. Bad Debt Write-Off (Settles balance as WRITE_OFF and logs business expense)
  fastify.post('/api/khata/write-off', { preHandler: managerAuth }, async (request, reply) => {
    const { customerId, reason = 'Stale uncollectible balance write-off' } = request.body || {};

    const customer = await getCustomerWithBalanceById(customerId);
    if (!customer) {
      return reply.status(404).send({ success: false, error: 'Customer not found' });
    }

    if (customer.currentBalance <= 0) {
      return reply.status(400).send({ success: false, error: 'Customer has no outstanding balance to write off' });
    }

    const writeOffAmount = customer.currentBalance;
    const ledgerId = crypto.randomUUID();
    const expenseId = crypto.randomUUID();

    // Append-only entry clearing the Khata balance
    const nowIso = getRegionalIsoString();
    const writeOffEntry = {
      id: ledgerId,
      customerId,
      amount: -writeOffAmount,
      type: 'WRITE_OFF',
      reference: `Bad Debt Write-off: ${reason}`,
      running_balance: 0.0,
      syncStatus: 'PENDING',
      timestamp: nowIso,
      created_at: nowIso,
      subledger_type: 'PERSONAL',
      tenantId: customer.tenantId || 'tenant_askar_01'
    };
    await db.orm.KhataLedger.create(writeOffEntry);

    // Record business expense for audit & P&L tax offset
    try {
      await db.orm.Expense.create({
        id: expenseId,
        amount: writeOffAmount,
        type: 'BUSINESS',
        category: 'BAD_DEBT',
        description: `Bad Debt Write-off: ${customer.name} (Ref: ${reason})`,
        createdAt: nowIso,
      });
    } catch (e) {
      console.error('Failed to log write-off expense:', e);
    }

    const updatedCustomer = await getCustomerWithBalanceById(customerId);
    setImmediate(async () => {
      await raceTimeout(mirrorLedgerEntryToCloud(writeOffEntry), 1500);
      try {
        broadcastTransactionEvent({
          txType: 'WRITE_OFF',
          customerId,
          customerName: customer.name,
          amount: writeOffAmount,
          newBalance: Number(updatedCustomer?.currentBalance || 0),
          reference: reason
        });
      } catch {}
    });
    return {
      success: true,
      message: `Successfully written off BD ${writeOffAmount.toFixed(3)} for ${customer.name}`,
      writtenOffAmount: writeOffAmount,
      newBalance: updatedCustomer.currentBalance,
      customer: updatedCustomer,
    };
  });

  // 1c. Delete Khata Customer (Manager Authorization Required, Balance Must Be Zero)
  const handleArchiveCustomer = async (request, reply) => {
    const { id } = request.params;

    try {
      const customerWithBal = await getCustomerWithBalanceById(id);
      if (!customerWithBal) {
        return reply.status(404).send({ success: false, error: 'Customer not found' });
      }

      // Strict Financial Integrity Rule: Cannot delete a customer with an active non-zero balance
      if (Math.abs(customerWithBal.currentBalance) > 0.001) {
        return reply.status(400).send({
          success: false,
          error: `Cannot delete customer with an active balance (BD ${customerWithBal.currentBalance.toFixed(3)}). Customer must pay and settle all dues to BD 0.000 first.`,
          balance: customerWithBal.currentBalance
        });
      }

      // Strict Communal Integrity Rule: Cannot delete a customer while enrolled in an active Mess Group
      try {
        const messCheck = await db.execute({
          sql: `SELECT m.group_name 
              FROM MessMember mm 
              JOIN MessGroup m ON mm.mess_id = m.id 
              WHERE mm.customer_id = ? 
              LIMIT 1`,
          args: [id]
        });
        if (messCheck.rows && messCheck.rows.length > 0) {
          return reply.status(400).send({
            success: false,
            error: `Cannot delete customer while enrolled in Mess Group "${messCheck.rows[0].group_name}". Remove customer from mess group first.`
          });
        }
      } catch (messErr) {
        console.warn('Mess membership check notice:', messErr.message);
      }

      // 1. Unbind any linked NFC card cleanly from both Customer and NfcCard (prevents orphan card rows)
      try {
        await db.execute({ sql: `UPDATE Customer SET cardUid = NULL, nfcCardId = NULL, nfc_card_id = NULL WHERE id = ?`, args: [id] });
        await db.execute({ sql: `DELETE FROM NfcCard WHERE customer_id = ?`, args: [id] });
      } catch (e) {
        console.warn('NFC card unbind warning:', e.message);
      }

      // 2. Check if customer has historical sales
      let hasSales = false;
      try {
        const salesCheck = await db.execute({ sql: `SELECT COUNT(*) as count FROM Sale WHERE customerId = ?`, args: [id] });
        hasSales = Number(salesCheck.rows[0]?.count || 0) > 0;
      } catch {
        hasSales = false;
      }

      if (!hasSales) {
        // Safe to hard delete completely from ledger and customer table
        try {
          await db.execute({ sql: `DELETE FROM KhataLedger WHERE customerId = ?`, args: [id] });
          await db.execute({ sql: `DELETE FROM Customer WHERE id = ?`, args: [id] });
        } catch (err) {
          // Fallback to soft-delete if foreign key restriction occurs
          await db.orm.Customer.where({ id }).update({ is_active: 0 });
        }
      } else {
        // Soft deletion preserves sales tax audit trail
        await db.orm.Customer.where({ id }).update({ is_active: 0 });
      }

      // Broadcast customer deletion over WebSocket
      if (fastify.websocketServer) {
        const msg = JSON.stringify({ type: 'KHATA_CUSTOMER_DELETED', customerId: id, name: customerWithBal.name });
        fastify.websocketServer.clients.forEach((client) => {
          if (client.readyState === 1) client.send(msg);
        });
      }

      // Asynchronous non-blocking mirror of deletion to Turso Cloud (Zero-SPOF)
      mirrorCustomerDeleteToCloud(id).catch(() => { });
      emitSiemToControlPlane('CUSTOMER_DELETED', 'HIGH', request.ip || 'pos_manager', `Customer deleted on POS: ${customerWithBal.name} (${id})`, { customerId: id }).catch(() => {});

      return {
        success: true,
        message: `Customer ${customerWithBal.name} successfully deleted`,
        deletedId: id
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: 'Failed to delete customer' });
    }
  };

  fastify.delete('/api/customers/:id', { preHandler: managerAuth }, handleArchiveCustomer);

  // Customer / Cashier Khata Freeze & Lock Endpoint (Bidirectional LWW + WS + Cloud Mirror)
  const handleLocalKhataFreeze = async (request, reply) => {
    const { id } = request.params;
    const { freeze, pin, reason, actor, channel } = request.body || {};
    const cleanId = String(id || '').trim();

    try {
      await ensureLocalCounterAndFreezeTables(db);
      const custRes = await db.execute({
        sql: `SELECT id, name, phone, is_active, isActive, COALESCE(is_frozen, 0) as is_frozen,
                     COALESCE(NULLIF(khataPin, ''), NULLIF(khata_pin, ''), NULLIF(pin, '')) as pin
              FROM Customer WHERE id = ? OR access_token = ? OR phone = ? LIMIT 1`,
        args: [cleanId, cleanId, cleanId]
      });

      if (!custRes.rows || custRes.rows.length === 0) {
        return reply.code(404).send({ success: false, error: 'Customer account not found' });
      }

      const customer = custRes.rows[0];
      const isCurrentlyActive = !(customer.is_frozen === 1 || Number(customer.is_frozen) === 1 || customer.is_active === 0 || customer.isActive === 0);
      const shouldFreeze = freeze !== undefined ? Boolean(freeze) : isCurrentlyActive;
      const newActiveState = shouldFreeze ? 0 : 1;
      const newFrozenState = shouldFreeze ? 1 : 0;

      // Require Manager authorization, Customer PIN, or valid non-revoked Device Token for unfreezing
      const auth = await isManagerAuthorized(request);
      const khataToken = String(request.headers?.['x-khata-token'] ||
        (request.headers?.['authorization']?.startsWith('Bearer ') ? request.headers['authorization'].slice(7) : '') || '').trim();
      const storedPin = String(customer.pin || '').trim();
      const hasPin = Boolean(storedPin);
      const pinCandidates = hasPin ? [storedPin, ''] : [''];
      const tokenValid = Boolean(
        khataToken &&
        pinCandidates.some((pCandidate) => verifyKhataDeviceToken(khataToken, customer.id, pCandidate))
      );

      if (!shouldFreeze && !auth.authorized && !tokenValid) {
        if (!pin) {
          return reply.code(401).send({
            success: false,
            requiresPin: hasPin,
            hasPin,
            code: hasPin ? 'PIN_OR_VERIFIED_DEVICE_REQUIRED' : 'DEVICE_REVERIFICATION_REQUIRED',
            error: hasPin
              ? 'Customer PIN, verified phone session, or manager authorization required to unfreeze account'
              : 'Verified phone session or Manager approval required to unlock account (no PIN is set on this account).'
          });
        }

        const now = Date.now();
        const attemptRecord = khataPinAttempts.get(customer.id) || { count: 0, lockedUntil: 0 };
        if (attemptRecord.lockedUntil > now) {
          const remainingSec = Math.ceil((attemptRecord.lockedUntil - now) / 1000);
          return reply.code(429).send({ success: false, error: `Account unfreeze temporarily locked due to failed attempts. Try again in ${remainingSec}s.` });
        }

        const inputPin = String(pin || '').trim();
        let isMatch = false;
        if (storedPin.startsWith('$2b$') || storedPin.startsWith('$2a$')) {
          isMatch = await bcrypt.compare(inputPin, storedPin).catch(() => false);
        } else if (storedPin) {
          isMatch = (inputPin === storedPin);
        }
        if (!isMatch) {
          attemptRecord.count += 1;
          if (attemptRecord.count >= 5) {
            attemptRecord.lockedUntil = now + (15 * 60 * 1000);
          }
          khataPinAttempts.set(customer.id, attemptRecord);
          return reply.code(403).send({ success: false, requiresPin: true, error: 'Invalid PIN to unfreeze account' });
        }
        khataPinAttempts.delete(customer.id);
      }

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const freezeReason = shouldFreeze ? (reason || (auth.authorized ? 'MANAGER_HOLD' : 'CUSTOMER_LOST_CARD')) : null;
      const frozenAt = shouldFreeze ? nowIso : null;

      await db.execute({
        sql: `UPDATE Customer
              SET is_frozen = ?,
                  is_active = ?,
                  isActive = ?,
                  freeze_reason = ?,
                  frozen_at = ?,
                  freeze_updated_ms = ?,
                  updatedAt = datetime('now')
              WHERE id = ?`,
        args: [newFrozenState, newActiveState, newActiveState, freezeReason, frozenAt, nowMs, customer.id]
      });

      await db.execute({
        sql: `INSERT INTO CustomerSecurityAuditLog (id, customer_id, action, actor, channel, reason, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)`,
        args: [
          `sec_${nowMs}_${Math.random().toString(36).slice(2, 8)}`,
          customer.id,
          shouldFreeze ? 'CARD_FREEZE' : 'CARD_UNFREEZE',
          actor || (auth.authorized ? 'POS_MANAGER' : String(customer.id)),
          channel || 'POS',
          freezeReason,
          nowIso
        ]
      }).catch(() => {});

      broadcastBridgeWsEvent({
        type: 'CUSTOMER_FREEZE_CHANGED',
        customerId: customer.id,
        customerName: customer.name,
        isFrozen: shouldFreeze,
        is_frozen: newFrozenState,
        is_active: newActiveState,
        freezeReason,
        freezeUpdatedMs: nowMs
      });

      mirrorFreezeStateToEdge(customer.id, {
        freeze: shouldFreeze,
        reason: freezeReason,
        actor: actor || (auth.authorized ? 'POS_MANAGER' : String(customer.id)),
        channel: channel || 'POS',
        freezeUpdatedMs: nowMs
      }).catch(() => {});

      try {
        broadcastTransactionEvent({
          txType: 'ACCOUNT_FREEZE_TOGGLE',
          customerId: String(customer.id),
          customerName: customer.name,
          amount: 0,
          isFrozen: shouldFreeze,
          reason: freezeReason
        });
      } catch {}

      return reply.send({
        success: true,
        id: customer.id,
        name: customer.name,
        is_frozen: newFrozenState,
        isFrozen: shouldFreeze,
        is_active: newActiveState,
        isActive: Boolean(newActiveState),
        freeze_reason: freezeReason,
        frozen_at: frozenAt,
        freeze_updated_ms: nowMs,
        message: newActiveState === 0
          ? 'Khata successfully locked. Store credit purchases are disabled.'
          : 'Khata unlocked. Store credit purchases are active.'
      });
    } catch (err) {
      fastify.log.error(err, 'Khata freeze error');
      return reply.code(500).send({ success: false, error: 'Failed to update Khata lock state' });
    }
  };

  fastify.post('/api/khata/:id/freeze', handleLocalKhataFreeze);
  fastify.post('/api/customers/:id/freeze', handleLocalKhataFreeze);
  fastify.post('/api/dev/customer/:id/freeze', retiredPosDevHandler);

  // Khata Ledger Reset Route (Secured - Fail-Closed with Manager PIN)
  fastify.post('/api/khata/reset', { preHandler: managerAuth }, async (request, reply) => {
    return reply.status(403).send({
      success: false,
      error: 'Full Khata ledger reset is prohibited in production to preserve audit trail compliance.'
    });
  });

  // --- CARD SECURITY DEPOSIT MANAGEMENT ---
  // 1. Collect / Update Editable Card Deposit (e.g. 3.000 BHD or custom)
  fastify.post('/api/customers/:id/deposit/collect', async (request, reply) => {
    const { id } = request.params;
    const { amount, depositAmount, cardUid, cardType = 'PHYSICAL_NFC', paymentMethod = 'CASH' } = request.body || {};
    const rawAmt = amount !== undefined ? amount : (depositAmount !== undefined ? depositAmount : 3.000);
    const depAmount = parseFloat(rawAmt);
    if (isNaN(depAmount) || depAmount < 0) {
      return reply.status(400).send({ success: false, error: 'Valid deposit amount required' });
    }

    const nowIso = getRegionalIsoString();
    const receiptNo = `DEP-${Date.now().toString().slice(-6)}`;

    try {
      const depRes = await db.transaction(async (tx) => {
        const prevCust = await tx.execute({
          sql: `SELECT card_deposit_status, card_deposit_amount FROM Customer WHERE id = ?`,
          args: [id]
        });
        if (!prevCust.rows || prevCust.rows.length === 0) {
          const notFoundErr = new Error('Customer account not found');
          notFoundErr.statusCode = 404;
          throw notFoundErr;
        }
        const prevStatus = prevCust.rows[0]?.card_deposit_status;

        await tx.execute({
          sql: `UPDATE Customer SET 
                card_deposit_amount = ?, 
                card_deposit_status = 'HELD', 
                card_deposit_receipt_no = ?, 
                card_deposit_date = ?, 
                card_type = ?, 
                cardUid = COALESCE(?, cardUid), 
                nfcCardId = COALESCE(?, nfcCardId) 
              WHERE id = ?`,
          args: [depAmount, receiptNo, nowIso, cardType, cardUid || null, cardUid || null, id]
        });

        // If customer previously owed this deposit in credit, insert reconciliation payment to clear the deferred charge
        if (prevStatus === 'IN_CREDIT' || prevStatus === 'DEFERRED_CREDIT' || prevStatus === 'DEFERRED_PAYDAY') {
          const payTxId = `DEP-PAY-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
          await tx.execute({
            sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, syncStatus, timestamp, created_at, tenantId, subledger_type)
                VALUES (?, ?, ?, 'PAYMENT', ?, 'PENDING', ?, ?, 'tenant_askar_01', 'DEPOSIT')`,
            args: [payTxId, id, -depAmount, `Card Security Deposit (${receiptNo}) Paid at Counter - Cleared to Trust`, nowIso, nowIso]
          });
          await tx.execute({
            sql: `UPDATE Customer SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?) WHERE id = ?`,
            args: [id, id]
          });
        }

        const ledgerId = `DEP-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
        await tx.execute({
          sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, syncStatus, timestamp, created_at, tenantId, subledger_type)
              VALUES (?, ?, 0, 'CARD_DEPOSIT', ?, 'PENDING', ?, ?, 'tenant_askar_01', 'DEPOSIT')`,
          args: [
            ledgerId,
            id,
            prevStatus === 'IN_CREDIT' || prevStatus === 'DEFERRED_CREDIT' || prevStatus === 'DEFERRED_PAYDAY'
              ? `Card Security Deposit Cleared with Payment (${receiptNo}) - Held in Custodial Trust: BD ${depAmount.toFixed(3)}`
              : `Card Security Deposit (${receiptNo}) - Held in Custodial Trust: BD ${depAmount.toFixed(3)}`,
            nowIso,
            nowIso
          ]
        });

        if (cardUid) {
          const cleanTag = String(cardUid).trim().toUpperCase();
          await tx.execute({
            sql: `INSERT INTO NfcCard (tag_id, card_type, customer_id, createdAt)
                  VALUES (?, 'PERSONAL', ?, ?)
                  ON CONFLICT(tag_id) DO UPDATE SET customer_id = excluded.customer_id`,
            args: [cleanTag, id, nowIso]
          }).catch(() => {});
        }

        return {
          success: true,
          depositAmount: depAmount,
          receiptNo,
          depositDate: nowIso,
          message: `Security deposit of BD ${depAmount.toFixed(3)} collected.`
        };
      });
      try {
        broadcastTransactionEvent({
          txType: 'DEPOSIT_COLLECTED',
          customerId: id,
          amount: depAmount,
          reference: receiptNo,
          paymentMethod
        });
      } catch {}
      return depRes;
    } catch (err) {
      if (err?.statusCode === 404) {
        return reply.status(404).send({ success: false, error: err.message });
      }
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: 'Failed to record deposit' });
    }
  });

  // 2. Refund Card Deposit (Physical card returned in working condition with zero grocery debt)
  fastify.post('/api/customers/:id/deposit/refund', async (request, reply) => {
    const { id } = request.params;
    try {
      const customer = await db.orm.Customer.where({ id }).all().first();
      if (!customer) return reply.status(404).send({ success: false, error: 'Customer not found' });

      // Invariant: BOTH Grocery debt and Salfah cash advance must be cleared before security deposit can be refunded
      const custDetail = await getCustomerWithBalanceById(id);
      const groceryBal = Number(custDetail?.groceryBalance ?? custDetail?.currentBalance ?? 0);
      if (groceryBal > 0.001) {
        return reply.status(400).send({
          success: false,
          error: `Cannot refund deposit: Customer has an outstanding grocery debt of BD ${groceryBal.toFixed(3)}. Settle grocery balance first.`
        });
      }
      const salfahBal = Number(custDetail?.cash_advance_balance ?? customer.cash_advance_balance ?? 0);
      if (salfahBal > 0.001) {
        return reply.status(400).send({
          success: false,
          error: `Cannot refund deposit: Customer has an outstanding Salfah cash advance of BD ${salfahBal.toFixed(3)}. Repay Salfah first.`
        });
      }

      const depAmount = Number(customer.card_deposit_amount || 0);
      if (depAmount <= 0) {
        return reply.status(400).send({ success: false, error: 'No refundable deposit currently held for this account.' });
      }

      const { damageDeduction = 0, damageReason = 'Card damaged/cracked fee' } = request.body || {};
      const deduction = Math.max(0, Math.min(depAmount, parseFloat(damageDeduction) || 0));
      const actualRefund = Number((depAmount - deduction).toFixed(3));

      const nowIso = getRegionalIsoString();
      const refundReceiptNo = `REF-DEP-${Date.now().toString().slice(-6)}`;

      await db.transaction(async (tx) => {
        await tx.execute({
          sql: `UPDATE Customer SET 
                card_deposit_amount = 0, 
                card_deposit_status = 'REFUNDED', 
                card_deposit_date = ?,
                cardUid = NULL, 
                nfcCardId = NULL, 
                nfc_card_id = NULL 
              WHERE id = ?`,
          args: [nowIso, id]
        });

        await syncPersonalNfcCardRegistry(tx, id, null, null);

        const ledgerId = `REF-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
        const refNote = deduction > 0
          ? `Card Deposit Refunded (${refundReceiptNo}) - Refund: BD ${actualRefund.toFixed(3)}, Card Fee: BD ${deduction.toFixed(3)} (${damageReason})`
          : `Card Deposit Refunded (${refundReceiptNo}) - Full: BD ${actualRefund.toFixed(3)}`;

        await tx.execute({
          sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, syncStatus, timestamp, created_at, tenantId, subledger_type)
              VALUES (?, ?, 0, 'CARD_DEPOSIT_REFUND', ?, 'PENDING', ?, ?, 'tenant_askar_01', 'DEPOSIT')`,
          args: [ledgerId, id, refNote, nowIso, nowIso]
        });
      });

      try {
        broadcastTransactionEvent({
          txType: 'DEPOSIT_REFUNDED',
          customerId: id,
          customerName: customer.name,
          amount: actualRefund,
          reference: refundReceiptNo
        });
      } catch {}

      return {
        success: true,
        refundAmount: actualRefund,
        refundedAmount: actualRefund,
        damageDeduction: deduction,
        originalDeposit: depAmount,
        voucherNo: refundReceiptNo,
        receiptNo: refundReceiptNo,
        message: deduction > 0
          ? `Card returned with deduction. BD ${actualRefund.toFixed(3)} cash refund authorized (BD ${deduction.toFixed(3)} replacement fee).`
          : `Card returned intact. BD ${actualRefund.toFixed(3)} cash refund authorized.`
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: 'Failed to process deposit refund' });
    }
  });

  // --- PAYDAY CASH ADVANCE (SALFAH سلفة نقدية) ---
  // Issue cash advance from till to worker, due for collection on their next company payday
  fastify.post('/api/customers/:id/cash-advance', async (request, reply) => {
    const { id } = request.params;
    const {
      amount,
      reason = 'Emergency Payday Cash Advance (Salfah)',
      payday_day_of_month: rawPaydayDay
    } = request.body || {};
    const advAmount = parseFloat(amount);
    if (isNaN(advAmount) || advAmount <= 0) {
      return reply.status(400).send({ success: false, error: 'Valid cash advance amount required' });
    }
    const parsedPayday = Number.isFinite(Number(rawPaydayDay)) && Number(rawPaydayDay) >= 1 && Number(rawPaydayDay) <= 31
      ? Math.trunc(Number(rawPaydayDay))
      : null;

    try {
      const customer = await db.orm.Customer.where({ id }).all().first();
      if (!customer) return reply.status(404).send({ success: false, error: 'Customer not found' });

      const nowIso = getRegionalIsoString();
      const receiptNo = `ADV-${Date.now().toString().slice(-6)}`;

      let advLedgerEntry = null;
      await db.transaction(async (tx) => {
        const ledgerId = `ADV-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
        const refText = `${reason} (#${receiptNo})`;
        advLedgerEntry = {
          id: ledgerId,
          tenantId: 'tenant_askar_01',
          customerId: id,
          amount: advAmount,
          type: 'CHARGE',
          reference: refText,
          syncStatus: 'PENDING',
          timestamp: nowIso,
          created_at: nowIso,
          subledger_type: 'CASH_ADVANCE'
        };
        await tx.execute({
          sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, syncStatus, timestamp, created_at, tenantId, subledger_type)
              VALUES (?, ?, ?, 'CHARGE', ?, 'PENDING', ?, ?, 'tenant_askar_01', 'CASH_ADVANCE')`,
          args: [ledgerId, id, advAmount, refText, nowIso, nowIso]
        });

        await recordOutboxEvent(tx, 'KHATA_CHARGE', ledgerId, {
          customerId: id,
          amount: advAmount,
          type: 'CHARGE',
          subledger_type: 'CASH_ADVANCE',
          reference: refText,
          created_at: nowIso
        }).catch(() => { });

        // Update cash_advance_balance & optional payday_day_of_month (keeping Customer.balance isolated to grocery/mess debt)
        await tx.execute({
          sql: `UPDATE Customer SET 
                cash_advance_balance = ROUND(COALESCE(cash_advance_balance, 0) + ?, 3),
                payday_day_of_month = COALESCE(?, payday_day_of_month),
                updatedAt = ?
              WHERE id = ?`,
          args: [advAmount, parsedPayday, nowIso, id]
        });
      });

      const updated = await getCustomerWithBalanceById(id);
      if (advLedgerEntry) {
        mirrorLedgerEntryToCloud(advLedgerEntry).catch(() => {});
      }
      if (updated) {
        mirrorCustomerToCloud(updated).catch(() => {});
      }
      try {
        broadcastTransactionEvent({
          txType: 'CASH_ADVANCE',
          customerId: id,
          customerName: customer.name,
          amount: advAmount,
          newBalance: Number(updated?.cash_advance_balance || 0),
          reference: receiptNo
        });
      } catch {}
      return {
        success: true,
        cashAdvanceAmount: advAmount,
        cash_advance_balance: Number(updated?.cash_advance_balance || 0),
        receiptNo,
        customer: updated,
        message: `Cash advance of BD ${advAmount.toFixed(3)} recorded. Due on customer payday.`
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: 'Failed to record cash advance' });
    }
  });



  // --- Customer Card Binding & Settlement Routes ---
  // 2b. Bind NFC Card to Customer (Card Enrollment)
  fastify.post('/api/customers/:id/bind-card', async (request, reply) => {
    const { id } = request.params;
    const { cardUid, depositAmount, card_deposit_amount, card_type, deposit_payment_mode, depositPaymentMode } = request.body || {};

    if (!cardUid) {
      return reply.status(400).send({ error: 'cardUid is required' });
    }

    const cleanCardUid = cardUid.trim().toUpperCase();
    const cleanNoColon = cleanCardUid.replace(/:/g, '');

    try {
      const customer = await db.orm.Customer.where({ id }).all().first();
      if (!customer) {
        return reply.status(404).send({ error: 'Customer not found' });
      }

      const allCustomers = await getAllCustomersWithBalances(true);
      const existing = allCustomers.find((c) => {
        if (c.id === id) return false;
        const candidateTags = [c.cardUid, c.nfcCardId, c.nfc_card_id, ...(Array.isArray(c.nfcCardIds) ? c.nfcCardIds : [])];
        return candidateTags.some((rawTag) => {
          const cUid = String(rawTag || '').trim().toUpperCase();
          return cUid && (cUid === cleanCardUid || cUid.replace(/[:\-]/g, '') === cleanNoColon);
        });
      });

      if (existing) {
        return reply.status(409).send({
          success: false,
          error: `NFC Card [${cleanCardUid}] is already linked to "${existing.name}".`,
        });
      }

      await db.orm.Customer.where({ id }).update({ cardUid: cleanCardUid });
      try {
        await db.execute({
          sql: 'UPDATE Customer SET cardUid = ?, nfc_card_id = ?, nfcCardId = ? WHERE id = ?',
          args: [cleanCardUid, cleanCardUid, cleanCardUid, id]
        });
      } catch { }
      await syncPersonalNfcCardRegistry(db, id, cleanCardUid, customer.mess_id || null);

      const depVal = parseFloat(card_deposit_amount !== undefined ? card_deposit_amount : depositAmount);
      let bindDepositLedgerEntry = null;
      if (!isNaN(depVal) && depVal >= 0) {
        const nowIso = getRegionalIsoString();
        const receiptNo = depVal > 0 ? `DEP-${Date.now().toString().slice(-6)}` : null;
        const resolvedDepositMode = String(deposit_payment_mode || depositPaymentMode || 'DEFERRED_PAYDAY').toUpperCase();
        const isDeferred = depVal > 0 && resolvedDepositMode === 'DEFERRED_PAYDAY';
        const status = depVal > 0 ? (isDeferred ? 'DEFERRED_PAYDAY' : 'HELD') : 'NONE';

        await db.execute({
          sql: `UPDATE Customer SET card_deposit_amount = ?, card_deposit_status = ?, card_deposit_receipt_no = ?, card_deposit_date = ?, card_type = ? WHERE id = ?`,
          args: [depVal, status, receiptNo, depVal > 0 ? nowIso : null, card_type || 'PHYSICAL_NFC', id]
        });
        if (depVal > 0) {
          const ledgerId = `DEP-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
          if (isDeferred) {
            const refStr = `Physical Card Security Deposit (${receiptNo || 'DEP'}) - Due on Payday`;
            await db.execute({
              sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, syncStatus, timestamp, created_at, tenantId, subledger_type)
                  VALUES (?, ?, 0, 'CHARGE', ?, 'PENDING', ?, ?, 'tenant_askar_01', 'DEPOSIT_DEFERRED')`,
              args: [ledgerId, id, refStr, nowIso, nowIso]
            });
            bindDepositLedgerEntry = { id: ledgerId, customerId: id, amount: 0, type: 'CHARGE', reference: refStr, timestamp: nowIso, created_at: nowIso, tenantId: 'tenant_askar_01', subledger_type: 'DEPOSIT_DEFERRED' };
          } else {
            const refStr = `Card Security Deposit (${receiptNo}) - Held: BD ${depVal.toFixed(3)} (Paid Cash at Counter)`;
            await db.execute({
              sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, syncStatus, timestamp, created_at, tenantId, subledger_type)
                  VALUES (?, ?, 0, 'CARD_DEPOSIT', ?, 'PENDING', ?, ?, 'tenant_askar_01', 'DEPOSIT')`,
              args: [ledgerId, id, refStr, nowIso, nowIso]
            });
            bindDepositLedgerEntry = { id: ledgerId, customerId: id, amount: 0, type: 'CARD_DEPOSIT', reference: refStr, timestamp: nowIso, created_at: nowIso, tenantId: 'tenant_askar_01', subledger_type: 'DEPOSIT' };
          }
        }
      }
      const updated = await getCustomerWithBalanceById(id);
      if (updated) {
        mirrorCustomerToCloud(updated).catch(() => {});
      }
      if (bindDepositLedgerEntry) {
        mirrorLedgerEntryToCloud(bindDepositLedgerEntry).catch(() => {});
      }
      return { success: true, customer: updated };
    } catch (err) {
      fastify.log.error(err);
      reply.status(500).send({ success: false, error: 'Failed to bind card' });
    }
  });

  const inFlightSettlementKeys = new Set();

  const findExistingSettlement = async (executor, { customerId, messId, idempotencyKey, receiptNo, reference }) => {
    const key = String(idempotencyKey || '').trim();
    if (key) {
      const idemRes = await executor.execute({
        sql: `SELECT id FROM KhataLedger WHERE type = 'PAYMENT' AND (notes LIKE ? OR id = ?) LIMIT 1`,
        args: [`%[idem:${key}]%`, key]
      });
      if (idemRes.rows && idemRes.rows.length > 0) return true;
    }

    const khSource = String(receiptNo || reference || '');
    const khMatch = khSource.match(/\b(KH-\d{5,})\b/);
    if (khMatch) {
      const scopeMess = messId || customerId;
      const receiptRes = await executor.execute({
        sql: `SELECT id FROM KhataLedger
              WHERE type = 'PAYMENT'
                AND (customerId = ? OR mess_id = ?)
                AND reference LIKE ?
                AND datetime(COALESCE(created_at, timestamp)) >= datetime('now', '-90 days')
              LIMIT 1`,
        args: [customerId, scopeMess, `%${khMatch[1]}%`]
      });
      if (receiptRes.rows && receiptRes.rows.length > 0) return true;
    }

    return false;
  };

  // Debt-aware settlement of Mess Group debt:
  // Allocates payment strictly to room members with outstanding positive mess debt.
  // NEVER credits negative mess balances or deducts from members' personal balances!
  const settleMessGroupDebtAware = async (messGroup, settleAmount, payRef, receiptNo, payingCustomer = null, idemTag = null, paymentMethod = 'CASH') => {
    const activeMembers = messGroup.members || [];
    if (activeMembers.length === 0) {
      return { success: false, error: 'Mess group has no active members to credit' };
    }

    // 1. Query current positive mess debt for each member in this mess group
    const memberDebts = [];
    let totalPositiveDebt = 0;
    for (const m of activeMembers) {
      const dRes = await db.execute({
        sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) AS bal FROM KhataLedger WHERE customerId = ? AND mess_id = ?`,
        args: [m.id, messGroup.id]
      });
      const bal = Number(dRes.rows?.[0]?.bal || 0);
      const debt = Math.max(0, bal);
      memberDebts.push({ id: m.id, name: m.name, debt });
      totalPositiveDebt = Number((totalPositiveDebt + debt).toFixed(3));
    }

    // 2. Allocate credits strictly up to each member's positive debt
    const credits = new Map();
    if (totalPositiveDebt > 0) {
      if (settleAmount >= totalPositiveDebt) {
        // Full room clearance: each member with mess debt gets exactly their mess debt cleared to 0.000
        for (const md of memberDebts) {
          if (md.debt > 0) {
            credits.set(md.id, md.debt);
          }
        }
      } else {
        // Partial payment: distribute proportionally among members with positive debt
        let allocatedTotal = 0;
        for (const md of memberDebts) {
          if (md.debt > 0) {
            const c = Math.min(md.debt, parseFloat(((settleAmount * md.debt) / totalPositiveDebt).toFixed(3)));
            credits.set(md.id, c);
            allocatedTotal = Number((allocatedTotal + c).toFixed(3));
          }
        }
        let remainder = Number((settleAmount - allocatedTotal).toFixed(3));
        if (remainder > 0) {
          const sorted = [...memberDebts].filter(md => (credits.get(md.id) || 0) < md.debt).sort((a, b) => b.debt - a.debt);
          if (sorted.length > 0) {
            credits.set(sorted[0].id, Number(((credits.get(sorted[0].id) || 0) + remainder).toFixed(3)));
          }
        }
      }
    }

    // 3. Atomically record payments for credited members, record outbox events, and sync balances
    const nowIso = getRegionalIsoString();
    const insertedLedgerEntries = [];
    await db.transaction(async (tx) => {
      for (const [memberId, creditAmt] of credits.entries()) {
        if (creditAmt <= 0) continue;
        const entryId = crypto.randomUUID();
        const refText = `Mess Settlement: ${messGroup.group_name} (${payRef})`;
        const entryItem = {
          id: entryId,
          tenantId: 'tenant_askar_01',
          customerId: memberId,
          amount: -creditAmt,
          type: 'PAYMENT',
          reference: refText,
          notes: idemTag || null,
          syncStatus: 'PENDING',
          timestamp: nowIso,
          created_at: nowIso,
          mess_id: messGroup.id,
          subledger_type: 'MESS_SHARE'
        };
        insertedLedgerEntries.push(entryItem);

        await tx.execute({
          sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, notes, syncStatus, timestamp, created_at, tenantId, mess_id, subledger_type)
              VALUES (?, ?, ?, 'PAYMENT', ?, ?, 'PENDING', ?, ?, 'tenant_askar_01', ?, 'MESS_SHARE')`,
          args: [entryId, memberId, -creditAmt, refText, idemTag || null, nowIso, nowIso, messGroup.id]
        });

        await recordOutboxEvent(tx, 'KHATA_PAYMENT', entryId, {
          customerId: memberId,
          amount: -creditAmt,
          type: 'PAYMENT',
          mess_id: messGroup.id,
          subledger_type: 'MESS_SHARE',
          reference: refText,
          created_at: nowIso
        }).catch(() => { });

        await tx.execute({
          sql: `UPDATE Customer SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?), updatedAt = datetime('now') WHERE id = ?`,
          args: [memberId, memberId]
        });
      }

      // Overpayment protection: if customer paid more than the total room debt, credit the excess to paying customer's personal tab as advance credit so no cash evaporates!
      if (settleAmount > totalPositiveDebt && payingCustomer) {
        const excess = Number((settleAmount - totalPositiveDebt).toFixed(3));
        if (excess > 0) {
          const advanceId = crypto.randomUUID();
          const advRef = `Advance Payment from Mess Settlement: ${messGroup.group_name} (${payRef})`;
          const advanceItem = {
            id: advanceId,
            tenantId: 'tenant_askar_01',
            customerId: payingCustomer.id,
            amount: -excess,
            type: 'PAYMENT',
            reference: advRef,
            notes: idemTag || null,
            syncStatus: 'PENDING',
            timestamp: nowIso,
            created_at: nowIso,
            mess_id: null,
            subledger_type: 'PERSONAL'
          };
          insertedLedgerEntries.push(advanceItem);

          await tx.execute({
            sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, notes, syncStatus, timestamp, created_at, tenantId, mess_id, subledger_type)
                VALUES (?, ?, ?, 'PAYMENT', ?, ?, 'PENDING', ?, ?, 'tenant_askar_01', NULL, 'PERSONAL')`,
            args: [advanceId, payingCustomer.id, -excess, advRef, idemTag || null, nowIso, nowIso]
          });

          await recordOutboxEvent(tx, 'KHATA_PAYMENT', advanceId, {
            customerId: payingCustomer.id,
            amount: -excess,
            type: 'PAYMENT',
            subledger_type: 'PERSONAL',
            reference: advRef,
            created_at: nowIso
          }).catch(() => { });

          await tx.execute({
            sql: `UPDATE Customer SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?), updatedAt = datetime('now') WHERE id = ?`,
            args: [payingCustomer.id, payingCustomer.id]
          });
        }
      }
    });

    const updatedMess = await fetchMessGroupDetails(messGroup.id);
    let updatedPayingCustomer = null;
    if (payingCustomer) {
      updatedPayingCustomer = await getCustomerWithBalanceById(payingCustomer.id);
    }

    // Broadcast updated balances over WebSocket for all affected room members so open registers & dashboards refresh immediately
    const affectedMemberIds = Array.from(new Set([
      ...credits.keys(),
      ...(payingCustomer ? [payingCustomer.id] : [])
    ]));
    if (fastify.websocketServer?.clients && affectedMemberIds.length > 0) {
      const memberSnaps = await Promise.all(
        affectedMemberIds.map((mId) => getCustomerWithBalanceById(mId).catch(() => null))
      );
      for (const memberSnap of memberSnaps) {
        if (!memberSnap) continue;
        const creditDelta = Number((credits.get(memberSnap.id) || 0).toFixed(3));
        fastify.websocketServer.clients.forEach(client => {
          if (client.readyState === 1) {
            client.send(JSON.stringify({
              type: 'KHATA_BALANCE_UPDATED',
              customerId: memberSnap.id,
              messId: messGroup.id,
              delta: -creditDelta,
              balance: Number(memberSnap.currentBalance ?? memberSnap.balance ?? 0),
              personalBalance: Number(memberSnap.personalBalance ?? 0),
              messShare: Number(memberSnap.messShare ?? 0)
            }));
          }
        });
      }
    }

    // Mirror mess settlement entries to Turso Cloud BEFORE responding so immediate admin/PWA refreshes never read stale unpaid debt
    if (insertedLedgerEntries.length > 0) {
      await raceTimeout(
        Promise.allSettled(insertedLedgerEntries.map((ent) => mirrorLedgerEntryToCloud(ent))),
        1500
      ).catch(() => { });
    }

    // Non-blocking push/event broadcast after ledger durability + cloud mirror attempt
    setImmediate(() => {
      try {
        const payerName = payingCustomer?.name || messGroup.group_name || 'Mess Room';
        broadcastTransactionEvent({
          txType: 'KHATA_PAYMENT',
          title: `Mess Payment • ${messGroup.group_name}`,
          message: `${Number(settleAmount).toFixed(3)} BHD received via ${paymentMethod || 'CASH'} (${payerName}). Room debt remaining: ${Number(updatedMess?.totalMessDebt || 0).toFixed(3)} BHD`,
          amount: settleAmount,
          newBalance: Number(updatedPayingCustomer ? updatedPayingCustomer.currentBalance : (updatedMess?.totalMessDebt || 0)),
          paymentMethod: paymentMethod || 'CASH',
          customerId: payingCustomer?.id || messGroup.id,
          customerName: payerName,
          reference: receiptNo || '',
          metadata: {
            messId: messGroup.id,
            messGroupName: messGroup.group_name,
            customerId: payingCustomer?.id || null,
            receiptNo
          }
        });
      } catch (_) { }
    });

    return {
      success: true,
      isMess: true,
      messId: messGroup.id,
      message: `Mess debt settled: BD ${settleAmount.toFixed(3)} allocated to clear communal room debt`,
      messGroup: updatedMess,
      customer: updatedPayingCustomer,
      amountPaid: settleAmount,
      settledAmount: settleAmount,
      newBalance: updatedPayingCustomer ? updatedPayingCustomer.currentBalance : '0.000',
      personalBalance: updatedPayingCustomer ? updatedPayingCustomer.personalBalance : 0,
      messShare: updatedPayingCustomer ? updatedPayingCustomer.messShare : 0,
      receiptNo
    };
  };

  // 2c. Settle Customer Khata Balance (Append-Only Event Sourcing: logs -amount in KhataLedger)
  const handleCustomerSettle = async (request, reply) => {
    const { id } = request.params;
    const { amount, paymentMethod, amountPaid, settleAmount: sAmt, reference, messId, mess_id } = request.body || {};
    const settleAmount = parseFloat(amountPaid !== undefined ? amountPaid : (amount !== undefined ? amount : sAmt));
    if (isNaN(settleAmount) || settleAmount <= 0) {
      return reply.status(400).send({ success: false, error: 'Valid settlement amount is required' });
    }

    const idempotencyKey = String(request.body?.idempotencyKey || request.body?.idempotency_key || '').trim();
    const idemTag = idempotencyKey ? `[idem:${idempotencyKey}]` : null;
    const payRef = reference || (paymentMethod === 'BENEFIT_PAY' ? 'BenefitPay Payment' : 'Cash Payment');
    const inFlightKey = idempotencyKey ? `idem:${id}:${idempotencyKey}` : null;

    if (inFlightKey && inFlightSettlementKeys.has(inFlightKey)) {
      return reply.send({
        success: true,
        deduplicated: true,
        message: 'Settlement already in progress (idempotent request).',
        customerId: id,
        amountPaid: settleAmount,
        reference: payRef
      });
    }
    if (inFlightKey) inFlightSettlementKeys.add(inFlightKey);

    try {
      if (await findExistingSettlement(db, {
        customerId: id,
        messId: mess_id || messId || null,
        idempotencyKey,
        receiptNo: request.body?.receiptNo,
        reference: payRef
      })) {
        return reply.send({
          success: true,
          deduplicated: true,
          message: 'Settlement already processed (idempotent request).',
          customerId: id,
          amountPaid: settleAmount,
          reference: payRef
        });
      }

      let customer = await db.orm.Customer.where({ id }).all().first();
      let messGroup = null;

      if (!customer) {
        // Check if this is a direct Mess Group settlement
        const mgRes = await db.execute({
          sql: `SELECT id, group_name FROM MessGroup WHERE id = ? OR group_name = ? LIMIT 1`,
          args: [id, id]
        });
        if (mgRes.rows && mgRes.rows[0]) {
          messGroup = await fetchMessGroupDetails(mgRes.rows[0].id);
        }
      }

      if (!customer && !messGroup) {
        return reply.status(404).send({ success: false, error: 'Customer or Mess Group not found' });
      }

      const receiptNo = String(request.body?.receiptNo || '').trim() || `KH-${Date.now().toString().slice(-6)}`;

      // Case A: Direct Mess Group Entity Settlement (Debt-Aware allocation across mess members)
      if (messGroup && !customer) {
        const result = await settleMessGroupDebtAware(messGroup, settleAmount, payRef, receiptNo, null, idemTag, paymentMethod);
        if (!result.success) {
          return reply.status(400).send(result);
        }
        if (idemTag) {
          await db.execute({
            sql: `UPDATE KhataLedger SET notes = ? WHERE mess_id = ? AND type = 'PAYMENT' AND reference LIKE ? AND COALESCE(notes, '') = ''`,
            args: [idemTag, messGroup.id, `%${payRef}%`]
          }).catch(() => { });
        }
        return reply.send(result);
      }

      // Case B: Individual Customer Settlement (Optionally tagged with mess_id if earmarked for a mess)
      const { target, paymentTarget } = request.body || {};
      const isExplicitPersonal = target === 'PERSONAL' || paymentTarget === 'PERSONAL';
      const isExplicitMess = target === 'MESS' || paymentTarget === 'MESS';
      const isMessGroupPayment = target === 'MESS_GROUP' || paymentTarget === 'MESS_GROUP';

      let targetMessId = mess_id || messId || null;
      if (targetMessId === 'ALL_MESSES') {
        targetMessId = null;
      }
      if (isExplicitPersonal) {
        targetMessId = null;
      }

      // If paying Full Mess Group from an individual customer account, run debt-aware settlement for that room
      if (isMessGroupPayment) {
        if (!targetMessId) {
          targetMessId = customer.mess_id;
          if (!targetMessId) {
            const mmRes = await db.execute({
              sql: `SELECT mess_id FROM MessMember WHERE customer_id = ? AND is_active = 1 LIMIT 1`,
              args: [id]
            });
            if (mmRes.rows && mmRes.rows[0]) {
              targetMessId = mmRes.rows[0].mess_id;
            }
          }
        }
        if (targetMessId) {
          const mg = await fetchMessGroupDetails(targetMessId);
          if (mg) {
            const result = await settleMessGroupDebtAware(mg, settleAmount, payRef, receiptNo, customer, idemTag, paymentMethod);
            if (!result.success) {
              return reply.status(400).send(result);
            }
            if (idemTag) {
              await db.execute({
                sql: `UPDATE KhataLedger SET notes = ? WHERE mess_id = ? AND type = 'PAYMENT' AND reference LIKE ? AND COALESCE(notes, '') = ''`,
                args: [idemTag, mg.id, `%${payRef}%`]
              }).catch(() => { });
            }
            return reply.send(result);
          }
        }
      }

      let pDebt = 0;
      let mDebt = 0;
      let activeMessId = null;
      let activeMesses = [];

      try {
        const pDebtRes = await db.execute({
          sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) AS bal FROM KhataLedger WHERE customerId = ? AND (mess_id IS NULL OR mess_id = '')`,
          args: [id]
        });
        pDebt = Math.max(0, Number(pDebtRes.rows?.[0]?.bal || 0));

        const mDebtRes = await db.execute({
          sql: `SELECT mess_id, ROUND(COALESCE(SUM(amount), 0), 3) AS bal 
              FROM KhataLedger 
              WHERE customerId = ? AND mess_id IS NOT NULL AND mess_id != '' 
              GROUP BY mess_id 
              HAVING bal > 0 
              ORDER BY bal DESC`,
          args: [id]
        });
        activeMesses = (mDebtRes.rows || []).map(r => ({
          mess_id: r.mess_id,
          bal: Math.max(0, Number(r.bal || 0))
        }));
        if (activeMesses.length > 0) {
          mDebt = Number(activeMesses.reduce((sum, m) => sum + m.bal, 0).toFixed(3));
          activeMessId = activeMesses[0].mess_id;
        }

        const custAdvCheck = await db.execute({
          sql: `SELECT COALESCE(cash_advance_balance, 0) AS advBal FROM Customer WHERE id = ?`,
          args: [id]
        });
        const curCustAdv = Math.max(0, Number(custAdvCheck.rows?.[0]?.advBal || 0));

        if (!targetMessId && !isExplicitPersonal && curCustAdv <= 0) {
          if (pDebt <= 0 && activeMesses.length === 1) {
            targetMessId = activeMesses[0].mess_id;
          }
        }
      } catch { }

      let previousBalance = 0;
      let newBalance = '0.000';
      let newPersonalBalance = 0;
      let newMessShare = 0;
      let newCashAdvanceBalance = 0;
      let appliedGoodwill = 0;
      let deferredDepositPaid = 0;
      let salfahPaid = 0;
      let collectibleDue = 0;
      let ledgerEntry = null;
      let transitionedDepStatus = null;
      const isDepositTarget = target === 'DEPOSIT' || paymentTarget === 'DEPOSIT';
      const isCashAdvanceTarget = target === 'CASH_ADVANCE' || paymentTarget === 'CASH_ADVANCE';
      const insertedLedgerEntries = [];

      // NEW: Atomic transaction to prevent split-brain balance overwrites
      await db.transaction(async (tx) => {
        // 0. Fetch current ledger balance before settlement
        const prevResult = await tx.execute({
          sql: 'SELECT COALESCE(SUM(amount), 0) AS balance FROM KhataLedger WHERE customerId = ?',
          args: [id]
        });
        previousBalance = Number(prevResult.rows[0]?.balance || 0);

        const nowIso = getRegionalIsoString();

        // INVARIANT-ENFORCED DEBT-AWARE SETTLEMENT:
        // A customer's mess share in any Mess Group can NEVER be driven negative!

        if (isDepositTarget) {
          // CASE: Card Security Deposit Settlement
          // Strictly settles the deposit liability, transitioning from IN_CREDIT to HELD
          const entryId = crypto.randomUUID();
          const entryItem = {
            id: entryId,
            customerId: id,
            amount: -settleAmount,
            type: 'PAYMENT',
            reference: payRef || 'Card Security Deposit Payment (Cleared to Trust)',
            syncStatus: 'PENDING',
            timestamp: nowIso,
            created_at: nowIso,
            tenantId: 'tenant_askar_01',
            mess_id: null,
            subledger_type: 'DEPOSIT'
          };
          insertedLedgerEntries.push(entryItem);
          await tx.execute({
            sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, syncStatus, timestamp, created_at, tenantId, mess_id, subledger_type)
                VALUES (?, ?, ?, 'PAYMENT', ?, 'PENDING', ?, ?, 'tenant_askar_01', NULL, 'DEPOSIT')`,
            args: [entryId, id, -settleAmount, payRef || 'Card Security Deposit Payment (Cleared to Trust)', nowIso, nowIso]
          });
          await tx.execute({
            sql: `UPDATE Customer SET card_deposit_status = 'HELD', card_deposit_date = ? WHERE id = ?`,
            args: [nowIso, id]
          });
          const depHoldId = `DEP-HLD-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
          await tx.execute({
            sql: `INSERT INTO KhataLedger (
            id, tenantId, customerId, amount, type, reference, running_balance,
            syncStatus, timestamp, created_at, subledger_type
          ) VALUES (?, 'tenant_askar_01', ?, 0, 'CARD_DEPOSIT', ?, ?, 'PENDING', ?, ?, 'DEPOSIT')
          ON CONFLICT(id) DO NOTHING`,
            args: [
              depHoldId,
              id,
              `Card Security Deposit Cleared with Payment - Held in Custodial Trust: BD ${settleAmount.toFixed(3)}`,
              Number((previousBalance - settleAmount).toFixed(3)),
              nowIso,
              nowIso
            ]
          });
          ledgerEntry = {
            ...entryItem,
            running_balance: Number((previousBalance - settleAmount).toFixed(3))
          };
        } else if (isCashAdvanceTarget) {
          // CASE 0: Payday Cash Advance Repayment
          const entryId = crypto.randomUUID();
          const entryItem = {
            id: entryId,
            customerId: id,
            amount: -settleAmount,
            type: 'PAYMENT',
            reference: payRef || 'Payday Cash Advance Repayment',
            syncStatus: 'PENDING',
            timestamp: nowIso,
            created_at: nowIso,
            tenantId: 'tenant_askar_01',
            mess_id: null,
            subledger_type: 'CASH_ADVANCE'
          };
          insertedLedgerEntries.push(entryItem);
          await tx.execute({
            sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, syncStatus, timestamp, created_at, tenantId, mess_id, subledger_type)
                VALUES (?, ?, ?, 'PAYMENT', ?, 'PENDING', ?, ?, 'tenant_askar_01', NULL, 'CASH_ADVANCE')`,
            args: [entryId, id, -settleAmount, payRef || 'Payday Cash Advance Repayment', nowIso, nowIso]
          });
          await tx.execute({
            sql: `UPDATE Customer SET cash_advance_balance = MAX(0, ROUND(COALESCE(cash_advance_balance, 0) - ?, 3)) WHERE id = ?`,
            args: [settleAmount, id]
          });
          await recordOutboxEvent(tx, 'KHATA_PAYMENT', entryId, {
            customerId: id,
            amount: -settleAmount,
            type: 'PAYMENT',
            subledger_type: 'CASH_ADVANCE',
            reference: payRef || 'Payday Cash Advance Repayment',
            created_at: nowIso
          }).catch(() => { });

          ledgerEntry = {
            ...entryItem,
            running_balance: Number((previousBalance - settleAmount).toFixed(3))
          };
        } else if (isExplicitPersonal) {
          // CASE 1: Pure Personal Settlement - strictly hits personal tab
          const entryId = crypto.randomUUID();
          const entryItem = {
            id: entryId,
            customerId: id,
            amount: -settleAmount,
            type: 'PAYMENT',
            reference: payRef,
            syncStatus: 'PENDING',
            timestamp: nowIso,
            created_at: nowIso,
            tenantId: 'tenant_askar_01',
            mess_id: null,
            subledger_type: 'PERSONAL'
          };
          insertedLedgerEntries.push(entryItem);
          await tx.execute({
            sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, syncStatus, timestamp, created_at, tenantId, mess_id, subledger_type)
                VALUES (?, ?, ?, 'PAYMENT', ?, 'PENDING', ?, ?, 'tenant_askar_01', NULL, 'PERSONAL')`,
            args: [entryId, id, -settleAmount, payRef, nowIso, nowIso]
          });
          await recordOutboxEvent(tx, 'KHATA_PAYMENT', entryId, {
            customerId: id,
            amount: -settleAmount,
            type: 'PAYMENT',
            subledger_type: 'PERSONAL',
            reference: payRef,
            created_at: nowIso
          }).catch(() => { });

          ledgerEntry = {
            ...entryItem,
            running_balance: Number((previousBalance - settleAmount).toFixed(3))
          };
        } else if (isExplicitMess || (targetMessId && targetMessId !== 'ALL_MESSES')) {
          // CASE 2: Mess Share Settlement (Targeted Single Mess Room OR Smart Proportional Multi-Mess Division)
          // INVARIANT: Under NO circumstances should any portion of a mess share payment drive a mess room negative!

          if (targetMessId && targetMessId !== 'ALL_MESSES') {
            // MODE 2A: Targeted Room Payment (Customer/Cashier explicitly chose this specific room)
            const targetMessObj = (activeMesses || []).find(m => m.mess_id === targetMessId);
            const targetMessDebt = targetMessObj ? targetMessObj.bal : (mDebt || 0);
            const payToTargetMess = parseFloat(Math.min(targetMessDebt, settleAmount).toFixed(3));
            const remainingSurplus = parseFloat(Math.max(0, settleAmount - payToTargetMess).toFixed(3));

            if (payToTargetMess > 0) {
              const entryId = crypto.randomUUID();
              const entryItem = {
                id: entryId,
                customerId: id,
                amount: -payToTargetMess,
                type: 'PAYMENT',
                reference: `${payRef} (Mess Share)`,
                syncStatus: 'PENDING',
                timestamp: nowIso,
                created_at: nowIso,
                tenantId: 'tenant_askar_01',
                mess_id: targetMessId,
                subledger_type: 'MESS_SHARE'
              };
              insertedLedgerEntries.push(entryItem);
              await tx.execute({
                sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, syncStatus, timestamp, created_at, tenantId, mess_id, subledger_type)
                    VALUES (?, ?, ?, 'PAYMENT', ?, 'PENDING', ?, ?, 'tenant_askar_01', ?, 'MESS_SHARE')`,
                args: [entryId, id, -payToTargetMess, `${payRef} (Mess Share)`, nowIso, nowIso, targetMessId]
              });
              await recordOutboxEvent(tx, 'KHATA_PAYMENT', entryId, {
                customerId: id,
                amount: -payToTargetMess,
                type: 'PAYMENT',
                subledger_type: 'MESS_SHARE',
                mess_id: targetMessId,
                reference: `${payRef} (Mess Share)`,
                created_at: nowIso
              }).catch(() => { });
            }

            if (remainingSurplus > 0) {
              const entryIdAdvance = crypto.randomUUID();
              const entryItem = {
                id: entryIdAdvance,
                customerId: id,
                amount: -remainingSurplus,
                type: 'PAYMENT',
                reference: `${payRef} (Personal Advance Credit)`,
                syncStatus: 'PENDING',
                timestamp: nowIso,
                created_at: nowIso,
                tenantId: 'tenant_askar_01',
                mess_id: null,
                subledger_type: 'PERSONAL'
              };
              insertedLedgerEntries.push(entryItem);
              await tx.execute({
                sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, syncStatus, timestamp, created_at, tenantId, mess_id, subledger_type)
                    VALUES (?, ?, ?, 'PAYMENT', ?, 'PENDING', ?, ?, 'tenant_askar_01', NULL, 'PERSONAL')`,
                args: [entryIdAdvance, id, -remainingSurplus, `${payRef} (Personal Advance Credit)`, nowIso, nowIso]
              });
              await recordOutboxEvent(tx, 'KHATA_PAYMENT', entryIdAdvance, {
                customerId: id,
                amount: -remainingSurplus,
                type: 'PAYMENT',
                subledger_type: 'PERSONAL',
                reference: `${payRef} (Personal Advance Credit)`,
                created_at: nowIso
              }).catch(() => { });
            }
          } else {
            // MODE 2B: Smart Proportional Multi-Mess Allocation across all active rooms
            const messItems = (activeMesses || []).map(m => ({ id: m.mess_id, bal: m.bal }));
            const propResult = calculateProportionalMessAllocation(settleAmount, messItems);

            for (const m of activeMesses) {
              const payToThisMess = propResult.allocations[m.mess_id] || 0;
              if (payToThisMess > 0) {
                const entryIdMess = crypto.randomUUID();
                const entryItem = {
                  id: entryIdMess,
                  customerId: id,
                  amount: -payToThisMess,
                  type: 'PAYMENT',
                  reference: `${payRef} (Mess Share)`,
                  syncStatus: 'PENDING',
                  timestamp: nowIso,
                  created_at: nowIso,
                  tenantId: 'tenant_askar_01',
                  mess_id: m.mess_id,
                  subledger_type: 'MESS_SHARE'
                };
                insertedLedgerEntries.push(entryItem);
                await tx.execute({
                  sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, syncStatus, timestamp, created_at, tenantId, mess_id, subledger_type)
                      VALUES (?, ?, ?, 'PAYMENT', ?, 'PENDING', ?, ?, 'tenant_askar_01', ?, 'MESS_SHARE')`,
                  args: [entryIdMess, id, -payToThisMess, `${payRef} (Mess Share)`, nowIso, nowIso, m.mess_id]
                });
                await recordOutboxEvent(tx, 'KHATA_PAYMENT', entryIdMess, {
                  customerId: id,
                  amount: -payToThisMess,
                  type: 'PAYMENT',
                  subledger_type: 'MESS_SHARE',
                  mess_id: m.mess_id,
                  reference: `${payRef} (Mess Share)`,
                  created_at: nowIso
                }).catch(() => { });
              }
            }

            if (propResult.surplusToPersonal > 0) {
              const entryIdAdvance = crypto.randomUUID();
              const entryItem = {
                id: entryIdAdvance,
                customerId: id,
                amount: -propResult.surplusToPersonal,
                type: 'PAYMENT',
                reference: `${payRef} (Personal Advance Credit)`,
                syncStatus: 'PENDING',
                timestamp: nowIso,
                created_at: nowIso,
                tenantId: 'tenant_askar_01',
                mess_id: null,
                subledger_type: 'PERSONAL'
              };
              insertedLedgerEntries.push(entryItem);
              await tx.execute({
                sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, syncStatus, timestamp, created_at, tenantId, mess_id, subledger_type)
                    VALUES (?, ?, ?, 'PAYMENT', ?, 'PENDING', ?, ?, 'tenant_askar_01', NULL, 'PERSONAL')`,
                args: [entryIdAdvance, id, -propResult.surplusToPersonal, `${payRef} (Personal Advance Credit)`, nowIso, nowIso]
              });
              await recordOutboxEvent(tx, 'KHATA_PAYMENT', entryIdAdvance, {
                customerId: id,
                amount: -propResult.surplusToPersonal,
                type: 'PAYMENT',
                subledger_type: 'PERSONAL',
                reference: `${payRef} (Personal Advance Credit)`,
                created_at: nowIso
              }).catch(() => { });
            }
          }

          ledgerEntry = {
            id: insertedLedgerEntries[0]?.id || crypto.randomUUID(),
            customerId: id,
            amount: -settleAmount,
            type: 'PAYMENT',
            reference: payRef,
            running_balance: Number((previousBalance - settleAmount).toFixed(3)),
            syncStatus: 'PENDING',
            timestamp: nowIso,
            created_at: nowIso,
            tenantId: 'tenant_askar_01',
            mess_id: targetMessId || null,
            subledger_type: 'MESS_SHARE'
          };
        } else {
          // CASE 3: Account Waterfall Settlement (Liquidity-First Salfah Priority Engine)
          // INVARIANT: Priority 1 (Salfah / Physical Cash Out) > Priority 2 (Personal Grocery) > Priority 3 (Mess Share) > Priority 4 (Personal Advance Credit)
          const advBalRes = await tx.execute({
            sql: `SELECT COALESCE(cash_advance_balance, 0) AS advBal FROM Customer WHERE id = ?`,
            args: [id]
          });
          const curAdvBal = Math.max(0, Number(advBalRes.rows?.[0]?.advBal || 0));
          salfahPaid = 0;
          if (curAdvBal > 0 && !isExplicitPersonal && !isExplicitMess && !targetMessId) {
            salfahPaid = parseFloat(Math.min(curAdvBal, settleAmount).toFixed(3));
            if (salfahPaid > 0) {
              const salfahEntryId = crypto.randomUUID();
              const salfahEntryItem = {
                id: salfahEntryId,
                customerId: id,
                amount: -salfahPaid,
                type: 'PAYMENT',
                reference: payRef ? `${payRef} (Cash Advance Repayment)` : 'Payday Cash Advance Repayment',
                syncStatus: 'PENDING',
                timestamp: nowIso,
                created_at: nowIso,
                tenantId: 'tenant_askar_01',
                mess_id: null,
                subledger_type: 'CASH_ADVANCE'
              };
              insertedLedgerEntries.push(salfahEntryItem);
              await tx.execute({
                sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, syncStatus, timestamp, created_at, tenantId, mess_id, subledger_type)
                    VALUES (?, ?, ?, 'PAYMENT', ?, 'PENDING', ?, ?, 'tenant_askar_01', NULL, 'CASH_ADVANCE')`,
                args: [salfahEntryId, id, -salfahPaid, salfahEntryItem.reference, nowIso, nowIso]
              });
              await tx.execute({
                sql: `UPDATE Customer SET cash_advance_balance = MAX(0, ROUND(COALESCE(cash_advance_balance, 0) - ?, 3)) WHERE id = ?`,
                args: [salfahPaid, id]
              });
              await recordOutboxEvent(tx, 'KHATA_PAYMENT', salfahEntryId, {
                customerId: id,
                amount: -salfahPaid,
                type: 'PAYMENT',
                subledger_type: 'CASH_ADVANCE',
                reference: salfahEntryItem.reference,
                created_at: nowIso
              }).catch(() => { });
            }
          }

          const remainingAfterSalfah = parseFloat((settleAmount - salfahPaid).toFixed(3));
          const pAmt = isExplicitMess ? 0 : parseFloat(Math.min(pDebt, remainingAfterSalfah).toFixed(3));
          let remainingToAllocate = parseFloat((remainingAfterSalfah - pAmt).toFixed(3));

          if (pAmt > 0) {
            const entryId = crypto.randomUUID();
            const entryItem = {
              id: entryId,
              customerId: id,
              amount: -pAmt,
              type: 'PAYMENT',
              reference: payRef,
              syncStatus: 'PENDING',
              timestamp: nowIso,
              created_at: nowIso,
              tenantId: 'tenant_askar_01',
              mess_id: null,
              subledger_type: 'PERSONAL'
            };
            insertedLedgerEntries.push(entryItem);
            await tx.execute({
              sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, syncStatus, timestamp, created_at, tenantId, mess_id, subledger_type)
                  VALUES (?, ?, ?, 'PAYMENT', ?, 'PENDING', ?, ?, 'tenant_askar_01', NULL, 'PERSONAL')`,
              args: [entryId, id, -pAmt, payRef, nowIso, nowIso]
            });
            await recordOutboxEvent(tx, 'KHATA_PAYMENT', entryId, {
              customerId: id,
              amount: -pAmt,
              type: 'PAYMENT',
              subledger_type: 'PERSONAL',
              reference: payRef,
              created_at: nowIso
            }).catch(() => { });
          }

          // Allocate remaining payment proportionally across all active mess debts
          if (remainingToAllocate > 0 && activeMesses && activeMesses.length > 0) {
            const messItems = activeMesses.map(m => ({ id: m.mess_id, bal: m.bal }));
            const propResult = calculateProportionalMessAllocation(remainingToAllocate, messItems);

            for (const m of activeMesses) {
              const payToThisMess = propResult.allocations[m.mess_id] || 0;
              if (payToThisMess > 0) {
                const entryIdMess = crypto.randomUUID();
                const entryItem = {
                  id: entryIdMess,
                  customerId: id,
                  amount: -payToThisMess,
                  type: 'PAYMENT',
                  reference: `${payRef} (Mess Balance)`,
                  syncStatus: 'PENDING',
                  timestamp: nowIso,
                  created_at: nowIso,
                  tenantId: 'tenant_askar_01',
                  mess_id: m.mess_id,
                  subledger_type: 'MESS_SHARE'
                };
                insertedLedgerEntries.push(entryItem);
                await tx.execute({
                  sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, syncStatus, timestamp, created_at, tenantId, mess_id, subledger_type)
                      VALUES (?, ?, ?, 'PAYMENT', ?, 'PENDING', ?, ?, 'tenant_askar_01', ?, 'MESS_SHARE')`,
                  args: [entryIdMess, id, -payToThisMess, `${payRef} (Mess Balance)`, nowIso, nowIso, m.mess_id]
                });
                await recordOutboxEvent(tx, 'KHATA_PAYMENT', entryIdMess, {
                  customerId: id,
                  amount: -payToThisMess,
                  type: 'PAYMENT',
                  subledger_type: 'MESS_SHARE',
                  mess_id: m.mess_id,
                  reference: `${payRef} (Mess Balance)`,
                  created_at: nowIso
                }).catch(() => { });
              }
            }
            remainingToAllocate = propResult.surplusToPersonal;
          }

          // Carve out pending Deferred Card Deposit from overpayment before crediting Personal Advance Credit
          const depCheckPre = await tx.execute({
            sql: `SELECT card_deposit_status, card_deposit_amount FROM Customer WHERE id = ?`,
            args: [id]
          });
          const preDepStatus = depCheckPre.rows?.[0]?.card_deposit_status;
          const preDepAmt = Number(depCheckPre.rows?.[0]?.card_deposit_amount || 0);
          const hasDeferredDeposit = preDepAmt > 0 && ['IN_CREDIT', 'DEFERRED_CREDIT', 'DEFERRED_PAYDAY'].includes(String(preDepStatus || '').toUpperCase());
          if (hasDeferredDeposit && remainingToAllocate >= preDepAmt - 0.001) {
            deferredDepositPaid = Number(preDepAmt.toFixed(3));
            remainingToAllocate = Math.max(0, Number((remainingToAllocate - deferredDepositPaid).toFixed(3)));
            const depSettleId = `DEP-PAY-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
            await tx.execute({
              sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, subledger_type)
                    VALUES (?, 'tenant_askar_01', ?, ?, 'CARD_DEPOSIT', ?, 0, 'PENDING', ?, ?, 'DEPOSIT')`,
              args: [depSettleId, id, -deferredDepositPaid, `${payRef} (Card Deposit Cleared)`, nowIso, nowIso]
            });
          }

          // If payment exceeds debt + any deferred deposit, credit genuine remainder to personal tab as advance credit
          if (remainingToAllocate > 0) {
            const entryIdAdvance = crypto.randomUUID();
            const entryItem = {
              id: entryIdAdvance,
              customerId: id,
              amount: -remainingToAllocate,
              type: 'PAYMENT',
              reference: `${payRef} (Advance Credit)`,
              syncStatus: 'PENDING',
              timestamp: nowIso,
              created_at: nowIso,
              tenantId: 'tenant_askar_01',
              mess_id: null,
              subledger_type: 'PERSONAL'
            };
            insertedLedgerEntries.push(entryItem);
            await tx.execute({
              sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, syncStatus, timestamp, created_at, tenantId, mess_id, subledger_type)
                  VALUES (?, ?, ?, 'PAYMENT', ?, 'PENDING', ?, ?, 'tenant_askar_01', NULL, 'PERSONAL')`,
              args: [entryIdAdvance, id, -remainingToAllocate, `${payRef} (Advance Credit)`, nowIso, nowIso]
            });
            await recordOutboxEvent(tx, 'KHATA_PAYMENT', entryIdAdvance, {
              customerId: id,
              amount: -remainingToAllocate,
              type: 'PAYMENT',
              subledger_type: 'PERSONAL',
              reference: `${payRef} (Advance Credit)`,
              created_at: nowIso
            }).catch(() => { });
          }

          ledgerEntry = {
            id: insertedLedgerEntries[0]?.id || crypto.randomUUID(),
            customerId: id,
            amount: -settleAmount,
            type: 'PAYMENT',
            reference: payRef,
            running_balance: Number((previousBalance - settleAmount).toFixed(3)),
            syncStatus: 'PENDING',
            timestamp: nowIso,
            created_at: nowIso,
            tenantId: 'tenant_askar_01',
            mess_id: null,
            subledger_type: 'PERSONAL'
          };
        }

        // 1.5. Baqala Goodwill Round-Off Engine (Strict Invariant: Bounded Micro-Forgiveness)
        const { forgiveMicroBalance, forgiveGoodwill, goodwillDiscount } = request.body || {};
        const currentInterimBalance = Number((previousBalance - settleAmount).toFixed(3));

        if ((forgiveMicroBalance || forgiveGoodwill || (Number(goodwillDiscount) > 0)) && currentInterimBalance > 0 && currentInterimBalance <= 0.500) {
          appliedGoodwill = Math.min(currentInterimBalance, Number(goodwillDiscount) > 0 ? Number(goodwillDiscount) : currentInterimBalance);
          appliedGoodwill = Number(appliedGoodwill.toFixed(3));

          // Hard threshold check: Cashier can auto round-off <= 50 fils (BD 0.050).
          // Discounts > 50 fils require Manager PIN authorization.
          if (appliedGoodwill > 0.050) {
            const mgrAuth = await isManagerAuthorized(request);
            if (!mgrAuth.authorized) {
              const err = new Error(`Goodwill round-off discount of BD ${appliedGoodwill.toFixed(3)} exceeds cashier limit of BD 0.050 (50 fils). Manager PIN required.`);
              err.statusCode = 403;
              throw err;
            }
          }

          if (appliedGoodwill > 0) {
            const discountEntryId = crypto.randomUUID();
            const discountItem = {
              id: discountEntryId,
              customerId: id,
              amount: -appliedGoodwill,
              type: 'DISCOUNT',
              reference: 'Store Goodwill Discount (Baqala Kasr Round-Off)',
              syncStatus: 'PENDING',
              timestamp: nowIso,
              created_at: nowIso,
              tenantId: 'tenant_askar_01',
              mess_id: null,
              subledger_type: 'GOODWILL'
            };
            insertedLedgerEntries.push(discountItem);
            await tx.execute({
              sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, syncStatus, timestamp, created_at, tenantId, mess_id, subledger_type)
                    VALUES (?, ?, ?, 'DISCOUNT', 'Store Goodwill Discount (Baqala Kasr Round-Off)', 'PENDING', ?, ?, 'tenant_askar_01', NULL, 'GOODWILL')`,
              args: [discountEntryId, id, -appliedGoodwill, nowIso, nowIso]
            });
            await recordOutboxEvent(tx, 'KHATA_PAYMENT', discountEntryId, {
              customerId: id,
              amount: -appliedGoodwill,
              type: 'DISCOUNT',
              subledger_type: 'GOODWILL',
              reference: 'Store Goodwill Discount (Baqala Kasr Round-Off)',
              created_at: nowIso
            }).catch(() => { });
          }
        }

        if (idemTag) {
          const taggedIds = new Set();
          for (const ent of insertedLedgerEntries) {
            if (ent?.id) {
              ent.notes = idemTag;
              taggedIds.add(ent.id);
              await tx.execute({
                sql: `UPDATE KhataLedger SET notes = ? WHERE id = ?`,
                args: [idemTag, ent.id]
              });
            }
          }
          if (ledgerEntry?.id && !taggedIds.has(ledgerEntry.id)) {
            ledgerEntry.notes = idemTag;
            await tx.execute({
              sql: `UPDATE KhataLedger SET notes = ? WHERE id = ?`,
              args: [idemTag, ledgerEntry.id]
            });
          }
        }

        // 2. Lock the ledger and calculate the exact new sums
        const sumResult = await tx.execute({
          sql: `SELECT ROUND(COALESCE(SUM(
            CASE 
              WHEN type NOT IN ('CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND')
                   AND COALESCE(subledger_type, '') NOT IN ('DEPOSIT', 'DEPOSIT_DEFERRED', 'CASH_ADVANCE')
              THEN amount 
              ELSE 0 
            END
          ), 0), 3) AS balance FROM KhataLedger WHERE customerId = ?`,
          args: [id]
        });
        newBalance = Number(sumResult.rows[0].balance).toFixed(3);

        const pResult = await tx.execute({
          sql: `SELECT ROUND(COALESCE(SUM(CASE WHEN (mess_id IS NULL OR mess_id = '' OR mess_id NOT IN (SELECT id FROM MessGroup)) AND type NOT IN ('CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND') AND COALESCE(subledger_type, '') NOT IN ('DEPOSIT', 'DEPOSIT_DEFERRED', 'CASH_ADVANCE') THEN amount ELSE 0 END), 0), 3) AS bal FROM KhataLedger WHERE customerId = ?`,
          args: [id]
        });
        const mResult = await tx.execute({
          sql: `SELECT ROUND(COALESCE(SUM(CASE WHEN (mess_id IS NOT NULL AND mess_id != '' AND mess_id IN (SELECT id FROM MessGroup)) AND type NOT IN ('CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND') AND COALESCE(subledger_type, '') NOT IN ('DEPOSIT', 'DEPOSIT_DEFERRED', 'CASH_ADVANCE') THEN amount ELSE 0 END), 0), 3) AS bal FROM KhataLedger WHERE customerId = ?`,
          args: [id]
        });
        newPersonalBalance = Number(pResult.rows[0]?.bal || 0);
        newMessShare = Math.max(0, Number(mResult.rows[0]?.bal || 0));

        const advResult = await tx.execute({
          sql: `SELECT COALESCE(cash_advance_balance, 0) AS advBal FROM Customer WHERE id = ?`,
          args: [id]
        });
        newCashAdvanceBalance = Number(advResult.rows[0]?.advBal || 0);

        // Advance Credit Quarantine & Zero-Drift Kasr Invariant:
        // Quarantines negative personal balance from communal mess liability.
        // Collectible balance due is strictly positive personal debt + mess share.
        collectibleDue = Number((Math.max(0, newPersonalBalance) + newMessShare).toFixed(3));
        if (appliedGoodwill > 0 && collectibleDue <= 0.001) {
          collectibleDue = 0;
          newBalance = '0.000';
        }

        // 3. Update the Customer profile with the validated collectible sum
        await tx.execute({
          sql: 'UPDATE Customer SET balance = ? WHERE id = ?',
          args: [collectibleDue.toFixed(3), id]
        });

        // 3b. Settle open KhataBillingCycle records FIFO and update KhataRiskSnapshot atomically
        await recordKhataPaymentCycles({
          customerId: id,
          amount: settleAmount,
          referenceDate: nowIso,
          executor: tx
        }).catch((err) => {
          console.warn('[KhataSettle] Non-fatal billing cycle settle notice:', err?.message || err);
        });

        // 4. Deferred Payday Card Deposit Transition:
        // Only transition status from 'DEFERRED_PAYDAY' -> 'HELD' when the deposit portion was actually covered by payment surplus.
        const custDepRes = await tx.execute({
          sql: `SELECT card_deposit_status, card_deposit_amount, card_deposit_receipt_no FROM Customer WHERE id = ?`,
          args: [id]
        });
        const custDepStatus = custDepRes.rows[0]?.card_deposit_status;
        const custDepAmt = Number(custDepRes.rows[0]?.card_deposit_amount || 0);
        transitionedDepStatus = null;
        if (!isDepositTarget && (custDepStatus === 'IN_CREDIT' || custDepStatus === 'DEFERRED_CREDIT' || custDepStatus === 'DEFERRED_PAYDAY') && deferredDepositPaid >= custDepAmt - 0.001 && custDepAmt > 0) {
          transitionedDepStatus = 'HELD';
          await tx.execute({
            sql: `UPDATE Customer SET card_deposit_status = 'HELD', card_deposit_date = ? WHERE id = ?`,
            args: [nowIso, id]
          });

          // Insert custodial trust ledger record verifying deposit has been paid and is now held
          const depHoldId = `DEP-HLD-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
          await tx.execute({
            sql: `INSERT INTO KhataLedger (
            id, tenantId, customerId, amount, type, reference, running_balance,
            syncStatus, timestamp, created_at, subledger_type
          ) VALUES (?, 'tenant_askar_01', ?, 0, 'CARD_DEPOSIT', ?, ?, 'PENDING', ?, ?, 'DEPOSIT')
          ON CONFLICT(id) DO NOTHING`,
            args: [
              depHoldId,
              id,
              `Card Security Deposit Cleared with Credit Payment - Held in Custodial Trust: BD ${custDepAmt.toFixed(3)}`,
              Number(newBalance),
              nowIso,
              nowIso
            ]
          });
        }
      });

      // Broadcast atomic settlement delta to all connected POS registers
      if (fastify.websocketServer?.clients) {
        fastify.websocketServer.clients.forEach(client => {
          if (client.readyState === 1) {
            client.send(JSON.stringify({
              type: 'KHATA_BALANCE_UPDATED',
              customerId: id,
              delta: -settleAmount,
              balance: Number(newBalance),
              personalBalance: Number(newPersonalBalance),
              messShare: Number(newMessShare)
            }));
          }
        });
      }

      // Ordered Cloud Mirror FIRST -> PWA & APK Push Notification for Settlement (Zero-SPOF + No Stale Race)
      setImmediate(async () => {
        if (insertedLedgerEntries.length > 0) {
          await raceTimeout(Promise.allSettled(insertedLedgerEntries.map((ent) => mirrorLedgerEntryToCloud(ent))), 1500);
        }
        try {
          broadcastTransactionEvent({
            txType: 'KHATA_PAYMENT',
            title: `Payment Received • ${customer.name || 'Customer'}`,
            message: `${Number(settleAmount).toFixed(3)} BHD received via ${paymentMethod || 'CASH'}. New balance: ${Number(newBalance).toFixed(3)} BHD`,
            amount: settleAmount,
            newBalance: Number(newBalance),
            paymentMethod: paymentMethod || 'CASH',
            customerId: id,
            customerName: customer.name,
            reference: receiptNo || '',
            metadata: {
              customerId: id,
              receiptNo,
              previousBalance,
              newBalance: Number(newBalance)
            }
          });
        } catch (_) { }
      });

      const resolvedDepStatus = isDepositTarget ? 'HELD' : (transitionedDepStatus || customer.card_deposit_status || 'NONE');
      const advanceCreditAmt = newPersonalBalance < 0 ? Math.abs(Number(newPersonalBalance.toFixed(3))) : 0.0;
      const updatedCustomer = {
        ...customer,
        balance: Number(collectibleDue.toFixed(3)),
        currentBalance: Number(collectibleDue.toFixed(3)),
        personalBalance: Math.max(0, Number(newPersonalBalance.toFixed(3))),
        advanceCredit: advanceCreditAmt,
        advanceStoreCredit: advanceCreditAmt,
        messShare: Number(newMessShare),
        cashAdvanceBalance: Number(newCashAdvanceBalance),
        cash_advance_balance: Number(newCashAdvanceBalance),
        card_deposit_status: resolvedDepStatus,
        depositStatus: resolvedDepStatus,
        card_deposit_amount: Number(customer.card_deposit_amount || 0),
        depositAmount: Number(customer.card_deposit_amount || 0)
      };

      // Engine 6: FIFO Amortization & Aging Breakdown
      let customerAging = null;
      let settledInvoices = [];
      try {
        const fifoResult = await FifoEngine.computeCustomerFifo(id, {}, db);
        if (fifoResult) {
          customerAging = fifoResult.aging;
          settledInvoices = (fifoResult.invoices || []).filter(inv => inv.status === 'PAID' || inv.status === 'PARTIAL');
        }
      } catch (fifoErr) {
        request.log.warn(fifoErr, 'Failed to compute FIFO breakdown after settlement');
      }

      return reply.send({
        success: true,
        message: 'Debt settled successfully',
        result: updatedCustomer,
        customerName: customer.name,
        amountPaid: settleAmount,
        settledAmount: settleAmount,
        salfahPaid,
        goodwillDiscount: appliedGoodwill,
        isGoodwillForgiven: appliedGoodwill > 0,
        previousBalance: Number(previousBalance.toFixed(3)),
        newBalance: Number(collectibleDue.toFixed(3)),
        personalBalance: Math.max(0, Number(newPersonalBalance.toFixed(3))),
        advanceCredit: advanceCreditAmt,
        advanceStoreCredit: advanceCreditAmt,
        messShare: Number(newMessShare),
        cashAdvanceBalance: Number(newCashAdvanceBalance),
        cash_advance_balance: Number(newCashAdvanceBalance),
        paymentMethod: paymentMethod || 'CASH',
        receiptNo,
        timestamp: ledgerEntry?.timestamp,
        customer: updatedCustomer,
        ledgerEntry,
        aging: customerAging,
        settledInvoices
      });
    } catch (err) {
      request.log.error(err, 'Failed to settle customer debt');
      const status = err?.statusCode || 500;
      return reply.code(status).send({ error: err?.message || 'Database transaction failed', details: err?.message, stack: err?.stack });
    } finally {
      if (inFlightKey) inFlightSettlementKeys.delete(inFlightKey);
    }
  };

  // Apply Quarantined Personal Advance Store Credit to Mess Share Debt
  fastify.post('/api/customers/:id/apply-advance-credit', async (request, reply) => {
    const { id } = request.params;
    const { amount, messId } = request.body || {};
    try {
      const customer = await getCustomerWithBalanceById(id);
      if (!customer) return reply.status(404).send({ success: false, error: 'Customer not found' });
      const advCredit = Number(customer.advanceCredit || 0);
      if (advCredit <= 0) {
        return reply.status(400).send({ success: false, error: 'Customer has no advance store credit available.' });
      }

      const mShare = Number(customer.messShare || 0);
      if (mShare <= 0) {
        return reply.status(400).send({ success: false, error: 'Customer has no outstanding mess debt to clear.' });
      }

      const targetMessId = messId || customer.messes?.[0]?.id || customer.mess_id;
      const transferAmount = parseFloat(Math.min(advCredit, mShare, Number(amount) > 0 ? Number(amount) : advCredit).toFixed(3));
      if (transferAmount <= 0) {
        return reply.status(400).send({ success: false, error: 'Invalid transfer amount' });
      }

      const nowIso = getRegionalIsoString();
      const debitEntryId = crypto.randomUUID();
      const creditEntryId = crypto.randomUUID();

      await db.transaction(async (tx) => {
        // 1. Debit Personal Tab (consumes advance credit)
        await tx.execute({
          sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, syncStatus, timestamp, created_at, tenantId, mess_id, subledger_type)
                VALUES (?, ?, ?, 'ADJUSTMENT', 'Applied Personal Advance Credit to Mess Share', 'PENDING', ?, ?, 'tenant_askar_01', NULL, 'PERSONAL')`,
          args: [debitEntryId, id, transferAmount, nowIso, nowIso]
        });

        // 2. Credit Mess Share (clears communal room liability)
        await tx.execute({
          sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, syncStatus, timestamp, created_at, tenantId, mess_id, subledger_type)
                VALUES (?, ?, ?, 'PAYMENT', 'Paid from Personal Advance Credit', 'PENDING', ?, ?, 'tenant_askar_01', ?, 'MESS_SHARE')`,
          args: [creditEntryId, id, -transferAmount, nowIso, nowIso, targetMessId]
        });

        // 3. Update customer balance
        await tx.execute({
          sql: `UPDATE Customer SET balance = (
            SELECT ROUND(COALESCE(SUM(CASE WHEN l.type NOT IN ('CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND') AND COALESCE(l.subledger_type, '') NOT IN ('DEPOSIT', 'DEPOSIT_DEFERRED', 'CASH_ADVANCE') THEN l.amount ELSE 0 END), 0), 3)
            FROM KhataLedger l WHERE l.customerId = ?
          ), updatedAt = datetime('now') WHERE id = ?`,
          args: [id, id]
        });
      });

      const debitEntry = {
        id: debitEntryId,
        customerId: id,
        amount: transferAmount,
        type: 'ADJUSTMENT',
        reference: 'Applied Personal Advance Credit to Mess Share',
        syncStatus: 'PENDING',
        timestamp: nowIso,
        created_at: nowIso,
        tenantId: 'tenant_askar_01',
        mess_id: null,
        subledger_type: 'PERSONAL'
      };
      const creditEntry = {
        id: creditEntryId,
        customerId: id,
        amount: -transferAmount,
        type: 'PAYMENT',
        reference: 'Paid from Personal Advance Credit',
        syncStatus: 'PENDING',
        timestamp: nowIso,
        created_at: nowIso,
        tenantId: 'tenant_askar_01',
        mess_id: targetMessId,
        subledger_type: 'MESS_SHARE'
      };

      const updated = await getCustomerWithBalanceById(id);
      setImmediate(async () => {
        await raceTimeout(
          Promise.allSettled([mirrorLedgerEntryToCloud(debitEntry), mirrorLedgerEntryToCloud(creditEntry)]),
          1500
        );
        try {
          broadcastTransactionEvent({
            txType: 'ADVANCE_CREDIT_APPLIED',
            customerId: id,
            customerName: customer.name,
            amount: transferAmount,
            newBalance: Number(updated?.currentBalance || 0)
          });
        } catch {}
      });
      return reply.send({
        success: true,
        message: `Applied BD ${transferAmount.toFixed(3)} advance credit to mess share debt successfully.`,
        transferredAmount: transferAmount,
        customer: updated
      });
    } catch (err) {
      request.log.error(err, 'Failed to apply advance credit');
      return reply.status(500).send({ success: false, error: 'Failed to apply advance credit', details: err?.message });
    }
  });

  fastify.post('/api/customers/:id/settle', handleCustomerSettle);
  fastify.post('/api/khata/pay', async (request, reply) => {
    const { customerId, id } = request.body || {};
    const targetId = customerId || id;
    if (!targetId) {
      return reply.status(400).send({ success: false, error: 'customerId is required' });
    }
    request.params = { id: targetId };
    return await handleCustomerSettle(request, reply);
  });

  // Engine 6: FIFO Customer Invoice Schedule & Aging Breakdown
  fastify.get('/api/customers/:id/invoices', async (request, reply) => {
    const { id } = request.params;
    const { onlyOpen, subledgerType, messId } = request.query || {};
    try {
      const customer = await getCustomerWithBalanceById(id);
      if (!customer) {
        return reply.status(404).send({ success: false, error: 'Customer not found' });
      }

      const fifoResult = await FifoEngine.computeCustomerFifo(id, {
        onlyOpen: onlyOpen === 'true' || onlyOpen === '1',
        subledgerType,
        messId
      }, db);

      return reply.send({
        success: true,
        customerId: id,
        customerName: customer.name,
        customerPhone: customer.phone,
        totalBalance: customer.currentBalance,
        personalBalance: customer.personalBalance,
        messShare: customer.messShare,
        cashAdvanceBalance: customer.cashAdvanceBalance,
        advanceCredit: customer.advanceCredit,
        fifo: fifoResult
      });
    } catch (err) {
      request.log.error(err, 'Failed to compute customer invoice schedule');
      return reply.status(500).send({ success: false, error: 'Failed to compute invoice schedule', details: err?.message });
    }
  });

  // Engine 6: Whole-Store Debt Aging Radar Report
  fastify.get('/api/khata/aging-report', async (request, reply) => {
    try {
      const report = await FifoEngine.computeStoreDebtAgingReport(db);
      return reply.send({
        success: true,
        report
      });
    } catch (err) {
      request.log.error(err, 'Failed to generate store debt aging report');
      return reply.status(500).send({ success: false, error: 'Failed to generate debt aging report', details: err?.message });
    }
  });

  // --- Khata BenefitPay Settlement Claims (Option 3: Cashier Approval Workflow) ---
  // Submit Customer Settlement Claim (Invoked by BenefitPayModal.jsx /api/checkout/confirm)
  const handleCheckoutConfirm = async (request, reply) => {
    try {
      const {
        customerId,
        amount,
        reference,
        paymentTarget,
        targetMessId,
        targetName
      } = request.body || {};

      if (!customerId || !reference) {
        return reply.status(400).send({ success: false, error: 'Customer ID and BenefitPay reference are required' });
      }

      const cleanRef = String(reference).trim();
      if (cleanRef.length < 4) {
        return reply.status(400).send({ success: false, error: 'BenefitPay reference must be at least 4 digits' });
      }

      const claimAmount = Number(amount || 0);
      if (isNaN(claimAmount) || claimAmount <= 0) {
        return reply.status(400).send({ success: false, error: 'Valid payment amount required' });
      }

      const custRes = await db.execute({
        sql: 'SELECT id, name, phone, balance FROM Customer WHERE id = ? LIMIT 1',
        args: [customerId]
      });
      const customer = custRes.rows?.[0];
      const custName = customer?.name || targetName || 'Customer';

      const claimId = `claim_bp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const notes = JSON.stringify({ paymentTarget, targetMessId, targetName });

      await db.execute({
        sql: `INSERT INTO KhataSettlementClaim (
          id, customerId, customerName, amount, reference, channel, status, notes, tenantId, createdAt
        ) VALUES (?, ?, ?, ?, ?, 'BENEFIT_PAY', 'PENDING', ?, 'tenant_askar_01', CURRENT_TIMESTAMP)`,
        args: [claimId, customerId, custName, claimAmount, cleanRef, notes]
      });

      try {
        broadcastTransactionEvent({
          eventId: `CLAIM_SUB_${claimId}`,
          txType: 'BENEFIT_CLAIM_SUBMITTED',
          customerId,
          customerName: custName,
          amount: claimAmount,
          reference: cleanRef
        });
      } catch {}

      return reply.send({
        success: true,
        id: claimId,
        reference: cleanRef,
        claimedAmount: claimAmount,
        status: 'PENDING',
        message: 'BenefitPay settlement claim submitted successfully for cashier review.'
      });
    } catch (err) {
      fastify.log.error('Submit settlement claim error:', err);
      return reply.status(500).send({ success: false, error: 'Failed to submit settlement claim' });
    }
  };

  fastify.post('/api/checkout/confirm', handleCheckoutConfirm);
  fastify.post('/api/khata/claims/submit', handleCheckoutConfirm);

  // Customer Sovereign PIN Change / Reset Endpoint (Invoked by KhataStatement.jsx)
  fastify.post('/api/auth/change-pin', async (request, reply) => {
    try {
      const { uuid, id, oldPin, newPin } = request.body || {};
      const customerId = uuid || id;

      if (!customerId) {
        return reply.status(400).send({ success: false, error: 'Customer identifier (uuid) is required' });
      }

      const cleanNewPin = String(newPin || '').trim();
      if (!cleanNewPin || cleanNewPin.length !== 4) {
        return reply.status(400).send({ success: false, error: 'New PIN must be exactly 4 digits' });
      }

      const custRes = await db.execute({
        sql: 'SELECT id, name, pin, khata_pin, khataPin FROM Customer WHERE id = ? LIMIT 1',
        args: [customerId]
      });
      const customer = custRes.rows?.[0];
      if (!customer) {
        return reply.status(404).send({ success: false, error: 'Customer account not found' });
      }

      const storedPin = String(customer.khata_pin || customer.khataPin || customer.pin || '').trim();
      if (storedPin) {
        const cleanOldPin = String(oldPin || '').trim();
        if (!cleanOldPin) {
          return reply.status(400).send({ success: false, error: 'Current PIN required' });
        }

        let isValid = false;
        if (storedPin.startsWith('$2a$') || storedPin.startsWith('$2b$')) {
          isValid = await bcrypt.compare(cleanOldPin, storedPin).catch(() => false);
        } else {
          isValid = (cleanOldPin === storedPin);
        }

        if (!isValid) {
          return reply.status(401).send({ success: false, error: 'Incorrect current PIN' });
        }
      }

      const hashedPin = await bcrypt.hash(cleanNewPin, 10);
      await db.execute({
        sql: 'UPDATE Customer SET khata_pin = ?, khataPin = ?, pin = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
        args: [hashedPin, hashedPin, hashedPin, customerId]
      });

      const deviceToken = generateKhataDeviceToken(customerId, hashedPin);
      return reply.send({
        success: true,
        hasPin: true,
        deviceToken,
        message: 'Khata PIN updated successfully'
      });
    } catch (err) {
      fastify.log.error('Change PIN error:', err);
      return reply.status(500).send({ success: false, error: 'Failed to update PIN' });
    }
  });

  fastify.get('/api/khata/claims/pending', async (request, reply) => {
    const auth = await isStaffAuthorized(request);
    if (!auth.authorized) {
      return reply.code(401).send({ success: false, error: 'Staff or Manager authorization required.' });
    }

    try {
      const claims = await db.execute(`
        SELECT c.id, c.customerId, c.customerName, c.amount, c.reference, c.channel, c.status, c.createdAt,
               cust.phone, cust.balance AS currentBalance
        FROM KhataSettlementClaim c
        LEFT JOIN Customer cust ON cust.id = c.customerId
        WHERE c.status = 'PENDING'
        ORDER BY c.createdAt ASC
      `);
      return reply.send({ success: true, claims: claims.rows || [] });
    } catch (err) {
      fastify.log.error('Fetch pending claims error:', err);
      return reply.code(500).send({ error: 'Failed to fetch pending claims' });
    }
  });

  fastify.post('/api/khata/claims/:claimId/approve', async (request, reply) => {
    const auth = await isStaffAuthorized(request);
    if (!auth.authorized) {
      return reply.code(401).send({ success: false, error: 'Staff or Manager authorization required.' });
    }

    const { claimId } = request.params;
    const reviewer = auth.user?.name || request.body?.reviewer || 'Cashier';

    try {
      const claimRes = await db.execute({
        sql: "SELECT * FROM KhataSettlementClaim WHERE id = ? AND status = 'PENDING' LIMIT 1",
        args: [claimId]
      });

      if (!claimRes.rows || claimRes.rows.length === 0) {
        return reply.code(404).send({ success: false, error: 'Pending settlement claim not found or already processed' });
      }

      const claim = claimRes.rows[0];
      const customer = await db.orm.Customer.where({ id: claim.customerId }).all().first();
      if (!customer) {
        return reply.code(404).send({ success: false, error: 'Customer account not found' });
      }

      const prevBalance = Number(customer.balance || 0);
      const clearAmount = Math.min(Number(claim.amount), prevBalance);
      const newBalance = Math.max(0, prevBalance - clearAmount);
      const paymentRef = `BenefitPay Fawri+ Verified (Ref: ${claim.reference})`;
      const ledgerId = `bp_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

      await db.transaction(async (tx) => {
        // 1. Mark claim approved
        await tx.execute({
          sql: "UPDATE KhataSettlementClaim SET status = 'APPROVED', reviewedAt = strftime('%Y-%m-%dT%H:%M:%fZ','now'), reviewedBy = ? WHERE id = ?",
          args: [reviewer, claimId]
        });

        // 2. Insert payment into KhataLedger
        await tx.orm.KhataLedger.create({
          id: ledgerId,
          customerId: customer.id,
          amount: -clearAmount,
          type: 'PAYMENT',
          reference: paymentRef,
          running_balance: newBalance,
          syncStatus: 'PENDING',
          timestamp: new Date(),
          created_at: new Date(),
          tenantId: 'tenant_askar_01'
        });

        // 3. Update customer balance
        await tx.execute({
          sql: 'UPDATE Customer SET balance = ? WHERE id = ?',
          args: [newBalance.toFixed(3), customer.id]
        });
      });

      // Broadcast settlement delta to all connected registers
      if (fastify.websocketServer?.clients) {
        fastify.websocketServer.clients.forEach(client => {
          if (client.readyState === 1) {
            client.send(JSON.stringify({
              type: 'KHATA_BALANCE_UPDATED',
              customerId: customer.id,
              delta: -clearAmount,
              balance: Number(newBalance.toFixed(3))
            }));
          }
        });
      }

      try {
        broadcastTransactionEvent({
          eventId: `CLAIM_APP_${claimId}`,
          txType: 'BENEFIT_CLAIM_APPROVED',
          customerId: customer.id,
          customerName: customer.name,
          amount: clearAmount,
          newBalance: Number(newBalance.toFixed(3)),
          paymentMethod: 'BENEFIT_PAY',
          reference: claim.reference
        });
      } catch {}

      return reply.send({
        success: true,
        message: 'Settlement claim approved and balance deducted successfully',
        clearedAmount: clearAmount,
        newBalance: newBalance.toFixed(3),
        reference: paymentRef,
        customerId: customer.id,
        customerName: customer.name
      });
    } catch (err) {
      fastify.log.error('Approve Claim Error:', err);
      return reply.code(500).send({ success: false, error: 'Failed to approve claim: ' + err.message });
    }
  });

  fastify.post('/api/khata/claims/:claimId/reject', async (request, reply) => {
    const auth = await isStaffAuthorized(request);
    if (!auth.authorized) {
      return reply.code(401).send({ success: false, error: 'Staff or Manager authorization required.' });
    }

    const { claimId } = request.params;
    const reviewer = auth.user?.name || request.body?.reviewer || 'Cashier';
    const { reason = 'Unverified payment reference' } = request.body || {};

    try {
      const claimRes = await db.execute({
        sql: "SELECT * FROM KhataSettlementClaim WHERE id = ? AND status = 'PENDING' LIMIT 1",
        args: [claimId]
      });

      if (!claimRes.rows || claimRes.rows.length === 0) {
        return reply.code(404).send({ success: false, error: 'Pending settlement claim not found or already processed' });
      }

      await db.execute({
        sql: "UPDATE KhataSettlementClaim SET status = 'REJECTED', reviewedAt = strftime('%Y-%m-%dT%H:%M:%fZ','now'), reviewedBy = ?, notes = ? WHERE id = ?",
        args: [reviewer, reason, claimId]
      });

      const rejectedClaim = claimRes.rows[0];
      try {
        broadcastTransactionEvent({
          eventId: `CLAIM_REJ_${claimId}`,
          txType: 'BENEFIT_CLAIM_REJECTED',
          customerId: rejectedClaim.customerId,
          customerName: rejectedClaim.customerName,
          amount: Number(rejectedClaim.amount || 0),
          reference: rejectedClaim.reference,
          reason
        });
      } catch {}

      return reply.send({
        success: true,
        message: 'Settlement claim rejected. Customer balance remains unchanged.'
      });
    } catch (err) {
      fastify.log.error('Reject Claim Error:', err);
      return reply.code(500).send({ success: false, error: 'Failed to reject claim: ' + err.message });
    }
  });



  // --- Khata Ledger Outbox / Sync Engine Routes ---
  // 4b. Khata Ledger Sync Receiver (Append-Only Event Sourcing - completely immune to Split-Brain)
  fastify.post('/api/sync/khata-ledger', async (request, reply) => {
    const incomingEntries = request.body;
    if (!Array.isArray(incomingEntries)) {
      return reply.code(400).send({ success: false, error: 'Request body must be an array of ledger entries' });
    }

    try {
      let appendedCount = 0;
      await db.transaction(async (tx) => {
        for (const entry of incomingEntries) {
          const existing = await tx.orm.KhataLedger.where({ id: entry.id }).all().first();
          if (!existing) {
            await tx.orm.KhataLedger.create({
              id: entry.id,
              customerId: entry.customerId,
              amount: Number(entry.amount),
              type: entry.type || (Number(entry.amount) < 0 ? 'PAYMENT_IN' : 'SALE'),
              syncStatus: 'SYNCED',
              timestamp: entry.timestamp ? new Date(entry.timestamp) : new Date(),
              tenantId: entry.tenantId || 'tenant_askar_01',
            });
            appendedCount++;
          }
        }
      });

      return { success: true, appendedCount, message: `Appended ${appendedCount} new ledger entries safely.` };
    } catch (error) {
      fastify.log.error('Khata ledger sync failed', error);
      return reply.status(500).send({ success: false, error: 'Database ledger write failed.' });
    }
  });

  // 4c. Khata Ledger Delta Provider (Pull append-only transactions newer than timestamp)
  fastify.get('/api/sync/khata-ledger', async (request, reply) => {
    const { lastSyncDate } = request.query || {};

    try {
      if (!lastSyncDate) {
        const res = await db.execute('SELECT * FROM KhataLedger ORDER BY timestamp DESC LIMIT 1000');
        return { success: true, entries: res.rows || [] };
      }

      const cutoffIso = new Date(lastSyncDate).toISOString();
      const res = await db.execute({
        sql: 'SELECT * FROM KhataLedger WHERE timestamp > ? ORDER BY timestamp ASC',
        args: [cutoffIso]
      });

      return { success: true, entries: res.rows || [] };
    } catch (error) {
      fastify.log.error('Failed to fetch ledger updates', error);
      return reply.status(500).send({ error: 'Failed to fetch ledger updates' });
    }
  });

  // --- CRDT Event-Sourced Atomic Khata Charge Endpoint ---
  // Decouples balance calculation from individual registers: appends delta to KhataLedger
  // and applies atomic relative delta (balance = balance + ?) to prevent concurrent overwrites.
  const handleKhataCharge = async (request, reply) => {
    const { customerId, customer_id, amount, invoiceNo, reference } = request.body || {};
    const effectiveCustomerId = customerId || customer_id;
    const effectiveInvoiceNo = invoiceNo || reference || `INV-${Date.now()}`;
    const numAmount = Number(amount);

    if (!effectiveCustomerId || isNaN(numAmount)) {
      return reply.code(400).send({ error: 'Missing customerId or invalid amount' });
    }

    const database = fastify.db || db;

    // Verify customer exists and is not frozen
    try {
      const custCheck = await database.execute({
        sql: `SELECT id, name, is_active, isActive FROM Customer WHERE id = ? OR access_token = ? LIMIT 1`,
        args: [effectiveCustomerId, effectiveCustomerId]
      });
      if (custCheck.rows && custCheck.rows.length > 0) {
        const cust = custCheck.rows[0];
        if (cust.is_active === 0 || cust.isActive === 0) {
          return reply.code(403).send({
            success: false,
            error: 'Customer Khata account is FROZEN. In-store credit purchases are locked by customer.',
            isFrozen: true
          });
        }
      }
    } catch (e) {
      console.warn('Customer active check warning:', e?.message);
    }

    try {
      const chargeTimeIso = ensureRegionalIso(request.body?.createdAt || request.body?.timestamp);
      const chargeResult = await KhataService.chargeCustomer({
        customerId: effectiveCustomerId,
        amount: numAmount,
        invoiceNo: effectiveInvoiceNo,
        timestamp: chargeTimeIso,
        tenantId: request.headers?.['x-tenant-id'] || 'tenant_askar_01'
      });
      const ledgerId = chargeResult.ledgerId;

      // 3. Broadcast the balance update to all registers instantly
      if (fastify.websocketServer?.clients) {
        fastify.websocketServer.clients.forEach(client => {
          if (client.readyState === 1) {
            client.send(JSON.stringify({
              type: 'KHATA_BALANCE_UPDATED',
              customerId: effectiveCustomerId,
              delta: numAmount
            }));
          }
        });
      }

      // Trigger PWA Push Notification for Customer Credit Charge
      try {
        broadcastTransactionEvent({
          txType: 'KHATA_CHARGE',
          title: `Khata Purchase • Inv #${effectiveInvoiceNo || 'N/A'}`,
          message: `${Number(numAmount).toFixed(3)} BHD added to your account balance`,
          amount: numAmount,
          invoiceNo: effectiveInvoiceNo,
          reference: effectiveInvoiceNo,
          paymentMethod: 'KHATA_CREDIT',
          customerId: effectiveCustomerId,
          metadata: {
            customerId: effectiveCustomerId,
            ledgerId
          }
        });
      } catch (_) { }

      return reply.send({ success: true, ledgerId });
    } catch (error) {
      fastify.log.error('Khata Charge Failed:', error);
      return reply.code(500).send({ error: error.message || 'Khata Charge Failed' });
    }
  };

  fastify.post('/api/khata/charge', handleKhataCharge);

  // --------------------------------------------------------------------
  // Canonical NFC Khata Lookup endpoint (Single source of truth)
  // Supports Personal Cards, Mess Group Shared Cards, and Dual-Wallet Splitting
  // --------------------------------------------------------------------
  const handleResolveCustomerByCard = async (request, reply) => {
    try {
      const { uid } = request.params;
      const extracted = extractCustomerLookupToken(uid || '');
      const scannedUid = (extracted || uid || '').trim().toUpperCase().replace(/^#+|#+$/g, '');
      const cleanNoColon = scannedUid.replace(/[:\-]/g, '');

      // 1. Try NfcCard registry table first
      let cardRes = { rows: [] };
      try {
        cardRes = await db.execute({
          sql: `SELECT customer_id, card_type, mess_id 
                FROM NfcCard 
                WHERE UPPER(tag_id) = ? OR REPLACE(UPPER(tag_id), ':', '') = ? LIMIT 1`,
          args: [scannedUid, cleanNoColon]
        });
      } catch { }

      let customerId = cardRes.rows.length > 0 ? cardRes.rows[0].customer_id : null;
      let messId = cardRes.rows.length > 0 ? cardRes.rows[0].mess_id : null;
      let cardType = cardRes.rows.length > 0 ? (cardRes.rows[0].card_type || 'PERSONAL').toUpperCase() : 'PERSONAL';

      // 2. If it is a MESS card or has mess_id without customer_id, resolve the Mess Group!
      if (messId && (!customerId || cardType === 'MESS')) {
        const groupRes = await db.execute({
          sql: `SELECT id, group_name FROM MessGroup WHERE id = ? LIMIT 1`,
          args: [messId]
        });

        if (groupRes.rows && groupRes.rows.length > 0) {
          const group = groupRes.rows[0];
          const membersRes = await db.execute({
            sql: `SELECT id, name, phone, cpr, balance FROM Customer WHERE mess_id = ? AND (is_active = 1 OR is_active IS NULL)`,
            args: [messId]
          });
          const members = (membersRes.rows || []).map((m) => ({
            ...m,
            balance: Number(m.balance ?? 0)
          }));
          const totalGroupBalance = Number(members.reduce((sum, m) => sum + m.balance, 0).toFixed(3));

          return reply.send({
            success: true,
            customer: {
              id: group.id,
              name: group.group_name,
              group_name: group.group_name,
              isMess: true,
              hasMessGroup: true,
              isDual: false,
              card_type: 'MESS',
              balance: totalGroupBalance,
              currentBalance: totalGroupBalance,
              creditLimit: 500.0,
              credit_limit: 500.0,
              cardUid: scannedUid,
              memberCount: members.length,
              members,
              isOverLimit: totalGroupBalance > 500.0
            }
          });
        }
      }

      // 3. Fallback to Customer.nfcCardId or cardUid
      if (!customerId) {
        const custCheck = await db.execute({
          sql: `SELECT id, mess_id FROM Customer 
                WHERE UPPER(COALESCE(nfcCardId, '')) = ? 
                   OR REPLACE(UPPER(COALESCE(nfcCardId, '')), ':', '') = ?
                   OR UPPER(COALESCE(cardUid, '')) = ?
                   OR REPLACE(UPPER(COALESCE(cardUid, '')), ':', '') = ?
                   OR UPPER(COALESCE(nfc_card_id, '')) = ?
                   OR REPLACE(UPPER(COALESCE(nfc_card_id, '')), ':', '') = ?
                LIMIT 1`,
          args: [scannedUid, cleanNoColon, scannedUid, cleanNoColon, scannedUid, cleanNoColon]
        });
        if (custCheck.rows && custCheck.rows.length > 0) {
          customerId = custCheck.rows[0].id;
          if (!messId) messId = custCheck.rows[0].mess_id || null;
        }
      }

      if (!customerId) {
        return reply.code(404).send({ success: false, error: 'Unrecognized NFC Card. Please register this card to a Khata account or Mess group.', uid: scannedUid });
      }

      const customer = await getCustomerWithBalanceById(customerId);
      if (!customer) {
        return reply.code(404).send({ success: false, error: 'Customer record missing' });
      }

      if (!customer.cardUid) {
        customer.cardUid = scannedUid;
      }

      return reply.send({ success: true, customer });
    } catch (err) {
      fastify.log.error(err);
      return reply.code(500).send({ success: false, error: 'Failed to query NFC customer' });
    }
  };

  fastify.get('/api/khata/nfc/:uid', handleResolveCustomerByCard);

  // Rebalance Mess Group: Split total camp debt equally across all member cards
  fastify.post('/api/khata/mess/:id/rebalance', async (request, reply) => {
    const { id } = request.params;
    try {
      const messDetails = await fetchMessGroupDetails(id);
      if (!messDetails || !messDetails.members || messDetails.members.length === 0) {
        return reply.code(404).send({ error: 'Mess group not found or has no members' });
      }

      const { totalBalance, members, group_name } = messDetails;
      if (totalBalance <= 0) {
        return reply.code(400).send({ error: 'Camp balance is zero; no rebalance needed', totalBalance });
      }

      const splitAmount = parseFloat((totalBalance / members.length).toFixed(3));
      const remainder = parseFloat((totalBalance - (splitAmount * members.length)).toFixed(3));

      const statements = [];
      const batchId = `rebal_${Date.now()}`;
      const now = new Date().toISOString();

      for (let i = 0; i < members.length; i++) {
        const m = members[i];
        const targetShare = parseFloat((i === 0 ? splitAmount + remainder : splitAmount).toFixed(3));
        const delta = Number((targetShare - (m.currentBalance || m.balance || 0)).toFixed(3));
        if (Math.abs(delta) > 0.001) {
          const txId = `tx_${batchId}_${m.id}`;
          const ref = `Mess Equal Split Rebalance (${group_name})`;
          const txType = delta > 0 ? 'CHARGE' : 'PAYMENT';

          statements.push({
            sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, tenantId, syncStatus, timestamp, created_at, mess_id, subledger_type)
                  VALUES (?, ?, ?, ?, ?, 'tenant_askar_01', 'SYNCED', ?, ?, ?, 'MESS_SHARE')`,
            args: [txId, m.id, delta, txType, ref, now, now, id]
          });

          statements.push({
            sql: `UPDATE Customer 
                  SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?),
                      updatedAt = CURRENT_TIMESTAMP 
                  WHERE id = ?`,
            args: [m.id, m.id]
          });
        }
      }

      if (statements.length > 0) {
        await db.batch(statements);
        // Non-blocking background mirror of rebalanced cards to Turso Cloud
        for (const st of statements) {
          if (st.sql && st.sql.includes('INSERT INTO KhataLedger')) {
            const [txId, custId, amt, txType, ref, ts1, ts2, mId] = st.args;
            mirrorLedgerEntryToCloud({
              id: txId,
              customerId: custId,
              amount: amt,
              type: txType,
              reference: ref,
              timestamp: ts1,
              created_at: ts2,
              mess_id: mId,
              subledger_type: 'MESS_SHARE',
              tenantId: 'tenant_askar_01',
              syncStatus: 'SYNCED'
            }).catch(() => { });
          }
        }
      }

      const updated = await fetchMessGroupDetails(id);
      try {
        for (const m of (updated?.members || [])) {
          broadcastTransactionEvent({
            eventId: `REBAL_${batchId}_${m.id}`,
            txType: 'MESS_MEMBERSHIP_CHANGE',
            customerId: m.id,
            customerName: m.name,
            amount: Number(m.messShare || splitAmount),
            newBalance: Number(m.currentBalance || m.balance || 0),
            groupName: group_name,
            message: `${group_name} rebalanced cleanly to BD ${splitAmount.toFixed(3)} per member`
          });
        }
      } catch {}
      return reply.send({
        success: true,
        message: `Camp debt successfully split equally across all ${members.length} cards (BD ${splitAmount.toFixed(3)} each)`,
        messGroup: updated
      });
    } catch (err) {
      fastify.log.error(err, 'Failed to rebalance mess group');
      return reply.code(500).send({ error: 'Failed to split balance equally across cards', details: err.message });
    }
  });

  // Handle Mid-Month Mess Member Departure & Debt Reallocation
  const handleMessMemberDeparture = async (request, reply) => {
    const { id: messId, memberId } = request.params;
    const {
      strategy = 'ABSORB_BY_ROOMMATES', // 'ABSORB_BY_ROOMMATES' | 'CONVERT_TO_PERSONAL' | 'SETTLE_ON_DEPARTURE'
      settleMethod = 'CASH',            // 'CASH' | 'BENEFIT_PAY'
      notes
    } = request.body || {};

    if (!messId || !memberId) {
      return reply.code(400).send({ error: 'Mess ID and Member ID are required' });
    }

    try {
      // 1. Verify Mess Group exists
      const messGroup = await fetchMessGroupDetails(messId);
      if (!messGroup) {
        return reply.code(404).send({ error: 'Mess group not found' });
      }

      // 2. Verify Departing Member exists
      const custRes = await db.execute({
        sql: `SELECT id, name, phone, cpr, balance FROM Customer WHERE id = ?`,
        args: [memberId]
      });
      const departingCust = custRes.rows?.[0];
      if (!departingCust) {
        return reply.code(404).send({ error: 'Departing customer not found' });
      }

      // 3. Compute Departing Member's exact unpaid mess share in THIS mess group
      const shareRes = await db.execute({
        sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) as messShare
              FROM KhataLedger
              WHERE customerId = ? AND mess_id = ?`,
        args: [memberId, messId]
      });
      const rawShare = Number(shareRes.rows?.[0]?.messShare || 0);
      const unpaidShare = Math.max(0, Number(rawShare.toFixed(3)));

      // 4. Query other active members in this mess group
      const remRes = await db.execute({
        sql: `SELECT DISTINCT c.id, c.name, c.phone, c.cpr
              FROM Customer c
              JOIN MessMember mm ON c.id = mm.customer_id
              WHERE mm.mess_id = ? AND mm.is_active = 1 AND c.id != ?`,
        args: [messId, memberId]
      });
      const remainingMembers = remRes.rows || [];

      const nowIso = new Date().toISOString();
      const statements = [];
      const outboxEntries = [];
      let allocations = [];

      if (strategy === 'ABSORB_BY_ROOMMATES') {
        if (unpaidShare > 0) {
          if (remainingMembers.length === 0) {
            return reply.code(400).send({
              error: 'Cannot absorb debt by roommates: No other active members remain in this mess group. Choose Settle on Departure or Convert to Personal Tab.',
              unpaidShare
            });
          }

          // Exact fils division with zero drift
          const totalFils = Math.round(unpaidShare * 1000);
          const baseFils = Math.floor(totalFils / remainingMembers.length);
          const remainderFils = totalFils % remainingMembers.length;

          allocations = remainingMembers.map((m, idx) => {
            const memberFils = baseFils + (idx < remainderFils ? 1 : 0);
            return {
              member: m,
              amount: Number((memberFils / 1000).toFixed(3))
            };
          });

          // A. Credit departing member to clear their mess share to 0
          const offsetTxId = `dep_off_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          const offsetRef = `Mess Departure Clearance: Absorbed by ${remainingMembers.length} roommates (${messGroup.group_name})`;
          statements.push({
            sql: `INSERT INTO KhataLedger (
              id, tenantId, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, mess_id, subledger_type
            ) VALUES (?, 'tenant_askar_01', ?, ?, 'MESS_DEPARTURE_OFFSET', ?, 
              (SELECT ROUND(COALESCE(SUM(amount), 0) - ?, 3) FROM KhataLedger WHERE customerId = ?), 
              'PENDING', ?, ?, ?, 'MESS_SHARE')`,
            args: [offsetTxId, memberId, -unpaidShare, offsetRef, unpaidShare, memberId, nowIso, nowIso, messId]
          });
          outboxEntries.push({
            id: offsetTxId,
            customerId: memberId,
            amount: -unpaidShare,
            type: 'MESS_DEPARTURE_OFFSET',
            subledger_type: 'MESS_SHARE',
            reference: offsetRef,
            mess_id: messId,
            created_at: nowIso
          });

          // B. Debit each remaining member with their absorbed share
          for (const alloc of allocations) {
            const allocTxId = `dep_abs_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
            const allocRef = `Roommate Departure Share: Absorbed 1/${remainingMembers.length} of ${departingCust.name} (${alloc.amount.toFixed(3)} BD) from ${messGroup.group_name}`;
            statements.push({
              sql: `INSERT INTO KhataLedger (
                id, tenantId, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, mess_id, subledger_type
              ) VALUES (?, 'tenant_askar_01', ?, ?, 'MESS_REALLOCATION', ?, 
                (SELECT ROUND(COALESCE(SUM(amount), 0) + ?, 3) FROM KhataLedger WHERE customerId = ?), 
                'PENDING', ?, ?, ?, 'MESS_SHARE')`,
              args: [allocTxId, alloc.member.id, alloc.amount, allocRef, alloc.amount, alloc.member.id, nowIso, nowIso, messId]
            });
            outboxEntries.push({
              id: allocTxId,
              customerId: alloc.member.id,
              amount: alloc.amount,
              type: 'MESS_REALLOCATION',
              subledger_type: 'MESS_SHARE',
              reference: allocRef,
              mess_id: messId,
              created_at: nowIso
            });
          }
        }
      } else if (strategy === 'CONVERT_TO_PERSONAL') {
        if (unpaidShare > 0) {
          // A. Credit mess share
          const offsetTxId = `dep_off_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          const offsetRef = `Mess Departure: Transferred to Personal Tab (${messGroup.group_name})`;
          statements.push({
            sql: `INSERT INTO KhataLedger (
              id, tenantId, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, mess_id, subledger_type
            ) VALUES (?, 'tenant_askar_01', ?, ?, 'MESS_DEPARTURE_OFFSET', ?, 
              (SELECT ROUND(COALESCE(SUM(amount), 0) - ?, 3) FROM KhataLedger WHERE customerId = ?), 
              'PENDING', ?, ?, ?, 'MESS_SHARE')`,
            args: [offsetTxId, memberId, -unpaidShare, offsetRef, unpaidShare, memberId, nowIso, nowIso, messId]
          });

          // B. Debit personal grocery tab
          const persTxId = `dep_per_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          const persRef = `Transferred Mess Debt from ${messGroup.group_name} on Departure`;
          statements.push({
            sql: `INSERT INTO KhataLedger (
              id, tenantId, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, mess_id, subledger_type
            ) VALUES (?, 'tenant_askar_01', ?, ?, 'ADJUSTMENT', ?, 
              (SELECT ROUND(COALESCE(SUM(amount), 0) + ?, 3) FROM KhataLedger WHERE customerId = ?), 
              'PENDING', ?, ?, NULL, 'PERSONAL')`,
            args: [persTxId, memberId, unpaidShare, persRef, unpaidShare, memberId, nowIso, nowIso]
          });
        }
      } else if (strategy === 'SETTLE_ON_DEPARTURE') {
        if (unpaidShare > 0) {
          const payTxId = `dep_pay_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          const payRef = `Mess Departure Settlement (${settleMethod}): ${messGroup.group_name}`;
          statements.push({
            sql: `INSERT INTO KhataLedger (
              id, tenantId, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, mess_id, subledger_type
            ) VALUES (?, 'tenant_askar_01', ?, ?, 'PAYMENT', ?, 
              (SELECT ROUND(COALESCE(SUM(amount), 0) - ?, 3) FROM KhataLedger WHERE customerId = ?), 
              'PENDING', ?, ?, ?, 'MESS_SHARE')`,
            args: [payTxId, memberId, -unpaidShare, payRef, unpaidShare, memberId, nowIso, nowIso, messId]
          });
        }
      }

      const departUpdatedMs = Date.now();
      // 5. Deactivate MessMember junction (LWW timestamped)
      statements.push({
        sql: `UPDATE MessMember SET is_active = 0, updated_at_ms = ? WHERE mess_id = ? AND customer_id = ?`,
        args: [departUpdatedMs, messId, memberId]
      });

      // 6. Update Customer.mess_id if pointing to this mess
      statements.push({
        sql: `UPDATE Customer 
              SET mess_id = (SELECT mess_id FROM MessMember WHERE customer_id = ? AND is_active = 1 LIMIT 1),
                  updatedAt = datetime('now')
              WHERE id = ? AND mess_id = ?`,
        args: [memberId, memberId, messId]
      });

      // 7. Synchronize Customer.balance for departing member
      statements.push({
        sql: `UPDATE Customer 
              SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?),
                  updatedAt = datetime('now')
              WHERE id = ?`,
        args: [memberId, memberId]
      });

      // 8. Synchronize Customer.balance for all remaining members who absorbed debt
      for (const alloc of allocations) {
        statements.push({
          sql: `UPDATE Customer 
                SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?),
                    updatedAt = datetime('now')
                WHERE id = ?`,
          args: [alloc.member.id, alloc.member.id]
        });
      }

      // Execute all statements + durable departure outbox atomically in transaction
      let departOutboxId = null;
      await db.transaction(async (tx) => {
        for (const st of statements) {
          await tx.execute(st);
        }
        departOutboxId = await recordOutboxEvent(tx, 'MESS_MEMBER_DEPART', memberId, {
          customerId: memberId,
          messId,
          updatedAtMs: departUpdatedMs
        });
      });

      // Mirror departure (is_active = 0 + Customer.mess_id) to Turso Cloud
      mirrorMessMemberDepartureToCloud(memberId, messId, undefined, departUpdatedMs).then((ok) => {
        if (ok && departOutboxId) {
          db.execute({
            sql: `UPDATE OutboxEvent SET status = 'PROCESSED', processedAt = datetime('now') WHERE id = ?`,
            args: [departOutboxId]
          }).catch(() => {});
        }
      }).catch(() => {});

      // Background cloud mirror of ledger entries
      for (const entry of outboxEntries) {
        mirrorLedgerEntryToCloud({
          id: entry.id,
          customerId: entry.customerId,
          amount: entry.amount,
          type: entry.type,
          reference: entry.reference,
          timestamp: entry.created_at,
          created_at: entry.created_at,
          mess_id: entry.mess_id,
          tenantId: 'tenant_askar_01',
          syncStatus: 'PENDING'
        }).catch(() => {});
      }

      // Re-fetch updated mess details
      const updatedMessGroup = await fetchMessGroupDetails(messId);

      try {
        broadcastTransactionEvent({
          txType: 'MESS_MEMBERSHIP_CHANGE',
          customerId: departingCust.id,
          customerName: departingCust.name,
          amount: Number(unpaidShare || 0),
          groupName: messGroup.group_name,
          message: `You departed ${messGroup.group_name} (${strategy.replace(/_/g, ' ')})`
        });
        for (const a of allocations) {
          broadcastTransactionEvent({
            eventId: `DEPART_ABSORB_${messId}_${departingCust.id}_${a.member.id}`,
            txType: 'MESS_MEMBERSHIP_CHANGE',
            customerId: a.member.id,
            customerName: a.member.name,
            amount: Number(a.amount || 0),
            groupName: messGroup.group_name,
            message: `${departingCust.name} departed ${messGroup.group_name}; your adjusted share is +BD ${Number(a.amount || 0).toFixed(3)}`
          });
        }
      } catch {}

      return reply.send({
        success: true,
        strategy,
        departingMember: {
          id: departingCust.id,
          name: departingCust.name,
          clearedMessShare: unpaidShare
        },
        remainingMembersCount: remainingMembers.length,
        allocations: allocations.map(a => ({
          customerId: a.member.id,
          name: a.member.name,
          absorbedAmount: a.amount
        })),
        messGroup: updatedMessGroup,
        message: strategy === 'ABSORB_BY_ROOMMATES'
          ? `✅ ${departingCust.name} departed ${messGroup.group_name}. Unpaid share of BD ${unpaidShare.toFixed(3)} absorbed equally across ${remainingMembers.length} active roommates.`
          : (strategy === 'CONVERT_TO_PERSONAL'
            ? `✅ ${departingCust.name} departed ${messGroup.group_name}. Unpaid share of BD ${unpaidShare.toFixed(3)} converted to personal tab.`
            : `✅ ${departingCust.name} departed ${messGroup.group_name} after settling BD ${unpaidShare.toFixed(3)} in full.`)
      });
    } catch (err) {
      fastify.log.error(err, 'Failed to handle mess member departure');
      return reply.code(500).send({ error: 'Failed to process member departure', details: err?.message || err });
    }
  };

  fastify.post('/api/khata/mess/:id/members/:memberId/depart', handleMessMemberDeparture);
  fastify.post('/api/mess-groups/:id/members/:memberId/depart', handleMessMemberDeparture);
  fastify.post('/api/nfc/mess-groups/:id/members/:memberId/depart', handleMessMemberDeparture);

  // Autonomous Payday Debt Recovery Engine (BenefitPay Fawri+ Batch Broadcaster) - Manager Protected
  fastify.get('/api/khata/payday-batch', async (request, reply) => {
    const auth = await isManagerAuthorized(request);
    if (!auth.authorized) {
      return reply.code(401).send({
        error: 'Manager authorization required to access payday debt recovery batch.'
      });
    }
    try {
      const minBalance = parseFloat(request.query?.minBalance || '0.001');
      const batch = await generatePaydayBatch({ minBalance });
      return reply.send(batch);
    } catch (err) {
      fastify.log.error(err, 'Failed to generate payday recovery batch');
      return reply.code(500).send({ error: 'Failed to generate payday batch', details: err.message });
    }
  });

  // ============================================================================
  // BANK-GRADE KHATA DUE-DATE COLLECTIONS, PROMISE-TO-PAY (PTP) & POLICY API
  // ============================================================================
  fastify.get('/api/khata/due-engine/config', { preHandler: managerAuth }, async () => {
    return { success: true, config: loadDueEngineConfig() };
  });

  fastify.post('/api/khata/due-engine/config', { preHandler: managerAuth }, async (request, reply) => {
    try {
      const updated = saveDueEngineConfig(request.body || {});
      await runCatchupDueReminders({ sendWhatsAppFn: null, forceNotify: false }).catch(() => {});
      return reply.send({ success: true, config: updated });
    } catch (err) {
      return reply.code(500).send({ success: false, error: err?.message || 'Failed to update due engine config' });
    }
  });

  fastify.get('/api/khata/due-engine/collections', { preHandler: managerAuth }, async (request, reply) => {
    try {
      const data = await getCollectionsDashboardData(db);
      return reply.send({ success: true, ...data });
    } catch (err) {
      fastify.log.error(err, 'Failed to load Khata collections queue');
      return reply.code(500).send({ success: false, error: err?.message || 'Failed to load collections queue' });
    }
  });

  fastify.post('/api/khata/due-engine/promise-to-pay', { preHandler: managerAuth }, async (request, reply) => {
    const { customerId, cycleId = null, promisedUntil, promisedAmountBhd = null, reasonCode = 'SALARY_DELAYED' } = request.body || {};
    if (!customerId || !promisedUntil) {
      return reply.code(400).send({ success: false, error: 'customerId and promisedUntil (YYYY-MM-DD) are required' });
    }
    try {
      const actor = request.manager?.name || request.manager?.id || 'MANAGER';
      const result = await grantPromiseToPay({
        customerId,
        cycleId,
        promisedUntil,
        promisedAmountBhd,
        reasonCode,
        grantedByActor: actor,
        executor: db
      });
      return reply.send({ success: true, ...result });
    } catch (err) {
      return reply.code(400).send({ success: false, error: err?.message || 'Failed to grant Promise-to-Pay' });
    }
  });

  fastify.post('/api/khata/due-engine/sweep', { preHandler: managerAuth }, async (request, reply) => {
    try {
      const sendWa = Boolean(request.body?.sendWhatsApp);
      const res = await runCatchupDueReminders({
        sendWhatsAppFn: sendWa ? sendWhatsAppMessage : null,
        forceNotify: sendWa,
        executor: db
      });
      return reply.send({ success: true, ...res });
    } catch (err) {
      return reply.code(500).send({ success: false, error: err?.message || 'Due sweep failed' });
    }
  });

  // ============================================================================
  // MANAGER KHATA COMMAND CENTER: Direct Balance Adjustment & Ledger Reversal
  // ============================================================================

  const handleAdjustCustomerBalance = async (request, reply) => {
    const { id } = request.params;
    const body = request.body || {};
    const reason = String(body.reason || 'Manager Balance Adjustment').trim();
    const mode = body.mode || (body.newBalance !== undefined ? 'SET_BALANCE' : 'DELTA');

    try {
      const custRes = await db.execute({
        sql: 'SELECT id, name, balance FROM Customer WHERE id = ? LIMIT 1',
        args: [id]
      });
      if (!custRes.rows || custRes.rows.length === 0) {
        return reply.status(404).send({ success: false, error: 'Customer not found' });
      }
      const customer = custRes.rows[0];

      // Calculate current ledger balance directly from sum of KhataLedger
      const curLedgerRes = await db.execute({
        sql: 'SELECT COALESCE(SUM(amount), 0) AS balance FROM KhataLedger WHERE customerId = ?',
        args: [id]
      });
      const currentBalance = Number(curLedgerRes.rows[0]?.balance || 0);

      let delta = 0;
      let targetBalance = currentBalance;

      if (mode === 'SET_BALANCE' || body.newBalance !== undefined || body.targetBalance !== undefined) {
        const parsedNew = parseFloat(body.newBalance ?? body.targetBalance);
        if (isNaN(parsedNew)) {
          return reply.status(400).send({ success: false, error: 'Invalid new balance amount' });
        }
        targetBalance = parseFloat(parsedNew.toFixed(3));
        delta = parseFloat((targetBalance - currentBalance).toFixed(3));
      } else {
        const parsedDelta = parseFloat(body.delta ?? body.adjustmentAmount ?? 0);
        if (isNaN(parsedDelta) || parsedDelta === 0) {
          return reply.status(400).send({ success: false, error: 'Valid non-zero adjustment delta is required' });
        }
        delta = parseFloat(parsedDelta.toFixed(3));
        targetBalance = parseFloat((currentBalance + delta).toFixed(3));
      }

      if (Math.abs(delta) < 0.0001) {
        return reply.send({
          success: true,
          message: 'Customer balance is already at the target value',
          oldBalance: currentBalance,
          newBalance: currentBalance,
          delta: 0
        });
      }

      const nowIso = getRegionalIsoString();
      const entryId = `adj_${Date.now()}_${crypto.randomUUID().slice(0, 6)}`;
      const adjRef = `Adjustment: ${reason} (Was BD ${currentBalance.toFixed(3)} -> Now BD ${targetBalance.toFixed(3)})`;
      let finalCalculatedBal = targetBalance.toFixed(3);

      await db.transaction(async (tx) => {
        await tx.execute({
          sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, syncStatus, timestamp, created_at, tenantId, running_balance, subledger_type)
                VALUES (?, ?, ?, 'ADJUSTMENT', ?, 'PENDING', ?, ?, 'tenant_askar_01', ?, 'PERSONAL')`,
          args: [entryId, id, delta, adjRef, nowIso, nowIso, targetBalance]
        });

        await recordOutboxEvent(tx, 'KHATA_ADJUSTMENT', entryId, {
          customerId: id,
          amount: delta,
          type: 'ADJUSTMENT',
          subledger_type: 'PERSONAL',
          reference: adjRef,
          created_at: nowIso
        }).catch(() => { });

        // Reconcile and calculate exact new sum (strictly isolating grocery balance from card deposits)
        const sumResult = await tx.execute({
          sql: `SELECT ROUND(COALESCE(SUM(
            CASE 
              WHEN type NOT IN ('CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND', 'CARD_DEPOSIT_VOID', 'VOIDED') 
                   AND COALESCE(subledger_type, 'PERSONAL') NOT IN ('DEPOSIT', 'DEPOSIT_DEFERRED', 'CASH_ADVANCE')
              THEN amount 
              ELSE 0 
            END
          ), 0), 3) AS balance FROM KhataLedger WHERE customerId = ?`,
          args: [id]
        });
        finalCalculatedBal = Number(sumResult.rows[0]?.balance || targetBalance).toFixed(3);

        await tx.execute({
          sql: "UPDATE Customer SET balance = ?, updatedAt = datetime('now') WHERE id = ?",
          args: [finalCalculatedBal, id]
        });
      });

      // Broadcast WebSocket update to Sunmi POS and all terminals
      if (fastify.websocketServer?.clients) {
        fastify.websocketServer.clients.forEach((c) => {
          if (c.readyState === 1) {
            c.send(JSON.stringify({
              type: 'KHATA_BALANCE_UPDATED',
              customerId: id,
              delta,
              balance: Number(finalCalculatedBal)
            }));
          }
        });
      }

      // Asynchronous Turso Cloud Mirror (Zero-SPOF real-time sync with PWA & Cloud)
      mirrorLedgerEntryToCloud({
        id: entryId,
        customerId: id,
        amount: delta,
        type: 'ADJUSTMENT',
        reference: adjRef,
        running_balance: Number(finalCalculatedBal),
        timestamp: nowIso,
        created_at: nowIso,
        tenantId: 'tenant_askar_01',
        subledger_type: 'PERSONAL'
      }).catch((e) => console.warn('Cloud mirror ledger error:', e.message));

      const updatedCustomerObj = await getCustomerWithBalanceById(id);
      if (updatedCustomerObj) {
        mirrorCustomerToCloud(updatedCustomerObj).catch((e) => console.warn('Cloud mirror customer error:', e.message));
      }

      try {
        broadcastTransactionEvent({
          eventId: `ADJ_${entryId}`,
          txType: 'BALANCE_ADJUSTMENT',
          customerId: id,
          customerName: customer.name,
          amount: delta,
          newBalance: Number(finalCalculatedBal),
          reference: adjRef
        });
      } catch {}

      return reply.send({
        success: true,
        message: `Khata balance for ${customer.name} adjusted from BD ${currentBalance.toFixed(3)} to BD ${targetBalance.toFixed(3)}`,
        oldBalance: currentBalance,
        newBalance: targetBalance,
        delta,
        entryId
      });
    } catch (err) {
      fastify.log.error('Balance adjustment error: ' + err.message);
      return reply.status(500).send({ success: false, error: err.message });
    }
  };

  const handleVoidLedgerEntry = async (request, reply) => {
    const { id } = request.params;
    const cleanId = String(id || '').trim();

    try {
      // 1. Locate the KhataLedger row
      const ledgerRes = await db.execute({
        sql: 'SELECT * FROM KhataLedger WHERE id = ? OR reference = ? LIMIT 1',
        args: [cleanId, cleanId]
      });
      if (!ledgerRes.rows || ledgerRes.rows.length === 0) {
        return reply.status(404).send({ success: false, error: 'Ledger transaction not found' });
      }

      const entry = ledgerRes.rows[0];

      if (String(entry.reference || '').startsWith('VOID Reversal')) {
        return reply.status(400).send({ success: false, error: 'This transaction is already a reversal entry' });
      }

      const isDepositTx = (
        entry.subledger_type === 'DEPOSIT' ||
        entry.subledger_type === 'DEPOSIT_DEFERRED' ||
        entry.type === 'CARD_DEPOSIT' ||
        entry.type === 'CARD_DEPOSIT_REFUND' ||
        String(entry.reference || '').toLowerCase().includes('deposit')
      );

      const rawAmt = Number(entry.amount || 0);
      const revAmt = isDepositTx ? 0 : -rawAmt;
      const nowIso = getRegionalIsoString();
      const revId = `void_${Date.now()}_${crypto.randomUUID().slice(0, 6)}`;
      const revRef = `VOID Reversal: ${entry.reference || entry.id}`;
      const revType = isDepositTx ? 'CARD_DEPOSIT_VOID' : (rawAmt > 0 ? 'PAYMENT_IN' : 'CHARGE');
      let finalBal = '0.000';

      await db.transaction(async (tx) => {
        // If linked to a sale, also mark the sale as VOIDED and restore inventory
        let saleId = entry.sale_id;
        if (!saleId && entry.reference && entry.reference.startsWith('INV-')) {
          const sRes = await tx.execute({
            sql: 'SELECT id, status FROM Sale WHERE UPPER(invoiceNo) = UPPER(?) LIMIT 1',
            args: [entry.reference]
          });
          if (sRes.rows && sRes.rows[0]) saleId = sRes.rows[0].id;
        }

        if (saleId) {
          await tx.execute({
            sql: "UPDATE Sale SET status = 'VOIDED', updatedAt = datetime('now') WHERE id = ?",
            args: [saleId]
          });

          const saleItemsRes = await tx.execute({
            sql: 'SELECT productId, quantity FROM SaleItem WHERE saleId = ?',
            args: [saleId]
          });
          for (const it of (saleItemsRes.rows || [])) {
            const qty = Number(it.quantity || 1);
            await tx.execute({
              sql: "UPDATE Product SET stockQuantity = stockQuantity + ?, updatedAt = datetime('now') WHERE id = ? OR barcode = ?",
              args: [qty, it.productId, it.productId]
            });
          }
        }

        // Mark the original ledger entry as VOIDED
        await tx.execute({
          sql: `UPDATE KhataLedger SET type = 'VOIDED', reference = CASE WHEN reference LIKE 'VOIDED-%' THEN reference ELSE 'VOIDED-' || reference END, syncStatus = 'PENDING' WHERE id = ?`,
          args: [entry.id]
        });

        await tx.execute({
          sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, syncStatus, timestamp, created_at, tenantId, mess_id, subledger_type, notes)
                VALUES (?, ?, ?, ?, ?, 'PENDING', ?, ?, 'tenant_askar_01', ?, ?, ?)`,
          args: [revId, entry.customerId, revAmt, revType, revRef, nowIso, nowIso, entry.mess_id || null, isDepositTx ? 'DEPOSIT' : (entry.subledger_type || 'PERSONAL'), `Reversal for voided entry: ${entry.reference || entry.id}`]
        });

        await recordOutboxEvent(tx, 'KHATA_PAYMENT', revId, {
          customerId: entry.customerId,
          amount: revAmt,
          type: revType,
          subledger_type: isDepositTx ? 'DEPOSIT' : (entry.subledger_type || 'PERSONAL'),
          mess_id: entry.mess_id || null,
          reference: revRef,
          created_at: nowIso
        }).catch(() => { });

        // If deposit transaction, update card_deposit_status on Customer without altering grocery debt
        if (isDepositTx) {
          if (rawAmt < 0 || entry.type === 'PAYMENT') {
            await tx.execute({
              sql: "UPDATE Customer SET card_deposit_status = 'DEFERRED_PAYDAY', updatedAt = datetime('now') WHERE id = ?",
              args: [entry.customerId]
            });
          } else if (rawAmt > 0 || entry.type === 'CHARGE') {
            await tx.execute({
              sql: "UPDATE Customer SET card_deposit_status = 'NONE', card_deposit_amount = 0, cardUid = NULL, nfcCardId = NULL, nfc_card_id = NULL, updatedAt = datetime('now') WHERE id = ?",
              args: [entry.customerId]
            });
          }
        }

        const sumResult = await tx.execute({
          sql: `SELECT ROUND(COALESCE(SUM(
            CASE 
              WHEN type NOT IN ('CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND', 'CARD_DEPOSIT_VOID', 'VOIDED') 
                   AND COALESCE(subledger_type, 'PERSONAL') NOT IN ('DEPOSIT', 'DEPOSIT_DEFERRED', 'CASH_ADVANCE')
              THEN amount 
              ELSE 0 
            END
          ), 0), 3) AS balance FROM KhataLedger WHERE customerId = ?`,
          args: [entry.customerId]
        });
        finalBal = Number(sumResult.rows[0]?.balance || 0).toFixed(3);

        await tx.execute({
          sql: "UPDATE Customer SET balance = ?, updatedAt = datetime('now') WHERE id = ?",
          args: [finalBal, entry.customerId]
        });
      });

      // Asynchronous Turso Cloud Mirror (Zero-SPOF real-time sync with PWA & Cloud)
      mirrorLedgerEntryToCloud({
        id: revId,
        customerId: entry.customerId,
        amount: revAmt,
        type: revType,
        reference: revRef,
        timestamp: nowIso,
        created_at: nowIso,
        tenantId: 'tenant_askar_01',
        mess_id: entry.mess_id || null,
        subledger_type: entry.subledger_type || 'PERSONAL'
      }).catch((e) => console.warn('Cloud mirror void ledger error:', e.message));

      getCustomerWithBalanceById(entry.customerId).then((cObj) => {
        if (cObj) mirrorCustomerToCloud(cObj).catch(() => { });
      }).catch(() => { });

      if (fastify.websocketServer?.clients) {
        fastify.websocketServer.clients.forEach((c) => {
          if (c.readyState === 1) {
            c.send(JSON.stringify({
              type: 'KHATA_BALANCE_UPDATED',
              customerId: entry.customerId,
              delta: revAmt,
              balance: Number(finalBal)
            }));
            c.send(JSON.stringify({
              type: 'KHATA_LEDGER_VOIDED',
              ledgerId: entry.id,
              customerId: entry.customerId
            }));
          }
        });
      }

      try {
        broadcastTransactionEvent({
          eventId: `VOID_LEDGER_${revId}`,
          txType: 'VOID_REVERSAL',
          customerId: entry.customerId,
          amount: Math.abs(Number(revAmt || 0)),
          newBalance: Number(finalBal),
          reference: entry.reference || entry.id
        });
      } catch {}

      emitSiemToControlPlane('LEDGER_ENTRY_VOIDED', 'HIGH', request.ip || 'pos_manager', `Voided ledger #${entry.reference || entry.id} (${revAmt} BHD) for customer ${entry.customerId}`, { ledgerId: entry.id, customerId: entry.customerId, revAmt }).catch(() => {});

      return reply.send({
        success: true,
        message: `Transaction #${entry.reference || entry.id} voided successfully and balance reversed`,
        reversalAmount: revAmt
      });
    } catch (err) {
      fastify.log.error('Void ledger entry error: ' + err.message);
      return reply.status(500).send({ success: false, error: err.message });
    }
  };

  fastify.post('/api/customers/:id/adjust-balance', { preHandler: managerAuth }, handleAdjustCustomerBalance);
  fastify.post('/api/khata/ledger/:id/void', { preHandler: managerAuth }, handleVoidLedgerEntry);

  // Customer Statement & Khata Ledger Routes (aliases for PWA & Customer Portal)
  fastify.get('/api/khata/statement/:id', handleGetCustomerStatement);
  fastify.get('/api/khata/:id/statement', handleGetCustomerStatement);
  fastify.get('/api/khata/:id', handleGetCustomerStatement);
}
