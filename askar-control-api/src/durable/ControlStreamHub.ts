import { DurableObject } from 'cloudflare:workers';
import { createClient, type Client } from '@libsql/client/web';

export interface HotStoreMetrics {
  storeId: string;
  terminalId?: string;
  todayBillsCount: number;
  todaySalesBhd: number;
  todayDateKey: string;
  lastInvoiceNo?: string;
  lastSaleAt?: string;
  dbSizeKb: number;
  walSizeKb: number;
  eventLoopLagMs: number;
  memoryRssMb: number;
  outboxPending: number;
  voidCount24h: number;
  noSaleDrawerPops24h: number;
  lastHeartbeatAt?: string;
  online: boolean;
}

export interface StreamEventFrame {
  type:
    | 'HOT_STATE_SNAPSHOT'
    | 'SALE_TICK'
    | 'DRAWER_POP'
    | 'HARDWARE_DELTA'
    | 'SIEM_EVENT'
    | 'RUM_CRASH'
    | 'CANARY_RESULT'
    | 'FINANCIAL_PROOF'
    | 'BACKUP_DRILL'
    | 'COMMAND_DISPATCHED'
    | 'COMMAND_ACK'
    | 'SELF_SERVE_SIGNUP'
    | 'STORE_ONLINE'
    | 'PONG';
  storeId: string;
  severity?: 'INFO' | 'MEDIUM' | 'HIGH' | 'CRITICAL' | 'P1' | 'P2';
  title?: string;
  summary?: string;
  data?: Record<string, any>;
  timestamp: string;
}

interface FounderAttachment {
  role: 'founder';
  email: string;
  epoch: number;
  scope: string;
  connectedAt: number;
}

interface StoreAttachment {
  role: 'store';
  storeId: string;
  terminalId: string;
  connectedAt: number;
}

type HubAttachment = FounderAttachment | StoreAttachment;

export class ControlStreamHub extends DurableObject<any> {
  private hotStores = new Map<string, HotStoreMetrics>();
  private recentFeed: StreamEventFrame[] = [];
  private sseControllers = new Set<{ ctrl: ReadableStreamDefaultController<Uint8Array>; scope: string }>();
  private encoder = new TextEncoder();
  private snapshotDirty = false;

  constructor(ctx: DurableObjectState, env: any) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {
      try {
        const saved = await this.ctx.storage.get<{
          hotStores?: Array<[string, HotStoreMetrics]>;
          recentFeed?: StreamEventFrame[];
        }>('hub_snapshot_v1');
        if (saved?.hotStores && Array.isArray(saved.hotStores)) {
          this.hotStores = new Map(saved.hotStores);
        }
        if (saved?.recentFeed && Array.isArray(saved.recentFeed)) {
          this.recentFeed = saved.recentFeed.slice(0, 80);
        }
      } catch {}
    });
  }

  private async persistSnapshotNow() {
    if (!this.snapshotDirty) return;
    this.snapshotDirty = false;
    try {
      await this.ctx.storage.put('hub_snapshot_v1', {
        hotStores: Array.from(this.hotStores.entries()),
        recentFeed: this.recentFeed.slice(0, 80)
      });
    } catch {}
  }

  private scheduleSnapshotPersist() {
    if (this.snapshotDirty) return;
    this.snapshotDirty = true;
    this.ctx.storage.setAlarm(Date.now() + 10_000).catch(() => {});
  }

  async alarm() {
    await this.persistSnapshotNow();
  }

  private getTursoDb(): Client | null {
    if (!this.env?.CONTROL_TURSO_URL || !this.env?.CONTROL_TURSO_AUTH_TOKEN) return null;
    return createClient({
      url: this.env.CONTROL_TURSO_URL,
      authToken: this.env.CONTROL_TURSO_AUTH_TOKEN
    });
  }

  private getBahrainDateKey(): string {
    return new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10);
  }

  private getOrCreateHotStore(storeId: string): HotStoreMetrics {
    const todayKey = this.getBahrainDateKey();
    let cur = this.hotStores.get(storeId);
    if (!cur || cur.todayDateKey !== todayKey) {
      cur = {
        storeId,
        todayBillsCount: cur?.todayDateKey === todayKey ? cur.todayBillsCount : 0,
        todaySalesBhd: cur?.todayDateKey === todayKey ? cur.todaySalesBhd : 0,
        todayDateKey: todayKey,
        dbSizeKb: cur?.dbSizeKb || 0,
        walSizeKb: cur?.walSizeKb || 0,
        eventLoopLagMs: cur?.eventLoopLagMs || 0,
        memoryRssMb: cur?.memoryRssMb || 0,
        outboxPending: cur?.outboxPending || 0,
        voidCount24h: cur?.voidCount24h || 0,
        noSaleDrawerPops24h: cur?.noSaleDrawerPops24h || 0,
        online: cur?.online || false
      };
      this.hotStores.set(storeId, cur);
    }
    return cur;
  }

  private recordAndFanout(frame: StreamEventFrame) {
    const normalized: StreamEventFrame = {
      ...frame,
      timestamp: frame.timestamp || new Date().toISOString()
    };

    if (normalized.type !== 'PONG' && normalized.type !== 'HOT_STATE_SNAPSHOT' && normalized.type !== 'HARDWARE_DELTA') {
      this.recentFeed.unshift(normalized);
      if (this.recentFeed.length > 80) {
        this.recentFeed.length = 80;
      }
    }

    // Update hot store state for telemetry/sales deltas
    if (normalized.storeId && normalized.storeId !== 'GLOBAL') {
      const hot = this.getOrCreateHotStore(normalized.storeId);
      const d = normalized.data || {};
      if (normalized.type === 'SALE_TICK') {
        if (typeof d.todayBillsCount === 'number') hot.todayBillsCount = d.todayBillsCount;
        else hot.todayBillsCount += 1;
        if (typeof d.todaySalesBhd === 'number') hot.todaySalesBhd = d.todaySalesBhd;
        else hot.todaySalesBhd = Number((hot.todaySalesBhd + Number(d.amount || 0)).toFixed(3));
        if (d.invoiceNo) hot.lastInvoiceNo = String(d.invoiceNo);
        hot.lastSaleAt = normalized.timestamp;
        hot.online = true;
      } else if (normalized.type === 'HARDWARE_DELTA') {
        hot.terminalId = String(d.terminalId || hot.terminalId || 'POS-LENOVO-MASTER');
        if (d.dbSizeKb !== undefined) hot.dbSizeKb = Number(d.dbSizeKb);
        if (d.walSizeKb !== undefined) hot.walSizeKb = Number(d.walSizeKb);
        if (d.eventLoopLagMs !== undefined) hot.eventLoopLagMs = Number(d.eventLoopLagMs);
        if (d.memoryRssMb !== undefined) hot.memoryRssMb = Number(d.memoryRssMb);
        if (d.outboxPending !== undefined) hot.outboxPending = Number(d.outboxPending);
        if (d.voidCount24h !== undefined) hot.voidCount24h = Number(d.voidCount24h);
        if (d.noSaleDrawerPops24h !== undefined) hot.noSaleDrawerPops24h = Number(d.noSaleDrawerPops24h);
        if (typeof d.todayBillsCount === 'number') hot.todayBillsCount = d.todayBillsCount;
        if (typeof d.todaySalesBhd === 'number') hot.todaySalesBhd = d.todaySalesBhd;
        if (d.lastInvoiceNo) hot.lastInvoiceNo = String(d.lastInvoiceNo);
        if (d.lastSaleAt) hot.lastSaleAt = String(d.lastSaleAt);
        hot.lastHeartbeatAt = normalized.timestamp;
        hot.online = true;
      }
    }

    if (normalized.type !== 'PONG' && normalized.type !== 'HOT_STATE_SNAPSHOT') {
      this.scheduleSnapshotPersist();
    }

    const json = JSON.stringify(normalized);
    const founderSockets = this.ctx.getWebSockets('founder');
    for (const ws of founderSockets) {
      try {
        const att = (ws.deserializeAttachment() as FounderAttachment | null) || {
          role: 'founder',
          email: '',
          epoch: 1,
          scope: 'global',
          connectedAt: 0
        };
        if (
          att.scope === 'global' ||
          normalized.storeId === 'GLOBAL' ||
          att.scope === normalized.storeId
        ) {
          ws.send(json);
        }
      } catch {
        try {
          ws.close(1011, 'Stream send failure');
        } catch {}
      }
    }

    if (this.sseControllers.size > 0) {
      const ssePayload = this.encoder.encode(`event: telemetry\ndata: ${json}\n\n`);
      for (const client of Array.from(this.sseControllers)) {
        try {
          if (
            client.scope === 'global' ||
            normalized.storeId === 'GLOBAL' ||
            client.scope === normalized.storeId
          ) {
            client.ctrl.enqueue(ssePayload);
          }
        } catch {
          this.sseControllers.delete(client);
        }
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // 1. Founder Live Console WebSocket Upgrade (Authenticated before reaching DO)
    if (url.pathname.endsWith('/ws-founder') && request.headers.get('Upgrade') === 'websocket') {
      const email = url.searchParams.get('email') || 'founder';
      const epoch = Number(url.searchParams.get('epoch') || 1);
      const scope = url.searchParams.get('scope') || 'global';

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);

      this.ctx.acceptWebSocket(server, ['founder']);
      const attachment: FounderAttachment = {
        role: 'founder',
        email,
        epoch,
        scope,
        connectedAt: Date.now()
      };
      server.serializeAttachment(attachment);

      const storeSockets = this.ctx.getWebSockets('store');
      server.send(
        JSON.stringify({
          type: 'HOT_STATE_SNAPSHOT',
          storeId: 'GLOBAL',
          data: {
            hotStores: Object.fromEntries(this.hotStores),
            recentFeed: this.recentFeed.slice(0, 40),
            connectedStores: storeSockets.length
          },
          timestamp: new Date().toISOString()
        })
      );

      return new Response(null, { status: 101, webSocket: client });
    }

    // 2. Store Master Persistent Bi-Directional Uplink WebSocket
    if (url.pathname.endsWith('/ws-store') && request.headers.get('Upgrade') === 'websocket') {
      const storeId = url.searchParams.get('storeId') || 'store_askar_01';
      const terminalId = url.searchParams.get('terminalId') || 'POS-LENOVO-MASTER';

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);

      this.ctx.acceptWebSocket(server, ['store', `store:${storeId}`]);
      const attachment: StoreAttachment = {
        role: 'store',
        storeId,
        terminalId,
        connectedAt: Date.now()
      };
      server.serializeAttachment(attachment);

      const hot = this.getOrCreateHotStore(storeId);
      hot.online = true;
      hot.terminalId = terminalId;

      this.recordAndFanout({
        type: 'STORE_ONLINE',
        storeId,
        severity: 'INFO',
        title: `${terminalId} Uplink Connected`,
        summary: `Persistent <50ms bi-directional store uplink active`,
        data: { terminalId, connected: true },
        timestamp: new Date().toISOString()
      });

      return new Response(null, { status: 101, webSocket: client });
    }

    // 3. SSE Fallback Stream for Founder Console
    if (url.pathname.endsWith('/sse')) {
      const scope = url.searchParams.get('scope') || 'global';
      const encoder = this.encoder;
      let regEntry: { ctrl: ReadableStreamDefaultController<Uint8Array>; scope: string } | null = null;
      const storeSockets = this.ctx.getWebSockets('store');

      const stream = new ReadableStream<Uint8Array>({
        start: (ctrl) => {
          regEntry = { ctrl, scope };
          this.sseControllers.add(regEntry);
          const snap = JSON.stringify({
            type: 'HOT_STATE_SNAPSHOT',
            storeId: 'GLOBAL',
            data: {
              hotStores: Object.fromEntries(this.hotStores),
              recentFeed: this.recentFeed.slice(0, 40),
              connectedStores: storeSockets.length
            },
            timestamp: new Date().toISOString()
          });
          ctrl.enqueue(encoder.encode(`event: telemetry\ndata: ${snap}\n\n`));
        },
        cancel: () => {
          if (regEntry) this.sseControllers.delete(regEntry);
        }
      });

      return new Response(stream, {
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive'
        }
      });
    }

    // 4. Internal Broadcast Emit (/emit)
    if (request.method === 'POST' && url.pathname.endsWith('/emit')) {
      const frame = (await request.json().catch(() => null)) as StreamEventFrame | null;
      if (!frame || !frame.type) {
        return Response.json({ ok: false, error: 'Invalid frame' }, { status: 400 });
      }
      this.recordAndFanout(frame);
      return Response.json({
        ok: true,
        foundersNotified: this.ctx.getWebSockets('founder').length
      });
    }

    // 5. Internal Instant Ed25519 Signed Command Push Down (/push-command)
    if (request.method === 'POST' && url.pathname.endsWith('/push-command')) {
      const body = (await request.json().catch(() => ({}))) as { storeId?: string; command?: any };
      const storeId = String(body?.storeId || '');
      const command = body?.command;
      if (!storeId || !command) {
        return Response.json({ ok: false, pushedCount: 0 }, { status: 400 });
      }

      const storeSockets = this.ctx.getWebSockets(`store:${storeId}`);
      const frameJson = JSON.stringify({ type: 'SIGNED_COMMAND', command });
      let pushedCount = 0;
      for (const ws of storeSockets) {
        try {
          ws.send(frameJson);
          pushedCount++;
        } catch {}
      }

      if (pushedCount > 0 && command.id) {
        const db = this.getTursoDb();
        if (db) {
          db.execute({
            sql: `UPDATE ControlCommandQueue SET status = 'DELIVERED' WHERE id = ? AND status = 'PENDING'`,
            args: [String(command.id)]
          }).catch(() => {});
        }
      }

      this.recordAndFanout({
        type: 'COMMAND_DISPATCHED',
        storeId,
        severity: 'MEDIUM',
        title: `Ed25519 Command -> ${storeId}`,
        summary: `${command.commandType} (${pushedCount > 0 ? 'pushed live via WS' : 'queued for poll'})`,
        data: { commandId: command.id, commandType: command.commandType, pushedCount },
        timestamp: new Date().toISOString()
      });

      return Response.json({ ok: true, pushedCount });
    }

    // 6. Instant Panic-Revoke Termination (/panic-revoke)
    if (request.method === 'POST' && url.pathname.endsWith('/panic-revoke')) {
      const founderSockets = this.ctx.getWebSockets('founder');
      let closedCount = 0;
      for (const ws of founderSockets) {
        try {
          ws.close(4001, 'Session revoked by Founder Panic Switch');
          closedCount++;
        } catch {}
      }
      for (const sse of Array.from(this.sseControllers)) {
        try {
          sse.ctrl.close();
        } catch {}
        this.sseControllers.delete(sse);
      }
      return Response.json({ ok: true, closedCount });
    }

    // 7. Hot-State Query (/hot-state)
    if (url.pathname.endsWith('/hot-state')) {
      return Response.json({
        ok: true,
        hotStores: Object.fromEntries(this.hotStores),
        recentFeed: this.recentFeed.slice(0, 40),
        connectedStores: this.ctx.getWebSockets('store').length,
        connectedFounders: this.ctx.getWebSockets('founder').length
      });
    }

    return Response.json({ ok: true, service: 'ControlStreamHub' });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    try {
      const text = typeof message === 'string' ? message : new TextDecoder().decode(message);
      const parsed = JSON.parse(text);
      const att = ws.deserializeAttachment() as HubAttachment | null;
      if (!att) return;

      if (att.role === 'founder') {
        if (parsed?.type === 'PING') {
          ws.send(JSON.stringify({ type: 'PONG', storeId: 'GLOBAL', timestamp: new Date().toISOString() }));
          return;
        }
        if (parsed?.type === 'SET_SCOPE' && typeof parsed.scope === 'string') {
          ws.serializeAttachment({ ...att, scope: parsed.scope.slice(0, 64) });
          return;
        }
        return;
      }

      if (att.role === 'store') {
        const storeId = att.storeId;
        const events = Array.isArray(parsed?.batch) ? parsed.batch : [parsed];

        for (const ev of events) {
          if (!ev?.type) continue;

          if (ev.type === 'PING') {
            ws.send(JSON.stringify({ type: 'PONG', timestamp: new Date().toISOString() }));
            continue;
          }

          if (ev.type === 'SALE_TICK' || ev.type === 'DRAWER_POP' || ev.type === 'HARDWARE_DELTA') {
            this.recordAndFanout({
              type: ev.type,
              storeId,
              severity: ev.type === 'DRAWER_POP' ? 'MEDIUM' : 'INFO',
              title:
                ev.type === 'SALE_TICK'
                  ? `Sale ${ev.data?.invoiceNo || ''}`
                  : ev.type === 'DRAWER_POP'
                  ? 'No-Sale Drawer Pop'
                  : `${att.terminalId} Metrics`,
              summary:
                ev.type === 'SALE_TICK'
                  ? `BD ${Number(ev.data?.amount || 0).toFixed(3)} (${ev.data?.paymentType || 'CASH'})`
                  : ev.summary || ev.type,
              data: ev.data || {},
              timestamp: ev.timestamp || new Date().toISOString()
            });

            // Selective Cold Write: persist TerminalHeartbeat only when flagged (every 5m or anomaly)
            if (ev.type === 'HARDWARE_DELTA' && ev.persistDb) {
              const db = this.getTursoDb();
              const d = ev.data || {};
              if (db) {
                db.execute({
                  sql: `INSERT INTO ControlTerminalNode (
                          id, storeId, terminalId, hostname, deviceModel, lanIp, tailscaleIp, appVersion,
                          dbSizeKb, walSizeKb, eventLoopLagMs, memoryRssMb, outboxPending,
                          printerStatus, nfcStatus, voidCount24h, noSaleDrawerPops24h, flaggedCashiers24h,
                          status, lastSeenAt
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ONLINE', CURRENT_TIMESTAMP)
                        ON CONFLICT(storeId, terminalId) DO UPDATE SET
                          hostname = excluded.hostname, deviceModel = excluded.deviceModel,
                          lanIp = excluded.lanIp, tailscaleIp = excluded.tailscaleIp,
                          appVersion = excluded.appVersion, dbSizeKb = excluded.dbSizeKb,
                          walSizeKb = excluded.walSizeKb, eventLoopLagMs = excluded.eventLoopLagMs,
                          memoryRssMb = excluded.memoryRssMb, outboxPending = excluded.outboxPending,
                          voidCount24h = excluded.voidCount24h, noSaleDrawerPops24h = excluded.noSaleDrawerPops24h,
                          flaggedCashiers24h = excluded.flaggedCashiers24h, status = 'ONLINE', lastSeenAt = CURRENT_TIMESTAMP`,
                  args: [
                    `${storeId}::${d.terminalId || att.terminalId}`,
                    storeId,
                    String(d.terminalId || att.terminalId),
                    String(d.hostname || ''),
                    String(d.deviceModel || 'Lenovo Master'),
                    String(d.lanIp || ''),
                    String(d.tailscaleIp || ''),
                    String(d.appVersion || ''),
                    Number(d.dbSizeKb || 0),
                    Number(d.walSizeKb || 0),
                    Number(d.eventLoopLagMs || 0),
                    Number(d.memoryRssMb || 0),
                    Number(d.outboxPending || 0),
                    String(d.printerStatus || 'ACTIVE'),
                    String(d.nfcStatus || 'ACTIVE'),
                    Number(d.voidCount24h || 0),
                    Number(d.noSaleDrawerPops24h || 0),
                    Number(d.flaggedCashiers24h || 0)
                  ]
                }).catch(() => {});
                db.execute({
                  sql: `UPDATE ControlStore SET lastHeartbeatAt = CURRENT_TIMESTAMP, updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
                  args: [storeId]
                }).catch(() => {});
              }
            }
            continue;
          }

          if (ev.type === 'COMMAND_ACK') {
            const db = this.getTursoDb();
            const status = ev.status === 'FAILED' ? 'FAILED' : 'EXECUTED';
            const resultJson = JSON.stringify(ev.result || {}).slice(0, 2000);
            if (db && ev.commandId) {
              db.execute({
                sql: `UPDATE ControlCommandQueue SET status = ?, resultJson = ?, ackedAt = CURRENT_TIMESTAMP WHERE id = ? AND storeId = ?`,
                args: [status, resultJson, String(ev.commandId), storeId]
              }).catch(() => {});
            }
            this.recordAndFanout({
              type: 'COMMAND_ACK',
              storeId,
              severity: status === 'FAILED' ? 'HIGH' : 'INFO',
              title: `Command ${status}`,
              summary: `${ev.commandType || ev.commandId}: ${resultJson.slice(0, 120)}`,
              data: { commandId: ev.commandId, status, result: ev.result || {} },
              timestamp: new Date().toISOString()
            });
            continue;
          }

          if (ev.type === 'SIEM_EVENT') {
            const db = this.getTursoDb();
            if (db) {
              db.execute({
                sql: `INSERT INTO SecuritySiemEvent (id, storeId, actor, eventType, severity, sourceIp, summary, detailsJson)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                args: [
                  `siem_${crypto.randomUUID()}`,
                  storeId,
                  String(ev.actor || att.terminalId),
                  String(ev.eventType || 'SECURITY_EVENT'),
                  String(ev.severity || 'MEDIUM'),
                  String(ev.sourceIp || ''),
                  String(ev.summary || ''),
                  JSON.stringify(ev.details || {}).slice(0, 1600)
                ]
              }).catch(() => {});
            }
            this.recordAndFanout({
              type: 'SIEM_EVENT',
              storeId,
              severity: ev.severity || 'MEDIUM',
              title: ev.eventType || 'SIEM_EVENT',
              summary: ev.summary || '',
              data: ev.details || {},
              timestamp: new Date().toISOString()
            });
          }
        }
      }
    } catch {
      // Ignore malformed client frames cleanly
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string) {
    try {
      const att = ws.deserializeAttachment() as HubAttachment | null;
      if (att?.role === 'store') {
        const remaining = this.ctx.getWebSockets(`store:${att.storeId}`).length;
        if (remaining <= 1) {
          const hot = this.hotStores.get(att.storeId);
          if (hot) hot.online = false;
        }
      }
      ws.close(code, reason);
    } catch {}
  }

  async webSocketError(ws: WebSocket) {
    try {
      ws.close(1011, 'WebSocket error');
    } catch {}
  }
}
