const CONTROL_RUM_URL = 'https://askar-control-api.layali-askar-pos.workers.dev/ingest/rum';
const APP_VERSION = 'pos-2026.12.07';
const recentMap = new Map<string, number>();
let installed = false;

export function reportPosUiError(errorType: string, message: string, stackTop = '') {
  try {
    if (typeof window === 'undefined' || !message) return;
    const cleanMsg = String(message).slice(0, 400);
    const key = `${errorType}|${cleanMsg.slice(0, 80)}`;
    const now = Date.now();
    if (now - (recentMap.get(key) || 0) < 60_000) return;
    recentMap.set(key, now);

    const payload = JSON.stringify({
      app: 'pos-web',
      storeId: 'store_askar_01',
      appVersion: APP_VERSION,
      route: window.location?.pathname || '/',
      errorType,
      message: cleanMsg,
      stackTop: String(stackTop || '').slice(0, 500)
    });

    if (navigator?.sendBeacon) {
      navigator.sendBeacon(CONTROL_RUM_URL, new Blob([payload], { type: 'application/json' }));
      return;
    }
    fetch(CONTROL_RUM_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
      keepalive: true
    }).catch(() => {});
  } catch {
    // Non-blocking
  }
}

export function installPosTelemetryHandlers() {
  if (typeof window === 'undefined' || installed) return;
  installed = true;

  window.addEventListener('error', (event) => {
    reportPosUiError(
      'POS_WINDOW_ERROR',
      event?.message || 'Unhandled POS UI error',
      event?.error?.stack || ''
    );
  });

  window.addEventListener('unhandledrejection', (event) => {
    const reason: any = event?.reason;
    if (reason?.name === 'AbortError') return;
    reportPosUiError(
      'POS_UNHANDLED_REJECTION',
      reason?.message || String(reason || 'Unhandled POS promise rejection'),
      reason?.stack || ''
    );
  });
}
