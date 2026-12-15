import type { Context } from 'hono';

const ipQuarantineCache = new Map<string, { quarantined: boolean; reason?: string; checkedAt: number }>();

export function extractEdgeClientIp(c: Context<any>): string {
  return (
    c.req.header('cf-connecting-ip') ||
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ||
    'unknown'
  );
}

export function emitEdgeSiem(
  c: Context<any>,
  event: {
    eventType: string;
    severity?: 'INFO' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
    actor?: string;
    summary: string;
    details?: Record<string, unknown>;
  }
) {
  const controlApi = c.env?.CONTROL_API as Fetcher | undefined;
  if (!controlApi) return;

  const storeId = (c.get?.('storeId') as string) || c.env?.DEFAULT_STORE_ID || 'store_askar_01';
  const sourceIp = extractEdgeClientIp(c);
  const promise = controlApi
    .fetch('https://control-internal/internal/edge-siem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        storeId,
        eventType: event.eventType,
        severity: event.severity || 'MEDIUM',
        actor: event.actor || 'edge_client',
        summary: event.summary,
        sourceIp,
        details: {
          path: new URL(c.req.url).pathname,
          method: c.req.method,
          ...(event.details || {})
        }
      })
    })
    .catch(() => {});

  if (c.executionCtx?.waitUntil) {
    c.executionCtx.waitUntil(promise);
  }
}

export async function isIpQuarantined(c: Context<any>): Promise<{ quarantined: boolean; reason?: string }> {
  const controlApi = c.env?.CONTROL_API as Fetcher | undefined;
  if (!controlApi) return { quarantined: false };

  const ip = extractEdgeClientIp(c);
  if (!ip || ip === 'unknown') return { quarantined: false };

  const now = Date.now();
  const cached = ipQuarantineCache.get(ip);
  if (cached && now - cached.checkedAt < 25_000) {
    return { quarantined: cached.quarantined, reason: cached.reason };
  }

  try {
    const res = await controlApi.fetch(
      `https://control-internal/internal/quarantine-check?ip=${encodeURIComponent(ip)}`,
      { signal: AbortSignal.timeout(800) }
    );
    if (!res.ok) return { quarantined: false };
    const data = (await res.json()) as { quarantined?: boolean; reason?: string };
    const entry = {
      quarantined: Boolean(data?.quarantined),
      reason: data?.reason,
      checkedAt: now
    };
    ipQuarantineCache.set(ip, entry);
    if (ipQuarantineCache.size > 1000) ipQuarantineCache.clear();
    return { quarantined: entry.quarantined, reason: entry.reason };
  } catch {
    return { quarantined: false };
  }
}
