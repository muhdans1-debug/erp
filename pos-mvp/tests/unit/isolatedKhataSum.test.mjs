import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@libsql/client';
import { isolatedKhataSumExpr } from '../../db.js';

test('isolatedKhataSumExpr does not double-subtract VOIDED/VOIDED-* rows paired with VOID_REVERSAL', async () => {
  const client = createClient({ url: ':memory:' });
  await client.execute(`
    CREATE TABLE KhataLedger (
      id TEXT PRIMARY KEY,
      customerId TEXT NOT NULL,
      type TEXT NOT NULL,
      subledger_type TEXT DEFAULT 'PERSONAL',
      reference TEXT,
      amount REAL NOT NULL
    )
  `);

  // Case 1: VOIDED type + VOID_REVERSAL (WASEEM MADAR pattern)
  await client.execute(`
    INSERT INTO KhataLedger (id, customerId, type, reference, amount) VALUES
      ('c1_ob', 'c1', 'OPENING_BALANCE', 'Opening', 32.275),
      ('c1_chg', 'c1', 'CHARGE', 'INV-1', 30.800),
      ('c1_pay', 'c1', 'PAYMENT', 'PAY-1', -50.000),
      ('c1_voided', 'c1', 'VOIDED', 'VOIDED-INV-9', 0.500),
      ('c1_rev', 'c1', 'VOID_REVERSAL', 'VOID-INV-9', -0.500),
      ('c1_dep', 'c1', 'CARD_DEPOSIT', 'Card Deposit', 3.000)
  `);

  // Case 2: VOIDED-* reference + VOID_REVERSAL (ARSALAM NASS30 pattern)
  await client.execute(`
    INSERT INTO KhataLedger (id, customerId, type, reference, amount) VALUES
      ('c2_ob', 'c2', 'OPENING_BALANCE', 'Opening', 9.575),
      ('c2_chg1', 'c2', 'CHARGE', 'VOIDED-INV-T1-007702', 0.100),
      ('c2_rev1', 'c2', 'VOID_REVERSAL', 'VOID Reversal: Invoice #INV-T1-007702', -0.100),
      ('c2_chg2', 'c2', 'CHARGE', 'INV-T1-007714', 0.100)
  `);

  const r1 = await client.execute({
    sql: `SELECT ${isolatedKhataSumExpr('kl')} AS bal FROM KhataLedger kl WHERE kl.customerId = ?`,
    args: ['c1']
  });
  assert.equal(Number(r1.rows[0].bal), 13.075);

  const r2 = await client.execute({
    sql: `SELECT ${isolatedKhataSumExpr('kl')} AS bal FROM KhataLedger kl WHERE kl.customerId = ?`,
    args: ['c2']
  });
  assert.equal(Number(r2.rows[0].bal), 9.675);

  client.close();
});
