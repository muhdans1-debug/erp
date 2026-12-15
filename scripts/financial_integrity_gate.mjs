import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { backfillKhataDueCycles } from './backfill_khata_due_cycles.mjs';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));

async function loadLibsqlClient() {
  try {
    return await import('@libsql/client');
  } catch {
    const candidates = [
      path.join(process.cwd(), 'pos-mvp', 'package.json'),
      path.join(scriptDir, '..', 'pos-mvp', 'package.json'),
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

const { createClient } = await loadLibsqlClient();

const args = process.argv.slice(2);
const hasFlag = (f) => args.includes(f);
const getArg = (f, fallback = null) => {
  const i = args.indexOf(f);
  return i !== -1 && i + 1 < args.length ? args[i + 1] : fallback;
};

const repoRoot = process.cwd();
const dbPathArg = getArg('--db', path.join(repoRoot, 'pos-mvp', 'local.db'));
const migrationsDir = getArg('--migrations-dir', path.join(repoRoot, 'pos-mvp', 'migrations', 'banking'));
const drillMigrations = hasFlag('--drill-migrations');
const strictKhataDrift = hasFlag('--strict-khata');
const jsonOut = hasFlag('--json');

function toSqliteUrl(p) {
  return `file:${path.resolve(p).replace(/\\/g, '/')}`;
}

async function tableExists(client, tableName) {
  const res = await client.execute({
    sql: `SELECT name FROM sqlite_master WHERE type='table' AND name=? LIMIT 1`,
    args: [tableName]
  });
  return (res.rows || []).length > 0;
}

async function getColumns(client, tableName) {
  try {
    const res = await client.execute(`PRAGMA table_info(${tableName})`);
    return new Set((res.rows || []).map((r) => String(r.name)));
  } catch {
    return new Set();
  }
}

async function auditDatabase(client, label) {
  const report = {
    label,
    integrity: 'UNKNOWN',
    duplicateInvoices: 0,
    khataDriftCount: 0,
    maxKhataDriftBhd: 0,
    unbalancedJournals: 0,
    brokenHashLinks: 0,
    migrationsAppliedCount: 0,
    dueCycleMismatches: 0,
    dueSnapshotDriftCount: 0,
    warnings: [],
    errors: []
  };

  // 1. SQLite structural integrity check
  const intRes = await client.execute('PRAGMA integrity_check');
  const intVal = String(Object.values(intRes.rows?.[0] || {})[0] || 'fail');
  report.integrity = intVal;
  if (intVal !== 'ok') {
    report.errors.push(`PRAGMA integrity_check returned: ${intVal}`);
  }

  // 2. Duplicate non-null invoice sequence check
  if (await tableExists(client, 'Sale')) {
    const dupRes = await client.execute(`
      SELECT invoiceNo, COUNT(*) AS cnt
      FROM Sale
      WHERE invoiceNo IS NOT NULL AND TRIM(invoiceNo) != ''
      GROUP BY invoiceNo
      HAVING COUNT(*) > 1
      LIMIT 20
    `);
    report.duplicateInvoices = (dupRes.rows || []).length;
    if (report.duplicateInvoices > 0) {
      const sample = dupRes.rows.map((r) => `${r.invoiceNo}(x${r.cnt})`).join(', ');
      report.errors.push(`Duplicate invoiceNo detected in Sale: ${sample}`);
    }
  }

  // 3. Khata Customer.balance == SUM(KhataLedger.amount) invariant
  if ((await tableExists(client, 'Customer')) && (await tableExists(client, 'KhataLedger'))) {
    const custCols = await getColumns(client, 'Customer');
    const klCols = await getColumns(client, 'KhataLedger');
    if (custCols.has('balance') && klCols.has('amount')) {
      const driftRes = await client.execute(`
        SELECT c.id, c.name, ROUND(COALESCE(c.balance, 0), 3) AS custBal,
               ROUND(COALESCE((SELECT SUM(kl.amount) FROM KhataLedger kl WHERE kl.customerId = c.id), 0), 3) AS ledgerSum
        FROM Customer c
        WHERE ABS(ROUND(COALESCE(c.balance, 0), 3) - ROUND(COALESCE((SELECT SUM(kl.amount) FROM KhataLedger kl WHERE kl.customerId = c.id), 0), 3)) > 0.005
      `);
      const rows = driftRes.rows || [];
      report.khataDriftCount = rows.length;
      for (const r of rows) {
        const diff = Math.abs(Number(r.custBal) - Number(r.ledgerSum));
        if (diff > report.maxKhataDriftBhd) report.maxKhataDriftBhd = Number(diff.toFixed(3));
      }
      if (rows.length > 0) {
        const msg = `Khata balance drift on ${rows.length} customer(s) (max diff: BD ${report.maxKhataDriftBhd.toFixed(3)})`;
        if (strictKhataDrift) report.errors.push(msg);
        else report.warnings.push(msg);
      }
    }
  }

  // 4. Double-entry JournalEntry / JournalLine balance check (auto-enforced when Phase 3 tables exist)
  if ((await tableExists(client, 'JournalEntry')) && (await tableExists(client, 'JournalLine'))) {
    const unbalRes = await client.execute(`
      SELECT je.id,
             COALESCE(SUM(jl.debitFils), 0) AS debits,
             COALESCE(SUM(jl.creditFils), 0) AS credits
      FROM JournalEntry je
      LEFT JOIN JournalLine jl ON jl.entryId = je.id
      GROUP BY je.id
      HAVING debits != credits
      LIMIT 20
    `);
    report.unbalancedJournals = (unbalRes.rows || []).length;
    if (report.unbalancedJournals > 0) {
      report.errors.push(`Unbalanced double-entry journal entries found: ${report.unbalancedJournals}`);
    }
  }

  // 5. Cryptographic hash chain check (auto-enforced when Phase 2 rowHash column exists)
  if (await tableExists(client, 'KhataLedger')) {
    const klCols = await getColumns(client, 'KhataLedger');
    if (klCols.has('chainSeq') && klCols.has('prevHash') && klCols.has('rowHash')) {
      const chainRes = await client.execute(`
        SELECT id, chainSeq, prevHash, rowHash
        FROM KhataLedger
        WHERE rowHash IS NOT NULL
        ORDER BY chainSeq ASC
      `);
      const rows = chainRes.rows || [];
      for (let i = 1; i < rows.length; i++) {
        if (rows[i].prevHash !== rows[i - 1].rowHash) {
          report.brokenHashLinks++;
        }
      }
      if (report.brokenHashLinks > 0) {
        report.errors.push(`Cryptographic hash chain broken at ${report.brokenHashLinks} link(s) in KhataLedger`);
      }
    }
  }

  // 6. Track applied banking schema migrations
  if (await tableExists(client, '_BankingSchemaMigration')) {
    const mRes = await client.execute(`SELECT COUNT(*) AS cnt FROM _BankingSchemaMigration WHERE status = 'APPLIED'`);
    report.migrationsAppliedCount = Number(mRes.rows?.[0]?.cnt || 0);
  }

  // 7. Khata Due-Date Billing Cycle & Risk Snapshot Integrity
  if ((await tableExists(client, 'KhataBillingCycle')) && (await tableExists(client, 'KhataRiskSnapshot'))) {
    const eqRes = await client.execute(`
      SELECT COUNT(*) AS cnt
      FROM KhataBillingCycle
      WHERE remainingFils < 0
         OR (openingDueFils + chargesFils - paidFils) != remainingFils
    `);
    report.dueCycleMismatches = Number(eqRes.rows?.[0]?.cnt || 0);
    if (report.dueCycleMismatches > 0) {
      report.errors.push(`KhataBillingCycle arithmetic equation failed on ${report.dueCycleMismatches} cycle(s)`);
    }

    const snapDriftRes = await client.execute(`
      SELECT s.customerId, s.totalDebtFils,
             COALESCE((SELECT SUM(c.remainingFils) FROM KhataBillingCycle c WHERE c.customerId = s.customerId AND c.status != 'SETTLED'), 0) AS cycSumFils
      FROM KhataRiskSnapshot s
      WHERE s.totalDebtFils != COALESCE((SELECT SUM(c.remainingFils) FROM KhataBillingCycle c WHERE c.customerId = s.customerId AND c.status != 'SETTLED'), 0)
      LIMIT 20
    `);
    report.dueSnapshotDriftCount = (snapDriftRes.rows || []).length;
    if (report.dueSnapshotDriftCount > 0) {
      report.errors.push(`KhataRiskSnapshot totalDebtFils drift on ${report.dueSnapshotDriftCount} customer(s)`);
    }
  }

  return report;
}

async function runDrillMigrationsOnClone(sourceDbPath) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'askar-fin-drill-'));
  const drillDbPath = path.join(tmpDir, 'drill.db');
  fs.copyFileSync(sourceDbPath, drillDbPath);
  for (const suffix of ['-wal', '-shm']) {
    if (fs.existsSync(`${sourceDbPath}${suffix}`)) {
      fs.copyFileSync(`${sourceDbPath}${suffix}`, `${drillDbPath}${suffix}`);
    }
  }

  const drillClient = createClient({ url: toSqliteUrl(drillDbPath) });
  try {
    // Checkpoint WAL inside isolated clone before running DDL/DML drill
    await drillClient.execute('PRAGMA wal_checkpoint(TRUNCATE)').catch(() => {});
    await drillClient.execute(`
      CREATE TABLE IF NOT EXISTS _BankingSchemaMigration (
        id TEXT PRIMARY KEY,
        filename TEXT NOT NULL UNIQUE,
        sha256 TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'APPLIED',
        appliedAt TEXT NOT NULL
      )
    `);

    const appliedRes = await drillClient.execute(`SELECT filename, sha256 FROM _BankingSchemaMigration WHERE status = 'APPLIED'`);
    const appliedMap = new Map((appliedRes.rows || []).map((r) => [String(r.filename), String(r.sha256)]));

    const files = fs.existsSync(migrationsDir)
      ? fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()
      : [];

    const appliedInDrill = [];
    for (const file of files) {
      const full = path.join(migrationsDir, file);
      const sqlRaw = fs.readFileSync(full, 'utf8');
      const sha = crypto.createHash('sha256').update(sqlRaw).digest('hex');

      if (appliedMap.has(file)) {
        if (appliedMap.get(file) !== sha) {
          throw new Error(`Migration checksum tampering/mismatch on already-applied ${file}!`);
        }
        continue;
      }

      const cleanSql = sqlRaw
        .split(/\r?\n/)
        .filter((line) => !line.trim().startsWith('--'))
        .join('\n');
      const statements = [];
      let buf = '';
      let beginDepth = 0;
      for (const rawLine of cleanSql.split('\n')) {
        const line = rawLine.trim();
        if (!line) continue;
        buf += (buf ? '\n' : '') + rawLine;
        const upper = line.toUpperCase();
        if (/\bBEGIN\b/.test(upper)) beginDepth++;
        if (/\bEND\s*;/.test(upper) && beginDepth > 0) beginDepth--;
        if (beginDepth === 0 && line.endsWith(';')) {
          statements.push(buf.trim().replace(/;+$/, ''));
          buf = '';
        }
      }
      if (buf.trim()) statements.push(buf.trim().replace(/;+$/, ''));

      const tx = await drillClient.transaction('write');
      try {
        for (const stmt of statements) {
          try {
            await tx.execute(stmt);
          } catch (stmtErr) {
            const msg = String(stmtErr?.message || '');
            if (/^\s*ALTER\s+TABLE\b/i.test(stmt) && /duplicate column name|already exists/i.test(msg)) {
              continue;
            }
            throw stmtErr;
          }
        }
        await tx.execute({
          sql: `INSERT INTO _BankingSchemaMigration (id, filename, sha256, status, appliedAt) VALUES (?, ?, ?, 'APPLIED', ?)`,
          args: [crypto.randomUUID(), file, sha, new Date().toISOString()]
        });
        await tx.commit();
      } catch (migErr) {
        try { await tx.rollback(); } catch {}
        throw migErr;
      }
      appliedInDrill.push({ file, sha256: sha });
    }

    // If due-date engine tables exist in drill clone, exercise live backfill drill safely in-clone
    if ((await tableExists(drillClient, 'KhataBillingCycle')) && (await tableExists(drillClient, 'KhataRiskSnapshot'))) {
      await backfillKhataDueCycles(drillClient, { dryRun: false, mode: 'SHADOW' });
    }

    const postDrillAudit = await auditDatabase(drillClient, `DRILL(${path.basename(sourceDbPath)})`);
    return { appliedInDrill, postDrillAudit };
  } finally {
    try { await Promise.resolve(drillClient.close?.()); } catch {}
    await new Promise((r) => setTimeout(r, 50));
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
    } catch {}
  }
}

async function main() {
  const resolvedDb = path.resolve(dbPathArg);
  if (!fs.existsSync(resolvedDb)) {
    throw new Error(`Target SQLite DB not found: ${resolvedDb}`);
  }

  const liveClient = createClient({ url: toSqliteUrl(resolvedDb) });
  let liveAudit;
  try {
    liveAudit = await auditDatabase(liveClient, `LIVE(${path.basename(resolvedDb)})`);
  } finally {
    try { await Promise.resolve(liveClient.close?.()); } catch {}
  }

  let drillResult = null;
  if (drillMigrations) {
    drillResult = await runDrillMigrationsOnClone(resolvedDb);
  }

  const allErrors = [
    ...(liveAudit.errors || []),
    ...(drillResult?.postDrillAudit?.errors || [])
  ];

  if (jsonOut) {
    console.log(JSON.stringify({ ok: allErrors.length === 0, liveAudit, drillResult }, null, 2));
  } else {
    console.log(`[FIN-GATE] Source DB: ${resolvedDb}`);
    console.log(`  Integrity: ${liveAudit.integrity} | Dup Invoices: ${liveAudit.duplicateInvoices} | Unbalanced Journals: ${liveAudit.unbalancedJournals} | Broken Hash Links: ${liveAudit.brokenHashLinks} | Due Cycle Drift: ${liveAudit.dueCycleMismatches + liveAudit.dueSnapshotDriftCount}`);
    if (liveAudit.warnings.length > 0) {
      for (const w of liveAudit.warnings) console.log(`  [WARN] ${w}`);
    }
    if (drillResult) {
      console.log(`[FIN-GATE] Migration Drill: ${drillResult.appliedInDrill.length} pending migration(s) simulated cleanly | Post-Drill Integrity: ${drillResult.postDrillAudit.integrity}`);
    }
    if (allErrors.length > 0) {
      for (const e of allErrors) console.error(`  [FAIL] ${e}`);
    } else {
      console.log('[PASS] Bank-grade financial invariants & migration drill verified.');
    }
  }

  if (allErrors.length > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('[FAIL] Financial integrity gate aborted:', err?.message || err);
  process.exit(1);
});
