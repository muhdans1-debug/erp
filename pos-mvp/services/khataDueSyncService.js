/**
 * ASKAR SUPERMARKET ERP - RUNTIME KHATA DUE-CYCLE SYNCHRONIZER & COLLECTIONS SERVICE
 * Connects deterministic cycle state rules (khataDueEngine.js) to SQLite transactions,
 * FIFO settlements, Promise-to-Pay (PTP) extensions, idempotent catch-up notifications,
 * and Admin Collections worklists.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { db, dataDir } from '../db.js';
import {
  toFils,
  toBahrainIsoDate,
  diffDaysIsoDate,
  resolveSalaryCycleWindow,
  allocatePaymentFilsToCycles,
  evaluateDueLifecycleState
} from './khataDueEngine.js';

const DUE_ENGINE_CONFIG_FILE = path.join(dataDir, 'khata_due_config.json');

export function loadDueEngineConfig() {
  const envEnforced = String(process.env.KHATA_DUE_ENFORCE || '').toLowerCase() === 'true';
  const envAutoWhatsApp = String(process.env.KHATA_DUE_AUTO_WHATSAPP || '').toLowerCase() === 'true';
  try {
    if (fs.existsSync(DUE_ENGINE_CONFIG_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DUE_ENGINE_CONFIG_FILE, 'utf8'));
      return {
        enforcementMode: parsed.enforcementMode || (envEnforced ? 'ENFORCED' : 'SHADOW'),
        autoSendDueReminders: typeof parsed.autoSendDueReminders === 'boolean' ? parsed.autoSendDueReminders : envAutoWhatsApp,
        defaultGraceDays: Number(parsed.defaultGraceDays ?? 3),
        softHoldAfterDays: Number(parsed.softHoldAfterDays ?? 4),
        hardFreezeAfterDays: Number(parsed.hardFreezeAfterDays ?? 10),
        dueSoonLeadDays: Number(parsed.dueSoonLeadDays ?? 2),
        updatedAt: parsed.updatedAt || null
      };
    }
  } catch (err) {
    console.warn('[KhataDueConfig] Read fallback:', err?.message || err);
  }
  return {
    enforcementMode: envEnforced ? 'ENFORCED' : 'SHADOW',
    autoSendDueReminders: envAutoWhatsApp,
    defaultGraceDays: 3,
    softHoldAfterDays: 4,
    hardFreezeAfterDays: 10,
    dueSoonLeadDays: 2,
    updatedAt: null
  };
}

export function saveDueEngineConfig(partial = {}) {
  const prev = loadDueEngineConfig();
  const next = {
    ...prev,
    ...(partial.enforcementMode && ['SHADOW', 'ENFORCED'].includes(String(partial.enforcementMode).toUpperCase())
      ? { enforcementMode: String(partial.enforcementMode).toUpperCase() }
      : {}),
    ...(typeof partial.autoSendDueReminders === 'boolean' ? { autoSendDueReminders: partial.autoSendDueReminders } : {}),
    ...(partial.defaultGraceDays !== undefined ? { defaultGraceDays: Math.max(0, Math.min(30, Number(partial.defaultGraceDays))) } : {}),
    ...(partial.softHoldAfterDays !== undefined ? { softHoldAfterDays: Math.max(1, Math.min(60, Number(partial.softHoldAfterDays))) } : {}),
    ...(partial.hardFreezeAfterDays !== undefined ? { hardFreezeAfterDays: Math.max(2, Math.min(90, Number(partial.hardFreezeAfterDays))) } : {}),
    ...(partial.dueSoonLeadDays !== undefined ? { dueSoonLeadDays: Math.max(1, Math.min(10, Number(partial.dueSoonLeadDays))) } : {}),
    updatedAt: new Date().toISOString()
  };
  fs.mkdirSync(path.dirname(DUE_ENGINE_CONFIG_FILE), { recursive: true });
  fs.writeFileSync(DUE_ENGINE_CONFIG_FILE, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

async function hasDueEngineTables(executor = db) {
  try {
    const res = await executor.execute(`
      SELECT COUNT(*) AS cnt FROM sqlite_master
      WHERE type = 'table' AND name IN ('KhataBillingCycle', 'KhataRiskSnapshot')
    `);
    return Number(res.rows?.[0]?.cnt || 0) >= 2;
  } catch {
    return false;
  }
}

async function refreshCustomerRiskSnapshot(customerId, executor = db, now = new Date(), cfg = loadDueEngineConfig()) {
  const todayIso = toBahrainIsoDate(now);
  const nowIso = now instanceof Date ? now.toISOString() : new Date(now).toISOString();

  const custRes = await executor.execute({
    sql: `SELECT id, COALESCE(tenantId, 'tenant_askar_01') AS tenantId, COALESCE(payday_day_of_month, 28) AS paydayDay FROM Customer WHERE id = ? LIMIT 1`,
    args: [customerId]
  });
  const cust = custRes.rows?.[0];
  if (!cust) return null;

  const cycRes = await executor.execute({
    sql: `SELECT * FROM KhataBillingCycle WHERE customerId = ? AND status != 'SETTLED' AND remainingFils > 0 ORDER BY periodStart ASC, dueDate ASC`,
    args: [customerId]
  });
  const openCycles = cycRes.rows || [];

  const ptpRes = await executor.execute({
    sql: `SELECT * FROM KhataPromiseToPay WHERE customerId = ? AND status = 'ACTIVE' ORDER BY promisedUntil DESC LIMIT 1`,
    args: [customerId]
  }).catch(() => ({ rows: [] }));
  const activePtp = ptpRes.rows?.[0] || null;

  const evalState = evaluateDueLifecycleState({
    todayIso,
    cycles: openCycles,
    activePtp,
    dueSoonLeadDays: cfg.dueSoonLeadDays,
    softHoldAfterDays: cfg.softHoldAfterDays,
    hardFreezeAfterDays: cfg.hardFreezeAfterDays
  });

  // Auto-mark expired ACTIVE promise as BROKEN if past promisedUntil
  if (activePtp && diffDaysIsoDate(todayIso, activePtp.promisedUntil) > 0 && openCycles.length > 0) {
    await executor.execute({
      sql: `UPDATE KhataPromiseToPay SET status = 'BROKEN', resolvedAt = ? WHERE id = ? AND status = 'ACTIVE'`,
      args: [nowIso, activePtp.id]
    }).catch(() => {});
  }

  const trustScore = evalState.enforcementLevel === 'HARD_BLOCK'
    ? 25
    : (evalState.enforcementLevel === 'SOFT_HOLD' ? 45 : (evalState.status === 'PROMISE_TO_PAY' ? 60 : 85));

  await executor.execute({
    sql: `
      INSERT INTO KhataRiskSnapshot (
        customerId, tenantId, policyProfileId, totalDebtFils, overdueFils,
        nextDueDate, graceUntil, ptpUntil, enforcementLevel, lifecycleStatus, trustScore, mode, updatedAt
      ) VALUES (?, ?, 'policy_monthly_28', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(customerId) DO UPDATE SET
        totalDebtFils = excluded.totalDebtFils,
        overdueFils = excluded.overdueFils,
        nextDueDate = excluded.nextDueDate,
        graceUntil = excluded.graceUntil,
        ptpUntil = excluded.ptpUntil,
        enforcementLevel = excluded.enforcementLevel,
        lifecycleStatus = excluded.lifecycleStatus,
        trustScore = excluded.trustScore,
        mode = excluded.mode,
        updatedAt = excluded.updatedAt
    `,
    args: [
      customerId,
      String(cust.tenantId || 'tenant_askar_01'),
      evalState.totalRemainingFils,
      evalState.overdueFils,
      evalState.nextDueDate,
      evalState.graceUntil,
      evalState.ptpUntil,
      evalState.enforcementLevel,
      evalState.status,
      trustScore,
      cfg.enforcementMode,
      nowIso
    ]
  });

  return {
    ...evalState,
    mode: cfg.enforcementMode,
    trustScore
  };
}

/**
 * Checks whether a customer is currently blocked by the due-date policy.
 * In SHADOW mode returns allowed=true with shadowFlag attached cleanly.
 */
export async function checkDueEnforcementForCustomer(customerId, executor = db, { managerOverride = false, now = new Date() } = {}) {
  if (!customerId) return { allowed: true, enforcementLevel: 'ALLOW', mode: 'SHADOW' };
  const tablesReady = await hasDueEngineTables(executor);
  if (!tablesReady) return { allowed: true, enforcementLevel: 'ALLOW', mode: 'SHADOW' };

  const cfg = loadDueEngineConfig();
  const snapRes = await executor.execute({
    sql: `SELECT * FROM KhataRiskSnapshot WHERE customerId = ? LIMIT 1`,
    args: [customerId]
  });
  let snap = snapRes.rows?.[0];
  if (!snap) {
    const refreshed = await refreshCustomerRiskSnapshot(customerId, executor, now, cfg);
    if (!refreshed) return { allowed: true, enforcementLevel: 'ALLOW', mode: cfg.enforcementMode };
    snap = refreshed;
  }

  const isHardBlocked = snap.enforcementLevel === 'HARD_BLOCK';
  const effectiveMode = cfg.enforcementMode === 'ENFORCED' || snap.mode === 'ENFORCED' ? 'ENFORCED' : 'SHADOW';

  if (isHardBlocked && effectiveMode === 'ENFORCED' && !managerOverride) {
    return {
      allowed: false,
      code: 'KHATA_OVERDUE_HARD_FROZEN',
      enforcementLevel: snap.enforcementLevel,
      lifecycleStatus: snap.lifecycleStatus,
      overdueBhd: Number((Number(snap.overdueFils || 0) / 1000).toFixed(3)),
      nextDueDate: snap.nextDueDate,
      ptpUntil: snap.ptpUntil,
      mode: effectiveMode,
      error: `Khata credit locked: Overdue balance BD ${(Number(snap.overdueFils || 0) / 1000).toFixed(3)} passed grace period (Due ${snap.nextDueDate || 'N/A'}). Settle or grant Promise-to-Pay override.`
    };
  }

  return {
    allowed: true,
    shadowTriggered: isHardBlocked && effectiveMode === 'SHADOW',
    enforcementLevel: snap.enforcementLevel || 'ALLOW',
    lifecycleStatus: snap.lifecycleStatus || 'SETTLED',
    overdueBhd: Number((Number(snap.overdueFils || 0) / 1000).toFixed(3)),
    nextDueDate: snap.nextDueDate || null,
    mode: effectiveMode
  };
}

/**
 * Records a new credit purchase into the customer's resolved billing cycle and updates KhataRiskSnapshot.
 */
export async function recordKhataChargeCycle({
  customerId,
  amount,
  subledgerType = 'PERSONAL',
  messId = null,
  referenceDate = new Date(),
  executor = db
}) {
  const chargeFils = toFils(amount);
  if (!customerId || chargeFils <= 0) return null;
  if (!(await hasDueEngineTables(executor))) return null;

  const cfg = loadDueEngineConfig();
  const custRes = await executor.execute({
    sql: `SELECT COALESCE(tenantId, 'tenant_askar_01') AS tenantId, COALESCE(payday_day_of_month, 28) AS paydayDay FROM Customer WHERE id = ? LIMIT 1`,
    args: [customerId]
  });
  const cust = custRes.rows?.[0];
  if (!cust) return null;

  const cleanSub = (messId && String(messId).trim() !== '') ? 'MESS' : (subledgerType === 'MESS_SHARE' ? 'MESS' : 'PERSONAL');
  const cleanMessId = cleanSub === 'MESS' ? String(messId || '').trim() : '';
  const win = resolveSalaryCycleWindow({
    paydayDay: Number(cust.paydayDay || 28),
    referenceDate,
    cutoffDays: 2,
    graceDays: cfg.defaultGraceDays
  });

  const nowIso = referenceDate instanceof Date ? referenceDate.toISOString() : new Date(referenceDate).toISOString();
  const cycleId = `cyc_${String(customerId)}_${cleanSub}_${cleanMessId || 'P'}_${win.cycleKey}`;

  await executor.execute({
    sql: `
      INSERT INTO KhataBillingCycle (
        id, tenantId, customerId, policyProfileId, subledgerType, messId,
        cycleKey, periodStart, periodEnd, dueDate, graceUntil,
        openingDueFils, chargesFils, paidFils, remainingFils, status, closedAt, createdAt, updatedAt
      ) VALUES (?, ?, ?, 'policy_monthly_28', ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, ?, 'OPEN_CURRENT', NULL, ?, ?)
      ON CONFLICT(customerId, subledgerType, messId, cycleKey) DO UPDATE SET
        chargesFils = chargesFils + excluded.chargesFils,
        remainingFils = remainingFils + excluded.remainingFils,
        status = CASE WHEN status = 'SETTLED' THEN 'OPEN_CURRENT' ELSE status END,
        closedAt = NULL,
        updatedAt = excluded.updatedAt
    `,
    args: [
      cycleId,
      String(cust.tenantId || 'tenant_askar_01'),
      customerId,
      cleanSub,
      cleanMessId,
      win.cycleKey,
      win.periodStart,
      win.periodEnd,
      win.dueDate,
      win.graceUntil,
      chargeFils,
      chargeFils,
      nowIso,
      nowIso
    ]
  });

  return await refreshCustomerRiskSnapshot(customerId, executor, referenceDate, cfg);
}

/**
 * Strictly settles open billing cycles FIFO without resetting clocks on older delinquent cycles.
 * Marks active PTP as FULFILLED if overdue debt drops to 0.
 */
export async function recordKhataPaymentCycles({
  customerId,
  amount,
  subledgerType = null,
  messId = null,
  referenceDate = new Date(),
  executor = db
}) {
  const paymentFils = toFils(amount);
  if (!customerId || paymentFils <= 0) return null;
  if (!(await hasDueEngineTables(executor))) return null;

  const cfg = loadDueEngineConfig();
  const nowIso = referenceDate instanceof Date ? referenceDate.toISOString() : new Date(referenceDate).toISOString();

  let cycSql = `SELECT * FROM KhataBillingCycle WHERE customerId = ? AND status != 'SETTLED' AND remainingFils > 0`;
  const cycArgs = [customerId];
  if (subledgerType) {
    cycSql += ` AND subledgerType = ?`;
    cycArgs.push(subledgerType);
  }
  if (messId) {
    cycSql += ` AND messId = ?`;
    cycArgs.push(messId);
  }
  cycSql += ` ORDER BY periodStart ASC, dueDate ASC`;

  const cycRes = await executor.execute({ sql: cycSql, args: cycArgs });
  const openCycles = cycRes.rows || [];

  if (openCycles.length > 0) {
    const { updatedCycles } = allocatePaymentFilsToCycles(openCycles, paymentFils);
    for (const c of updatedCycles) {
      await executor.execute({
        sql: `
          UPDATE KhataBillingCycle
          SET paidFils = ?, remainingFils = ?, status = ?, closedAt = COALESCE(?, closedAt), updatedAt = ?
          WHERE id = ?
        `,
        args: [
          c.paidFils,
          c.remainingFils,
          c.status,
          c.status === 'SETTLED' ? nowIso : null,
          nowIso,
          c.id
        ]
      });
    }
  }

  const snapshot = await refreshCustomerRiskSnapshot(customerId, executor, referenceDate, cfg);
  if (snapshot && snapshot.overdueFils <= 0) {
    await executor.execute({
      sql: `UPDATE KhataPromiseToPay SET status = 'FULFILLED', resolvedAt = ? WHERE customerId = ? AND status = 'ACTIVE'`,
      args: [nowIso, customerId]
    }).catch(() => {});
  }

  return snapshot;
}

/**
 * Grants a structured Promise-to-Pay (PTP) extension and logs an audit trail row.
 */
export async function grantPromiseToPay({
  customerId,
  cycleId = null,
  promisedUntil,
  promisedAmountBhd = null,
  reasonCode = 'SALARY_DELAYED',
  grantedByActor = 'MANAGER',
  approvalId = null,
  executor = db
}) {
  if (!customerId) throw new Error('customerId is required');
  const ptpIso = toBahrainIsoDate(promisedUntil);
  if (!(await hasDueEngineTables(executor))) {
    throw new Error('Due-date engine tables not initialized.');
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const cycRes = await executor.execute({
    sql: `SELECT * FROM KhataBillingCycle WHERE customerId = ? AND status != 'SETTLED' AND remainingFils > 0 ORDER BY dueDate ASC LIMIT 1`,
    args: [customerId]
  });
  const targetCycle = cycleId
    ? { id: cycleId, remainingFils: cycRes.rows?.[0]?.remainingFils || 0 }
    : (cycRes.rows?.[0] || { id: 'GENERAL', remainingFils: 0 });

  const amountFils = promisedAmountBhd !== null && promisedAmountBhd !== undefined
    ? toFils(promisedAmountBhd)
    : Number(targetCycle.remainingFils || 0);

  const ptpId = `ptp_${crypto.randomUUID()}`;

  // Supersede older active PTPs on this customer cleanly
  await executor.execute({
    sql: `UPDATE KhataPromiseToPay SET status = 'CANCELLED', resolvedAt = ? WHERE customerId = ? AND status = 'ACTIVE'`,
    args: [nowIso, customerId]
  });

  await executor.execute({
    sql: `
      INSERT INTO KhataPromiseToPay (
        id, tenantId, customerId, cycleId, promisedAmountFils, promisedUntil,
        reasonCode, grantedByActor, approvalId, status, createdAt, resolvedAt
      ) VALUES (?, 'tenant_askar_01', ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, NULL)
    `,
    args: [ptpId, customerId, String(targetCycle.id), amountFils, ptpIso, reasonCode, grantedByActor, approvalId, nowIso]
  });

  // Record in FinancialAuditLog if table exists
  await executor.execute({
    sql: `
      INSERT INTO FinancialAuditLog (
        id, tenantId, actorId, actorRole, terminalId, action, entityType, entityId,
        amountFils, beforeJson, afterJson, reasonCode, createdAt
      ) VALUES (?, 'tenant_askar_01', ?, 'MANAGER', 'ADMIN', 'KHATA_PTP_GRANTED', 'Customer', ?, ?, NULL, ?, ?, ?)
    `,
    args: [
      `aud_${crypto.randomUUID()}`,
      grantedByActor,
      customerId,
      amountFils,
      JSON.stringify({ ptpId, cycleId: targetCycle.id, promisedUntil: ptpIso }),
      reasonCode,
      nowIso
    ]
  }).catch(() => {});

  const snapshot = await refreshCustomerRiskSnapshot(customerId, executor, now);
  return { ptpId, customerId, promisedUntil: ptpIso, amountFils, snapshot };
}

/**
 * Fetches indexed collections queue and summary counts for Admin Dashboard.
 */
export async function getCollectionsDashboardData(executor = db) {
  const cfg = loadDueEngineConfig();
  if (!(await hasDueEngineTables(executor))) {
    return { initialized: false, config: cfg, summary: {}, accounts: [] };
  }

  const rowsRes = await executor.execute(`
    SELECT s.customerId,
           s.totalDebtFils,
           s.overdueFils,
           s.nextDueDate,
           s.graceUntil,
           s.ptpUntil,
           s.enforcementLevel,
           s.lifecycleStatus,
           s.trustScore,
           s.mode,
           s.updatedAt,
           c.name,
           c.phone,
           COALESCE(c.payday_day_of_month, 28) AS paydayDay,
           COALESCE(c.is_active, 1) AS isActive,
           (SELECT p.id FROM KhataPromiseToPay p WHERE p.customerId = s.customerId AND p.status = 'ACTIVE' ORDER BY p.promisedUntil DESC LIMIT 1) AS activePtpId,
           (SELECT p.reasonCode FROM KhataPromiseToPay p WHERE p.customerId = s.customerId AND p.status = 'ACTIVE' ORDER BY p.promisedUntil DESC LIMIT 1) AS activePtpReason
    FROM KhataRiskSnapshot s
    JOIN Customer c ON c.id = s.customerId
    WHERE s.totalDebtFils > 0 OR s.lifecycleStatus != 'SETTLED'
    ORDER BY s.overdueFils DESC, s.totalDebtFils DESC
  `);

  const accounts = (rowsRes.rows || []).map((r) => ({
    customerId: r.customerId,
    name: r.name,
    phone: r.phone,
    paydayDay: Number(r.paydayDay || 28),
    isActive: Number(r.isActive ?? 1) === 1,
    totalDebtBhd: Number((Number(r.totalDebtFils || 0) / 1000).toFixed(3)),
    overdueBhd: Number((Number(r.overdueFils || 0) / 1000).toFixed(3)),
    nextDueDate: r.nextDueDate,
    graceUntil: r.graceUntil,
    ptpUntil: r.ptpUntil,
    activePtpId: r.activePtpId || null,
    activePtpReason: r.activePtpReason || null,
    enforcementLevel: r.enforcementLevel,
    lifecycleStatus: r.lifecycleStatus,
    trustScore: Number(r.trustScore ?? 80),
    mode: cfg.enforcementMode,
    updatedAt: r.updatedAt
  }));

  const summary = {
    totalActiveAccounts: accounts.length,
    totalReceivablesBhd: Number(accounts.reduce((s, a) => s + a.totalDebtBhd, 0).toFixed(3)),
    overdueAmountBhd: Number(accounts.reduce((s, a) => s + a.overdueBhd, 0).toFixed(3)),
    dueSoonCount: accounts.filter((a) => a.lifecycleStatus === 'DUE_SOON' || a.lifecycleStatus === 'DUE_TODAY').length,
    graceCount: accounts.filter((a) => a.lifecycleStatus === 'GRACE_WINDOW').length,
    ptpCount: accounts.filter((a) => a.lifecycleStatus === 'PROMISE_TO_PAY').length,
    softHoldCount: accounts.filter((a) => a.lifecycleStatus === 'SOFT_HOLD').length,
    hardFrozenCount: accounts.filter((a) => a.lifecycleStatus === 'HARD_FROZEN').length
  };

  return { initialized: true, config: cfg, summary, accounts };
}

/**
 * Hourly crash-proof catch-up sweep.
 * Refreshes open billing cycles & snapshots cleanly and optionally dispatches idempotent WhatsApp notices.
 */
export async function runCatchupDueReminders({
  now = new Date(),
  sendWhatsAppFn = null,
  forceNotify = false,
  executor = db
} = {}) {
  if (!(await hasDueEngineTables(executor))) {
    return { skipped: true, reason: 'Due-date tables not present' };
  }

  const cfg = loadDueEngineConfig();
  const todayIso = toBahrainIsoDate(now);
  const nowIso = now instanceof Date ? now.toISOString() : new Date(now).toISOString();

  // Group open cycles by customer cleanly using indexed scan on status != 'SETTLED'
  const cycRes = await executor.execute(`
    SELECT c.*, cust.name AS custName, cust.phone AS custPhone
    FROM KhataBillingCycle c
    JOIN Customer cust ON cust.id = c.customerId
    WHERE c.status != 'SETTLED' AND c.remainingFils > 0
    ORDER BY c.customerId, c.dueDate ASC
  `);

  const byCustomer = new Map();
  for (const row of cycRes.rows || []) {
    const cid = String(row.customerId);
    if (!byCustomer.has(cid)) byCustomer.set(cid, []);
    byCustomer.get(cid).push(row);
  }

  let transitionsUpdated = 0;
  let remindersQueued = 0;
  let remindersSent = 0;
  const dispatchPreview = [];

  let customerIdx = 0;
  for (const [cid, custCycles] of byCustomer.entries()) {
    customerIdx++;
    if (customerIdx % 15 === 0) {
      await new Promise((res) => setTimeout(res, 10));
    }
    const snap = await refreshCustomerRiskSnapshot(cid, executor, now, cfg);
    if (!snap) continue;

    // Update each open cycle's status individually
    for (const c of custCycles) {
      const cycEval = evaluateDueLifecycleState({
        todayIso,
        cycles: [c],
        dueSoonLeadDays: cfg.dueSoonLeadDays,
        softHoldAfterDays: cfg.softHoldAfterDays,
        hardFreezeAfterDays: cfg.hardFreezeAfterDays
      });
      if (cycEval.status !== c.status) {
        await executor.execute({
          sql: `UPDATE KhataBillingCycle SET status = ?, updatedAt = ? WHERE id = ?`,
          args: [cycEval.status, nowIso, c.id]
        });
        transitionsUpdated++;
      }
    }

    // Determine idempotent reminder stage key
    let stageCode = null;
    if (snap.status === 'DUE_SOON') stageCode = 'T_MINUS_2';
    else if (snap.status === 'DUE_TODAY') stageCode = 'DUE_TODAY';
    else if (snap.status === 'SOFT_HOLD') stageCode = 'SOFT_HOLD';
    else if (snap.status === 'HARD_FROZEN') stageCode = 'HARD_FROZEN';

    if (!stageCode) continue;
    const primaryCycle = custCycles[0];
    const eventKey = `${primaryCycle.cycleKey}:${stageCode}`;
    const custName = primaryCycle.custName || 'Customer';
    const custPhone = primaryCycle.custPhone || '';
    const dueBhd = Number((snap.totalRemainingFils / 1000).toFixed(3)).toFixed(3);

    // Distributed idempotency lease: skip if already handled for this cycle stage
    const insertLease = await executor.execute({
      sql: `
        INSERT INTO KhataCollectionEvent (
          id, tenantId, customerId, cycleId, eventKey, channel, status, payloadJson, sentAt
        ) VALUES (?, 'tenant_askar_01', ?, ?, ?, 'WHATSAPP', ?, ?, ?)
        ON CONFLICT(customerId, eventKey, channel) DO NOTHING
      `,
      args: [
        `ce_${crypto.randomUUID()}`,
        cid,
        primaryCycle.id,
        eventKey,
        (cfg.autoSendDueReminders || forceNotify) ? 'QUEUED' : 'SHADOW_LOGGED',
        JSON.stringify({ stageCode, dueBhd, dueDate: snap.nextDueDate, phone: custPhone }),
        nowIso
      ]
    });

    const leaseAcquired = Number(insertLease.rowsAffected || 0) > 0;
    if (!leaseAcquired) continue;
    remindersQueued++;

    dispatchPreview.push({ customerId: cid, custName, eventKey, dueBhd, dueDate: snap.nextDueDate });

    if ((cfg.autoSendDueReminders || forceNotify) && typeof sendWhatsAppFn === 'function' && custPhone) {
      const msg =
        `Askar Supermarket Khata Reminder (${stageCode.replace('_', ' ')}):\n` +
        `Dear ${custName}, your balance of BD ${dueBhd} has due date ${snap.nextDueDate || todayIso}.\n` +
        `BenefitPay Fawri+: +973 33843855 (layali sbi)`;
      const sendRes = await sendWhatsAppFn(custPhone, msg).catch((e) => ({ success: false, error: e?.message }));
      await executor.execute({
        sql: `UPDATE KhataCollectionEvent SET status = ?, providerMessageId = ? WHERE customerId = ? AND eventKey = ? AND channel = 'WHATSAPP'`,
        args: [sendRes?.success ? 'SENT' : 'FAILED', sendRes?.messageId || null, cid, eventKey]
      });
      if (sendRes?.success) remindersSent++;
    }
  }

  return {
    todayIso,
    mode: cfg.enforcementMode,
    evaluatedCustomers: byCustomer.size,
    transitionsUpdated,
    remindersQueued,
    remindersSent,
    dispatchPreview
  };
}
