import { isApk } from './platform';

const CONTROL_RUM_URL = 'https://askar-control-api.layali-askar-pos.workers.dev/ingest/rum';
const APP_VERSION = '1.4.7';
const recentFingerprints = new Map();
let handlersInstalled = false;

function redactText(val) {
  return String(val || '')
    .replace(/(\+?\d{7,15})/g, '[PHONE]')
    .replace(/(eyJ[a-zA-Z0-9._-]{10,}|Bearer\s+[a-zA-Z0-9._-]+)/gi, '[TOKEN]')
    .slice(0, 400);
}

export function reportClientTelemetry({
  errorType = 'RUNTIME_ERROR',
  message = '',
  stackTop = '',
  httpStatus = null,
  route = null,
  meta = {}
}) {
  try {
    if (typeof window === 'undefined' || !message) return;
    const cleanMsg = redactText(message);
    const cleanRoute = route || (window.location?.pathname || '/').replace(/\/tab\/[^/]+/, '/tab/:id');
    const key = `${errorType}|${cleanRoute}|${cleanMsg.slice(0, 80)}`;
    const now = Date.now();
    const lastSent = recentFingerprints.get(key) || 0;
    if (now - lastSent < 60_000) return;
    recentFingerprints.set(key, now);

    const payload = JSON.stringify({
      app: 'askar-khata-pwa',
      storeId: 'store_askar_01',
      appVersion: `${isApk() ? 'apk' : 'pwa'}-${APP_VERSION}`,
      route: cleanRoute,
      errorType,
      httpStatus,
      message: cleanMsg,
      stackTop: redactText(stackTop),
      meta
    });

    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      const blob = new Blob([payload], { type: 'application/json' });
      if (navigator.sendBeacon(CONTROL_RUM_URL, blob)) return;
    }

    fetch(CONTROL_RUM_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
      keepalive: true
    }).catch(() => {});
  } catch {
    // Telemetry must never break customer UX
  }
}

export function installGlobalTelemetryHandlers() {
  if (typeof window === 'undefined' || handlersInstalled) return;
  handlersInstalled = true;

  window.addEventListener('error', (event) => {
    reportClientTelemetry({
      errorType: 'WINDOW_ERROR',
      message: event?.message || 'Unhandled window error',
      stackTop: event?.error?.stack || `${event?.filename || ''}:${event?.lineno || 0}`
    });
  });

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event?.reason;
    const msg = reason?.message || String(reason || 'Unhandled promise rejection');
    // Ignore benign user abort signals
    if (reason?.name === 'AbortError') return;
    reportClientTelemetry({
      errorType: 'UNHANDLED_REJECTION',
      message: msg,
      stackTop: reason?.stack || ''
    });
  });
}
