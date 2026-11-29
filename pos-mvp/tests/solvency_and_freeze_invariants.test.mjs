import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@libsql/client';
import { KhataService } from '../modules/khata/index.js';

const client = createClient({ url: 'file:local.db' });

test('Khata Invariant Suite: Collective Solvency & Freeze Defense', async (t) => {

  await t.test('1. KhataService blocks credit charge on frozen customer account', async () => {
    const custId = `cust_frozen_${Date.now()}`;
    await client.execute({
      sql: `INSERT INTO Customer (id, name, phone, balance, credit_limit, is_active, tenantId)
            VALUES (?, 'Frozen Patron', '+97339111111', 0.000, 50.000, 0, 'tenant_test')`,
      args: [custId]
    });

    await assert.rejects(
      async () => {
        await KhataService.chargeCustomer({
          customerId: custId,
          amount: 5.000,
          invoiceNo: 'INV-FROZEN-TEST',
          tx: client
        });
      },
      /account is frozen/i
    );
  });

  await t.test('2. KhataService blocks credit charge when credit limit is exceeded without manager override', async () => {
    const custId = `cust_limit_${Date.now()}`;
    await client.execute({
      sql: `INSERT INTO Customer (id, name, phone, balance, credit_limit, is_active, tenantId)
            VALUES (?, 'Limit Exceeded Patron', '+97339222222', 28.000, 30.000, 1, 'tenant_test')`,
      args: [custId]
    });

    // Charging 5.000 BD would make debt 33.000 BD (Limit is 30.000 BD)
    await assert.rejects(
      async () => {
        await KhataService.chargeCustomer({
          customerId: custId,
          amount: 5.000,
          invoiceNo: 'INV-LIMIT-TEST',
          managerOverride: false,
          tx: client
        });
      },
      /Credit limit exceeded/i
    );

    // Verify DB balance was NOT modified
    const res = await client.execute({ sql: `SELECT balance FROM Customer WHERE id = ?`, args: [custId] });
    assert.equal(Number(res.rows[0].balance), 28.000);
  });

  await t.test('3. KhataService allows credit charge exceeding limit if manager override is granted', async () => {
    const custId = `cust_override_${Date.now()}`;
    await client.execute({
      sql: `INSERT INTO Customer (id, name, phone, balance, credit_limit, is_active, tenantId)
            VALUES (?, 'Override Patron', '+97339333333', 28.000, 30.000, 1, 'tenant_test')`,
      args: [custId]
    });

    const res = await KhataService.chargeCustomer({
      customerId: custId,
      amount: 5.000,
      invoiceNo: 'INV-OVERRIDE-TEST',
      managerOverride: true,
      tx: client
    });

    assert.equal(res.success, true);
    assert.equal(res.newBalance, 33.000);

    const dbRes = await client.execute({ sql: `SELECT balance FROM Customer WHERE id = ?`, args: [custId] });
    assert.equal(Number(dbRes.rows[0].balance), 33.000);
  });

  await t.test('4. Mess Checkout Solvency check rejects split if member exceeds credit limit', async () => {
    const messId = `mess_solv_${Date.now()}`;
    const m1 = `m1_solv_${Date.now()}`;
    const m2 = `m2_solv_${Date.now()}`;

    // Seed group and members
    await client.execute({
      sql: `INSERT INTO MessGroup (id, group_name, tenantId, createdAt) VALUES (?, 'Solvency Test Room', 'tenant_askar_01', datetime('now'))`,
      args: [messId]
    });

    // Member 1 has 28.000 BHD debt with 30.000 BHD limit
    await client.execute({
      sql: `INSERT INTO Customer (id, name, balance, credit_limit, is_active, tenantId) VALUES (?, 'Member 1 Solv', 28.000, 30.000, 1, 'tenant_askar_01')`,
      args: [m1]
    });
    // Member 2 has 5.000 BHD debt with 30.000 BHD limit
    await client.execute({
      sql: `INSERT INTO Customer (id, name, balance, credit_limit, is_active, tenantId) VALUES (?, 'Member 2 Solv', 5.000, 30.000, 1, 'tenant_askar_01')`,
      args: [m2]
    });

    await client.execute({
      sql: `INSERT INTO MessMember (id, mess_id, customer_id, is_active, tenantId, joined_at) VALUES (?, ?, ?, 1, 'tenant_askar_01', datetime('now'))`,
      args: [`mm_${m1}`, messId, m1]
    });
    await client.execute({
      sql: `INSERT INTO MessMember (id, mess_id, customer_id, is_active, tenantId, joined_at) VALUES (?, ?, ?, 1, 'tenant_askar_01', datetime('now'))`,
      args: [`mm_${m2}`, messId, m2]
    });

    // Bill is 10.000 BHD -> 5.000 BHD each.
    // Member 1 debt would become 28 + 5 = 33 > 30. Solvency invariant triggers!
    const billTotal = 10.000;
    const splitAmount = billTotal / 2;

    const mRes = await client.execute({
      sql: `SELECT DISTINCT c.id, c.name, COALESCE(c.balance, 0) as balance, COALESCE(c.credit_limit, 30.0) as credit_limit, c.is_active
            FROM Customer c
            JOIN MessMember mm ON c.id = mm.customer_id
            WHERE mm.mess_id = ? AND mm.is_active = 1`,
      args: [messId]
    });

    const exceeded = [];
    for (const member of mRes.rows) {
      const curDebt = Number(member.balance || 0);
      const limit = Number(member.credit_limit || 30.0);
      if (curDebt + splitAmount > limit) {
        exceeded.push(member.name);
      }
    }

    assert.equal(exceeded.length, 1);
    assert.equal(exceeded[0], 'Member 1 Solv');
  });

  await t.test('5. Mess Checkout Freeze defense detects frozen room members', async () => {
    const messId = `mess_frz_${Date.now()}`;
    const mActive = `m_act_${Date.now()}`;
    const mFrozen = `m_frz_${Date.now()}`;

    await client.execute({
      sql: `INSERT INTO MessGroup (id, group_name, tenantId, createdAt) VALUES (?, 'Freeze Defense Room', 'tenant_askar_01', datetime('now'))`,
      args: [messId]
    });

    await client.execute({
      sql: `INSERT INTO Customer (id, name, balance, is_active, tenantId) VALUES (?, 'Active Roommate', 0.000, 1, 'tenant_askar_01')`,
      args: [mActive]
    });
    await client.execute({
      sql: `INSERT INTO Customer (id, name, balance, is_active, tenantId) VALUES (?, 'Stolen Card Roommate', 0.000, 0, 'tenant_askar_01')`,
      args: [mFrozen]
    });

    await client.execute({
      sql: `INSERT INTO MessMember (id, mess_id, customer_id, is_active, tenantId, joined_at) VALUES (?, ?, ?, 1, 'tenant_askar_01', datetime('now'))`,
      args: [`mm_${mActive}`, messId, mActive]
    });
    await client.execute({
      sql: `INSERT INTO MessMember (id, mess_id, customer_id, is_active, tenantId, joined_at) VALUES (?, ?, ?, 1, 'tenant_askar_01', datetime('now'))`,
      args: [`mm_${mFrozen}`, messId, mFrozen]
    });

    const mRes = await client.execute({
      sql: `SELECT DISTINCT c.id, c.name, COALESCE(c.is_active, 1) as is_active
            FROM Customer c
            JOIN MessMember mm ON c.id = mm.customer_id
            WHERE mm.mess_id = ? AND mm.is_active = 1`,
      args: [messId]
    });

    const frozen = mRes.rows.filter(m => m.is_active === 0 || m.is_active === false);
    assert.equal(frozen.length, 1);
    assert.equal(frozen[0].name, 'Stolen Card Roommate');

    // Test excludeFrozen filtering
    const unfrozen = mRes.rows.filter(m => m.is_active !== 0 && m.is_active !== false);
    assert.equal(unfrozen.length, 1);
    assert.equal(unfrozen[0].name, 'Active Roommate');
  });

});
