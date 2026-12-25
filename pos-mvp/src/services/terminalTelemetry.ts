import { getResilientApiCandidates } from '../utils/apiConfig.ts';
import { getRegionalIsoString } from '../utils/time.ts';

function resolveClientTerminalId(): string {
  try {
    if (typeof localStorage !== 'undefined') {
      const saved = localStorage.getItem('terminal_id');
      if (saved && saved.trim()) return saved.trim();
      const isF100 =
        (typeof navigator !== 'undefined' && navigator.userAgent.includes('F100')) ||
        localStorage.getItem('f100_default_mode') === 'true' ||
        localStorage.getItem('f100_active_mode') === 'pos' ||
        localStorage.getItem('f100_active_mode') === 'pim';
      return isF100 ? 'T2' : 'T1';
    }
  } catch {}
  return 'T1';
}

const TELEMETRY_QUEUE_KEY = 'askar_terminal_telemetry_queue_v1';
const SESSION_ID_KEY = 'askar_terminal_session_id_v1';
const MAX_LOCAL_QUEUE = 2500;
const BATCH_SIZE = 25;

let activeTraceId: string | null = null;
let activeTraceExpiresAt = 0;

export function startTerminalTrace(prefix = 'trc'): string {
  const id = `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  activeTraceId = id;
  activeTraceExpiresAt = Date.now() + 3 * 60_000;
  return id;
}

export function getActiveTerminalTraceId(): string | null {
  if (!activeTraceId) return null;
  if (Date.now() > activeTraceExpiresAt) {
    activeTraceId = null;
    return null;
  }
  return activeTraceId;
}

export type TerminalEventStatus = 'INFO' | 'SUCCESS' | 'BLOCKED' | 'WARN' | 'ERROR';

export interface TerminalActionEventInput {
  eventType: string;
  actionLabel?: string | null;
  screen?: string | null;
  customerId?: string | null;
  customerName?: string | null;
  messId?: string | null;
  messName?: string | null;
  invoiceNo?: string | null;
  amount?: number | null;
  status?: TerminalEventStatus;
  traceId?: string | null;
  details?: Record<string, any> | null;
}

export interface QueuedTerminalActionEvent extends TerminalActionEventInput {
  id: string;
  terminalId: string;
  sessionId: string;
  appVersion: string;
  clientTs: string;
  traceId?: string | null;
  detailsJson?: string | null;
}

export interface GlobalAuditContextSnapshot {
  screen?: string;
  customerId?: string | null;
  customerName?: string | null;
  messId?: string | null;
  messName?: string | null;
  amount?: number | null;
  itemCount?: number;
}

let inMemoryQueue: QueuedTerminalActionEvent[] | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let isFlushing = false;
let listenersInstalled = false;

function getSessionId(): string {
  if (typeof window === 'undefined' || typeof sessionStorage === 'undefined') {
    return 'sess_node';
  }
  try {
    let existing = sessionStorage.getItem(SESSION_ID_KEY);
    if (!existing) {
      existing = `sess_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      sessionStorage.setItem(SESSION_ID_KEY, existing);
    }
    return existing;
  } catch {
    return 'sess_fallback';
  }
}

function getAppVersion(): string {
  try {
    return (typeof window !== 'undefined' && (window as any).__ASKAR_APP_VERSION) || '1.4.2-blackbox';
  } catch {
    return '1.4.2-blackbox';
  }
}

function loadQueue(): QueuedTerminalActionEvent[] {
  if (inMemoryQueue) return inMemoryQueue;
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') {
    inMemoryQueue = [];
    return inMemoryQueue;
  }
  try {
    const raw = localStorage.getItem(TELEMETRY_QUEUE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    inMemoryQueue = Array.isArray(parsed) ? parsed : [];
  } catch {
    inMemoryQueue = [];
  }
  return inMemoryQueue;
}

function isCriticalEventType(ev: QueuedTerminalActionEvent): boolean {
  const t = String(ev?.eventType || '');
  return (
    t !== 'UI_CLICK' &&
    t !== 'UI_HOTKEY'
  );
}

function saveQueue(next: QueuedTerminalActionEvent[]): void {
  let capped = next;
  if (next.length > MAX_LOCAL_QUEUE) {
    // Drop oldest non-critical UI clicks first so zero financial/NFC/error events are lost offline
    const excess = next.length - MAX_LOCAL_QUEUE;
    let dropped = 0;
    const filtered: QueuedTerminalActionEvent[] = [];
    for (const item of next) {
      if (dropped < excess && !isCriticalEventType(item)) {
        dropped++;
        continue;
      }
      filtered.push(item);
    }
    capped = filtered.length > MAX_LOCAL_QUEUE ? filtered.slice(filtered.length - MAX_LOCAL_QUEUE) : filtered;
  }
  inMemoryQueue = capped;
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(TELEMETRY_QUEUE_KEY, JSON.stringify(capped));
  } catch {
    // Drop oldest half if localStorage quota is full so UI never throws
    try {
      inMemoryQueue = capped.slice(Math.floor(capped.length / 2));
      localStorage.setItem(TELEMETRY_QUEUE_KEY, JSON.stringify(inMemoryQueue));
    } catch {}
  }
}

function makeEventId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `tal_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
  }
  return `tal_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function getPendingTelemetryCount(): number {
  return loadQueue().length;
}

/**
 * Flush queued terminal click/action logs cleanly to Lenovo (LAN first) or Cloudflare Edge fallback.
 */
export async function flushTerminalTelemetry(forceAll = false): Promise<number> {
  if (isFlushing || typeof fetch !== 'function') return 0;
  const queue = loadQueue();
  if (queue.length === 0) return 0;

  isFlushing = true;
  let shipped = 0;

  try {
    const candidates = getResilientApiCandidates();
    if (!candidates || candidates.length === 0) return 0;

    let remaining = [...queue];
    const rounds = forceAll ? Math.ceil(remaining.length / BATCH_SIZE) : 1;

    for (let r = 0; r < rounds && remaining.length > 0; r++) {
      const batch = remaining.slice(0, BATCH_SIZE);
      let ok = false;

      for (const base of candidates) {
        try {
          const res = await fetch(`${base}/api/telemetry/actions`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-pos-client': 'store-pos'
            },
            body: JSON.stringify({ events: batch }),
            signal: AbortSignal.timeout(base.includes('.workers.dev') ? 3500 : 2500)
          });
          const ct = (res.headers.get('content-type') || '').toLowerCase();
          if (res.ok && ct.includes('application/json')) {
            const parsed = await res.json().catch(() => null);
            if (parsed && parsed.success === true) {
              ok = true;
              break;
            }
          }
        } catch {}
      }

      if (!ok) break;

      const sentIds = new Set(batch.map((b) => b.id));
      remaining = loadQueue().filter((item) => !sentIds.has(item.id));
      saveQueue(remaining);
      shipped += batch.length;
    }

    if (!forceAll && loadQueue().length > 0 && typeof window !== 'undefined') {
      scheduleTelemetryFlush(750);
    }

    return shipped;
  } finally {
    isFlushing = false;
  }
}

function scheduleTelemetryFlush(delayMs = 3500): void {
  if (typeof window === 'undefined') return;
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushTerminalTelemetry(false);
  }, delayMs);
}

/**
 * Record a structured cashier or terminal event into the offline-proof blackbox queue.
 * Never throws and never adds noticeable latency to checkout flows.
 */
export function logTerminalAction(input: TerminalActionEventInput): QueuedTerminalActionEvent | null {
  try {
    if (!input || !input.eventType) return null;
    const isCritical =
      input.eventType.startsWith('CHECKOUT_') ||
      input.eventType.startsWith('NFC_') ||
      input.eventType.startsWith('CREDIT_LIMIT_') ||
      input.eventType.startsWith('OFFLINE_') ||
      input.status === 'ERROR' ||
      input.status === 'BLOCKED';

    const traceId = input.traceId || (isCritical ? getActiveTerminalTraceId() : null);
    const mergedDetails =
      traceId && (!input.details || !input.details.traceId)
        ? { ...(input.details || {}), traceId }
        : input.details || null;

    const record: QueuedTerminalActionEvent = {
      ...input,
      id: makeEventId(),
      terminalId: resolveClientTerminalId(),
      sessionId: getSessionId(),
      appVersion: getAppVersion(),
      status: input.status || 'INFO',
      traceId,
      clientTs: getRegionalIsoString(),
      detailsJson: mergedDetails ? JSON.stringify(mergedDetails).slice(0, 4000) : null
    };

    const next = [...loadQueue(), record];
    saveQueue(next);
    scheduleTelemetryFlush(isCritical ? 350 : 3500);
    return record;
  } catch {
    return null;
  }
}

function extractReadableElementLabel(el: HTMLElement): string {
  const explicit =
    el.getAttribute('data-audit-label') ||
    el.getAttribute('aria-label') ||
    el.getAttribute('title');
  if (explicit && explicit.trim()) return explicit.trim().slice(0, 140);

  const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
  if (text) return text.slice(0, 140);

  const idOrName = el.id || el.getAttribute('name') || el.tagName;
  return String(idOrName || 'BUTTON').slice(0, 140);
}

/**
 * Install passive global capture-phase listeners so every button click and POS hotkey
 * across Sunmi / counter terminals is logged automatically without wrapping 100s of handlers.
 */
export function installGlobalClickAndHotkeyAudit(getContext: () => GlobalAuditContextSnapshot): () => void {
  if (typeof document === 'undefined' || typeof window === 'undefined' || listenersInstalled) {
    return () => {};
  }
  listenersInstalled = true;

  const onClick = (ev: MouseEvent) => {
    try {
      const target = ev.target as HTMLElement | null;
      if (!target || typeof target.closest !== 'function') return;
      const actionable = target.closest(
        'button, [role="button"], a[href], input[type="button"], input[type="submit"], [data-audit-label]'
      ) as HTMLElement | null;
      if (!actionable) return;

      const ctx = getContext() || {};
      const label = extractReadableElementLabel(actionable);
      logTerminalAction({
        eventType: 'UI_CLICK',
        actionLabel: label,
        screen: ctx.screen || 'pos',
        customerId: ctx.customerId || null,
        customerName: ctx.customerName || null,
        messId: ctx.messId || null,
        messName: ctx.messName || null,
        amount: ctx.amount ?? null,
        status: 'INFO',
        details: {
          tag: actionable.tagName.toLowerCase(),
          elementId: actionable.id || undefined,
          disabled: Boolean((actionable as HTMLButtonElement).disabled),
          itemCount: ctx.itemCount ?? undefined
        }
      });
    } catch {}
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    try {
      const key = ev.key;
      const isHotKey = /^F([1-9]|1[0-2])$/.test(key) || key === 'Escape';
      if (!isHotKey) return;

      const ctx = getContext() || {};
      logTerminalAction({
        eventType: 'UI_HOTKEY',
        actionLabel: `Key [${key}]`,
        screen: ctx.screen || 'pos',
        customerId: ctx.customerId || null,
        customerName: ctx.customerName || null,
        messId: ctx.messId || null,
        messName: ctx.messName || null,
        amount: ctx.amount ?? null,
        status: 'INFO',
        details: { key, itemCount: ctx.itemCount ?? undefined }
      });
    } catch {}
  };

  const onOnline = () => {
    void flushTerminalTelemetry(true);
  };

  const onVisibilityChange = () => {
    if (document.visibilityState === 'visible' && getPendingTelemetryCount() > 0) {
      void flushTerminalTelemetry(true);
    }
  };

  const onPageHide = () => {
    try {
      const pending = loadQueue();
      if (pending.length === 0 || typeof navigator?.sendBeacon !== 'function') return;
      const candidates = getResilientApiCandidates();
      const base = candidates?.[0];
      if (!base) return;
      const batch = pending.slice(0, BATCH_SIZE);
      navigator.sendBeacon(
        `${base}/api/telemetry/actions`,
        new Blob([JSON.stringify({ events: batch })], { type: 'application/json' })
      );
    } catch {}
  };

  document.addEventListener('click', onClick, { capture: true, passive: true });
  window.addEventListener('keydown', onKeyDown, { capture: true, passive: true });
  window.addEventListener('online', onOnline);
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('pagehide', onPageHide);

  const periodicInterval = setInterval(() => {
    if (getPendingTelemetryCount() > 0) {
      void flushTerminalTelemetry(false);
    }
  }, 180000);

  return () => {
    listenersInstalled = false;
    document.removeEventListener('click', onClick, { capture: true });
    window.removeEventListener('keydown', onKeyDown, { capture: true });
    window.removeEventListener('online', onOnline);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('pagehide', onPageHide);
    clearInterval(periodicInterval);
  };
}
