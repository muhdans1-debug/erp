import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@libsql/client';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { KhataService } from '../modules/khata/index.js';
import { SalesService } from '../modules/sales/index.js';
import { InventoryService } from '../modules/inventory/index.js';
import { ScaleService, EscposService, NfcService } from '../modules/hardware/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const posRoot = path.resolve(__dirname, '..');
const backupsDir = path.join(posRoot, 'backups');
if (!fs.existsSync(backupsDir)) fs.mkdirSync(backupsDir, { recursive: true });
const testDbPath = path.join(backupsDir, `test_modular_temp_${Date.now()}.db`);
const prodDbPath = process.env.TEST_SOURCE_DB || path.join(posRoot, 'local.db');

let client = null;

describe('Modular Monolith Core Regression Test Suite', () => {
  before(async () => {
    // Clone production schema and static catalog into temporary test db
    if (fs.existsSync(testDbPath)) {
      try { fs.unlinkSync(testDbPath); } catch {}
    }
    fs.copyFileSync(prodDbPath, testDbPath);
    client = createClient({ url: `file:${testDbPath}` });
    await client.execute('PRAGMA busy_timeout = 5000;');
  });

  after(() => {
    if (fs.existsSync(testDbPath)) {
      try { fs.unlinkSync(testDbPath); } catch {}
    }
  });

  test('1. Cash Checkout reduces product inventory atomically', async () => {
    const testBarcode = `TEST_CASH_${Date.now()}`;
    const initialStock = 25;
    const qtyToBuy = 3;
    const nowIso = new Date().toISOString();

    // Seed test product
    await client.execute({
      sql: `INSERT INTO Product (id, barcode, name, sellingPrice, purchasePrice, stockQuantity, category, tenantId)
            VALUES (?, ?, 'Test Cash Grocery Item', 0.500, 0.300, ?, 'GROCERY', 'tenant_askar_01')`,
      args: [testBarcode, testBarcode, initialStock]
    });

    const saleId = `sale_test_cash_${Date.now()}`;
    const invoiceNo = `INV-T1-999${Date.now().toString().slice(-3)}`;
    const total = 1.500;
    const subtotal = 1.364;
    const vat = 0.136;

    // Execute atomic sale & stock decrement
    await client.batch([
      {
        sql: `INSERT INTO Sale (id, invoiceNo, invoiceSeq, subtotal, total, totalAmount, totalVat, vatTotal, paymentType, status, syncStatus, tenantId, terminalId, storeId, createdAt)
              VALUES (?, ?, 9991, ?, ?, ?, ?, ?, 'CASH', 'COMPLETED', 'PENDING', 'tenant_askar_01', 'T1', 'store_askar_01', ?)`,
        args: [saleId, invoiceNo, subtotal, total, total, vat, vat, nowIso]
      },
      {
        sql: `INSERT INTO SaleItem (id, saleId, productId, quantity, priceAtSale, costAtSale, total_price, tenantId)
              VALUES (?, ?, ?, ?, 0.500, 0.300, ?, 'tenant_askar_01')`,
        args: [`item_${saleId}`, saleId, testBarcode, qtyToBuy, total]
      },
      {
        sql: `UPDATE Product SET stockQuantity = stockQuantity - ? WHERE id = ?`,
        args: [qtyToBuy, testBarcode]
      }
    ], 'write');

    // Verify stock
    const prodRes = await client.execute({ sql: `SELECT stockQuantity FROM Product WHERE id = ?`, args: [testBarcode] });
    assert.equal(Number(prodRes.rows[0].stockQuantity), initialStock - qtyToBuy);

    // Verify sale
    const saleRes = await client.execute({ sql: `SELECT status, total FROM Sale WHERE id = ?`, args: [saleId] });
    assert.equal(saleRes.rows[0].status, 'COMPLETED');
    assert.equal(Number(saleRes.rows[0].total), total);
  });

  test('2. Khata Credit Sale increases customer debt and records ledger entry', async () => {
    const custId = `cust_test_${Date.now()}`;
    const initialBal = 10.000;
    const chargeAmt = 2.400;
    const invoiceNo = `INV-T1-999${Date.now().toString().slice(-3)}`;
    const saleId = `sale_khata_${Date.now()}`;
    const nowIso = new Date().toISOString();

    // Seed customer
    await client.execute({
      sql: `INSERT INTO Customer (id, name, phone, balance, credit_limit, is_active, tenantId)
            VALUES (?, 'Test Credit Customer', '+97339000000', ?, 50.000, 1, 'tenant_test')`,
      args: [custId, initialBal]
    });

    // Execute Khata credit sale
    const ledgerId = `tx_inv_${invoiceNo}`;
    await client.batch([
      {
        sql: `INSERT INTO Sale (id, invoiceNo, customerId, subtotal, total, totalAmount, totalVat, vatTotal, paymentType, status, syncStatus, tenantId, createdAt)
              VALUES (?, ?, ?, 2.182, ?, ?, 0.218, 0.218, 'CREDIT', 'COMPLETED', 'PENDING', 'tenant_test', ?)`,
        args: [saleId, invoiceNo, custId, chargeAmt, chargeAmt, nowIso]
      },
      {
        sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, running_balance, syncStatus, tenantId, sale_id, subledger_type, timestamp, created_at)
              VALUES (?, ?, ?, 'CHARGE', ?, ?, 'PENDING', 'tenant_test', ?, 'PERSONAL', ?, ?)`,
        args: [ledgerId, custId, chargeAmt, invoiceNo, initialBal + chargeAmt, saleId, nowIso, nowIso]
      },
      {
        sql: `UPDATE Customer SET balance = balance + ? WHERE id = ?`,
        args: [chargeAmt, custId]
      }
    ], 'write');

    // Verify Customer balance
    const custRes = await client.execute({ sql: `SELECT balance FROM Customer WHERE id = ?`, args: [custId] });
    assert.equal(Number(custRes.rows[0].balance), initialBal + chargeAmt);

    // Verify Ledger row
    const ledgerRes = await client.execute({ sql: `SELECT amount, type, reference FROM KhataLedger WHERE id = ?`, args: [ledgerId] });
    assert.equal(Number(ledgerRes.rows[0].amount), chargeAmt);
    assert.equal(ledgerRes.rows[0].type, 'CHARGE');
    assert.equal(ledgerRes.rows[0].reference, invoiceNo);
  });

  test('3. Void Sale rolls back customer debt and restocks inventory atomically', async () => {
    const custId = `cust_void_test_${Date.now()}`;
    const barcode = `prod_void_${Date.now()}`;
    const saleId = `sale_to_void_${Date.now()}`;
    const invoiceNo = `INV-T1-VOID-${Date.now().toString().slice(-4)}`;
    const saleTotal = 3.500;
    const qty = 2;
    const nowIso = new Date().toISOString();

    // Seed product & customer
    await client.execute({
      sql: `INSERT INTO Product (id, barcode, name, sellingPrice, purchasePrice, stockQuantity, tenantId)
            VALUES (?, ?, 'Void Test Product', 1.750, 1.200, 20, 'tenant_test')`,
      args: [barcode, barcode]
    });
    await client.execute({
      sql: `INSERT INTO Customer (id, name, balance, tenantId)
            VALUES (?, 'Void Customer Test', 10.000, 'tenant_test')`,
      args: [custId]
    });

    // Make sale
    await client.batch([
      {
        sql: `INSERT INTO Sale (id, invoiceNo, customerId, subtotal, total, totalAmount, totalVat, vatTotal, paymentType, status, syncStatus, tenantId, createdAt)
              VALUES (?, ?, ?, 3.182, ?, ?, 0.318, 0.318, 'CREDIT', 'COMPLETED', 'PENDING', 'tenant_test', ?)`,
        args: [saleId, invoiceNo, custId, saleTotal, saleTotal, nowIso]
      },
      {
        sql: `INSERT INTO SaleItem (id, saleId, productId, quantity, priceAtSale, costAtSale, total_price, tenantId)
              VALUES (?, ?, ?, ?, 1.750, 1.200, ?, 'tenant_test')`,
        args: [`item_${saleId}`, saleId, barcode, qty, saleTotal]
      },
      {
        sql: `UPDATE Product SET stockQuantity = stockQuantity - ? WHERE id = ?`,
        args: [qty, barcode]
      },
      {
        sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, running_balance, tenantId, sale_id, subledger_type, timestamp, created_at)
              VALUES (?, ?, ?, 'CHARGE', ?, 13.500, 'tenant_test', ?, 'PERSONAL', ?, ?)`,
        args: [`tx_${saleId}`, custId, saleTotal, invoiceNo, saleId, nowIso, nowIso]
      },
      {
        sql: `UPDATE Customer SET balance = balance + ? WHERE id = ?`,
        args: [saleTotal, custId]
      }
    ], 'write');

    // Confirm state before void
    let custBefore = (await client.execute({ sql: `SELECT balance FROM Customer WHERE id = ?`, args: [custId] })).rows[0];
    let prodBefore = (await client.execute({ sql: `SELECT stockQuantity FROM Product WHERE id = ?`, args: [barcode] })).rows[0];
    assert.equal(Number(custBefore.balance), 13.500);
    assert.equal(Number(prodBefore.stockQuantity), 18);

    // EXECUTE VOID
    const revId = `tx_void_${Date.now()}`;
    await client.batch([
      {
        sql: `UPDATE Sale SET status = 'VOIDED' WHERE id = ?`,
        args: [saleId]
      },
      {
        sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, running_balance, tenantId, sale_id, subledger_type, timestamp, created_at)
              VALUES (?, ?, ?, 'VOID_REVERSAL', ?, 10.000, 'tenant_test', ?, 'PERSONAL', datetime('now'), datetime('now'))`,
        args: [revId, custId, -saleTotal, `VOID-${invoiceNo}`, saleId]
      },
      {
        sql: `UPDATE Customer SET balance = MAX(0, balance - ?) WHERE id = ?`,
        args: [saleTotal, custId]
      },
      {
        sql: `UPDATE Product SET stockQuantity = stockQuantity + ? WHERE id = ?`,
        args: [qty, barcode]
      }
    ], 'write');

    // Confirm state after void
    let saleAfter = (await client.execute({ sql: `SELECT status FROM Sale WHERE id = ?`, args: [saleId] })).rows[0];
    let custAfter = (await client.execute({ sql: `SELECT balance FROM Customer WHERE id = ?`, args: [custId] })).rows[0];
    let prodAfter = (await client.execute({ sql: `SELECT stockQuantity FROM Product WHERE id = ?`, args: [barcode] })).rows[0];

    assert.equal(saleAfter.status, 'VOIDED');
    assert.equal(Number(custAfter.balance), 10.000);
    assert.equal(Number(prodAfter.stockQuantity), 20);
  });

  test('4. Mess Group Proportional Split creates individual debt allocations without drift', async () => {
    const messId = `mess_${Date.now()}`;
    const m1 = `member_1_${Date.now()}`;
    const m2 = `member_2_${Date.now()}`;
    const m3 = `member_3_${Date.now()}`;
    const totalPurchase = 3.000;
    const splitPerMember = 1.000;
    const nowIso = new Date().toISOString();

    // Seed MessGroup & Members
    await client.execute({
      sql: `INSERT INTO MessGroup (id, group_name, tenantId) VALUES (?, 'Test Falcon Flat', 'tenant_test')`,
      args: [messId]
    });
    for (const m of [m1, m2, m3]) {
      await client.execute({
        sql: `INSERT INTO Customer (id, name, balance, mess_id, tenantId) VALUES (?, 'Member', 0.000, ?, 'tenant_test')`,
        args: [m, messId]
      });
      await client.execute({
        sql: `INSERT INTO MessMember (id, mess_id, customer_id, is_active, tenantId) VALUES (?, ?, ?, 1, 'tenant_test')`,
        args: [`mm_${m}`, messId, m]
      });
    }

    // Split purchase across 3 members
    const invoiceNo = `INV-MESS-${Date.now().toString().slice(-4)}`;
    const batch = [];
    for (const m of [m1, m2, m3]) {
      batch.push({
        sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, mess_id, subledger_type, tenantId, timestamp, created_at)
              VALUES (?, ?, ?, 'CHARGE', ?, ?, 'MESS_SHARE', 'tenant_test', ?, ?)`,
        args: [`tx_mess_${invoiceNo}_${m}`, m, splitPerMember, `Mess Split: ${invoiceNo}`, messId, nowIso, nowIso]
      });
      batch.push({
        sql: `UPDATE Customer SET balance = balance + ? WHERE id = ?`,
        args: [splitPerMember, m]
      });
    }
    await client.batch(batch, 'write');

    // Verify all 3 members have exactly 1.000 BHD debt
    for (const m of [m1, m2, m3]) {
      const c = (await client.execute({ sql: `SELECT balance FROM Customer WHERE id = ?`, args: [m] })).rows[0];
      assert.equal(Number(c.balance), 1.000);
    }

    // Verify sum across members equals 3.000 BHD
    const totalDebt = (await client.execute({
      sql: `SELECT ROUND(SUM(amount), 3) as s FROM KhataLedger WHERE mess_id = ?`,
      args: [messId]
    })).rows[0];
    assert.equal(Number(totalDebt.s), totalPurchase);
  });

  test('5. Multi-Identifier Lookup resolves by reference, sale_id, or invoiceNo', async () => {
    const saleId = `sale_res_${Date.now()}`;
    const invoiceNo = `INV-T1-LOOKUP-${Date.now().toString().slice(-4)}`;
    const ledgerId = `tx_inv_${invoiceNo}`;
    const custId = `cust_lookup_${Date.now()}`;
    const nowIso = new Date().toISOString();

    await client.execute({
      sql: `INSERT INTO Customer (id, name, balance, tenantId) VALUES (?, 'Lookup Test Cust', 0.000, 'tenant_askar_01')`,
      args: [custId]
    });

    await client.batch([
      {
        sql: `INSERT INTO Sale (id, invoiceNo, customerId, subtotal, total, totalAmount, totalVat, vatTotal, paymentType, status, syncStatus, tenantId, createdAt)
              VALUES (?, ?, ?, 1.091, 1.200, 1.200, 0.109, 0.109, 'CREDIT', 'COMPLETED', 'PENDING', 'tenant_askar_01', ?)`,
        args: [saleId, invoiceNo, custId, nowIso]
      },
      {
        sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, sale_id, tenantId, timestamp, created_at)
              VALUES (?, ?, 1.200, 'CHARGE', ?, ?, 'tenant_askar_01', ?, ?)`,
        args: [ledgerId, custId, invoiceNo, saleId, nowIso, nowIso]
      }
    ], 'write');

    // 1. Resolve by invoiceNo
    const r1 = await client.execute({
      sql: `SELECT id FROM Sale WHERE UPPER(invoiceNo) = UPPER(?) OR id = ? LIMIT 1`,
      args: [invoiceNo, invoiceNo]
    });
    assert.equal(r1.rows[0].id, saleId);

    // 2. Resolve via KhataLedger reference fallback
    const r2 = await client.execute({
      sql: `SELECT sale_id FROM KhataLedger WHERE UPPER(reference) = UPPER(?) OR id = ? LIMIT 1`,
      args: [invoiceNo, invoiceNo]
    });
    assert.equal(r2.rows[0].sale_id, saleId);

    // 3. Resolve via ledger id
    const r3 = await client.execute({
      sql: `SELECT sale_id FROM KhataLedger WHERE id = ? LIMIT 1`,
      args: [ledgerId]
    });
    assert.equal(r3.rows[0].sale_id, saleId);
  });

  test('6. KhataService Domain Service executes charge, payment, and void correctly', async () => {
    const custId = `cust_svc_${Date.now()}`;
    const initialBal = 5.000;
    const chargeAmt = 3.250;
    const payAmt = 1.500;
    const invoiceNo = `INV-T1-SVC-${Date.now().toString().slice(-4)}`;
    const saleId = `sale_svc_${Date.now()}`;

    // 1. Seed customer
    await client.execute({
      sql: `INSERT INTO Customer (id, name, balance, tenantId) VALUES (?, 'Service Test Cust', ?, 'tenant_askar_01')`,
      args: [custId, initialBal]
    });

    // 2. Charge via service
    const chargeRes = await KhataService.chargeCustomer({
      customerId: custId,
      amount: chargeAmt,
      invoiceNo,
      saleId,
      subledgerType: 'PERSONAL',
      tx: client
    });
    assert.equal(chargeRes.success, true);
    assert.equal(chargeRes.newBalance, 8.250);

    // Verify DB state
    const custAfterCharge = (await client.execute({ sql: `SELECT balance FROM Customer WHERE id = ?`, args: [custId] })).rows[0];
    assert.equal(Number(custAfterCharge.balance), 8.250);

    // 3. Record payment via service
    const payRes = await KhataService.recordPayment({
      customerId: custId,
      amount: payAmt,
      paymentMethod: 'CASH',
      reference: `PAY-${invoiceNo}`,
      tx: client
    });
    assert.equal(payRes.success, true);
    assert.equal(payRes.newBalance, 6.750);

    const custAfterPay = (await client.execute({ sql: `SELECT balance FROM Customer WHERE id = ?`, args: [custId] })).rows[0];
    assert.equal(Number(custAfterPay.balance), 6.750);

    // 4. Void charge via service
    const voidRes = await KhataService.voidEntry({
      saleId,
      invoiceNo,
      reason: 'Customer returned items',
      tx: client
    });
    assert.equal(voidRes.success, true);
    assert.equal(voidRes.reversedCount, 1);

    // Balance should have been reduced by chargeAmt (3.250): 6.750 - 3.250 = 3.500
    const custAfterVoid = (await client.execute({ sql: `SELECT balance FROM Customer WHERE id = ?`, args: [custId] })).rows[0];
    assert.equal(Number(custAfterVoid.balance), 3.500);
  });

  test('7. SalesService.createSale executes Cash checkout and inventory decrement', async () => {
    const prodId = `prod_sales_cash_${Date.now()}`;
    const initialStock = 50;
    const buyQty = 5;

    await client.execute({
      sql: `INSERT INTO Product (id, barcode, name, sellingPrice, purchasePrice, stockQuantity, tenantId)
            VALUES (?, ?, 'Cash Grocery', 1.000, 0.700, ?, 'tenant_askar_01')`,
      args: [prodId, prodId, initialStock]
    });

    const saleRes = await SalesService.createSale({
      saleData: {
        paymentType: 'CASH',
        terminalId: 'T1',
        storeId: 'store_askar_01',
        tenantId: 'tenant_askar_01'
      },
      items: [
        { productId: prodId, quantity: buyQty, priceAtSale: 1.000, costAtSale: 0.700 }
      ],
      tx: client
    });

    assert.equal(saleRes.success, true);
    assert.equal(saleRes.total, 5.000);

    // Verify stock in product table was decremented
    const prodCheck = (await client.execute({ sql: `SELECT stockQuantity FROM Product WHERE id = ?`, args: [prodId] })).rows[0];
    assert.equal(Number(prodCheck.stockQuantity), 45);

    // Verify sale in DB
    const saleCheck = (await client.execute({ sql: `SELECT status, total, paymentType FROM Sale WHERE id = ?`, args: [saleRes.saleId] })).rows[0];
    assert.equal(saleCheck.status, 'COMPLETED');
    assert.equal(Number(saleCheck.total), 5.000);
    assert.equal(saleCheck.paymentType, 'CASH');
  });

  test('8. SalesService handles Credit checkout, Khata charge, and atomic Void rollback', async () => {
    const custId = `cust_sales_credit_${Date.now()}`;
    const prodId = `prod_sales_credit_${Date.now()}`;
    const initialStock = 20;
    const initialBal = 15.000;
    const buyQty = 2;
    const unitPrice = 2.500;
    const totalSale = 5.000;

    await client.execute({
      sql: `INSERT INTO Customer (id, name, balance, tenantId) VALUES (?, 'Credit Sales Cust', ?, 'tenant_askar_01')`,
      args: [custId, initialBal]
    });

    await client.execute({
      sql: `INSERT INTO Product (id, barcode, name, sellingPrice, purchasePrice, stockQuantity, tenantId)
            VALUES (?, ?, 'Credit Item', ?, 1.500, ?, 'tenant_askar_01')`,
      args: [prodId, prodId, unitPrice, initialStock]
    });

    // 1. Execute Credit Checkout
    const saleRes = await SalesService.createSale({
      saleData: {
        paymentType: 'CREDIT',
        customerId: custId,
        terminalId: 'T1',
        storeId: 'store_askar_01',
        tenantId: 'tenant_askar_01'
      },
      items: [
        { productId: prodId, quantity: buyQty, priceAtSale: unitPrice, costAtSale: 1.500 }
      ],
      tx: client
    });

    assert.equal(saleRes.success, true);
    assert.equal(saleRes.total, totalSale);

    // Verify customer balance increased: 15.000 + 5.000 = 20.000
    const custCheck1 = (await client.execute({ sql: `SELECT balance FROM Customer WHERE id = ?`, args: [custId] })).rows[0];
    assert.equal(Number(custCheck1.balance), 20.000);

    // Verify stock decremented: 20 - 2 = 18
    const prodCheck1 = (await client.execute({ sql: `SELECT stockQuantity FROM Product WHERE id = ?`, args: [prodId] })).rows[0];
    assert.equal(Number(prodCheck1.stockQuantity), 18);

    // 2. Execute Void Sale
    const voidRes = await SalesService.voidSale({
      saleId: saleRes.saleId,
      invoiceNo: saleRes.invoiceNo,
      reason: 'Voided in test',
      tx: client
    });

    assert.equal(voidRes.success, true);
    assert.equal(voidRes.reversedKhata, true);

    // Verify customer balance rolled back: 20.000 - 5.000 = 15.000
    const custCheck2 = (await client.execute({ sql: `SELECT balance FROM Customer WHERE id = ?`, args: [custId] })).rows[0];
    assert.equal(Number(custCheck2.balance), 15.000);

    // Verify stock restocked: 18 + 2 = 20
    const prodCheck2 = (await client.execute({ sql: `SELECT stockQuantity FROM Product WHERE id = ?`, args: [prodId] })).rows[0];
    assert.equal(Number(prodCheck2.stockQuantity), 20);

    // Verify Sale record is marked VOIDED
    const saleCheck2 = (await client.execute({ sql: `SELECT status FROM Sale WHERE id = ?`, args: [saleRes.saleId] })).rows[0];
    assert.equal(saleCheck2.status, 'VOIDED');
  });

  test('9. InventoryService handles stock deduction, restocking, and absolute stocktake', async () => {
    const prodId = `prod_inv_${Date.now()}`;
    const initialStock = 30;

    await client.execute({
      sql: `INSERT INTO Product (id, barcode, name, sellingPrice, purchasePrice, stockQuantity, tenantId)
            VALUES (?, ?, 'Inventory Test Prod', 2.000, 1.200, ?, 'tenant_askar_01')`,
      args: [prodId, prodId, initialStock]
    });

    // 1. Deduct 7 items
    await InventoryService.deductStock([{ productId: prodId, quantity: 7 }], client);
    let check = (await client.execute({ sql: `SELECT stockQuantity FROM Product WHERE id = ?`, args: [prodId] })).rows[0];
    assert.equal(Number(check.stockQuantity), 23);

    // 2. Restock 3 items
    await InventoryService.restock([{ productId: prodId, quantity: 3 }], client);
    check = (await client.execute({ sql: `SELECT stockQuantity FROM Product WHERE id = ?`, args: [prodId] })).rows[0];
    assert.equal(Number(check.stockQuantity), 26);
  });

  test('10. ScaleService parses Toledo/CAS protocol frames and EscposService generates drawer kicks', () => {
    // 1. Toledo stable frame
    const f1 = ScaleService.parseWeightFrame('ST,GS,+002.450kg\r\n');
    assert.equal(f1.valid, true);
    assert.equal(f1.weight, 2.450);
    assert.equal(f1.stable, true);

    // 2. Toledo unstable frame
    const f2 = ScaleService.parseWeightFrame('US,GS,+000.800kg\r\n');
    assert.equal(f2.valid, true);
    assert.equal(f2.weight, 0.800);
    assert.equal(f2.stable, false);

    // 3. Drawer kick buffer
    const kickBuf = EscposService.getDrawerKickBuffer(2);
    assert.equal(kickBuf[0], 0x1B);
    assert.equal(kickBuf[1], 0x70);
  });

  test('11. NfcService normalizes tags and handles URL QR-code digital passes', () => {
    const u1 = NfcService.normalizeTagUid('04:a1:b2:c3:d4');
    assert.equal(u1, '04:A1:B2:C3:D4');
    assert.equal(NfcService.stripSeparators(u1), '04A1B2C3D4');

    const u2 = NfcService.normalizeTagUid('https://askar.bh/tab/cust_1234?token=abc');
    assert.equal(u2, 'CUST_1234');

    const u3 = NfcService.normalizeTagUid('KHATA:cust_9988');
    assert.equal(u3, 'CUST_9988');
  });
});
