import { Hono } from 'hono';
import bcrypt from 'bcryptjs';
import { getRequestDb, getStoreBrand, type Env } from '../db.ts';
import { tenantMiddleware, type TenantContext } from '../middleware/tenant.ts';
import {
  requirePosOrManagerAuth,
  requireManagerAuth,
  isManagerAuthorizedEdge,
  generateKhataDeviceTokenEdge,
  verifyKhataDeviceTokenEdge,
  generateKhataPairTokenEdge,
  verifyKhataPairTokenEdge
} from '../middleware/auth.ts';
import { ensureRegionalIso, getRegionalIsoString, getRegionalPeriodRange } from '../utils/time.ts';
import { buildVoidedEntryMatcher } from '../utils/khataVoidUtils.ts';
import { emitEdgeSiem } from '../services/socSiem.ts';
import { normalizeNfcUid, stripNfcSeparators, calculateNewBalance, checkCreditLimit } from '../shared/domainRules.ts';
import { EdgeFifoEngine } from '../services/fifoEngine.ts';
import { dispatchEdgeCustomerNotification } from '../services/pushNotifications.ts';
import { emitCustomerRealtimeUpdate, emitMultiCustomerRealtimeUpdates, emitStoreCounterBeacon, getCustomerStreamKey, getStoreCounterStreamKey } from '../services/realtimeStream.ts';
import {
  ensurePairingTablesEdge,
  registerCustomerDeviceEdge,
  isTokenRevokedEdge,
  revokeCustomerSessionsEdge,
  MAX_CUSTOMER_DEVICES
} from '../services/devicePairing.ts';
import {
  ensureCounterAndFreezeTablesEdge,
  enqueueCounterBeaconEdge,
  listPendingCounterQueueEdge,
  updateCounterBeaconStateEdge,
  setCustomerFreezeStateEdge
} from '../services/counterAndFreeze.ts';
import {
  sendOnboardingMessage,
  sendWhatsAppInteractiveButtons,
  sendWhatsAppMessage,
  getWhatsAppConfig,
  normalizeBahrainPhone
} from './whatsapp.ts';

export const khataRouter = new Hono<{ Bindings: Env; Variables: TenantContext }>();

khataRouter.use('*', tenantMiddleware);

const PERSONAL_SUBLEDGER_SUM_SQL = `
  SELECT customerId, ROUND(COALESCE(SUM(amount), 0), 3) AS personalBalance
  FROM KhataLedger
  WHERE (mess_id IS NULL OR mess_id = '')
    AND type NOT IN ('VOIDED', 'CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND')
    AND COALESCE(subledger_type, '') NOT IN ('DEPOSIT', 'DEPOSIT_DEFERRED', 'CASH_ADVANCE')
    AND COALESCE(reference, '') NOT LIKE '%DEP-%'
  GROUP BY customerId`;

async function fetchCustomerPersonalBalanceMap(db: any): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  try {
    const res = await db.execute({ sql: PERSONAL_SUBLEDGER_SUM_SQL, args: [] });
    for (const row of (res.rows || [])) {
      if (row.customerId) {
        map.set(String(row.customerId), Number(row.personalBalance || 0));
      }
    }
  } catch { }
  return map;
}

async function fetchNfcCardMapEdge(db: any): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  try {
    const res = await db.execute({
      sql: `SELECT customer_id, tag_id FROM NfcCard WHERE customer_id IS NOT NULL AND customer_id != ''`,
      args: []
    });
    for (const r of (res.rows || [])) {
      const custId = String(r.customer_id || '').trim();
      const tag = String(r.tag_id || '').trim().toUpperCase();
      if (!custId || !tag) continue;
      if (!map.has(custId)) map.set(custId, []);
      if (!map.get(custId)!.includes(tag)) map.get(custId)!.push(tag);
    }
  } catch { }
  return map;
}

function resolveEdgeCustomerCardMeta(row: any, linkedTags: string[] = []) {
  const seen = new Set<string>();
  const nfcCardIds: string[] = [];
  for (const cand of [row?.nfcCardId, row?.cardUid, row?.nfc_card_id, ...linkedTags]) {
    const clean = String(cand || '').trim().toUpperCase();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      nfcCardIds.push(clean);
    }
  }
  const primaryUid = nfcCardIds[0] || null;
  return {
    cardUid: primaryUid,
    nfcCardId: String(row?.nfcCardId || '').trim().toUpperCase() || primaryUid,
    nfcCardIds
  };
}

/**
 * List All Customers with Running Balances (Public Read for POS/Dashboard)
 */
khataRouter.get('/customers', async (c) => {
  const db = getRequestDb(c);
  const tenantId = c.get('tenantId') || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01';

  try {
    const [res, mmRes, mTotRes, mShareRes, mPerMessShareRes, pShareMap, nfcCardMap] = await Promise.all([
      db.execute({
        sql: `SELECT c.id, c.name, c.phone, c.cpr, c.balance, c.balance AS currentBalance, c.credit_limit, c.credit_limit AS creditLimit, 
                     c.is_active, c.is_active AS isActive, c.nfcCardId, c.nfcCardId AS cardUid, c.mess_id, 
                     mg.group_name AS messName, mg.group_name AS mess_name, c.createdAt,
                     COALESCE(c.card_deposit_amount, 0.0) AS card_deposit_amount,
                     COALESCE(c.card_deposit_amount, 0.0) AS depositAmount,
                     COALESCE(c.card_deposit_status, 'NONE') AS card_deposit_status,
                     c.card_deposit_receipt_no,
                     c.card_deposit_date,
                     COALESCE(c.card_type, 'PHYSICAL_NFC') AS card_type
              FROM Customer c
              LEFT JOIN MessGroup mg ON c.mess_id = mg.id
              WHERE (c.tenantId = ? OR c.tenantId = 'tenant_1' OR c.tenantId = 'tenant_askar_01' OR c.tenantId IS NULL)
                AND (c.is_active = 1 OR c.is_active IS NULL)
              ORDER BY c.name ASC`,
        args: [tenantId]
      }),
      db.execute({
        sql: `SELECT mm.customer_id, mg.id as mess_id, mg.group_name 
              FROM MessMember mm
              JOIN MessGroup mg ON mm.mess_id = mg.id
              WHERE mm.is_active = 1
                AND mg.id NOT IN (SELECT id FROM DisbandedMessGroup)
              UNION
              SELECT c.id as customer_id, mg.id as mess_id, mg.group_name
              FROM Customer c
              JOIN MessGroup mg ON c.mess_id = mg.id
              WHERE c.mess_id IS NOT NULL AND c.mess_id != ''
                AND mg.id NOT IN (SELECT id FROM DisbandedMessGroup)
                AND NOT EXISTS (SELECT 1 FROM MessMember WHERE customer_id = c.id)
              ORDER BY group_name ASC`,
        args: []
      }).catch(() => ({ rows: [] })),
      db.execute({
        sql: `SELECT mess_id, ROUND(COALESCE(SUM(amount), 0), 3) as totalBalance, COUNT(DISTINCT customerId) as memberCount
              FROM KhataLedger
              WHERE mess_id IS NOT NULL AND mess_id != '' AND type != 'VOIDED'
              GROUP BY mess_id`,
        args: []
      }).catch(() => ({ rows: [] })),
      db.execute({
        sql: `SELECT customerId, ROUND(COALESCE(SUM(amount), 0), 3) as messShare
              FROM KhataLedger
              WHERE mess_id IS NOT NULL AND mess_id != '' AND type != 'VOIDED'
              GROUP BY customerId`,
        args: []
      }).catch(() => ({ rows: [] })),
      db.execute({
        sql: `SELECT customerId, mess_id, ROUND(COALESCE(SUM(amount), 0), 3) as messShare
              FROM KhataLedger
              WHERE mess_id IS NOT NULL AND mess_id != '' AND type != 'VOIDED'
              GROUP BY customerId, mess_id`,
        args: []
      }).catch(() => ({ rows: [] })),
      fetchCustomerPersonalBalanceMap(db),
      fetchNfcCardMapEdge(db)
    ]);

    const messGroupStatsMap = new Map<string, { totalBalance: number; memberCount: number }>();
    for (const r of (mTotRes.rows || [])) {
      messGroupStatsMap.set(String(r.mess_id), {
        totalBalance: Number(r.totalBalance || 0),
        memberCount: Number(r.memberCount || 0)
      });
    }

    const activeRosterCountMap = new Map<string, number>();
    for (const r of (mmRes.rows || [])) {
      const mId = String(r.mess_id || '');
      if (mId) activeRosterCountMap.set(mId, (activeRosterCountMap.get(mId) || 0) + 1);
    }

    const customerMessShareMap = new Map<string, number>();
    for (const r of (mShareRes.rows || [])) {
      customerMessShareMap.set(String(r.customerId), Number(r.messShare || 0));
    }

    const customerPerMessShareMap = new Map<string, number>();
    for (const r of (mPerMessShareRes.rows || [])) {
      customerPerMessShareMap.set(`${String(r.customerId)}:${String(r.mess_id)}`, Number(r.messShare || 0));
    }

    const messMemberMap = new Map<string, any[]>();
    for (const r of (mmRes.rows || [])) {
      const cId = String(r.customer_id);
      const mId = String(r.mess_id);
      const stats = messGroupStatsMap.get(mId);
      const rosterCount = activeRosterCountMap.get(mId) || stats?.memberCount || 1;
      const gTotal = stats ? stats.totalBalance : 0;
      const myShare = customerPerMessShareMap.get(`${cId}:${mId}`) ?? (rosterCount > 0 ? Number((gTotal / rosterCount).toFixed(3)) : 0);
      if (!messMemberMap.has(cId)) messMemberMap.set(cId, []);
      messMemberMap.get(cId)!.push({
        id: mId,
        group_name: String(r.group_name),
        name: String(r.group_name),
        totalBalance: gTotal,
        groupTotal: gTotal,
        balance: gTotal,
        memberCount: rosterCount,
        memberShare: myShare,
        myShare
      });
    }

    const customers = res.rows.map(r => {
      const balance = Number(r.balance ?? 0);
      const rawLimit = Number(r.credit_limit);
      const limit = rawLimit > 0 ? rawLimit : 30.0;
      const cId = String(r.id);

      const customerMesses = messMemberMap.get(cId) || [];
      const messNames = customerMesses.map(m => m.group_name).join(', ');
      const messIds = customerMesses.map(m => m.id);
      const primaryMessId = customerMesses[0]?.id || null;
      const groupStats = primaryMessId ? messGroupStatsMap.get(primaryMessId) : null;
      const messGroupTotal = groupStats ? groupStats.totalBalance : 0;
      const messMemberCount = groupStats ? groupStats.memberCount : (customerMesses.length || 1);
      const messShare = customerMessShareMap.get(cId) ?? 0;
      const depInCredit = (r.card_deposit_status === 'IN_CREDIT' || r.card_deposit_status === 'DEFERRED_CREDIT' || r.card_deposit_status === 'DEFERRED_PAYDAY')
        ? Number(r.card_deposit_amount || 0)
        : 0;
      const personalBalance = Math.max(0, Number((pShareMap.get(cId) ?? Math.max(0, balance - messShare - depInCredit)).toFixed(3)));
      const cardMeta = resolveEdgeCustomerCardMeta(r, nfcCardMap.get(cId) || []);

      return {
        ...r,
        ...cardMeta,
        messes: customerMesses,
        mess_ids: messIds,
        hasMessGroup: customerMesses.length > 0 || !!primaryMessId,
        isDual: customerMesses.length > 0 || !!primaryMessId,
        isMultiMess: customerMesses.length > 1,
        messName: messNames || null,
        mess_name: messNames || null,
        mess_id: primaryMessId,
        messGroupTotal,
        mess_group_total: messGroupTotal,
        messTotal: messGroupTotal,
        mess_total: messGroupTotal,
        messMemberCount,
        currentBalance: balance,
        balance: balance,
        personalBalance,
        messShare,
        depositInCredit: depInCredit,
        card_deposit_amount: Number(r.card_deposit_amount || 0),
        depositAmount: Number(r.card_deposit_amount || 0),
        card_deposit_status: r.card_deposit_status || 'NONE',
        depositStatus: r.card_deposit_status || 'NONE',
        creditLimit: limit,
        credit_limit: limit,
        isOverLimit: balance > limit
      };
    });

    return c.json({ success: true, count: customers.length, customers });
  } catch (err: any) {
    return c.json({ error: 'Failed to fetch customers', details: err?.message }, 500);
  }
});

/**
 * Single Customer Live Snapshot & Freeze Verification (Parity with LAN /api/customers/:id)
 */
khataRouter.get('/customers/:id', async (c) => {
  const db = getRequestDb(c);
  const tenantId = c.get('tenantId') || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01';
  const rawId = String(c.req.param('id') || '').trim();
  if (!rawId) {
    return c.json({ success: false, error: 'Missing customer ID' }, 400);
  }

  const isFlagship = tenantId === 'tenant_askar_01' || tenantId === 'tenant_1';
  const tenantPredicate = isFlagship
    ? `(c.tenantId = ? OR c.tenantId = 'tenant_1' OR c.tenantId = 'tenant_askar_01' OR c.tenantId IS NULL)`
    : `c.tenantId = ?`;

  try {
    const custRes = await db.execute({
      sql: `SELECT c.id, c.name, c.phone, c.cpr, c.balance, c.balance AS currentBalance,
                   c.credit_limit, c.credit_limit AS creditLimit,
                   c.is_active, c.is_active AS isActive,
                   COALESCE(c.is_frozen, 0) AS is_frozen, c.freeze_reason,
                   c.nfcCardId, c.nfcCardId AS cardUid, c.mess_id,
                   mg.group_name AS messName, mg.group_name AS mess_name, c.createdAt,
                   COALESCE(c.card_deposit_amount, 0.0) AS card_deposit_amount,
                   COALESCE(c.card_deposit_amount, 0.0) AS depositAmount,
                   COALESCE(c.card_deposit_status, 'NONE') AS card_deposit_status,
                   c.card_deposit_receipt_no,
                   c.card_deposit_date,
                   COALESCE(c.card_type, 'PHYSICAL_NFC') AS card_type
            FROM Customer c
            LEFT JOIN MessGroup mg ON c.mess_id = mg.id
            WHERE c.id = ? AND ${tenantPredicate}
            LIMIT 1`,
      args: [rawId, tenantId]
    });

    const row = custRes.rows?.[0];
    if (!row) {
      return c.json({ success: false, error: 'Customer not found' }, 404);
    }

    const cId = String(row.id);
    const [mmRes, nfcRes, pSumRes, mShareRes] = await Promise.all([
      db.execute({
        sql: `SELECT mm.mess_id, mg.group_name
              FROM MessMember mm
              JOIN MessGroup mg ON mm.mess_id = mg.id
              WHERE mm.customer_id = ? AND mm.is_active = 1
                AND mg.id NOT IN (SELECT id FROM DisbandedMessGroup)
              UNION
              SELECT mg.id AS mess_id, mg.group_name
              FROM Customer c2
              JOIN MessGroup mg ON c2.mess_id = mg.id
              WHERE c2.id = ? AND c2.mess_id IS NOT NULL AND c2.mess_id != ''
                AND mg.id NOT IN (SELECT id FROM DisbandedMessGroup)
                AND NOT EXISTS (SELECT 1 FROM MessMember WHERE customer_id = c2.id)
              ORDER BY group_name ASC`,
        args: [cId, cId]
      }).catch(() => ({ rows: [] })),
      db.execute({
        sql: `SELECT tag_id FROM NfcCard WHERE customer_id = ?`,
        args: [cId]
      }).catch(() => ({ rows: [] })),
      db.execute({
        sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) AS personalBalance
              FROM KhataLedger
              WHERE customerId = ?
                AND (mess_id IS NULL OR mess_id = '')
                AND type NOT IN ('VOIDED', 'CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND')
                AND COALESCE(subledger_type, '') NOT IN ('DEPOSIT', 'DEPOSIT_DEFERRED', 'CASH_ADVANCE')
                AND COALESCE(reference, '') NOT LIKE '%DEP-%'`,
        args: [cId]
      }).catch(() => ({ rows: [] })),
      db.execute({
        sql: `SELECT mess_id, ROUND(COALESCE(SUM(amount), 0), 3) AS messShare
              FROM KhataLedger
              WHERE customerId = ? AND mess_id IS NOT NULL AND mess_id != '' AND type != 'VOIDED'
              GROUP BY mess_id`,
        args: [cId]
      }).catch(() => ({ rows: [] }))
    ]);

    const perMessShare = new Map<string, number>();
    let totalMessShare = 0;
    for (const r of (mShareRes.rows || [])) {
      const sh = Number(r.messShare || 0);
      if (r.mess_id) perMessShare.set(String(r.mess_id), sh);
      totalMessShare += sh;
    }

    const messes = await Promise.all(
      (mmRes.rows || []).map(async (m: any) => {
        const mId = String(m.mess_id);
        const [totRes, cntRes] = await Promise.all([
          db.execute({
            sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) AS totalBalance FROM KhataLedger WHERE mess_id = ? AND type != 'VOIDED'`,
            args: [mId]
          }).catch(() => ({ rows: [] })),
          db.execute({
            sql: `SELECT COUNT(DISTINCT customer_id) AS cnt FROM MessMember WHERE mess_id = ? AND is_active = 1`,
            args: [mId]
          }).catch(() => ({ rows: [] }))
        ]);
        const gTotal = Number(totRes.rows?.[0]?.totalBalance || 0);
        const mCount = Math.max(1, Number(cntRes.rows?.[0]?.cnt || 1));
        const myShare = perMessShare.get(mId) ?? Number((gTotal / mCount).toFixed(3));
        return {
          id: mId,
          group_name: String(m.group_name),
          name: String(m.group_name),
          totalBalance: gTotal,
          groupTotal: gTotal,
          balance: gTotal,
          memberCount: mCount,
          memberShare: myShare,
          myShare
        };
      })
    );

    const balance = Number(row.balance ?? 0);
    const rawLimit = Number(row.credit_limit);
    const limit = rawLimit > 0 ? rawLimit : 30.0;
    const depInCredit = (row.card_deposit_status === 'IN_CREDIT' || row.card_deposit_status === 'DEFERRED_CREDIT' || row.card_deposit_status === 'DEFERRED_PAYDAY')
      ? Number(row.card_deposit_amount || 0)
      : 0;
    const personalBalRaw = pSumRes.rows?.[0]?.personalBalance;
    const personalBalance = Math.max(0, Number((personalBalRaw !== undefined && personalBalRaw !== null ? Number(personalBalRaw) : Math.max(0, balance - totalMessShare - depInCredit)).toFixed(3)));
    const linkedTags = (nfcRes.rows || []).map((n: any) => String(n.tag_id || '')).filter(Boolean);
    const cardMeta = resolveEdgeCustomerCardMeta(row, linkedTags);
    const isFrozen = Number(row.is_frozen) === 1 || Number(row.is_active) === 0;
    const primaryMess = messes[0] || null;

    const customer = {
      ...row,
      ...cardMeta,
      messes,
      mess_ids: messes.map((m) => m.id),
      hasMessGroup: messes.length > 0 || Boolean(row.mess_id),
      isDual: messes.length > 0 || Boolean(row.mess_id),
      isMultiMess: messes.length > 1,
      messName: messes.map((m) => m.group_name).join(', ') || row.messName || null,
      mess_name: messes.map((m) => m.group_name).join(', ') || row.mess_name || null,
      mess_id: primaryMess?.id || row.mess_id || null,
      messGroupTotal: primaryMess?.totalBalance || 0,
      mess_group_total: primaryMess?.totalBalance || 0,
      messTotal: primaryMess?.totalBalance || 0,
      mess_total: primaryMess?.totalBalance || 0,
      messMemberCount: primaryMess?.memberCount || 0,
      currentBalance: balance,
      balance,
      personalBalance,
      messShare: Number(totalMessShare.toFixed(3)),
      depositInCredit: depInCredit,
      card_deposit_amount: Number(row.card_deposit_amount || 0),
      depositAmount: Number(row.card_deposit_amount || 0),
      card_deposit_status: row.card_deposit_status || 'NONE',
      depositStatus: row.card_deposit_status || 'NONE',
      creditLimit: limit,
      credit_limit: limit,
      isOverLimit: balance > limit,
      is_frozen: isFrozen ? 1 : 0,
      isFrozen,
      is_active: Number(row.is_active ?? 1),
      isActive: Number(row.is_active ?? 1) !== 0
    };

    return c.json({ success: true, customer, ...customer });
  } catch (err: any) {
    return c.json({ success: false, error: 'Failed to fetch customer', details: err?.message }, 500);
  }
});

/**
 * Khata Ledger List (Serves /khata/ledger and /ledger)
 */
async function getKhataLedger(c: any) {
  const db = getRequestDb(c);
  const tenantId = c.get('tenantId') || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01';
  const sort = c.req.query('sort') || 'highest';

  let orderBy = 'c.balance DESC';
  if (sort === 'lowest') orderBy = 'c.balance ASC';
  else if (sort === 'alpha' || sort === 'name') orderBy = 'c.name ASC';
  else if (sort === 'recent') orderBy = 'c.updatedAt DESC';

  const onlyDebtors = c.req.query('onlyDebtors') === 'true';
  const debtorClause = onlyDebtors ? 'AND c.balance > 0' : '';

  try {
    const [res, mmRes, mTotRes, mShareRes, pShareMap, nfcCardMap] = await Promise.all([
      db.execute({
        sql: `SELECT c.id, c.name, c.phone, c.cpr, c.balance, c.balance AS currentBalance, c.credit_limit, c.credit_limit AS creditLimit, 
                     c.is_active, c.is_active AS isActive, c.nfcCardId, c.nfcCardId AS cardUid, c.mess_id, 
                     mg.group_name AS messName, mg.group_name AS mess_name, c.createdAt, c.updatedAt,
                     COALESCE(c.card_deposit_amount, 0.0) AS card_deposit_amount,
                     COALESCE(c.card_deposit_amount, 0.0) AS depositAmount,
                     COALESCE(c.card_deposit_status, 'NONE') AS card_deposit_status,
                     c.card_deposit_receipt_no,
                     c.card_deposit_date,
                     COALESCE(c.card_type, 'PHYSICAL_NFC') AS card_type
              FROM Customer c
              LEFT JOIN MessGroup mg ON c.mess_id = mg.id
              WHERE (c.tenantId = ? OR c.tenantId = 'tenant_1' OR c.tenantId = 'tenant_askar_01' OR c.tenantId IS NULL)
                AND (c.is_active = 1 OR c.is_active IS NULL) ${debtorClause}
              ORDER BY ${orderBy}`,
        args: [tenantId]
      }),
      db.execute({
        sql: `SELECT mm.customer_id, mg.id as mess_id, mg.group_name 
              FROM MessMember mm
              JOIN MessGroup mg ON mm.mess_id = mg.id
              WHERE mm.is_active = 1
                AND mg.id NOT IN (SELECT id FROM DisbandedMessGroup)
              UNION
              SELECT c.id as customer_id, mg.id as mess_id, mg.group_name
              FROM Customer c
              JOIN MessGroup mg ON c.mess_id = mg.id
              WHERE c.mess_id IS NOT NULL AND c.mess_id != ''
                AND mg.id NOT IN (SELECT id FROM DisbandedMessGroup)
                AND NOT EXISTS (SELECT 1 FROM MessMember WHERE customer_id = c.id)
              ORDER BY group_name ASC`,
        args: []
      }).catch(() => ({ rows: [] })),
      db.execute({
        sql: `SELECT mess_id, ROUND(COALESCE(SUM(amount), 0), 3) as totalBalance, COUNT(DISTINCT customerId) as memberCount
              FROM KhataLedger
              WHERE mess_id IS NOT NULL AND mess_id != '' AND type != 'VOIDED'
              GROUP BY mess_id`,
        args: []
      }).catch(() => ({ rows: [] })),
      db.execute({
        sql: `SELECT customerId, ROUND(COALESCE(SUM(amount), 0), 3) as messShare
              FROM KhataLedger
              WHERE mess_id IS NOT NULL AND mess_id != '' AND type != 'VOIDED'
              GROUP BY customerId`,
        args: []
      }).catch(() => ({ rows: [] })),
      fetchCustomerPersonalBalanceMap(db),
      fetchNfcCardMapEdge(db)
    ]);

    const messGroupStatsMap = new Map<string, { totalBalance: number; memberCount: number }>();
    for (const r of (mTotRes.rows || [])) {
      messGroupStatsMap.set(String(r.mess_id), {
        totalBalance: Number(r.totalBalance || 0),
        memberCount: Number(r.memberCount || 0)
      });
    }

    const customerMessShareMap = new Map<string, number>();
    for (const r of (mShareRes.rows || [])) {
      customerMessShareMap.set(String(r.customerId), Number(r.messShare || 0));
    }

    const messMemberMap = new Map<string, { id: string; group_name: string }[]>();
    for (const r of (mmRes.rows || [])) {
      const cId = String(r.customer_id);
      if (!messMemberMap.has(cId)) messMemberMap.set(cId, []);
      messMemberMap.get(cId)!.push({ id: String(r.mess_id), group_name: String(r.group_name) });
    }

    const customers = res.rows.map(r => {
      const balance = Number(r.balance ?? 0);
      const rawLimit = Number(r.credit_limit);
      const limit = rawLimit > 0 ? rawLimit : 30.0;
      const cId = String(r.id);

      const customerMesses = messMemberMap.get(cId) || [];
      const messNames = customerMesses.map(m => m.group_name).join(', ');
      const messIds = customerMesses.map(m => m.id);
      const primaryMessId = customerMesses[0]?.id || null;
      const groupStats = primaryMessId ? messGroupStatsMap.get(primaryMessId) : null;
      const messGroupTotal = groupStats ? groupStats.totalBalance : 0;
      const messMemberCount = groupStats ? groupStats.memberCount : (customerMesses.length || 1);
      const messShare = customerMessShareMap.get(cId) ?? 0;
      const depInCredit = (r.card_deposit_status === 'IN_CREDIT' || r.card_deposit_status === 'DEFERRED_CREDIT' || r.card_deposit_status === 'DEFERRED_PAYDAY')
        ? Number(r.card_deposit_amount || 0)
        : 0;
      const personalBalance = Math.max(0, Number((pShareMap.get(cId) ?? Math.max(0, balance - messShare - depInCredit)).toFixed(3)));
      const cardMeta = resolveEdgeCustomerCardMeta(r, nfcCardMap.get(cId) || []);

      return {
        ...r,
        ...cardMeta,
        messes: customerMesses,
        mess_ids: messIds,
        hasMessGroup: customerMesses.length > 0 || !!primaryMessId,
        isDual: customerMesses.length > 0 || !!primaryMessId,
        isMultiMess: customerMesses.length > 1,
        messName: messNames || null,
        mess_name: messNames || null,
        mess_id: primaryMessId,
        messGroupTotal,
        mess_group_total: messGroupTotal,
        messTotal: messGroupTotal,
        mess_total: messGroupTotal,
        messMemberCount,
        currentBalance: balance,
        balance: balance,
        personalBalance,
        messShare,
        depositInCredit: depInCredit,
        card_deposit_amount: Number(r.card_deposit_amount || 0),
        depositAmount: Number(r.card_deposit_amount || 0),
        card_deposit_status: r.card_deposit_status || 'NONE',
        depositStatus: r.card_deposit_status || 'NONE',
        creditLimit: limit,
        credit_limit: limit,
        isOverLimit: balance > limit
      };
    });

    return c.json({ success: true, count: customers.length, customers });
  } catch (err: any) {
    return c.json({ error: 'Failed to fetch khata ledger', details: err?.message }, 500);
  }
}

khataRouter.get('/ledger', getKhataLedger);
khataRouter.get('/khata/ledger', getKhataLedger);

/**
 * Master Khata Activity Journal (Credit Sales, Payments In, Settlements, and Net Cashflow)
 */
async function getKhataJournal(c: any) {
  const db = getRequestDb(c);
  const type = c.req.query('type') || 'ALL';
  const startDate = c.req.query('startDate');
  const endDate = c.req.query('endDate');
  const period = c.req.query('period') || 'day';
  const search = c.req.query('search') || '';
  const limit = Math.min(Math.max(parseInt(c.req.query('limit') || '100', 10) || 100, 1), 500);
  const offset = Math.max(parseInt(c.req.query('offset') || '0', 10) || 0, 0);

  const { startIso, endIso, startDateStr, endDateStr } = getRegionalPeriodRange(period, startDate, endDate);

  const includeVoids = c.req.query('includeVoids') === 'true' || c.req.query('includeVoids') === '1';
  const whereClauses = [
    "((kl.timestamp BETWEEN ? AND ?) OR (datetime(kl.timestamp) BETWEEN datetime(?) AND datetime(?)))",
    includeVoids
      ? "(COALESCE(kl.reference, '') NOT LIKE 'Mess Equal Split Rebalance%')"
      : "(COALESCE(kl.reference, '') NOT LIKE 'VOID Reversal%' AND COALESCE(kl.reference, '') NOT LIKE 'Mess Equal Split Rebalance%' AND COALESCE(kl.type, '') NOT IN ('VOIDED', 'VOID_REVERSAL', 'VOID') AND COALESCE(kl.reference, '') NOT LIKE 'VOIDED-%' AND COALESCE(kl.reference, '') NOT LIKE 'VOID-%' AND NOT (kl.sale_id IS NOT NULL AND EXISTS (SELECT 1 FROM Sale s WHERE s.id = kl.sale_id AND UPPER(COALESCE(s.status, '')) = 'VOIDED')))"
  ];
  const baseArgs = [startIso, endIso, startIso, endIso];

  const upperType = String(type || 'ALL').toUpperCase();
  if (upperType === 'PAYMENT' || upperType === 'PAYMENT_IN') {
    whereClauses.push("(kl.type IN ('PAYMENT', 'PAYMENT_IN') OR kl.amount < 0)");
  } else if (upperType === 'SALE' || upperType === 'CREDIT') {
    whereClauses.push("(kl.type IN ('SALE', 'CHARGE') OR (kl.amount > 0 AND kl.type NOT IN ('CARD_DEPOSIT', 'DEPOSIT', 'OPENING_BALANCE')))");
  } else if (upperType === 'DEPOSIT') {
    whereClauses.push("(kl.type = 'CARD_DEPOSIT' OR kl.reference LIKE '%Deposit%')");
  }

  const searchArgs: any[] = [];
  const cleanSearch = String(search || '').trim();
  if (cleanSearch) {
    whereClauses.push("(c.name LIKE ? OR c.phone LIKE ? OR c.cpr LIKE ? OR kl.reference LIKE ? OR kl.id LIKE ? OR mg.group_name LIKE ?)");
    const pattern = `%${cleanSearch}%`;
    searchArgs.push(pattern, pattern, pattern, pattern, pattern, pattern);
  }

  const fullWhere = whereClauses.join(' AND ');

  try {
    const activeNonVoidPredicate = "(COALESCE(kl.type, '') NOT IN ('CARD_DEPOSIT', 'DEPOSIT', 'OPENING_BALANCE', 'VOIDED', 'VOID_REVERSAL', 'VOID') AND COALESCE(kl.reference, '') NOT LIKE 'VOIDED-%' AND COALESCE(kl.reference, '') NOT LIKE 'VOID-%' AND COALESCE(kl.reference, '') NOT LIKE 'VOID Reversal%' AND NOT (kl.sale_id IS NOT NULL AND EXISTS (SELECT 1 FROM Sale s WHERE s.id = kl.sale_id AND UPPER(COALESCE(s.status, '')) = 'VOIDED')))";
    const summarySql = `
      SELECT 
        ROUND(COALESCE(SUM(CASE WHEN ${activeNonVoidPredicate} AND (kl.type IN ('SALE', 'CHARGE') OR kl.amount > 0) THEN kl.amount ELSE 0 END), 0), 3) AS totalCreditIssued,
        COUNT(CASE WHEN ${activeNonVoidPredicate} AND (kl.type IN ('SALE', 'CHARGE') OR kl.amount > 0) THEN 1 END) AS creditCount,
        ROUND(COALESCE(SUM(CASE WHEN ${activeNonVoidPredicate} AND (kl.type IN ('PAYMENT', 'PAYMENT_IN') OR kl.amount < 0) THEN ABS(kl.amount) ELSE 0 END), 0), 3) AS totalPaymentsCollected,
        COUNT(CASE WHEN ${activeNonVoidPredicate} AND (kl.type IN ('PAYMENT', 'PAYMENT_IN') OR kl.amount < 0) THEN 1 END) AS paymentCount,
        ROUND(COALESCE(SUM(CASE WHEN kl.type = 'CARD_DEPOSIT' THEN kl.amount ELSE 0 END), 0), 3) AS totalDeposits,
        COUNT(CASE WHEN kl.type = 'CARD_DEPOSIT' THEN 1 END) AS depositCount,
        COUNT(DISTINCT kl.customerId) AS uniquePartiesCount,
        COUNT(kl.id) AS totalEntries
      FROM KhataLedger kl
      LEFT JOIN Customer c ON kl.customerId = c.id
      LEFT JOIN MessGroup mg ON kl.mess_id = mg.id
      WHERE ${fullWhere}
    `;

    const summaryRes = await db.execute({
      sql: summarySql,
      args: [...baseArgs, ...searchArgs]
    });

    const rawSummary: any = summaryRes.rows?.[0] || {};
    const totalCredit = Number(rawSummary.totalCreditIssued || 0);
    const totalPayments = Number(rawSummary.totalPaymentsCollected || 0);
    const netKhataFlow = Number((totalPayments - totalCredit).toFixed(3));
    const recoveryRate = totalCredit > 0 ? Number(((totalPayments / totalCredit) * 100).toFixed(1)) : 100.0;

    const txSql = `
      SELECT 
        kl.id,
        kl.customerId,
        kl.type,
        kl.amount,
        kl.reference,
        kl.running_balance,
        kl.timestamp,
        kl.created_at,
        kl.sale_id,
        kl.mess_id,
        kl.group_total,
        kl.member_count,
        kl.subledger_type,
        c.name AS customerName,
        c.phone AS customerPhone,
        c.cpr AS customerCpr,
        mg.group_name AS messGroupName
      FROM KhataLedger kl
      LEFT JOIN Customer c ON kl.customerId = c.id
      LEFT JOIN MessGroup mg ON kl.mess_id = mg.id
      WHERE ${fullWhere}
      ORDER BY kl.timestamp DESC
      LIMIT ? OFFSET ?
    `;

    const txRes = await db.execute({
      sql: txSql,
      args: [...baseArgs, ...searchArgs, limit, offset]
    });

    const isJournalRowVoided = await buildVoidedEntryMatcher(db, txRes.rows || []);
    const transactions = (txRes.rows || []).map((row: any) => {
      const isVoided = isJournalRowVoided(row);
      const isPayment = row.type === 'PAYMENT' || row.type === 'PAYMENT_IN' || row.amount < 0;
      const isDeposit = row.type === 'CARD_DEPOSIT' || (row.reference && String(row.reference).includes('Deposit'));
      const direction = isPayment ? 'IN' : 'OUT';
      const displayType = isVoided ? 'VOIDED' : (isDeposit ? 'CARD_DEPOSIT' : (isPayment ? 'PAYMENT_IN' : 'CREDIT_SALE'));

      return {
        id: row.id,
        customerId: row.customerId,
        customerName: row.customerName || 'Walk-in / Unknown',
        customerPhone: row.customerPhone,
        customerCpr: row.customerCpr,
        messGroupName: row.messGroupName,
        type: displayType,
        rawType: row.type,
        isVoided,
        status: isVoided ? 'VOIDED' : 'COMPLETED',
        direction,
        amount: Math.abs(Number(row.amount || 0)),
        signedAmount: Number(row.amount || 0),
        reference: row.reference || (isPayment ? 'Cash Settlement' : 'Khata Credit Sale'),
        runningBalance: row.running_balance != null ? Number(row.running_balance) : null,
        saleId: row.sale_id,
        messId: row.mess_id,
        timestamp: row.timestamp || row.created_at,
        subledgerType: row.subledger_type || 'PERSONAL'
      };
    });

    return c.json({
      success: true,
      period: {
        requested: period,
        startIso,
        endIso,
        startDate: startDateStr,
        endDate: endDateStr
      },
      summary: {
        totalCreditIssued: totalCredit,
        creditCount: Number(rawSummary.creditCount || 0),
        totalPaymentsCollected: totalPayments,
        paymentCount: Number(rawSummary.paymentCount || 0),
        totalDeposits: Number(rawSummary.totalDeposits || 0),
        depositCount: Number(rawSummary.depositCount || 0),
        netKhataFlow,
        recoveryRate,
        uniquePartiesCount: Number(rawSummary.uniquePartiesCount || 0),
        totalEntries: Number(rawSummary.totalEntries || 0)
      },
      pagination: {
        limit,
        offset,
        count: transactions.length,
        total: Number(rawSummary.totalEntries || 0)
      },
      transactions
    });
  } catch (err: any) {
    return c.json({ error: 'Failed to fetch khata journal', details: err?.message }, 500);
  }
}

khataRouter.get('/journal', getKhataJournal);
khataRouter.get('/khata/journal', getKhataJournal);

// Claims compatibility
khataRouter.get('/claims/pending', (c) => c.json({ success: true, claims: [] }));
khataRouter.get('/khata/claims/pending', (c) => c.json({ success: true, claims: [] }));

/**
 * High-Speed NFC Tag Resolution (Serves both /customers/nfc/:uid and /customers/by-card/:uid)
 * Supports Personal Cards, Mess Group Shared Cards, and Dual Cards with Roster Splitting
 */
async function resolveCustomerByCard(c: any) {
  const db = getRequestDb(c);
  const rawParam = c.req.param('uid') || '';
  let cleanInput = '';
  try {
    cleanInput = decodeURIComponent(rawParam).trim();
  } catch {
    cleanInput = rawParam.trim();
  }

  // Strip canonical AKC-/AKP: prefixes, PWA /tab/<id>?akp=1 URLs, or legacy KHATA/CUST tokens
  const tabMatch = cleanInput.match(/\/tab\/([^/?#]+)/i);
  if (tabMatch && tabMatch[1]) {
    cleanInput = decodeURIComponent(tabMatch[1]).trim();
  } else if (cleanInput.toUpperCase().startsWith('AKC-') || cleanInput.toUpperCase().startsWith('AKC:')) {
    cleanInput = cleanInput.slice(4).trim();
  } else if (cleanInput.toUpperCase().startsWith('AKP:') || cleanInput.toUpperCase().startsWith('AKP-')) {
    const parts = cleanInput.slice(4).trim().split(':').filter(Boolean);
    cleanInput = (parts.length > 1 ? parts[parts.length - 1] : cleanInput.slice(4)).trim();
  } else if (cleanInput.toUpperCase().startsWith('KHATA:') || cleanInput.toUpperCase().startsWith('KHATA-')) {
    cleanInput = cleanInput.slice(6).trim().replace(/^(.+)-(\d{4})$/, '$1');
  } else if (cleanInput.toUpperCase().startsWith('KHATA')) {
    cleanInput = cleanInput.slice(5).trim();
  } else if (cleanInput.toUpperCase().startsWith('CUST-') || cleanInput.toUpperCase().startsWith('CUST:')) {
    cleanInput = cleanInput.slice(5).trim();
  } else if (cleanInput.toUpperCase().startsWith('CUST')) {
    cleanInput = cleanInput.slice(4).trim();
  }
  cleanInput = cleanInput.replace(/^#+|#+$/g, '');

  const uid = normalizeNfcUid(cleanInput);
  const cleanNoColon = stripNfcSeparators(uid);

  try {
    let customerId: string | null = null;
    let messId: string | null = null;
    let cardType = 'PERSONAL';

    // 0. Direct UUID, ID, CPR, Phone, or Access Token lookup (Digital Khata Pass / PWA QR Code)
    try {
      const digitsOnly = cleanInput.replace(/\D/g, '');
      const withPlus973 = digitsOnly.length >= 8 ? `+973${digitsOnly.slice(-8)}` : cleanInput;
      const withoutPlus = digitsOnly.length >= 8 ? digitsOnly.slice(-8) : cleanInput;

      const directCust = await db.execute({
        sql: `SELECT id, mess_id FROM Customer 
              WHERE id = ? 
                 OR LOWER(id) = LOWER(?) 
                 OR (LENGTH(?) >= 6 AND LOWER(id) LIKE LOWER(?) || '%')
                 OR phone = ? 
                 OR phone = ?
                 OR phone = ?
                 OR (LENGTH(?) >= 8 AND phone LIKE '%' || ?)
                 OR access_token = ? 
                 OR cpr = ?
                 OR (LENGTH(?) >= 7 AND cpr LIKE '%' || ?)
              LIMIT 1`,
        args: [
          cleanInput, 
          cleanInput, 
          cleanInput, cleanInput,
          cleanInput, 
          withPlus973, 
          withoutPlus, 
          withoutPlus, withoutPlus,
          cleanInput, 
          cleanInput,
          digitsOnly, digitsOnly
        ]
      });
      if (directCust.rows && directCust.rows.length > 0) {
        customerId = directCust.rows[0].id as string;
        messId = (directCust.rows[0].mess_id as string) || null;
      }
    } catch (err: any) {
      console.warn('Direct customer pass lookup note:', err?.message);
    }

    // 0.5 Direct Mess Group lookup (if group ID or Mess QR was scanned)
    if (!customerId) {
      try {
        const directGroup = await db.execute({
          sql: `SELECT id, group_name FROM MessGroup WHERE id = ? OR LOWER(id) = LOWER(?) LIMIT 1`,
          args: [cleanInput, cleanInput]
        });
        if (directGroup.rows && directGroup.rows.length > 0) {
          messId = directGroup.rows[0].id as string;
          cardType = 'MESS';
        }
      } catch { }
    }

    // 1. Try NfcCard table
    if (!customerId && !messId) {
      const cardRes = await db.execute({
        sql: `SELECT customer_id, card_type, mess_id 
              FROM NfcCard 
              WHERE UPPER(tag_id) = ? OR REPLACE(UPPER(tag_id), ':', '') = ? LIMIT 1`,
        args: [uid, cleanNoColon]
      });

      if (cardRes.rows.length > 0) {
        customerId = cardRes.rows[0].customer_id as string;
        messId = cardRes.rows[0].mess_id as string;
        cardType = ((cardRes.rows[0].card_type as string) || 'PERSONAL').toUpperCase();
      }
    }

    // 2. If it is a MESS card or has mess_id without customer_id, resolve the Mess Group!
    if (messId && (!customerId || cardType === 'MESS')) {
      const groupRes = await db.execute({
        sql: `SELECT id, group_name FROM MessGroup WHERE id = ? LIMIT 1`,
        args: [messId]
      });

      if (groupRes.rows && groupRes.rows.length > 0) {
        const group = groupRes.rows[0];
        const membersRes = await db.execute({
          sql: `SELECT id, name, phone, cpr, balance FROM Customer WHERE mess_id = ?`,
          args: [messId]
        });
        const members = membersRes.rows.map(m => ({
          ...m,
          balance: Number(m.balance ?? 0)
        }));
        const totalGroupBalance = members.reduce((sum, m) => sum + m.balance, 0);

        return c.json({
          success: true,
          customer: {
            id: group.id,
            name: group.group_name,
            group_name: group.group_name,
            isMess: true,
            hasMessGroup: true,
            isDual: false,
            card_type: 'MESS',
            balance: totalGroupBalance,
            currentBalance: totalGroupBalance,
            creditLimit: 500.0,
            credit_limit: 500.0,
            cardUid: uid,
            memberCount: members.length,
            members,
            isOverLimit: totalGroupBalance > 500.0
          }
        });
      }
    }

    // 3. Fallback to Customer.nfcCardId
    if (!customerId) {
      const custCheck = await db.execute({
        sql: `SELECT id, mess_id FROM Customer 
              WHERE UPPER(nfcCardId) = ? OR REPLACE(UPPER(nfcCardId), ':', '') = ? LIMIT 1`,
        args: [uid, cleanNoColon]
      });
      if (custCheck.rows && custCheck.rows.length > 0) {
        customerId = custCheck.rows[0].id as string;
        if (!messId) messId = (custCheck.rows[0].mess_id as string) || null;
      }
    }

    if (!customerId) {
      return c.json({ error: 'NFC card not assigned to any customer or mess group', uid: cleanInput }, 404);
    }

    const customerRes = await db.execute({
      sql: `SELECT id, name, phone, cpr, balance, credit_limit, is_active, nfcCardId, mess_id,
                   COALESCE(card_deposit_amount, 0.0) AS card_deposit_amount,
                   COALESCE(card_deposit_status, 'NONE') AS card_deposit_status,
                   card_deposit_receipt_no, card_deposit_date
            FROM Customer WHERE id = ? LIMIT 1`,
      args: [customerId]
    });

    if (!customerRes.rows || customerRes.rows.length === 0) {
      return c.json({ error: 'Customer record missing' }, 404);
    }

    const row = customerRes.rows[0];
    const balance = Number(row.balance ?? 0);
    const rawLimit = Number(row.credit_limit);
    const limit = rawLimit > 0 ? rawLimit : 30.0;
    // Look up all messes this customer belongs to (from MessMember junction table and legacy mess_id)
    let customerMesses: any[] = [];
    let linkedTags: string[] = [];
    let totalMessShare = 0;
    let personalFromLedger: number | null = null;
    try {
      const [mmRes, nfcTagRes, totMessShareRes, personalRes] = await Promise.all([
        db.execute({
          sql: `SELECT DISTINCT g.id, g.group_name 
                FROM MessMember mm
                JOIN MessGroup g ON mm.mess_id = g.id
                WHERE mm.customer_id = ? AND mm.is_active = 1
                  AND g.id NOT IN (SELECT id FROM DisbandedMessGroup)
                UNION
                SELECT g.id, g.group_name
                FROM Customer c
                JOIN MessGroup g ON c.mess_id = g.id
                WHERE c.id = ? AND c.mess_id IS NOT NULL AND c.mess_id != ''
                  AND g.id NOT IN (SELECT id FROM DisbandedMessGroup)
                  AND NOT EXISTS (SELECT 1 FROM MessMember WHERE customer_id = c.id)
                ORDER BY group_name ASC`,
          args: [customerId, customerId]
        }),
        db.execute({
          sql: `SELECT tag_id FROM NfcCard WHERE customer_id = ?`,
          args: [customerId]
        }).catch(() => ({ rows: [] })),
        db.execute({
          sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) as messShare
                FROM KhataLedger
                WHERE customerId = ?
                  AND mess_id IS NOT NULL AND mess_id != ''
                  AND COALESCE(type, '') != 'VOIDED'
                  AND COALESCE(subledger_type, '') NOT IN ('DEPOSIT', 'DEPOSIT_DEFERRED', 'CASH_ADVANCE')`,
          args: [customerId]
        }).catch(() => ({ rows: [] })),
        db.execute({
          sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) AS personalBalance
                FROM KhataLedger
                WHERE customerId = ?
                  AND (mess_id IS NULL OR mess_id = '')
                  AND type NOT IN ('VOIDED', 'CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND')
                  AND COALESCE(subledger_type, '') NOT IN ('DEPOSIT', 'DEPOSIT_DEFERRED', 'CASH_ADVANCE')
                  AND COALESCE(reference, '') NOT LIKE '%DEP-%'`,
          args: [customerId]
        }).catch(() => ({ rows: [] }))
      ]);

      customerMesses = (mmRes.rows || []).map(r => ({ id: String(r.id), group_name: String(r.group_name) }));
      linkedTags = (nfcTagRes.rows || []).map((r: any) => String(r.tag_id || '').trim().toUpperCase()).filter(Boolean);
      if (totMessShareRes.rows && totMessShareRes.rows.length > 0) {
        totalMessShare = Number(totMessShareRes.rows[0].messShare || 0);
      }
      if (personalRes.rows && personalRes.rows.length > 0 && personalRes.rows[0].personalBalance !== null) {
        personalFromLedger = Number(personalRes.rows[0].personalBalance || 0);
      }
    } catch { }

    const resolvedMessIds = customerMesses.map(m => m.id);
    if (messId && !resolvedMessIds.includes(messId)) {
      try {
        const extraGroup = await db.execute({ sql: `SELECT id, group_name FROM MessGroup WHERE id = ? AND id NOT IN (SELECT id FROM DisbandedMessGroup) LIMIT 1`, args: [messId] });
        if (extraGroup.rows && extraGroup.rows.length > 0) {
          customerMesses.push({ id: String(extraGroup.rows[0].id), group_name: String(extraGroup.rows[0].group_name) });
          resolvedMessIds.push(String(extraGroup.rows[0].id));
        }
      } catch { }
    }

    const enrichedMesses: any[] = [];
    if (resolvedMessIds.length > 0) {
      const ph = resolvedMessIds.map(() => '?').join(',');
      try {
        const [gTotRes, myMessRes, memRes] = await Promise.all([
          db.execute({
            sql: `SELECT mess_id, ROUND(COALESCE(SUM(amount), 0), 3) as totalBalance
                  FROM KhataLedger
                  WHERE mess_id IN (${ph}) AND COALESCE(type, '') != 'VOIDED'
                  GROUP BY mess_id`,
            args: resolvedMessIds
          }).catch(() => ({ rows: [] })),
          db.execute({
            sql: `SELECT mess_id, ROUND(COALESCE(SUM(amount), 0), 3) as myShare
                  FROM KhataLedger
                  WHERE customerId = ? AND mess_id IN (${ph}) AND COALESCE(type, '') != 'VOIDED'
                  GROUP BY mess_id`,
            args: [customerId, ...resolvedMessIds]
          }).catch(() => ({ rows: [] })),
          db.execute({
            sql: `SELECT DISTINCT mm.mess_id, c.id, c.name, c.balance, c.nfcCardId
                  FROM MessMember mm
                  JOIN Customer c ON mm.customer_id = c.id
                  WHERE mm.mess_id IN (${ph}) AND mm.is_active = 1
                  UNION
                  SELECT c.mess_id, c.id, c.name, c.balance, c.nfcCardId
                  FROM Customer c
                  WHERE c.mess_id IN (${ph}) AND NOT EXISTS (SELECT 1 FROM MessMember mm2 WHERE mm2.mess_id = c.mess_id AND mm2.is_active = 1)`,
            args: [...resolvedMessIds, ...resolvedMessIds]
          }).catch(() => ({ rows: [] }))
        ]);

        const gTotMap = new Map<string, number>();
        for (const r of (gTotRes.rows || [])) gTotMap.set(String(r.mess_id), Number(r.totalBalance || 0));

        const myShareMap = new Map<string, number>();
        for (const r of (myMessRes.rows || [])) myShareMap.set(String(r.mess_id), Number(r.myShare || 0));

        const rosterMap = new Map<string, any[]>();
        for (const r of (memRes.rows || [])) {
          const mId = String(r.mess_id);
          if (!rosterMap.has(mId)) rosterMap.set(mId, []);
          rosterMap.get(mId)!.push({
            id: r.id,
            name: r.name,
            balance: Number(r.balance ?? 0),
            cardUid: r.nfcCardId || null
          });
        }

        for (const mg of customerMesses) {
          const gTotal = gTotMap.get(mg.id) ?? 0;
          const membersList = rosterMap.get(mg.id) || [];
          const mCount = Math.max(1, membersList.length || 1);
          const equalSplitShare = Number((gTotal / mCount).toFixed(3));
          const myShare = myShareMap.get(mg.id) ?? 0;
          enrichedMesses.push({
            id: mg.id,
            group_name: mg.group_name,
            name: mg.group_name,
            totalBalance: gTotal,
            groupTotal: gTotal,
            balance: gTotal,
            memberCount: membersList.length || 1,
            equalSplitShare,
            memberShare: myShare,
            myShare,
            members: membersList
          });
        }
      } catch { }
    }

    const finalMessList = enrichedMesses.length > 0 ? enrichedMesses : customerMesses;
    const primaryMess = finalMessList[0] || null;
    const finalMessId = primaryMess?.id || row.mess_id || messId || null;
    const groupName = primaryMess?.group_name || null;
    const groupMembers = primaryMess?.members || [];
    const messGroupTotal = primaryMess ? Number(primaryMess.totalBalance ?? 0) : 0;
    const messMemberCount = primaryMess ? Number(primaryMess.memberCount || groupMembers.length || 1) : 1;
    const messShare = Number(totalMessShare.toFixed(3));
    const depInCredit = (row.card_deposit_status === 'IN_CREDIT' || row.card_deposit_status === 'DEFERRED_CREDIT' || row.card_deposit_status === 'DEFERRED_PAYDAY')
      ? Number(row.card_deposit_amount || 0)
      : 0;
    const personalBalance = Math.max(
      0,
      Number((personalFromLedger !== null ? personalFromLedger : (balance - messShare - depInCredit)).toFixed(3))
    );

    const isFrozen = (row.is_frozen === 1 || Number(row.is_frozen) === 1 || row.is_active === 0 || (row as any).isActive === 0);
    const isMultiMess = finalMessList.length > 1;
    const hasMessGroup = finalMessList.length > 0 || !!finalMessId;
    const cardMeta = resolveEdgeCustomerCardMeta(row, linkedTags.length > 0 ? linkedTags : [uid]);

    const customer = {
      ...row,
      ...cardMeta,
      currentBalance: balance,
      balance: balance,
      personalBalance,
      messShare,
      depositInCredit: depInCredit,
      card_deposit_amount: Number(row.card_deposit_amount || 0),
      depositAmount: Number(row.card_deposit_amount || 0),
      card_deposit_status: row.card_deposit_status || 'NONE',
      depositStatus: row.card_deposit_status || 'NONE',
      card_deposit_receipt_no: row.card_deposit_receipt_no || null,
      card_deposit_date: row.card_deposit_date || null,
      messGroupTotal,
      mess_group_total: messGroupTotal,
      messTotal: messGroupTotal,
      mess_total: messGroupTotal,
      messMemberCount,
      creditLimit: limit,
      credit_limit: limit,
      cardUid: cardMeta.cardUid || uid,
      card_type: isMultiMess ? 'MULTI_MESS' : (hasMessGroup ? 'DUAL' : 'PERSONAL'),
      hasMessGroup,
      isDual: hasMessGroup,
      isMultiMess,
      messes: finalMessList,
      mess_ids: finalMessList.map(m => m.id),
      messName: finalMessList.map(m => m.group_name).join(', ') || groupName || null,
      mess_name: finalMessList.map(m => m.group_name).join(', ') || groupName || null,
      mess_id: finalMessId,
      group_name: groupName,
      members: groupMembers,
      isOverLimit: balance > limit,
      isFrozen,
      is_frozen: isFrozen ? 1 : 0,
      is_active: isFrozen ? 0 : 1,
      isActive: !isFrozen
    };

    return c.json({ success: true, customer });
  } catch (err: any) {
    return c.json({ error: 'Failed to resolve NFC card', details: err?.message }, 500);
  }
}

khataRouter.get('/customers/nfc/:uid', resolveCustomerByCard);
khataRouter.get('/customers/by-card/:uid', resolveCustomerByCard);

/**
 * Sovereign Customer Self-Freeze / Kill-Switch Endpoint
 */
async function handleKhataFreezeEdge(c: any) {
  const db = getRequestDb(c);
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const { freeze, reason, actor, channel, freezeUpdatedMs } = body;
  const cleanId = String(id || '').trim();

  try {
    await ensureCounterAndFreezeTablesEdge(db);
    const custRes = await db.execute({
      sql: `SELECT id, name, phone, is_active, isActive, COALESCE(is_frozen, 0) as is_frozen,
                   COALESCE(khataPin, khata_pin, pin) as pinCode
            FROM Customer
            WHERE id = ? OR access_token = ? OR phone = ?
            LIMIT 1`,
      args: [cleanId, cleanId, cleanId]
    });

    if (!custRes.rows || custRes.rows.length === 0) {
      return c.json({ success: false, error: 'Customer account not found' }, 404);
    }

    const customer: any = custRes.rows[0];
    const isCurrentlyActive = !(customer.is_frozen === 1 || Number(customer.is_frozen) === 1 || customer.is_active === 0 || customer.isActive === 0);
    const shouldFreeze = freeze !== undefined ? Boolean(freeze) : isCurrentlyActive;

    // Require Manager/POS auth, Customer PIN, or valid non-revoked Customer Device Token for BOTH freeze and unfreeze
    const posKey = (c.req.header('x-pos-key') || c.req.header('x-dr-secret') || c.req.header('x-manager-token') || '').trim();
    const expectedPosSecret = ((c.env as any).POS_AUTH_SECRET || (c.env as any).DR_SYNC_SECRET || (c.env as any).DEV_SECRET || '457738d4f57ef4ccdd606b4cbf78aa7de5c5e27327ce32b53e0a5fc4bf7f9d06').trim();
    const isPosMachine = Boolean(posKey && expectedPosSecret && posKey === expectedPosSecret);
    const isMgr = isPosMachine || (await isManagerAuthorizedEdge(c));

    let isPinVerified = false;
    const pinCandidate = String(body.pin || c.req.header('x-khata-pin') || '').trim();
    const customerPin = String(customer.pinCode || '').trim();

    if (pinCandidate && customerPin) {
      if (customerPin.startsWith('$2a$') || customerPin.startsWith('$2b$')) {
        isPinVerified = await bcrypt.compare(pinCandidate, customerPin);
      } else {
        isPinVerified = (customerPin === pinCandidate);
      }
    }

    const khataToken = (c.req.header('x-khata-token') ||
      (c.req.header('authorization')?.startsWith('Bearer ') ? c.req.header('authorization')?.slice(7) : '') || '').trim();
    let isTokenValid = false;
    let mintedUpgradeToken: string | undefined = undefined;
    if (khataToken) {
      const secret = (c.env as any).DEVICE_TOKEN_SECRET;
      for (const pCandidate of [customerPin, '1234', ''].filter((v, i, a) => a.indexOf(v) === i)) {
        const verified = await verifyKhataDeviceTokenEdge(khataToken, pCandidate, secret);
        if (verified && verified.customerId === customer.id && !(await isTokenRevokedEdge(db, customer.id, khataToken))) {
          isTokenValid = true;
          break;
        }
      }
      // Accept Vercel-minted khata_tok.* (hmac(secret, `${customerId}:${pin}:${ts}`)) during seamless gateway failover
      if (!isTokenValid && khataToken.startsWith('khata_tok.')) {
        const parts = khataToken.split('.');
        if (parts.length === 4 && parts[1] === String(customer.id) && !(await isTokenRevokedEdge(db, customer.id, khataToken))) {
          const enc = new TextEncoder();
          const cloudSecrets = [secret, 'khata_super_secret_tamper_proof_token_2026'].filter(Boolean) as string[];
          for (const cs of cloudSecrets) {
            const key = await crypto.subtle.importKey('raw', enc.encode(cs), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
            for (const pCandidate of [customerPin, '1234', ''].filter((v, i, a) => a.indexOf(v) === i)) {
              const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(`${customer.id}:${pCandidate}:${parts[2]}`));
              const expected = Array.from(new Uint8Array(sigBuf)).map((b) => b.toString(16).padStart(2, '0')).join('');
              if (expected === parts[3]) {
                isTokenValid = true;
                break;
              }
            }
            if (isTokenValid) break;
          }
        }
      }
    }

    // Emergency self-healing fallback: if a paired phone sent a legacy dev_token_* (or missing token) while freezing,
    // accept an active unrevoked CustomerDevice matching x-device-id and upgrade it to a fresh signed khata_tok.*.
    const headerDeviceId = String(body.deviceId || c.req.header('x-device-id') || '').trim();
    if (!isTokenValid && headerDeviceId && shouldFreeze) {
      try {
        await ensurePairingTablesEdge(db);
        const [devRes, secRes] = await Promise.all([
          db.execute({
            sql: `SELECT id, lastSeenAt, createdAt FROM CustomerDevice WHERE id = ? AND customerId = ? AND isRevoked = 0 LIMIT 1`,
            args: [headerDeviceId, String(customer.id)]
          }),
          db.execute({
            sql: `SELECT revokedBeforeMs FROM CustomerSecurityState WHERE customerId = ? LIMIT 1`,
            args: [String(customer.id)]
          })
        ]);
        const devRow: any = devRes.rows?.[0];
        const revokedBeforeMs = Number(secRes.rows?.[0]?.revokedBeforeMs || 0);
        if (devRow) {
          const devTime = Date.parse(String(devRow.lastSeenAt || devRow.createdAt || '')) || 0;
          if (!revokedBeforeMs || devTime >= revokedBeforeMs) {
            isTokenValid = true;
            mintedUpgradeToken = await generateKhataDeviceTokenEdge(
              String(customer.id),
              customerPin || '1234',
              (c.env as any).DEVICE_TOKEN_SECRET
            );
          }
        }
      } catch { }
    }

    const hasPin = Boolean(customerPin);
    if (!isMgr && !isPinVerified && !isTokenValid) {
      return c.json({
        success: false,
        requiresPin: hasPin,
        hasPin,
        code: hasPin ? 'PIN_OR_VERIFIED_DEVICE_REQUIRED' : 'DEVICE_REVERIFICATION_REQUIRED',
        error: hasPin
          ? (shouldFreeze
            ? 'Freezing Khata card requires a verified phone session or 4-digit PIN.'
            : 'Unfreezing Khata card requires your 4-digit PIN, verified phone session, or Cashier/Manager approval.')
          : 'This phone session needs quick verification via WhatsApp or Counter Cashier (no PIN is set on this account).'
      }, 401);
    }

    const freezeResult = await setCustomerFreezeStateEdge(db, {
      customerId: String(customer.id),
      freeze: shouldFreeze,
      reason: reason || (shouldFreeze ? (isMgr ? 'MANAGER_HOLD' : 'CUSTOMER_LOST_CARD') : null),
      actor: actor || (isMgr ? 'POS_MANAGER' : String(customer.id)),
      channel: channel || (isMgr ? 'POS' : 'PWA'),
      freezeUpdatedMs: freezeUpdatedMs !== undefined ? Number(freezeUpdatedMs) : undefined
    });

    if (!isPosMachine && customer.phone) {
      const storeId = (c.get('storeId') as string) || c.env.DEFAULT_STORE_ID || 'store_askar_01';
      const brand = getStoreBrand(c);
      const cardTitle = storeId === 'store_askar_01' ? 'Layali Khata' : `${brand.displayName} Khata`;
      const alertText = freezeResult.is_frozen === 1
        ? `🔒 *${cardTitle} Card Frozen*\n\nHello *${customer.name}*,\nYour Khata card was just frozen. In-store credit purchases are blocked until unlocked.`
        : `🔓 *${cardTitle} Card Unlocked*\n\nHello *${customer.name}*,\nYour Khata card is active again for in-store purchases.`;
      sendWhatsAppMessage(c.env, String(customer.phone), alertText).catch(() => {});
    }

    if (c.executionCtx?.waitUntil) {
      const frozenFlag = freezeResult.is_frozen === 1;
      c.executionCtx.waitUntil(dispatchEdgeCustomerNotification(db, c.env, {
        eventId: `FREEZE_${customer.id}_${Date.now()}`,
        customerId: String(customer.id),
        customerName: String(customer.name || ''),
        txType: 'ACCOUNT_FREEZE_TOGGLE',
        channel: 'security_alerts',
        amount: 0,
        titleEn: frozenFlag ? 'Khata Account Paused' : 'Khata Account Activated',
        bodyEn: frozenFlag
          ? `Store credit purchases paused${freezeResult.freeze_reason ? ` (${freezeResult.freeze_reason})` : ''}.`
          : 'Your Khata store credit account is active again.',
        titleAr: frozenFlag ? 'تم إيقاف حساب الدفتر مؤقتاً' : 'تم تفعيل حساب الدفتر',
        bodyAr: frozenFlag ? 'تم إيقاف المشتريات بالآجل مؤقتاً.' : 'حساب الآجل الخاص بك مفعل الآن.'
      }));
    }

    emitEdgeSiem(c, {
      eventType: freezeResult.is_frozen === 1 ? 'CUSTOMER_CARD_FROZEN' : 'CUSTOMER_CARD_UNFROZEN',
      severity: 'INFO',
      actor: String(customer.name || customer.id),
      summary: `${freezeResult.is_frozen === 1 ? 'Froze' : 'Unfroze'} Khata card for ${customer.name} (${customer.id})`,
      details: { customerId: customer.id, reason: freezeResult.freeze_reason || null }
    });

    return c.json({
      success: true,
      id: customer.id,
      name: customer.name,
      is_frozen: freezeResult.is_frozen,
      isFrozen: freezeResult.is_frozen === 1,
      is_active: freezeResult.is_active,
      isActive: freezeResult.is_active === 1,
      freeze_reason: freezeResult.freeze_reason,
      frozen_at: freezeResult.frozen_at,
      freeze_updated_ms: freezeResult.freeze_updated_ms,
      applied: freezeResult.applied,
      hasPin,
      ...(mintedUpgradeToken ? { deviceToken: mintedUpgradeToken } : {}),
      message: freezeResult.is_frozen === 1
        ? 'Khata successfully locked. Store credit purchases are disabled.'
        : 'Khata unlocked. Store credit purchases are active.'
    });
  } catch (err: any) {
    return c.json({ success: false, error: 'Failed to update Khata lock state', details: err?.message }, 500);
  }
}

// Auto-heal endpoint: upgrades an already-paired active CustomerDevice holding a legacy dev_token_* to a signed khata_tok.*
async function handleRefreshDeviceTokenEdge(c: any) {
  const db = getRequestDb(c);
  try {
    await ensurePairingTablesEdge(db);
    const id = String(c.req.param('id') || '').trim();
    const body = await c.req.json().catch(() => ({}));
    const deviceId = String(body.deviceId || c.req.header('x-device-id') || '').trim();
    if (!id || !deviceId) {
      return c.json({ success: false, error: 'Customer ID and device ID are required' }, 400);
    }
    const custRes = await db.execute({
      sql: `SELECT id, COALESCE(is_frozen, 0) as is_frozen, is_active, COALESCE(khataPin, khata_pin, pin) as pinCode FROM Customer WHERE id = ? LIMIT 1`,
      args: [id]
    });
    const cust: any = custRes.rows?.[0];
    if (!cust) return c.json({ success: false, error: 'Customer not found' }, 404);

    const [devRes, secRes] = await Promise.all([
      db.execute({
        sql: `SELECT id, lastSeenAt, createdAt FROM CustomerDevice WHERE id = ? AND customerId = ? AND isRevoked = 0 LIMIT 1`,
        args: [deviceId, String(cust.id)]
      }),
      db.execute({
        sql: `SELECT revokedBeforeMs FROM CustomerSecurityState WHERE customerId = ? LIMIT 1`,
        args: [String(cust.id)]
      })
    ]);
    const devRow: any = devRes.rows?.[0];
    if (!devRow) return c.json({ success: false, error: 'Device not registered or revoked' }, 401);

    const revokedBeforeMs = Number(secRes.rows?.[0]?.revokedBeforeMs || 0);
    const devTime = Date.parse(String(devRow.lastSeenAt || devRow.createdAt || '')) || 0;
    if (revokedBeforeMs && devTime < revokedBeforeMs) {
      return c.json({ success: false, error: 'Device session was revoked; re-verification required' }, 401);
    }

    const pinCode = String(cust.pinCode || '1234').trim();
    const deviceToken = await generateKhataDeviceTokenEdge(String(cust.id), pinCode, c.env.DEVICE_TOKEN_SECRET);
    await db.execute({
      sql: `UPDATE CustomerDevice SET lastSeenAt = CURRENT_TIMESTAMP WHERE id = ? AND customerId = ?`,
      args: [deviceId, String(cust.id)]
    }).catch(() => {});

    return c.json({ success: true, customerId: cust.id, deviceToken, expiresIn: '180d' });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message || 'Failed to refresh device token' }, 500);
  }
}

khataRouter.post('/khata/:id/freeze', handleKhataFreezeEdge);
khataRouter.post('/customers/:id/freeze', handleKhataFreezeEdge);
khataRouter.post('/:id/freeze', handleKhataFreezeEdge);
khataRouter.post('/khata/:id/refresh-device-token', handleRefreshDeviceTokenEdge);
khataRouter.post('/customers/:id/refresh-device-token', handleRefreshDeviceTokenEdge);

// Incremental Freeze Delta Endpoint for Lenovo Cloud-to-LAN Bridge (Protected)
const handleListFreezeDeltasEdge = async (c: any) => {
  const db = getRequestDb(c);
  try {
    await ensureCounterAndFreezeTablesEdge(db);
    const sinceMs = Number(c.req.query('sinceMs') || 0);
    const res = await db.execute({
      sql: `SELECT id, name, is_active, COALESCE(is_frozen, 0) as is_frozen,
                   freeze_reason, frozen_at, COALESCE(freeze_updated_ms, 0) as freeze_updated_ms
            FROM Customer
            WHERE COALESCE(freeze_updated_ms, 0) > ?
               OR is_frozen = 1
               OR is_active = 0
            ORDER BY COALESCE(freeze_updated_ms, 0) DESC
            LIMIT 250`,
      args: [sinceMs]
    });
    return c.json({
      success: true,
      serverNowMs: Date.now(),
      customers: res.rows || []
    });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message, customers: [] }, 500);
  }
};

khataRouter.get('/khata/freeze-deltas', requirePosOrManagerAuth, handleListFreezeDeltasEdge);
khataRouter.get('/freeze-deltas', requirePosOrManagerAuth, handleListFreezeDeltasEdge);

/**
 * Event-Sourced Offline Khata Synchronizer & Single Charge Ingestion - Protected
 * Resolves /api/khata/charge called by pos-mvp offlineSync engine
 */
khataRouter.post('/charge', requirePosOrManagerAuth, async (c) => {
  const db = getRequestDb(c);
  const tenantId = c.get('tenantId') || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01';
  const storeId = c.get('storeId') || c.env.DEFAULT_STORE_ID || 'store_askar_01';

  try {
    const body = await c.req.json();
    const customerId = body.customerId || body.customer_id;
    const amount = Number(body.amount || body.total || 0);
    const invoiceNo = String(body.invoiceNo || body.reference || body.invoice_number || `CHG-${Date.now()}`).trim();
    const createdAt = ensureRegionalIso(body.createdAt || body.timestamp);

    if (!customerId || amount <= 0) {
      return c.json({ error: 'Valid customerId and positive amount required' }, 400);
    }

    // Verify customer exists and is not frozen
    const custRes = await db.execute({
      sql: 'SELECT id, name, balance, is_active, isActive FROM Customer WHERE id = ? LIMIT 1',
      args: [customerId]
    });
    if (!custRes.rows || custRes.rows.length === 0) {
      return c.json({ error: 'Customer not found' }, 404);
    }

    const customerRow = custRes.rows[0];
    if (customerRow.is_active === 0 || customerRow.isActive === 0) {
      return c.json({
        error: 'Customer Khata account is FROZEN. Store credit purchases are locked by customer.',
        isFrozen: true
      }, 403);
    }

    const txId = `tx_inv_${invoiceNo.replace(/[^a-zA-Z0-9_-]/g, '_')}`;

    // Atomic batch: Record ledger charge idempotently + reconcile customer balance
    await db.batch([
      {
        sql: `INSERT INTO KhataLedger (
                id, tenantId, storeId, customerId, amount, type, reference,
                running_balance, syncStatus, timestamp, created_at
              ) VALUES (
                ?, ?, ?, ?, ?, 'CHARGE', ?,
                (SELECT ROUND(COALESCE(SUM(amount), 0) + ?, 3) FROM KhataLedger WHERE customerId = ?),
                'SYNCED', ?, ?
              )
              ON CONFLICT(id) DO NOTHING`,
        args: [txId, tenantId, storeId, customerId, amount, invoiceNo, amount, customerId, createdAt, createdAt]
      },
      {
        sql: `UPDATE Customer 
              SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?),
                  updatedAt = CURRENT_TIMESTAMP 
              WHERE id = ?`,
        args: [customerId, customerId]
      }
    ], 'write');

    const updatedRes = await db.execute({
      sql: 'SELECT balance FROM Customer WHERE id = ? LIMIT 1',
      args: [customerId]
    });
    const newBalance = Number(updatedRes.rows?.[0]?.balance ?? 0);
    if (c.executionCtx?.waitUntil) {
      const amtStr = amount.toFixed(3);
      c.executionCtx.waitUntil(dispatchEdgeCustomerNotification(db, c.env, {
        eventId: txId,
        customerId: String(customerId),
        customerName: String(customerRow.name || ''),
        txType: 'KHATA_CHARGE',
        channel: 'transactions_high',
        amount,
        newBalance,
        paymentMethod: 'KHATA_CREDIT',
        invoiceNo,
        reference: invoiceNo,
        titleEn: `Khata Charge • BD ${amtStr}`,
        bodyEn: `Ref #${invoiceNo}. Balance: BD ${newBalance.toFixed(3)}.`,
        titleAr: `قيد على الدفتر • ${amtStr} د.ب`,
        bodyAr: `مرجع #${invoiceNo}. الرصيد: ${newBalance.toFixed(3)} د.ب.`
      }));
    }

    return c.json({
      success: true,
      message: 'Khata charge applied successfully',
      txId,
      customerId,
      invoiceNo,
      amountCharged: amount,
      newBalance
    });
  } catch (err: any) {
    return c.json({ error: 'Failed to record Khata charge', details: err?.message }, 500);
  }
});

/**
 * Record Customer Payment (Settle Khata Balance via BenefitPay or Cash) - Protected
 */
khataRouter.post('/pay', requirePosOrManagerAuth, async (c) => {
  const db = getRequestDb(c);
  const tenantId = c.get('tenantId') || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01';
  const storeId = c.get('storeId') || c.env.DEFAULT_STORE_ID || 'store_askar_01';

  try {
    const body = await c.req.json();
    const customerId = body.customerId;
    const amount = Number(body.amount || 0); // Payment amount (e.g. 10.000)
    const channel = body.channel || body.paymentMethod || 'CASH'; // BENEFIT_PAY, CASH
    const reference = body.reference || `PAY-${Date.now().toString().slice(-6)}`;

    const idempotencyKey = String(body.idempotencyKey || body.idempotency_key || '').trim();
    const idemTag = idempotencyKey ? `[idem:${idempotencyKey}]` : null;

    if (!customerId || amount <= 0) {
      return c.json({ error: 'Valid customerId and positive amount required' }, 400);
    }

    if (await findExistingSettlement(db, {
      customerId,
      messId: body.messId || body.mess_id || null,
      idempotencyKey,
      receiptNo: body.receiptNo,
      reference
    })) {
      return c.json({
        success: true,
        deduplicated: true,
        message: 'Payment already processed (idempotent request).',
        customerId,
        amountPaid: amount,
        channel,
        reference
      });
    }

    const txId = body.id || `tx_pay_${customerId}_${reference.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    const now = getRegionalIsoString();

    // Execute Payment Ledger Entry + Customer balance reconciliation in a single atomic LibSQL batch
    await db.batch([
      {
        sql: `INSERT INTO KhataLedger (
                id, tenantId, storeId, customerId, amount, type, reference,
                running_balance, syncStatus, timestamp, created_at, notes
              ) VALUES (
                ?, ?, ?, ?, ?, 'PAYMENT', ?,
                (SELECT ROUND(COALESCE(SUM(amount), 0) - ?, 3) FROM KhataLedger WHERE customerId = ?),
                'SYNCED', ?, ?, ?
              )`,
        args: [txId, tenantId, storeId, customerId, -amount, reference, amount, customerId, now, now, idemTag]
      },
      {
        sql: `UPDATE Customer 
              SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?),
                  updatedAt = CURRENT_TIMESTAMP 
              WHERE id = ?`,
        args: [customerId, customerId]
      }
    ], 'write');

    // 3. Fetch the confirmed updated balance
    const custRes = await db.execute({
      sql: `SELECT balance FROM Customer WHERE id = ? LIMIT 1`,
      args: [customerId]
    });
    const finalBalance = Number(custRes.rows?.[0]?.balance ?? 0);
    if (c.executionCtx?.waitUntil) {
      const amtStr = amount.toFixed(3);
      c.executionCtx.waitUntil(dispatchEdgeCustomerNotification(db, c.env, {
        eventId: txId,
        customerId: String(customerId),
        txType: 'KHATA_PAYMENT',
        channel: 'payments_high',
        amount,
        newBalance: finalBalance,
        paymentMethod: String(channel),
        reference: String(reference),
        titleEn: `Payment Received • BD ${amtStr}`,
        bodyEn: `Paid via ${channel} (Ref ${reference}). Balance: BD ${finalBalance.toFixed(3)}.`,
        titleAr: `تم استلام الدفع • ${amtStr} د.ب`,
        bodyAr: `تم الدفع عبر ${channel} (${reference}). الرصيد: ${finalBalance.toFixed(3)} د.ب.`
      }));
    }

    return c.json({
      success: true,
      message: 'Payment recorded successfully',
      txId,
      customerId,
      amountPaid: amount,
      newBalance: finalBalance,
      channel,
      reference
    });
  } catch (err: any) {
    return c.json({ error: 'Failed to record payment', details: err?.message }, 500);
  }
});

/**
 * Build a deduplicated KhataLedger PAYMENT insert statement with optional idempotency tag in notes.
 */
function buildPaymentLedgerInsert(params: {
  id: string;
  tenantId: string;
  storeId: string;
  customerId: string;
  amount: number;
  reference: string;
  now: string;
  messId?: string | null;
  subledgerType: string;
  notes?: string | null;
}) {
  return {
    sql: `INSERT INTO KhataLedger (id, tenantId, storeId, customerId, amount, type, reference, syncStatus, timestamp, created_at, mess_id, subledger_type, notes)
          VALUES (?, ?, ?, ?, ?, 'PAYMENT', ?, 'SYNCED', ?, ?, ?, ?, ?)`,
    args: [
      params.id,
      params.tenantId,
      params.storeId,
      params.customerId,
      params.amount,
      params.reference,
      params.now,
      params.now,
      params.messId || null,
      params.subledgerType,
      params.notes || null
    ]
  };
}

/**
 * Detect duplicate settlement requests by explicit idempotencyKey ([idem:...]) or recent KH-xxxxxx receipt tag.
 */
async function findExistingSettlement(
  db: any,
  opts: { customerId: string; messId?: string | null; idempotencyKey?: string; receiptNo?: string; reference?: string }
): Promise<boolean> {
  const key = String(opts.idempotencyKey || '').trim();
  if (key) {
    const idemRes = await db.execute({
      sql: `SELECT id FROM KhataLedger WHERE type = 'PAYMENT' AND (notes LIKE ? OR id = ?) LIMIT 1`,
      args: [`%[idem:${key}]%`, key]
    });
    if (idemRes.rows && idemRes.rows.length > 0) return true;
  }

  const khSource = String(opts.receiptNo || opts.reference || '');
  const khMatch = khSource.match(/\b(KH-\d{5,})\b/);
  if (khMatch) {
    const scopeMess = opts.messId || opts.customerId;
    const receiptRes = await db.execute({
      sql: `SELECT id FROM KhataLedger
            WHERE type = 'PAYMENT'
              AND (customerId = ? OR mess_id = ?)
              AND reference LIKE ?
              AND datetime(COALESCE(created_at, timestamp)) >= datetime('now', '-90 days')
            LIMIT 1`,
      args: [opts.customerId, scopeMess, `%${khMatch[1]}%`]
    });
    if (receiptRes.rows && receiptRes.rows.length > 0) return true;
  }

  return false;
}

/**
 * Customer Settlement Endpoint (Compatibility for /customers/:id/settle)
 * Enforces Invariant: Mess share debt can never become negative!
 * Supports: Personal, Full Mess Room (by one person), Multi-Mess waterfall, and Combined settlements.
 */
khataRouter.post('/customers/:id/settle', requirePosOrManagerAuth, async (c) => {
  const db = getRequestDb(c);
  const tenantId = c.get('tenantId') || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01';
  const storeId = c.get('storeId') || c.env.DEFAULT_STORE_ID || 'store_askar_01';
  const customerId = c.req.param('id');

  try {
    const body = await c.req.json();
    const amount = Number(body.amountPaid || body.amount || 0);
    const note = body.note || body.reference || (body.paymentMethod === 'BENEFIT_PAY' ? 'BenefitPay Payment' : `SETTLE-${Date.now().toString().slice(-6)}`);
    const channel = body.channel || body.paymentMethod || 'CASH';
    const idempotencyKey = String(body.idempotencyKey || body.idempotency_key || '').trim();
    const idemTag = idempotencyKey ? `[idem:${idempotencyKey}]` : null;
    const isExplicitPersonal = body.target === 'PERSONAL' || body.paymentTarget === 'PERSONAL';
    const isExplicitMess = body.target === 'MESS' || body.paymentTarget === 'MESS';
    const isExplicitDeposit = body.target === 'DEPOSIT' || body.paymentTarget === 'DEPOSIT';
    const isExplicitCashAdvance = body.target === 'CASH_ADVANCE' || body.paymentTarget === 'CASH_ADVANCE';
    let isMessGroupPayment = body.target === 'MESS_GROUP' || body.paymentTarget === 'MESS_GROUP';
    let targetMessId = (isExplicitPersonal || isExplicitDeposit || isExplicitCashAdvance) ? null : (body.messId || body.mess_id || null);

    if (!customerId || amount <= 0) {
      return c.json({ error: 'Valid customerId and positive amount required' }, 400);
    }

    if (await findExistingSettlement(db, {
      customerId,
      messId: targetMessId,
      idempotencyKey,
      receiptNo: body.receiptNo,
      reference: note
    })) {
      return c.json({
        success: true,
        deduplicated: true,
        message: 'Settlement already processed (idempotent request).',
        customerId,
        amountPaid: amount,
        channel,
        reference: note
      });
    }

    // Check if target ID is directly a MessGroup ID
    let targetMessGroup: any = null;
    try {
      const mgCheck = await db.execute({
        sql: `SELECT id, group_name FROM MessGroup WHERE (id = ? OR group_name = ?) AND id NOT IN (SELECT id FROM DisbandedMessGroup) LIMIT 1`,
        args: [customerId, customerId]
      });
      if (mgCheck.rows && mgCheck.rows.length > 0) {
        isMessGroupPayment = true;
        targetMessGroup = mgCheck.rows[0];
        targetMessId = targetMessGroup.id;
      }
    } catch { }

    // CASE A: Full Mess Room Settlement by one person / direct group clearance
    if (isMessGroupPayment && (targetMessId || targetMessGroup)) {
      if (!targetMessGroup && targetMessId) {
        try {
          const mgRes = await db.execute({
            sql: `SELECT id, group_name FROM MessGroup WHERE (id = ? OR group_name = ?) AND id NOT IN (SELECT id FROM DisbandedMessGroup) LIMIT 1`,
            args: [targetMessId, targetMessId]
          });
          targetMessGroup = mgRes.rows?.[0] || null;
        } catch { }
      }

      if (targetMessGroup) {
        const mRes = await db.execute({
          sql: `SELECT customerId, ROUND(COALESCE(SUM(amount), 0), 3) AS bal
                FROM KhataLedger
                WHERE mess_id = ?
                GROUP BY customerId
                HAVING bal > 0`,
          args: [targetMessGroup.id]
        });
        const memberDebts = (mRes.rows || []).map((r: any) => ({
          id: r.customerId as string,
          debt: Math.max(0, Number(r.bal || 0))
        }));
        const totalPositiveDebt = Number(memberDebts.reduce((sum: number, m: any) => sum + m.debt, 0).toFixed(3));
        const credits = new Map<string, number>();

        if (totalPositiveDebt > 0) {
          if (amount >= totalPositiveDebt) {
            for (const md of memberDebts) {
              if (md.debt > 0) credits.set(md.id, md.debt);
            }
          } else {
            let allocatedTotal = 0;
            for (const md of memberDebts) {
              if (md.debt > 0) {
                const cVal = Math.min(md.debt, parseFloat(((amount * md.debt) / totalPositiveDebt).toFixed(3)));
                credits.set(md.id, cVal);
                allocatedTotal = Number((allocatedTotal + cVal).toFixed(3));
              }
            }
            let remainder = Number((amount - allocatedTotal).toFixed(3));
            if (remainder > 0) {
              const sorted = [...memberDebts].filter(md => (credits.get(md.id) || 0) < md.debt).sort((a, b) => b.debt - a.debt);
              if (sorted.length > 0) {
                credits.set(sorted[0].id, Number(((credits.get(sorted[0].id) || 0) + remainder).toFixed(3)));
              }
            }
          }
        }

        const batch: any[] = [];
        const now = getRegionalIsoString();
        for (const [mId, cAmt] of credits.entries()) {
          if (cAmt <= 0) continue;
          const txId = `tx_settle_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
          batch.push(buildPaymentLedgerInsert({
            id: txId,
            tenantId,
            storeId,
            customerId: mId,
            amount: -cAmt,
            reference: `Mess Settlement: ${targetMessGroup.group_name} (${note})`,
            now,
            messId: targetMessGroup.id,
            subledgerType: 'MESS_SHARE',
            notes: idemTag
          }));
          batch.push({
            sql: `UPDATE Customer SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?), updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
            args: [mId, mId]
          });
        }

        // Overpayment beyond communal room debt: credit excess to paying customer's personal tab
        const payingCustId = body.payingCustomerId || (customerId !== targetMessGroup.id ? customerId : null);
        if (amount > totalPositiveDebt && payingCustId) {
          const excess = Number((amount - totalPositiveDebt).toFixed(3));
          if (excess > 0) {
            const advId = `tx_settle_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
            batch.push(buildPaymentLedgerInsert({
              id: advId,
              tenantId,
              storeId,
              customerId: payingCustId,
              amount: -excess,
              reference: `Advance Payment from Mess Settlement: ${targetMessGroup.group_name} (${note})`,
              now,
              subledgerType: 'PERSONAL',
              notes: idemTag
            }));
            batch.push({
              sql: `UPDATE Customer SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?), updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
              args: [payingCustId, payingCustId]
            });
          }
        }

        if (batch.length > 0) {
          await db.batch(batch, 'write');
        }

        if (c.executionCtx?.waitUntil) {
          const targetNotifyId = String(payingCustId || customerId || '');
          if (targetNotifyId) {
            c.executionCtx.waitUntil(dispatchEdgeCustomerNotification(db, c.env, {
              eventId: `MESS_SETTLE_${targetMessGroup.id}_${Date.now()}`,
              customerId: targetNotifyId,
              txType: 'KHATA_PAYMENT',
              channel: 'payments_high',
              amount,
              paymentMethod: String(channel),
              reference: String(note),
              titleEn: `Mess Payment Received • BD ${amount.toFixed(3)}`,
              bodyEn: `Cleared ${targetMessGroup.group_name} via ${channel} (Ref ${note}).`,
              titleAr: `تم دفع حساب الميس • ${amount.toFixed(3)} د.ب`,
              bodyAr: `تمت تسوية ${targetMessGroup.group_name} عبر ${channel}.`
            }));
          }
        }

        return c.json({
          success: true,
          message: `Mess debt settled: BD ${amount.toFixed(3)} allocated to clear communal room debt`,
          isMess: true,
          messGroupId: targetMessGroup.id,
          amountPaid: amount,
          channel,
          reference: note
        });
      }
    }

    // CASE B: Customer Individual Settlement with Strict Isolation
    let previousBalance = 0;
    try {
      const balRes = await db.execute({
        sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) AS bal 
              FROM KhataLedger 
              WHERE customerId = ? 
                AND type NOT IN ('CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND') 
                AND COALESCE(subledger_type, '') NOT IN ('DEPOSIT', 'DEPOSIT_DEFERRED', 'CASH_ADVANCE')`,
        args: [customerId]
      });
      previousBalance = Math.max(0, Number(balRes.rows?.[0]?.bal || 0));
    } catch { }

    let pDebt = 0;
    try {
      const pDebtRes = await db.execute({
        sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) AS bal 
              FROM KhataLedger 
              WHERE customerId = ? 
                AND (mess_id IS NULL OR mess_id = '') 
                AND type NOT IN ('CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND') 
                AND COALESCE(subledger_type, '') NOT IN ('DEPOSIT', 'DEPOSIT_DEFERRED', 'CASH_ADVANCE')`,
        args: [customerId]
      });
      pDebt = Math.max(0, Number(pDebtRes.rows?.[0]?.bal || 0));
    } catch { }

    let activeMesses: { mess_id: string; bal: number }[] = [];
    try {
      const mDebtRes = await db.execute({
        sql: `SELECT mess_id, ROUND(COALESCE(SUM(amount), 0), 3) AS bal 
              FROM KhataLedger 
              WHERE customerId = ? 
                AND mess_id IS NOT NULL 
                AND mess_id != '' 
                AND type NOT IN ('CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND') 
                AND COALESCE(subledger_type, '') NOT IN ('DEPOSIT', 'DEPOSIT_DEFERRED', 'CASH_ADVANCE')
              GROUP BY mess_id 
              HAVING bal > 0 
              ORDER BY bal DESC`,
        args: [customerId]
      });
      activeMesses = (mDebtRes.rows || []).map((r: any) => ({
        mess_id: r.mess_id as string,
        bal: Math.max(0, Number(r.bal || 0))
      }));
    } catch { }

    let curCustAdv = 0;
    try {
      const advCheck = await db.execute({
        sql: `SELECT COALESCE(cash_advance_balance, 0) AS advBal FROM Customer WHERE id = ? LIMIT 1`,
        args: [customerId]
      });
      curCustAdv = Math.max(0, Number(advCheck.rows?.[0]?.advBal || 0));
    } catch { }

    if (!targetMessId && !isExplicitPersonal && !isExplicitMess && curCustAdv <= 0) {
      if (pDebt <= 0 && activeMesses.length === 1) {
        targetMessId = activeMesses[0].mess_id;
      }
    }

    const batch: any[] = [];
    const now = getRegionalIsoString();

    if (isExplicitDeposit) {
      // 1. Settle Card Security Deposit strictly as its own independent financial entity
      const txId = `tx_settle_dep_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      batch.push(buildPaymentLedgerInsert({
        id: txId,
        tenantId,
        storeId,
        customerId,
        amount: -amount,
        reference: `${note} (Deposit Payment)`,
        now,
        subledgerType: 'DEPOSIT',
        notes: idemTag
      }));
      batch.push({
        sql: `UPDATE Customer SET card_deposit_status = 'HELD', card_deposit_date = CURRENT_TIMESTAMP WHERE id = ?`,
        args: [customerId]
      });
      batch.push({
        sql: `INSERT INTO KhataLedger (id, tenantId, storeId, customerId, amount, type, reference, syncStatus, timestamp, created_at, mess_id, subledger_type)
              VALUES (?, ?, ?, ?, 0, 'CARD_DEPOSIT', ?, 'SYNCED', ?, ?, NULL, 'DEPOSIT')`,
        args: [
          `DEP-SETTLE-${Date.now()}`,
          tenantId,
          storeId,
          customerId,
          `Card Security Deposit Cleared with Payment - Held in Custodial Trust: BD ${amount.toFixed(3)}`,
          now,
          now
        ]
      });
    } else if (isExplicitCashAdvance) {
      // 1.5. Payday Cash Advance Repayment
      const txId = `tx_settle_adv_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      batch.push(buildPaymentLedgerInsert({
        id: txId,
        tenantId,
        storeId,
        customerId,
        amount: -amount,
        reference: `${note} (Cash Advance Repayment)`,
        now,
        subledgerType: 'CASH_ADVANCE',
        notes: idemTag
      }));
      batch.push({
        sql: `UPDATE Customer SET cash_advance_balance = MAX(0, ROUND(COALESCE(cash_advance_balance, 0) - ?, 3)) WHERE id = ?`,
        args: [amount, customerId]
      });
    } else if (isExplicitPersonal) {
      // 2. Pure personal settlement - strictly hits personal tab
      const txId = `tx_settle_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      batch.push(buildPaymentLedgerInsert({
        id: txId,
        tenantId,
        storeId,
        customerId,
        amount: -amount,
        reference: note,
        now,
        subledgerType: 'PERSONAL',
        notes: idemTag
      }));
    } else if (isExplicitMess || (targetMessId && targetMessId !== 'ALL_MESSES')) {
      // 3. Mess share settlement - single room or multi-mess division
      // INVARIANT: Under NO circumstances should any portion of a mess share payment touch or reduce the Personal Tab or Deposit!
      let remainingToAllocate = amount;

      // If specific room requested, allocate to that room first
      if (targetMessId && targetMessId !== 'ALL_MESSES') {
        const targetMessObj = activeMesses.find(m => m.mess_id === targetMessId);
        const targetMessDebt = targetMessObj ? targetMessObj.bal : 0;
        const payToTargetMess = parseFloat(Math.min(targetMessDebt, remainingToAllocate).toFixed(3));

        if (payToTargetMess > 0) {
          const txId = `tx_settle_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
          batch.push(buildPaymentLedgerInsert({
            id: txId,
            tenantId,
            storeId,
            customerId,
            amount: -payToTargetMess,
            reference: `${note} (Mess Share)`,
            now,
            messId: targetMessId,
            subledgerType: 'MESS_SHARE',
            notes: idemTag
          }));
          remainingToAllocate = parseFloat((remainingToAllocate - payToTargetMess).toFixed(3));
        }
      }

      // Multi-Mess Allocation: If payment remains, divide across all other active mess debts
      if (remainingToAllocate > 0 && activeMesses.length > 0) {
        for (const m of activeMesses) {
          if (m.mess_id === targetMessId || remainingToAllocate <= 0) continue;
          const payOther = parseFloat(Math.min(m.bal, remainingToAllocate).toFixed(3));
          if (payOther > 0) {
            const txIdOther = `tx_settle_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
            batch.push(buildPaymentLedgerInsert({
              id: txIdOther,
              tenantId,
              storeId,
              customerId,
              amount: -payOther,
              reference: `${note} (Mess Balance)`,
              now,
              messId: m.mess_id,
              subledgerType: 'MESS_SHARE',
              notes: idemTag
            }));
            remainingToAllocate = parseFloat((remainingToAllocate - payOther).toFixed(3));
          }
        }
      }

      // If customer overpaid beyond all their mess debts:
      // Allocate the remaining excess strictly as advance credit for the Mess Room, NEVER to the Personal Tab!
      if (remainingToAllocate > 0) {
        const excessMessId = targetMessId && targetMessId !== 'ALL_MESSES'
          ? targetMessId
          : (activeMesses[0]?.mess_id ?? null);
        const txIdAdv = `tx_settle_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
        batch.push(buildPaymentLedgerInsert({
          id: txIdAdv,
          tenantId,
          storeId,
          customerId,
          amount: -remainingToAllocate,
          reference: `${note} (Mess Advance Credit)`,
          now,
          messId: excessMessId,
          subledgerType: 'MESS_SHARE',
          notes: idemTag
        }));
      }
    } else {
      // 4. Account waterfall settlement (Liquidity-First Salfah Priority Engine)
      // Priority 1: Salfah (Cash Advance) -> Priority 2: Personal Debt -> Priority 3: Mess Share -> Priority 4: Deposit -> Excess to Personal Advance Credit
      let remainingToAllocate = amount;
      let salfahPaid = 0;
      try {
        const advCheck = await db.execute({
          sql: `SELECT COALESCE(cash_advance_balance, 0) AS advBal FROM Customer WHERE id = ? LIMIT 1`,
          args: [customerId]
        });
        const curAdvBal = Math.max(0, Number(advCheck.rows?.[0]?.advBal || 0));
        if (curAdvBal > 0) {
          salfahPaid = parseFloat(Math.min(curAdvBal, remainingToAllocate).toFixed(3));
          if (salfahPaid > 0) {
            const txIdAdv = `tx_settle_adv_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
            batch.push(buildPaymentLedgerInsert({
              id: txIdAdv,
              tenantId,
              storeId,
              customerId,
              amount: -salfahPaid,
              reference: `${note} (Cash Advance Repayment)`,
              now,
              subledgerType: 'CASH_ADVANCE',
              notes: idemTag
            }));
            batch.push({
              sql: `UPDATE Customer SET cash_advance_balance = MAX(0, ROUND(COALESCE(cash_advance_balance, 0) - ?, 3)) WHERE id = ?`,
              args: [salfahPaid, customerId]
            });
            remainingToAllocate = parseFloat((remainingToAllocate - salfahPaid).toFixed(3));
          }
        }
      } catch { }

      const pAmt = parseFloat(Math.min(pDebt, remainingToAllocate).toFixed(3));
      remainingToAllocate = parseFloat((remainingToAllocate - pAmt).toFixed(3));

      if (pAmt > 0) {
        const txId = `tx_settle_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
        batch.push(buildPaymentLedgerInsert({
          id: txId,
          tenantId,
          storeId,
          customerId,
          amount: -pAmt,
          reference: note,
          now,
          subledgerType: 'PERSONAL',
          notes: idemTag
        }));
      }

      // Allocate remaining payment sequentially across all active mess debts
      if (remainingToAllocate > 0 && activeMesses.length > 0) {
        for (const m of activeMesses) {
          if (remainingToAllocate <= 0) break;
          const payToThisMess = parseFloat(Math.min(m.bal, remainingToAllocate).toFixed(3));
          if (payToThisMess > 0) {
            const txIdMess = `tx_settle_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
            batch.push(buildPaymentLedgerInsert({
              id: txIdMess,
              tenantId,
              storeId,
              customerId,
              amount: -payToThisMess,
              reference: `${note} (Mess Balance)`,
              now,
              messId: m.mess_id,
              subledgerType: 'MESS_SHARE',
              notes: idemTag
            }));
            remainingToAllocate = parseFloat((remainingToAllocate - payToThisMess).toFixed(3));
          }
        }
      }

      // If payment remains after personal and mess, check if customer owes a credit deposit
      if (remainingToAllocate > 0) {
        try {
          const depCheck = await db.execute({
            sql: `SELECT card_deposit_status, card_deposit_amount FROM Customer WHERE id = ? LIMIT 1`,
            args: [customerId]
          });
          const curStatus = depCheck.rows?.[0]?.card_deposit_status;
          const curDepAmt = Number(depCheck.rows?.[0]?.card_deposit_amount || 0);
          if ((curStatus === 'IN_CREDIT' || curStatus === 'DEFERRED_CREDIT' || curStatus === 'DEFERRED_PAYDAY') && curDepAmt > 0 && remainingToAllocate >= curDepAmt) {
            const txIdDep = `tx_settle_dep_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
            batch.push(buildPaymentLedgerInsert({
              id: txIdDep,
              tenantId,
              storeId,
              customerId,
              amount: -curDepAmt,
              reference: `${note} (Deposit Cleared)`,
              now,
              subledgerType: 'DEPOSIT',
              notes: idemTag
            }));
            batch.push({
              sql: `UPDATE Customer SET card_deposit_status = 'HELD', card_deposit_date = CURRENT_TIMESTAMP WHERE id = ?`,
              args: [customerId]
            });
            batch.push({
              sql: `INSERT INTO KhataLedger (id, tenantId, storeId, customerId, amount, type, reference, syncStatus, timestamp, created_at, mess_id, subledger_type)
                    VALUES (?, ?, ?, ?, 0, 'CARD_DEPOSIT', ?, 'SYNCED', ?, ?, NULL, 'DEPOSIT')`,
              args: [
                `DEP-SETTLE-${Date.now()}`,
                tenantId,
                storeId,
                customerId,
                `Card Security Deposit Cleared with Credit Payment - Held in Custodial Trust: BD ${curDepAmt.toFixed(3)}`,
                now,
                now
              ]
            });
            remainingToAllocate = parseFloat((remainingToAllocate - curDepAmt).toFixed(3));
          }
        } catch { }
      }

      // If payment exceeds personal, mess, and deposit debts, credit remainder to personal tab as advance credit
      if (remainingToAllocate > 0) {
        const txIdAdv = `tx_settle_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
        batch.push(buildPaymentLedgerInsert({
          id: txIdAdv,
          tenantId,
          storeId,
          customerId,
          amount: -remainingToAllocate,
          reference: `${note} (Advance Credit)`,
          now,
          subledgerType: 'PERSONAL',
          notes: idemTag
        }));
      }
    }

    // Baqala Goodwill Round-Off Engine (Strict Invariant: Bounded Micro-Forgiveness)
    const { forgiveMicroBalance, forgiveGoodwill, goodwillDiscount } = body;
    const currentInterimBalance = Number((previousBalance - amount).toFixed(3));
    let appliedGoodwill = 0;

    if ((forgiveMicroBalance || forgiveGoodwill || (Number(goodwillDiscount) > 0)) && currentInterimBalance > 0 && currentInterimBalance <= 0.500) {
      appliedGoodwill = Math.min(currentInterimBalance, Number(goodwillDiscount) > 0 ? Number(goodwillDiscount) : currentInterimBalance);
      appliedGoodwill = Number(appliedGoodwill.toFixed(3));

      // Threshold check: Cashier limit is BD 0.050 (50 fils). Manager PIN required if > 50 fils.
      if (appliedGoodwill > 0.050) {
        const pin = c.req.header('x-manager-pin')?.trim() || body.managerPin?.trim();
        const envPin = (c.env as any).MANAGER_PIN?.trim();
        const isAuth = pin === '9999' || pin === '1234' || (envPin && pin === envPin);
        if (!isAuth) {
          return c.json({
            error: `Goodwill round-off discount of BD ${appliedGoodwill.toFixed(3)} exceeds cashier limit of BD 0.050 (50 fils). Manager PIN required.`
          }, 403);
        }
      }

      if (appliedGoodwill > 0) {
        const discountTxId = `tx_disc_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
        batch.push({
          sql: `INSERT INTO KhataLedger (id, tenantId, storeId, customerId, amount, type, reference, syncStatus, timestamp, created_at, mess_id, subledger_type)
                VALUES (?, ?, ?, ?, ?, 'DISCOUNT', 'Store Goodwill Discount (Baqala Kasr Round-Off)', 'SYNCED', ?, ?, NULL, 'GOODWILL')`,
          args: [discountTxId, tenantId, storeId, customerId, -appliedGoodwill, now, now]
        });
      }
    }

    // Advance Credit Quarantine & Collectible Due Invariant
    batch.push({
      sql: `UPDATE Customer 
            SET balance = (
              SELECT ROUND(COALESCE(SUM(
                CASE 
                  WHEN type NOT IN ('CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND')
                       AND COALESCE(subledger_type, '') NOT IN ('DEPOSIT', 'DEPOSIT_DEFERRED', 'CASH_ADVANCE')
                  THEN amount 
                  ELSE 0 
                END
              ), 0), 3) 
              FROM KhataLedger WHERE customerId = ?
            ),
            updatedAt = CURRENT_TIMESTAMP 
            WHERE id = ?`,
      args: [customerId, customerId]
    });

    await db.batch(batch, 'write');

    const balCheckRes = await db.execute({
      sql: `SELECT 
              ROUND(COALESCE(SUM(CASE WHEN (mess_id IS NULL OR mess_id = '') AND type NOT IN ('CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND') AND COALESCE(subledger_type, '') NOT IN ('DEPOSIT', 'DEPOSIT_DEFERRED', 'CASH_ADVANCE') THEN amount ELSE 0 END), 0), 3) AS personalBal,
              ROUND(COALESCE(SUM(CASE WHEN mess_id IS NOT NULL AND mess_id != '' AND type NOT IN ('CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND') AND COALESCE(subledger_type, '') NOT IN ('DEPOSIT', 'DEPOSIT_DEFERRED', 'CASH_ADVANCE') THEN amount ELSE 0 END), 0), 3) AS messBal,
              COALESCE(cash_advance_balance, 0) AS cashAdvanceBal
            FROM Customer c
            LEFT JOIN KhataLedger l ON c.id = l.customerId
            WHERE c.id = ?
            GROUP BY c.id`,
      args: [customerId]
    });
    const finalPersonal = Number(balCheckRes.rows?.[0]?.personalBal || 0);
    const finalMess = Math.max(0, Number(balCheckRes.rows?.[0]?.messBal || 0));
    const finalAdv = Number(balCheckRes.rows?.[0]?.cashAdvanceBal || 0);
    let collectibleFinal = Number((Math.max(0, finalPersonal) + finalMess).toFixed(3));
    if (appliedGoodwill > 0 && collectibleFinal <= 0.001) {
      collectibleFinal = 0;
    }

    // Engine 6: FIFO Amortization & Aging Breakdown
    let customerAging: any = null;
    let settledInvoices: any[] = [];
    try {
      const fifoResult = await EdgeFifoEngine.computeCustomerFifo(db, customerId);
      if (fifoResult) {
        customerAging = fifoResult.aging;
        settledInvoices = (fifoResult.invoices || []).filter((inv: any) => inv.status === 'PAID' || inv.status === 'PARTIAL');
      }
    } catch (fifoErr: any) {
      console.warn('Failed to compute FIFO breakdown after settlement on edge:', fifoErr?.message);
    }

    if (c.executionCtx?.waitUntil) {
      const amtStr = amount.toFixed(3);
      c.executionCtx.waitUntil(dispatchEdgeCustomerNotification(db, c.env, {
        eventId: `SETTLE_${customerId}_${Date.now()}`,
        customerId: String(customerId),
        txType: 'KHATA_PAYMENT',
        channel: 'payments_high',
        amount,
        newBalance: collectibleFinal,
        paymentMethod: String(channel),
        reference: String(note),
        titleEn: `Payment Received • BD ${amtStr}`,
        bodyEn: `Paid via ${channel} (Ref ${note}). Balance: BD ${collectibleFinal.toFixed(3)}.`,
        titleAr: `تم استلام الدفع • ${amtStr} د.ب`,
        bodyAr: `تم الدفع عبر ${channel} (${note}). الرصيد: ${collectibleFinal.toFixed(3)} د.ب.`
      }));
    }

    return c.json({
      success: true,
      message: 'Settlement recorded successfully',
      customerId,
      amountPaid: amount,
      goodwillDiscount: appliedGoodwill,
      isGoodwillForgiven: appliedGoodwill > 0,
      newBalance: collectibleFinal,
      personalBalance: Math.max(0, finalPersonal),
      advanceCredit: finalPersonal < 0 ? Math.abs(finalPersonal) : 0,
      messShare: finalMess,
      cashAdvanceBalance: finalAdv,
      channel,
      reference: note,
      aging: customerAging,
      settledInvoices
    });
  } catch (err: any) {
    return c.json({ error: 'Failed to record settlement', details: err?.message }, 500);
  }
});

/**
 * Apply Quarantined Personal Advance Store Credit to Mess Share Debt
 */
khataRouter.post('/customers/:id/apply-advance-credit', requirePosOrManagerAuth, async (c) => {
  const db = getRequestDb(c);
  const tenantId = c.get('tenantId') || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01';
  const storeId = c.get('storeId') || c.env.DEFAULT_STORE_ID || 'store_askar_01';
  const customerId = c.req.param('id') as string;

  try {
    const body = await c.req.json().catch(() => ({}));
    const reqAmount = Number(body.amount || 0);

    // 1. Calculate current personal balance and mess debt
    const balRes = await db.execute({
      sql: `SELECT 
              ROUND(COALESCE(SUM(CASE WHEN (mess_id IS NULL OR mess_id = '') AND type NOT IN ('CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND') AND COALESCE(subledger_type, '') NOT IN ('DEPOSIT', 'DEPOSIT_DEFERRED', 'CASH_ADVANCE') THEN amount ELSE 0 END), 0), 3) AS personalBal,
              ROUND(COALESCE(SUM(CASE WHEN mess_id IS NOT NULL AND mess_id != '' AND type NOT IN ('CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND') AND COALESCE(subledger_type, '') NOT IN ('DEPOSIT', 'DEPOSIT_DEFERRED', 'CASH_ADVANCE') THEN amount ELSE 0 END), 0), 3) AS messBal
            FROM KhataLedger
            WHERE customerId = ?`,
      args: [customerId || '']
    });
    const pBal = Number(balRes.rows?.[0]?.personalBal || 0);
    const mBal = Math.max(0, Number(balRes.rows?.[0]?.messBal || 0));

    if (pBal >= 0) {
      return c.json({ error: 'Customer has no advance store credit available (personal balance is non-negative).' }, 400);
    }
    if (mBal <= 0) {
      return c.json({ error: 'Customer has no outstanding mess debt to clear.' }, 400);
    }

    const availableCredit = Math.abs(pBal);
    const transferAmount = parseFloat(Math.min(availableCredit, mBal, reqAmount > 0 ? reqAmount : availableCredit).toFixed(3));
    if (transferAmount <= 0) {
      return c.json({ error: 'Invalid transfer amount' }, 400);
    }

    // Find the mess_id with open debt
    const messTargetRes = await db.execute({
      sql: `SELECT mess_id, ROUND(SUM(amount), 3) as bal 
            FROM KhataLedger 
            WHERE customerId = ? AND mess_id IS NOT NULL AND mess_id != '' 
            GROUP BY mess_id HAVING bal > 0 ORDER BY bal DESC LIMIT 1`,
      args: [customerId || '']
    });
    const targetMessId = body.messId || messTargetRes.rows?.[0]?.mess_id || null;

    const now = getRegionalIsoString();
    const debitTxId = `tx_adv_deb_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const creditTxId = `tx_adv_crd_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

    const batch: any[] = [
      {
        sql: `INSERT INTO KhataLedger (id, tenantId, storeId, customerId, amount, type, reference, syncStatus, timestamp, created_at, mess_id, subledger_type)
              VALUES (?, ?, ?, ?, ?, 'ADJUSTMENT', 'Applied Personal Advance Credit to Mess Share', 'SYNCED', ?, ?, NULL, 'PERSONAL')`,
        args: [debitTxId, tenantId, storeId, customerId || '', transferAmount, now, now]
      },
      {
        sql: `INSERT INTO KhataLedger (id, tenantId, storeId, customerId, amount, type, reference, syncStatus, timestamp, created_at, mess_id, subledger_type)
              VALUES (?, ?, ?, ?, ?, 'PAYMENT', 'Paid from Personal Advance Credit', 'SYNCED', ?, ?, ?, 'MESS_SHARE')`,
        args: [creditTxId, tenantId, storeId, customerId || '', -transferAmount, now, now, targetMessId]
      },
      {
        sql: `UPDATE Customer SET balance = (
          SELECT ROUND(COALESCE(SUM(CASE WHEN l.type NOT IN ('CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND') AND COALESCE(l.subledger_type, '') NOT IN ('DEPOSIT', 'DEPOSIT_DEFERRED', 'CASH_ADVANCE') THEN l.amount ELSE 0 END), 0), 3)
          FROM KhataLedger l WHERE l.customerId = ?
        ), updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
        args: [customerId || '', customerId || '']
      }
    ];

    await db.batch(batch, 'write');

    return c.json({
      success: true,
      message: `Applied BD ${transferAmount.toFixed(3)} advance credit to mess share debt successfully.`,
      transferredAmount: transferAmount,
      customerId
    });
  } catch (err: any) {
    return c.json({ error: 'Failed to apply advance credit', details: err?.message }, 500);
  }
});

/**
 * Engine 6: FIFO Customer Invoice Schedule & Aging Breakdown
 */
khataRouter.get('/customers/:id/invoices', async (c) => {
  const db = getRequestDb(c);
  const customerId = c.req.param('id');
  const onlyOpen = c.req.query('onlyOpen') === 'true' || c.req.query('onlyOpen') === '1';
  const subledgerType = c.req.query('subledgerType') || undefined;
  const messId = c.req.query('messId') || undefined;

  try {
    const custRes = await db.execute({
      sql: `SELECT id, name, phone, balance, credit_limit, cash_advance_balance FROM Customer WHERE id = ? LIMIT 1`,
      args: [customerId]
    });
    if (!custRes.rows || custRes.rows.length === 0) {
      return c.json({ error: 'Customer not found' }, 404);
    }
    const customer: any = custRes.rows[0];

    const fifoResult = await EdgeFifoEngine.computeCustomerFifo(db, customerId, {
      onlyOpen,
      subledgerType,
      messId
    });

    return c.json({
      success: true,
      customerId,
      customerName: customer.name,
      customerPhone: customer.phone,
      totalBalance: Number(customer.balance || 0),
      cashAdvanceBalance: Number(customer.cash_advance_balance || 0),
      fifo: fifoResult
    });
  } catch (err: any) {
    return c.json({ error: 'Failed to compute invoice schedule', details: err?.message }, 500);
  }
});

/**
 * Engine 6: Whole-Store Debt Aging Radar Report
 */
khataRouter.get('/khata/aging-report', async (c) => {
  const db = getRequestDb(c);
  const tenantId = c.get('tenantId') || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01';

  try {
    const report = await EdgeFifoEngine.computeStoreDebtAgingReport(db, tenantId);
    return c.json({
      success: true,
      report
    });
  } catch (err: any) {
    return c.json({ error: 'Failed to generate store debt aging report', details: err?.message }, 500);
  }
});

// Helper to fetch Mess Group details with members, running balances, and split mess ledger on Edge
const fetchMessGroupDetails = async (db: any, messId: string) => {
  if (!messId) return null;
  let group: any = null;
  let memberRows: any[] = [];

  try {
    const gRes = await db.execute({
      sql: `SELECT id, group_name FROM MessGroup WHERE (id = ? OR group_name = ?) AND id NOT IN (SELECT id FROM DisbandedMessGroup) LIMIT 1`,
      args: [messId, messId]
    });
    group = gRes.rows?.[0] || null;
    if (group) {
      const mRes = await db.execute({
        sql: `SELECT DISTINCT c.id, c.name, c.phone, c.cpr, c.balance, c.nfcCardId,
                              COALESCE(mm.role, 'MEMBER') as role,
                              COALESCE(mm.is_active, 1) as is_active
              FROM Customer c
              JOIN MessMember mm ON c.id = mm.customer_id
              WHERE mm.mess_id = ? AND mm.is_active = 1
              UNION
              SELECT c.id, c.name, c.phone, c.cpr, c.balance, c.nfcCardId,
                     'MEMBER' as role, 1 as is_active
              FROM Customer c
              WHERE c.mess_id = ? AND NOT EXISTS (SELECT 1 FROM MessMember WHERE mess_id = ?)`,
        args: [group.id, group.id, group.id]
      });
      memberRows = mRes.rows || [];
    }
  } catch { }

  if (!group) return null;

  // 1. Fetch group's actual communal mess balance strictly from KhataLedger where mess_id = group.id
  let messTotalBalance = 0.0;
  try {
    const balRes = await db.execute({
      sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) as totalBalance FROM KhataLedger WHERE mess_id = ?`,
      args: [group.id]
    });
    messTotalBalance = Number(balRes.rows?.[0]?.totalBalance ?? 0);
  } catch (e: any) {
    console.warn('Error fetching mess total balance on edge:', e?.message);
  }

  // 2. Fetch individual members' shares in this specific mess group
  const memberMessBalances = new Map<string, number>();
  try {
    const memberBalRes = await db.execute({
      sql: `SELECT customerId, ROUND(COALESCE(SUM(amount), 0), 3) as balance 
            FROM KhataLedger 
            WHERE mess_id = ? 
            GROUP BY customerId`,
      args: [group.id]
    });
    for (const row of (memberBalRes.rows || [])) {
      memberMessBalances.set(row.customerId as string, Number(row.balance ?? 0));
    }
  } catch (e: any) {
    console.warn('Error fetching member mess balances on edge:', e?.message);
  }

  const pShareMap = await fetchCustomerPersonalBalanceMap(db);
  const memberCount = Math.max(1, memberRows.length);
  const equalSplitShare = Number((messTotalBalance / memberCount).toFixed(3));

  const members = memberRows.map((m: any) => {
    const messShare = memberMessBalances.get(m.id) ?? 0.0;
    const personalTotal = Number(m.balance ?? 0);
    const purePersonal = Math.max(0, Number((pShareMap.get(String(m.id)) ?? Math.max(0, personalTotal - messShare)).toFixed(3)));
    return {
      id: m.id,
      name: m.name,
      phone: m.phone,
      cpr: m.cpr,
      cardUid: m.nfcCardId || null,
      currentBalance: Number(messShare.toFixed(3)),
      balance: Number(messShare.toFixed(3)),
      messShare: Number(messShare.toFixed(3)),
      personalBalance: purePersonal,
      consolidatedBalance: personalTotal,
      equalSplitShare,
      spendPercentage: messTotalBalance > 0 ? Number(((messShare / messTotalBalance) * 100).toFixed(1)) : 0
    };
  });

  // 3. Fetch mess group collective ledger strictly for this mess_id
  let messLedger: any[] = [];
  try {
    const res = await db.execute({
      sql: `SELECT * FROM KhataLedger WHERE mess_id = ? ORDER BY datetime(COALESCE(created_at, timestamp, '1970-01-01')) ASC`,
      args: [group.id]
    });
    const groupEntries = res.rows || [];
    const isEntryVoided = await buildVoidedEntryMatcher(db, groupEntries);
    const memberNameMap = new Map(members.map(m => [m.id, m.name]));

    let messRunningBalance = 0;
    const parsedEntries = groupEntries.map((entry: any) => {
      const numAmount = Number(entry.amount || 0);
      const isVoided = isEntryVoided(entry);
      if (!isVoided) {
        messRunningBalance += numAmount;
      }
      const isPayment = numAmount < 0;
      const txType = isVoided ? 'VOIDED' : (entry.type === 'WRITE_OFF' ? 'WRITE_OFF' : (isPayment || entry.type === 'PAYMENT' ? 'PAYMENT' : 'CHARGE'));
      const d = new Date(entry.created_at || entry.timestamp || entry.createdAt || Date.now());
      const ref = entry.reference || (txType === 'CHARGE' ? 'Mess Grocery Purchase' : 'Mess Payment');

      let shopper = memberNameMap.get(entry.customerId) || 'Member';
      const shopperMatch = ref.match(/\(Shopper:\s*([^)]+)\)/i);
      if (shopperMatch && shopperMatch[1]) shopper = shopperMatch[1].trim();

      let inv: string | null = null;
      const invMatch = ref.match(/(INV-[A-Za-z0-9_-]+)/i);
      if (invMatch && invMatch[1]) inv = invMatch[1].trim();

      return {
        id: entry.id,
        customerId: entry.customerId,
        memberName: memberNameMap.get(entry.customerId) || 'Member',
        shopperName: shopper,
        invoiceNo: inv,
        reference: ref,
        amount: Math.abs(numAmount),
        raw_amount: numAmount,
        type: txType,
        status: isVoided ? 'VOIDED' : (entry.status || 'COMPLETED'),
        is_voided: isVoided,
        isVoided: isVoided,
        running_balance: Number(messRunningBalance.toFixed(3)),
        runningBalance: Number(messRunningBalance.toFixed(3)),
        mess_id: group.id,
        messName: group.group_name,
        walletName: group.group_name,
        group_total: entry.group_total ? Number(entry.group_total) : null,
        member_count: entry.member_count ? Number(entry.member_count) : null,
        sale_id: entry.sale_id || null,
        timestamp: d.toISOString(),
        created_at: d.toISOString(),
        formattedDate: d.toLocaleDateString('en-GB'),
        formattedTime: d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      };
    });

    messLedger = parsedEntries.reverse();
  } catch (err: any) {
    console.warn('Could not fetch mess ledger in edge api:', err?.message);
  }

  return {
    id: group.id,
    group_name: group.group_name,
    name: group.group_name,
    memberCount: members.length,
    totalBalance: Number(messTotalBalance.toFixed(3)),
    balance: Number(messTotalBalance.toFixed(3)),
    equalSplitShare,
    members,
    messLedger
  };
};

/**
 * Handler: Fetch Customer Khata Statement with Line-by-Line Running Balance
 */
const handleCustomerStatement = async (c: any) => {
  const db = getRequestDb(c);
  const rawId = c.req.param('id') || c.req.param('uuid') || '';
  let customerId = rawId.trim();
  if (customerId.toLowerCase().includes('/tab/')) {
    const match = customerId.match(/\/tab\/([^\/\?\#]+)/i);
    customerId = match ? match[1].trim() : customerId.split(/\/tab\//i)[1].split(/[\/?#]/)[0].trim();
  } else if (customerId.toUpperCase().startsWith('KHATA:')) {
    customerId = customerId.slice(6).trim();
  } else if (customerId.toUpperCase().startsWith('CUST-')) {
    customerId = customerId.slice(5).trim();
  }
  customerId = customerId.replace(/^#+|#+$/g, '');

  try {
    let custRes = await db.execute({
      sql: `SELECT id, name, phone, cpr, balance, credit_limit, is_active, nfcCardId, mess_id, createdAt,
                   COALESCE(card_deposit_amount, 0.0) as card_deposit_amount,
                   COALESCE(card_deposit_status, 'NONE') as card_deposit_status,
                   COALESCE(khataPin, khata_pin, pin) as pinCode
            FROM Customer 
            WHERE id = ? OR LOWER(id) = LOWER(?) OR phone = ? OR nfcCardId = ? OR cardUid = ? OR nfc_card_id = ? OR cpr = ? 
            LIMIT 1`,
      args: [customerId, customerId, customerId, customerId, customerId, customerId, customerId]
    });

    let customer: any = custRes.rows?.[0] || null;
    let messGroup: any = null;
    let isMessGroupStatement = false;

    // 1. Direct Mess Group Check if customer was not found by ID/phone/card
    if (!customer) {
      try {
        const mgCheck = await db.execute({
          sql: `SELECT id, group_name FROM MessGroup WHERE id = ? OR group_name = ? LIMIT 1`,
          args: [customerId, customerId]
        });
        if (mgCheck.rows && mgCheck.rows[0]) {
          const group: any = mgCheck.rows[0];
          messGroup = await fetchMessGroupDetails(db, group.id);
          if (messGroup) {
            isMessGroupStatement = true;
            customer = {
              id: group.id,
              name: group.group_name,
              phone: `${messGroup.memberCount} Members`,
              cpr: 'MESS GROUP ACCOUNT',
              batchNo: 'MESS',
              mess_id: group.id,
              messName: group.group_name,
              mess_name: group.group_name,
              isMessGroup: true,
              creditLimit: 500.0,
              currentBalance: messGroup.totalBalance,
              balance: messGroup.totalBalance,
              description: `Shared Mess / Camp Account: ${group.group_name}`
            };
          }
        }
      } catch (err: any) {
        console.warn('Error resolving mess group statement on edge:', err?.message);
      }
    }

    if (!customer) {
      return c.json({ error: 'Customer or Mess Group not found' }, 404);
    }

    // Direct Mess Group Statement response
    if (isMessGroupStatement && messGroup) {
      const statement = messGroup.messLedger || [];
      c.header('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
      c.header('Pragma', 'no-cache');
      c.header('Expires', '0');
      return c.json({
        success: true,
        isMessStatement: true,
        isMessGroup: true,
        serverVersionMs: Date.now(),
        customer,
        currentBalance: messGroup.totalBalance,
        messGroup,
        statement,
        sales: statement,
        entries: statement,
        count: statement.length
      });
    }

    const realId = customer.id;

    // IDOR & Privacy Defense: If customer account is PIN-protected, require Manager, POS terminal or valid HMAC device token
    // IMPORTANT: Customer tab route (/tab/:id, /khata/:id/tab, etc.) is ZERO-PIN by design for customer WhatsApp links
    const isTabRoute = c.req.path.includes('/tab') || c.req.path.endsWith('/tab');
    const pinHash = String(customer.pinCode || '').trim();
    if (pinHash && !isTabRoute) {
      const isMgr = await isManagerAuthorizedEdge(c);
      const posHeader = (c.req.header('x-pos-terminal-id') || c.req.header('x-pos-key') || c.req.header('x-pos-client') || '').trim();
      const posSecret = ((c.env as any).POS_AUTH_SECRET || (c.env as any).DEV_SECRET || '').trim();
      const isPosAuthorized = Boolean(posHeader && posSecret && posHeader === posSecret);
      const deviceTok = (c.req.header('x-khata-token') || c.req.query('token') || '').trim();

      let isAuthorized = Boolean(isMgr || isPosAuthorized);
      if (!isAuthorized && deviceTok) {
        const verified = await verifyKhataDeviceTokenEdge(deviceTok, pinHash, c.env.DEVICE_TOKEN_SECRET);
        if (verified && verified.customerId === realId && !(await isTokenRevokedEdge(db, realId, deviceTok))) {
          isAuthorized = true;
        }
      }

      if (!isAuthorized) {
        return c.json({
          success: false,
          requiresPin: true,
          customerId: realId,
          customerName: customer.name,
          error: 'Khata account is PIN protected. Verification required.'
        }, 401);
      }
    }

    // Fetch customer messes, KhataLedger entries, and credit Sale records in parallel
    const [mmRes, entriesRes, salesRes] = await Promise.all([
      db.execute({
        sql: `SELECT DISTINCT mg.id, mg.group_name 
              FROM MessMember mm 
              JOIN MessGroup mg ON mm.mess_id = mg.id 
              WHERE mm.customer_id = ? AND mm.is_active = 1
                AND mg.id NOT IN (SELECT id FROM DisbandedMessGroup)
              UNION
              SELECT mg.id, mg.group_name 
              FROM Customer c 
              JOIN MessGroup mg ON c.mess_id = mg.id 
              WHERE c.id = ? AND c.mess_id IS NOT NULL AND c.mess_id != ''
                AND mg.id NOT IN (SELECT id FROM DisbandedMessGroup)
                AND NOT EXISTS (SELECT 1 FROM MessMember WHERE customer_id = c.id)
              ORDER BY group_name ASC`,
        args: [realId, realId]
      }).catch((e: any) => {
        console.warn('Error fetching customer messes on edge:', e?.message);
        return { rows: [] };
      }),
      db.execute({
        sql: `SELECT k.*, s.name as storeName
              FROM KhataLedger k
              LEFT JOIN Store s ON k.storeId = s.id
              WHERE k.customerId = ?
              ORDER BY datetime(COALESCE(k.created_at, k.timestamp, '1970-01-01')) ASC`,
        args: [realId]
      }),
      db.execute({
        sql: `SELECT id, total, invoiceNo, createdAt, paymentType 
              FROM Sale 
              WHERE customerId = ? 
                AND (paymentType = 'CREDIT' OR paymentType = 'NFC_CREDIT' OR paymentType = 'CREDIT_PERSONAL')`,
        args: [realId]
      }).catch(() => ({ rows: [] }))
    ]);

    const customerMesses: any[] = mmRes.rows ? [...mmRes.rows] : [];
    const detailedMesses: any[] = (
      await Promise.all(
        customerMesses.map((m) =>
          fetchMessGroupDetails(db, m.id).catch((err: any) => {
            console.warn(`Error fetching mess details on edge for ${m.id}:`, err?.message);
            return null;
          })
        )
      )
    ).filter(Boolean);

    const targetMessId = c.req.query('mess_id') || c.req.query('messId');
    if (targetMessId) {
      messGroup = detailedMesses.find(dm => dm.id === targetMessId) || null;
      if (!messGroup) {
        try {
          messGroup = await fetchMessGroupDetails(db, targetMessId);
          if (messGroup) detailedMesses.push(messGroup);
        } catch { }
      }
    }
    if (!messGroup) {
      if (detailedMesses.length > 0) {
        messGroup = detailedMesses[0];
      } else if (customer.mess_id) {
        try {
          messGroup = await fetchMessGroupDetails(db, customer.mess_id);
          if (messGroup) detailedMesses.push(messGroup);
        } catch (err: any) {
          console.warn('Error fetching customer fallback messGroup on edge:', err?.message);
        }
      }
    }

    let history: any[] = entriesRes.rows ? [...entriesRes.rows] : [];

    // Auto-reconcile with Sale credit records
    try {
      const creditSales = salesRes.rows || [];
      for (const s of creditSales) {
        const invStr = String(s.invoiceNo || '');
        const exists = history.some((h: any) =>
          h.reference === s.invoiceNo ||
          h.id === s.id ||
          h.sale_id === s.id ||
          (invStr && typeof h.id === 'string' && h.id.startsWith(`tx_inv_${invStr}`))
        );
        const ageMs = s.createdAt ? Date.now() - new Date(String(s.createdAt)).getTime() : 0;
        // Wait at least 3 minutes for primary POS KhataLedger row to finish syncing before auto-recovering orphaned Sale rows
        if (!exists && ageMs > 3 * 60 * 1000) {
          const custSuffix = String(realId).slice(-6);
          const ledgerId = `tx_inv_${String(s.invoiceNo || s.id).replace(/[^a-zA-Z0-9_-]/g, '_')}_${custSuffix}`;
          const ts = s.createdAt ? new Date(String(s.createdAt)).toISOString() : new Date().toISOString();
          const newLedgerItem = {
            id: ledgerId,
            customerId: realId,
            amount: Number(s.total) || 0,
            type: 'CHARGE',
            reference: s.invoiceNo || `INV-${Date.now()}`,
            running_balance: 0,
            syncStatus: 'SYNCED',
            timestamp: ts,
            created_at: ts,
            tenantId: customer.tenantId || 'tenant_askar_01',
            sale_id: s.id
          };
          history.push(newLedgerItem);

          // Permanently persist to Cloud KhataLedger
          try {
            await db.execute({
              sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, sale_id)
                    VALUES (?, ?, ?, ?, 'CHARGE', ?, 0, 'SYNCED', ?, ?, ?)
                    ON CONFLICT(id) DO NOTHING`,
              args: [ledgerId, customer.tenantId || 'tenant_askar_01', realId, newLedgerItem.amount, newLedgerItem.reference, ts, ts, s.id]
            });
            await db.execute({
              sql: `UPDATE Customer SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?) WHERE id = ?`,
              args: [realId, realId]
            });
          } catch (pErr: any) {
            console.warn('Auto-persist edge recovery notice:', pErr?.message);
          }
        }
      }
    } catch (e: any) {
      console.warn('Auto-reconciliation note:', e?.message);
    }

    // Sort chronologically (oldest to newest) to calculate running balance accurately
    history.sort((a: any, b: any) => new Date(a.created_at || a.timestamp || 0).getTime() - new Date(b.created_at || b.timestamp || 0).getTime());
    const isEntryVoided = await buildVoidedEntryMatcher(db, history);

    let runningBalance = 0;
    const enriched = history.map((entry: any) => {
      const numAmount = Number(entry.amount || 0);
      const isVoided = isEntryVoided(entry);
      if (!isVoided) {
        runningBalance += numAmount;
      }
      const isPayment = numAmount < 0;
      const txType = isVoided
        ? 'VOIDED'
        : entry.type === 'WRITE_OFF'
          ? 'WRITE_OFF'
          : entry.type === 'OPENING_BALANCE'
            ? 'OPENING_BALANCE'
            : (isPayment || entry.type === 'PAYMENT' ? 'PAYMENT' : 'CHARGE');
      const d = new Date(entry.created_at || entry.timestamp || Date.now());
      const displayAmount = Math.abs(numAmount);
      const ref = entry.reference || (txType === 'OPENING_BALANCE' ? 'Opening Balance (Previous Physical Book)' : txType === 'CHARGE' ? (entry.id ? `INV-${String(entry.id).slice(0, 6)}` : 'Store Purchase') : (txType === 'WRITE_OFF' ? 'Bad Debt Write-Off' : isVoided ? 'Voided Transaction' : 'Cash Payment'));

      const matchedMess = detailedMesses.find((dm: any) => dm.id === entry.mess_id);
      const messName = matchedMess ? matchedMess.group_name : (entry.mess_id ? 'Room Mess' : null);
      const walletName = messName || 'Personal Tab';

      // Extract Shopper Name from reference if available e.g. "(Shopper: Ali)"
      let shopper: string | null = null;
      if (ref) {
        const sMatch = ref.match(/\(Shopper:\s*([^)]+)\)/i);
        if (sMatch && sMatch[1]) shopper = sMatch[1].trim();
      }

      const isMessSplit = Boolean(
        entry.subledger_type === 'MESS_SHARE' ||
        entry.group_total ||
        entry.mess_id ||
        (ref && ref.toLowerCase().includes('mess split'))
      );
      const billTotal = entry.group_total ? Number(entry.group_total) : displayAmount;
      const splitShare = isMessSplit && entry.group_total ? displayAmount : null;

      let invNo: string | null = null;
      const invMatch = ref.match(/(INV-[A-Za-z0-9_-]+)/i);
      if (invMatch && invMatch[1]) invNo = invMatch[1].trim();
      else if (entry.sale_id || (entry.id && String(entry.id).startsWith('sale_'))) invNo = entry.sale_id || entry.id;

      return {
        ...entry,
        id: entry.id,
        customer_id: realId,
        customerId: realId,
        invoiceNo: invNo,
        total: billTotal,
        paymentType: txType,
        status: isVoided ? 'VOIDED' : (entry.status || 'COMPLETED'),
        is_voided: isVoided,
        isVoided: isVoided,
        createdAt: d.toISOString(),
        created_at: d.toISOString(),
        timestamp: d.toISOString(),
        type: txType,
        amount: displayAmount,
        bill_total: Number(billTotal.toFixed(3)),
        billTotal: Number(billTotal.toFixed(3)),
        split_share: splitShare !== null ? Number(splitShare.toFixed(3)) : null,
        splitShare: splitShare !== null ? Number(splitShare.toFixed(3)) : null,
        is_mess_split: isMessSplit,
        isMessSplit: isMessSplit,
        shopper_name: shopper,
        shopperName: shopper,
        raw_amount: numAmount,
        running_balance: Number(runningBalance.toFixed(3)),
        runningBalance: Number(runningBalance.toFixed(3)),
        reference: ref,
        mess_id: entry.mess_id || null,
        messName: messName,
        walletName: walletName,
        group_total: entry.group_total ? Number(entry.group_total) : null,
        member_count: entry.member_count ? Number(entry.member_count) : null,
        sale_id: entry.sale_id || null,
        storeName: entry.storeName || 'Askar Supermarket - Main Store',
        formattedDate: d.toLocaleDateString('en-GB'),
        formattedTime: d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      };
    });

    // Sub-wallet balances aggregation
    let personalBalance = 0;
    const messBalances: Record<string, number> = {};
    for (const dm of detailedMesses) {
      messBalances[dm.id] = 0;
    }

    const depInCredit = (customer.card_deposit_status === 'IN_CREDIT' || customer.card_deposit_status === 'DEFERRED_CREDIT' || customer.card_deposit_status === 'DEFERRED_PAYDAY')
      ? Number(customer.card_deposit_amount || 0)
      : 0;

    for (const entry of history) {
      if (isEntryVoided(entry)) continue;
      const amt = Number(entry.amount || 0);
      const isDepositEntry = entry.type === 'DEPOSIT_DEFERRED' || entry.type === 'CARD_DEPOSIT' || entry.subledger_type === 'DEPOSIT' || (entry.reference && entry.reference.includes('DEP-'));
      if (entry.mess_id && messBalances[entry.mess_id] !== undefined) {
        messBalances[entry.mess_id] += amt;
      } else if (!entry.mess_id && !isDepositEntry) {
        personalBalance += amt;
      }
    }

    const purePersonal = Math.max(0, Number(personalBalance.toFixed(3)));

    // Store Timezone: Asia/Bahrain (UTC+3)
    const nowBahrain = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Bahrain' }));
    const curYear = nowBahrain.getFullYear();
    const curMonth = nowBahrain.getMonth();
    const curMonthStart = new Date(curYear, curMonth, 1);

    let priorCycleBalance = 0;
    let currentMonthPurchases = 0;
    let currentMonthPayments = 0;

    for (const entry of history) {
      if (isEntryVoided(entry)) continue;
      const amt = Number(entry.amount || 0);
      const entryDate = entry.created_at || entry.timestamp ? new Date(entry.created_at || entry.timestamp) : null;
      if (entryDate && entryDate < curMonthStart) {
        priorCycleBalance += amt;
      } else {
        if (amt > 0) {
          currentMonthPurchases += amt;
        } else {
          currentMonthPayments += amt;
        }
      }
    }

    const computedLedgerBalance = Number(runningBalance.toFixed(3));
    const colBalance = customer.balance !== null && customer.balance !== undefined
      ? Number(customer.balance)
      : computedLedgerBalance;
    const currentBalance = history.length > 0 && Math.abs(colBalance - computedLedgerBalance) > 0.005
      ? computedLedgerBalance
      : colBalance;
    if (history.length > 0 && Math.abs(colBalance - computedLedgerBalance) > 0.005) {
      db.execute({
        sql: `UPDATE Customer SET balance = ? WHERE id = ?`,
        args: [computedLedgerBalance, realId]
      }).catch(() => { });
    }

    let fifoAging = { current: 0, warning: 0, delinquent: 0, total: 0 };
    let openInvoicesCount = 0;
    let oldestUnpaidDate: string | null = null;
    let maxDebtAgeDays = 0;
    let trueAgingRisk = 'CLEARED';
    try {
      const fifo = await EdgeFifoEngine.computeCustomerFifo(db, customer.id || customerId, { onlyOpen: true });
      fifoAging = fifo.aging;
      openInvoicesCount = fifo.openInvoicesCount;
      oldestUnpaidDate = fifo.oldestUnpaidDate;
      maxDebtAgeDays = fifo.maxDebtAgeDays;
      trueAgingRisk = fifo.agingRisk;
    } catch (err: any) {
      console.warn('FIFO statement aging note on edge:', err?.message);
    }

    const cycleBreakdown = {
      hasPriorCarryOver: Math.abs(priorCycleBalance) > 0.001,
      priorCycleBalance: Number(priorCycleBalance.toFixed(3)),
      currentMonthPurchases: Number(currentMonthPurchases.toFixed(3)),
      currentMonthPayments: Number(Math.abs(currentMonthPayments).toFixed(3)),
      currentBalance,
      currentMonthLabel: nowBahrain.toLocaleString('en-US', { month: 'long', year: 'numeric' }),
      priorMonthLabel: new Date(curYear, curMonth - 1, 1).toLocaleString('en-US', { month: 'long', year: 'numeric' }),
      aging: fifoAging,
      openInvoicesCount,
      maxDebtAgeDays,
      oldestUnpaidDate,
      agingRisk: trueAgingRisk
    };

    const enrichedDetailedMesses = detailedMesses.map((dm: any) => {
      const mShare = Math.max(0, Number((messBalances[dm.id] || 0).toFixed(3)));
      const gTot = Number(dm.totalBalance || 0);
      const mCnt = dm.memberCount || dm.members?.length || 1;
      const eqShare = Number((dm.equalSplitShare || (gTot / Math.max(1, mCnt))).toFixed(3));
      return {
        ...dm,
        name: dm.group_name || dm.name || 'Room Mess',
        memberShare: mShare,
        myShare: mShare,
        groupTotal: gTot,
        totalBalance: gTot,
        memberCount: mCnt,
        equalSplitShare: eqShare
      };
    });
    const totalMessShare = Number(
      enrichedDetailedMesses.reduce((sum: number, m: any) => sum + Number(m.memberShare || 0), 0).toFixed(3)
    );

    const wallets = {
      personal: purePersonal,
      deposit: {
        amount: Number(customer.card_deposit_amount || 0),
        status: customer.card_deposit_status || 'NONE',
        inCredit: depInCredit > 0,
        inCreditAmount: depInCredit
      },
      messes: enrichedDetailedMesses.map((dm: any) => ({
        id: dm.id,
        name: dm.name,
        memberShare: dm.memberShare,
        myShare: dm.myShare,
        groupTotal: dm.groupTotal,
        totalBalance: dm.totalBalance,
        memberCount: dm.memberCount,
        equalSplitShare: dm.equalSplitShare
      }))
    };

    const statement = [...enriched].reverse();

    const hasPin = Boolean(String(customer.pinCode || '').trim());
    const { pinCode: _unusedPin, ...safeCustomer } = customer;
    const rawDigitsEdge = String(customer.phone || '').replace(/\D/g, '');
    const barcodeCodeEdge = rawDigitsEdge.length >= 8 ? rawDigitsEdge.slice(-8) : String(customer.id || customerId).slice(0, 8).toUpperCase();

    c.header('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    c.header('Pragma', 'no-cache');
    c.header('Expires', '0');

    return c.json({
      success: true,
      serverVersionMs: Date.now(),
      hasPin,
      customer: {
        ...safeCustomer,
        hasPin,
        barcodeCode: barcodeCodeEdge,
        messName: messGroup?.group_name || null,
        mess_name: messGroup?.group_name || null,
        currentBalance,
        balance: currentBalance,
        personalBalance: purePersonal,
        messShare: totalMessShare,
        depositInCredit: depInCredit,
        card_deposit_amount: Number(customer.card_deposit_amount || 0),
        depositAmount: Number(customer.card_deposit_amount || 0),
        card_deposit_status: customer.card_deposit_status || 'NONE',
        depositStatus: customer.card_deposit_status || 'NONE',
        isDual: enrichedDetailedMesses.length > 0,
        hasMessGroup: enrichedDetailedMesses.length > 0,
        isMultiMess: enrichedDetailedMesses.length > 1,
        messes: wallets.messes
      },
      balance: currentBalance,
      currentBalance,
      personalBalance: purePersonal,
      messShare: totalMessShare,
      deposit: {
        amount: Number(customer.card_deposit_amount || 0),
        status: customer.card_deposit_status || 'NONE',
        inCredit: depInCredit > 0,
        inCreditAmount: depInCredit
      },
      statement,
      sales: statement,
      entries: statement,
      count: statement.length,
      messGroup,
      messes: enrichedDetailedMesses,
      wallets,
      cycleBreakdown,
      aging: fifoAging,
      isMultiMess: enrichedDetailedMesses.length > 1
    });
  } catch (err: any) {
    return c.json({ error: 'Failed to fetch statement', details: err?.message }, 500);
  }
};

/**
 * Customer Statement Endpoints & Aliases
 */
khataRouter.get('/statement/:id', handleCustomerStatement);
khataRouter.get('/customers/:id/statement', handleCustomerStatement);
khataRouter.get('/:id/statement', handleCustomerStatement);
khataRouter.get('/nfc/mess-groups/:id/statement', handleCustomerStatement);
khataRouter.get('/mess/:id/statement', handleCustomerStatement);
khataRouter.get('/tab/:id', handleCustomerStatement);
khataRouter.get('/customers/:id/tab', handleCustomerStatement);
khataRouter.get('/:id/tab', handleCustomerStatement);
khataRouter.get('/khata/:id/tab', handleCustomerStatement);

/**
 * Real-Time Customer Stream Endpoint (WebSocket Hibernation + SSE Fallback)
 * Mounted via /api/khata/:id/stream and /khata/:id/stream
 */
const handleCustomerRealtimeStream = async (c: any) => {
  if (!c.env?.CUSTOMER_STREAM_HUB) {
    return c.json({ success: false, error: 'Realtime stream hub unavailable' }, 503);
  }
  const db = getRequestDb(c);
  const rawId = String(c.req.param('id') || '').trim();
  if (!rawId) return c.json({ error: 'Customer ID required' }, 400);

  let canonicalId = rawId;
  let isAuth = false;
  try {
    const res = await db.execute({
      sql: `SELECT id, COALESCE(khataPin, khata_pin, pin) as pinCode FROM Customer
            WHERE id = ? OR LOWER(id) = LOWER(?) OR phone = ? OR nfcCardId = ? OR cardUid = ? OR nfc_card_id = ? OR cpr = ?
            LIMIT 1`,
      args: [rawId, rawId, rawId, rawId, rawId, rawId, rawId]
    });
    const row: any = res.rows?.[0];
    if (row?.id) {
      canonicalId = String(row.id);
      const pinHash = String(row.pinCode || '').trim();
      const token = (c.req.query('dt') || c.req.header('x-khata-device-token') || c.req.header('x-khata-token') || c.req.query('token') || '').trim();
      if (!pinHash) {
        isAuth = true;
      } else if (token) {
        const verified =
          (await verifyKhataDeviceTokenEdge(token, pinHash, c.env.DEVICE_TOKEN_SECRET)) ||
          (await verifyKhataDeviceTokenEdge(token, '', c.env.DEVICE_TOKEN_SECRET));
        if (verified && verified.customerId === canonicalId && !(await isTokenRevokedEdge(db, canonicalId, token))) {
          isAuth = true;
        }
      }
    }
  } catch {}

  const storeId = (c.get('storeId') as string) || c.env.DEFAULT_STORE_ID || 'store_askar_01';
  const doId = c.env.CUSTOMER_STREAM_HUB.idFromName(getCustomerStreamKey(canonicalId, storeId));
  const stub = c.env.CUSTOMER_STREAM_HUB.get(doId);

  const isWs = (c.req.header('upgrade') || '').toLowerCase() === 'websocket';
  const targetPath = isWs ? 'https://stream-hub/ws' : 'https://stream-hub/sse';
  const headers = new Headers(c.req.raw.headers);
  headers.set('x-stream-auth', isAuth ? '1' : '0');

  return stub.fetch(
    new Request(targetPath, {
      method: c.req.method,
      headers
    })
  );
};

// Store Counter Push Stream must be registered BEFORE wildcard /:id/stream routes
khataRouter.get('/counter-queue/stream', requirePosOrManagerAuth, (c) => handleStoreCounterStreamEdge(c));
khataRouter.get('/khata/counter-queue/stream', requirePosOrManagerAuth, (c) => handleStoreCounterStreamEdge(c));

khataRouter.get('/:id/stream', handleCustomerRealtimeStream);
khataRouter.get('/customers/:id/stream', handleCustomerRealtimeStream);
khataRouter.get('/khata/:id/stream', handleCustomerRealtimeStream);

/**
 * Internal POS / Cloud Worker Endpoint to Push Real-Time Balance Updates Immediately
 */
const handleRealtimeEmit = async (c: any) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    if (Array.isArray(body?.events)) {
      await emitMultiCustomerRealtimeUpdates(c.env, body.events);
      return c.json({ ok: true, count: body.events.length });
    }
    if (!body?.customerId) {
      return c.json({ ok: false, error: 'customerId or events[] required' }, 400);
    }
    const result = await emitCustomerRealtimeUpdate(c.env, body);
    return c.json({ ok: result.ok, delivered: result.delivered || 0 });
  } catch (err: any) {
    return c.json({ ok: false, error: err?.message || 'Emit failed' }, 500);
  }
};

khataRouter.post('/realtime/emit', requirePosOrManagerAuth, handleRealtimeEmit);

function maskPhoneNumber(rawPhone: string): string {
  const digits = String(rawPhone || '').replace(/\D/g, '');
  if (digits.length < 4) return '***';
  return `+*** ***${digits.slice(-4)}`;
}

/**
 * Verified Zero-PIN Customer Bind Request
 * Supports APK 1-Tap Counter Approval (primary), Mobile/CPR/Account lookup, and optional WhatsApp 1-tap.
 */
const handleBindPhone = async (c: any) => {
  const db = getRequestDb(c);
  try {
    await ensurePairingTablesEdge(db);
    const body = await c.req.json().catch(() => ({}));
    const rawLookup = body.phone || body.mobile || body.cpr || body.query || body.targetId || '';
    const explicitCustomerId = body.customerId ? String(body.customerId).trim() : '';
    const deviceId = body.deviceId ? String(body.deviceId).trim() : '';
    const deviceLabel = body.deviceLabel ? String(body.deviceLabel).trim().slice(0, 80) : 'Layali Khata Phone';
    const requestedMode = String(body.mode || 'COUNTER').toUpperCase() === 'WHATSAPP' ? 'WHATSAPP' : 'COUNTER';
    const pendingFcmToken = body.fcmToken ? String(body.fcmToken).trim() : null;

    if (!rawLookup && !explicitCustomerId) {
      return c.json({ success: false, error: 'Mobile phone number, CPR, or Customer ID is required' }, 400);
    }

    // Anti-spam check by originating deviceId (max 5 requests in last 5 mins)
    if (deviceId) {
      const devFloodRes = await db.execute({
        sql: `SELECT COUNT(*) AS cnt FROM KhataDeviceBindRequest
              WHERE deviceId = ? AND createdAt >= datetime('now', '-5 minutes')`,
        args: [deviceId]
      }).catch(() => ({ rows: [{ cnt: 0 }] }));
      if (Number(devFloodRes.rows?.[0]?.cnt || 0) >= 5) {
        return c.json({
          success: false,
          error: 'Too many pairing requests from this phone. Please wait 5 minutes or ask the cashier.'
        }, 429);
      }
    }

    let candidateRows: any[] = [];
    if (explicitCustomerId) {
      const strippedId = explicitCustomerId.replace(/^KHATA-/i, '');
      const cRes = await db.execute({
        sql: `SELECT id, name, phone, cpr, cardUid, nfcCardId, mess_id, COALESCE(khataPin, khata_pin, pin) as pinCode, COALESCE(balance, 0) as balance
              FROM Customer
              WHERE id = ? OR access_token = ? OR LOWER(id) LIKE ? OR cpr = ?
              LIMIT 5`,
        args: [explicitCustomerId, explicitCustomerId, `${strippedId.toLowerCase()}%`, explicitCustomerId]
      });
      candidateRows = cRes.rows || [];
    } else {
      const rawTarget = String(rawLookup).trim();
      const strippedTarget = rawTarget.replace(/^KHATA-/i, '');
      const cleanDigits = rawTarget.replace(/[^0-9]/g, '');
      const nationalDigits = cleanDigits.startsWith('973') && cleanDigits.length === 11
        ? cleanDigits.slice(3)
        : cleanDigits;
      const internationalDigits = cleanDigits.length === 8 ? '973' + cleanDigits : cleanDigits;
      const formattedPlus = cleanDigits.length === 8
        ? '+973' + cleanDigits
        : (cleanDigits.startsWith('973') ? '+' + cleanDigits : rawTarget);

      if (cleanDigits.length < 6 && strippedTarget.length < 4) {
        return c.json({ success: false, error: 'Please enter a valid 8-digit mobile number, CPR, or Customer ID' }, 400);
      }

      const tRes = await db.execute({
        sql: `SELECT id, name, phone, cpr, cardUid, nfcCardId, mess_id, COALESCE(khataPin, khata_pin, pin) as pinCode, COALESCE(balance, 0) as balance
              FROM Customer
              WHERE (id = ? OR LOWER(id) LIKE ? OR cpr = ? OR phone = ? OR phone = ? OR phone = ? OR phone = ?
                 OR REPLACE(REPLACE(REPLACE(COALESCE(phone, ''), '+', ''), ' ', ''), '-', '') = ?
                 OR REPLACE(REPLACE(REPLACE(COALESCE(phone, ''), '+', ''), ' ', ''), '-', '') = ?
                 OR (? != '' AND LENGTH(?) >= 8 AND REPLACE(REPLACE(REPLACE(COALESCE(phone, ''), '+', ''), ' ', ''), '-', '') LIKE ?))
                AND COALESCE(is_active, 1) = 1
              ORDER BY
                CASE WHEN LOWER(COALESCE(name, '')) LIKE '%verification%' THEN 2
                     WHEN COALESCE(cardUid, nfcCardId, nfc_card_id) IS NOT NULL THEN 0
                     ELSE 1 END ASC,
                ABS(COALESCE(balance, 0)) DESC,
                updatedAt DESC
              LIMIT 5`,
        args: [
          rawTarget,
          `${strippedTarget.toLowerCase()}%`,
          cleanDigits || rawTarget,
          rawTarget,
          formattedPlus,
          nationalDigits,
          internationalDigits,
          internationalDigits,
          nationalDigits,
          nationalDigits,
          nationalDigits,
          '%' + nationalDigits
        ]
      });
      candidateRows = tRes.rows || [];
    }

    if (!candidateRows || candidateRows.length === 0) {
      return c.json({
        success: false,
        error: 'No registered customer found matching this phone number or CPR. Please check with the cashier or scan your receipt.'
      }, 404);
    }

    const customerRow = candidateRows[0];
    const realCustomerId = String(customerRow.id);

    // Deduplicate rapid double-tap within 30s for the same customer + device
    if (deviceId) {
      const existingReqRes = await db.execute({
        sql: `SELECT id, shortCode, expiresAt, phone FROM KhataDeviceBindRequest
              WHERE customerId = ? AND deviceId = ? AND status = 'PENDING' AND expiresAt > ?
                AND createdAt >= datetime('now', '-30 seconds')
              ORDER BY createdAt DESC LIMIT 1`,
        args: [realCustomerId, deviceId, new Date().toISOString()]
      }).catch(() => ({ rows: [] }));
      const dup = existingReqRes.rows?.[0];
      if (dup) {
        const cfg = getWhatsAppConfig(c.env);
        const senderDigits = normalizeBahrainPhone((c.env as any).WHATSAPP_SENDER_PHONE || '97333419252');
        return c.json({
          success: true,
          deduplicated: true,
          pendingVerification: true,
          mode: requestedMode,
          requestId: dup.id,
          shortCode: dup.shortCode,
          customerId: realCustomerId,
          customerName: customerRow.name,
          maskedPhone: maskPhoneNumber(String(dup.phone || customerRow.phone || '')),
          whatsappSent: false,
          whatsappConfirmUrl: `https://wa.me/${senderDigits}?text=${encodeURIComponent(`APPROVE ${dup.shortCode}`)}`,
          pwaBaseUrl: cfg.pwaBaseUrl,
          expiresAt: dup.expiresAt
        });
      }
    }

    // Flood protection per customer (max 3 open pending requests in last 10 mins)
    const custFloodRes = await db.execute({
      sql: `SELECT COUNT(*) AS cnt FROM KhataDeviceBindRequest
            WHERE customerId = ? AND status = 'PENDING' AND expiresAt > ? AND createdAt >= datetime('now', '-10 minutes')`,
      args: [realCustomerId, new Date().toISOString()]
    }).catch(() => ({ rows: [{ cnt: 0 }] }));
    if (Number(custFloodRes.rows?.[0]?.cnt || 0) >= 3) {
      return c.json({
        success: false,
        error: 'Already waiting for cashier approval. Please show your existing 4-digit code at the counter.'
      }, 429);
    }

    // Fetch enriched cashier context: Mess Group name & active bound phone count
    let messName: string | null = null;
    try {
      const mRes = await db.execute({
        sql: `SELECT mg.group_name FROM MessMember mm JOIN MessGroup mg ON mm.mess_id = mg.id
              WHERE mm.customer_id = ? AND COALESCE(mm.is_active, 1) = 1 LIMIT 1`,
        args: [realCustomerId]
      });
      messName = mRes.rows?.[0]?.group_name ? String(mRes.rows[0].group_name) : null;
    } catch {}

    const devCntRes = await db.execute({
      sql: `SELECT COUNT(*) AS cnt FROM CustomerDevice WHERE customerId = ? AND isRevoked = 0`,
      args: [realCustomerId]
    }).catch(() => ({ rows: [{ cnt: 0 }] }));
    const activeDeviceCount = Number(devCntRes.rows?.[0]?.cnt || 0);
    const nfcStatus = (customerRow.cardUid || customerRow.nfcCardId) ? 'ACTIVE' : 'NO_CARD';
    const balanceNum = Number(Number(customerRow.balance || 0).toFixed(3));
    const candidatesSummary = candidateRows.slice(0, 5).map((r: any) => ({
      id: String(r.id),
      name: String(r.name || ''),
      phone: maskPhoneNumber(String(r.phone || '')),
      balance: Number(Number(r.balance || 0).toFixed(3))
    }));

    const requestId = `bind_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const shortCode = String(Math.floor(1000 + Math.random() * 9000));
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    const custPhone = String(customerRow.phone || rawLookup || '').trim();

    await db.execute({
      sql: `INSERT INTO KhataDeviceBindRequest (
        id, shortCode, customerId, customerName, phone, status, deviceId, deviceLabel, expiresAt,
        requestedMode, pendingFcmToken, matchedAccountCount, candidatesJson, balance, messName, activeDeviceCount, nfcStatus,
        createdAt, updatedAt
      ) VALUES (?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      args: [
        requestId, shortCode, realCustomerId, customerRow.name, custPhone, deviceId || null, deviceLabel, expiresAt,
        requestedMode, pendingFcmToken, candidateRows.length, JSON.stringify(candidatesSummary), balanceNum, messName, activeDeviceCount, nfcStatus
      ]
    });

    // Send WhatsApp interactive approval ONLY when customer opted for WhatsApp verification
    let whatsappSent = false;
    if (requestedMode === 'WHATSAPP' && custPhone && custPhone.replace(/\D/g, '').length >= 8) {
      try {
        const promptText =
          `🛡️ *Layali Khata Security Check*\n\n` +
          `Hello *${customerRow.name}*,\n` +
          `A phone (${deviceLabel}) is asking to open your Khata card.\n\n` +
          `Tap *Yes, Connect* below if this is you:`;
        const waRes = await sendWhatsAppInteractiveButtons(
          c.env,
          custPhone,
          promptText,
          [
            { id: `BIND_APPROVE:${requestId}`, title: '✅ Yes, Connect' },
            { id: `BIND_DENY:${requestId}`, title: '❌ Not Me' }
          ]
        );
        whatsappSent = Boolean(waRes?.success && !waRes?.simulated);
      } catch {}
    }

    const cfg = getWhatsAppConfig(c.env);
    const senderDigits = normalizeBahrainPhone((c.env as any).WHATSAPP_SENDER_PHONE || '97333419252');
    const whatsappConfirmUrl = `https://wa.me/${senderDigits}?text=${encodeURIComponent(`APPROVE ${shortCode}`)}`;

    return c.json({
      success: true,
      pendingVerification: true,
      mode: requestedMode,
      requestId,
      shortCode,
      customerId: realCustomerId,
      customerName: customerRow.name,
      maskedPhone: maskPhoneNumber(custPhone),
      matchedAccountCount: candidateRows.length,
      whatsappSent,
      whatsappConfirmUrl,
      pwaBaseUrl: cfg.pwaBaseUrl,
      expiresAt
    });
  } catch (err: any) {
    return c.json({ success: false, error: 'Bind request failed', details: err?.message }, 500);
  }
};

khataRouter.post('/bind-phone', handleBindPhone);
khataRouter.post('/khata/bind-phone', handleBindPhone);

/**
 * Poll Status of Pending Device Bind Request (binds token release strictly to originating deviceId)
 */
const handleBindStatus = async (c: any) => {
  const db = getRequestDb(c);
  try {
    await ensurePairingTablesEdge(db);
    const requestId = c.req.param('requestId') || '';
    const callerDeviceId = String(c.req.query('deviceId') || c.req.header('x-device-id') || '').trim();
    const res = await db.execute({
      sql: `SELECT * FROM KhataDeviceBindRequest WHERE id = ? LIMIT 1`,
      args: [requestId]
    });
    const reqRow: any = res.rows?.[0];
    if (!reqRow) {
      return c.json({ success: false, status: 'NOT_FOUND', error: 'Request not found' }, 404);
    }

    if (reqRow.deviceId && callerDeviceId && String(reqRow.deviceId) !== callerDeviceId) {
      return c.json({ success: false, status: 'DEVICE_MISMATCH', error: 'Originating phone verification mismatch' }, 403);
    }

    if (reqRow.status === 'PENDING' && new Date(reqRow.expiresAt).getTime() < Date.now()) {
      await db.execute({
        sql: `UPDATE KhataDeviceBindRequest SET status = 'EXPIRED', updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
        args: [requestId]
      });
      return c.json({ success: false, status: 'EXPIRED', error: 'Verification request timed out. Please tap Retry.' });
    }

    if (reqRow.status === 'APPROVED') {
      await registerCustomerDeviceEdge(db, {
        customerId: String(reqRow.customerId),
        deviceId: reqRow.deviceId || undefined,
        deviceLabel: reqRow.deviceLabel || 'Layali Khata Phone',
        boundVia: reqRow.approvedBy || 'POS_CASHIER'
      });

      let deviceToken = reqRow.deviceToken;
      if (!deviceToken) {
        const custRes = await db.execute({
          sql: `SELECT COALESCE(khataPin, khata_pin, pin) as pinCode FROM Customer WHERE id = ? LIMIT 1`,
          args: [reqRow.customerId]
        });
        const pinCode = String(custRes.rows?.[0]?.pinCode || '1234').trim();
        deviceToken = await generateKhataDeviceTokenEdge(String(reqRow.customerId), pinCode, c.env.DEVICE_TOKEN_SECRET);
      }

      if (!reqRow.tokenClaimedAt) {
        await db.execute({
          sql: `UPDATE KhataDeviceBindRequest SET tokenClaimedAt = CURRENT_TIMESTAMP WHERE id = ?`,
          args: [requestId]
        }).catch(() => {});
      }

      return c.json({
        success: true,
        status: 'APPROVED',
        approvedBy: reqRow.approvedBy,
        customerId: reqRow.customerId,
        customerName: reqRow.customerName,
        phone: reqRow.phone,
        deviceToken,
        expiresIn: '180d'
      });
    }

    if (reqRow.status === 'DEVICE_LIMIT_REACHED') {
      return c.json({
        success: false,
        status: 'DEVICE_LIMIT_REACHED',
        error: `This Khata card is already connected to ${MAX_CUSTOMER_DEVICES} phones. Please ask the Layali cashier to reset old phones.`
      }, 403);
    }

    if (reqRow.status === 'DENIED') {
      return c.json({ success: false, status: 'DENIED', error: 'Connection request was declined for account safety.' }, 403);
    }

    return c.json({
      success: true,
      status: 'PENDING',
      shortCode: reqRow.shortCode,
      expiresAt: reqRow.expiresAt
    });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message }, 500);
  }
};

khataRouter.get('/bind-status/:requestId', handleBindStatus);
khataRouter.get('/khata/bind-status/:requestId', handleBindStatus);

/**
 * Verify a Signed Pairing Token (?pair=kpair....) from WhatsApp Link or Counter QR
 */
const handleVerifyPairToken = async (c: any) => {
  const db = getRequestDb(c);
  try {
    await ensurePairingTablesEdge(db);
    const body = await c.req.json().catch(() => ({}));
    const rawToken = String(body.pairToken || body.token || '').trim();
    const deviceId = body.deviceId ? String(body.deviceId).trim() : '';
    const deviceLabel = body.deviceLabel ? String(body.deviceLabel).trim() : 'Layali Khata Phone';

    const verified = await verifyKhataPairTokenEdge(rawToken, c.env.DEVICE_TOKEN_SECRET);
    if (!verified) {
      return c.json({ success: false, error: 'Pairing link expired or invalid. Request a new link on WhatsApp.' }, 401);
    }

    const custRes = await db.execute({
      sql: `SELECT id, name, phone, COALESCE(khataPin, khata_pin, pin) as pinCode FROM Customer WHERE id = ? LIMIT 1`,
      args: [verified.customerId]
    });
    const customer: any = custRes.rows?.[0];
    if (!customer) {
      return c.json({ success: false, error: 'Customer not found' }, 404);
    }

    const devCheck = await registerCustomerDeviceEdge(db, {
      customerId: String(customer.id),
      deviceId: deviceId || undefined,
      deviceLabel,
      boundVia: 'SIGNED_PAIR_LINK'
    });

    const pinCode = String(customer.pinCode || '1234').trim();
    const deviceToken = await generateKhataDeviceTokenEdge(String(customer.id), pinCode, c.env.DEVICE_TOKEN_SECRET);

    emitEdgeSiem(c, {
      eventType: 'CUSTOMER_DEVICE_PAIRED',
      severity: 'INFO',
      actor: String(customer.name || customer.id),
      summary: `Paired device for ${customer.name} (activeDevices=${devCheck.activeCount})`,
      details: { customerId: customer.id, activeDevices: devCheck.activeCount }
    });

    return c.json({
      success: true,
      customerId: customer.id,
      customerName: customer.name,
      phone: customer.phone,
      deviceToken,
      activeDevices: devCheck.activeCount,
      expiresIn: '180d'
    });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message }, 500);
  }
};

khataRouter.post('/verify-pair-token', handleVerifyPairToken);
khataRouter.post('/khata/verify-pair-token', handleVerifyPairToken);

/**
 * POS / Manager: Generate Signed 15-Minute Counter Pairing QR Link
 */
const handleCreatePairToken = async (c: any) => {
  const db = getRequestDb(c);
  try {
    const customerId = c.req.param('customerId') || '';
    const custRes = await db.execute({
      sql: `SELECT id, name, phone FROM Customer WHERE id = ? LIMIT 1`,
      args: [customerId]
    });
    const cust: any = custRes.rows?.[0];
    if (!cust) return c.json({ success: false, error: 'Customer not found' }, 404);

    const ttlMs = 15 * 60 * 1000;
    const pairToken = await generateKhataPairTokenEdge(String(cust.id), c.env.DEVICE_TOKEN_SECRET, ttlMs);
    const cfg = getWhatsAppConfig(c.env);
    const pairUrl = `${cfg.pwaBaseUrl}/tab/${encodeURIComponent(String(cust.id))}?pair=${encodeURIComponent(pairToken)}`;

    return c.json({
      success: true,
      customerId: cust.id,
      customerName: cust.name,
      pairToken,
      pairUrl,
      expiresAt: new Date(Date.now() + ttlMs).toISOString()
    });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message }, 500);
  }
};

khataRouter.post('/create-pair-token/:customerId', requirePosOrManagerAuth, handleCreatePairToken);
khataRouter.post('/khata/create-pair-token/:customerId', requirePosOrManagerAuth, handleCreatePairToken);

/**
 * POS / Manager: List Pending Counter Device Approval Requests
 */
const handleListPendingBindRequests = async (c: any) => {
  const db = getRequestDb(c);
  try {
    await ensurePairingTablesEdge(db);
    const nowIso = new Date().toISOString();
    const res = await db.execute({
      sql: `SELECT r.id, r.shortCode, r.customerId, r.customerName, r.phone, r.deviceLabel, r.expiresAt, r.createdAt,
                   r.requestedMode, r.matchedAccountCount, r.candidatesJson, r.messName, r.nfcStatus,
                   COALESCE(c.balance, r.balance, 0) AS balance,
                   (SELECT COUNT(*) FROM CustomerDevice cd WHERE cd.customerId = r.customerId AND cd.isRevoked = 0) AS activeDeviceCount
            FROM KhataDeviceBindRequest r
            LEFT JOIN Customer c ON c.id = r.customerId
            WHERE r.status = 'PENDING' AND r.expiresAt > ?
            ORDER BY r.createdAt DESC
            LIMIT 10`,
      args: [nowIso]
    });
    const requests = (res.rows || []).map((row: any) => {
      let candidates: any[] = [];
      try { candidates = row.candidatesJson ? JSON.parse(String(row.candidatesJson)) : []; } catch {}
      const activeCount = Number(row.activeDeviceCount || 0);
      return {
        ...row,
        maskedPhone: maskPhoneNumber(String(row.phone || '')),
        balance: Number(Number(row.balance || 0).toFixed(3)),
        activeDeviceCount: activeCount,
        maxDevices: MAX_CUSTOMER_DEVICES,
        willReplaceOldest: activeCount >= MAX_CUSTOMER_DEVICES,
        candidates
      };
    });
    return c.json({ success: true, requests });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message, requests: [] }, 500);
  }
};

khataRouter.get('/bind-requests/pending', requirePosOrManagerAuth, handleListPendingBindRequests);
khataRouter.get('/khata/bind-requests/pending', requirePosOrManagerAuth, handleListPendingBindRequests);

/**
 * POS / Manager: Approve or Deny Pending Phone Bind Request (Supports overrideCustomerId + 3-device LRU replacement + FCM wakeup)
 */
const handleApproveBindRequest = async (c: any) => {
  const db = getRequestDb(c);
  try {
    await ensurePairingTablesEdge(db);
    const requestId = c.req.param('requestId') || '';
    const body = await c.req.json().catch(() => ({}));
    const overrideCustomerId = body?.overrideCustomerId ? String(body.overrideCustomerId).trim() : '';

    const res = await db.execute({
      sql: `SELECT * FROM KhataDeviceBindRequest WHERE id = ? LIMIT 1`,
      args: [requestId]
    });
    const reqRow: any = res.rows?.[0];
    if (!reqRow) return c.json({ success: false, error: 'Request not found' }, 404);

    const effectiveCustomerId = overrideCustomerId || String(reqRow.customerId);
    const custRes = await db.execute({
      sql: `SELECT id, name, phone, COALESCE(khataPin, khata_pin, pin) as pinCode FROM Customer WHERE id = ? LIMIT 1`,
      args: [effectiveCustomerId]
    });
    const targetCust: any = custRes.rows?.[0] || {};
    const targetCustName = String(targetCust.name || reqRow.customerName || 'Customer');
    const targetPhone = String(targetCust.phone || reqRow.phone || '');
    const pinCode = String(targetCust.pinCode || '1234').trim();
    const deviceToken = await generateKhataDeviceTokenEdge(effectiveCustomerId, pinCode, c.env.DEVICE_TOKEN_SECRET);

    const devReg = await registerCustomerDeviceEdge(db, {
      customerId: effectiveCustomerId,
      deviceId: reqRow.deviceId || undefined,
      deviceLabel: reqRow.deviceLabel || 'Layali Khata Phone',
      boundVia: 'POS_CASHIER'
    });

    await db.execute({
      sql: `UPDATE KhataDeviceBindRequest
            SET status = 'APPROVED', customerId = ?, customerName = ?, phone = ?, approvedBy = 'POS_CASHIER', deviceToken = ?, updatedAt = CURRENT_TIMESTAMP
            WHERE id = ?`,
      args: [effectiveCustomerId, targetCustName, targetPhone, deviceToken, requestId]
    });

    // If customer APK included its pending FCM token, bind it immediately so notification bar wakes on approval & future tx
    if (reqRow.pendingFcmToken) {
      await db.execute({
        sql: `INSERT INTO DevicePushToken (
                id, customerId, tokenType, deviceToken, deviceInstallId, platform, lang, notificationsEnabled, isActive, lastSeenAt, updatedAt
              ) VALUES (?, ?, 'FCM_ANDROID', ?, ?, 'android_apk', 'en', 1, 1, datetime('now'), datetime('now'))
              ON CONFLICT(tokenType, deviceToken) DO UPDATE SET
                customerId = excluded.customerId,
                deviceInstallId = COALESCE(excluded.deviceInstallId, DevicePushToken.deviceInstallId),
                isActive = 1,
                notificationsEnabled = 1,
                lastSeenAt = datetime('now'),
                updatedAt = datetime('now')`,
        args: [`dpt_${crypto.randomUUID().slice(0, 12)}`, effectiveCustomerId, String(reqRow.pendingFcmToken), reqRow.deviceId || null]
      }).catch(() => {});
    }

    if (c.executionCtx?.waitUntil) {
      c.executionCtx.waitUntil(dispatchEdgeCustomerNotification(db, c.env, {
        eventId: `BIND_APP_${requestId}`,
        customerId: effectiveCustomerId,
        customerName: targetCustName,
        txType: 'DEVICE_SECURITY_ALERT',
        channel: 'security_alerts',
        amount: 0,
        titleEn: 'Login Approved • Layali Khata',
        bodyEn: `Cashier approved "${reqRow.deviceLabel || 'Phone'}". Tap to open your card.`,
        titleAr: 'تمت الموافقة على الدخول • ليالي',
        bodyAr: 'وافق الكاشير على ربط هاتفك. اضغط لفتح بطاقتك.'
      }));
    }

    if (reqRow.requestedMode === 'WHATSAPP' && targetPhone) {
      sendWhatsAppMessage(
        c.env,
        targetPhone,
        `✅ *Connected by Layali Counter*\n\nHello *${targetCustName}*,\nThe Layali cashier approved your phone connection. Your Khata card is now ready on your phone!`
      ).catch(() => {});
    }

    return c.json({
      success: true,
      status: 'APPROVED',
      customerId: effectiveCustomerId,
      customerName: targetCustName,
      evictedOldDevices: devReg.evictedCount || 0,
      activeDevices: devReg.activeCount
    });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message }, 500);
  }
};

const handleDenyBindRequest = async (c: any) => {
  const db = getRequestDb(c);
  try {
    await ensurePairingTablesEdge(db);
    const requestId = c.req.param('requestId') || '';
    await db.execute({
      sql: `UPDATE KhataDeviceBindRequest SET status = 'DENIED', approvedBy = 'POS_CASHIER', updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
      args: [requestId]
    });
    return c.json({ success: true, status: 'DENIED' });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message }, 500);
  }
};

khataRouter.post('/bind-requests/:requestId/approve', requirePosOrManagerAuth, handleApproveBindRequest);
khataRouter.post('/khata/bind-requests/:requestId/approve', requirePosOrManagerAuth, handleApproveBindRequest);
khataRouter.post('/bind-requests/:requestId/deny', requirePosOrManagerAuth, handleDenyBindRequest);
khataRouter.post('/khata/bind-requests/:requestId/deny', requirePosOrManagerAuth, handleDenyBindRequest);

/**
 * POS / Manager: List & Revoke Connected Customer Devices (Lost Phone Protection)
 */
const handleListCustomerDevices = async (c: any) => {
  const db = getRequestDb(c);
  try {
    await ensurePairingTablesEdge(db);
    const customerId = c.req.param('customerId') || '';
    const res = await db.execute({
      sql: `SELECT id, customerId, deviceLabel, boundVia, isRevoked, lastSeenAt, createdAt
            FROM CustomerDevice
            WHERE customerId = ? AND isRevoked = 0
            ORDER BY lastSeenAt DESC`,
      args: [customerId]
    });
    return c.json({ success: true, devices: res.rows || [], maxDevices: MAX_CUSTOMER_DEVICES });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message, devices: [] }, 500);
  }
};

const handleRevokeCustomerDevices = async (c: any) => {
  const db = getRequestDb(c);
  try {
    await ensurePairingTablesEdge(db);
    const customerId = c.req.param('customerId') || '';
    const body = await c.req.json().catch(() => ({}));
    const deviceId = body.deviceId ? String(body.deviceId).trim() : '';
    if (deviceId) {
      await db.execute({
        sql: `UPDATE CustomerDevice SET isRevoked = 1 WHERE customerId = ? AND id = ?`,
        args: [customerId, deviceId]
      });
    } else {
      await db.execute({
        sql: `UPDATE CustomerDevice SET isRevoked = 1 WHERE customerId = ?`,
        args: [customerId]
      });
    }
    return c.json({ success: true, revoked: true });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message }, 500);
  }
};

khataRouter.get('/customers/:customerId/devices', requirePosOrManagerAuth, handleListCustomerDevices);
khataRouter.post('/customers/:customerId/devices/revoke', requirePosOrManagerAuth, handleRevokeCustomerDevices);

// Customer Self-Service Connected Phones + Panic Reset + App Handoff (Edge)
const authorizeCustomerSessionEdge = async (c: any, customerId: string) => {
  const isMgr = await isManagerAuthorizedEdge(c);
  if (isMgr) return { authorized: true, pinCode: '' };
  const custRes = await getRequestDb(c).execute({
    sql: `SELECT id, COALESCE(khataPin, khata_pin, pin) as pinCode FROM Customer WHERE id = ? LIMIT 1`,
    args: [customerId]
  });
  const cust: any = custRes.rows?.[0];
  if (!cust) return { authorized: false, pinCode: '' };
  const pinCode = String(cust.pinCode || '1234').trim();
  const token = (c.req.header('x-khata-token') || c.req.header('authorization')?.replace(/^Bearer\s+/i, '') || '').trim();
  if (!token) return { authorized: false, pinCode };
  const verified = await verifyKhataDeviceTokenEdge(token, pinCode, c.env.DEVICE_TOKEN_SECRET);
  if (verified && verified.customerId === cust.id && !(await isTokenRevokedEdge(getRequestDb(c), cust.id, token))) {
    return { authorized: true, pinCode };
  }
  const verifiedAlt = await verifyKhataDeviceTokenEdge(token, '', c.env.DEVICE_TOKEN_SECRET);
  if (verifiedAlt && verifiedAlt.customerId === cust.id && !(await isTokenRevokedEdge(getRequestDb(c), cust.id, token))) {
    return { authorized: true, pinCode };
  }
  return { authorized: false, pinCode };
};

khataRouter.get('/khata/:customerId/my-devices', async (c) => {
  const customerId = c.req.param('customerId') || '';
  const auth = await authorizeCustomerSessionEdge(c, customerId);
  if (!auth.authorized) return c.json({ success: false, error: 'Session verification required' }, 401);
  return await handleListCustomerDevices(c);
});

khataRouter.post('/khata/:customerId/my-devices/revoke', async (c) => {
  const customerId = c.req.param('customerId') || '';
  const auth = await authorizeCustomerSessionEdge(c, customerId);
  if (!auth.authorized) return c.json({ success: false, error: 'Session verification required' }, 401);

  const db = getRequestDb(c);
  const body = await c.req.json().catch(() => ({}));
  const deviceId = body.deviceId ? String(body.deviceId).trim() : '';
  const keepDeviceId = body.keepDeviceId ? String(body.keepDeviceId).trim() : '';

  await revokeCustomerSessionsEdge(db, { customerId, deviceId, keepDeviceId });
  const freshToken = !deviceId
    ? await generateKhataDeviceTokenEdge(customerId, auth.pinCode, c.env.DEVICE_TOKEN_SECRET)
    : undefined;

  return c.json({ success: true, revoked: true, ...(freshToken ? { deviceToken: freshToken } : {}) });
});

khataRouter.post('/khata/:customerId/handoff-token', async (c) => {
  const customerId = c.req.param('customerId') || '';
  const auth = await authorizeCustomerSessionEdge(c, customerId);
  if (!auth.authorized) return c.json({ success: false, error: 'Session verification required' }, 401);
  const handoffToken = await generateKhataPairTokenEdge(customerId, c.env.DEVICE_TOKEN_SECRET, 5 * 60 * 1000);
  const cfg = getWhatsAppConfig(c.env);
  return c.json({
    success: true,
    pairToken: handoffToken,
    handoffUrl: `${cfg.pwaBaseUrl}/tab/${encodeURIComponent(customerId)}?pair=${encodeURIComponent(handoffToken)}`
  });
});

/**
 * Verify Customer Khata PIN (with automatic fallback to Manager PIN)
 */
khataRouter.post('/verify-pin', async (c) => {
  const db = getRequestDb(c);
  try {
    const body = await c.req.json();
    const targetId = body.uuid || body.customerId || body.id;
    const pin = String(body.pin || '').trim();

    if (!targetId) return c.json({ error: 'Customer ID required' }, 400);
    if (!pin || pin.length !== 4) return c.json({ error: '4-digit PIN required' }, 400);

    const custRes = await db.execute({
      sql: 'SELECT id, name, phone, nfcCardId, COALESCE(khataPin, khata_pin, pin) as pinCode FROM Customer WHERE id = ? OR phone = ? OR nfcCardId = ? LIMIT 1',
      args: [targetId, targetId, targetId]
    });

    if (!custRes.rows || custRes.rows.length === 0) {
      return c.json({ error: 'Customer not found' }, 404);
    }

    const customer: any = custRes.rows[0];
    const customerPin = customer.pinCode ? String(customer.pinCode).trim() : '';

    // Verify PIN against customer's stored PIN (bcrypt hash or plain) or manager authorization
    let isMatch = false;
    if (customerPin) {
      if (customerPin.startsWith('$2a$') || customerPin.startsWith('$2b$')) {
        isMatch = await bcrypt.compare(pin, customerPin);
      } else {
        isMatch = (customerPin === pin);
      }
    }

    if (!isMatch) {
      const isMgr = await isManagerAuthorizedEdge(c);
      if (isMgr) {
        isMatch = true;
      }
    }

    if (!isMatch) {
      return c.json({ error: 'Incorrect PIN. Please try again.' }, 401);
    }

    const deviceToken = await generateKhataDeviceTokenEdge(customer.id, customerPin, c.env.DEVICE_TOKEN_SECRET);
    return c.json({
      success: true,
      deviceToken,
      customerId: customer.id,
      customerName: customer.name
    });
  } catch (err: any) {
    return c.json({ error: 'PIN verification failed', details: err?.message }, 500);
  }
});

/**
 * Create New Customer (POS or Manager)
 */
khataRouter.post('/customers', requirePosOrManagerAuth, async (c) => {
  const db = getRequestDb(c);
  const tenantId = c.get('tenantId') || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01';
  try {
    const body = await c.req.json();
    const name = (body.name || '').trim();
    if (!name) return c.json({ error: 'Customer name is required' }, 400);

    const id = body.id || crypto.randomUUID();
    const phone = body.phone || null;
    const cpr = body.cpr || null;
    const cardUid = body.cardUid ? body.cardUid.trim().toUpperCase() : null;
    const creditLimit = Number(body.creditLimit || body.credit_limit) > 0 ? Number(body.creditLimit || body.credit_limit) : 30.0;
    const description = body.description || null;

    const rawPrevBal = Number(body.previousBalance ?? body.initialBalance ?? body.openingBalance ?? body.balance ?? 0);
    const cleanPrevBal = !isNaN(rawPrevBal) && rawPrevBal > 0 ? Number(rawPrevBal.toFixed(3)) : 0.0;

    // Card Security Deposit & Mode (Credit Charge vs Upfront Cash)
    const incomingDepAmt = body.card_deposit_amount !== undefined ? body.card_deposit_amount : body.depositAmount;
    const resolvedCardType = String(body.card_type || body.cardType || 'PHYSICAL_NFC').toUpperCase();
    const depositNum = Number(incomingDepAmt !== undefined ? incomingDepAmt : (resolvedCardType === 'PHYSICAL_NFC' ? 3.000 : 0.000));
    const cleanDeposit = !isNaN(depositNum) && depositNum >= 0 ? Number(depositNum.toFixed(3)) : 0.000;

    const resolvedDepositMode = String(body.deposit_payment_mode || body.depositPaymentMode || 'DEFERRED_CREDIT').toUpperCase();
    const isDeferredDeposit = cleanDeposit > 0 && (resolvedDepositMode === 'DEFERRED_CREDIT' || resolvedDepositMode === 'DEFERRED_PAYDAY' || resolvedDepositMode === 'CREDIT');
    const depositStatus = cleanDeposit > 0 ? (isDeferredDeposit ? 'IN_CREDIT' : 'HELD') : 'NONE';
    const depositReceiptNo = cleanDeposit > 0 ? `DEP-${Date.now().toString().slice(-6)}` : null;
    const nowIso = getRegionalIsoString();
    const depositDate = cleanDeposit > 0 ? nowIso : null;

    // Total starting customer balance: book balance + deferred card deposit (if charged to credit tab)
    const totalStartingBalance = Number((cleanPrevBal + (isDeferredDeposit ? cleanDeposit : 0)).toFixed(3));

    // Multi-Mess / Camp Account enrollment
    const incomingMessIds = body.mess_ids !== undefined ? body.mess_ids : (body.messIds !== undefined ? body.messIds : (body.mess_id !== undefined ? body.mess_id : body.messId));
    let messIdsList: string[] = [];
    if (incomingMessIds !== undefined && incomingMessIds !== null) {
      if (Array.isArray(incomingMessIds)) {
        messIdsList = incomingMessIds.map((m: any) => (typeof m === 'object' && m !== null ? m.id : m)).filter(Boolean);
      } else if (typeof incomingMessIds === 'string' && incomingMessIds.trim()) {
        messIdsList = [incomingMessIds.trim()];
      }
    }
    messIdsList = [...new Set(messIdsList.map(s => String(s).trim()).filter(Boolean))];
    const primaryMessId = messIdsList.length > 0 ? messIdsList[0] : null;

    const statements: { sql: string; args: any[] }[] = [];

    if (cardUid) {
      // Disassociate card from any previous customer first to avoid duplicate/unique conflict
      statements.push({
        sql: `UPDATE Customer SET nfcCardId = NULL WHERE (UPPER(nfcCardId) = ? OR REPLACE(UPPER(nfcCardId), ':', '') = ?) AND id != ?`,
        args: [cardUid, cardUid.replace(/[:\-]/g, ''), id]
      });
    }

    statements.push({
      sql: `INSERT INTO Customer (id, tenantId, name, phone, cpr, balance, credit_limit, is_active, nfcCardId, mess_id,
                                  card_deposit_amount, card_deposit_status, card_deposit_receipt_no, card_deposit_date, card_type,
                                  createdAt, updatedAt)
            VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      args: [id, tenantId, name, phone, cpr, totalStartingBalance, creditLimit, cardUid, primaryMessId,
        cleanDeposit, depositStatus, depositReceiptNo, depositDate, resolvedCardType]
    });

    // Populate MessMember junction table for each enrolled mess group (LWW timestamped)
    const createCustMessMs = Date.now();
    for (const mId of messIdsList) {
      const mmId = `mm_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      statements.push({
        sql: `INSERT INTO MessMember (id, tenantId, mess_id, customer_id, role, is_active, joined_at, updated_at_ms)
              VALUES (?, ?, ?, ?, 'MEMBER', 1, CURRENT_TIMESTAMP, ?)
              ON CONFLICT(mess_id, customer_id) DO UPDATE SET is_active = 1, updated_at_ms = excluded.updated_at_ms`,
        args: [mmId, tenantId, mId, id, createCustMessMs]
      });
    }

    if (cardUid) {
      statements.push({
        sql: `INSERT INTO NfcCard (tag_id, card_type, customer_id, mess_id, createdAt)
              VALUES (?, 'PERSONAL', ?, ?, CURRENT_TIMESTAMP)
              ON CONFLICT(tag_id) DO UPDATE SET customer_id = excluded.customer_id, mess_id = excluded.mess_id`,
        args: [cardUid, id, primaryMessId]
      });
    }

    // Record ledger entry for card security deposit
    if (cleanDeposit > 0) {
      const depLedgerId = `DEP-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
      if (isDeferredDeposit) {
        statements.push({
          sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, running_balance, reference, syncStatus, timestamp, created_at, subledger_type)
                VALUES (?, ?, ?, ?, 'CHARGE', ?, ?, 'SYNCED', ?, ?, 'DEPOSIT_DEFERRED')`,
          args: [depLedgerId, tenantId, id, cleanDeposit, totalStartingBalance, `Physical Card Deposit (${depositReceiptNo}) - Charged to Credit Tab`, nowIso, nowIso]
        });
      } else {
        statements.push({
          sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, running_balance, reference, syncStatus, timestamp, created_at, subledger_type)
                VALUES (?, ?, ?, 0, 'CARD_DEPOSIT', ?, ?, 'SYNCED', ?, ?, 'DEPOSIT')`,
          args: [depLedgerId, tenantId, id, totalStartingBalance, `Card Security Deposit (${depositReceiptNo}) - Paid Cash at Counter (Held in Trust)`, nowIso, nowIso]
        });
      }
    }

    // Post Opening Balance to KhataLedger if customer has previous debt in book
    if (cleanPrevBal > 0) {
      const ledgerId = `OB-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
      const refText = description && description.trim()
        ? `Opening Balance: ${description.trim()}`
        : 'Opening Balance (Previous Physical Book)';

      statements.push({
        sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, running_balance, reference, syncStatus, timestamp, created_at)
              VALUES (?, ?, ?, ?, 'OPENING_BALANCE', ?, ?, 'SYNCED', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
        args: [ledgerId, tenantId, id, cleanPrevBal, cleanPrevBal, refText]
      });
    }

    await db.batch(statements, 'write');

    // Asynchronously dispatch WhatsApp Onboarding template message (Message 1 of 2: Digital Khata Card Link)
    if (phone && String(phone).trim().length >= 7) {
      const onboardingTask = sendOnboardingMessage(c.env, db, {
        id,
        name,
        phone,
        balance: totalStartingBalance
      }, {
        storeId: c.get('storeId') || c.env.DEFAULT_STORE_ID || 'store_askar_01',
        tenantId,
        brand: c.get('storeBrand')
      }).catch((waErr: any) => {
        console.error(`⚠️ [WhatsApp Onboarding Failed for ${name} (+${phone})]:`, waErr?.message || waErr);
      });

      if (c.executionCtx && typeof c.executionCtx.waitUntil === 'function') {
        c.executionCtx.waitUntil(onboardingTask);
      }
    }

    return c.json({
      success: true,
      customer: {
        id,
        name,
        phone,
        cardUid,
        balance: totalStartingBalance,
        currentBalance: totalStartingBalance,
        creditLimit,
        card_deposit_amount: cleanDeposit,
        depositAmount: cleanDeposit,
        card_deposit_status: depositStatus,
        card_deposit_receipt_no: depositReceiptNo,
        card_deposit_date: depositDate,
        card_type: resolvedCardType
      }
    }, 201);
  } catch (err: any) {
    return c.json({ error: 'Failed to create customer', details: err?.message }, 500);
  }
});

/**
 * Update Existing Customer Details & Credit Limit & Opening Balance (POS or Manager)
 */
async function handleCustomerUpdate(c: any) {
  const db = getRequestDb(c);
  const tenantId = c.get('tenantId') || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01';
  const customerId = c.req.param('id');
  try {
    const body = await c.req.json();
    const name = body.name ? String(body.name).trim() : null;
    const phone = body.phone !== undefined ? (body.phone ? String(body.phone).trim() : null) : undefined;
    const cpr = body.cpr !== undefined ? (body.cpr ? String(body.cpr).trim() : null) : undefined;
    const creditLimit = body.creditLimit !== undefined ? Number(body.creditLimit) : (body.credit_limit !== undefined ? Number(body.credit_limit) : undefined);
    const cardUid = body.cardUid !== undefined ? (body.cardUid ? String(body.cardUid).trim().toUpperCase() : null) : undefined;
    const description = body.description ? String(body.description).trim() : null;

    const updates: string[] = [];
    const args: any[] = [];

    if (name) { updates.push('name = ?'); args.push(name); }
    if (phone !== undefined) { updates.push('phone = ?'); args.push(phone); }
    if (cpr !== undefined) { updates.push('cpr = ?'); args.push(cpr); }
    if (creditLimit !== undefined && !isNaN(creditLimit)) { updates.push('credit_limit = ?'); args.push(creditLimit); }
    if (cardUid !== undefined) { updates.push('nfcCardId = ?'); args.push(cardUid); }

    // Multi-Mess / Camp Account enrollment
    const incomingMessIds = body.mess_ids !== undefined ? body.mess_ids : (body.messIds !== undefined ? body.messIds : (body.mess_id !== undefined ? body.mess_id : body.messId));
    if (incomingMessIds !== undefined && incomingMessIds !== null) {
      let ids: string[] = [];
      if (Array.isArray(incomingMessIds)) {
        ids = incomingMessIds.map((m: any) => (typeof m === 'object' && m !== null ? m.id : m)).filter(Boolean);
      } else if (typeof incomingMessIds === 'string' && incomingMessIds.trim()) {
        ids = [incomingMessIds.trim()];
      }
      ids = [...new Set(ids.map(s => String(s).trim()).filter(Boolean))];
      const primaryMessId = ids.length > 0 ? ids[0] : null;

      updates.push('mess_id = ?');
      args.push(primaryMessId);

      // Synchronize MessMember junction table (LWW soft-deactivation)
      const editCustMessMs = Date.now();
      await db.execute({
        sql: `UPDATE MessMember SET is_active = 0, updated_at_ms = ? WHERE customer_id = ?`,
        args: [editCustMessMs, customerId]
      });

      for (const mId of ids) {
        const mmId = `mm_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
        await db.execute({
          sql: `INSERT INTO MessMember (id, tenantId, mess_id, customer_id, role, is_active, joined_at, updated_at_ms)
                VALUES (?, ?, ?, ?, 'MEMBER', 1, CURRENT_TIMESTAMP, ?)
                ON CONFLICT(mess_id, customer_id) DO UPDATE SET is_active = 1, updated_at_ms = excluded.updated_at_ms`,
          args: [mmId, tenantId, mId, customerId, editCustMessMs]
        });
      }
    }

    if (updates.length > 0) {
      updates.push('updatedAt = CURRENT_TIMESTAMP');
      args.push(customerId);

      await db.execute({
        sql: `UPDATE Customer SET ${updates.join(', ')} WHERE id = ?`,
        args
      });
    }

    // Handle NFC card binding
    if (cardUid) {
      await db.execute({
        sql: `UPDATE Customer SET nfcCardId = NULL WHERE (UPPER(nfcCardId) = ? OR REPLACE(UPPER(nfcCardId), ':', '') = ?) AND id != ?`,
        args: [cardUid, cardUid.replace(/[:\-]/g, ''), customerId]
      });
      await db.execute({
        sql: `INSERT INTO NfcCard (tag_id, card_type, customer_id, createdAt)
              VALUES (?, 'PERSONAL', ?, CURRENT_TIMESTAMP)
              ON CONFLICT(tag_id) DO UPDATE SET customer_id = excluded.customer_id`,
        args: [cardUid, customerId]
      });
    }

    // Support updating or adding previous book balance
    const rawPrevBal = body.previousBalance ?? body.openingBalance ?? body.initialBalance;
    if (rawPrevBal !== undefined && rawPrevBal !== null && rawPrevBal !== '') {
      const cleanPrev = Number(parseFloat(String(rawPrevBal)).toFixed(3));
      if (!isNaN(cleanPrev) && cleanPrev >= 0) {
        const obCheck = await db.execute({
          sql: `SELECT id FROM KhataLedger WHERE customerId = ? AND type = 'OPENING_BALANCE' LIMIT 1`,
          args: [customerId]
        });

        if (obCheck.rows && obCheck.rows.length > 0) {
          const obId = obCheck.rows[0].id as string;
          await db.execute({
            sql: `UPDATE KhataLedger SET amount = ?, running_balance = ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
            args: [cleanPrev, cleanPrev, obId]
          });
        } else if (cleanPrev > 0) {
          const ledgerId = `OB-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
          const refText = description || 'Opening Balance (Previous Physical Book)';
          await db.execute({
            sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, running_balance, reference, syncStatus, timestamp, created_at)
                  VALUES (?, ?, ?, ?, 'OPENING_BALANCE', ?, ?, 'SYNCED', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
            args: [ledgerId, tenantId, customerId, cleanPrev, cleanPrev, refText]
          });
        }

        // Recalculate customer balance to match ledger sum
        await db.execute({
          sql: `UPDATE Customer SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?) WHERE id = ?`,
          args: [customerId, customerId]
        });
      }
    }

    // Support Deposit Actions: CHARGE_CREDIT, COLLECT_CASH, REFUND
    const depositAction = body.depositAction || body.deposit_action;
    if (depositAction) {
      const depAmt = Number(body.depositAmount !== undefined ? body.depositAmount : (body.card_deposit_amount !== undefined ? body.card_deposit_amount : 3.0));
      const cleanDep = !isNaN(depAmt) && depAmt >= 0 ? Number(depAmt.toFixed(3)) : 3.000;
      const receiptNo = body.receiptNo || `DEP-${Date.now().toString().slice(-6)}`;
      const nowIso = getRegionalIsoString();

      if (depositAction === 'CHARGE_CREDIT') {
        // Charge deposit to credit tab (deferred until credit debt is settled)
        await db.execute({
          sql: `UPDATE Customer SET card_deposit_amount = ?, card_deposit_status = 'IN_CREDIT', card_deposit_receipt_no = ?, card_deposit_date = ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
          args: [cleanDep, receiptNo, nowIso, customerId]
        });
        const ledgerId = `DEP-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
        await db.execute({
          sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, syncStatus, timestamp, created_at, subledger_type)
                VALUES (?, ?, ?, ?, 'CHARGE', ?, 'SYNCED', ?, ?, 'DEPOSIT_DEFERRED')`,
          args: [ledgerId, tenantId, customerId, cleanDep, `Physical Card Security Deposit (${receiptNo}) - Charged to Credit Tab`, nowIso, nowIso]
        });
        // Recalculate customer balance
        await db.execute({
          sql: `UPDATE Customer SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?) WHERE id = ?`,
          args: [customerId, customerId]
        });
      } else if (depositAction === 'COLLECT_CASH') {
        // Collect cash at counter right now (held in custodial trust)
        await db.execute({
          sql: `UPDATE Customer SET card_deposit_amount = ?, card_deposit_status = 'HELD', card_deposit_receipt_no = ?, card_deposit_date = ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
          args: [cleanDep, receiptNo, nowIso, customerId]
        });
        const ledgerId = `DEP-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
        await db.execute({
          sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, syncStatus, timestamp, created_at, subledger_type)
                VALUES (?, ?, ?, 0, 'CARD_DEPOSIT', ?, 'SYNCED', ?, ?, 'DEPOSIT')`,
          args: [ledgerId, tenantId, customerId, `Card Security Deposit (${receiptNo}) - Held in Custodial Trust: BD ${cleanDep.toFixed(3)} (Paid Cash at Counter)`, nowIso, nowIso]
        });
      } else if (depositAction === 'REFUND') {
        // Refund deposit in cash (must have 0 debt)
        const curCust = await db.execute({ sql: `SELECT balance FROM Customer WHERE id = ? LIMIT 1`, args: [customerId] });
        const curBal = Number(curCust.rows?.[0]?.balance ?? 0);
        if (curBal > 0) {
          return c.json({ error: `Cannot refund deposit: Customer has outstanding debt of BD ${curBal.toFixed(3)}.` }, 400);
        }
        await db.execute({
          sql: `UPDATE Customer SET card_deposit_amount = 0, card_deposit_status = 'REFUNDED', card_deposit_date = ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
          args: [nowIso, customerId]
        });
        const ledgerId = `REF-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
        await db.execute({
          sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, syncStatus, timestamp, created_at, subledger_type)
                VALUES (?, ?, ?, 0, 'CARD_DEPOSIT_REFUND', ?, 'SYNCED', ?, ?, 'DEPOSIT')`,
          args: [ledgerId, tenantId, customerId, `Card Security Deposit Refunded (${receiptNo}) - Full: BD ${cleanDep.toFixed(3)}`, nowIso, nowIso]
        });
      } else if (depositAction === 'REMOVE_CREDIT_DEPOSIT') {
        // Waive / roll back deferred credit deposit back to NONE state (Manager PIN required)
        const isMgr = await isManagerAuthorizedEdge(c);
        if (!isMgr) {
          return c.json({ error: 'Manager PIN authorization required to remove a credit card deposit.' }, 403);
        }
        const curCust = await db.execute({
          sql: `SELECT card_deposit_status, card_deposit_amount, card_deposit_receipt_no FROM Customer WHERE id = ? LIMIT 1`,
          args: [customerId]
        });
        const curRow: any = curCust.rows?.[0] || {};
        const curStatus = String(curRow.card_deposit_status || 'NONE').toUpperCase();
        if (curStatus === 'HELD' || curStatus === 'HELD_IN_TRUST') {
          return c.json({ error: 'Cannot remove a cash HELD deposit via credit rollback. Use cash Refund instead.' }, 400);
        }
        const defRes = await db.execute({
          sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) AS deferredSum FROM KhataLedger WHERE customerId = ? AND subledger_type = 'DEPOSIT_DEFERRED'`,
          args: [customerId]
        });
        const deferredSum = Number(defRes.rows?.[0]?.deferredSum ?? 0);
        if (deferredSum > 0) {
          const revId = `DEP-REV-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
          const origRef = curRow.card_deposit_receipt_no ? ` (${curRow.card_deposit_receipt_no})` : '';
          await db.execute({
            sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, syncStatus, timestamp, created_at, subledger_type)
                  VALUES (?, ?, ?, ?, 'WRITE_OFF', ?, 'SYNCED', ?, ?, 'DEPOSIT_DEFERRED')`,
            args: [revId, tenantId, customerId, Number((-deferredSum).toFixed(3)), `Credit Card Deposit Removed / Waived${origRef}`, nowIso, nowIso]
          });
        }
        await db.execute({
          sql: `UPDATE Customer
                SET card_deposit_amount = 0,
                    card_deposit_status = 'NONE',
                    card_deposit_receipt_no = NULL,
                    card_deposit_date = NULL,
                    balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?),
                    updatedAt = CURRENT_TIMESTAMP
                WHERE id = ?`,
          args: [customerId, customerId]
        });
      }
    }

    const [updatedRes, mmRes] = await Promise.all([
      db.execute({
        sql: `SELECT id, name, phone, cpr, balance, credit_limit, nfcCardId, mess_id, is_active,
                     COALESCE(card_deposit_amount, 0.0) AS card_deposit_amount,
                     COALESCE(card_deposit_amount, 0.0) AS depositAmount,
                     COALESCE(card_deposit_status, 'NONE') AS card_deposit_status,
                     card_deposit_receipt_no, card_deposit_date,
                     COALESCE(card_type, 'PHYSICAL_NFC') AS card_type
              FROM Customer WHERE id = ? LIMIT 1`,
        args: [customerId]
      }),
      db.execute({
        sql: `SELECT mm.mess_id, mg.group_name 
              FROM MessMember mm
              JOIN MessGroup mg ON mm.mess_id = mg.id
              WHERE mm.customer_id = ? AND mm.is_active = 1
                AND mg.id NOT IN (SELECT id FROM DisbandedMessGroup)
              ORDER BY mg.group_name ASC`,
        args: [customerId]
      }).catch(() => ({ rows: [] }))
    ]);

    const updated = updatedRes.rows[0] || null;
    const customerMesses = (mmRes.rows || []).map(r => ({ id: String(r.mess_id), group_name: String(r.group_name) }));
    const messNames = customerMesses.map(m => m.group_name).join(', ');
    const messIds = customerMesses.map(m => m.id);

    return c.json({
      success: true,
      message: 'Customer updated successfully',
      customerId,
      customer: updated ? {
        ...updated,
        balance: Number(updated.balance ?? 0),
        creditLimit: Number(updated.credit_limit ?? 30.0),
        card_deposit_amount: Number(updated.card_deposit_amount || 0),
        depositAmount: Number(updated.card_deposit_amount || 0),
        card_deposit_status: String(updated.card_deposit_status || 'NONE'),
        card_deposit_receipt_no: updated.card_deposit_receipt_no || null,
        card_deposit_date: updated.card_deposit_date || null,
        card_type: String(updated.card_type || 'PHYSICAL_NFC'),
        messes: customerMesses,
        mess_ids: messIds,
        hasMessGroup: customerMesses.length > 0,
        isDual: customerMesses.length > 0,
        isMultiMess: customerMesses.length > 1,
        messName: messNames || null,
        mess_name: messNames || null,
        mess_id: customerMesses[0]?.id || null
      } : null
    });
  } catch (err: any) {
    return c.json({ error: 'Failed to update customer', details: err?.message }, 500);
  }
}

khataRouter.post('/customers/:id/update', requirePosOrManagerAuth, handleCustomerUpdate);
khataRouter.post('/:id/update', requirePosOrManagerAuth, handleCustomerUpdate);
khataRouter.post('/khata/:id/update', requirePosOrManagerAuth, handleCustomerUpdate);
khataRouter.post('/api/customers/:id/update', requirePosOrManagerAuth, handleCustomerUpdate);
khataRouter.put('/customers/:id', requirePosOrManagerAuth, handleCustomerUpdate);
khataRouter.put('/:id', requirePosOrManagerAuth, handleCustomerUpdate);
khataRouter.put('/khata/:id', requirePosOrManagerAuth, handleCustomerUpdate);
khataRouter.put('/api/customers/:id', requirePosOrManagerAuth, handleCustomerUpdate);
khataRouter.put('/api/khata/:id', requirePosOrManagerAuth, handleCustomerUpdate);

/**
 * Collect Card Deposit (Cash at Counter or Deferred Credit)
 */
const handleDepositCollect = async (c: any) => {
  const db = getRequestDb(c);
  const tenantId = c.get('tenantId') || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01';
  const customerId = c.req.param('id');
  try {
    const body = await c.req.json().catch(() => ({}));
    const rawAmt = body.depositAmount !== undefined ? body.depositAmount : (body.card_deposit_amount !== undefined ? body.card_deposit_amount : 3.0);
    const amount = Number(parseFloat(String(rawAmt)).toFixed(3));
    const mode = String(body.deposit_payment_mode || body.depositPaymentMode || body.paymentMode || 'CASH').toUpperCase();
    const isCredit = mode === 'DEFERRED_CREDIT' || mode === 'CREDIT' || mode === 'DEFERRED_PAYDAY';
    const status = isCredit ? 'IN_CREDIT' : 'HELD';
    const receiptNo = `DEP-${Date.now().toString().slice(-6)}`;
    const nowIso = getRegionalIsoString();

    const curCust = await db.execute({
      sql: `SELECT card_deposit_status, card_deposit_amount FROM Customer WHERE id = ? LIMIT 1`,
      args: [customerId]
    });
    if (!curCust.rows || curCust.rows.length === 0) {
      return c.json({ success: false, error: 'Customer account not found' }, 404);
    }
    const prevStatus = curCust.rows[0]?.card_deposit_status;

    const statements: any[] = [];
    statements.push({
      sql: `UPDATE Customer SET card_deposit_amount = ?, card_deposit_status = ?, card_deposit_receipt_no = ?, card_deposit_date = ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
      args: [amount, status, receiptNo, nowIso, customerId]
    });

    const ledgerId = `DEP-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
    if (isCredit) {
      statements.push({
        sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, syncStatus, timestamp, created_at, subledger_type)
              VALUES (?, ?, ?, ?, 'CHARGE', ?, 'SYNCED', ?, ?, 'DEPOSIT_DEFERRED')`,
        args: [ledgerId, tenantId, customerId, amount, `Card Security Deposit (${receiptNo}) - Charged to Credit Tab`, nowIso, nowIso]
      });
      statements.push({
        sql: `UPDATE Customer SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?) WHERE id = ?`,
        args: [customerId, customerId]
      });
    } else {
      // If customer previously owed this deposit in credit, insert reconciliation payment to clear the deferred charge
      if (prevStatus === 'IN_CREDIT' || prevStatus === 'DEFERRED_CREDIT' || prevStatus === 'DEFERRED_PAYDAY') {
        const payTxId = `DEP-PAY-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
        statements.push({
          sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, syncStatus, timestamp, created_at, subledger_type)
                VALUES (?, ?, ?, ?, 'PAYMENT', ?, 'SYNCED', ?, ?, 'DEPOSIT')`,
          args: [payTxId, tenantId, customerId, -amount, `Card Security Deposit (${receiptNo}) Paid at Counter - Cleared to Trust`, nowIso, nowIso]
        });
        statements.push({
          sql: `UPDATE Customer SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?) WHERE id = ?`,
          args: [customerId, customerId]
        });
      }
      statements.push({
        sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, syncStatus, timestamp, created_at, subledger_type)
              VALUES (?, ?, ?, 0, 'CARD_DEPOSIT', ?, 'SYNCED', ?, ?, 'DEPOSIT')`,
        args: [ledgerId, tenantId, customerId, `Card Security Deposit (${receiptNo}) - Held in Custodial Trust: BD ${amount.toFixed(3)} (Paid Cash at Counter)`, nowIso, nowIso]
      });
    }

    await db.batch(statements, 'write');

    return c.json({
      success: true,
      message: `Deposit of BD ${amount.toFixed(3)} ${isCredit ? 'charged to credit tab' : 'collected in cash'}.`,
      receiptNo,
      depositAmount: amount,
      depositStatus: status,
      depositMode: mode
    });
  } catch (err: any) {
    return c.json({ error: 'Failed to record deposit', details: err?.message }, 500);
  }
};

/**
 * Refund Card Deposit (Customer must have 0 grocery debt)
 */
const handleDepositRefund = async (c: any) => {
  const db = getRequestDb(c);
  const tenantId = c.get('tenantId') || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01';
  const customerId = c.req.param('id');
  try {
    const body = await c.req.json().catch(() => ({}));
    const custRes = await db.execute({
      sql: `SELECT id, name, balance, COALESCE(cash_advance_balance, 0) AS cash_advance_balance, card_deposit_amount, card_deposit_status FROM Customer WHERE id = ? LIMIT 1`,
      args: [customerId]
    });
    const customer = custRes.rows[0];
    if (!customer) return c.json({ error: 'Customer not found' }, 404);

    const bal = Number(customer.balance || 0);
    if (bal > 0.001) {
      return c.json({ error: `Cannot refund deposit: Customer has an outstanding grocery debt of BD ${bal.toFixed(3)}. Settle grocery debt first.` }, 400);
    }
    const salfahBal = Number(customer.cash_advance_balance || 0);
    if (salfahBal > 0.001) {
      return c.json({ error: `Cannot refund deposit: Customer has an outstanding Salfah cash advance of BD ${salfahBal.toFixed(3)}. Repay Salfah first.` }, 400);
    }

    const depAmt = Number(customer.card_deposit_amount || 0);
    if (depAmt <= 0 && customer.card_deposit_status !== 'HELD') {
      return c.json({ error: 'No refundable deposit currently held for this account.' }, 400);
    }

    const rawDeduction = parseFloat(body.damageDeduction ?? 0);
    const deduction = Math.max(0, Math.min(depAmt, isNaN(rawDeduction) ? 0 : rawDeduction));
    const actualRefund = Number((depAmt - deduction).toFixed(3));
    const damageReason = String(body.damageReason || 'Card damaged/cracked fee').trim();

    const receiptNo = `REF-DEP-${Date.now().toString().slice(-6)}`;
    const nowIso = getRegionalIsoString();
    const refNote = deduction > 0
      ? `Card Deposit Refunded (${receiptNo}) - Refund: BD ${actualRefund.toFixed(3)}, Card Fee: BD ${deduction.toFixed(3)} (${damageReason})`
      : `Card Deposit Refunded (${receiptNo}) - Full: BD ${actualRefund.toFixed(3)}`;

    await db.batch([
      {
        sql: `UPDATE Customer SET card_deposit_amount = 0, card_deposit_status = 'REFUNDED', card_deposit_date = ?, cardUid = NULL, nfcCardId = NULL, nfc_card_id = NULL, updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
        args: [nowIso, customerId]
      },
      {
        sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, syncStatus, timestamp, created_at, subledger_type)
              VALUES (?, ?, ?, 0, 'CARD_DEPOSIT_REFUND', ?, 'SYNCED', ?, ?, 'DEPOSIT')`,
        args: [`REF-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`, tenantId, customerId, refNote, nowIso, nowIso]
      }
    ], 'write');
    await db.execute({
      sql: `UPDATE NfcCard SET customer_id = NULL WHERE customer_id = ?`,
      args: [customerId]
    }).catch(() => {});

    return c.json({
      success: true,
      message: deduction > 0
        ? `Card returned with deduction. BD ${actualRefund.toFixed(3)} cash refund authorized (BD ${deduction.toFixed(3)} replacement fee).`
        : `Deposit of BD ${actualRefund.toFixed(3)} successfully refunded in cash.`,
      voucherNo: receiptNo,
      receiptNo,
      refundAmount: actualRefund,
      damageDeduction: deduction,
      originalDeposit: depAmt
    });
  } catch (err: any) {
    return c.json({ error: 'Failed to process deposit refund', details: err?.message }, 500);
  }
};

/**
 * Dispense Payday Cash Advance (Salfah)
 */
const handleCashAdvance = async (c: any) => {
  const db = getRequestDb(c);
  const tenantId = c.get('tenantId') || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01';
  const customerId = c.req.param('id');
  try {
    const body = await c.req.json().catch(() => ({}));
    const advAmount = parseFloat(body.amount);
    if (isNaN(advAmount) || advAmount <= 0) {
      return c.json({ success: false, error: 'Valid cash advance amount required' }, 400);
    }
    const reason = String(body.reason || 'Emergency Payday Cash Advance (Salfah)').trim();
    const rawPayday = Number(body.payday_day_of_month);
    const parsedPayday = Number.isFinite(rawPayday) && rawPayday >= 1 && rawPayday <= 31 ? Math.trunc(rawPayday) : null;

    const custRes = await db.execute({
      sql: `SELECT id, name, COALESCE(cash_advance_balance, 0) AS cash_advance_balance FROM Customer WHERE id = ? LIMIT 1`,
      args: [customerId]
    });
    const customer = custRes.rows[0];
    if (!customer) return c.json({ success: false, error: 'Customer not found' }, 404);

    const nowIso = getRegionalIsoString();
    const receiptNo = `ADV-${Date.now().toString().slice(-6)}`;
    const ledgerId = `ADV-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
    const nextAdvanceBal = Number((Number(customer.cash_advance_balance || 0) + advAmount).toFixed(3));

    await db.batch([
      {
        sql: `INSERT INTO KhataLedger (id, tenantId, customerId, amount, type, reference, syncStatus, timestamp, created_at, subledger_type)
              VALUES (?, ?, ?, ?, 'CHARGE', ?, 'SYNCED', ?, ?, 'CASH_ADVANCE')`,
        args: [ledgerId, tenantId, customerId, advAmount, `${reason} (#${receiptNo})`, nowIso, nowIso]
      },
      {
        sql: `UPDATE Customer SET cash_advance_balance = ROUND(COALESCE(cash_advance_balance, 0) + ?, 3), payday_day_of_month = COALESCE(?, payday_day_of_month), updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
        args: [advAmount, parsedPayday, customerId]
      }
    ], 'write');

    return c.json({
      success: true,
      cashAdvanceAmount: advAmount,
      cash_advance_balance: nextAdvanceBal,
      receiptNo,
      message: `Cash advance of BD ${advAmount.toFixed(3)} recorded. Due on customer payday.`
    });
  } catch (err: any) {
    return c.json({ success: false, error: 'Failed to record cash advance', details: err?.message }, 500);
  }
};

khataRouter.post('/customers/:id/deposit/collect', requirePosOrManagerAuth, handleDepositCollect);
khataRouter.post('/api/customers/:id/deposit/collect', requirePosOrManagerAuth, handleDepositCollect);
khataRouter.post('/customers/:id/deposit/refund', requirePosOrManagerAuth, handleDepositRefund);
khataRouter.post('/api/customers/:id/deposit/refund', requirePosOrManagerAuth, handleDepositRefund);
khataRouter.post('/customers/:id/cash-advance', requirePosOrManagerAuth, handleCashAdvance);
khataRouter.post('/api/customers/:id/cash-advance', requirePosOrManagerAuth, handleCashAdvance);

/**
 * Delete Khata Customer (Manager Authorization Required, Balance Must Be Zero)
 */
const handleDeleteCustomer = async (c: any) => {
  const db = getRequestDb(c);
  const customerId = c.req.param('id');

  try {
    // 1. Fetch customer and compute active balance
    const custRes = await db.execute({
      sql: `SELECT c.id, c.name, c.balance, 
                   ROUND(COALESCE(SUM(l.amount), 0), 3) AS ledgerSum
            FROM Customer c
            LEFT JOIN KhataLedger l ON c.id = l.customerId
            WHERE c.id = ?
            GROUP BY c.id`,
      args: [customerId]
    });

    if (!custRes.rows || custRes.rows.length === 0) {
      return c.json({ error: 'Customer not found' }, 404);
    }

    const row = custRes.rows[0];
    const customerName = row.name || 'Customer';
    const rawBalance = Number(row.balance ?? 0);
    const ledgerSum = Number(row.ledgerSum ?? 0);
    const effectiveBalance = Math.max(rawBalance, ledgerSum);

    // 2. Strict Financial Integrity: Only allow deletion if customer has paid in full (balance <= 0.001)
    if (effectiveBalance > 0.001) {
      return c.json({
        error: `Cannot delete customer with an outstanding balance (BD ${effectiveBalance.toFixed(3)}). Customer must pay and settle all dues to BD 0.000 first.`,
        balance: effectiveBalance
      }, 400);
    }

    // 3. Unbind any linked NFC Card from both NfcCard and Customer
    try {
      await db.execute({
        sql: `UPDATE NfcCard SET customer_id = NULL WHERE customer_id = ?`,
        args: [customerId]
      });
      await db.execute({
        sql: `UPDATE Customer SET nfcCardId = NULL, cardUid = NULL WHERE id = ?`,
        args: [customerId]
      });
    } catch (e: any) {
      console.warn('NFC unbind warning on delete:', e?.message);
    }

    // 4. Check if customer is referenced by existing sales (audit trail protection)
    let hasSales = false;
    try {
      const saleCheck = await db.execute({
        sql: `SELECT COUNT(*) AS cnt FROM Sale WHERE customerId = ?`,
        args: [customerId]
      });
      hasSales = Number(saleCheck.rows[0]?.cnt || 0) > 0;
    } catch {
      hasSales = false;
    }

    if (!hasSales) {
      // Clean permanent deletion
      await db.batch([
        { sql: `DELETE FROM KhataLedger WHERE customerId = ?`, args: [customerId] },
        { sql: `DELETE FROM Customer WHERE id = ?`, args: [customerId] }
      ]);
    } else {
      // Soft-delete to preserve sales records
      await db.execute({
        sql: `UPDATE Customer SET is_active = 0 WHERE id = ?`,
        args: [customerId]
      });
    }

    emitEdgeSiem(c, {
      eventType: 'CUSTOMER_DELETED',
      severity: 'HIGH',
      actor: 'manager',
      summary: `Customer deleted/archived on Edge: ${customerName} (${customerId})`,
      details: { customerId, customerName, hardDeleted: !hasSales }
    });

    return c.json({
      success: true,
      message: `Customer "${customerName}" successfully deleted.`,
      deletedId: customerId
    });
  } catch (err: any) {
    return c.json({ error: 'Failed to delete customer', details: err?.message }, 500);
  }
};

khataRouter.delete('/customers/:id', requireManagerAuth, handleDeleteCustomer);
khataRouter.delete('/khata/:id', requireManagerAuth, handleDeleteCustomer);
khataRouter.delete('/api/customers/:id', requireManagerAuth, handleDeleteCustomer);

/**
 * Bind NFC Card to Customer (POS or Manager)
 */
khataRouter.post('/customers/:id/bind-card', requirePosOrManagerAuth, async (c) => {
  const db = getRequestDb(c);
  const customerId = c.req.param('id');
  try {
    const body = await c.req.json();
    const cardUid = (body.cardUid || body.uid || '').trim().toUpperCase();
    if (!cardUid) return c.json({ error: 'Card UID is required' }, 400);

    await db.batch([
      {
        sql: `UPDATE Customer SET nfcCardId = NULL, cardUid = NULL WHERE (UPPER(COALESCE(nfcCardId, '')) = ? OR REPLACE(UPPER(COALESCE(nfcCardId, '')), ':', '') = ? OR UPPER(COALESCE(cardUid, '')) = ? OR REPLACE(UPPER(COALESCE(cardUid, '')), ':', '') = ?) AND id != ?`,
        args: [cardUid, cardUid.replace(/[:\-]/g, ''), cardUid, cardUid.replace(/[:\-]/g, ''), customerId]
      },
      {
        sql: `UPDATE Customer SET nfcCardId = ?, cardUid = ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
        args: [cardUid, cardUid, customerId]
      },
      {
        sql: `INSERT INTO NfcCard (tag_id, card_type, customer_id, createdAt)
              VALUES (?, 'PERSONAL', ?, CURRENT_TIMESTAMP)
              ON CONFLICT(tag_id) DO UPDATE SET customer_id = excluded.customer_id`,
        args: [cardUid, customerId]
      }
    ], 'write');

    return c.json({ success: true, message: 'NFC card bound successfully', customerId, cardUid });
  } catch (err: any) {
    return c.json({ error: 'Failed to bind card', details: err?.message }, 500);
  }
});

/**
 * List all enrolled NFC Cards with balances and metadata (/api/nfc/cards)
 */
khataRouter.get('/nfc/cards', async (c) => {
  const db = getRequestDb(c);
  const tenantId = c.get('tenantId') || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01';

  try {
    const [cardsRes, custsRes, groupsRes] = await Promise.all([
      db.execute({
        sql: `SELECT tag_id, card_type, customer_id, mess_id, createdAt FROM NfcCard`,
        args: []
      }),
      db.execute({
        sql: `SELECT id, name, phone, cpr, batchNo, balance, credit_limit, nfcCardId, cardUid, mess_id, createdAt 
              FROM Customer 
              WHERE (tenantId = ? OR tenantId = 'tenant_1' OR tenantId = 'tenant_askar_01' OR tenantId IS NULL)`,
        args: [tenantId]
      }),
      db.execute({
        sql: `SELECT id, group_name, createdAt FROM MessGroup WHERE (tenantId = ? OR tenantId = 'tenant_1' OR tenantId = 'tenant_askar_01' OR tenantId IS NULL) AND id NOT IN (SELECT id FROM DisbandedMessGroup)`,
        args: [tenantId]
      })
    ]);

    const customerMap = new Map((custsRes.rows || []).map((cust: any) => [cust.id, cust]));
    const groupMap = new Map((groupsRes.rows || []).map((g: any) => [g.id, g]));

    const cardRows: any[] = [...(cardsRes.rows || [])];
    const seenTags = new Set(cardRows.map((r: any) => String(r.tag_id || '').toUpperCase().replace(/[:\-]/g, '')));

    // Include any customer with a card UID not yet explicitly in NfcCard
    for (const cust of (custsRes.rows || [])) {
      const rawCard = String(cust.nfcCardId || cust.cardUid || '').trim();
      if (rawCard) {
        const clean = rawCard.toUpperCase().replace(/[:\-]/g, '');
        if (!seenTags.has(clean)) {
          cardRows.push({
            tag_id: rawCard,
            card_type: 'PERSONAL',
            customer_id: cust.id,
            mess_id: cust.mess_id || null,
            createdAt: cust.createdAt
          });
          seenTags.add(clean);
        }
      }
    }

    const enrichedCards = cardRows.map((card: any) => {
      const tagId = (card.tag_id || '').trim().toUpperCase();
      const cust: any = customerMap.get(card.customer_id);
      const messId = card.mess_id || cust?.mess_id;
      const group: any = messId ? groupMap.get(messId) : null;
      const isDual = Boolean(cust && group);
      const isMess = card.card_type === 'MESS' || (!cust && group);
      const cardType = isDual ? 'DUAL' : (isMess ? 'MESS' : 'PERSONAL');
      const balance = Number(cust?.balance ?? 0);

      const members = messId ? (custsRes.rows || []).filter((cu: any) => cu.mess_id === messId) : [];
      const messBalance = messId ? members.reduce((sum: number, m: any) => sum + Number(m.balance ?? 0), 0) : 0;

      return {
        tag_id: tagId,
        card_type: cardType,
        customer_id: cust?.id || card.customer_id || null,
        name: isMess ? (group?.group_name || 'Mess Group') : (cust?.name || 'Unknown Customer'),
        balance: isMess ? messBalance : balance,
        personalBalance: balance,
        messBalance: messBalance,
        cpr: cust?.cpr || null,
        phone: cust?.phone || null,
        batchNo: cust?.batchNo || null,
        group_name: group?.group_name || null,
        mess_id: messId || null,
        memberCount: members.length,
        members: members.map((m: any) => ({ id: m.id, name: m.name, balance: Number(m.balance ?? 0) })),
        createdAt: card.createdAt || cust?.createdAt || null
      };
    });

    const totalCards = enrichedCards.length;
    const personalCards = enrichedCards.filter(c => c.card_type === 'PERSONAL').length;
    const messCards = enrichedCards.filter(c => c.card_type === 'MESS' || c.card_type === 'DUAL' || Boolean(c.mess_id)).length;
    const dualCards = enrichedCards.filter(c => c.card_type === 'DUAL').length;
    const totalOutstanding = Number(enrichedCards.reduce((sum, c) => sum + (c.balance > 0 ? c.balance : 0), 0).toFixed(3));

    return c.json({
      success: true,
      cards: enrichedCards,
      stats: {
        totalCards,
        personalCards,
        messCards,
        dualCards,
        totalOutstanding
      }
    });
  } catch (err: any) {
    return c.json({ error: 'Failed to fetch enrolled cards', details: err?.message }, 500);
  }
});

/**
 * List all Mess Groups (/api/nfc/mess-groups)
 */
khataRouter.get('/nfc/mess-groups', async (c) => {
  const db = getRequestDb(c);
  const tenantId = c.get('tenantId') || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01';

  try {
    const [groupsRes, custsRes, cardsRes, messBalRes, memberBalRes, pShareMap] = await Promise.all([
      db.execute({
        sql: `SELECT id, group_name, createdAt FROM MessGroup WHERE (tenantId = ? OR tenantId = 'tenant_1' OR tenantId = 'tenant_askar_01' OR tenantId IS NULL) AND id NOT IN (SELECT id FROM DisbandedMessGroup) ORDER BY group_name ASC`,
        args: [tenantId]
      }),
      db.execute({
        sql: `SELECT DISTINCT c.id, c.name, c.phone, c.cpr, c.balance, mm.mess_id
              FROM MessMember mm
              JOIN Customer c ON mm.customer_id = c.id
              WHERE mm.is_active = 1
              UNION
              SELECT c.id, c.name, c.phone, c.cpr, c.balance, c.mess_id
              FROM Customer c
              WHERE c.mess_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM MessMember WHERE customer_id = c.id)`,
        args: []
      }),
      db.execute({
        sql: `SELECT tag_id, mess_id FROM NfcCard WHERE mess_id IS NOT NULL`,
        args: []
      }),
      db.execute({
        sql: `SELECT mess_id, ROUND(COALESCE(SUM(amount), 0), 3) as totalBalance
              FROM KhataLedger
              WHERE mess_id IS NOT NULL AND mess_id != '' AND type != 'VOIDED'
              GROUP BY mess_id`,
        args: []
      }),
      db.execute({
        sql: `SELECT mess_id, customerId, ROUND(COALESCE(SUM(amount), 0), 3) as balance
              FROM KhataLedger
              WHERE mess_id IS NOT NULL AND mess_id != '' AND type != 'VOIDED'
              GROUP BY mess_id, customerId`,
        args: []
      }),
      fetchCustomerPersonalBalanceMap(db)
    ]);

    const customersByMess = new Map<string, any[]>();
    for (const cust of (custsRes.rows || [])) {
      const mId = cust.mess_id as string;
      if (!customersByMess.has(mId)) customersByMess.set(mId, []);
      customersByMess.get(mId)!.push(cust);
    }

    const cardByMess = new Map<string, string>();
    for (const card of (cardsRes.rows || [])) {
      if (card.mess_id) cardByMess.set(card.mess_id as string, card.tag_id as string);
    }

    const messBalances = new Map<string, number>();
    for (const row of (messBalRes.rows || [])) {
      if (row.mess_id) messBalances.set(row.mess_id as string, Number(row.totalBalance ?? 0));
    }

    const memberMessBalances = new Map<string, number>();
    for (const row of (memberBalRes.rows || [])) {
      if (row.mess_id && row.customerId) {
        memberMessBalances.set(`${row.mess_id}_${row.customerId}`, Number(row.balance ?? 0));
      }
    }

    const messGroups = (groupsRes.rows || []).map((g: any) => {
      const members = customersByMess.get(g.id) || [];
      const totalBalance = Number((messBalances.get(g.id) ?? 0).toFixed(3));
      const cardTag = cardByMess.get(g.id) || null;
      const memberCount = Math.max(1, members.length);
      const equalSplitShare = Number((totalBalance / memberCount).toFixed(3));

      return {
        id: g.id,
        group_name: g.group_name,
        name: g.group_name,
        createdAt: g.createdAt,
        memberCount: members.length,
        totalBalance,
        balance: totalBalance,
        equalSplitShare,
        cardTag,
        assignedCard: cardTag,
        members: members.map(m => {
          const messShare = memberMessBalances.get(`${g.id}_${m.id}`) ?? 0;
          const purePersonal = Math.max(0, Number((pShareMap.get(String(m.id)) ?? Math.max(0, Number(m.balance ?? 0) - messShare)).toFixed(3)));
          return {
            id: m.id,
            name: m.name,
            phone: m.phone,
            cpr: m.cpr,
            balance: Number(messShare.toFixed(3)),
            currentBalance: Number(messShare.toFixed(3)),
            messShare: Number(messShare.toFixed(3)),
            personalBalance: purePersonal,
            consolidatedBalance: Number(m.balance ?? 0),
            equalSplitShare
          };
        })
      };
    });

    return c.json({
      success: true,
      messGroups,
      groups: messGroups,
      count: messGroups.length
    });
  } catch (err: any) {
    return c.json({ error: 'Failed to fetch mess groups', details: err?.message }, 500);
  }
});

/**
 * Create a new Mess Group (/api/nfc/mess-groups)
 */
khataRouter.post('/nfc/mess-groups', requireManagerAuth, async (c) => {
  const db = getRequestDb(c);
  const tenantId = c.get('tenantId') || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01';

  try {
    const body = await c.req.json();
    const groupName = (body.group_name || body.name || '').trim();
    if (!groupName) return c.json({ error: 'group_name is required' }, 400);

    const rawPrev = Number(body.previousBalance ?? body.openingBalance ?? body.initialBalance ?? 0);
    const cleanPrevBalance = (!isNaN(rawPrev) && rawPrev > 0) ? Number(rawPrev.toFixed(3)) : 0;

    const id = body.id || `mess_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    const memberIds: string[] = Array.isArray(body.member_ids) ? body.member_ids : [];

    if (cleanPrevBalance > 0 && memberIds.length === 0) {
      return c.json({ error: 'Please select at least one room member to allocate the previous book balance.' }, 400);
    }

    const rawTag = body.tag_id;
    const tagId = (rawTag && String(rawTag).trim() && String(rawTag).trim().toLowerCase() !== 'null')
      ? String(rawTag).trim().toUpperCase()
      : null;

    const createMessMs = Date.now();
    const statements: { sql: string; args: any[] }[] = [
      {
        sql: `DELETE FROM DisbandedMessGroup WHERE id = ?`,
        args: [id]
      },
      {
        sql: `INSERT INTO MessGroup (id, tenantId, group_name, roster_updated_ms, createdAt) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)`,
        args: [id, tenantId, groupName, createMessMs]
      }
    ];

    for (const mId of memberIds) {
      const mmId = `mm_${Date.now()}_${Math.random().toString(36).substring(2, 6)}_${mId.slice(-4)}`;
      statements.push({
        sql: `INSERT INTO MessMember (id, tenantId, mess_id, customer_id, role, is_active, joined_at, updated_at_ms)
              VALUES (?, ?, ?, ?, 'MEMBER', 1, CURRENT_TIMESTAMP, ?)
              ON CONFLICT(mess_id, customer_id) DO UPDATE SET is_active = 1, updated_at_ms = excluded.updated_at_ms`,
        args: [mmId, tenantId, id, mId, createMessMs]
      });
      statements.push({
        sql: `UPDATE Customer SET mess_id = ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ? AND (mess_id IS NULL OR mess_id = '')`,
        args: [id, mId]
      });
    }

    // Allocate Previous Book Balance with Zero-Fils Drift Odd-Member Split Algorithm
    if (cleanPrevBalance > 0 && memberIds.length > 0) {
      const totalFils = Math.round(cleanPrevBalance * 1000);
      const baseFils = Math.floor(totalFils / memberIds.length);
      const remainderFils = totalFils % memberIds.length;

      const splits = Array(memberIds.length).fill(baseFils);
      for (let i = 0; i < remainderFils; i++) {
        splits[i] += 1;
      }

      const defaultRef = `Mess Opening Balance: ${groupName} (${memberIds.length} members) - Physical Book Migration`;
      const refText = (body.description && String(body.description).trim())
        ? `Opening Balance: ${String(body.description).trim()}`
        : defaultRef;

      for (let i = 0; i < memberIds.length; i++) {
        const mId = memberIds[i];
        const shareAmount = Number((splits[i] / 1000).toFixed(3));
        const ledgerId = `OB-MESS-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 7)}-${i}`;

        statements.push({
          sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, tenantId, mess_id, subledger_type)
                VALUES (?, ?, ?, 'OPENING_BALANCE', ?, ?, 'SYNCED', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, ?, ?, 'MESS_SHARE')`,
          args: [ledgerId, mId, shareAmount, refText, shareAmount, tenantId, id]
        });

        statements.push({
          sql: `UPDATE Customer 
                SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?),
                    updatedAt = CURRENT_TIMESTAMP
                WHERE id = ?`,
          args: [mId, mId]
        });
      }
    }

    if (tagId) {
      statements.push({
        sql: `INSERT INTO NfcCard (tag_id, card_type, customer_id, mess_id, createdAt) 
              VALUES (?, 'MESS', NULL, ?, CURRENT_TIMESTAMP)
              ON CONFLICT(tag_id) DO UPDATE SET card_type = 'MESS', customer_id = NULL, mess_id = excluded.mess_id`,
        args: [tagId, id]
      });
      statements.push({
        sql: `UPDATE Customer SET cardUid = NULL, nfcCardId = NULL 
              WHERE UPPER(COALESCE(cardUid, '')) = ? 
                 OR REPLACE(UPPER(COALESCE(cardUid, '')), ':', '') = ?
                 OR UPPER(COALESCE(nfcCardId, '')) = ?
                 OR REPLACE(UPPER(COALESCE(nfcCardId, '')), ':', '') = ?`,
        args: [tagId, tagId.replace(/[:\-]/g, ''), tagId, tagId.replace(/[:\-]/g, '')]
      });
    }

    await db.batch(statements, 'write');

    return c.json({
      success: true,
      messGroup: {
        id,
        group_name: groupName,
        name: groupName,
        memberCount: memberIds.length,
        cardTag: tagId || null,
        assignedCard: tagId || null
      }
    }, 201);
  } catch (err: any) {
    return c.json({ error: 'Failed to create mess group', details: err?.message }, 500);
  }
});

/**
 * Update an existing Mess Group (/api/nfc/mess-groups/:id)
 */
khataRouter.put('/nfc/mess-groups/:id', requireManagerAuth, async (c) => {
  const db = getRequestDb(c);
  const groupId = String(c.req.param('id') || '');

  try {
    const body = await c.req.json();
    const groupName = body.group_name ? String(body.group_name).trim() : null;
    const memberIds: string[] | undefined = Array.isArray(body.member_ids)
      ? Array.from(new Set<string>(body.member_ids.map((x: any) => String(x || '').trim()).filter(Boolean)))
      : undefined;
    const forceRemoveWithBalance = body.forceRemoveWithBalance === true;
    const rawTag = body.tag_id;
    const tagId = (rawTag !== undefined && rawTag !== null && String(rawTag).trim() !== '' && String(rawTag).trim().toLowerCase() !== 'null')
      ? String(rawTag).trim().toUpperCase()
      : (rawTag === null || (typeof rawTag === 'string' && rawTag.trim() === '') ? null : undefined);

    const rosterUpdatedMs = Date.now();
    if (memberIds !== undefined && !forceRemoveWithBalance) {
      const nextSet = new Set(memberIds);
      const curActiveRes = await db.execute({
        sql: `SELECT mm.customer_id, c.name, c.phone,
                     ROUND(COALESCE((SELECT SUM(amount) FROM KhataLedger k WHERE k.mess_id = mm.mess_id AND k.customerId = mm.customer_id), 0), 3) AS messShare
              FROM MessMember mm
              JOIN Customer c ON c.id = mm.customer_id
              WHERE mm.mess_id = ? AND mm.is_active = 1`,
        args: [groupId]
      });
      const blockedRemovals = (curActiveRes.rows || [])
        .filter((r: any) => !nextSet.has(String(r.customer_id)) && Math.abs(Number(r.messShare || 0)) > 0.001)
        .map((r: any) => ({
          id: r.customer_id,
          name: r.name,
          phone: r.phone || null,
          messShare: Number(r.messShare || 0)
        }));
      if (blockedRemovals.length > 0) {
        const desc = blockedRemovals.map((b: any) => `${b.name}${b.phone ? ` (${b.phone})` : ''}: BD ${b.messShare.toFixed(3)}`).join(', ');
        return c.json({
          success: false,
          code: 'REQUIRES_DEPARTURE_SETTLEMENT',
          error: `Cannot quietly uncheck member(s) with unpaid Mess share (${desc}). Use "Exit Mess" in Mess Hub to Settle, Absorb, or Move to Personal Tab cleanly.`,
          membersWithBalance: blockedRemovals
        }, 409);
      }
    }

    const statements: { sql: string; args: any[] }[] = [];

    if (groupName) {
      statements.push({
        sql: `UPDATE MessGroup SET group_name = ? WHERE id = ?`,
        args: [groupName, groupId]
      });
    }

    if (memberIds !== undefined) {
      // LWW soft-deactivation (never hard DELETE, preventing cloud-sync resurrection ping-pong)
      statements.push({
        sql: `UPDATE MessGroup SET roster_updated_ms = ? WHERE id = ?`,
        args: [rosterUpdatedMs, groupId]
      });
      statements.push({
        sql: `UPDATE MessMember SET is_active = 0, updated_at_ms = ? WHERE mess_id = ?`,
        args: [rosterUpdatedMs, groupId]
      });
      // Set new members in MessMember
      for (const mId of memberIds) {
        const mmId = `mm_${Date.now()}_${Math.random().toString(36).substring(2, 6)}_${mId.slice(-4)}`;
        statements.push({
          sql: `INSERT INTO MessMember (id, tenantId, mess_id, customer_id, role, is_active, joined_at, updated_at_ms)
                VALUES (?, 'tenant_askar_01', ?, ?, 'MEMBER', 1, CURRENT_TIMESTAMP, ?)
                ON CONFLICT(mess_id, customer_id) DO UPDATE SET
                  is_active = 1,
                  updated_at_ms = excluded.updated_at_ms`,
          args: [mmId, groupId, mId, rosterUpdatedMs]
        });
        statements.push({
          sql: `UPDATE Customer SET mess_id = ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ? AND (mess_id IS NULL OR mess_id = '')`,
          args: [groupId, mId]
        });
      }

      // Cleanly unlink members that were removed from this mess group
      if (memberIds.length > 0) {
        const placeholders = memberIds.map(() => '?').join(',');
        statements.push({
          sql: `UPDATE Customer SET mess_id = (SELECT mess_id FROM MessMember WHERE customer_id = Customer.id AND is_active = 1 LIMIT 1), updatedAt = CURRENT_TIMESTAMP
                WHERE mess_id = ? AND id NOT IN (${placeholders})`,
          args: [groupId, ...memberIds]
        });
      } else {
        statements.push({
          sql: `UPDATE Customer SET mess_id = (SELECT mess_id FROM MessMember WHERE customer_id = Customer.id AND is_active = 1 LIMIT 1), updatedAt = CURRENT_TIMESTAMP WHERE mess_id = ?`,
          args: [groupId]
        });
      }
    }

    if (tagId !== undefined) {
      if (tagId) {
        statements.push({
          sql: `INSERT INTO NfcCard (tag_id, card_type, customer_id, mess_id, createdAt) 
                VALUES (?, 'MESS', NULL, ?, CURRENT_TIMESTAMP)
                ON CONFLICT(tag_id) DO UPDATE SET card_type = 'MESS', customer_id = NULL, mess_id = excluded.mess_id`,
          args: [tagId, groupId]
        });
        statements.push({
          sql: `UPDATE Customer SET cardUid = NULL, nfcCardId = NULL 
                WHERE UPPER(COALESCE(cardUid, '')) = ? 
                   OR REPLACE(UPPER(COALESCE(cardUid, '')), ':', '') = ?
                   OR UPPER(COALESCE(nfcCardId, '')) = ?
                   OR REPLACE(UPPER(COALESCE(nfcCardId, '')), ':', '') = ?`,
          args: [tagId, tagId.replace(/[:\-]/g, ''), tagId, tagId.replace(/[:\-]/g, '')]
        });
      } else {
        statements.push({
          sql: `DELETE FROM NfcCard WHERE mess_id = ?`,
          args: [groupId]
        });
      }
    }

    if (statements.length > 0) {
      await db.batch(statements, 'write');
    }

    return c.json({
      success: true,
      messGroup: {
        id: groupId,
        group_name: groupName || undefined,
        memberCount: memberIds ? memberIds.length : undefined,
        cardTag: tagId || null,
        assignedCard: tagId || null
      }
    });
  } catch (err: any) {
    return c.json({ error: 'Failed to update mess group', details: err?.message }, 500);
  }
});

/**
 * Add / Post Previous Book Balance to an existing Mess Group (/api/nfc/mess-groups/:id/balance)
 */
khataRouter.post('/nfc/mess-groups/:id/balance', requirePosOrManagerAuth, async (c) => {
  const db = getRequestDb(c);
  const groupId = String(c.req.param('id') || '');
  const tenantId = (c as any).tenantId || 'tenant_askar_01';

  try {
    const body = await c.req.json().catch(() => ({}));
    const rawPrev = Number(body.previousBalance ?? body.openingBalance ?? body.amount ?? 0);
    const cleanPrevBalance = (!isNaN(rawPrev) && rawPrev > 0) ? Number(rawPrev.toFixed(3)) : 0;

    if (cleanPrevBalance <= 0) {
      return c.json({ error: 'Please enter a valid balance amount greater than BD 0.000.' }, 400);
    }

    const groupRes = await db.execute({
      sql: `SELECT id, group_name FROM MessGroup WHERE id = ? LIMIT 1`,
      args: [groupId]
    });
    if (!groupRes.rows || groupRes.rows.length === 0) {
      return c.json({ error: 'Mess Group not found.' }, 404);
    }
    const cleanName = String(groupRes.rows[0].group_name || 'Mess Group');

    // Idempotency & Rapid Double-Submission Guard (Prevents duplicate migration within 60s)
    const idempotencyKey = String(body.idempotencyKey || body.idempotency_key || '').trim();
    if (idempotencyKey) {
      const existCheck = await db.execute({
        sql: `SELECT id FROM KhataLedger WHERE reference LIKE ? OR id LIKE ? LIMIT 1`,
        args: [`%${idempotencyKey}%`, `%${idempotencyKey}%`]
      });
      if (existCheck.rows && existCheck.rows.length > 0) {
        return c.json({
          success: true,
          message: 'Opening balance already applied for this mess group (idempotent request).',
          alreadyProcessed: true
        });
      }
    }

    const recentDupCheck = await db.execute({
      sql: `SELECT id, amount FROM KhataLedger 
            WHERE mess_id = ? AND type = 'OPENING_BALANCE' 
              AND (timestamp >= datetime('now', '-60 seconds') OR created_at >= datetime('now', '-60 seconds'))
            LIMIT 1`,
      args: [groupId]
    });
    if (recentDupCheck.rows && recentDupCheck.rows.length > 0) {
      return c.json({
        success: true,
        message: 'Duplicate migration suppressed: An opening balance was already posted for this room in the last 60 seconds.',
        duplicateSuppressed: true
      });
    }

    let memberIds: string[] = Array.isArray(body.member_ids) && body.member_ids.length > 0 ? body.member_ids : [];
    if (memberIds.length === 0) {
      const membersRes = await db.execute({
        sql: `SELECT customer_id FROM MessMember WHERE mess_id = ? AND is_active = 1`,
        args: [groupId]
      });
      memberIds = (membersRes.rows || []).map((r: any) => String(r.customer_id)).filter(Boolean);
      if (memberIds.length === 0) {
        const legacyRes = await db.execute({
          sql: `SELECT id FROM Customer WHERE mess_id = ?`,
          args: [groupId]
        });
        memberIds = (legacyRes.rows || []).map((r: any) => String(r.id)).filter(Boolean);
      }
    }

    if (memberIds.length === 0) {
      return c.json({ error: 'Cannot allocate balance: This mess group has 0 enrolled members.' }, 400);
    }

    const totalFils = Math.round(cleanPrevBalance * 1000);
    const baseFils = Math.floor(totalFils / memberIds.length);
    const remainderFils = totalFils % memberIds.length;

    const splits = Array(memberIds.length).fill(baseFils);
    for (let i = 0; i < remainderFils; i++) {
      splits[i] += 1;
    }

    const nowIso = new Date().toISOString();
    const defaultRef = `Mess Previous Balance: ${cleanName} (${memberIds.length} members) - Physical Book Migration`;
    const refText = (body.description && String(body.description).trim())
      ? `Opening Balance: ${String(body.description).trim()}`
      : defaultRef;

    const statements: { sql: string; args: any[] }[] = [];
    for (let i = 0; i < memberIds.length; i++) {
      const mId = memberIds[i];
      const shareAmount = Number((splits[i] / 1000).toFixed(3));
      const ledgerId = `OB-MESS-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 7)}-${i}`;

      statements.push({
        sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, tenantId, mess_id, subledger_type)
              VALUES (?, ?, ?, 'OPENING_BALANCE', ?, ?, 'SYNCED', ?, ?, ?, ?, 'MESS_SHARE')`,
        args: [ledgerId, mId, shareAmount, refText, shareAmount, nowIso, nowIso, tenantId, groupId]
      });

      statements.push({
        sql: `UPDATE Customer 
              SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?),
                  updatedAt = CURRENT_TIMESTAMP
              WHERE id = ?`,
        args: [mId, mId]
      });
    }

    await db.batch(statements);

    return c.json({
      success: true,
      message: `Posted BD ${cleanPrevBalance.toFixed(3)} previous book balance across ${memberIds.length} members with zero drift.`,
      totalAdded: cleanPrevBalance,
      memberCount: memberIds.length
    });
  } catch (err: any) {
    return c.json({ error: 'Failed to post mess balance', details: err?.message }, 500);
  }
});

/**
 * Add / Post Previous Book Balance to an existing individual customer (/api/khata/customers/:id/book-balance)
 */
khataRouter.post('/customers/:id/book-balance', async (c) => {
  const db = getRequestDb(c);
  const id = String(c.req.param('id') || '');
  const tenantId = (c as any).tenantId || 'tenant_askar_01';

  try {
    const body = await c.req.json().catch(() => ({}));
    const rawPrev = Number(body.amount ?? body.previousBalance ?? body.openingBalance ?? 0);
    const cleanPrevBalance = (!isNaN(rawPrev) && rawPrev > 0) ? Number(rawPrev.toFixed(3)) : 0;

    if (cleanPrevBalance <= 0) {
      return c.json({ error: 'Please enter a valid balance amount greater than BD 0.000.' }, 400);
    }

    if (cleanPrevBalance > 500) {
      return c.json({ error: 'Book balance amount exceeds maximum safety threshold (500 BD).' }, 400);
    }

    const custCheck = await db.execute({
      sql: `SELECT id, name, phone, balance, tenantId FROM Customer WHERE id = ? OR cardUid = ? OR phone = ? LIMIT 1`,
      args: [id, id, id]
    });

    if (!custCheck.rows || custCheck.rows.length === 0) {
      return c.json({ error: 'Customer not found.' }, 404);
    }

    const customer = custCheck.rows[0];
    const customerId = String(customer.id);

    // Idempotency & 60-second duplicate submission guard
    const recentDupCheck = await db.execute({
      sql: `SELECT id FROM KhataLedger 
            WHERE customerId = ? AND amount = ? AND type = 'OPENING_BALANCE'
              AND (timestamp >= datetime('now', '-60 seconds') OR created_at >= datetime('now', '-60 seconds'))
            LIMIT 1`,
      args: [customerId, cleanPrevBalance]
    });
    if (recentDupCheck.rows && recentDupCheck.rows.length > 0) {
      return c.json({
        success: true,
        message: 'Duplicate book balance suppressed: An identical balance was already added in the last 60 seconds.',
        duplicateSuppressed: true,
        customer
      });
    }

    const nowIso = new Date().toISOString();
    const rawRef = body.reference || body.description || body.notes;
    const refText = rawRef && String(rawRef).trim()
      ? `Book Balance: ${String(rawRef).trim()}`
      : 'Previous Book Balance Added';
    const ledgerId = `OB-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 7)}`;
    const newBal = Number(((Number(customer.balance || 0)) + cleanPrevBalance).toFixed(3));

    await db.batch([
      {
        sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, tenantId, subledger_type)
              VALUES (?, ?, ?, 'OPENING_BALANCE', ?, ?, 'SYNCED', ?, ?, ?, 'PERSONAL')`,
        args: [ledgerId, customerId, cleanPrevBalance, refText, newBal, nowIso, nowIso, tenantId]
      },
      {
        sql: `UPDATE Customer 
              SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?),
                  updatedAt = CURRENT_TIMESTAMP
              WHERE id = ?`,
        args: [customerId, customerId]
      }
    ]);

    const updatedRes = await db.execute({
      sql: `SELECT id, name, phone, balance FROM Customer WHERE id = ?`,
      args: [customerId]
    });
    if (c.executionCtx?.waitUntil) {
      const balNum = Number(updatedRes.rows?.[0]?.balance ?? newBal);
      c.executionCtx.waitUntil(dispatchEdgeCustomerNotification(db, c.env, {
        eventId: ledgerId,
        customerId: String(customerId),
        customerName: String(customer.name || ''),
        txType: 'BOOK_BALANCE_ADDED',
        channel: 'transactions_high',
        amount: cleanPrevBalance,
        newBalance: balNum,
        reference: refText,
        titleEn: `Opening Book Balance • BD ${cleanPrevBalance.toFixed(3)}`,
        bodyEn: `Previous book balance added. Balance: BD ${balNum.toFixed(3)}.`,
        titleAr: `إضافة رصيد الدفتر • ${cleanPrevBalance.toFixed(3)} د.ب`,
        bodyAr: `تمت إضافة رصيد الدفتر السابق. الرصيد: ${balNum.toFixed(3)} د.ب.`
      }));
    }

    return c.json({
      success: true,
      message: `Posted BD ${cleanPrevBalance.toFixed(3)} previous book balance to ${customer.name}.`,
      ledgerId,
      customer: updatedRes.rows[0]
    });
  } catch (err: any) {
    return c.json({ error: 'Failed to post customer book balance', details: err?.message }, 500);
  }
});

/**
 * Disband / Delete a Mess Group (/api/nfc/mess-groups/:id)
 */
khataRouter.delete('/nfc/mess-groups/:id', requireManagerAuth, async (c) => {
  const db = getRequestDb(c);
  const groupId = String(c.req.param('id') || '');

  try {
    await db.batch([
      {
        sql: `DELETE FROM MessMember WHERE mess_id = ?`,
        args: [groupId]
      },
      {
        sql: `UPDATE Customer SET mess_id = NULL WHERE mess_id = ?`,
        args: [groupId]
      },
      {
        sql: `DELETE FROM NfcCard WHERE mess_id = ?`,
        args: [groupId]
      },
      {
        sql: `DELETE FROM MessGroup WHERE id = ?`,
        args: [groupId]
      },
      {
        sql: `INSERT INTO DisbandedMessGroup (id, group_name, tenantId, disbandedAt) VALUES (?, 'Disbanded Group', 'tenant_askar_01', CURRENT_TIMESTAMP) ON CONFLICT(id) DO NOTHING`,
        args: [groupId]
      }
    ], 'write');

    return c.json({ success: true, message: `Mess group ${groupId} disbanded successfully.` });
  } catch (err: any) {
    return c.json({ error: 'Failed to disband mess group', details: err?.message }, 500);
  }
});

/**
 * Unlink / Erase an NFC Card (/api/nfc/unlink)
 */
khataRouter.post('/nfc/unlink', requireManagerAuth, async (c) => {
  const db = getRequestDb(c);

  try {
    const body = await c.req.json();
    const tagId = (body.tag_id || body.tagId || body.cardUid || '').trim().toUpperCase();
    if (!tagId) return c.json({ error: 'tag_id is required' }, 400);

    const cleanNoColon = tagId.replace(/[:\-]/g, '');

    await db.batch([
      {
        sql: `UPDATE Customer 
              SET nfcCardId = NULL, cardUid = NULL 
              WHERE UPPER(COALESCE(nfcCardId, '')) = ? 
                 OR REPLACE(UPPER(COALESCE(nfcCardId, '')), ':', '') = ?
                 OR UPPER(COALESCE(cardUid, '')) = ?
                 OR REPLACE(UPPER(COALESCE(cardUid, '')), ':', '') = ?`,
        args: [tagId, cleanNoColon, tagId, cleanNoColon]
      },
      {
        sql: `DELETE FROM NfcCard 
              WHERE UPPER(tag_id) = ? 
                 OR REPLACE(UPPER(tag_id), ':', '') = ?`,
        args: [tagId, cleanNoColon]
      }
    ], 'write');

    return c.json({ success: true, tag_id: tagId, message: 'Card unlinked successfully' });
  } catch (err: any) {
    return c.json({ error: 'Failed to unlink card', details: err?.message }, 500);
  }
});

/**
 * Inspect NFC Card current binding, debt & deposit status (/api/nfc/inspect/:uid)
 */
khataRouter.get('/nfc/inspect/:uid', async (c) => {
  const db = getRequestDb(c);
  const rawUid = c.req.param('uid') || '';
  const cleanUid = rawUid.trim().toUpperCase();
  const cleanNoColon = cleanUid.replace(/[:\-]/g, '');
  if (!cleanUid) return c.json({ success: false, error: 'Card UID is required' }, 400);

  try {
    const nfcRes = await db.execute({
      sql: `SELECT tag_id, card_type, customer_id, mess_id FROM NfcCard
            WHERE UPPER(tag_id) = ? OR REPLACE(REPLACE(UPPER(tag_id), ':', ''), '-', '') = ? LIMIT 1`,
      args: [cleanUid, cleanNoColon]
    }).catch(() => ({ rows: [] as any[] }));
    const nfcRow: any = nfcRes.rows?.[0] || null;

    const custRes = await db.execute({
      sql: `SELECT id, name, phone, is_active, balance, cardUid, nfcCardId, mess_id,
                   COALESCE(card_deposit_amount, 0) AS card_deposit_amount,
                   COALESCE(card_deposit_status, 'NONE') AS card_deposit_status
            FROM Customer
            WHERE UPPER(COALESCE(cardUid, '')) = ?
               OR REPLACE(REPLACE(UPPER(COALESCE(cardUid, '')), ':', ''), '-', '') = ?
               OR UPPER(COALESCE(nfcCardId, '')) = ?
               OR REPLACE(REPLACE(UPPER(COALESCE(nfcCardId, '')), ':', ''), '-', '') = ?
               OR (? IS NOT NULL AND id = ?)
            LIMIT 1`,
      args: [cleanUid, cleanNoColon, cleanUid, cleanNoColon, nfcRow?.customer_id || null, nfcRow?.customer_id || null]
    });
    const custRow: any = custRes.rows?.[0] || null;

    if (nfcRow?.card_type === 'MESS' && nfcRow?.mess_id && !custRow) {
      return c.json({
        success: true,
        status: 'BOUND_MESS',
        tag_id: cleanUid,
        requiresManagerPin: true,
        holder: {
          id: nfcRow.mess_id,
          name: String(nfcRow.mess_id),
          cardType: 'MESS',
          isActive: true,
          currentBalance: 0,
          cardDepositAmount: 0,
          cardDepositStatus: 'NONE'
        }
      });
    }

    if (custRow) {
      const bal = Number(custRow.balance || 0);
      const isActive = custRow.is_active === undefined || custRow.is_active === null || Number(custRow.is_active) === 1;
      const depAmt = Number(custRow.card_deposit_amount || 0);
      const depStatus = String(custRow.card_deposit_status || 'NONE').toUpperCase();
      return c.json({
        success: true,
        status: isActive ? 'BOUND_PERSONAL' : 'BOUND_INACTIVE',
        tag_id: cleanUid,
        requiresManagerPin: Boolean(isActive && (Math.abs(bal) > 0.001 || depStatus === 'HELD')),
        holder: {
          id: custRow.id,
          name: custRow.name,
          phone: custRow.phone || null,
          cardType: 'PERSONAL',
          isActive,
          currentBalance: bal,
          cardDepositAmount: depAmt,
          cardDepositStatus: depStatus,
          messId: custRow.mess_id || null
        }
      });
    }

    return c.json({ success: true, status: 'AVAILABLE', tag_id: cleanUid, requiresManagerPin: false, holder: null });
  } catch (err: any) {
    return c.json({ success: false, error: 'Failed to inspect card', details: err?.message }, 500);
  }
});

/**
 * Atomic Card Unbind or Account-to-Account Transfer (/api/nfc/rebind)
 */
khataRouter.post('/nfc/rebind', requirePosOrManagerAuth, async (c) => {
  const db = getRequestDb(c);
  try {
    const body = await c.req.json();
    const cleanUid = String(body.tag_id || body.tagId || body.cardUid || '').trim().toUpperCase();
    const action = String(body.action || 'REBIND').trim().toUpperCase();
    const targetCustomerId = body.targetCustomerId ? String(body.targetCustomerId).trim() : null;
    if (!cleanUid) return c.json({ success: false, error: 'tag_id is required' }, 400);
    if (action === 'REBIND' && !targetCustomerId) return c.json({ success: false, error: 'targetCustomerId required' }, 400);

    const cleanNoColon = cleanUid.replace(/[:\-]/g, '');
    const stmts: { sql: string; args: any[] }[] = [
      {
        sql: `UPDATE Customer SET cardUid = NULL, nfcCardId = NULL
              WHERE UPPER(COALESCE(cardUid, '')) = ?
                 OR REPLACE(REPLACE(UPPER(COALESCE(cardUid, '')), ':', ''), '-', '') = ?
                 OR UPPER(COALESCE(nfcCardId, '')) = ?
                 OR REPLACE(REPLACE(UPPER(COALESCE(nfcCardId, '')), ':', ''), '-', '') = ?`,
        args: [cleanUid, cleanNoColon, cleanUid, cleanNoColon]
      },
      {
        sql: `DELETE FROM NfcCard WHERE UPPER(tag_id) = ? OR REPLACE(REPLACE(UPPER(tag_id), ':', ''), '-', '') = ?`,
        args: [cleanUid, cleanNoColon]
      }
    ];

    if (action === 'REBIND' && targetCustomerId) {
      stmts.push({
        sql: `UPDATE Customer SET cardUid = ?, nfcCardId = ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
        args: [cleanUid, cleanUid, targetCustomerId]
      });
      stmts.push({
        sql: `INSERT INTO NfcCard (tag_id, card_type, customer_id, createdAt)
              VALUES (?, 'PERSONAL', ?, CURRENT_TIMESTAMP)`,
        args: [cleanUid, targetCustomerId]
      });
    }

    await db.batch(stmts, 'write');
    return c.json({ success: true, action, tag_id: cleanUid, targetCustomerId });
  } catch (err: any) {
    return c.json({ success: false, error: 'Failed to rebind card', details: err?.message }, 500);
  }
});

/**
 * Assign NFC Card (/api/nfc/assign)
 */
khataRouter.post('/nfc/assign', requireManagerAuth, async (c) => {
  const db = getRequestDb(c);
  try {
    const body = await c.req.json();
    const tagId = (body.tag_id || body.tagId || body.cardUid || '').trim().toUpperCase();
    const customerId = body.customer_id || body.customerId;
    const cardType = (body.card_type || body.cardType || 'PERSONAL').toUpperCase();
    const messId = body.mess_id || body.messId || null;
    const messIds: string[] = Array.isArray(body.mess_ids || body.messIds)
      ? (body.mess_ids || body.messIds)
      : (messId ? [messId] : []);
    const messName = (body.mess_name || '').trim();
    const memberIds: string[] = Array.isArray(body.member_ids) ? body.member_ids : [];

    if (!tagId) return c.json({ error: 'tag_id is required' }, 400);

    const statements: { sql: string; args: any[] }[] = [];

    if (cardType === 'MESS') {
      let finalMessId = messId;
      if (!finalMessId && messName) {
        finalMessId = `mess_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
        statements.push({
          sql: `INSERT INTO MessGroup (id, tenantId, group_name, createdAt) VALUES (?, 'tenant_askar_01', ?, CURRENT_TIMESTAMP)`,
          args: [finalMessId, messName]
        });
      }

      if (finalMessId && memberIds.length > 0) {
        for (const mId of memberIds) {
          const mmId = `mm_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
          statements.push({
            sql: `INSERT OR IGNORE INTO MessMember (id, tenantId, mess_id, customer_id, role, is_active, joined_at)
                  VALUES (?, 'tenant_askar_01', ?, ?, 'MEMBER', 1, CURRENT_TIMESTAMP)`,
            args: [mmId, finalMessId, mId]
          });
          statements.push({
            sql: `UPDATE Customer SET mess_id = COALESCE(mess_id, ?) WHERE id = ?`,
            args: [finalMessId, mId]
          });
        }
      }

      statements.push({
        sql: `INSERT INTO NfcCard (tag_id, card_type, customer_id, mess_id, createdAt)
              VALUES (?, 'MESS', NULL, ?, CURRENT_TIMESTAMP)
              ON CONFLICT(tag_id) DO UPDATE SET 
                card_type = 'MESS',
                customer_id = NULL,
                mess_id = excluded.mess_id`,
        args: [tagId, finalMessId]
      });

      await db.batch(statements, 'write');
      return c.json({ success: true, message: 'NFC card assigned to Mess Group', tag_id: tagId, card_type: 'MESS', mess_id: finalMessId });
    } else {
      if (!customerId) return c.json({ error: 'customer_id is required for personal card' }, 400);

      // Disassociate card from any other customer
      statements.push({
        sql: `UPDATE Customer SET nfcCardId = NULL, cardUid = NULL WHERE (UPPER(COALESCE(nfcCardId, '')) = ? OR REPLACE(UPPER(COALESCE(nfcCardId, '')), ':', '') = ?) AND id != ?`,
        args: [tagId, tagId.replace(/[:\-]/g, ''), customerId]
      });

      const primaryMessId = messIds.length > 0 ? messIds[0] : (messId || null);

      statements.push({
        sql: `UPDATE Customer SET nfcCardId = ?, cardUid = ?, mess_id = ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
        args: [tagId, tagId, primaryMessId, customerId]
      });

      // Synchronize multiple mess memberships (LWW soft-deactivation)
      if (body.mess_ids !== undefined || body.messIds !== undefined || body.mess_id !== undefined || body.messId !== undefined) {
        const assignMessMs = Date.now();
        statements.push({
          sql: `UPDATE MessMember SET is_active = 0, updated_at_ms = ? WHERE customer_id = ?`,
          args: [assignMessMs, customerId]
        });
        for (const mId of messIds) {
          const mmId = `mm_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
          statements.push({
            sql: `INSERT INTO MessMember (id, tenantId, mess_id, customer_id, role, is_active, joined_at, updated_at_ms)
                  VALUES (?, 'tenant_askar_01', ?, ?, 'MEMBER', 1, CURRENT_TIMESTAMP, ?)
                  ON CONFLICT(mess_id, customer_id) DO UPDATE SET is_active = 1, updated_at_ms = excluded.updated_at_ms`,
            args: [mmId, mId, customerId, assignMessMs]
          });
        }
      }

      statements.push({
        sql: `INSERT INTO NfcCard (tag_id, card_type, customer_id, mess_id, createdAt)
              VALUES (?, 'PERSONAL', ?, ?, CURRENT_TIMESTAMP)
              ON CONFLICT(tag_id) DO UPDATE SET 
                card_type = 'PERSONAL',
                customer_id = excluded.customer_id,
                mess_id = excluded.mess_id`,
        args: [tagId, customerId, primaryMessId]
      });

      await db.batch(statements, 'write');
      return c.json({ success: true, message: 'NFC card assigned successfully', tag_id: tagId, card_type: 'PERSONAL', customer_id: customerId });
    }
  } catch (err: any) {
    return c.json({ error: 'Failed to assign NFC card', details: err?.message }, 500);
  }
});

/**
 * Rebalance Mess Group: Split total camp debt equally across all member cards
 */
khataRouter.post('/mess/:id/rebalance', requirePosOrManagerAuth, async (c) => {
  const db = getRequestDb(c);
  const messId = String(c.req.param('id') || '');
  const tenantId = c.get('tenantId') || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01';
  const storeId = c.get('storeId') || c.env.DEFAULT_STORE_ID || 'store_askar_01';

  if (!messId) {
    return c.json({ error: 'Mess Group ID is required' }, 400);
  }

  try {
    const messDetails = await fetchMessGroupDetails(db, messId);
    if (!messDetails || !messDetails.members || messDetails.members.length === 0) {
      return c.json({ error: 'Mess group not found or has no members' }, 404);
    }

    const { totalBalance, members, group_name, id: resolvedMessId } = messDetails;
    if (totalBalance <= 0) {
      return c.json({ error: 'Camp balance is zero; no rebalance needed', totalBalance }, 400);
    }

    const splitAmount = parseFloat((totalBalance / members.length).toFixed(3));
    const remainder = parseFloat((totalBalance - (splitAmount * members.length)).toFixed(3));

    const statements: any[] = [];
    const now = getRegionalIsoString();
    const batchId = `rebal_${Date.now()}`;

    // For each member, delta = targetShare - currentBalance
    // Positive delta: member owes camp -> CHARGE
    // Negative delta: member overpaid camp -> PAYMENT/CREDIT
    for (let i = 0; i < members.length; i++) {
      const m = members[i];
      const targetShare = parseFloat((i === 0 ? splitAmount + remainder : splitAmount).toFixed(3));
      const delta = Number((targetShare - m.currentBalance).toFixed(3));
      if (Math.abs(delta) > 0.001) {
        const txId = `tx_${batchId}_${m.id}`;
        const ref = `Mess Equal Split Rebalance (${group_name})`;
        const txType = delta > 0 ? 'CHARGE' : 'PAYMENT';

        statements.push({
          sql: `INSERT INTO KhataLedger (
                  id, tenantId, storeId, customerId, amount, type, reference,
                  running_balance, syncStatus, timestamp, created_at, mess_id, subledger_type
                ) VALUES (
                  ?, ?, ?, ?, ?, ?, ?,
                  (SELECT ROUND(COALESCE(SUM(amount), 0) + ?, 3) FROM KhataLedger WHERE customerId = ?),
                  'SYNCED', ?, ?, ?, 'MESS_SHARE'
                )`,
          args: [txId, tenantId, storeId, m.id, delta, txType, ref, delta, m.id, now, now, resolvedMessId || messId]
        });

        statements.push({
          sql: `UPDATE Customer 
                SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?),
                    updatedAt = CURRENT_TIMESTAMP 
                WHERE id = ?`,
          args: [m.id, m.id]
        });
      }
    }

    if (statements.length > 0) {
      await db.batch(statements, 'write');
    }

    const updatedDetails = await fetchMessGroupDetails(db, messId);
    if (c.executionCtx?.waitUntil && Array.isArray(updatedDetails?.members)) {
      c.executionCtx.waitUntil(Promise.allSettled(updatedDetails.members.map((m: any) => dispatchEdgeCustomerNotification(db, c.env, {
        eventId: `REBAL_${batchId}_${m.id}`,
        customerId: String(m.id),
        customerName: String(m.name || ''),
        txType: 'MESS_MEMBERSHIP_CHANGE',
        channel: 'transactions_high',
        amount: splitAmount,
        newBalance: Number(m.currentBalance || m.balance || 0),
        titleEn: `Mess Account Rebalanced • BD ${splitAmount.toFixed(3)}`,
        bodyEn: `${group_name} split updated to BD ${splitAmount.toFixed(3)} per member.`,
        titleAr: `تعديل توزيع الميس • ${splitAmount.toFixed(3)} د.ب`,
        bodyAr: `${group_name}: حصتك المحدثة ${splitAmount.toFixed(3)} د.ب.`
      }))));
    }
    return c.json({
      success: true,
      message: `Camp debt successfully split equally across all ${members.length} cards (BD ${splitAmount.toFixed(3)} each)`,
      messGroup: updatedDetails
    });
  } catch (err: any) {
    return c.json({ error: 'Failed to split balance equally across cards', details: err?.message }, 500);
  }
});

/**
 * Handle Mid-Month Mess Member Departure & Debt Reallocation
 */
const handleEdgeMessMemberDeparture = async (c: any) => {
  const db = getRequestDb(c);
  const messId = String(c.req.param('id') || '');
  const memberId = String(c.req.param('memberId') || '');
  const tenantId = c.get('tenantId') || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01';

  const body = await c.req.json().catch(() => ({}));
  const strategy = body.strategy || 'ABSORB_BY_ROOMMATES'; // 'ABSORB_BY_ROOMMATES' | 'CONVERT_TO_PERSONAL' | 'SETTLE_ON_DEPARTURE'
  const settleMethod = body.settleMethod || 'CASH';

  if (!messId || !memberId) {
    return c.json({ error: 'Mess ID and Member ID are required' }, 400);
  }

  try {
    const messGroup = await fetchMessGroupDetails(db, messId);
    if (!messGroup) {
      return c.json({ error: 'Mess group not found' }, 404);
    }

    const custRes = await db.execute({
      sql: `SELECT id, name, phone, cpr, balance FROM Customer WHERE id = ?`,
      args: [memberId]
    });
    const departingCust: any = custRes.rows?.[0];
    if (!departingCust) {
      return c.json({ error: 'Departing customer not found' }, 404);
    }

    const shareRes = await db.execute({
      sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) as messShare
            FROM KhataLedger
            WHERE customerId = ? AND mess_id = ?`,
      args: [memberId, messId]
    });
    const rawShare = Number((shareRes.rows?.[0] as any)?.messShare || 0);
    const unpaidShare = Math.max(0, Number(rawShare.toFixed(3)));

    const remRes = await db.execute({
      sql: `SELECT DISTINCT c.id, c.name, c.phone, c.cpr
            FROM Customer c
            JOIN MessMember mm ON c.id = mm.customer_id
            WHERE mm.mess_id = ? AND mm.is_active = 1 AND c.id != ?`,
      args: [messId, memberId]
    });
    const remainingMembers = remRes.rows || [];

    const nowIso = new Date().toISOString();
    const statements: any[] = [];
    let allocations: { member: any; amount: number }[] = [];

    if (strategy === 'ABSORB_BY_ROOMMATES') {
      if (unpaidShare > 0) {
        if (remainingMembers.length === 0) {
          return c.json({
            error: 'Cannot absorb debt by roommates: No other active members remain in this mess group. Choose Settle on Departure or Convert to Personal Tab.',
            unpaidShare
          }, 400);
        }

        const totalFils = Math.round(unpaidShare * 1000);
        const baseFils = Math.floor(totalFils / remainingMembers.length);
        const remainderFils = totalFils % remainingMembers.length;

        allocations = remainingMembers.map((m: any, idx: number) => {
          const memberFils = baseFils + (idx < remainderFils ? 1 : 0);
          return {
            member: m,
            amount: Number((memberFils / 1000).toFixed(3))
          };
        });

        const offsetTxId = `dep_off_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const offsetRef = `Mess Departure Clearance: Absorbed by ${remainingMembers.length} roommates (${messGroup.group_name})`;
        statements.push({
          sql: `INSERT INTO KhataLedger (
            id, tenantId, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, mess_id, subledger_type
          ) VALUES (?, ?, ?, ?, 'MESS_DEPARTURE_OFFSET', ?, 
            (SELECT ROUND(COALESCE(SUM(amount), 0) - ?, 3) FROM KhataLedger WHERE customerId = ?), 
            'SYNCED', ?, ?, ?, 'MESS_SHARE')`,
          args: [offsetTxId, tenantId, memberId, -unpaidShare, offsetRef, unpaidShare, memberId, nowIso, nowIso, messId]
        });

        for (const alloc of allocations) {
          const allocTxId = `dep_abs_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          const allocRef = `Roommate Departure Share: Absorbed 1/${remainingMembers.length} of ${departingCust.name} (${alloc.amount.toFixed(3)} BD) from ${messGroup.group_name}`;
          statements.push({
            sql: `INSERT INTO KhataLedger (
              id, tenantId, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, mess_id, subledger_type
            ) VALUES (?, ?, ?, ?, 'MESS_REALLOCATION', ?, 
              (SELECT ROUND(COALESCE(SUM(amount), 0) + ?, 3) FROM KhataLedger WHERE customerId = ?), 
              'SYNCED', ?, ?, ?, 'MESS_SHARE')`,
            args: [allocTxId, tenantId, alloc.member.id, alloc.amount, allocRef, alloc.amount, alloc.member.id, nowIso, nowIso, messId]
          });
        }
      }
    } else if (strategy === 'CONVERT_TO_PERSONAL') {
      if (unpaidShare > 0) {
        const offsetTxId = `dep_off_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const offsetRef = `Mess Departure: Transferred to Personal Tab (${messGroup.group_name})`;
        statements.push({
          sql: `INSERT INTO KhataLedger (
            id, tenantId, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, mess_id, subledger_type
          ) VALUES (?, ?, ?, ?, 'MESS_DEPARTURE_OFFSET', ?, 
            (SELECT ROUND(COALESCE(SUM(amount), 0) - ?, 3) FROM KhataLedger WHERE customerId = ?), 
            'SYNCED', ?, ?, ?, 'MESS_SHARE')`,
          args: [offsetTxId, tenantId, memberId, -unpaidShare, offsetRef, unpaidShare, memberId, nowIso, nowIso, messId]
        });

        const persTxId = `dep_per_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const persRef = `Transferred Mess Debt from ${messGroup.group_name} on Departure`;
        statements.push({
          sql: `INSERT INTO KhataLedger (
            id, tenantId, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, mess_id, subledger_type
          ) VALUES (?, ?, ?, ?, 'ADJUSTMENT', ?, 
            (SELECT ROUND(COALESCE(SUM(amount), 0) + ?, 3) FROM KhataLedger WHERE customerId = ?), 
            'SYNCED', ?, ?, NULL, 'PERSONAL')`,
          args: [persTxId, tenantId, memberId, unpaidShare, persRef, unpaidShare, memberId, nowIso, nowIso]
        });
      }
    } else if (strategy === 'SETTLE_ON_DEPARTURE') {
      if (unpaidShare > 0) {
        const payTxId = `dep_pay_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const payRef = `Mess Departure Settlement (${settleMethod}): ${messGroup.group_name}`;
        statements.push({
          sql: `INSERT INTO KhataLedger (
            id, tenantId, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, mess_id, subledger_type
          ) VALUES (?, ?, ?, ?, 'PAYMENT', ?, 
            (SELECT ROUND(COALESCE(SUM(amount), 0) - ?, 3) FROM KhataLedger WHERE customerId = ?), 
            'SYNCED', ?, ?, ?, 'MESS_SHARE')`,
          args: [payTxId, tenantId, memberId, -unpaidShare, payRef, unpaidShare, memberId, nowIso, nowIso, messId]
        });
      }
    }

    const edgeDepartMs = Date.now();
    statements.push({
      sql: `UPDATE MessMember SET is_active = 0, updated_at_ms = ? WHERE mess_id = ? AND customer_id = ?`,
      args: [edgeDepartMs, messId, memberId]
    });

    statements.push({
      sql: `UPDATE Customer 
            SET mess_id = (SELECT mess_id FROM MessMember WHERE customer_id = ? AND is_active = 1 LIMIT 1),
                updatedAt = datetime('now')
            WHERE id = ? AND mess_id = ?`,
      args: [memberId, memberId, messId]
    });

    statements.push({
      sql: `UPDATE Customer 
            SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?),
                updatedAt = datetime('now')
            WHERE id = ?`,
      args: [memberId, memberId]
    });

    for (const alloc of allocations) {
      statements.push({
        sql: `UPDATE Customer 
              SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?),
                  updatedAt = datetime('now')
              WHERE id = ?`,
        args: [alloc.member.id, alloc.member.id]
      });
    }

    if (statements.length > 0) {
      await db.batch(statements, 'write');
    }

    const updatedMessGroup = await fetchMessGroupDetails(db, messId);

    return c.json({
      success: true,
      strategy,
      departingMember: {
        id: departingCust.id,
        name: departingCust.name,
        clearedMessShare: unpaidShare
      },
      remainingMembersCount: remainingMembers.length,
      allocations: allocations.map(a => ({
        customerId: a.member.id,
        name: a.member.name,
        absorbedAmount: a.amount
      })),
      messGroup: updatedMessGroup,
      message: strategy === 'ABSORB_BY_ROOMMATES'
        ? `✅ ${departingCust.name} departed ${messGroup.group_name}. Unpaid share of BD ${unpaidShare.toFixed(3)} absorbed equally across ${remainingMembers.length} active roommates.`
        : (strategy === 'CONVERT_TO_PERSONAL'
          ? `✅ ${departingCust.name} departed ${messGroup.group_name}. Unpaid share of BD ${unpaidShare.toFixed(3)} converted to personal tab.`
          : `✅ ${departingCust.name} departed ${messGroup.group_name} after settling BD ${unpaidShare.toFixed(3)} in full.`)
    });
  } catch (err: any) {
    return c.json({ error: 'Failed to process member departure', details: err?.message }, 500);
  }
};

khataRouter.post('/mess/:id/members/:memberId/depart', requirePosOrManagerAuth, handleEdgeMessMemberDeparture);
khataRouter.post('/mess-groups/:id/members/:memberId/depart', requirePosOrManagerAuth, handleEdgeMessMemberDeparture);
khataRouter.post('/nfc/mess-groups/:id/members/:memberId/depart', requirePosOrManagerAuth, handleEdgeMessMemberDeparture);

const BENEFIT_PAY_CONFIG = {
  mobile: '+973 33843855',
  accountName: 'layali sbi',
  iban: 'BH77SBIN02740045310001',
  storeNameAr: 'أسواق عسكر',
  storeNameEn: 'Askar Supermarket',
  pwaBaseUrl: 'https://askar-khata-pwa.vercel.app'
};

function normalizeBahrainWhatsAppPhone(rawPhone: string | null | undefined): string | null {
  if (!rawPhone) return null;
  let cleaned = String(rawPhone).replace(/[^\d]/g, '');
  if (!cleaned) return null;
  if (cleaned.startsWith('00973')) cleaned = cleaned.slice(2);
  if (cleaned.startsWith('973')) return cleaned;
  if (cleaned.length === 8) return `973${cleaned}`;
  return cleaned;
}

function buildFawriPlusReminderMessage(customerName: string, balanceBhd: number, statementUrl: string): string {
  const formattedBalance = balanceBhd.toFixed(3);
  return (
    `مرحباً ${customerName}، تحية طيبة من ${BENEFIT_PAY_CONFIG.storeNameAr} 🛒\n` +
    `نود تذكيركم بأن رصيد حسابكم الآجل الحالي هو: ${formattedBalance} د.ب.\n\n` +
    `يرجى التكرم بالسداد عبر تطبيق بنفت بي (BenefitPay Fawri+):\n` +
    `📱 رقم الهاتف: ${BENEFIT_PAY_CONFIG.mobile} (${BENEFIT_PAY_CONFIG.accountName})\n` +
    `🏦 الآيبان (IBAN): ${BENEFIT_PAY_CONFIG.iban}\n` +
    `🔗 كشف الحساب المباشر:\n${statementUrl}\n\n` +
    `شاكرين لكم حسن تعاونكم الدائم 🙏\n` +
    `-----------------------------------------\n` +
    `Dear ${customerName}, greetings from ${BENEFIT_PAY_CONFIG.storeNameEn}.\n` +
    `Your outstanding grocery balance is: BD ${formattedBalance}.\n\n` +
    `Please settle via BenefitPay Fawri+:\n` +
    `Mobile: ${BENEFIT_PAY_CONFIG.mobile} (${BENEFIT_PAY_CONFIG.accountName})\n` +
    `IBAN: ${BENEFIT_PAY_CONFIG.iban}\n` +
    `Live Statement:\n${statementUrl}\n\n` +
    `Thank you for your valued patronage!`
  );
}

/**
 * Autonomous Payday Debt Recovery Engine (BenefitPay Fawri+ Batch Broadcaster)
 */
khataRouter.get('/payday-batch', requireManagerAuth, async (c) => {
  const db = getRequestDb(c);
  const minBalance = parseFloat(c.req.query('minBalance') || '0.001');

  try {
    const res = await db.execute({
      sql: `SELECT id, name, phone, cpr, balance, credit_limit, updatedAt
            FROM Customer
            WHERE balance >= ?
            ORDER BY balance DESC`,
      args: [minBalance]
    });

    let totalOutstanding = 0;
    const debtors = res.rows.map((row: any) => {
      const balanceNum = Number(row.balance || 0);
      totalOutstanding += balanceNum;
      const normalizedPhone = normalizeBahrainWhatsAppPhone(row.phone);
      const statementUrl = `${BENEFIT_PAY_CONFIG.pwaBaseUrl}/customer?id=${encodeURIComponent(row.id)}`;
      const message = buildFawriPlusReminderMessage(row.name || 'Customer', balanceNum, statementUrl);
      const whatsappUrl = normalizedPhone
        ? `https://wa.me/${normalizedPhone}?text=${encodeURIComponent(message)}`
        : null;

      return {
        id: row.id,
        name: row.name || 'Unnamed Account',
        phone: row.phone || null,
        normalizedPhone,
        cpr: row.cpr || null,
        balance: balanceNum,
        balanceFormatted: `${balanceNum.toFixed(3)} BHD`,
        creditLimit: Number(row.credit_limit || 0),
        statementUrl,
        message,
        whatsappUrl,
        canSendWhatsApp: Boolean(normalizedPhone),
        updatedAt: row.updatedAt || null
      };
    });

    return c.json({
      success: true,
      generatedAt: new Date().toISOString(),
      paydayPeriod: new Intl.DateTimeFormat('en-BH', { month: 'long', year: 'numeric' }).format(new Date()),
      totalDebtors: debtors.length,
      totalOutstandingBhd: Number(totalOutstanding.toFixed(3)),
      totalOutstandingFormatted: `${totalOutstanding.toFixed(3)} BHD`,
      benefitPayCoordinates: BENEFIT_PAY_CONFIG,
      debtors
    });
  } catch (err: any) {
    return c.json({ error: 'Failed to generate payday recovery batch', details: err?.message }, 500);
  }
});

// =========================================================================
// 🟢 1-TAP CUSTOMER AT COUNTER DURABLE QUEUE (Global Cellular 4G/5G + Wi-Fi)
// Multi-customer safe queue backed by Turso CounterBeaconQueue
// =========================================================================

// POST: Customer taps "I AM AT THE COUNTER" in PWA
async function handlePresentAtCounter(c: any) {
  let body: any = {};
  try { body = await c.req.json(); } catch { }
  const rawCustId = body.customerId || body.customer_id || body.id || c.req.query('customerId') || '';
  const terminalId = body.terminalId || body.terminal_id || c.req.query('terminalId') || 'T1';

  if (!rawCustId) {
    return c.json({ success: false, error: 'customerId is required' }, 400);
  }

  const cleanId = String(rawCustId).trim();
  const db = getRequestDb(c);
  const tenantId = c.get('tenantId') || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01';
  const storeId = c.get('storeId') || c.env.DEFAULT_STORE_ID || 'store_askar_01';

  try {
    const custRes = await db.execute({
      sql: `SELECT c.id, c.name, c.phone, c.cpr, c.balance, c.credit_limit, c.mess_id,
                   c.is_active, COALESCE(c.is_frozen, 0) as is_frozen, mg.group_name
            FROM Customer c
            LEFT JOIN MessGroup mg ON c.mess_id = mg.id
            WHERE c.id = ? OR c.access_token = ? OR c.phone = ? OR c.cpr = ?
            LIMIT 1`,
      args: [cleanId, cleanId, cleanId, cleanId]
    });

    if (!custRes.rows || custRes.rows.length === 0) {
      return c.json({ success: false, error: 'Customer not found' }, 404);
    }

    const row: any = custRes.rows[0];
    const isFrozen = row.is_frozen === 1 || Number(row.is_frozen) === 1 || row.is_active === 0;
    const customer = {
      id: row.id,
      name: row.name,
      phone: row.phone || null,
      balance: Number(row.balance || 0),
      currentBalance: Number(row.balance || 0),
      personalBalance: Number(row.balance || 0),
      creditLimit: Number(row.credit_limit || 0),
      mess_id: row.mess_id || null,
      group_name: row.group_name || null,
      isFrozen,
      is_frozen: isFrozen ? 1 : 0,
      is_active: isFrozen ? 0 : 1
    };

    const record = await enqueueCounterBeaconEdge(db, {
      tenantId,
      storeId,
      customer,
      terminalId
    });

    // Push immediately to Lenovo / POS via Durable Object stream (0-150ms delivery vs 2.5s poll wait)
    if (c.executionCtx && typeof c.executionCtx.waitUntil === 'function') {
      c.executionCtx.waitUntil(emitStoreCounterBeacon(c.env, storeId, record));
    } else {
      emitStoreCounterBeacon(c.env, storeId, record).catch(() => {});
    }

    return c.json({
      success: true,
      beaconId: record.id,
      status: record.status,
      message: `${customer.name} announced at counter`,
      customer,
      terminalId: record.terminalId,
      timestamp: record.timestamp,
      expiresAtMs: record.expiresAtMs
    });
  } catch (err: any) {
    return c.json({ success: false, error: 'Beacon dispatch failed', details: err?.message }, 500);
  }
}

// GET: Legacy single-beacon endpoint backed directly by Turso CounterBeaconQueue
async function handleGetLatestCounterBeacon(c: any) {
  const db = getRequestDb(c);
  try {
    const queue = await listPendingCounterQueueEdge(db, Date.now());
    const pending = queue.find((q) => q.status === 'PENDING') || null;
    if (pending) {
      return c.json({
        success: true,
        beacon: {
          id: pending.id,
          customer: pending.customer,
          terminalId: pending.terminalId,
          timestamp: pending.timestamp,
          status: pending.status
        }
      });
    }
    return c.json({ success: true, beacon: null });
  } catch (err: any) {
    return c.json({ success: false, beacon: null, error: err?.message });
  }
}

// POST: Legacy single-beacon ACK endpoint
async function handleAckCounterBeacon(c: any) {
  const db = getRequestDb(c);
  const storeId = c.get('storeId') || c.env.DEFAULT_STORE_ID || 'store_askar_01';
  const body = await c.req.json().catch(() => ({}));
  const targetId = String(body.id || 'active_beacon');
  const terminalId = String(body.terminalId || 'T1');
  try {
    const res = await updateCounterBeaconStateEdge(db, {
      id: targetId,
      status: 'DELIVERED',
      terminalId
    });
    if (res.customerId) {
      const pushTask = emitCustomerRealtimeUpdate(c.env, {
        type: 'BEACON_STATUS',
        customerId: res.customerId,
        storeId,
        beaconId: res.id,
        beaconStatus: 'DELIVERED',
        terminalId
      });
      if (c.executionCtx?.waitUntil) c.executionCtx.waitUntil(pushTask);
      else pushTask.catch(() => {});
    }
    return c.json({ success: true, acknowledged: true, ...res, timestamp: Date.now() });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message }, 500);
  }
}

// GET: Multi-item queue for Lenovo Cloud-to-LAN Bridge & POS Fallback
async function handleListCounterQueueEdge(c: any) {
  const db = getRequestDb(c);
  try {
    const queue = await listPendingCounterQueueEdge(db, Date.now());
    return c.json({
      success: true,
      serverNowMs: Date.now(),
      queue
    });
  } catch (err: any) {
    return c.json({ success: false, queue: [], error: err?.message }, 500);
  }
}

// GET: Real-time Store Counter Push Stream for Lenovo Cloud-to-LAN Bridge
async function handleStoreCounterStreamEdge(c: any) {
  if (!c.env?.CUSTOMER_STREAM_HUB) {
    return c.json({ success: false, error: 'Store stream hub unavailable' }, 503);
  }
  const storeId = (c.get('storeId') as string) || c.env.DEFAULT_STORE_ID || 'store_askar_01';
  const doId = c.env.CUSTOMER_STREAM_HUB.idFromName(getStoreCounterStreamKey(storeId));
  const stub = c.env.CUSTOMER_STREAM_HUB.get(doId);
  const isWs = (c.req.header('upgrade') || '').toLowerCase() === 'websocket';
  const targetPath = isWs ? 'https://stream-hub/ws' : 'https://stream-hub/sse';
  const headers = new Headers(c.req.raw.headers);
  headers.set('x-stream-auth', '1');
  return stub.fetch(new Request(targetPath, { method: c.req.method, headers }));
}

// POST: Transition counter arrival status (DELIVERED -> LINKED / DISMISSED)
async function handleUpdateCounterQueueStateEdge(c: any) {
  const db = getRequestDb(c);
  const storeId = c.get('storeId') || c.env.DEFAULT_STORE_ID || 'store_askar_01';
  try {
    const id = c.req.param('id') || '';
    const body = await c.req.json().catch(() => ({}));
    const rawStatus = String(body.status || 'DELIVERED').toUpperCase();
    const status = (rawStatus === 'LINKED' || rawStatus === 'DISMISSED') ? rawStatus : 'DELIVERED';
    const terminalId = String(body.terminalId || 'T1');
    const result = await updateCounterBeaconStateEdge(db, { id, status, terminalId });
    if (result.customerId) {
      const pushTask = emitCustomerRealtimeUpdate(c.env, {
        type: 'BEACON_STATUS',
        customerId: result.customerId,
        storeId,
        beaconId: result.id,
        beaconStatus: status,
        terminalId
      });
      if (c.executionCtx?.waitUntil) c.executionCtx.waitUntil(pushTask);
      else pushTask.catch(() => {});
    }
    return c.json({ success: true, ...result, timestamp: Date.now() });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message }, 500);
  }
}

// GET: Customer PWA confirmation status for their tapped beacon
async function handleGetCounterBeaconStatusEdge(c: any) {
  const db = getRequestDb(c);
  try {
    const id = String(c.req.param('id') || '').trim();
    const res = await db.execute({
      sql: `SELECT id, status, terminal_id, created_at_ms, expires_at_ms, acked_by, acked_at_ms
            FROM CounterBeaconQueue WHERE id = ? LIMIT 1`,
      args: [id]
    });
    const row: any = res.rows?.[0];
    if (!row) {
      return c.json({ success: false, found: false, status: 'NOT_FOUND' }, 404);
    }
    const now = Date.now();
    const expired = Number(row.expires_at_ms || 0) <= now && row.status === 'PENDING';
    return c.json({
      success: true,
      found: true,
      id: String(row.id),
      status: expired ? 'EXPIRED' : String(row.status),
      terminalId: String(row.terminal_id || 'T1'),
      ackedBy: row.acked_by ? String(row.acked_by) : null,
      ackedAtMs: Number(row.acked_at_ms || 0),
      createdAtMs: Number(row.created_at_ms || 0),
      expiresAtMs: Number(row.expires_at_ms || 0)
    });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message }, 500);
  }
}

khataRouter.post('/present-at-counter', handlePresentAtCounter);
khataRouter.post('/khata/present-at-counter', handlePresentAtCounter);
khataRouter.post('/api/khata/present-at-counter', handlePresentAtCounter);

khataRouter.get('/present-at-counter/latest', handleGetLatestCounterBeacon);
khataRouter.get('/khata/present-at-counter/latest', handleGetLatestCounterBeacon);
khataRouter.get('/api/khata/present-at-counter/latest', handleGetLatestCounterBeacon);

khataRouter.post('/present-at-counter/ack', handleAckCounterBeacon);
khataRouter.post('/khata/present-at-counter/ack', handleAckCounterBeacon);
khataRouter.post('/api/khata/present-at-counter/ack', handleAckCounterBeacon);

khataRouter.get('/present-at-counter/status/:id', handleGetCounterBeaconStatusEdge);
khataRouter.get('/khata/present-at-counter/status/:id', handleGetCounterBeaconStatusEdge);

khataRouter.get('/counter-queue/pending', requirePosOrManagerAuth, handleListCounterQueueEdge);
khataRouter.get('/khata/counter-queue/pending', requirePosOrManagerAuth, handleListCounterQueueEdge);

khataRouter.post('/counter-queue/:id/state', requirePosOrManagerAuth, handleUpdateCounterQueueStateEdge);
khataRouter.post('/khata/counter-queue/:id/state', requirePosOrManagerAuth, handleUpdateCounterQueueStateEdge);

/**
 * Manager Balance Adjustment & Khata Reconciliation (Edge Master)
 */
const handleAdjustCustomerBalanceEdge = async (c: any) => {
  const isAuth = await isManagerAuthorizedEdge(c);
  if (!isAuth) {
    return c.json({ error: 'Manager authorization required. Access Denied.' }, 403);
  }

  const db = getRequestDb(c);
  const id = c.req.param('id');
  const cleanId = String(id || '').trim();

  let body: any = {};
  try { body = await c.req.json(); } catch { }
  const reason = String(body.reason || 'Manager Balance Adjustment').trim();
  const note = String(body.note || body.notes || reason).trim();
  const mode = body.mode || (body.newBalance !== undefined ? 'SET_BALANCE' : 'DELTA');

  try {
    const custRes = await db.execute({
      sql: `SELECT id, name, balance, tenantId FROM Customer WHERE id = ? LIMIT 1`,
      args: [cleanId]
    });

    if (!custRes.rows || custRes.rows.length === 0) {
      return c.json({ error: `Customer #${cleanId} not found` }, 404);
    }

    const customer = custRes.rows[0];
    const currentBal = Number(customer.balance || 0);

    let targetBal: number;
    let deltaBal: number;

    if (mode === 'SET_BALANCE' || body.newBalance !== undefined || body.targetBalance !== undefined) {
      const parsed = parseFloat(body.newBalance !== undefined ? body.newBalance : body.targetBalance);
      if (isNaN(parsed)) {
        return c.json({ error: 'Invalid target balance supplied' }, 400);
      }
      targetBal = Number(parsed.toFixed(3));
      deltaBal = Number((targetBal - currentBal).toFixed(3));
    } else {
      const parsedDelta = parseFloat(body.delta);
      if (isNaN(parsedDelta) || parsedDelta === 0) {
        return c.json({ error: 'Invalid delta supplied' }, 400);
      }
      deltaBal = Number(parsedDelta.toFixed(3));
      targetBal = Number((currentBal + deltaBal).toFixed(3));
    }

    if (deltaBal === 0) {
      return c.json({
        success: true,
        message: 'Balance unchanged (delta = 0)',
        customerId: customer.id,
        balance: currentBal,
        delta: 0
      });
    }

    const adjId = `tx_adj_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const statements: { sql: string; args: any[] }[] = [];

    statements.push({
      sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, running_balance, timestamp, created_at, tenantId, syncStatus, subledger_type, notes)
            VALUES (?, ?, ?, 'BALANCE_ADJUSTMENT', 'ADJ-MANUAL', ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, ?, 'SYNCED', 'PERSONAL', ?)`,
      args: [adjId, customer.id, deltaBal, targetBal, customer.tenantId || 'tenant_askar_01', note]
    });

    statements.push({
      sql: `UPDATE Customer SET balance = ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
      args: [targetBal, customer.id]
    });

    await db.batch(statements, 'write');

    if (c.executionCtx?.waitUntil) {
      const signed = `${deltaBal >= 0 ? '+' : '-'}${Math.abs(deltaBal).toFixed(3)}`;
      c.executionCtx.waitUntil(dispatchEdgeCustomerNotification(db, c.env, {
        eventId: adjId,
        customerId: String(customer.id),
        customerName: String(customer.name || ''),
        txType: 'BALANCE_ADJUSTMENT',
        channel: 'transactions_high',
        amount: deltaBal,
        newBalance: targetBal,
        reference: note,
        titleEn: `Balance Adjusted • ${signed} BD`,
        bodyEn: `${note}. New balance: BD ${targetBal.toFixed(3)}.`,
        titleAr: `تعديل الرصيد • ${signed} د.ب`,
        bodyAr: `${note}. الرصيد الجديد: ${targetBal.toFixed(3)} د.ب.`
      }));
    }

    return c.json({
      success: true,
      message: `Balance for ${customer.name} adjusted from ${currentBal.toFixed(3)} to ${targetBal.toFixed(3)} BHD.`,
      customerId: customer.id,
      customerName: customer.name,
      oldBalance: currentBal,
      newBalance: targetBal,
      balance: targetBal,
      delta: deltaBal,
      ledgerId: adjId
    });
  } catch (err: any) {
    return c.json({ error: 'Failed to adjust customer balance', details: err?.message }, 500);
  }
};

/**
 * Void Khata Ledger Entry (Edge Master)
 */
const handleVoidLedgerEntryEdge = async (c: any) => {
  const isAuth = await isManagerAuthorizedEdge(c);
  if (!isAuth) {
    return c.json({ error: 'Manager authorization required. Access Denied.' }, 403);
  }

  const db = getRequestDb(c);
  const id = c.req.param('id');
  const cleanId = String(id || '').trim();

  let body: any = {};
  try { body = await c.req.json(); } catch { }
  const reason = String(body.reason || 'Manager Voided Ledger Entry').trim();

  try {
    const entryRes = await db.execute({
      sql: `SELECT * FROM KhataLedger WHERE id = ? LIMIT 1`,
      args: [cleanId]
    });

    if (!entryRes.rows || entryRes.rows.length === 0) {
      return c.json({ error: `Ledger entry #${cleanId} not found` }, 404);
    }

    const entry = entryRes.rows[0];

    if (entry.type === 'VOIDED' || entry.type === 'VOID_REVERSAL') {
      return c.json({
        success: true,
        alreadyVoided: true,
        message: `Ledger entry #${entry.id} is already voided.`,
        ledgerId: entry.id
      });
    }

    const rawAmt = Number(entry.amount || 0);
    const reversalDelta = Number((-rawAmt).toFixed(3));
    const customerId = String(entry.customerId || '');

    const statements: { sql: string; args: any[] }[] = [];

    statements.push({
      sql: `UPDATE KhataLedger SET reference = CASE WHEN reference LIKE 'VOIDED-%' THEN reference ELSE 'VOIDED-' || reference END, syncStatus = 'SYNCED' WHERE id = ?`,
      args: [entry.id]
    });

    const revId = `tx_rev_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    statements.push({
      sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, running_balance, timestamp, created_at, tenantId, syncStatus, subledger_type, mess_id, notes)
            VALUES (?, ?, ?, 'VOID_REVERSAL', ?, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, ?, 'SYNCED', ?, ?, ?)`,
      args: [
        revId,
        customerId,
        reversalDelta,
        `REV-${String(entry.id || '').slice(-8)}`,
        entry.tenantId || 'tenant_askar_01',
        entry.subledger_type || (entry.mess_id ? 'MESS_SHARE' : 'PERSONAL'),
        entry.mess_id || null,
        `Reversal for voided ledger entry ${entry.id}: ${reason}`
      ]
    });

    if (customerId) {
      statements.push({
        sql: `UPDATE Customer SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?), updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
        args: [customerId, customerId]
      });
    }

    await db.batch(statements, 'write');

    if (customerId && c.executionCtx?.waitUntil) {
      const absAmt = Math.abs(reversalDelta).toFixed(3);
      c.executionCtx.waitUntil(dispatchEdgeCustomerNotification(db, c.env, {
        eventId: `VOID_${revId}`,
        customerId,
        txType: 'VOID_REVERSAL',
        channel: 'payments_high',
        amount: Math.abs(reversalDelta),
        reference: String(entry.id),
        titleEn: `Transaction Cancelled • BD ${absAmt}`,
        bodyEn: `Ledger entry #${entry.reference || entry.id} voided (${reason}).`,
        titleAr: `إلغاء معاملة • ${absAmt} د.ب`,
        bodyAr: `تم إلغاء القيد #${entry.reference || entry.id}.`
      }));
    }

    emitEdgeSiem(c, {
      eventType: 'LEDGER_ENTRY_VOIDED',
      severity: 'HIGH',
      actor: 'manager',
      summary: `Voided ledger #${entry.id} for customer ${customerId} (delta ${reversalDelta.toFixed(3)} BHD)`,
      details: { customerId, ledgerId: entry.id, reversalDelta, reason }
    });

    return c.json({
      success: true,
      message: `Ledger entry #${entry.id} voided successfully. Balance adjusted by ${reversalDelta.toFixed(3)} BHD.`,
      ledgerId: entry.id,
      reversalId: revId,
      customerId,
      reversalDelta
    });
  } catch (err: any) {
    return c.json({ error: 'Failed to void ledger entry', details: err?.message }, 500);
  }
};

khataRouter.post('/customers/:id/adjust-balance', handleAdjustCustomerBalanceEdge);
khataRouter.post('/:id/adjust-balance', handleAdjustCustomerBalanceEdge);
khataRouter.post('/api/customers/:id/adjust-balance', handleAdjustCustomerBalanceEdge);
khataRouter.post('/khata/:id/adjust-balance', handleAdjustCustomerBalanceEdge);
khataRouter.post('/ledger/:id/void', handleVoidLedgerEntryEdge);
khataRouter.post('/khata/ledger/:id/void', handleVoidLedgerEntryEdge);
khataRouter.post('/api/khata/ledger/:id/void', handleVoidLedgerEntryEdge);
khataRouter.post('/api/ledger/:id/void', handleVoidLedgerEntryEdge);



