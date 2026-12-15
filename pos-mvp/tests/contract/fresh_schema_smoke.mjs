import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createClient } from '@libsql/client';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const posDir = path.resolve(__dirname, '../..');
const repoRoot = path.resolve(posDir, '..');

const schemaSqlPath = path.join(posDir, 'schema.sql');
const storeSchemaTsPath = path.join(repoRoot, 'askar-control-api', 'src', 'storeSchema.ts');

/**
 * Loads STORE_BOOTSTRAP_STATEMENTS directly from askar-control-api/src/storeSchema.ts
 * without requiring a separate build step or modifying source files.
 */
function loadStoreBootstrapStatements() {
  const rawTs = fs.readFileSync(storeSchemaTsPath, 'utf8');
  const require = createRequire(import.meta.url);
  let jsCode;

  try {
    const tsPath = require.resolve('typescript', { paths: [posDir, repoRoot] });
    const ts = require(tsPath);
    jsCode = ts.transpileModule(rawTs, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true
      }
    }).outputText;
  } catch {
    // Fallback if typescript is not installed in an isolated runner
    const match = rawTs.match(/export const STORE_BOOTSTRAP_STATEMENTS\s*:\s*string\[\]\s*=\s*(\[[\s\S]*?\]);/);
    assert.ok(match, 'Unable to extract STORE_BOOTSTRAP_STATEMENTS from storeSchema.ts');
    return vm.runInNewContext(match[1], {});
  }

  const mod = { exports: {} };
  const mockRequire = (specifier) => {
    if (specifier === '@libsql/client/web') {
      return { createClient: () => ({}) };
    }
    return {};
  };

  vm.runInNewContext(jsCode, {
    module: mod,
    exports: mod.exports,
    require: mockRequire,
    console,
    process
  });

  const statements = mod.exports.STORE_BOOTSTRAP_STATEMENTS;
  assert.ok(Array.isArray(statements) && statements.length > 0, 'STORE_BOOTSTRAP_STATEMENTS must be a non-empty array');
  return statements;
}

const REQUIRED_SCHEMA_CONTRACT = {
  Shift: ['id', 'tenantId', 'storeId', 'terminalId', 'cashierName', 'employeeId', 'openingCash', 'status', 'openedAt', 'closedAt', 'closingCash'],
  KhataLedger: ['id', 'tenantId', 'customerId', 'amount', 'type', 'storeId', 'subledger_type', 'mess_id', 'sale_id', 'notes'],
  Sale: ['id', 'tenantId', 'invoiceNo', 'customerId', 'employeeId', 'shiftId', 'subtotal', 'vatTotal', 'totalVat', 'total', 'totalAmount', 'paymentType', 'status', 'storeId', 'terminalId', 'createdAt'],
  Product: ['id', 'tenantId', 'name', 'purchasePrice', 'unitCost', 'sellingPrice', 'stockQuantity', 'barcode', 'category', 'is_weighed_item', 'vatRate'],
  StockMovement: ['id', 'tenantId', 'storeId', 'productId', 'deltaQty', 'balanceBefore', 'balanceAfter', 'reasonCode', 'refType', 'refId', 'actorId', 'terminalId', 'createdAt'],
  QuickProduct: ['id', 'productId', 'category', 'sortOrder'],
  KhataSettlementClaim: ['id', 'customerId', 'amount', 'reference', 'channel', 'status', 'tenantId'],
  ImportJob: ['id', 'tenantId', 'storeId', 'filename', 'status', 'totalRows', 'insertedRows', 'updatedRows', 'errorRows', 'errorCsv', 'errorsJson', 'createdBy', 'createdAt', 'completedAt']
};

async function getTableColumns(db, tableName) {
  const res = await db.execute(`PRAGMA table_info("${tableName}")`);
  return new Set((res.rows || []).map((r) => String(r.name)));
}

async function assertRequiredColumns(db, label) {
  for (const [table, requiredCols] of Object.entries(REQUIRED_SCHEMA_CONTRACT)) {
    const cols = await getTableColumns(db, table);
    assert.ok(cols.size > 0, `[${label}] Missing required table "${table}"`);
    for (const col of requiredCols) {
      assert.ok(cols.has(col), `[${label}] Table "${table}" is missing required column "${col}"`);
    }
  }
}

async function runSyntheticSmokeQueries(db, label) {
  const nowIso = '2026-12-10T08:00:00.000+03:00';
  const closeIso = '2026-12-10T16:00:00.000+03:00';

  // 1. Seed Employee, Distributor, Product, QuickProduct, Customer, MessGroup
  await db.execute({
    sql: `INSERT INTO Employee (id, tenantId, name, pin_code, role, is_active) VALUES (?, ?, ?, ?, ?, 1)`,
    args: ['emp_smoke_1', 'tenant_smoke', 'Smoke Cashier', '1111', 'CASHIER']
  });
  await db.execute({
    sql: `INSERT INTO Distributor (id, tenantId, name) VALUES (?, ?, ?)`,
    args: ['dist_smoke_1', 'tenant_smoke', 'Smoke Wholesale Co']
  });
  await db.execute({
    sql: `INSERT INTO Product (id, tenantId, name, purchasePrice, unitCost, sellingPrice, stockQuantity, distributorId, barcode, category, is_weighed_item, vatRate)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 10.0)`,
    args: ['prod_smoke_1', 'tenant_smoke', 'Almarai Water 500ml', 0.080, 0.080, 0.100, 25, 'dist_smoke_1', '6281000000011', 'BEVERAGES']
  });
  await db.execute({
    sql: `INSERT INTO QuickProduct (id, productId, category, sortOrder, quickColor) VALUES (?, ?, ?, ?, ?)`,
    args: ['qp_smoke_1', 'prod_smoke_1', 'ESSENTIALS', 1, '#0ea5e9']
  });
  await db.execute({
    sql: `INSERT INTO MessGroup (id, tenantId, group_name) VALUES (?, ?, ?)`,
    args: ['mess_smoke_1', 'tenant_smoke', 'Smoke Camp Mess']
  });
  await db.execute({
    sql: `INSERT INTO Customer (id, tenantId, name, phone, balance, credit_limit, mess_id, is_active)
          VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
    args: ['cust_smoke_1', 'tenant_smoke', 'Smoke Customer', '+97339111222', 0.000, 30.000, 'mess_smoke_1']
  });

  // 2. Shift open & close
  await db.execute({
    sql: `INSERT INTO Shift (id, tenantId, storeId, terminalId, cashierName, employeeId, openingCash, status, openedAt)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'OPEN', ?)`,
    args: ['shift_smoke_1', 'tenant_smoke', 'store_smoke', 'R01', 'Smoke Cashier', 'emp_smoke_1', 50.000, nowIso]
  });
  await db.execute({
    sql: `UPDATE Shift SET status = 'CLOSED', closingCash = ?, closedAt = ?, notes = ? WHERE id = ?`,
    args: [52.200, closeIso, 'Smoke Z close', 'shift_smoke_1']
  });
  const shiftRes = await db.execute({
    sql: `SELECT id, storeId, terminalId, employeeId, status, openingCash, closingCash FROM Shift WHERE id = ?`,
    args: ['shift_smoke_1']
  });
  assert.equal(shiftRes.rows.length, 1, `[${label}] Shift row not found`);
  assert.equal(shiftRes.rows[0].status, 'CLOSED');
  assert.equal(shiftRes.rows[0].employeeId, 'emp_smoke_1');
  assert.equal(shiftRes.rows[0].storeId, 'store_smoke');
  assert.equal(shiftRes.rows[0].terminalId, 'R01');

  // 3. Customer KhataLedger aggregation & KhataSettlementClaim
  await db.execute({
    sql: `INSERT INTO KhataLedger (id, tenantId, storeId, customerId, amount, type, reference, subledger_type, timestamp)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: ['kl_smoke_1', 'tenant_smoke', 'store_smoke', 'cust_smoke_1', 5.250, 'CHARGE', 'Smoke groceries', 'PERSONAL', nowIso]
  });
  await db.execute({
    sql: `INSERT INTO KhataLedger (id, tenantId, storeId, customerId, amount, type, reference, subledger_type, timestamp)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: ['kl_smoke_2', 'tenant_smoke', 'store_smoke', 'cust_smoke_1', -2.000, 'PAYMENT', 'Cash partial payment', 'PERSONAL', nowIso]
  });
  const khataAgg = await db.execute({
    sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) AS netBalance FROM KhataLedger WHERE customerId = ?`,
    args: ['cust_smoke_1']
  });
  assert.equal(Number(khataAgg.rows[0].netBalance), 3.25, `[${label}] Khata balance aggregation mismatch`);

  await db.execute({
    sql: `INSERT INTO KhataSettlementClaim (id, customerId, customerName, amount, reference, channel, status, tenantId)
          VALUES (?, ?, ?, ?, ?, 'FAWRI_PLUS', 'PENDING', ?)`,
    args: ['claim_smoke_1', 'cust_smoke_1', 'Smoke Customer', 2.000, 'FAWRI-SMOKE-01', 'tenant_smoke']
  });
  const claimRes = await db.execute({ sql: `SELECT status, amount FROM KhataSettlementClaim WHERE id = ?`, args: ['claim_smoke_1'] });
  assert.equal(claimRes.rows[0].status, 'PENDING');

  // 4. Sale + SaleItem + Stock update + StockMovement + Product & QuickProduct queries
  await db.execute({
    sql: `INSERT INTO Sale (id, tenantId, invoiceNo, invoiceSeq, customerId, employeeId, shiftId, subtotal, vatTotal, totalVat, total, totalAmount, paymentType, status, storeId, terminalId, createdAt)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'CASH', 'COMPLETED', ?, ?, ?)`,
    args: ['sale_smoke_1', 'tenant_smoke', 'INV-SMOKE-001', 1001, 'cust_smoke_1', 'emp_smoke_1', 'shift_smoke_1', 2.000, 0.200, 0.200, 2.200, 2.200, 'store_smoke', 'R01', nowIso]
  });
  await db.execute({
    sql: `INSERT INTO SaleItem (id, tenantId, saleId, productId, quantity, priceAtSale, costAtSale, vatRateAtSale, vatAmount, total_price)
          VALUES (?, ?, ?, ?, ?, ?, ?, 10.0, ?, ?)`,
    args: ['si_smoke_1', 'tenant_smoke', 'sale_smoke_1', 'prod_smoke_1', 2, 0.100, 0.080, 0.018, 0.200]
  });
  await db.execute({
    sql: `UPDATE Product SET stockQuantity = stockQuantity - 2 WHERE id = ?`,
    args: ['prod_smoke_1']
  });
  await db.execute({
    sql: `INSERT INTO StockMovement (id, tenantId, storeId, productId, deltaQty, balanceBefore, balanceAfter, reasonCode, refType, refId, actorId, terminalId, createdAt)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'SALE', 'SALE', ?, ?, 'R01', ?)`,
    args: ['sm_smoke_1', 'tenant_smoke', 'store_smoke', 'prod_smoke_1', -2, 25, 23, 'sale_smoke_1', 'emp_smoke_1', nowIso]
  });

  const prodSearch = await db.execute({
    sql: `SELECT p.id, p.stockQuantity, qp.category AS quickCategory
          FROM Product p
          JOIN QuickProduct qp ON qp.productId = p.id
          WHERE p.barcode = ?`,
    args: ['6281000000011']
  });
  assert.equal(prodSearch.rows.length, 1, `[${label}] Product + QuickProduct lookup failed`);
  assert.equal(Number(prodSearch.rows[0].stockQuantity), 23, `[${label}] Product stockQuantity update mismatch`);

  const stockAgg = await db.execute({
    sql: `SELECT SUM(deltaQty) AS netDelta FROM StockMovement WHERE productId = ?`,
    args: ['prod_smoke_1']
  });
  assert.equal(Number(stockAgg.rows[0].netDelta), -2, `[${label}] StockMovement delta aggregation mismatch`);

  // 5. ImportJob synthetic insert & select
  await db.execute({
    sql: `INSERT INTO ImportJob (id, tenantId, storeId, filename, status, totalRows, insertedRows, updatedRows, errorRows, createdBy, createdAt, completedAt)
          VALUES (?, ?, ?, ?, 'COMPLETED', ?, ?, ?, ?, ?, ?, ?)`,
    args: ['job_smoke_1', 'tenant_smoke', 'store_smoke', 'smoke.csv', 10, 8, 2, 0, 'emp_smoke_1', nowIso, closeIso]
  });
  const importRes = await db.execute({
    sql: `SELECT id, status, totalRows, insertedRows, updatedRows, errorRows FROM ImportJob WHERE id = ?`,
    args: ['job_smoke_1']
  });
  assert.equal(importRes.rows[0]?.status, 'COMPLETED', `[${label}] ImportJob insert/select failed`);
  assert.equal(Number(importRes.rows[0]?.totalRows), 10);
  assert.equal(Number(importRes.rows[0]?.insertedRows), 8);
  assert.equal(Number(importRes.rows[0]?.updatedRows), 2);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'askar_fresh_schema_'));
const dbAPath = path.join(tmpDir, 'db_a_schema_sql.db');
const dbBPath = path.join(tmpDir, 'db_b_store_schema.db');

const dbA = createClient({ url: pathToFileURL(dbAPath).href });
const dbB = createClient({ url: pathToFileURL(dbBPath).href });

try {
  console.log('🧪 Provisioning ephemeral DB A from pos-mvp/schema.sql...');
  const schemaSql = fs.readFileSync(schemaSqlPath, 'utf8');
  await dbA.executeMultiple(schemaSql);
  await assertRequiredColumns(dbA, 'DB_A:schema.sql');
  await runSyntheticSmokeQueries(dbA, 'DB_A:schema.sql');
  console.log('✅ DB A (pos-mvp/schema.sql) passed all fresh-schema assertions.');

  console.log('🧪 Provisioning ephemeral DB B from askar-control-api/src/storeSchema.ts...');
  const bootstrapStatements = loadStoreBootstrapStatements();
  for (const stmt of bootstrapStatements) {
    await dbB.execute(stmt);
  }
  await assertRequiredColumns(dbB, 'DB_B:storeSchema.ts');
  await runSyntheticSmokeQueries(dbB, 'DB_B:storeSchema.ts');
  console.log('✅ DB B (askar-control-api/src/storeSchema.ts) passed all fresh-schema assertions.');

  console.log('✅ Fresh-Schema Provisioning & Starter Smoke Gate PASSED (0 discrepancies).');
} finally {
  try { dbA.close(); } catch {}
  try { dbB.close(); } catch {}
  await new Promise((r) => setTimeout(r, 100));
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {}
}
