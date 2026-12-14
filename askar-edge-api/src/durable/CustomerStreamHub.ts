import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../db.ts';

export interface RealtimeBalanceFrame {
  type?: 'BALANCE_UPDATED' | 'LEDGER_CHANGED' | 'FREEZE_UPDATED' | 'COUNTER_BEACON_NEW' | 'BEACON_STATUS' | 'PONG';
  customerId: string;
  versionMs: number;
  newBalance?: number | null;
  personalBalance?: number | null;
  messShare?: number | null;
  amount?: number | null;
  txType?: string | null;
  invoiceNo?: string | null;
  reference?: string | null;
  messId?: string | null;
  isFrozen?: boolean | null;
  beaconId?: string | null;
  beaconStatus?: string | null;
  terminalId?: string | null;
  item?: any;
  timestamp?: string;
}

interface WsAttachment {
  auth: boolean;
  connectedAt: number;
}

/**
 * Per-Customer Durable Object Real-Time Stream Hub.
 * Supports Cloudflare WebSocket Hibernation API + SSE fallback so
 * Web PWAs (Vercel) and Capacitor Android APKs receive <50ms balance updates.
 */
export class CustomerStreamHub extends DurableObject<Env> {
  private sseControllers = new Set<ReadableStreamDefaultController<Uint8Array>>();
  private encoder = new TextEncoder();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // 1. Internal Emit Endpoint from Edge API or POS Master
    if (request.method === 'POST' && url.pathname.endsWith('/emit')) {
      let frame: RealtimeBalanceFrame;
      try {
        frame = (await request.json()) as RealtimeBalanceFrame;
      } catch {
        return new Response(JSON.stringify({ ok: false, error: 'Invalid JSON payload' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      const nowMs = Date.now();
      const normalizedFrame: RealtimeBalanceFrame = {
        ...frame,
        type: frame.type || 'BALANCE_UPDATED',
        versionMs: Number(frame.versionMs || nowMs),
        timestamp: frame.timestamp || new Date(nowMs).toISOString()
      };

      const fullJson = JSON.stringify(normalizedFrame);
      const signalJson = JSON.stringify(
        normalizedFrame.type === 'BEACON_STATUS'
          ? {
              type: 'BEACON_STATUS',
              customerId: normalizedFrame.customerId,
              versionMs: normalizedFrame.versionMs,
              beaconId: normalizedFrame.beaconId || null,
              beaconStatus: normalizedFrame.beaconStatus || null,
              terminalId: normalizedFrame.terminalId || 'T1',
              timestamp: normalizedFrame.timestamp
            }
          : {
              type: 'LEDGER_CHANGED',
              customerId: normalizedFrame.customerId,
              versionMs: normalizedFrame.versionMs,
              txType: normalizedFrame.txType || null,
              timestamp: normalizedFrame.timestamp
            }
      );

      let wsCount = 0;
      const sockets = this.ctx.getWebSockets();
      for (const ws of sockets) {
        try {
          const att = (ws.deserializeAttachment() as WsAttachment | null) || { auth: false };
          ws.send(att.auth ? fullJson : signalJson);
          wsCount++;
        } catch {
          try {
            ws.close(1011, 'Send failed');
          } catch {}
        }
      }

      let sseCount = 0;
      if (this.sseControllers.size > 0) {
        const sseChunk = this.encoder.encode(`event: balance\ndata: ${signalJson}\n\n`);
        for (const ctrl of Array.from(this.sseControllers)) {
          try {
            ctrl.enqueue(sseChunk);
            sseCount++;
          } catch {
            this.sseControllers.delete(ctrl);
          }
        }
      }

      return new Response(
        JSON.stringify({
          ok: true,
          deliveredWebSockets: wsCount,
          deliveredSse: sseCount,
          versionMs: normalizedFrame.versionMs
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store'
          }
        }
      );
    }

    // 2. WebSocket Upgrade (Primary Transport for PWA & Capacitor APK)
    const upgradeHeader = request.headers.get('Upgrade');
    if (upgradeHeader && upgradeHeader.toLowerCase() === 'websocket') {
      const isAuth = request.headers.get('x-stream-auth') === '1';
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);

      this.ctx.acceptWebSocket(server);
      const attachment: WsAttachment = { auth: isAuth, connectedAt: Date.now() };
      server.serializeAttachment(attachment);

      try {
        server.send(
          JSON.stringify({
            type: 'STREAM_READY',
            auth: isAuth,
            versionMs: Date.now()
          })
        );
      } catch {}

      return new Response(null, {
        status: 101,
        webSocket: client
      });
    }

    // 3. Server-Sent Events (SSE) Fallback for Proxies Blocking WebSockets
    if (request.method === 'GET' && url.pathname.endsWith('/sse')) {
      const isAuth = request.headers.get('x-stream-auth') === '1';
      let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => {
          controllerRef = controller;
          this.sseControllers.add(controller);
          try {
            controller.enqueue(
              this.encoder.encode(
                `event: ready\ndata: ${JSON.stringify({ type: 'STREAM_READY', auth: isAuth, versionMs: Date.now() })}\n\n`
              )
            );
          } catch {}
        },
        cancel: () => {
          if (controllerRef) {
            this.sseControllers.delete(controllerRef);
          }
        }
      });

      return new Response(stream, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
          Connection: 'keep-alive',
          'Access-Control-Allow-Origin': '*'
        }
      });
    }

    return new Response(
      JSON.stringify({
        ok: true,
        sockets: this.ctx.getWebSockets().length,
        sse: this.sseControllers.size
      }),
      {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store'
        }
      }
    );
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    try {
      const text = typeof message === 'string' ? message : new TextDecoder().decode(message);
      if (text === 'PING' || text.includes('"PING"')) {
        ws.send(JSON.stringify({ type: 'PONG', versionMs: Date.now() }));
      }
    } catch {}
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code || 1000, reason || 'Closed');
    } catch {}
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close(1011, 'Socket error');
    } catch {}
  }
}
