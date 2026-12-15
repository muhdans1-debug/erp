import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));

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

const { createClient } = await loadLibsqlClient();

const args = process.argv.slice(2);
const getArg = (f, fallback = null) => {
  const i = args.indexOf(f);
  return i !== -1 && i + 1 < args.length ? args[i + 1] : fallback;
};
const skipScaleBench = args.includes('--skip-scale');

const repoRoot = process.cwd();
const dbPathArg = getArg('--db', path.join(repoRoot, 'pos-mvp', 'local.db'));
const indexSqlPath = getArg('--index-sql', path.join(repoRoot, 'pos-mvp', 'migrations', 'banking', '002_performance_indexes.sql'));
const dueEngineSqlPath = path.join(path.dirname(indexSqlPath), '003_khata_due_date_engine.sql');

function toSqliteUrl(p) {
  return `file:${path.resolve(p).replace(/\\/g, '/')}`;
}

function splitSqlStatements(sqlRaw) {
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
  return statements;
}

async function explainQueryPlan(client, sql, queryArgs = []) {
  const res = await client.execute({ sql: `EXPLAIN QUERY PLAN ${sql}`, args: queryArgs });
  return (res.rows || []).map((r) => String(r.detail || Object.values(r).join(' ')));
}

async function auditRealClonePlans(sourceDbPath) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'askar-qplan-'));
  const cloneDbPath = path.join(tmpDir, 'qplan.db');
  fs.copyFileSync(sourceDbPath, cloneDbPath);
  for (const suffix of ['-wal', '-shm']) {
    if (fs.existsSync(`${sourceDbPath}${suffix}`)) {
      fs.copyFileSync(`${sourceDbPath}${suffix}`, `${cloneDbPath}${suffix}`);
    }
  }

  const client = createClient({ url: toSqliteUrl(cloneDbPath) });
  try {
    await client.execute('PRAGMA wal_checkpoint(TRUNCATE)').catch(() => {});
    if (fs.existsSync(indexSqlPath)) {
      const statements = splitSqlStatements(fs.readFileSync(indexSqlPath, 'utf8'));
      for (const stmt of statements) {
        await client.execute(stmt);
      }
    }
    if (fs.existsSync(dueEngineSqlPath)) {
      const dueStatements = splitSqlStatements(fs.readFileSync(dueEngineSqlPath, 'utf8'));
      for (const stmt of dueStatements) {
        await client.execute(stmt);
      }
    }

    const probes = [
      {
        name: 'Sale invoice lookup (NOCASE)',
        sql: `SELECT * FROM Sale WHERE invoiceNo = ? COLLATE NOCASE LIMIT 1`,
        args: ['INV-T1-000001'],
        forbidScanOn: ['Sale']
      },
      {
        name: 'Sale date-range report (multi-index sargable)',
        sql: `SELECT id, total, vatTotal, paymentType, createdAt FROM Sale WHERE ((createdAt BETWEEN ? AND ?) OR (datetime(createdAt) BETWEEN datetime(?) AND datetime(?))) AND (status IS NULL OR status NOT IN ('VOIDED','CANCELLED'))`,
        args: ['2026-12-01T00:00:00.000+03:00', '2026-12-31T23:59:59.999+03:00', '2026-12-01T00:00:00.000+03:00', '2026-12-31T23:59:59.999+03:00'],
        forbidScanOn: ['Sale']
      },
      {
        name: 'Sale by shiftId (Z-report)',
        sql: `SELECT total, paymentType, status FROM Sale WHERE shiftId = ? AND (status IS NULL OR status NOT IN ('VOIDED','CANCELLED'))`,
        args: ['shift_1'],
        forbidScanOn: ['Sale']
      },
      {
        name: 'KhataLedger customer statement',
        sql: `SELECT * FROM KhataLedger WHERE customerId = ? ORDER BY timestamp DESC LIMIT 50`,
        args: ['cust_1'],
        forbidScanOn: ['KhataLedger']
      },
      {
        name: 'KhataLedger period aggregation',
        sql: `SELECT amount, type FROM KhataLedger WHERE ((timestamp BETWEEN ? AND ?) OR (datetime(timestamp) BETWEEN datetime(?) AND datetime(?)))`,
        args: ['2026-12-01T00:00:00.000+03:00', '2026-12-31T23:59:59.999+03:00', '2026-12-01T00:00:00.000+03:00', '2026-12-31T23:59:59.999+03:00'],
        forbidScanOn: ['KhataLedger']
      },
      {
        name: 'Expense filtered list',
        sql: `SELECT * FROM Expense WHERE type = ? ORDER BY createdAt DESC LIMIT 100`,
        args: ['BUSINESS'],
        forbidScanOn: ['Expense']
      },
      {
        name: 'Refund history ordered by createdAt DESC',
        sql: `SELECT * FROM Refund ORDER BY createdAt DESC LIMIT 200`,
        args: [],
        forbidScanOn: ['Refund']
      },
      {
        name: 'Shift recent ordered list',
        sql: `SELECT * FROM Shift ORDER BY openedAt DESC LIMIT 100`,
        args: [],
        forbidScanOn: ['Shift']
      },
      {
        name: 'Product barcode lookup',
        sql: `SELECT id, name, sellingPrice FROM Product WHERE barcode = ? LIMIT 1`,
        args: ['6281007040011'],
        forbidScanOn: ['Product']
      },
      {
        name: 'KhataBillingCycle collection sweep (status + dueDate)',
        sql: `SELECT id, customerId, remainingFils, dueDate, graceUntil FROM KhataBillingCycle WHERE status = ? AND dueDate <= ?`,
        args: ['DUE_TODAY', '2026-12-28'],
        forbidScanOn: ['KhataBillingCycle']
      },
      {
        name: 'KhataBillingCycle customer FIFO order',
        sql: `SELECT id, remainingFils, periodStart FROM KhataBillingCycle WHERE customerId = ? AND status = ? ORDER BY periodStart ASC`,
        args: ['cust_1', 'OPEN_CURRENT'],
        forbidScanOn: ['KhataBillingCycle']
      },
      {
        name: 'KhataPromiseToPay active lookup',
        sql: `SELECT id, promisedUntil FROM KhataPromiseToPay WHERE customerId = ? AND status = ? ORDER BY promisedUntil DESC LIMIT 1`,
        args: ['cust_1', 'ACTIVE'],
        forbidScanOn: ['KhataPromiseToPay']
      },
      {
        name: 'KhataRiskSnapshot tier queue sort',
        sql: `SELECT customerId, overdueFils FROM KhataRiskSnapshot WHERE enforcementLevel = ? ORDER BY overdueFils DESC LIMIT 50`,
        args: ['SOFT_HOLD'],
        forbidScanOn: ['KhataRiskSnapshot']
      }
    ];

    const failures = [];
    for (const p of probes) {
      const details = await explainQueryPlan(client, p.sql, p.args);
      const joined = details.join(' | ');
      const badTable = p.forbidScanOn.find((tbl) => new RegExp(`\\bSCAN\\s+(?:TABLE\\s+)?${tbl}(?!\\s+USING\\s+(?:COVERING\\s+)?INDEX)\\b`, 'i').test(joined));
      if (badTable) {
        failures.push(`${p.name}: full table SCAN on ${badTable} (${joined})`);
      } else {
        console.log(`[PLAN-OK] ${p.name}: ${joined}`);
      }
    }

    if (failures.length > 0) {
      throw new Error(`Query plan regressions:\n  - ${failures.join('\n  - ')}`);
    }
  } finally {
    try { await Promise.resolve(client.close?.()); } catch {}
    await new Promise((r) => setTimeout(r, 50));
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
  }
}

async function run50kScaleBenchmark() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'askar-scale50k-'));
  const benchDb = path.join(tmpDir, 'scale50k.db');
  const client = createClient({ url: toSqliteUrl(benchDb) });

  try {
    await client.execute('PRAGMA journal_mode = WAL;');
    await client.execute('PRAGMA synchronous = NORMAL;');
    await client.executeMultiple(`
      CREATE TABLE Sale (
        id TEXT PRIMARY KEY,
        invoiceNo TEXT,
        shiftId TEXT,
        status TEXT DEFAULT 'COMPLETED',
        paymentType TEXT DEFAULT 'CASH',
        total REAL,
        vatTotal REAL,
        createdAt TEXT
      );
      CREATE TABLE KhataLedger (
        id TEXT PRIMARY KEY,
        customerId TEXT,
        amount REAL,
        type TEXT,
        timestamp TEXT
      );
      CREATE TABLE Expense (
        id TEXT PRIMARY KEY,
        type TEXT,
        amount REAL,
        vatPaid REAL,
        createdAt TEXT
      );
      CREATE INDEX idx_sale_inv ON Sale(invoiceNo COLLATE NOCASE);
      CREATE INDEX idx_sale_created ON Sale(createdAt);
      CREATE INDEX idx_sale_created_dt ON Sale(datetime(createdAt));
      CREATE INDEX idx_khata_cust_ts ON KhataLedger(customerId, timestamp DESC);
      CREATE INDEX idx_exp_type_created ON Expense(type, createdAt DESC);
    `);

    const tx = await client.transaction('write');
    try {
      for (let i = 0; i < 50000; i++) {
        const day = String((i % 28) + 1).padStart(2, '0');
        const month = String(((i >> 8) % 12) + 1).padStart(2, '0');
        const ts = `2026-${month}-${day}T12:00:00.000+03:00`;
        await tx.execute({
          sql: `INSERT INTO Sale VALUES (?, ?, ?, 'COMPLETED', 'CASH', 4.500, 0.409, ?)`,
          args: [`s_${i}`, `INV-T1-${String(i).padStart(6, '0')}`, `sh_${i % 200}`, ts]
        });
        await tx.execute({
          sql: `INSERT INTO KhataLedger VALUES (?, ?, 2.500, 'CHARGE', ?)`,
          args: [`k_${i}`, `c_${i % 500}`, ts]
        });
        if (i < 10000) {
          await tx.execute({
            sql: `INSERT INTO Expense VALUES (?, 'BUSINESS', 10.000, 0.909, ?)`,
            args: [`e_${i}`, ts]
          });
        }
      }
      await tx.commit();
    } catch (e) {
      try { await tx.rollback(); } catch {}
      throw e;
    }
    await client.execute('ANALYZE;');

    const benchChecks = [
      {
        label: '50k Sale Invoice Lookup',
        maxMs: 25,
        sql: `SELECT * FROM Sale WHERE invoiceNo = ? COLLATE NOCASE LIMIT 1`,
        args: ['INV-T1-042123']
      },
      {
        label: '50k Monthly Sales Report (~4.1k rows slice)',
        maxMs: 40,
        sql: `SELECT COUNT(*) AS cnt, COALESCE(SUM(total),0) AS tot FROM Sale WHERE ((createdAt BETWEEN ? AND ?) OR (datetime(createdAt) BETWEEN datetime(?) AND datetime(?))) AND status != 'VOIDED'`,
        args: ['2026-12-01T00:00:00.000+03:00', '2026-12-31T23:59:59.999+03:00', '2026-12-01T00:00:00.000+03:00', '2026-12-31T23:59:59.999+03:00']
      },
      {
        label: '50k Khata Statement (100 rows per customer)',
        maxMs: 20,
        sql: `SELECT * FROM KhataLedger WHERE customerId = ? ORDER BY timestamp DESC LIMIT 50`,
        args: ['c_42']
      },
      {
        label: '10k Expense Type List',
        maxMs: 20,
        sql: `SELECT * FROM Expense WHERE type = 'BUSINESS' ORDER BY createdAt DESC LIMIT 100`,
        args: []
      }
    ];

    for (const b of benchChecks) {
      const t0 = performance.now();
      await client.execute({ sql: b.sql, args: b.args });
      const elapsed = performance.now() - t0;
      console.log(`[SCALE-50K] ${b.label}: ${elapsed.toFixed(2)} ms (SLA <= ${b.maxMs} ms)`);
      if (elapsed > b.maxMs) {
        throw new Error(`${b.label} took ${elapsed.toFixed(2)}ms (exceeded SLA ${b.maxMs}ms)`);
      }
    }
  } finally {
    try { await Promise.resolve(client.close?.()); } catch {}
    await new Promise((r) => setTimeout(r, 50));
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
  }
}

async function main() {
  const resolvedDb = path.resolve(dbPathArg);
  if (!fs.existsSync(resolvedDb)) {
    throw new Error(`DB not found: ${resolvedDb}`);
  }
  await auditRealClonePlans(resolvedDb);
  if (!skipScaleBench) {
    await run50kScaleBenchmark();
  }
  console.log('[PASS] EXPLAIN QUERY PLAN & 50k-row read SLA verified cleanly.');
}

main().catch((err) => {
  console.error('[FAIL] Query plan audit:', err?.message || err);
  process.exit(1);
});
