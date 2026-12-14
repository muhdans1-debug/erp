import type { Env } from '../db.ts';
import type { RealtimeBalanceFrame } from '../durable/CustomerStreamHub.ts';

/**
 * Returns the Durable Object key for a customer stream, keeping Store #1 unchanged
 * while cleanly isolating multi-tenant Store #2+ customer IDs.
 */
export function getCustomerStreamKey(customerId: string, storeId?: string): string {
  const cleanCust = String(customerId || '').trim().toLowerCase();
  const cleanStore = String(storeId || '').trim();
  if (!cleanStore || cleanStore === 'store_askar_01') {
    return cleanCust;
  }
  return `${cleanStore.toLowerCase()}:${cleanCust}`;
}

export async function emitCustomerRealtimeUpdate(
  env: Env,
  frame: Omit<RealtimeBalanceFrame, 'versionMs'> & { versionMs?: number; storeId?: string }
): Promise<{ ok: boolean; delivered?: number }> {
  const customerId = String(frame?.customerId || '').trim();
  if (!customerId || !env?.CUSTOMER_STREAM_HUB) {
    return { ok: false };
  }

  try {
    const id = env.CUSTOMER_STREAM_HUB.idFromName(getCustomerStreamKey(customerId, frame.storeId));
    const stub = env.CUSTOMER_STREAM_HUB.get(id);
    const versionMs = Number(frame.versionMs || Date.now());
    const res = await stub.fetch('https://stream-hub/emit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...frame,
        customerId,
        versionMs,
        timestamp: frame.timestamp || new Date(versionMs).toISOString()
      })
    });
    if (!res.ok) return { ok: false };
    const data: any = await res.json().catch(() => ({}));
    return {
      ok: true,
      delivered: Number(data?.deliveredWebSockets || 0) + Number(data?.deliveredSse || 0)
    };
  } catch (err: any) {
    console.warn('[RealtimeStream] Emit notice:', err?.message || err);
    return { ok: false };
  }
}

export function getStoreCounterStreamKey(storeId?: string): string {
  const cleanStore = String(storeId || '').trim().toLowerCase() || 'store_askar_01';
  return `__store_counter__:${cleanStore}`;
}

export async function emitStoreCounterBeacon(
  env: Env,
  storeId: string,
  item: {
    id: string;
    customerId: string;
    terminalId: string;
    customer: any;
    status: string;
    timestamp: number;
    expiresAtMs: number;
  }
): Promise<{ ok: boolean; delivered?: number }> {
  if (!item?.id || !env?.CUSTOMER_STREAM_HUB) {
    return { ok: false };
  }
  try {
    const id = env.CUSTOMER_STREAM_HUB.idFromName(getStoreCounterStreamKey(storeId));
    const stub = env.CUSTOMER_STREAM_HUB.get(id);
    const versionMs = Number(item.timestamp || Date.now());
    const res = await stub.fetch('https://stream-hub/emit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'COUNTER_BEACON_NEW',
        customerId: item.customerId,
        versionMs,
        terminalId: item.terminalId || 'T1',
        beaconId: item.id,
        item,
        timestamp: new Date(versionMs).toISOString()
      })
    });
    if (!res.ok) return { ok: false };
    const data: any = await res.json().catch(() => ({}));
    return {
      ok: true,
      delivered: Number(data?.deliveredWebSockets || 0) + Number(data?.deliveredSse || 0)
    };
  } catch (err: any) {
    console.warn('[RealtimeStream] Store counter emit notice:', err?.message || err);
    return { ok: false };
  }
}

export async function emitMultiCustomerRealtimeUpdates(
  env: Env,
  frames: Array<Omit<RealtimeBalanceFrame, 'versionMs'> & { versionMs?: number; storeId?: string }>
): Promise<void> {
  if (!Array.isArray(frames) || frames.length === 0 || !env?.CUSTOMER_STREAM_HUB) return;
  await Promise.allSettled(frames.map((f) => emitCustomerRealtimeUpdate(env, f)));
}
