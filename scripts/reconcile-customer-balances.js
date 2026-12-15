// ====================================================================
// ASKAR SUPERMARKET ERP - CUSTOMER BALANCE RECONCILIATION & TEST CLEANUP
// Robust Batch Execution to prevent Turso Cloud Socket Drops
// ====================================================================

import { client as localClient, tursoCloudClient as cloudClient } from '../pos-mvp/db.js';

async function runCleanup() {
  console.log('🚀 Starting customer balance reconciliation with batching...');

  // Specific Test Ledger Entry IDs to Purge across customers
  const specificLedgerIdsToDelete = [
    // Ajay Lal fake migration entries (9.999 BHD total)
    'OB-MESS-mwn2wl3j-3qhif-1',
    'OB-MESS-mwn2x0v1-9at6v-1',
    'OB-MESS-mwn2xhx4-5s1ee-1',

    // Ashraf fake entries & test payments
    '7a38f70c-43fd-4e3c-9ba3-86b66a785372', // KH-228232 (-0.2 BHD)
    'd163b6b0-d477-4074-bf38-b28452f0452a', // TEST-001 (-0.1 BHD)
    'OB-MESS-mwn689fs-wnroy-1',              // Automated test paper migration (+3.333 BHD)
    'tx_1795074803521_4fspg',                // INV-T1-006003 (+0.1 BHD)
    'tx_1795099131477_74u4y',                // INV-T1-006046 (+0.1 BHD)
    'tx_1795107027406_zfxpk',                // INV-T1-006057 (+0.1 BHD)
    'tx_1795107128249_cxaee',                // INV-T1-006058 (+0.1 BHD)
    'tx_inv_INV-1795107739320',              // INV-1795107739320 (+0.1 BHD)
    'tx_1795108450781_ccmtc',                // INV-T1-006071 (+3.5 BHD)
    'tx_inv_INV-1795108730252',              // INV-1795108730252 (+0.1 BHD)
    'tx_inv_INV-1795109440526',              // INV-1795109440526 (+0.05 BHD)

    // Ali fake migration entries (19.999 BHD total)
    'OB-MESS-mwn2wl3q-hmhch-2',
    'OB-MESS-mwn2x0v4-ts6bw-2',
    'OB-MESS-mwn2xhx7-ua5sl-2',
    'OB-MESS-mwn7qjnf-963oa-0',
    'OB-MESS-mwn7r72t-gfoyy-0',
    'tx_inv_INV-TEST-1794533439633',
    'tx_pay_c1_REF-INV-TEST-1794533439633',

    // Aaaaaa fake migration entries (20.002 BHD total)
    'OB-MESS-mwn2wl3g-c705s-0',
    'OB-MESS-mwn2x0uy-r8835-0',
    'OB-MESS-mwn2xhx2-jewhq-0',
    'OB-MESS-mwn7qjnn-9trkc-1',
    'OB-MESS-mwn7r72z-z30e4-1',

    // Mohammed Yaseen fake migration entry (3.333 BHD)
    'OB-MESS-mwn689fw-1d6pw-2',

    // Test Khata Party 5782
    'OB-MESS-mwn689fn-3h2u1-0'
  ];

  // Test sales invoices to purge from Sale & SaleItem
  const testInvoicesToDelete = [
    'INV-T1-006071',
    'INV-T1-006003',
    'INV-T1-006046',
    'INV-T1-006057',
    'INV-T1-006058',
    'INV-1795107739320',
    'INV-1795108730252',
    'INV-1795109440526',
    'INV-TEST-999',
    'INV-TEST-BP-001',
    'INV-TEST-EDGE-2477',
    'TEST-CHECKOUT-1794552639683'
  ];

  // Fake test mess groups to purge
  const fakeMessGroupIds = [
    'mess_mwn2wl33599y',
    'mess_mwn2x0uq3ew5',
    'mess_mwn2xhwugc94',
    'mess_mwn33ubjk1qz',
    'mess_mwn34bvtr9rg',
    'mess_mwn34uqx26wn',
    'mess_mwn35e2rgf8p',
    'mess_mwn35ejt33sl'
  ];

  const affectedCustomerIds = [
    '55c7a9cf-b8c6-4d19-8231-2ef7c3f5334d', // AJAY LAL KARAN RMS
    '9e0649d4-b811-45b2-b2b2-b6bab3a7ed8e', // Ashraf
    '1a2865da-fdec-43f4-aaa2-524540bd8e2d', // Ali
    '804eb4bc-c614-4225-b14e-db9472aaad1d', // Aaaaaa
    'cust_nfc_demo_01',                     // Mohammed Yaseen
    '5f5006b1-c6db-4fcd-9a1d-79887c0b70b4'  // Test Khata Party 5782
  ];

  // Helper to run cleanup on a target DB using batches
  async function cleanTarget(name, db) {
    if (!db) return;
    console.log(`\n--- Cleaning & Reconciling ${name} ---`);

    const stmts = [];

    // 1. Delete specific test ledger IDs
    for (const lid of specificLedgerIdsToDelete) {
      stmts.push({ sql: 'DELETE FROM KhataLedger WHERE id = ?', args: [lid] });
    }

    // 2. Delete fake mess records
    for (const mgId of fakeMessGroupIds) {
      stmts.push({ sql: 'DELETE FROM KhataLedger WHERE mess_id = ?', args: [mgId] });
      stmts.push({ sql: 'DELETE FROM MessMember WHERE mess_id = ?', args: [mgId] });
      stmts.push({ sql: 'DELETE FROM MessGroup WHERE id = ?', args: [mgId] });
    }

    // 3. Delete test sales & items
    for (const inv of testInvoicesToDelete) {
      stmts.push({ sql: 'DELETE FROM SaleItem WHERE saleId IN (SELECT id FROM Sale WHERE invoiceNo = ?)', args: [inv] });
      stmts.push({ sql: 'DELETE FROM Sale WHERE invoiceNo = ?', args: [inv] });
    }

    console.log(`  Executing batch of ${stmts.length} cleanup statements...`);
    await db.batch(stmts, 'write');
    console.log(`  ✓ Batch cleanup completed`);

    // 4. Reconcile customer balances exactly to SUM(KhataLedger.amount)
    console.log(`  Reconciling true customer balances:`);
    for (const cid of affectedCustomerIds) {
      const sumRes = await db.execute({
        sql: 'SELECT COALESCE(SUM(amount), 0.0) as sumAmt FROM KhataLedger WHERE customerId = ?',
        args: [cid]
      });
      const trueSum = Number(Number(sumRes.rows[0]?.sumAmt || 0).toFixed(3));
      await db.execute({
        sql: "UPDATE Customer SET balance = ?, updatedAt = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?",
        args: [trueSum, cid]
      });
      const custRow = (await db.execute({ sql: 'SELECT name, balance FROM Customer WHERE id = ?', args: [cid] })).rows[0];
      console.log(`    -> ${custRow?.name || cid}: Balance locked to ${trueSum.toFixed(3)} BHD`);
    }
  }

  // Run on local and cloud
  await cleanTarget('LOCAL SQLite (local.db)', localClient);
  await cleanTarget('TURSO CLOUD', cloudClient);

  // 5. Downstream sync: Sync real sales from Turso Cloud to Local SQLite
  console.log('\n--- Syncing today\'s 23 real sales from Turso Cloud to Local SQLite ---');
  await localClient.execute('PRAGMA foreign_keys = OFF;');
  const cloudRecentSales = (await cloudClient.execute({
    sql: "SELECT * FROM Sale WHERE createdAt > '2026-11-19T20:30' AND invoiceNo NOT LIKE '%TEST%' ORDER BY createdAt ASC"
  })).rows;

  let localSyncedSales = 0;
  for (const s of cloudRecentSales) {
    const existsLocally = (await localClient.execute({ sql: 'SELECT id FROM Sale WHERE invoiceNo = ?', args: [s.invoiceNo] })).rows.length > 0;
    if (!existsLocally) {
      await localClient.execute({
        sql: `INSERT OR REPLACE INTO Sale (
          id, invoiceNo, invoiceSeq, customerId, total, totalAmount, subtotal, totalVat, vatTotal,
          paymentType, status, syncStatus, tenantId, shiftId, employeeId, storeId, terminalId, createdAt
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SYNCED', ?, ?, ?, ?, ?, ?)`,
        args: [
          s.id, s.invoiceNo, s.invoiceSeq || 0, s.customerId || null, s.total, s.totalAmount || s.total,
          s.subtotal || s.total, s.totalVat || 0, s.vatTotal || 0, s.paymentType || 'CASH',
          s.status || 'COMPLETED', s.tenantId || 'tenant_askar_01', s.shiftId || null,
          s.employeeId || null, s.storeId || null, s.terminalId || 'T1', s.createdAt
        ]
      });

      // Also copy SaleItem
      const items = (await cloudClient.execute({ sql: 'SELECT * FROM SaleItem WHERE saleId = ?', args: [s.id] })).rows;
      for (const it of items) {
        await localClient.execute({
          sql: `INSERT OR REPLACE INTO SaleItem (
            id, saleId, productId, quantity, priceAtSale, costAtSale, vatAmount, vatRateAtSale, total_price, tenantId
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            it.id, it.saleId, it.productId, it.quantity, it.priceAtSale, it.costAtSale || 0,
            it.vatAmount || 0, it.vatRateAtSale || 10, it.total_price || (it.priceAtSale * it.quantity),
            it.tenantId || 'tenant_askar_01'
          ]
        });
      }
      localSyncedSales++;
    }
  }
  console.log(`  ✓ Synced ${localSyncedSales} missing sales into local.db`);

  // Also pull real sales for Ajay Lal into local KhataLedger if needed
  const cloudAjaySales = (await cloudClient.execute({
    sql: "SELECT * FROM KhataLedger WHERE customerId = '55c7a9cf-b8c6-4d19-8231-2ef7c3f5334d' ORDER BY timestamp ASC"
  })).rows;
  for (const row of cloudAjaySales) {
    const exists = (await localClient.execute({ sql: 'SELECT id FROM KhataLedger WHERE id = ?', args: [row.id] })).rows.length > 0;
    if (!exists) {
      await localClient.execute({
        sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, running_balance, timestamp, created_at, tenantId, syncStatus, subledger_type)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          row.id, row.customerId, row.amount, row.type, row.reference, row.running_balance,
          row.timestamp, row.created_at, row.tenantId || 'tenant_askar_01', 'SYNCED', row.subledger_type || 'PERSONAL'
        ]
      });
      console.log(`  ✓ Synced real Ajay Lal sale ${row.reference} into local KhataLedger`);
    }
  }

  // Recalculate Ajay Lal local balance after pulling sales
  const finalAjaySum = (await localClient.execute({
    sql: "SELECT COALESCE(SUM(amount), 0.0) as sumAmt FROM KhataLedger WHERE customerId = '55c7a9cf-b8c6-4d19-8231-2ef7c3f5334d'"
  })).rows[0].sumAmt;
  await localClient.execute({
    sql: "UPDATE Customer SET balance = ? WHERE id = '55c7a9cf-b8c6-4d19-8231-2ef7c3f5334d'",
    args: [finalAjaySum]
  });
  console.log(`  ✓ Local Ajay Lal balance updated to ${Number(finalAjaySum).toFixed(3)} BHD`);

  console.log('\n🎉 ALL RECONCILIATION TASKS COMPLETED SUCCESSFULLY!');
}

runCleanup().catch(err => {
  console.error('❌ Error during cleanup:', err);
  process.exit(1);
});
