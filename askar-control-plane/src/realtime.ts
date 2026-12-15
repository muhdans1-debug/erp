import { getControlApiBase } from './api';

export type StreamConnectionMode = 'LIVE_WS' | 'LIVE_SSE' | 'RECONNECTING' | 'DISCONNECTED';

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
  walSizeMb?: number;
  diskFreeGb?: number | null;
  ramFreeMb?: number | null;
  printerPaperOrError?: string | null;
  appUptimeHours?: number | null;
  batteryPct?: number | null;
  wifiRssiDbm?: number | null;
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
    | 'STORE_ONLINE'
    | 'PONG';
  storeId: string;
  severity?: string;
  title?: string;
  summary?: string;
  data?: Record<string, any>;
  timestamp: string;
}

interface ClientCallbacks {
  onStatusChange: (status: StreamConnectionMode) => void;
  onSnapshot: (snapshot: {
    hotStores: Record<string, HotStoreMetrics>;
    recentFeed: StreamEventFrame[];
    connectedStores: number;
  }) => void;
  onBatchEvents: (frames: StreamEventFrame[]) => void;
  onSessionRevoked: () => void;
}

export class ControlStreamClient {
  private token: string;
  private scope: string;
  private callbacks: ClientCallbacks;
  private ws: WebSocket | null = null;
  private sse: EventSource | null = null;
  private disposed = false;
  private attempt = 0;
  private wsFailures = 0;
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private flushTimer: number | null = null;
  private pendingFrames: StreamEventFrame[] = [];

  constructor(token: string, scope: string, callbacks: ClientCallbacks) {
    this.token = token;
    this.scope = scope;
    this.callbacks = callbacks;
  }

  start() {
    this.disposed = false;
    this.flushTimer = window.setInterval(() => this.flushBatch(), 250);
    this.pingTimer = window.setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.send(JSON.stringify({ type: 'PING' }));
        } catch {}
      }
    }, 25000);
    this.connectWebSocket();
  }

  setScope(nextScope: string) {
    this.scope = nextScope;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'SET_SCOPE', scope: nextScope }));
        return;
      } catch {}
    }
    if (this.sse) {
      this.sse.close();
      this.sse = null;
      this.connectSse();
    }
  }

  dispose() {
    this.disposed = true;
    if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
    if (this.pingTimer !== null) window.clearInterval(this.pingTimer);
    if (this.flushTimer !== null) window.clearInterval(this.flushTimer);
    this.flushTimer = null;
    this.pingTimer = null;
    this.reconnectTimer = null;
    if (this.ws) {
      try {
        this.ws.close(1000, 'Client disposed');
      } catch {}
      this.ws = null;
    }
    if (this.sse) {
      this.sse.close();
      this.sse = null;
    }
    this.callbacks.onStatusChange('DISCONNECTED');
  }

  private flushBatch() {
    if (this.pendingFrames.length === 0) return;
    const batch = this.pendingFrames.splice(0, 120);
    this.callbacks.onBatchEvents(batch);
  }

  private handleIncomingJson(raw: string) {
    try {
      const frame = JSON.parse(raw) as StreamEventFrame;
      if (!frame || !frame.type || frame.type === 'PONG') return;
      if (frame.type === 'HOT_STATE_SNAPSHOT' && frame.data) {
        this.callbacks.onSnapshot({
          hotStores: (frame.data.hotStores || {}) as Record<string, HotStoreMetrics>,
          recentFeed: (frame.data.recentFeed || []) as StreamEventFrame[],
          connectedStores: Number(frame.data.connectedStores || 0)
        });
        return;
      }
      this.pendingFrames.push(frame);
      if (this.pendingFrames.length > 250) {
        this.pendingFrames.splice(0, this.pendingFrames.length - 250);
      }
    } catch {
      // Ignore malformed frame
    }
  }

  private connectWebSocket() {
    if (this.disposed || !this.token) return;
    if (this.sse) {
      this.sse.close();
      this.sse = null;
    }

    const base = getControlApiBase();
    const wsBase = base.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
    const url = `${wsBase}/stream?token=${encodeURIComponent(this.token)}&scope=${encodeURIComponent(this.scope)}`;

    try {
      const ws = new WebSocket(url);
      this.ws = ws;
      let opened = false;

      ws.onopen = () => {
        if (this.disposed) return;
        opened = true;
        this.attempt = 0;
        this.wsFailures = 0;
        this.callbacks.onStatusChange('LIVE_WS');
      };

      ws.onmessage = (evt) => {
        if (typeof evt.data === 'string') {
          this.handleIncomingJson(evt.data);
        }
      };

      ws.onclose = (evt) => {
        if (this.disposed) return;
        if (this.ws === ws) this.ws = null;
        if (evt.code === 4001) {
          this.callbacks.onStatusChange('DISCONNECTED');
          this.callbacks.onSessionRevoked();
          return;
        }
        if (!opened) {
          this.wsFailures += 1;
        }
        if (this.wsFailures >= 2 && typeof EventSource !== 'undefined') {
          this.connectSse();
          return;
        }
        this.callbacks.onStatusChange('RECONNECTING');
        this.scheduleReconnect();
      };

      ws.onerror = () => {
        // Handled cleanly in onclose
      };
    } catch {
      this.connectSse();
    }
  }

  private connectSse() {
    if (this.disposed || !this.token || typeof EventSource === 'undefined') return;
    const base = getControlApiBase();
    const url = `${base}/stream?transport=sse&token=${encodeURIComponent(this.token)}&scope=${encodeURIComponent(this.scope)}`;

    try {
      const es = new EventSource(url);
      this.sse = es;
      es.onopen = () => {
        if (this.disposed) return;
        this.attempt = 0;
        this.callbacks.onStatusChange('LIVE_SSE');
      };
      es.addEventListener('telemetry', (evt: MessageEvent) => {
        if (typeof evt.data === 'string') {
          this.handleIncomingJson(evt.data);
        }
      });
      es.onerror = () => {
        if (this.disposed) return;
        this.callbacks.onStatusChange('RECONNECTING');
      };

      // Retry WebSocket upgrade in background after 30s
      if (this.reconnectTimer === null) {
        this.reconnectTimer = window.setTimeout(() => {
          this.reconnectTimer = null;
          if (!this.disposed) {
            this.wsFailures = 0;
            this.connectWebSocket();
          }
        }, 30000);
      }
    } catch {
      this.callbacks.onStatusChange('RECONNECTING');
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect() {
    if (this.disposed || this.reconnectTimer !== null) return;
    const baseMs = Math.min(30000, 1000 * Math.pow(2, Math.min(this.attempt, 5)));
    const jitterMs = Math.round(Math.random() * baseMs * 0.4 + baseMs * 0.6);
    this.attempt += 1;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connectWebSocket();
    }, jitterMs);
  }
}
