import { Hono } from 'hono';
import { getRequestDb, type Env } from '../db.ts';
import { tenantMiddleware, type TenantContext } from '../middleware/tenant.ts';
import { requirePosOrManagerAuth, requireManagerAuth } from '../middleware/auth.ts';

export const telemetryRouter = new Hono<{ Bindings: Env; Variables: TenantContext }>();
telemetryRouter.use('*', tenantMiddleware);

const ensuredDbSet = new WeakSet<object>();

async function ensureCloudTelemetryTable(db: any) {
  if (!db || ensuredDbSet.has(db)) return;
  await db.execute(`
    CREATE TABLE IF NOT EXISTS TerminalActionLog (
      id TEXT PRIMARY KEY,
      tenantId TEXT DEFAULT 'tenant_askar_01',
      storeId TEXT DEFAULT 'store_askar_01',
      terminalId TEXT NOT NULL,
      sessionId TEXT,
      eventType TEXT NOT NULL,
      actionLabel TEXT,
      screen TEXT,
      customerId TEXT,
      customerName TEXT,
      messId TEXT,
      messName TEXT,
      invoiceNo TEXT,
      amount REAL,
      status TEXT DEFAULT 'INFO',
      detailsJson TEXT,
      appVersion TEXT,
      clientTs TEXT NOT NULL,
      serverTs TEXT NOT NULL,
      syncStatus TEXT DEFAULT 'SYNCED'
    )
  `);
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_tal_clientTs ON TerminalActionLog(clientTs)`).catch(() => {});
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_tal_terminal_ts ON TerminalActionLog(terminalId, clientTs)`).catch(() => {});
  ensuredDbSet.add(db);
}

/**
 * Ingest terminal click/action blackbox events directly to Turso Cloud on LAN failover.
 */
telemetryRouter.post('/actions', requirePosOrManagerAuth, async (c) => {
  const db = getRequestDb(c);
  const tenantId = c.get('tenantId') || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01';
  const storeId = c.get('storeId') || c.env.DEFAULT_STORE_ID || 'store_askar_01';

  try {
    const body = await c.req.json().catch(() => ({}));
    const rawEvents = Array.isArray(body) ? body : (Array.isArray(body?.events) ? body.events : [body]);
    const serverTs = new Date().toISOString();

    const valid = rawEvents
      .filter((e: any) => e && typeof e === 'object' && e.eventType)
      .slice(0, 100);

    if (valid.length === 0) {
      return c.json({ success: true, stored: 0 });
    }

    await ensureCloudTelemetryTable(db);

    const stmts = valid.map((raw: any) => {
      const id = String(raw.id || `tal_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`).slice(0, 96);
      const amt = raw.amount !== undefined && raw.amount !== null && !Number.isNaN(Number(raw.amount))
        ? Number(Number(raw.amount).toFixed(3))
        : null;
      const detailsJson = raw.detailsJson
        ? String(raw.detailsJson).slice(0, 4000)
        : (raw.details ? JSON.stringify(raw.details).slice(0, 4000) : null);

      return {
        sql: `INSERT INTO TerminalActionLog (
                id, tenantId, storeId, terminalId, sessionId, eventType, actionLabel,
                screen, customerId, customerName, messId, messName, invoiceNo, amount,
                status, detailsJson, appVersion, clientTs, serverTs, syncStatus
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SYNCED')
              ON CONFLICT(id) DO NOTHING`,
        args: [
          id,
          String(raw.tenantId || tenantId).slice(0, 64),
          String(raw.storeId || storeId).slice(0, 64),
          String(raw.terminalId || 'T1').slice(0, 32),
          raw.sessionId ? String(raw.sessionId).slice(0, 64) : null,
          String(raw.eventType).slice(0, 80),
          raw.actionLabel ? String(raw.actionLabel).slice(0, 240) : null,
          raw.screen ? String(raw.screen).slice(0, 80) : null,
          raw.customerId ? String(raw.customerId).slice(0, 80) : null,
          raw.customerName ? String(raw.customerName).slice(0, 120) : null,
          raw.messId ? String(raw.messId).slice(0, 80) : null,
          raw.messName ? String(raw.messName).slice(0, 120) : null,
          raw.invoiceNo ? String(raw.invoiceNo).slice(0, 80) : null,
          amt,
          String(raw.status || 'INFO').toUpperCase().slice(0, 24),
          detailsJson,
          raw.appVersion ? String(raw.appVersion).slice(0, 32) : null,
          String(raw.clientTs || serverTs).slice(0, 48),
          serverTs
        ]
      };
    });

    await db.batch(stmts, 'write');
    return c.json({ success: true, stored: valid.length });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message || 'Telemetry ingest failed' }, 500);
  }
});

/**
 * Query terminal click/action audit logs from Turso Cloud (Manager PIN protected).
 */
telemetryRouter.get('/actions', requireManagerAuth, async (c) => {
  const db = getRequestDb(c);
  try {
    await ensureCloudTelemetryTable(db);
    const terminalId = c.req.query('terminalId')?.trim();
    const customerId = c.req.query('customerId')?.trim();
    const messId = c.req.query('messId')?.trim();
    const eventType = c.req.query('eventType')?.trim();
    const q = c.req.query('q')?.trim();
    const limit = Math.min(Math.max(parseInt(c.req.query('limit') || '100', 10) || 100, 1), 500);

    const conditions: string[] = [];
    const args: any[] = [];
    if (terminalId) { conditions.push(`terminalId = ?`); args.push(terminalId); }
    if (customerId) { conditions.push(`customerId = ?`); args.push(customerId); }
    if (messId) { conditions.push(`messId = ?`); args.push(messId); }
    if (eventType) { conditions.push(`eventType = ?`); args.push(eventType); }
    if (q) {
      const like = `%${q}%`;
      conditions.push(`(COALESCE(actionLabel, '') LIKE ? OR COALESCE(customerName, '') LIKE ? OR COALESCE(messName, '') LIKE ? OR COALESCE(invoiceNo, '') LIKE ? OR COALESCE(detailsJson, '') LIKE ?)`);
      args.push(like, like, like, like, like);
    }

    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const res = await db.execute({
      sql: `SELECT * FROM TerminalActionLog ${whereSql} ORDER BY clientTs DESC, serverTs DESC LIMIT ?`,
      args: [...args, limit]
    });

    return c.json({ success: true, count: (res.rows || []).length, actions: res.rows || [] });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message || 'Failed to load terminal actions' }, 500);
  }
});
