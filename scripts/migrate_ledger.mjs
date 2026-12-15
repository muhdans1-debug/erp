import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@libsql/client';
import dotenv from 'dotenv';

dotenv.config();

const args = process.argv.slice(2);
const hasFlag = (flag) => args.includes(flag);
const getArg = (flag, fallback = null) => {
  const idx = args.indexOf(flag);
  return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : fallback;
};

const modeApply = hasFlag('--apply');
const modeRollback = getArg('--rollback');
const modeDryRun = hasFlag('--dry-run') || (!modeApply && !modeRollback);
const migrationId = getArg('--migration', '001_remove_credit_deposit');
const scope = getArg('--scope', 'malik'); // 'malik' | 'all' | specific customer UUID
const target = getArg('--target', 'turso'); // 'turso' | 'local'
const customDbUrl = getArg('--db-url');
const confirmSnapshot = getArg('--confirm-snapshot');

const repoRoot = process.cwd();
const backupDir = path.join(repoRoot, 'pos-mvp', 'backups', 'migrations');
fs.mkdirSync(backupDir, { recursive: true });

function createTargetClient() {
  if (customDbUrl) {
    return createClient({ url: customDbUrl });
  }
  if (target === 'local') {
    const localDbPath = path.join(repoRoot, 'pos-mvp', 'local.db');
    return createClient({ url: `file:${localDbPath.replace(/\\/g, '/')}` });
  }
  const url = process.env.TURSO_DATABASE_URL;
  const authToken = process.env.TURSO_AUTH_TOKEN;
  if (!url) {
    throw new Error('TURSO_DATABASE_URL is not configured in environment.');
  }
  return createClient({ url, authToken });
}

async function ensureMigrationTable(db) {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS _InfraMigrationLog (
      id TEXT PRIMARY KEY,
      migration_name TEXT NOT NULL,
      scope TEXT NOT NULL,
      checksum TEXT NOT NULL,
      status TEXT NOT NULL,
      affected_count INTEGER DEFAULT 0,
      snapshot_path TEXT,
      applied_at TEXT,
      rolled_back_at TEXT
    )
  `);
}

function getBahrainIso() {
  return new Date(Date.now() + 3 * 3600 * 1000).toISOString().replace('Z', '+03:00');
}

async function selectCandidateCustomers(db) {
  let sql = `
    SELECT c.id, c.name, c.phone, c.balance, c.card_deposit_amount, c.card_deposit_status,
           c.card_deposit_receipt_no, c.card_deposit_date,
           ROUND(COALESCE((SELECT SUM(kl.amount) FROM KhataLedger kl WHERE kl.customerId = c.id AND kl.subledger_type = 'DEPOSIT_DEFERRED'), 0), 3) AS deferredSum,
           ROUND(COALESCE((SELECT SUM(kl.amount) FROM KhataLedger kl WHERE kl.customerId = c.id), 0), 3) AS totalLedgerSum
    FROM Customer c
    WHERE c.card_deposit_status IN ('IN_CREDIT', 'DEFERRED_CREDIT')
  `;
  const params = [];
  if (scope === 'malik') {
    sql += ` AND c.id = 'f8dd6c6f-fa2c-4734-b3d0-d2618639b92c'`;
  } else if (scope !== 'all') {
    sql += ` AND c.id = ?`;
    params.push(scope);
  }
  sql += ` ORDER BY c.name ASC`;
  const res = await db.execute({ sql, args: params });
  return res.rows || [];
}

async function runThanveerMessVoidMigration(db) {
  const thanveerId = 'b68bc07b-cbe7-40cc-a38f-8d91af57b750';
  const thoyyibId = '931914b9-562d-4f31-9122-a561fca614f4';
  const messId = 'mess_1796380913430_ni50';
  const targetIds = [thanveerId, thoyyibId];

  const [custRes, badVoidRes, dupSplitRes] = await Promise.all([
    db.execute({
      sql: `SELECT c.id, c.name, c.balance,
                   ROUND(COALESCE((SELECT SUM(amount) FROM KhataLedger WHERE customerId = c.id AND mess_id IS NULL), 0), 3) AS personalSum,
                   ROUND(COALESCE((SELECT SUM(amount) FROM KhataLedger WHERE customerId = c.id AND mess_id = ?), 0), 3) AS messSum
            FROM Customer c WHERE c.id IN (?, ?) ORDER BY c.name`,
      args: [messId, thanveerId, thoyyibId]
    }),
    db.execute({
      sql: `SELECT id, customerId, amount, type, subledger_type, reference FROM KhataLedger WHERE id = 'tx_void_1796390640531_61vmd' LIMIT 1`,
      args: []
    }),
    db.execute({
      sql: `SELECT id, customerId, amount, type, reference, mess_id, sale_id FROM KhataLedger
            WHERE id IN ('khata_INV-1796381138969_b68bc07b-cbe7-40cc-a38f-8d91af57b750', 'khata_INV-1796381138969_931914b9-562d-4f31-9122-a561fca614f4')`,
      args: []
    })
  ]);

  const badVoid = badVoidRes.rows?.[0] || null;
  const dupSplits = dupSplitRes.rows || [];
  const restoreCheck = await db.execute({
    sql: `SELECT id FROM KhataLedger WHERE id = 'tx_mig_002_restore_personal_thanveer' LIMIT 1`,
    args: []
  });
  const needsPersonalRestore = Boolean(badVoid && restoreCheck.rows.length === 0);
  const hasVoidedFlagOrMissingRev = dupSplits.some((r) => r.type === 'VOIDED') || custRes.rows.some((r) => Number((Number(r.personalSum) + Number(r.messSum)).toFixed(3)) !== Number(r.balance));

  const plan = {
    needsPersonalRestore,
    badVoidEntry: badVoid,
    duplicateMessSplitsToVoid: dupSplits,
    beforeCustomers: custRes.rows
  };
  const checksum = crypto.createHash('sha256').update(`${migrationId}:${JSON.stringify(plan.beforeCustomers)}`).digest('hex').slice(0, 16);

  if (modeDryRun) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const previewFile = path.join(backupDir, `dryrun-${migrationId}-${stamp}.json`);
    fs.writeFileSync(previewFile, JSON.stringify({ migrationId, target, checksum, generatedAt: getBahrainIso(), ...plan }, null, 2));
    console.log(JSON.stringify({ mode: 'DRY_RUN', migrationId, target, checksum, previewFile, ...plan }, null, 2));
    return;
  }

  if (!needsPersonalRestore && !hasVoidedFlagOrMissingRev) {
    console.log(JSON.stringify({ mode: 'APPLY', status: 'NO_OP', message: 'Thanveer & Thoyyib mess void repair already applied cleanly.' }, null, 2));
    return;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const snapshotPath = path.join(backupDir, `preimage-${migrationId}-${stamp}.json`);
  fs.writeFileSync(snapshotPath, JSON.stringify({ migrationId, target, checksum, capturedAt: getBahrainIso(), ...plan }, null, 2));

  const nowIso = getBahrainIso();
  const appliedLogId = `mig_${migrationId}_${Date.now()}`;

  if (needsPersonalRestore) {
    await db.execute({
      sql: `INSERT OR IGNORE INTO KhataLedger (id, tenantId, customerId, amount, type, reference, syncStatus, timestamp, created_at, mess_id, sale_id, subledger_type, notes)
            VALUES ('tx_mig_002_restore_personal_thanveer', 'tenant_askar_01', ?, 3.550, 'CHARGE', ?, 'SYNCED', ?, ?, NULL, 'sale_INV-1796381138969', 'PERSONAL', ?)`,
      args: [thanveerId, `Infra Repair: Restore Personal Tab from Misrouted Void (${appliedLogId})`, nowIso, nowIso, 'Compensates misrouted tx_void_1796390640531_61vmd onto PERSONAL']
    });
  }

  for (const row of dupSplits) {
    const cId = String(row.customerId);
    const revAmt = Number((-Math.abs(Number(row.amount || 1.775))).toFixed(3));
    const revId = `tx_mig_002_mess_rev_${cId.slice(0, 8)}`;
    await db.execute({
      sql: `UPDATE KhataLedger SET type = 'CHARGE', reference = CASE WHEN reference LIKE 'VOIDED-%' THEN reference ELSE 'VOIDED-' || reference END WHERE id = ?`,
      args: [row.id]
    });
    await db.execute({
      sql: `INSERT OR IGNORE INTO KhataLedger (id, tenantId, customerId, amount, type, reference, syncStatus, timestamp, created_at, mess_id, sale_id, subledger_type, notes)
            VALUES (?, 'tenant_askar_01', ?, ?, 'VOID_REVERSAL', ?, 'SYNCED', ?, ?, ?, 'sale_INV-1796381138969', 'MESS_SHARE', ?)`,
      args: [revId, cId, revAmt, `VOID-INV-1796381138969 (Mess Split Reversal) [${appliedLogId}]`, nowIso, nowIso, messId, `Reverses duplicate mess split row ${row.id}`]
    });
  }

  for (const cId of targetIds) {
    await db.execute({
      sql: `UPDATE Customer SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?), updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
      args: [cId, cId]
    });
  }

  // Post-apply wallet reconciliation check
  const verifyRes = await db.execute({
    sql: `SELECT c.id, c.name, c.balance,
                 ROUND(COALESCE((SELECT SUM(amount) FROM KhataLedger WHERE customerId = c.id AND mess_id IS NULL), 0), 3) AS personalSum,
                 ROUND(COALESCE((SELECT SUM(amount) FROM KhataLedger WHERE customerId = c.id AND mess_id = ?), 0), 3) AS messSum,
                 ROUND(COALESCE((SELECT SUM(amount) FROM KhataLedger WHERE customerId = c.id), 0), 3) AS totalSum
          FROM Customer c WHERE c.id IN (?, ?)`,
    args: [messId, thanveerId, thoyyibId]
  });
  for (const v of verifyRes.rows) {
    if (Number(v.balance) !== Number(v.totalSum) || Number((Number(v.personalSum) + Number(v.messSum)).toFixed(3)) !== Number(v.balance)) {
      throw new Error(`Wallet invariant mismatch after 002 repair: ${JSON.stringify(v)}`);
    }
  }

  await db.execute({
    sql: `INSERT INTO _InfraMigrationLog (id, migration_name, scope, checksum, status, affected_count, snapshot_path, applied_at)
          VALUES (?, ?, 'thanveer_mess', ?, 'APPLIED', ?, ?, ?)`,
    args: [appliedLogId, migrationId, checksum, targetIds.length, snapshotPath, nowIso]
  });

  console.log(JSON.stringify({ mode: 'APPLY', status: 'APPLIED', appliedLogId, snapshotPath, verifiedCustomers: verifyRes.rows }, null, 2));
}

async function runDryRunOrApply(db) {
  await ensureMigrationTable(db);
  if (migrationId === '002_fix_thanveer_mess_void') {
    return runThanveerMessVoidMigration(db);
  }
  if (migrationId !== '001_remove_credit_deposit') {
    throw new Error(`Unknown migration '${migrationId}'. Supported: 001_remove_credit_deposit, 002_fix_thanveer_mess_void`);
  }

  const candidates = await selectCandidateCustomers(db);

  const plan = candidates.map((row) => {
    const beforeBalance = Number(row.balance || 0);
    const deferredSum = Number(row.deferredSum || 0);
    const afterBalance = Number((Number(row.totalLedgerSum || beforeBalance) - deferredSum).toFixed(3));
    return {
      customerId: String(row.id),
      name: String(row.name),
      phone: row.phone,
      beforeStatus: String(row.card_deposit_status || 'NONE'),
      beforeDepositAmount: Number(row.card_deposit_amount || 0),
      receiptNo: row.card_deposit_receipt_no || null,
      depositDate: row.card_deposit_date || null,
      beforeBalance,
      deferredSumToReverse: deferredSum,
      afterBalance,
      afterStatus: 'NONE',
      afterDepositAmount: 0
    };
  });

  const payloadStr = JSON.stringify(plan.map((p) => ({ id: p.customerId, rev: p.deferredSumToReverse })));
  const checksum = crypto.createHash('sha256').update(`${migrationId}:${scope}:${payloadStr}`).digest('hex').slice(0, 16);

  if (modeDryRun) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const previewFile = path.join(backupDir, `dryrun-${migrationId}-${scope}-${stamp}.json`);
    fs.writeFileSync(previewFile, JSON.stringify({ migrationId, scope, target, checksum, generatedAt: getBahrainIso(), count: plan.length, plan }, null, 2));
    console.log(JSON.stringify({
      mode: 'DRY_RUN',
      migrationId,
      scope,
      target,
      checksum,
      affectedCustomers: plan.length,
      totalReversedBhd: Number(plan.reduce((s, p) => s + p.deferredSumToReverse, 0).toFixed(3)),
      previewFile,
      customers: plan
    }, null, 2));
    return;
  }

  // --apply mode
  if (plan.length === 0) {
    console.log(JSON.stringify({ mode: 'APPLY', status: 'NO_OP', message: 'No matching IN_CREDIT deposit accounts found (already clean).' }, null, 2));
    return;
  }

  const existing = await db.execute({
    sql: `SELECT id, status FROM _InfraMigrationLog WHERE migration_name = ? AND checksum = ? AND status = 'APPLIED' LIMIT 1`,
    args: [migrationId, checksum]
  });
  if (existing.rows && existing.rows.length > 0) {
    console.log(JSON.stringify({ mode: 'APPLY', status: 'SKIPPED_IDEMPOTENT', existingId: existing.rows[0].id }, null, 2));
    return;
  }

  // Write pre-image snapshot before any mutation
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const snapshotPath = path.join(backupDir, `preimage-${migrationId}-${scope}-${stamp}.json`);
  const preImageData = { migrationId, scope, target, checksum, capturedAt: getBahrainIso(), customers: plan };
  fs.writeFileSync(snapshotPath, JSON.stringify(preImageData, null, 2));

  if (confirmSnapshot && confirmSnapshot === 'false') {
    throw new Error('Aborted due to --confirm-snapshot false');
  }

  const nowIso = getBahrainIso();
  const appliedLogId = `mig_${migrationId}_${Date.now()}`;
  const insertedLedgerIds = [];

  for (const item of plan) {
    if (item.deferredSumToReverse > 0) {
      const revId = `DEP-MIG-REV-${migrationId}-${item.customerId}`;
      const origRef = item.receiptNo ? ` (${item.receiptNo})` : '';
      await db.execute({
        sql: `INSERT OR IGNORE INTO KhataLedger (id, tenantId, customerId, amount, type, reference, syncStatus, timestamp, created_at, subledger_type)
              VALUES (?, 'tenant_askar_01', ?, ?, 'WRITE_OFF', ?, 'SYNCED', ?, ?, 'DEPOSIT_DEFERRED')`,
        args: [revId, item.customerId, Number((-item.deferredSumToReverse).toFixed(3)), `Infra Rollback: Credit Deposit Removed${origRef} [${appliedLogId}]`, nowIso, nowIso]
      });
      insertedLedgerIds.push({ customerId: item.customerId, revId, amount: Number((-item.deferredSumToReverse).toFixed(3)) });
    }

    await db.execute({
      sql: `UPDATE Customer
            SET card_deposit_amount = 0,
                card_deposit_status = 'NONE',
                card_deposit_receipt_no = NULL,
                card_deposit_date = NULL,
                balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?),
                updatedAt = CURRENT_TIMESTAMP
            WHERE id = ?`,
      args: [item.customerId, item.customerId]
    });

    // Post-apply invariant assertion per customer
    const verifyRes = await db.execute({
      sql: `SELECT c.balance, c.card_deposit_status, c.card_deposit_amount,
                   ROUND(COALESCE((SELECT SUM(amount) FROM KhataLedger WHERE customerId = c.id), 0), 3) AS ledgerSum,
                   ROUND(COALESCE((SELECT SUM(amount) FROM KhataLedger WHERE customerId = c.id AND subledger_type = 'DEPOSIT_DEFERRED'), 0), 3) AS defSum
            FROM Customer c WHERE c.id = ? LIMIT 1`,
      args: [item.customerId]
    });
    const vr = verifyRes.rows[0];
    if (Number(vr.balance) !== Number(vr.ledgerSum) || Number(vr.defSum) !== 0 || vr.card_deposit_status !== 'NONE') {
      throw new Error(`Invariant failed for ${item.customerId}: ${JSON.stringify(vr)}`);
    }
  }

  // Persist ledger IDs in snapshot for deterministic rollback
  fs.writeFileSync(snapshotPath, JSON.stringify({ ...preImageData, appliedLogId, insertedLedgerIds }, null, 2));

  await db.execute({
    sql: `INSERT INTO _InfraMigrationLog (id, migration_name, scope, checksum, status, affected_count, snapshot_path, applied_at)
          VALUES (?, ?, ?, ?, 'APPLIED', ?, ?, ?)`,
    args: [appliedLogId, migrationId, scope, checksum, plan.length, snapshotPath, nowIso]
  });

  console.log(JSON.stringify({
    mode: 'APPLY',
    status: 'APPLIED',
    appliedLogId,
    affectedCustomers: plan.length,
    snapshotPath,
    checksum
  }, null, 2));
}

async function runRollback(db) {
  await ensureMigrationTable(db);
  const logRes = await db.execute({
    sql: `SELECT * FROM _InfraMigrationLog WHERE id = ? AND status = 'APPLIED' LIMIT 1`,
    args: [modeRollback]
  });
  if (!logRes.rows || logRes.rows.length === 0) {
    throw new Error(`No APPLIED migration log entry found with id '${modeRollback}'.`);
  }
  const logRow = logRes.rows[0];
  const snapPath = String(logRow.snapshot_path || '');
  if (!snapPath || !fs.existsSync(snapPath)) {
    throw new Error(`Pre-image snapshot file missing: ${snapPath}`);
  }
  const snap = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
  const nowIso = getBahrainIso();

  for (const item of snap.customers || []) {
    if (item.deferredSumToReverse > 0) {
      const compId = `DEP-COMP-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
      await db.execute({
        sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, syncStatus, timestamp, created_at, subledger_type)
              VALUES (?, 'tenant_askar_01', ?, ?, 'CHARGE', ?, 'SYNCED', ?, ?, 'DEPOSIT_DEFERRED')`,
        args: [compId, item.customerId, item.deferredSumToReverse, `Infra Compensate Rollback of ${modeRollback} (${item.receiptNo || 'DEP'})`, nowIso, nowIso]
      });
    }
    await db.execute({
      sql: `UPDATE Customer
            SET card_deposit_amount = ?,
                card_deposit_status = ?,
                card_deposit_receipt_no = ?,
                card_deposit_date = ?,
                balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?),
                updatedAt = CURRENT_TIMESTAMP
            WHERE id = ?`,
      args: [item.beforeDepositAmount, item.beforeStatus, item.receiptNo, item.depositDate, item.customerId, item.customerId]
    });
  }

  await db.execute({
    sql: `UPDATE _InfraMigrationLog SET status = 'ROLLED_BACK', rolled_back_at = ? WHERE id = ?`,
    args: [nowIso, modeRollback]
  });

  console.log(JSON.stringify({
    mode: 'ROLLBACK',
    status: 'ROLLED_BACK',
    migrationLogId: modeRollback,
    restoredCustomers: (snap.customers || []).length
  }, null, 2));
}

const db = createTargetClient();
try {
  if (modeRollback) {
    await runRollback(db);
  } else {
    await runDryRunOrApply(db);
  }
} finally {
  try { await db.close(); } catch {}
}
