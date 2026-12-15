/**
 * Shared Edge device-pairing tables, sliding 3-device Auto-LRU guard,
 * and zero-second server-side revocation epoch (revokedBeforeMs).
 */

export const MAX_CUSTOMER_DEVICES = 3;

const ensuredClients = new WeakSet<object>();

export async function ensurePairingTablesEdge(db: any): Promise<void> {
  if (!db || ensuredClients.has(db)) return;
  try {
    await db.execute(`CREATE TABLE IF NOT EXISTS KhataDeviceBindRequest (
      id TEXT PRIMARY KEY,
      shortCode TEXT NOT NULL,
      customerId TEXT NOT NULL,
      customerName TEXT,
      phone TEXT,
      status TEXT DEFAULT 'PENDING',
      approvedBy TEXT,
      deviceId TEXT,
      deviceLabel TEXT,
      deviceToken TEXT,
      expiresAt TEXT NOT NULL,
      requestedMode TEXT DEFAULT 'COUNTER',
      pendingFcmToken TEXT,
      matchedAccountCount INTEGER DEFAULT 1,
      candidatesJson TEXT,
      balance REAL DEFAULT 0,
      messName TEXT,
      activeDeviceCount INTEGER DEFAULT 0,
      nfcStatus TEXT DEFAULT 'NO_CARD',
      tokenClaimedAt TEXT,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    const bindCols = [
      ['requestedMode', "TEXT DEFAULT 'COUNTER'"],
      ['pendingFcmToken', 'TEXT'],
      ['matchedAccountCount', 'INTEGER DEFAULT 1'],
      ['candidatesJson', 'TEXT'],
      ['balance', 'REAL DEFAULT 0'],
      ['messName', 'TEXT'],
      ['activeDeviceCount', 'INTEGER DEFAULT 0'],
      ['nfcStatus', "TEXT DEFAULT 'NO_CARD'"],
      ['tokenClaimedAt', 'TEXT']
    ];
    for (const [col, def] of bindCols) {
      await db.execute(`ALTER TABLE KhataDeviceBindRequest ADD COLUMN ${col} ${def}`).catch(() => {});
    }
    await db.execute(`CREATE TABLE IF NOT EXISTS CustomerDevice (
      id TEXT PRIMARY KEY,
      customerId TEXT NOT NULL,
      deviceLabel TEXT,
      boundVia TEXT,
      isRevoked INTEGER DEFAULT 0,
      lastSeenAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    await db.execute(`CREATE TABLE IF NOT EXISTS CustomerSecurityState (
      customerId TEXT PRIMARY KEY,
      revokedBeforeMs INTEGER NOT NULL DEFAULT 0,
      updatedAt TEXT NOT NULL
    )`);
    ensuredClients.add(db);
  } catch (e: any) {
    console.warn('Pairing table ensure notice:', e?.message);
  }
}

export function extractTokenIssuedAtMs(token: string, nowMs: number = Date.now()): number | null {
  if (!token || typeof token !== 'string' || !token.startsWith('khata_tok.')) return null;
  const parts = token.split('.');
  if (parts.length !== 4) return null;
  const expiresAt = parseInt(parts[2], 10);
  if (isNaN(expiresAt)) return null;
  const ninetyDaysMs = 90 * 24 * 60 * 60 * 1000;
  const oneEightyDaysMs = 180 * 24 * 60 * 60 * 1000;
  // Support both legacy 90d and new 180d sliding tokens accurately
  if (expiresAt - nowMs > ninetyDaysMs + 86400000) {
    return expiresAt - oneEightyDaysMs;
  }
  return expiresAt - ninetyDaysMs;
}

export async function isTokenRevokedEdge(db: any, customerId: string, token: string): Promise<boolean> {
  try {
    await ensurePairingTablesEdge(db);
    const res = await db.execute({
      sql: `SELECT revokedBeforeMs FROM CustomerSecurityState WHERE customerId = ? LIMIT 1`,
      args: [customerId]
    });
    const revokedBeforeMs = Number(res.rows?.[0]?.revokedBeforeMs || 0);
    if (!revokedBeforeMs) return false;
    const issuedAt = extractTokenIssuedAtMs(token);
    if (!issuedAt) return false;
    return issuedAt < revokedBeforeMs;
  } catch {
    return false;
  }
}

/**
 * Registers or refreshes a verified customer device using a sliding 5-device LRU pool.
 * Never blocks verified phone owners with a punitive hard lockout error.
 */
export async function registerCustomerDeviceEdge(
  db: any,
  { customerId, deviceId, deviceLabel, boundVia }: { customerId: string; deviceId?: string; deviceLabel?: string; boundVia: string }
): Promise<{ allowed: boolean; activeCount: number; evictedCount: number; deviceId: string; error?: string }> {
  await ensurePairingTablesEdge(db);
  const cleanDeviceId = (deviceId || `dev_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`).trim();
  const cleanLabel = (deviceLabel || 'Customer Mobile').slice(0, 80);

  const existing = await db.execute({
    sql: `SELECT id FROM CustomerDevice WHERE id = ? AND customerId = ? AND isRevoked = 0 LIMIT 1`,
    args: [cleanDeviceId, customerId]
  });

  if (existing.rows && existing.rows.length > 0) {
    await db.execute({
      sql: `UPDATE CustomerDevice SET lastSeenAt = CURRENT_TIMESTAMP, deviceLabel = ?, boundVia = ? WHERE id = ?`,
      args: [cleanLabel, boundVia, cleanDeviceId]
    });
    const cntRes = await db.execute({
      sql: `SELECT COUNT(*) as cnt FROM CustomerDevice WHERE customerId = ? AND isRevoked = 0`,
      args: [customerId]
    });
    return { allowed: true, activeCount: Number(cntRes.rows?.[0]?.cnt || 1), evictedCount: 0, deviceId: cleanDeviceId };
  }

  // Sliding LRU: auto-retire oldest inactive device(s) if customer exceeds MAX_CUSTOMER_DEVICES
  const activeRes = await db.execute({
    sql: `SELECT id FROM CustomerDevice WHERE customerId = ? AND isRevoked = 0 ORDER BY lastSeenAt ASC, createdAt ASC`,
    args: [customerId]
  });
  const activeRows = activeRes.rows || [];
  let evictedCount = 0;

  if (activeRows.length >= MAX_CUSTOMER_DEVICES) {
    const numToEvict = activeRows.length - MAX_CUSTOMER_DEVICES + 1;
    const victims = activeRows.slice(0, numToEvict);
    for (const v of victims) {
      await db.execute({
        sql: `UPDATE CustomerDevice SET isRevoked = 1 WHERE id = ? AND customerId = ?`,
        args: [v.id, customerId]
      });
      evictedCount++;
    }
  }

  await db.execute({
    sql: `INSERT OR REPLACE INTO CustomerDevice (id, customerId, deviceLabel, boundVia, isRevoked, lastSeenAt, createdAt)
          VALUES (?, ?, ?, ?, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
    args: [cleanDeviceId, customerId, cleanLabel, boundVia]
  });

  const finalCount = Math.min(MAX_CUSTOMER_DEVICES, activeRows.length - evictedCount + 1);
  return { allowed: true, activeCount: finalCount, evictedCount, deviceId: cleanDeviceId };
}

/**
 * Revokes a single device or bumps CustomerSecurityState.revokedBeforeMs
 * to invalidate all previously issued tokens across every device immediately.
 */
export async function revokeCustomerSessionsEdge(
  db: any,
  { customerId, deviceId = '', keepDeviceId = '' }: { customerId: string; deviceId?: string; keepDeviceId?: string }
): Promise<{ revokedBeforeMs: number }> {
  await ensurePairingTablesEdge(db);
  const nowMs = Date.now();

  if (deviceId) {
    await db.execute({
      sql: `UPDATE CustomerDevice SET isRevoked = 1 WHERE customerId = ? AND id = ?`,
      args: [customerId, deviceId]
    });
    await db.execute({
      sql: `UPDATE DevicePushToken SET isActive = 0, updatedAt = datetime('now') WHERE customerId = ? AND deviceInstallId = ?`,
      args: [customerId, deviceId]
    }).catch(() => {});
  } else if (keepDeviceId) {
    await db.execute({
      sql: `UPDATE CustomerDevice SET isRevoked = 1 WHERE customerId = ? AND id != ?`,
      args: [customerId, keepDeviceId]
    });
    await db.execute({
      sql: `UPDATE DevicePushToken SET isActive = 0, updatedAt = datetime('now') WHERE customerId = ? AND COALESCE(deviceInstallId, '') != ?`,
      args: [customerId, keepDeviceId]
    }).catch(() => {});
  } else {
    await db.execute({
      sql: `UPDATE CustomerDevice SET isRevoked = 1 WHERE customerId = ?`,
      args: [customerId]
    });
    await db.execute({
      sql: `UPDATE DevicePushToken SET isActive = 0, updatedAt = datetime('now') WHERE customerId = ?`,
      args: [customerId]
    }).catch(() => {});
  }

  // Bump revocation epoch whenever performing blanket sign-out or all-other-devices reset
  if (!deviceId) {
    await db.execute({
      sql: `
        INSERT INTO CustomerSecurityState (customerId, revokedBeforeMs, updatedAt)
        VALUES (?, ?, ?)
        ON CONFLICT(customerId) DO UPDATE SET
          revokedBeforeMs = excluded.revokedBeforeMs,
          updatedAt = excluded.updatedAt
      `,
      args: [customerId, nowMs, new Date(nowMs).toISOString()]
    });
  }

  return { revokedBeforeMs: nowMs };
}
