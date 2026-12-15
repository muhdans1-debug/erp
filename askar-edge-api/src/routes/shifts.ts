import { Hono } from 'hono';
import { getRequestDb, type Env } from '../db.ts';
import { tenantMiddleware, type TenantContext } from '../middleware/tenant.ts';
import { requirePosOrManagerAuth, requireManagerAuth } from '../middleware/auth.ts';
import { ensureRegionalIso, getRegionalDayRange, getRegionalIsoString } from '../utils/time.ts';
import { calcExpectedDrawerCash, calcDrawerVariance } from '../shared/domainRules.ts';

export const shiftsRouter = new Hono<{ Bindings: Env; Variables: TenantContext }>();

shiftsRouter.use('*', tenantMiddleware);

async function ensureEdgeShiftColumns(db: any) {
  await db.execute('ALTER TABLE Shift ADD COLUMN storeId TEXT').catch(() => {});
  await db.execute("ALTER TABLE Shift ADD COLUMN terminalId TEXT DEFAULT 'R01'").catch(() => {});
  await db.execute('ALTER TABLE Shift ADD COLUMN employeeId TEXT').catch(() => {});
}

async function withShiftSchemaHealing<T>(db: any, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err: any) {
    const msg = String(err?.message || '');
    if (/no such column|has no column/i.test(msg)) {
      await ensureEdgeShiftColumns(db);
      return await fn();
    }
    throw err;
  }
}

/**
 * Get Active / Current Shift for Cashier / Terminal
 */
const getActiveShiftHandler = async (c: any) => {
  const db = getRequestDb(c);
  const tenantId = c.get('tenantId') || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01';
  const storeId = c.get('storeId') || c.env.DEFAULT_STORE_ID || 'store_askar_01';
  const terminalId = c.get('terminalId') || 'R01';

  try {
    const res = await withShiftSchemaHealing(db, () =>
      db.execute({
        sql: `SELECT * FROM Shift 
              WHERE (tenantId = ? OR tenantId IS NULL)
                AND (storeId = ? OR storeId IS NULL)
                AND (terminalId = ? OR terminalId IS NULL)
                AND status = 'OPEN' 
              ORDER BY openedAt DESC LIMIT 1`,
        args: [tenantId, storeId, terminalId]
      })
    );

    const shift = res.rows && res.rows.length > 0 ? res.rows[0] : null;
    return c.json({
      success: true,
      active: !!shift,
      hasActiveShift: !!shift,
      shift
    });
  } catch (err: any) {
    return c.json({ error: 'Failed to query active shift', details: err?.message }, 500);
  }
};

shiftsRouter.get('/active', getActiveShiftHandler);
shiftsRouter.get('/current', getActiveShiftHandler);

/**
 * Open a New Till Shift (Protected)
 */
shiftsRouter.post('/start', requirePosOrManagerAuth, async (c) => {
  const db = getRequestDb(c);
  const tenantId = c.get('tenantId') || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01';
  const storeId = c.get('storeId') || c.env.DEFAULT_STORE_ID || 'store_askar_01';
  const terminalId = c.get('terminalId') || 'R01';

  try {
    const body = await c.req.json();
    const id = body.id || `shift_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 6)}`;
    const cashierName = body.cashierName || 'Cashier 1';
    const employeeId = body.employeeId || 'emp_cashier_1';
    const openingFloat = Number(body.openingFloat || body.openingCash || 50.0);
    const nowIso = getRegionalIsoString();

    // Audit-safe closure & new shift open (with lazy Shift column healing for legacy DBs)
    await withShiftSchemaHealing(db, async () => {
      await db.execute({
        sql: `UPDATE Shift SET 
                status = 'ABANDONED_UNRECONCILED', 
                notes = COALESCE(notes || ' | ', '') || 'Auto-closed on new shift open', 
                closedAt = ? 
              WHERE storeId = ? AND terminalId = ? AND status = 'OPEN'`,
        args: [nowIso, storeId, terminalId]
      });

      await db.execute({
        sql: `INSERT INTO Shift (
                id, tenantId, storeId, terminalId, cashierName, employeeId,
                openingCash, openedAt, status
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'OPEN')`,
        args: [id, tenantId, storeId, terminalId, cashierName, employeeId, openingFloat, nowIso]
      });
    });

    return c.json({
      success: true,
      message: 'Shift opened successfully',
      shiftId: id,
      shift: { id, tenantId, storeId, terminalId, cashierName, openingFloat, status: 'OPEN' }
    }, 201);
  } catch (err: any) {
    return c.json({ error: 'Failed to open shift', details: err?.message }, 500);
  }
});

/**
 * End / Reconcile Till Shift (Protected)
 * Supports /api/shifts/close, /api/shifts/:id/close, /api/shifts/end, and /api/shifts/:id/end
 */
const endShiftHandler = async (c: any) => {
  const db = getRequestDb(c);
  const tenantId = c.get('tenantId') || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01';
  const storeId = c.get('storeId') || c.env.DEFAULT_STORE_ID || 'store_askar_01';
  const terminalId = c.get('terminalId') || 'R01';

  try {
    const body = await c.req.json().catch(() => ({}));
    let shiftId = c.req.param('id') || body.shiftId || body.id;
    const actualCash = Number(body.actualCash || body.closingCash || 0);
    const notes = body.notes || '';

    // If no shiftId or generic placeholder, resolve active shift from DB scoped to this terminal
    if (!shiftId || shiftId === 'shift_current' || shiftId === 'current') {
      const activeRes = await db.execute({
        sql: `SELECT id FROM Shift 
              WHERE (tenantId = ? OR tenantId IS NULL)
                AND (storeId = ? OR storeId IS NULL)
                AND (terminalId = ? OR terminalId IS NULL)
                AND status = 'OPEN' 
              ORDER BY openedAt DESC LIMIT 1`,
        args: [tenantId, storeId, terminalId]
      });
      if (activeRes.rows && activeRes.rows.length > 0) {
        shiftId = activeRes.rows[0].id as string;
      } else {
        shiftId = `shift_${Date.now().toString(36)}`;
      }
    }

    const nowIso = getRegionalIsoString();
    let openingFloat = 50.0;
    let startIso = getRegionalDayRange().startIso;
    try {
      const shiftData = await db.execute({
        sql: `SELECT openingCash, openedAt FROM Shift WHERE id = ? LIMIT 1`,
        args: [shiftId]
      });
      if (shiftData.rows && shiftData.rows.length > 0) {
        openingFloat = Number(shiftData.rows[0].openingCash ?? 50.0);
        if (shiftData.rows[0].openedAt) {
          startIso = ensureRegionalIso(String(shiftData.rows[0].openedAt));
        }
      }
    } catch {}

    // 1. Calculate total cash sales & refunds in this shift (aligned with pos-mvp calculateZReport)
    let shiftSales: any[] = [];
    try {
      const salesRes = await db.execute({
        sql: `SELECT total, paymentType, status FROM Sale
              WHERE shiftId = ? AND (status IS NULL OR status NOT IN ('VOIDED', 'CANCELLED'))`,
        args: [shiftId]
      });
      shiftSales = salesRes.rows || [];
    } catch {}

    if (shiftSales.length === 0) {
      try {
        const rangeRes = await db.execute({
          sql: `SELECT total, paymentType, status FROM Sale
                WHERE ((createdAt BETWEEN ? AND ?) OR (datetime(createdAt) BETWEEN datetime(?) AND datetime(?)))
                  AND (status IS NULL OR status NOT IN ('VOIDED', 'CANCELLED'))`,
          args: [startIso, nowIso, startIso, nowIso]
        });
        shiftSales = rangeRes.rows || [];
      } catch {}
    }

    let cashSales = 0;
    let cashRefunds = 0;
    for (const sale of shiftSales) {
      const total = Number(sale.total) || 0;
      const pType = String(sale.paymentType || '').toUpperCase().trim();
      if (total < 0) {
        cashRefunds += Math.abs(total);
      } else if (
        pType === 'CASH' ||
        (!pType.includes('BENEFIT') && !pType.includes('CARD') && !pType.includes('KHATA') && !pType.includes('CREDIT'))
      ) {
        cashSales += total;
      }
    }

    // 2. Fetch cash drawer payouts during shift (excluding BAD_DEBT)
    let cashPayouts = 0;
    try {
      const expRes = await db.execute({
        sql: `SELECT amount FROM Expense
              WHERE ((createdAt BETWEEN ? AND ?) OR (datetime(createdAt) BETWEEN datetime(?) AND datetime(?)))
                AND (category IS NULL OR category != 'BAD_DEBT')`,
        args: [startIso, nowIso, startIso, nowIso]
      });
      for (const exp of expRes.rows || []) {
        cashPayouts += Number(exp.amount) || 0;
      }
    } catch {}

    // 3. Fetch Khata customer cash collections deposited into till drawer during this shift
    let khataCashIn = 0;
    try {
      const ledgerRes = await db.execute({
        sql: `SELECT amount, reference FROM KhataLedger
              WHERE ((COALESCE(timestamp, created_at) BETWEEN ? AND ?) OR (datetime(COALESCE(timestamp, created_at)) BETWEEN datetime(?) AND datetime(?)))
                AND (type = 'PAYMENT' OR type = 'PAYMENT_IN' OR amount < 0)
                AND (COALESCE(reference, '') NOT LIKE 'VOID Reversal%' AND COALESCE(reference, '') NOT LIKE 'Refund Credit Note%')`,
        args: [startIso, nowIso, startIso, nowIso]
      });
      for (const entry of ledgerRes.rows || []) {
        const ref = String(entry.reference || '').toLowerCase();
        if (!ref.includes('benefit') && !ref.includes('void') && !ref.includes('refund') && !ref.includes('rebalance')) {
          khataCashIn += Math.abs(Number(entry.amount) || 0);
        }
      }
    } catch {}

    cashSales = Number(cashSales.toFixed(3));
    cashRefunds = Number(cashRefunds.toFixed(3));
    cashPayouts = Number(cashPayouts.toFixed(3));
    khataCashIn = Number(khataCashIn.toFixed(3));

    const expectedDrawer = calcExpectedDrawerCash({
      openingFloat,
      cashSales,
      khataCashIn,
      cashRefunds,
      cashPayouts
    });
    const varResult = calcDrawerVariance(actualCash, expectedDrawer);
    const variance = varResult.variance;

    // Upsert shift closure so missing/offline shift records are cleanly reconciled
    await withShiftSchemaHealing(db, () =>
      db.execute({
        sql: `INSERT INTO Shift (
                id, tenantId, storeId, terminalId, cashierName, employeeId,
                openingCash, closingCash, notes, status, openedAt, closedAt
              ) VALUES (?, ?, ?, ?, 'Cashier', 'emp_cashier_1', ?, ?, ?, 'CLOSED', ?, ?)
              ON CONFLICT(id) DO UPDATE SET
                closingCash = excluded.closingCash,
                notes = excluded.notes,
                status = 'CLOSED',
                closedAt = ?`,
        args: [shiftId, tenantId, storeId, terminalId, openingFloat, actualCash, notes, nowIso, nowIso, nowIso]
      })
    );

    return c.json({
      success: true,
      message: 'Shift reconciled and closed',
      reconciliation: {
        shiftId,
        openingFloat,
        cashSales,
        khataCashIn,
        cashRefunds,
        cashPayouts,
        expectedDrawer,
        actualCash,
        variance,
        status: varResult.status
      }
    });
  } catch (err: any) {
    return c.json({ error: 'Failed to close shift', details: err?.message }, 500);
  }
};

shiftsRouter.post('/close', requirePosOrManagerAuth, endShiftHandler);
shiftsRouter.post('/:id/close', requirePosOrManagerAuth, endShiftHandler);
shiftsRouter.post('/end', requirePosOrManagerAuth, endShiftHandler);
shiftsRouter.post('/:id/end', requirePosOrManagerAuth, endShiftHandler);

/**
 * Shift & Cashier Auditor: Full Reconciliation Statement for Manager Back-Office & Audits
 */
const getShiftReconciliationHandler = async (c: any) => {
  const db = getRequestDb(c);
  const tenantId = c.get('tenantId') || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01';
  const storeId = c.get('storeId') || c.env.DEFAULT_STORE_ID || 'store_askar_01';

  try {
    const query = `
      SELECT 
        s.id, 
        s.openedAt as opened_at, 
        s.closedAt as closed_at, 
        COALESCE(s.openingCash, 50.0) as starting_cash, 
        s.closingCash as actual_cash, 
        s.status, 
        s.notes, 
        COALESCE(s.cashierName, 'Cashier 1') as cashier_name, 
        COALESCE(s.employeeId, 'emp_cashier_1') as employee_id, 
        COALESCE(SUM(CASE WHEN UPPER(sa.paymentType) = 'CASH' AND sa.total > 0 THEN sa.total ELSE 0 END), 0) as cash_sales, 
        COALESCE(SUM(CASE WHEN (UPPER(sa.paymentType) LIKE '%BENEFIT%' OR UPPER(sa.paymentType) = 'CARD') AND sa.total > 0 THEN sa.total ELSE 0 END), 0) as digital_sales, 
        COALESCE(SUM(CASE WHEN (UPPER(sa.paymentType) LIKE '%KHATA%' OR UPPER(sa.paymentType) LIKE '%CREDIT%') AND sa.total > 0 THEN sa.total ELSE 0 END), 0) as khata_sales,
        COALESCE(SUM(CASE WHEN sa.total < 0 THEN ABS(sa.total) ELSE 0 END), 0) as refunds
      FROM Shift s 
      LEFT JOIN Sale sa ON sa.shiftId = s.id 
      WHERE (s.tenantId = ? OR s.tenantId IS NULL)
        AND (s.storeId = ? OR s.storeId IS NULL)
      GROUP BY s.id 
      ORDER BY s.openedAt DESC 
      LIMIT 100;
    `;

    const res = await db.execute({
      sql: query,
      args: [tenantId, storeId]
    });

    const sessions = (res.rows || []).map((r: any) => {
      const starting = Number(r.starting_cash || 50.0);
      const cashSales = Number(r.cash_sales || 0);
      const digitalSales = Number(r.digital_sales || 0);
      const khataSales = Number(r.khata_sales || 0);
      const refunds = Number(r.refunds || 0);
      const expected = calcExpectedDrawerCash({
        openingFloat: starting,
        cashSales,
        cashRefunds: refunds
      });
      const actual = r.status === 'CLOSED' && r.actual_cash !== null && r.actual_cash !== undefined
        ? Number(r.actual_cash)
        : null;
      const variance = actual !== null ? calcDrawerVariance(actual, expected).variance : null;

      return {
        id: r.id,
        shift_id: r.id,
        cashier_name: r.cashier_name || 'Cashier 1',
        cashier_role: 'CASHIER',
        employee_name: r.cashier_name || 'Cashier 1',
        employee_role: 'CASHIER',
        employee_id: r.employee_id || 'emp_cashier_1',
        opened_at: r.opened_at,
        closed_at: r.closed_at,
        starting_cash: starting,
        expected_cash: expected,
        actual_cash: actual,
        variance: variance,
        cash_sales: cashSales,
        digital_sales: digitalSales,
        khata_sales: khataSales,
        refunds: refunds,
        status: r.status || 'CLOSED',
        notes: r.notes || null,
        denominations: null
      };
    });

    return c.json({
      success: true,
      count: sessions.length,
      sessions
    });
  } catch (err: any) {
    return c.json({ error: 'Failed to fetch shift reconciliation', details: err?.message }, 500);
  }
};

shiftsRouter.get('/reconciliation', requireManagerAuth, getShiftReconciliationHandler);
shiftsRouter.get('/audits', requireManagerAuth, getShiftReconciliationHandler);
