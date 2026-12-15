import { createClient, type Client } from '@libsql/client/web';
import { sha256Hex } from './crypto';

export interface ProbeResult {
  id: string;
  storeId: string;
  target: string;
  url: string;
  ok: boolean;
  statusCode: number | null;
  latencyMs: number;
  error: string | null;
}

async function timedHttpProbe(
  storeId: string,
  target: string,
  url: string,
  timeoutMs = 7000
): Promise<ProbeResult> {
  const start = Date.now();
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'user-agent': 'AskarControlCanary/1.0' },
      signal: AbortSignal.timeout(timeoutMs)
    });
    const latencyMs = Date.now() - start;
    const ok = res.status >= 200 && res.status < 400;
    return {
      id: `probe_${crypto.randomUUID()}`,
      storeId,
      target,
      url,
      ok,
      statusCode: res.status,
      latencyMs,
      error: ok ? null : `HTTP ${res.status}`
    };
  } catch (err: any) {
    return {
      id: `probe_${crypto.randomUUID()}`,
      storeId,
      target,
      url,
      ok: false,
      statusCode: null,
      latencyMs: Date.now() - start,
      error: String(err?.message || err || 'Network probe failed').slice(0, 240)
    };
  }
}

async function timedTursoProbe(
  storeId: string,
  target: string,
  url: string,
  authToken: string
): Promise<ProbeResult> {
  const start = Date.now();
  try {
    const client = createClient({ url, authToken });
    await client.execute('SELECT 1');
    return {
      id: `probe_${crypto.randomUUID()}`,
      storeId,
      target,
      url,
      ok: true,
      statusCode: 200,
      latencyMs: Date.now() - start,
      error: null
    };
  } catch (err: any) {
    return {
      id: `probe_${crypto.randomUUID()}`,
      storeId,
      target,
      url,
      ok: false,
      statusCode: 500,
      latencyMs: Date.now() - start,
      error: String(err?.message || err || 'Turso SELECT 1 failed').slice(0, 240)
    };
  }
}

export async function runBlackboxCanaries(
  db: Client,
  env: { STORE01_TURSO_URL?: string; STORE01_TURSO_READ_TOKEN?: string; EDGE_API?: Fetcher }
): Promise<ProbeResult[]> {
  const storesRes = await db.execute(
    `SELECT id, storeName, edgeApiUrl, pwaUrl, posTunnelUrl, tursoDbUrl FROM ControlStore WHERE licensed = 1`
  );
  const stores = storesRes.rows || [];
  const tasks: Promise<ProbeResult>[] = [];

  // Control DB self-check
  tasks.push(
    (async () => {
      const start = Date.now();
      try {
        await db.execute('SELECT 1');
        return {
          id: `probe_${crypto.randomUUID()}`,
          storeId: 'GLOBAL',
          target: 'CONTROL_TURSO_DB',
          url: 'libsql://askar-control-db',
          ok: true,
          statusCode: 200,
          latencyMs: Date.now() - start,
          error: null
        };
      } catch (err: any) {
        return {
          id: `probe_${crypto.randomUUID()}`,
          storeId: 'GLOBAL',
          target: 'CONTROL_TURSO_DB',
          url: 'libsql://askar-control-db',
          ok: false,
          statusCode: 500,
          latencyMs: Date.now() - start,
          error: String(err?.message || 'Control DB check failed')
        };
      }
    })()
  );

  for (const s of stores) {
    const storeId = String(s.id);
    if (s.edgeApiUrl) {
      const base = String(s.edgeApiUrl).replace(/\/$/, '');
      if (storeId === 'store_askar_01' && env.EDGE_API) {
        tasks.push(
          (async () => {
            const start = Date.now();
            try {
              const res = await env.EDGE_API!.fetch('https://askar-edge-internal/api/health');
              const latencyMs = Date.now() - start;
              const ok = res.status >= 200 && res.status < 400;
              return {
                id: `probe_${crypto.randomUUID()}`,
                storeId,
                target: 'EDGE_API_HEALTH',
                url: `${base}/api/health (service-binding)`,
                ok,
                statusCode: res.status,
                latencyMs,
                error: ok ? null : `HTTP ${res.status}`
              };
            } catch (err: any) {
              return {
                id: `probe_${crypto.randomUUID()}`,
                storeId,
                target: 'EDGE_API_HEALTH',
                url: `${base}/api/health (service-binding)`,
                ok: false,
                statusCode: null,
                latencyMs: Date.now() - start,
                error: String(err?.message || err || 'Service binding probe failed').slice(0, 240)
              };
            }
          })()
        );
      } else {
        tasks.push(timedHttpProbe(storeId, 'EDGE_API_HEALTH', `${base}/api/health`));
      }
    }
    if (s.pwaUrl) {
      const base = String(s.pwaUrl).replace(/\/$/, '');
      tasks.push(timedHttpProbe(storeId, 'CUSTOMER_PWA_APP', `${base}/app-version.json`));
    }
    if (s.posTunnelUrl) {
      const base = String(s.posTunnelUrl).replace(/\/$/, '');
      tasks.push(timedHttpProbe(storeId, 'POS_TUNNEL_HEALTH', `${base}/api/health`));
    }
    if (storeId === 'store_askar_01' && env.STORE01_TURSO_URL && env.STORE01_TURSO_READ_TOKEN) {
      tasks.push(
        timedTursoProbe(storeId, 'STORE_TURSO_DB', env.STORE01_TURSO_URL, env.STORE01_TURSO_READ_TOKEN)
      );
    }
  }

  const results = await Promise.all(tasks);

  for (const r of results) {
    await db.execute({
      sql: `INSERT INTO SyntheticProbeRun (id, storeId, target, url, ok, statusCode, latencyMs, error, checkedAt)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
      args: [r.id, r.storeId, r.target, r.url, r.ok ? 1 : 0, r.statusCode, r.latencyMs, r.error]
    });

    if (!r.ok && r.storeId !== 'GLOBAL') {
      const fp = (await sha256Hex(`PROBE_FAIL|${r.storeId}|${r.target}`)).slice(0, 24);
      await db.execute({
        sql: `INSERT INTO AnomalyIssue (fingerprint, storeId, source, category, severity, title, latestMessage, route, occurrenceCount, status, firstSeenAt, lastSeenAt)
              VALUES (?, ?, 'SYNTHETIC_CANARY', 'UPTIME', 'P1', ?, ?, ?, 1, 'OPEN', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
              ON CONFLICT(fingerprint) DO UPDATE SET
                occurrenceCount = AnomalyIssue.occurrenceCount + 1,
                latestMessage = excluded.latestMessage,
                status = CASE WHEN AnomalyIssue.status = 'RESOLVED' THEN 'OPEN' ELSE AnomalyIssue.status END,
                lastSeenAt = CURRENT_TIMESTAMP`,
        args: [
          fp,
          r.storeId,
          `Canary probe failed: ${r.target}`,
          r.error || `HTTP ${r.statusCode}`,
          r.url
        ]
      });
    } else if (r.ok && r.storeId !== 'GLOBAL') {
      const fp = (await sha256Hex(`PROBE_FAIL|${r.storeId}|${r.target}`)).slice(0, 24);
      await db.execute({
        sql: `UPDATE AnomalyIssue
              SET status = 'RESOLVED', resolvedAt = CURRENT_TIMESTAMP
              WHERE fingerprint = ? AND status IN ('OPEN', 'ACKED')`,
        args: [fp]
      });
    }
  }

  // Update per-store healthStatus summary from latest probes
  for (const s of stores) {
    const storeId = String(s.id);
    const storeResults = results.filter((r) => r.storeId === storeId);
    if (storeResults.length > 0) {
      const allOk = storeResults.every((r) => r.ok);
      await db.execute({
        sql: `UPDATE ControlStore SET healthStatus = ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
        args: [allOk ? 'HEALTHY' : 'DEGRADED', storeId]
      });
    }
  }

  return results;
}
