#!/usr/bin/env node
/**
 * Plan 1 (Serverless) -> Plan 2+ (Hybrid Local Edge Box) 1-Click Cloud Hydration Engine.
 * Safely clones a merchant's isolated Turso Cloud database into a local SQLite replica (`local.db`),
 * creates a timestamped safety backup of any existing local DB, and verifies 0-drift count & balance parity.
 *
 * Usage:
 *   node pos-mvp/scripts/hydrate-edge-from-cloud.js [--target=./local.db] [--dry-run]
 */
import { createClient } from '@libsql/client';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function loadEnvDefaults() {
  const candidates = [
    path.resolve(__dirname, '../.env'),
    path.resolve(__dirname, '../../.env'),
    path.resolve(process.cwd(), '.env')
  ];
  for (const envPath of candidates) {
    if (!fs.existsSync(envPath)) continue;
    try {
      const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const idx = line.indexOf('=');
        if (idx === -1) continue;
        const key = line.slice(0, idx).trim();
        let val = line.slice(idx + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        if (!process.env[key]) process.env[key] = val;
      }
    } catch {}
  }
}

function parseArgs(argv) {
  const opts = {
    targetDbPath: path.resolve(__dirname, '../local.db'),
    dryRun: false
  };
  for (const arg of argv) {
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg.startsWith('--target=')) {
      opts.targetDbPath = path.resolve(process.cwd(), arg.slice('--target='.length));
    }
  }
  return opts;
}

const ORDERED_CORE_TABLES = [
  'Distributor',
  'Product',
  'DeletedProduct',
  'MessGroup',
  'Customer',
  'MessMember',
  'DisbandedMessGroup',
  'NfcCard',
  'Employee',
  'ShiftSession',
  'Shift',
  'InvoiceSequence',
  'Sale',
  'SaleItem',
  'Refund',
  'RefundItem',
  'KhataLedger',
  'PurchaseOrder',
  'Expense',
  'WastageLog',
  'ProductPriceHistory',
  'WhatsAppMessageLog',
  'StoreSetting'
];

/**
 * Hydrates a local Edge SQLite database from an isolated Turso Cloud DB and checks balance/count parity.
 */
export async function hydrateEdgeDatabaseFromCloud({
  tursoUrl,
  tursoAuthToken,
  storeId = process.env.STORE_ID || 'unknown_store',
  targetDbPath = path.resolve(__dirname, '../local.db'),
  dryRun = false
}) {
  if (!tursoUrl || !tursoAuthToken) {
    throw new Error('Explicit TURSO_DATABASE_URL and TURSO_AUTH_TOKEN are required (refusing fallback defaults).');
  }

  const httpUrl = String(tursoUrl).trim().replace(/^libsql:\/\//i, 'https://');
  const cloud = createClient({ url: httpUrl, authToken: String(tursoAuthToken).trim() });

  const schemaRes = await cloud.execute(
    `SELECT type, name, sql FROM sqlite_master
     WHERE type IN ('table', 'index', 'view')
       AND name NOT LIKE 'sqlite_%'
       AND name NOT LIKE '_litestream%'
       AND sql IS NOT NULL`
  );

  const items = schemaRes.rows || [];
  const tableItems = items.filter((r) => r.type === 'table');
  const indexItems = items.filter((r) => r.type === 'index');
  const viewItems = items.filter((r) => r.type === 'view');

  const cloudTableNames = tableItems.map((r) => String(r.name));
  const prioritized = [
    ...ORDERED_CORE_TABLES.filter((t) => cloudTableNames.includes(t)),
    ...cloudTableNames.filter((t) => !ORDERED_CORE_TABLES.includes(t))
  ];

  if (dryRun) {
    const counts = {};
    for (const table of prioritized) {
      const cRes = await cloud.execute(`SELECT COUNT(*) AS cnt FROM "${table}"`);
      counts[table] = Number(cRes.rows?.[0]?.cnt || 0);
    }
    return { success: true, dryRun: true, storeId, targetDbPath, tableCount: prioritized.length, counts };
  }

  let backupCreated = null;
  if (fs.existsSync(targetDbPath) && fs.statSync(targetDbPath).size > 0) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    backupCreated = `${targetDbPath}.pre_hydrate_${stamp}.bak`;
    fs.copyFileSync(targetDbPath, backupCreated);
  }

  const local = createClient({ url: `file:${targetDbPath}` });
  await local.execute('PRAGMA journal_mode = WAL;');
  await local.execute('PRAGMA foreign_keys = OFF;');

  // 1. Create exact Cloud tables & views
  for (const row of tableItems) {
    const ddl = String(row.sql).replace(/^CREATE TABLE\s+/i, 'CREATE TABLE IF NOT EXISTS ');
    await local.execute(ddl);
  }
  for (const row of viewItems) {
    const ddl = String(row.sql).replace(/^CREATE VIEW\s+/i, 'CREATE VIEW IF NOT EXISTS ');
    await local.execute(ddl).catch(() => {});
  }

  // 2. Copy all rows in clean batches of 150
  const replicatedCounts = {};
  for (const table of prioritized) {
    const rowsRes = await cloud.execute(`SELECT * FROM "${table}"`);
    const rows = rowsRes.rows || [];
    replicatedCounts[table] = rows.length;
    if (rows.length === 0) continue;

    const cols = Object.keys(rows[0]);
    const colList = cols.map((c) => `"${c}"`).join(', ');
    const placeholders = cols.map(() => '?').join(', ');
    const insertSql = `INSERT OR REPLACE INTO "${table}" (${colList}) VALUES (${placeholders})`;

    for (let i = 0; i < rows.length; i += 150) {
      const slice = rows.slice(i, i + 150);
      await local.batch(
        slice.map((r) => ({ sql: insertSql, args: cols.map((c) => r[c] ?? null) })),
        'write'
      );
    }
  }

  // 3. Apply secondary indexes
  for (const row of indexItems) {
    const ddl = String(row.sql).replace(/^CREATE INDEX\s+/i, 'CREATE INDEX IF NOT EXISTS ').replace(/^CREATE UNIQUE INDEX\s+/i, 'CREATE UNIQUE INDEX IF NOT EXISTS ');
    await local.execute(ddl).catch(() => {});
  }

  // 4. Mark StoreSetting Edge promotion metadata
  const nowIso = new Date().toISOString();
  await local.execute({
    sql: `CREATE TABLE IF NOT EXISTS StoreSetting (key TEXT PRIMARY KEY, value TEXT, updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP)`
  });
  await local.batch(
    [
      {
        sql: `INSERT INTO StoreSetting (key, value, updatedAt) VALUES ('deployment_mode', 'HYBRID_LOCAL_MASTER', CURRENT_TIMESTAMP)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value, updatedAt = CURRENT_TIMESTAMP`,
        args: []
      },
      {
        sql: `INSERT INTO StoreSetting (key, value, updatedAt) VALUES ('hydrated_from_cloud_at', ?, CURRENT_TIMESTAMP)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value, updatedAt = CURRENT_TIMESTAMP`,
        args: [nowIso]
      }
    ],
    'write'
  );

  await local.execute('PRAGMA foreign_keys = ON;');
  await local.execute('PRAGMA wal_checkpoint(TRUNCATE);');

  // 5. Post-Hydration 0-Drift Parity Proof (All Tables COUNT(*) + Khata Balance & Checksum Verification)
  const parityChecks = {};
  let allCountsMatch = true;
  for (const tbl of prioritized) {
    const [cRes, lRes] = await Promise.all([
      cloud.execute(`SELECT COUNT(*) AS cnt FROM "${tbl}"`),
      local.execute(`SELECT COUNT(*) AS cnt FROM "${tbl}"`)
    ]);
    const cloudCount = Number(cRes.rows?.[0]?.cnt || 0);
    const localCount = Number(lRes.rows?.[0]?.cnt || 0);
    const match = cloudCount === localCount;
    if (!match) allCountsMatch = false;
    parityChecks[tbl] = { cloudCount, localCount, match };
  }

  let cloudBalanceBhd = 0;
  let localBalanceBhd = 0;
  let balanceParityMatch = true;
  let customerBalanceChecksumCloud = null;
  let customerBalanceChecksumLocal = null;
  let customerChecksumMatch = true;

  if (prioritized.includes('Customer')) {
    const [cb, lb, cRows, lRows] = await Promise.all([
      cloud.execute(`SELECT ROUND(COALESCE(SUM(balance), 0), 3) AS totalBal FROM Customer`),
      local.execute(`SELECT ROUND(COALESCE(SUM(balance), 0), 3) AS totalBal FROM Customer`),
      cloud.execute(`SELECT id, ROUND(COALESCE(balance, 0), 3) AS bal FROM Customer ORDER BY id ASC`),
      local.execute(`SELECT id, ROUND(COALESCE(balance, 0), 3) AS bal FROM Customer ORDER BY id ASC`)
    ]);
    cloudBalanceBhd = Number(cb.rows?.[0]?.totalBal || 0);
    localBalanceBhd = Number(lb.rows?.[0]?.totalBal || 0);
    balanceParityMatch = Math.abs(cloudBalanceBhd - localBalanceBhd) <= 0.001;

    const hashCustomerRows = (rows) => {
      const h = crypto.createHash('sha256');
      for (const r of rows || []) {
        h.update(`${r.id}:${Number(r.bal || 0).toFixed(3)}\n`);
      }
      return h.digest('hex');
    };
    customerBalanceChecksumCloud = hashCustomerRows(cRows.rows);
    customerBalanceChecksumLocal = hashCustomerRows(lRows.rows);
    customerChecksumMatch = customerBalanceChecksumCloud === customerBalanceChecksumLocal;
  }

  let ledgerSumCloud = 0;
  let ledgerSumLocal = 0;
  let ledgerChecksumCloud = null;
  let ledgerChecksumLocal = null;
  let ledgerParityMatch = true;

  if (prioritized.includes('KhataLedger')) {
    const [cs, ls, cLedger, lLedger] = await Promise.all([
      cloud.execute(`SELECT ROUND(COALESCE(SUM(amount), 0), 3) AS totalAmt FROM KhataLedger`),
      local.execute(`SELECT ROUND(COALESCE(SUM(amount), 0), 3) AS totalAmt FROM KhataLedger`),
      cloud.execute(`SELECT id, customerId, ROUND(COALESCE(amount, 0), 3) AS amt, COALESCE(type, '') AS txType FROM KhataLedger ORDER BY id ASC`),
      local.execute(`SELECT id, customerId, ROUND(COALESCE(amount, 0), 3) AS amt, COALESCE(type, '') AS txType FROM KhataLedger ORDER BY id ASC`)
    ]);
    ledgerSumCloud = Number(cs.rows?.[0]?.totalAmt || 0);
    ledgerSumLocal = Number(ls.rows?.[0]?.totalAmt || 0);

    const hashLedgerRows = (rows) => {
      const h = crypto.createHash('sha256');
      for (const r of rows || []) {
        h.update(`${r.id}|${r.customerId}|${r.txType}|${Number(r.amt || 0).toFixed(3)}\n`);
      }
      return h.digest('hex');
    };
    ledgerChecksumCloud = hashLedgerRows(cLedger.rows);
    ledgerChecksumLocal = hashLedgerRows(lLedger.rows);
    ledgerParityMatch =
      Math.abs(ledgerSumCloud - ledgerSumLocal) <= 0.001 &&
      ledgerChecksumCloud === ledgerChecksumLocal;
  }

  const zeroDriftVerified = allCountsMatch && balanceParityMatch && customerChecksumMatch && ledgerParityMatch;

  return {
    success: zeroDriftVerified,
    zeroDriftVerified,
    dryRun: false,
    storeId,
    targetDbPath,
    backupCreated,
    hydratedAt: nowIso,
    tableCount: prioritized.length,
    replicatedCounts,
    parityChecks,
    balanceParity: { cloudBalanceBhd, localBalanceBhd, match: balanceParityMatch },
    khataChecksumParity: {
      customerBalanceChecksumCloud,
      customerBalanceChecksumLocal,
      customerChecksumMatch,
      ledgerSumCloud,
      ledgerSumLocal,
      ledgerChecksumCloud,
      ledgerChecksumLocal,
      ledgerParityMatch
    }
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  loadEnvDefaults();
  const opts = parseArgs(process.argv.slice(2));
  hydrateEdgeDatabaseFromCloud({
    tursoUrl: process.env.TURSO_DATABASE_URL || '',
    tursoAuthToken: process.env.TURSO_AUTH_TOKEN || '',
    storeId: process.env.STORE_ID || '',
    targetDbPath: opts.targetDbPath,
    dryRun: opts.dryRun
  })
    .then((summary) => {
      console.log(JSON.stringify(summary, null, 2));
      process.exit(summary.success ? 0 : 2);
    })
    .catch((err) => {
      console.error('❌ Cloud-to-Edge hydration failed:', err?.message || err);
      process.exit(1);
    });
}
