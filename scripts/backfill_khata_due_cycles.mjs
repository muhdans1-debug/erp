import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  toFils,
  toBahrainIsoDate,
  resolveSalaryCycleWindow,
  evaluateDueLifecycleState
} from '../pos-mvp/services/khataDueEngine.js';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));

function loadEnvFile(envPath) {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}

async function loadLibsqlClient() {
  try {
    return await import('@libsql/client');
  } catch {
    const candidates = [
      path.join(process.cwd(), 'pos-mvp', 'package.json'),
      path.join(scriptDir, '..', 'pos-mvp', 'package.json')
    ];
    for (const pkgPath of candidates) {
      if (fs.existsSync(pkgPath)) {
        const req = createRequire(pkgPath);
        const resolved = req.resolve('@libsql/client');
        return await import(pathToFileURL(resolved).href);
      }
    }
    throw new Error('Could not resolve @libsql/client from root or pos-mvp/node_modules');
  }
}

/**
 * Idempotently populates initial KhataBillingCycle and KhataRiskSnapshot rows
 * from historical KhataLedger sums in a single batched pass (zero N+1 loops).
 */
export async function backfillKhataDueCycles(client, options = {}) {
  const { dryRun = true, mode = 'SHADOW', now = new Date() } = options;
  const todayIso = toBahrainIsoDate(now);
  const nowIso = now instanceof Date ? now.toISOString() : new Date(now).toISOString();

  // Check required tables exist
  const tblRes = await client.execute(`
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name IN ('Customer', 'KhataLedger', 'KhataPolicyProfile', 'KhataBillingCycle', 'KhataRiskSnapshot')
  `);
  const existingTables = new Set((tblRes.rows || []).map((r) => String(r.name)));
  for (const reqTbl of ['Customer', 'KhataLedger', 'KhataPolicyProfile', 'KhataBillingCycle', 'KhataRiskSnapshot']) {
    if (!existingTables.has(reqTbl)) {
      throw new Error(`Missing required table '${reqTbl}'. Apply 003_khata_due_date_engine.sql first.`);
    }
  }

  const profRes = await client.execute(`SELECT * FROM KhataPolicyProfile WHERE isDefault = 1 LIMIT 1`);
  const defaultProfile = profRes.rows?.[0] || {
    id: 'policy_monthly_28',
    paydayDay: 28,
    cutoffDays: 2,
    graceDays: 3,
    softHoldAfterDays: 4,
    hardFreezeAfterDays: 10
  };

  const messGroupRes = await client.execute(`SELECT id FROM MessGroup`).catch(() => ({ rows: [] }));
  const validMessIds = new Set((messGroupRes.rows || []).map((r) => String(r.id)));

  const custRes = await client.execute(`
    SELECT id,
           COALESCE(tenantId, 'tenant_askar_01') AS tenantId,
           COALESCE(payday_day_of_month, 28) AS paydayDay,
           createdAt
    FROM Customer
  `);
  const customers = custRes.rows || [];

  // Single batched ledger aggregation (zero N+1 queries)
  const aggRes = await client.execute(`
    SELECT customerId,
           COALESCE(mess_id, '') AS rawMessId,
           SUM(ROUND(COALESCE(amount, 0) * 1000)) AS netFils,
           SUM(CASE WHEN amount > 0 THEN ROUND(amount * 1000) ELSE 0 END) AS chargesFils,
           SUM(CASE WHEN amount < 0 THEN ROUND(ABS(amount) * 1000) ELSE 0 END) AS paidFils,
           MIN(CASE WHEN amount > 0 THEN COALESCE(timestamp, created_at) END) AS firstChargeAt
    FROM KhataLedger
    WHERE type NOT IN ('CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND', 'VOIDED', 'DEPOSIT_DEFERRED')
      AND COALESCE(subledger_type, '') NOT IN ('DEPOSIT', 'DEPOSIT_DEFERRED', 'CASH_ADVANCE')
      AND (reference IS NULL OR NOT reference LIKE 'VOIDED-%')
    GROUP BY customerId, COALESCE(mess_id, '')
  `);

  const bucketsByCustomer = new Map();
  for (const r of aggRes.rows || []) {
    const cid = String(r.customerId);
    const rawMess = String(r.rawMessId || '');
    const isMess = rawMess !== '' && validMessIds.has(rawMess);
    const subledgerType = isMess ? 'MESS' : 'PERSONAL';
    const messId = isMess ? rawMess : '';
    const key = `${subledgerType}:${messId}`;

    if (!bucketsByCustomer.has(cid)) bucketsByCustomer.set(cid, new Map());
    const map = bucketsByCustomer.get(cid);
    const prev = map.get(key) || { subledgerType, messId, netFils: 0, chargesFils: 0, paidFils: 0, firstChargeAt: null };
    prev.netFils += Math.round(Number(r.netFils || 0));
    prev.chargesFils += Math.round(Number(r.chargesFils || 0));
    prev.paidFils += Math.round(Number(r.paidFils || 0));
    if (r.firstChargeAt && (!prev.firstChargeAt || String(r.firstChargeAt) < prev.firstChargeAt)) {
      prev.firstChargeAt = String(r.firstChargeAt);
    }
    map.set(key, prev);
  }

  // Load any active PTP records
  const ptpMap = new Map();
  if (existingTables.has('KhataPromiseToPay')) {
    const ptpRes = await client.execute(`SELECT * FROM KhataPromiseToPay WHERE status = 'ACTIVE' ORDER BY promisedUntil DESC`);
    for (const p of ptpRes.rows || []) {
      const cid = String(p.customerId);
      if (!ptpMap.has(cid)) ptpMap.set(cid, p);
    }
  } else {
    const ptpRes = await client.execute(`SELECT * FROM KhataPromiseToPay WHERE status = 'ACTIVE' ORDER BY promisedUntil DESC`).catch(() => ({ rows: [] }));
    for (const p of ptpRes.rows || []) {
      const cid = String(p.customerId);
      if (!ptpMap.has(cid)) ptpMap.set(cid, p);
    }
  }

  const summary = {
    mode: dryRun ? 'DRY_RUN' : 'APPLIED',
    policyMode: mode,
    todayIso,
    totalCustomers: customers.length,
    customersWithDebt: 0,
    cyclesPrepared: 0,
    snapshotsPrepared: 0,
    totalOpenDebtFils: 0,
    statusBreakdown: {}
  };

  const pendingCycles = [];
  const pendingSnapshots = [];

  for (const c of customers) {
    const cid = String(c.id);
    const tenantId = String(c.tenantId || 'tenant_askar_01');
    const paydayDay = Number(c.paydayDay || defaultProfile.paydayDay || 28);
    const bucketMap = bucketsByCustomer.get(cid);
    const rawBuckets = bucketMap ? Array.from(bucketMap.values()) : [];

    // Net open balance across personal & mess buckets in exact fils
    const netTotalFils = rawBuckets.reduce((s, b) => s + b.netFils, 0);
    const positiveBuckets = rawBuckets.filter((b) => b.netFils > 0);
    const customerCycles = [];

    if (netTotalFils > 0 && positiveBuckets.length > 0) {
      summary.customersWithDebt++;
      let remainingCap = netTotalFils;

      for (const b of positiveBuckets) {
        if (remainingCap <= 0) break;
        const bucketRemaining = Math.min(remainingCap, b.netFils);
        remainingCap -= bucketRemaining;

        const win = resolveSalaryCycleWindow({
          paydayDay,
          referenceDate: now,
          cutoffDays: Number(defaultProfile.cutoffDays ?? 2),
          graceDays: Number(defaultProfile.graceDays ?? 3)
        });

        const cycleId = `cyc_${cid}_${b.subledgerType}_${b.messId || 'P'}_${win.cycleKey}`;
        const chargesFils = bucketRemaining;
        const cycleEval = evaluateDueLifecycleState({
          todayIso,
          cycles: [{ ...win, remainingFils: bucketRemaining, status: 'OPEN_CURRENT' }],
          activePtp: ptpMap.get(cid) || null,
          softHoldAfterDays: Number(defaultProfile.softHoldAfterDays ?? 4),
          hardFreezeAfterDays: Number(defaultProfile.hardFreezeAfterDays ?? 10)
        });

        const cycleRow = {
          id: cycleId,
          tenantId,
          customerId: cid,
          policyProfileId: String(defaultProfile.id || 'policy_monthly_28'),
          subledgerType: b.subledgerType,
          messId: b.messId,
          cycleKey: win.cycleKey,
          periodStart: win.periodStart,
          periodEnd: win.periodEnd,
          dueDate: win.dueDate,
          graceUntil: win.graceUntil,
          openingDueFils: 0,
          chargesFils,
          paidFils: 0,
          remainingFils: bucketRemaining,
          status: cycleEval.status
        };
        customerCycles.push(cycleRow);
        pendingCycles.push(cycleRow);
      }
    }

    const evalState = evaluateDueLifecycleState({
      todayIso,
      cycles: customerCycles,
      activePtp: ptpMap.get(cid) || null,
      softHoldAfterDays: Number(defaultProfile.softHoldAfterDays ?? 4),
      hardFreezeAfterDays: Number(defaultProfile.hardFreezeAfterDays ?? 10)
    });

    summary.totalOpenDebtFils += evalState.totalRemainingFils;
    summary.statusBreakdown[evalState.status] = (summary.statusBreakdown[evalState.status] || 0) + 1;

    pendingSnapshots.push({
      customerId: cid,
      tenantId,
      policyProfileId: String(defaultProfile.id || 'policy_monthly_28'),
      totalDebtFils: evalState.totalRemainingFils,
      overdueFils: evalState.overdueFils,
      nextDueDate: evalState.nextDueDate,
      graceUntil: evalState.graceUntil,
      ptpUntil: evalState.ptpUntil,
      enforcementLevel: evalState.enforcementLevel,
      lifecycleStatus: evalState.status,
      trustScore: evalState.enforcementLevel === 'HARD_BLOCK' ? 25 : (evalState.enforcementLevel === 'SOFT_HOLD' ? 45 : 85),
      mode
    });
  }

  summary.cyclesPrepared = pendingCycles.length;
  summary.snapshotsPrepared = pendingSnapshots.length;

  if (!dryRun) {
    const tx = await client.transaction('write');
    try {
      for (const cyc of pendingCycles) {
        await tx.execute({
          sql: `
            INSERT INTO KhataBillingCycle (
              id, tenantId, customerId, policyProfileId, subledgerType, messId,
              cycleKey, periodStart, periodEnd, dueDate, graceUntil,
              openingDueFils, chargesFils, paidFils, remainingFils, status, closedAt, createdAt, updatedAt
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
            ON CONFLICT(customerId, subledgerType, messId, cycleKey) DO UPDATE SET
              dueDate = excluded.dueDate,
              graceUntil = excluded.graceUntil,
              openingDueFils = excluded.openingDueFils,
              chargesFils = excluded.chargesFils,
              paidFils = excluded.paidFils,
              remainingFils = excluded.remainingFils,
              status = excluded.status,
              updatedAt = excluded.updatedAt
          `,
          args: [
            cyc.id, cyc.tenantId, cyc.customerId, cyc.policyProfileId, cyc.subledgerType, cyc.messId,
            cyc.cycleKey, cyc.periodStart, cyc.periodEnd, cyc.dueDate, cyc.graceUntil,
            cyc.openingDueFils, cyc.chargesFils, cyc.paidFils, cyc.remainingFils, cyc.status, nowIso, nowIso
          ]
        });
      }

      const activeCycleKeys = new Set(
        pendingCycles.map((cyc) => `${cyc.customerId}|${cyc.subledgerType}|${cyc.messId}|${cyc.cycleKey}`)
      );
      const openCyclesRes = await tx.execute(`
        SELECT id, customerId, subledgerType, messId, cycleKey
        FROM KhataBillingCycle
        WHERE status != 'SETTLED' OR remainingFils != 0
      `);
      for (const existing of openCyclesRes.rows || []) {
        const key = `${existing.customerId}|${existing.subledgerType}|${existing.messId || ''}|${existing.cycleKey}`;
        if (!activeCycleKeys.has(key)) {
          await tx.execute({
            sql: `
              UPDATE KhataBillingCycle
              SET paidFils = openingDueFils + chargesFils,
                  remainingFils = 0,
                  status = 'SETTLED',
                  closedAt = COALESCE(closedAt, ?),
                  updatedAt = ?
              WHERE id = ?
            `,
            args: [nowIso, nowIso, existing.id]
          });
        }
      }

      for (const snap of pendingSnapshots) {
        await tx.execute({
          sql: `
            INSERT INTO KhataRiskSnapshot (
              customerId, tenantId, policyProfileId, totalDebtFils, overdueFils,
              nextDueDate, graceUntil, ptpUntil, enforcementLevel, lifecycleStatus, trustScore, mode, updatedAt
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(customerId) DO UPDATE SET
              policyProfileId = excluded.policyProfileId,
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
            snap.customerId, snap.tenantId, snap.policyProfileId, snap.totalDebtFils, snap.overdueFils,
            snap.nextDueDate, snap.graceUntil, snap.ptpUntil, snap.enforcementLevel, snap.lifecycleStatus,
            snap.trustScore, snap.mode, nowIso
          ]
        });
      }

      await tx.commit();
    } catch (err) {
      await tx.rollback();
      throw err;
    }
  }

  return summary;
}

// Execute CLI only when invoked as main entry point
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  loadEnvFile(path.join(process.cwd(), '.env'));
  loadEnvFile(path.join(scriptDir, '..', 'pos-mvp', '.env'));

  const args = process.argv.slice(2);
  const hasFlag = (f) => args.includes(f);
  const getArg = (f, fallback = null) => {
    const i = args.indexOf(f);
    return i !== -1 && i + 1 < args.length ? args[i + 1] : fallback;
  };

  const applyMode = hasFlag('--apply');
  const target = getArg('--target', 'local');
  const dbPath = getArg('--db-path', path.join(process.cwd(), 'pos-mvp', 'local.db'));
  const policyMode = getArg('--mode', 'SHADOW');

  const { createClient } = await loadLibsqlClient();
  const client = target === 'turso'
    ? createClient({ url: process.env.TURSO_DATABASE_URL, authToken: process.env.TURSO_AUTH_TOKEN })
    : createClient({ url: `file:${path.resolve(dbPath).replace(/\\/g, '/')}` });

  try {
    if (target === 'turso' && !process.env.TURSO_DATABASE_URL) {
      throw new Error('TURSO_DATABASE_URL not configured.');
    }
    const result = await backfillKhataDueCycles(client, { dryRun: !applyMode, mode: policyMode });
    console.log(JSON.stringify({ target, ...result }, null, 2));
  } catch (err) {
    console.error('[KHATA-BACKFILL] Failed:', err.message);
    process.exitCode = 1;
  } finally {
    await Promise.resolve(client.close?.()).catch(() => {});
  }
}
