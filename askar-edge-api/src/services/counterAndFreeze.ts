/**
 * Shared Edge Counter-Arrival Queue (CounterBeaconQueue) & Bidirectional Card Freeze Helpers.
 * Keeps Edge/Turso durable, multi-customer safe (no single-row overwrite), and LWW-ordered.
 */

const ensuredClients = new WeakSet<object>();

function isSchemaMissingError(err: any): boolean {
  const msg = String(err?.message || err || '');
  return /no such table|no such column/i.test(msg);
}

/**
 * Avoids 6-10 cold-isolate DDL round-trips on the hot path; initializes schema lazily
 * only when a table or column does not yet exist on this tenant database.
 */
async function runWithSchemaEnsure<T>(db: any, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!isSchemaMissingError(err)) throw err;
    await ensureCounterAndFreezeTablesEdge(db);
    return await fn();
  }
}

export async function ensureCounterAndFreezeTablesEdge(db: any): Promise<void> {
  if (!db || ensuredClients.has(db)) return;
  try {
    await db.execute(`CREATE TABLE IF NOT EXISTS CounterBeaconQueue (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL DEFAULT 'tenant_askar_01',
      store_id TEXT NOT NULL DEFAULT 'store_askar_01',
      customer_id TEXT NOT NULL,
      terminal_id TEXT NOT NULL DEFAULT 'T1',
      customer_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',
      created_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      acked_by TEXT,
      acked_at_ms INTEGER NOT NULL DEFAULT 0
    )`);
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_counter_beacon_queue_status_exp ON CounterBeaconQueue(status, expires_at_ms DESC, created_at_ms DESC)`).catch(() => {});
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_counter_beacon_queue_cust ON CounterBeaconQueue(customer_id, created_at_ms DESC)`).catch(() => {});

    await db.execute(`CREATE TABLE IF NOT EXISTS CounterBeaconRelay (
      id TEXT PRIMARY KEY,
      customer_id TEXT,
      terminal_id TEXT,
      customer_json TEXT,
      timestamp INTEGER,
      acknowledged_at INTEGER DEFAULT 0
    )`);

    await db.execute(`CREATE TABLE IF NOT EXISTS CustomerSecurityAuditLog (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL,
      action TEXT NOT NULL,
      actor TEXT NOT NULL,
      channel TEXT NOT NULL,
      reason TEXT,
      metadata_json TEXT,
      created_at TEXT NOT NULL
    )`);

    const colsRes = await db.execute(`PRAGMA table_info(Customer)`).catch(() => ({ rows: [] }));
    const existingCols = new Set((colsRes.rows || []).map((r: any) => String(r.name)));
    const alterCols: [string, string][] = [
      ['is_frozen', 'INTEGER NOT NULL DEFAULT 0'],
      ['freeze_reason', 'TEXT'],
      ['frozen_at', 'TEXT'],
      ['freeze_updated_ms', 'INTEGER NOT NULL DEFAULT 0']
    ];
    for (const [col, def] of alterCols) {
      if (!existingCols.has(col)) {
        await db.execute(`ALTER TABLE Customer ADD COLUMN ${col} ${def}`).catch(() => {});
      }
    }

    ensuredClients.add(db);
  } catch (e: any) {
    console.warn('Counter/Freeze schema ensure notice:', e?.message);
  }
}

export interface CounterBeaconRecord {
  id: string;
  customerId: string;
  terminalId: string;
  customer: any;
  status: string;
  timestamp: number;
  expiresAtMs: number;
  ackedBy?: string | null;
  ackedAtMs?: number;
}

export async function enqueueCounterBeaconEdge(
  db: any,
  params: {
    tenantId?: string;
    storeId?: string;
    customer: any;
    terminalId?: string;
    ttlMs?: number;
    nowMs?: number;
  }
): Promise<CounterBeaconRecord> {
  return runWithSchemaEnsure(db, async () => {
    const now = params.nowMs ?? Date.now();
    const ttlMs = params.ttlMs ?? 180000;
    const expiresAtMs = now + ttlMs;
    const tenantId = params.tenantId || 'tenant_askar_01';
    const storeId = params.storeId || 'store_askar_01';
    const terminalId = params.terminalId || 'T1';
    const customerId = String(params.customer?.id || '');
    const customerJson = JSON.stringify(params.customer || {});

    // 15s dedup per customer+terminal: refresh existing PENDING/DELIVERED item instead of creating duplicates
    let beaconId = '';
    try {
      const recentRes = await db.execute({
        sql: `SELECT id FROM CounterBeaconQueue
              WHERE customer_id = ? AND terminal_id = ? AND status IN ('PENDING', 'DELIVERED')
                AND created_at_ms >= ? AND expires_at_ms > ?
              ORDER BY created_at_ms DESC LIMIT 1`,
        args: [customerId, terminalId, now - 15000, now]
      });
      if (recentRes.rows?.[0]?.id) {
        beaconId = String(recentRes.rows[0].id);
      }
    } catch (err) {
      if (isSchemaMissingError(err)) throw err;
    }

    const statements: Array<{ sql: string; args: any[] }> = [];
    if (beaconId) {
      statements.push({
        sql: `UPDATE CounterBeaconQueue
              SET customer_json = ?, created_at_ms = ?, expires_at_ms = ?, status = 'PENDING', acked_at_ms = 0
              WHERE id = ?`,
        args: [customerJson, now, expiresAtMs, beaconId]
      });
    } else {
      beaconId = `bcn_${now}_${Math.random().toString(36).slice(2, 8)}`;
      statements.push({
        sql: `INSERT INTO CounterBeaconQueue (
                id, tenant_id, store_id, customer_id, terminal_id, customer_json,
                status, created_at_ms, expires_at_ms, acked_at_ms
              ) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, 0)`,
        args: [beaconId, tenantId, storeId, customerId, terminalId, customerJson, now, expiresAtMs]
      });
    }

    // Legacy N-1 relay compatibility combined into the same write batch (zero extra round-trip)
    statements.push({
      sql: `INSERT INTO CounterBeaconRelay (id, customer_id, terminal_id, customer_json, timestamp, acknowledged_at)
            VALUES ('active_beacon', ?, ?, ?, ?, 0)
            ON CONFLICT(id) DO UPDATE SET
              customer_id = excluded.customer_id,
              terminal_id = excluded.terminal_id,
              customer_json = excluded.customer_json,
              timestamp = excluded.timestamp,
              acknowledged_at = 0`,
      args: [customerId, terminalId, customerJson, now]
    });

    await db.batch(statements, 'write');

    return {
      id: beaconId,
      customerId,
      terminalId,
      customer: params.customer,
      status: 'PENDING',
      timestamp: now,
      expiresAtMs,
      ackedAtMs: 0
    };
  });
}

export async function listPendingCounterQueueEdge(db: any, nowMs: number = Date.now()): Promise<CounterBeaconRecord[]> {
  return runWithSchemaEnsure(db, async () => {
    const res = await db.execute({
      sql: `SELECT id, customer_id, terminal_id, customer_json, status, created_at_ms, expires_at_ms, acked_by, acked_at_ms
            FROM CounterBeaconQueue
            WHERE expires_at_ms > ? AND status IN ('PENDING', 'DELIVERED')
            ORDER BY created_at_ms DESC
            LIMIT 20`,
      args: [nowMs]
    });

    const out: CounterBeaconRecord[] = [];
    for (const row of (res.rows || []) as any[]) {
      let customer = null;
      try {
        customer = row.customer_json ? JSON.parse(String(row.customer_json)) : null;
      } catch {}
      if (!customer) continue;
      out.push({
        id: String(row.id),
        customerId: String(row.customer_id),
        terminalId: String(row.terminal_id || 'T1'),
        customer,
        status: String(row.status || 'PENDING'),
        timestamp: Number(row.created_at_ms || 0),
        expiresAtMs: Number(row.expires_at_ms || 0),
        ackedBy: row.acked_by ? String(row.acked_by) : null,
        ackedAtMs: Number(row.acked_at_ms || 0)
      });
    }
    return out;
  });
}

export async function updateCounterBeaconStateEdge(
  db: any,
  params: { id: string; status: 'DELIVERED' | 'LINKED' | 'DISMISSED'; terminalId?: string; nowMs?: number }
): Promise<{ updated: boolean; id: string; status: string; customerId?: string }> {
  return runWithSchemaEnsure(db, async () => {
    const now = params.nowMs ?? Date.now();
    const terminalId = params.terminalId || 'T1';
    const cleanId = String(params.id || '').trim();

    if (cleanId === 'active_beacon') {
      const latestRes = await db.execute({
        sql: `SELECT id, customer_id FROM CounterBeaconQueue WHERE status IN ('PENDING', 'DELIVERED') ORDER BY created_at_ms DESC LIMIT 1`,
        args: []
      });
      const targetId = latestRes.rows?.[0]?.id ? String(latestRes.rows[0].id) : '';
      const targetCustId = latestRes.rows?.[0]?.customer_id ? String(latestRes.rows[0].customer_id) : undefined;
      const stmts: Array<{ sql: string; args: any[] }> = [
        { sql: `UPDATE CounterBeaconRelay SET acknowledged_at = ? WHERE id = 'active_beacon'`, args: [now] }
      ];
      if (targetId) {
        stmts.push({
          sql: `UPDATE CounterBeaconQueue SET status = ?, acked_by = ?, acked_at_ms = ? WHERE id = ?`,
          args: [params.status, terminalId, now, targetId]
        });
      }
      await db.batch(stmts, 'write');
      return { updated: true, id: targetId || 'active_beacon', status: params.status, customerId: targetCustId };
    }

    let resolvedCustomerId: string | undefined;
    if (params.status === 'DELIVERED') {
      const res = await db.execute({
        sql: `UPDATE CounterBeaconQueue
              SET status = 'DELIVERED', acked_by = COALESCE(acked_by, ?), acked_at_ms = CASE WHEN acked_at_ms = 0 THEN ? ELSE acked_at_ms END
              WHERE id = ? AND status = 'PENDING'
              RETURNING customer_id`,
        args: [terminalId, now, cleanId]
      });
      if (res.rows?.[0]?.customer_id) resolvedCustomerId = String(res.rows[0].customer_id);
    } else {
      const res = await db.batch(
        [
          {
            sql: `UPDATE CounterBeaconQueue
                  SET status = ?, acked_by = ?, acked_at_ms = ?
                  WHERE id = ?
                  RETURNING customer_id`,
            args: [params.status, terminalId, now, cleanId]
          },
          {
            sql: `UPDATE CounterBeaconRelay SET acknowledged_at = ? WHERE id = 'active_beacon'`,
            args: [now]
          }
        ],
        'write'
      );
      if (res?.[0]?.rows?.[0]?.customer_id) resolvedCustomerId = String(res[0].rows[0].customer_id);
    }
    return { updated: true, id: cleanId, status: params.status, customerId: resolvedCustomerId };
  });
}

export async function setCustomerFreezeStateEdge(
  db: any,
  params: {
    customerId: string;
    freeze: boolean;
    reason?: string | null;
    actor: string;
    channel: string;
    metadata?: Record<string, any>;
    freezeUpdatedMs?: number;
  }
): Promise<{
  applied: boolean;
  is_frozen: number;
  is_active: number;
  freeze_updated_ms: number;
  freeze_reason: string | null;
  frozen_at: string | null;
}> {
  await ensureCounterAndFreezeTablesEdge(db);
  const nowMs = params.freezeUpdatedMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const curRes = await db.execute({
    sql: `SELECT is_active, COALESCE(is_frozen, 0) as is_frozen, COALESCE(freeze_updated_ms, 0) as freeze_updated_ms, freeze_reason, frozen_at
          FROM Customer WHERE id = ? LIMIT 1`,
    args: [params.customerId]
  });
  const cur: any = curRes.rows?.[0];
  const curUpdatedMs = Number(cur?.freeze_updated_ms || 0);
  if (params.freezeUpdatedMs !== undefined && curUpdatedMs > params.freezeUpdatedMs) {
    return {
      applied: false,
      is_frozen: Number(cur?.is_frozen ?? (cur?.is_active === 0 ? 1 : 0)),
      is_active: Number(cur?.is_active ?? 1),
      freeze_updated_ms: curUpdatedMs,
      freeze_reason: cur?.freeze_reason || null,
      frozen_at: cur?.frozen_at || null
    };
  }

  const isFrozenInt = params.freeze ? 1 : 0;
  const isActiveInt = params.freeze ? 0 : 1;
  const reason = params.freeze ? (params.reason || 'CUSTOMER_LOST_CARD') : null;
  const frozenAt = params.freeze ? nowIso : null;

  await db.execute({
    sql: `UPDATE Customer
          SET is_frozen = ?,
              is_active = ?,
              isActive = ?,
              freeze_reason = ?,
              frozen_at = ?,
              freeze_updated_ms = ?,
              updatedAt = datetime('now')
          WHERE id = ?`,
    args: [isFrozenInt, isActiveInt, isActiveInt, reason, frozenAt, nowMs, params.customerId]
  });

  await db.execute({
    sql: `INSERT INTO CustomerSecurityAuditLog (id, customer_id, action, actor, channel, reason, metadata_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      `sec_${nowMs}_${Math.random().toString(36).slice(2, 8)}`,
      params.customerId,
      params.freeze ? 'CARD_FREEZE' : 'CARD_UNFREEZE',
      params.actor,
      params.channel,
      reason,
      params.metadata ? JSON.stringify(params.metadata) : null,
      nowIso
    ]
  }).catch(() => {});

  return {
    applied: true,
    is_frozen: isFrozenInt,
    is_active: isActiveInt,
    freeze_updated_ms: nowMs,
    freeze_reason: reason,
    frozen_at: frozenAt
  };
}
