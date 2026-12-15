// pos-mvp/services/realtimeStream.js
/**
 * Real-Time Cloud Stream Emitter (POS Master -> Cloudflare Durable Object Hub)
 * Pushes sub-50ms balance & ledger updates directly to Edge CustomerStreamHub
 * after Turso Cloud commits (or with authoritative local balance on WAN timeout).
 */

const EDGE_API_URL = (process.env.EDGE_API_URL || 'https://askar-edge-api.layali-askar-pos.workers.dev').replace(/\/$/, '');
const POS_AUTH_KEY = (
  process.env.POS_AUTH_SECRET ||
  process.env.DR_SYNC_SECRET ||
  process.env.DEV_SECRET ||
  '457738d4f57ef4ccdd606b4cbf78aa7de5c5e27327ce32b53e0a5fc4bf7f9d06'
).trim();

function buildHeaders() {
  const headers = { 'Content-Type': 'application/json' };
  if (POS_AUTH_KEY) {
    headers['x-pos-key'] = POS_AUTH_KEY;
    headers['x-dr-secret'] = POS_AUTH_KEY;
  }
  return headers;
}

export async function emitPosRealtimeBalanceUpdate(event) {
  if (!event || !event.customerId) return { ok: false };
  try {
    const res = await fetch(`${EDGE_API_URL}/api/realtime/emit`, {
      method: 'POST',
      headers: buildHeaders(),
      signal: AbortSignal.timeout(2500),
      body: JSON.stringify({
        type: event.type || 'BALANCE_UPDATED',
        eventId: event.eventId || null,
        customerId: String(event.customerId).trim(),
        versionMs: Number(event.versionMs || Date.now()),
        newBalance: event.newBalance ?? null,
        personalBalance: event.personalBalance ?? null,
        messShare: event.messShare ?? null,
        amount: event.amount ?? null,
        txType: event.txType || null,
        invoiceNo: event.invoiceNo || null,
        reference: event.reference || null,
        messId: event.messId || null,
        isFrozen: event.isFrozen ?? null
      })
    });
    return { ok: res.ok };
  } catch {
    return { ok: false };
  }
}

export async function emitPosMultiCustomerUpdates(events) {
  if (!Array.isArray(events) || events.length === 0) return { ok: false };
  const valid = events.filter((e) => e && e.customerId).map((e) => ({
    type: e.type || 'BALANCE_UPDATED',
    customerId: String(e.customerId).trim(),
    versionMs: Number(e.versionMs || Date.now()),
    newBalance: e.newBalance ?? null,
    personalBalance: e.personalBalance ?? null,
    messShare: e.messShare ?? null,
    amount: e.amount ?? null,
    txType: e.txType || null,
    invoiceNo: e.invoiceNo || null,
    reference: e.reference || null,
    messId: e.messId || null
  }));
  if (valid.length === 0) return { ok: false };
  try {
    const res = await fetch(`${EDGE_API_URL}/api/realtime/emit`, {
      method: 'POST',
      headers: buildHeaders(),
      signal: AbortSignal.timeout(3000),
      body: JSON.stringify({ events: valid })
    });
    return { ok: res.ok };
  } catch {
    return { ok: false };
  }
}

export function raceTimeout(promise, ms = 1500) {
  return Promise.race([
    Promise.resolve(promise).catch(() => false),
    new Promise((resolve) => setTimeout(() => resolve(false), ms))
  ]);
}
