import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createClient } from '@libsql/client';
import { syncOperationalTablesWithCloud } from '../../services/operationalSync.js';

const SCHEMA_SQL = [
  `CREATE TABLE Shift (
    id TEXT PRIMARY KEY, tenantId TEXT, storeId TEXT, terminalId TEXT, employeeId TEXT,
    cashierName TEXT, openingCash REAL, closingCash REAL, status TEXT, notes TEXT,
    openedAt TEXT, closedAt TEXT
  )`,
  `CREATE TABLE ShiftSession (
    id TEXT PRIMARY KEY, tenantId TEXT, employee_id TEXT, opened_at DATETIME, closed_at DATETIME,
    starting_cash REAL, expected_cash REAL, actual_cash REAL, variance REAL,
    denominations TEXT, notes TEXT, status TEXT
  )`,
  `CREATE TABLE Expense (
    id TEXT PRIMARY KEY, amount REAL, category TEXT, description TEXT,
    type TEXT, vatPaid REAL, recordedBy TEXT, createdAt TEXT
  )`,
  `CREATE TABLE Refund (
    id TEXT PRIMARY KEY, tenantId TEXT, saleId TEXT, invoiceNo TEXT, refundedAmount REAL,
    reason TEXT, destination TEXT, itemsJson TEXT, processedBy TEXT, createdAt TEXT
  )`,
  `CREATE TABLE WhatsAppMessageLog (
    id TEXT PRIMARY KEY, tenantId TEXT, customerId TEXT, customerName TEXT, phone TEXT,
    messageType TEXT, status TEXT, sentAt DATETIME, deliveredAt DATETIME, readAt DATETIME,
    failedAt DATETIME, errorMessage TEXT, pwaLink TEXT, balanceSnapshot REAL,
    createdAt DATETIME, updatedAt DATETIME
  )`
];

async function initPair() {
  const localDb = createClient({ url: ':memory:' });
  const cloudDb = createClient({ url: ':memory:' });
  for (const stmt of SCHEMA_SQL) {
    await localDb.execute(stmt);
    await cloudDb.execute(stmt);
  }
  return { localDb, cloudDb };
}

test('syncOperationalTablesWithCloud syncs Shift, ShiftSession, Expense, Refund, and WhatsAppMessageLog bidirectionally and is idempotent', async () => {
  const { localDb, cloudDb } = await initPair();
  try {
    // 1. Shift: shift-1 closed locally (open on cloud), shift-2 only on cloud, shift-3 closed on cloud (open locally)
    await localDb.execute({
      sql: `INSERT INTO Shift VALUES ('shift-1','t1','s1','T1','e1','Ali',50,180,'CLOSED','ok','2026-12-05T06:00:00Z','2026-12-05T14:00:00Z')`
    });
    await cloudDb.execute({
      sql: `INSERT INTO Shift VALUES ('shift-1','t1','s1','T1','e1','Ali',50,NULL,'OPEN',NULL,'2026-12-05T06:00:00Z',NULL)`
    });
    await cloudDb.execute({
      sql: `INSERT INTO Shift VALUES ('shift-2','t1','s1','T2','e2','Sami',30,90,'CLOSED','done','2026-12-04T06:00:00Z','2026-12-04T14:00:00Z')`
    });
    await localDb.execute({
      sql: `INSERT INTO Shift VALUES ('shift-3','t1','s1','T1','e1','Ali',40,NULL,'OPEN',NULL,'2026-12-04T15:00:00Z',NULL)`
    });
    await cloudDb.execute({
      sql: `INSERT INTO Shift VALUES ('shift-3','t1','s1','T1','e1','Ali',40,120,'CLOSED','edge close','2026-12-04T15:00:00Z','2026-12-04T22:00:00Z')`
    });

    // 2. ShiftSession: ss-1 only local, ss-2 closed on cloud
    await localDb.execute({
      sql: `INSERT INTO ShiftSession VALUES ('ss-1','t1','e1','2026-12-05T06:00:00Z',NULL,50,NULL,NULL,NULL,'{}',NULL,'OPEN')`
    });
    await cloudDb.execute({
      sql: `INSERT INTO ShiftSession VALUES ('ss-2','t1','e2','2026-12-04T06:00:00Z','2026-12-04T14:00:00Z',50,100,100,0,'{}','exact','CLOSED')`
    });

    // 3. Expense & Refund
    await localDb.execute({
      sql: `INSERT INTO Expense VALUES ('exp-1',5.5,'SUPPLIES','Bags','PETTY',0.5,'Ali','2026-12-05T07:00:00Z')`
    });
    await cloudDb.execute({
      sql: `INSERT INTO Expense VALUES ('exp-2',12.0,'UTILITIES','Water','CASH',0,'Admin','2026-12-04T09:00:00Z')`
    });
    await localDb.execute({
      sql: `INSERT INTO Refund VALUES ('ref-1','t1','sale-1','INV-1',2.25,'Damaged','CASH','[]','Ali','2026-12-05T08:00:00Z')`
    });

    // 4. WhatsAppMessageLog: wa-local SENT only local, wa-upd SENT locally but READ on cloud
    await localDb.execute({
      sql: `INSERT INTO WhatsAppMessageLog VALUES ('wa-local','t1','c1','Customer 1','97333000001','ONBOARDING','SENT','2026-12-05T08:00:00Z',NULL,NULL,NULL,NULL,'https://pwa',10,'2026-12-05T08:00:00Z','2026-12-05T08:00:00Z')`
    });
    await localDb.execute({
      sql: `INSERT INTO WhatsAppMessageLog VALUES ('wa-upd','t1','c2','Customer 2','97333000002','PRE_PAYDAY_STATEMENT','SENT','2026-12-05T07:00:00Z',NULL,NULL,NULL,NULL,NULL,20,'2026-12-05T07:00:00Z','2026-12-05T07:00:00Z')`
    });
    await cloudDb.execute({
      sql: `INSERT INTO WhatsAppMessageLog VALUES ('wa-upd','t1','c2','Customer 2','97333000002','PRE_PAYDAY_STATEMENT','READ','2026-12-05T07:00:00Z','2026-12-05T07:01:00Z','2026-12-05T07:02:00Z',NULL,NULL,NULL,20,'2026-12-05T07:00:00Z','2026-12-05T07:02:00Z')`
    });

    const firstPass = await syncOperationalTablesWithCloud(localDb, cloudDb);
    assert.equal(firstPass.skipped, false);

    // Verify Shift convergence
    const cloudShift1 = (await cloudDb.execute(`SELECT status, closingCash FROM Shift WHERE id='shift-1'`)).rows[0];
    assert.equal(cloudShift1.status, 'CLOSED');
    assert.equal(cloudShift1.closingCash, 180);

    const localShift3 = (await localDb.execute(`SELECT status, closingCash FROM Shift WHERE id='shift-3'`)).rows[0];
    assert.equal(localShift3.status, 'CLOSED');
    assert.equal(localShift3.closingCash, 120);

    // Verify ShiftSession, Expense, Refund parity
    assert.equal((await cloudDb.execute(`SELECT COUNT(*) as c FROM ShiftSession`)).rows[0].c, 2);
    assert.equal((await localDb.execute(`SELECT COUNT(*) as c FROM ShiftSession`)).rows[0].c, 2);
    assert.equal((await cloudDb.execute(`SELECT COUNT(*) as c FROM Expense`)).rows[0].c, 2);
    assert.equal((await localDb.execute(`SELECT COUNT(*) as c FROM Expense`)).rows[0].c, 2);
    assert.equal((await cloudDb.execute(`SELECT COUNT(*) as c FROM Refund`)).rows[0].c, 1);

    // Verify WhatsAppMessageLog pushed outbound + pulled READ upgrade
    assert.equal((await cloudDb.execute(`SELECT COUNT(*) as c FROM WhatsAppMessageLog`)).rows[0].c, 2);
    const localWaUpd = (await localDb.execute(`SELECT status, readAt FROM WhatsAppMessageLog WHERE id='wa-upd'`)).rows[0];
    assert.equal(localWaUpd.status, 'READ');
    assert.equal(localWaUpd.readAt, '2026-12-05T07:02:00Z');

    // Second pass must be zero-write idempotent
    const secondPass = await syncOperationalTablesWithCloud(localDb, cloudDb);
    for (const r of secondPass.results) {
      assert.equal(r.pushed, 0, `${r.table} pushed ${r.pushed} on steady-state pass`);
      assert.equal(r.pulled, 0, `${r.table} pulled ${r.pulled} on steady-state pass`);
      assert.equal(r.errors, 0, `${r.table} had errors`);
    }
  } finally {
    try { localDb.close(); } catch {}
    try { cloudDb.close(); } catch {}
  }
});
