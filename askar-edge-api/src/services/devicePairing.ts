/**
 * Shared Edge device-pairing tables & 2-device safety guard
 * Used by both Khata routes and Meta WhatsApp webhook handler.
 */

export const MAX_CUSTOMER_DEVICES = 2;

let pairingTablesEnsured = false;

export async function ensurePairingTablesEdge(db: any): Promise<void> {
  if (pairingTablesEnsured) return;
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
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    await db.execute(`CREATE TABLE IF NOT EXISTS CustomerDevice (
      id TEXT PRIMARY KEY,
      customerId TEXT NOT NULL,
      deviceLabel TEXT,
      boundVia TEXT,
      isRevoked INTEGER DEFAULT 0,
      lastSeenAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    pairingTablesEnsured = true;
  } catch (e: any) {
    console.warn('Pairing table ensure notice:', e?.message);
  }
}

export async function registerCustomerDeviceEdge(
  db: any,
  { customerId, deviceId, deviceLabel, boundVia }: { customerId: string; deviceId?: string; deviceLabel?: string; boundVia: string }
): Promise<{ allowed: boolean; activeCount: number; error?: string }> {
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
    return { allowed: true, activeCount: Number(cntRes.rows?.[0]?.cnt || 1) };
  }

  const activeRes = await db.execute({
    sql: `SELECT id FROM CustomerDevice WHERE customerId = ? AND isRevoked = 0 ORDER BY lastSeenAt ASC`,
    args: [customerId]
  });
  const activeCount = activeRes.rows?.length || 0;

  if (activeCount >= MAX_CUSTOMER_DEVICES) {
    return {
      allowed: false,
      activeCount,
      error: `This Khata card is already connected to ${MAX_CUSTOMER_DEVICES} phones. Please ask the Layali cashier to reset old phones.`
    };
  }

  await db.execute({
    sql: `INSERT OR REPLACE INTO CustomerDevice (id, customerId, deviceLabel, boundVia, isRevoked, lastSeenAt, createdAt)
          VALUES (?, ?, ?, ?, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
    args: [cleanDeviceId, customerId, cleanLabel, boundVia]
  });

  return { allowed: true, activeCount: activeCount + 1 };
}
