import { Capacitor, registerPlugin } from '@capacitor/core';
import { verifyAsync } from '@noble/ed25519';
import { getActiveStoreId, getApiBaseUrl } from './apiConfig';
import { syncCapgoOtaChannel } from './otaUpdater';
import { logTerminalAction } from '../services/terminalTelemetry';

const AskarMdm = registerPlugin<any>('AskarMdm');

const CONTROL_PLANE_URL = (
  (import.meta as any).env?.VITE_CONTROL_PLANE_URL ||
  'https://askar-control-api.layali-askar-pos.workers.dev'
).replace(/\/+$/, '');

// Mirrors pos-mvp/services/controlPublicKey.js (Public Key ONLY — safe in client bundles)
const CONTROL_PUBLIC_KEY_SPKI_B64: Record<string, string> = {
  k1: 'MCowBQYDK2VwAyEAv1gRmryckAkwYM0Aq8SB8Piwrhkzg5ruzBFZ5yzb7rY='
};

const DEFAULT_ALLOWED_ARTIFACT_HOSTS = new Set([
  'askar-control-api.layali-askar-pos.workers.dev',
  'askar-master.tail8d0b17.ts.net',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'askar-pos-mvp.vercel.app',
  'releases.askarpos.com'
]);

const LOG_BUFFER: string[] = [];
const SEEN_NONCES = new Set<string>();
let started = false;
let ws: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let wsPingTimer: ReturnType<typeof setInterval> | null = null;
let logTailTimer: ReturnType<typeof setInterval> | null = null;
let logTailExpiresAt = 0;
let lastFlushedLogIdx = 0;
let connectAttempt = 0;
let syncedServerEpochOffsetMs = 0;
let checkoutBusyFn: () => boolean = () => false;

function pushRingLog(level: string, msg: string) {
  const line = `[${new Date().toISOString()}] [${level}] ${msg}`.slice(0, 600);
  LOG_BUFFER.push(line);
  if (LOG_BUFFER.length > 120) {
    LOG_BUFFER.shift();
    if (lastFlushedLogIdx > 0) lastFlushedLogIdx--;
  }
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function extractRawEd25519Key(spkiB64: string): Uint8Array {
  const der = base64ToBytes(spkiB64);
  return der.length >= 32 ? der.slice(der.length - 32) : der;
}

function validateArtifactOrigin(rawUrl: unknown): { ok: boolean; url?: string; error?: string } {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return { ok: false, error: 'Missing artifact URL' };
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return { ok: false, error: 'HTTPS artifact URL required' };
    const host = parsed.hostname.toLowerCase();
    const isR2 = host.endsWith('.r2.dev') || host.endsWith('.r2.cloudflarestorage.com');
    if (!DEFAULT_ALLOWED_ARTIFACT_HOSTS.has(host) && !isR2) {
      return { ok: false, error: `Untrusted artifact host: ${host}` };
    }
    return { ok: true, url: parsed.toString() };
  } catch {
    return { ok: false, error: 'Invalid artifact URL' };
  }
}

export function getSavedTerminalSeatToken(): string {
  try {
    return (localStorage.getItem('askar_terminal_seat_token') || '').trim();
  } catch {
    return '';
  }
}

export function getSavedTerminalId(): string {
  try {
    const explicit = (localStorage.getItem('askar_terminal_id') || '').trim();
    if (explicit) return explicit;
    let devId = (
      localStorage.getItem('askar_pos_device_id') ||
      localStorage.getItem('askar_device_id') ||
      ''
    ).trim();
    if (!devId) {
      const prefix = Capacitor.isNativePlatform() ? 'SUNMI' : 'WEB';
      devId = `${prefix}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
    }
    localStorage.setItem('askar_pos_device_id', devId);
    localStorage.setItem('askar_device_id', devId);
    localStorage.setItem('askar_terminal_id', devId);
    return devId;
  } catch {
    return 'ANDROID-POS-01';
  }
}

export function saveTerminalMdmBinding(seatToken?: string | null, terminalId?: string | null) {
  try {
    let changed = false;
    if (seatToken && seatToken.trim()) {
      localStorage.setItem('askar_terminal_seat_token', seatToken.trim());
      changed = true;
    }
    if (terminalId && terminalId.trim()) {
      const cleanId = terminalId.trim();
      localStorage.setItem('askar_terminal_id', cleanId);
      localStorage.setItem('askar_pos_device_id', cleanId);
      localStorage.setItem('askar_device_id', cleanId);
      changed = true;
    }
    if (changed && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('askar-mdm-binding-updated'));
    }
  } catch {}
}

async function verifySignedCommand(cmd: any): Promise<boolean> {
  try {
    if (!cmd?.id || !cmd?.signatureB64 || !cmd?.nonce || !cmd?.expiresAt) return false;
    if (SEEN_NONCES.has(cmd.nonce)) return false;

    const effectiveNow = Date.now() + syncedServerEpochOffsetMs;
    if (Date.parse(cmd.expiresAt) < effectiveNow) return false;

    const kid = String(cmd.kid || 'k1').trim();
    const spki = CONTROL_PUBLIC_KEY_SPKI_B64[kid];
    if (!spki) return false;

    const pubKey = extractRawEd25519Key(spki);
    const sigBytes = base64ToBytes(cmd.signatureB64);
    const target = String(cmd.targetTerminalId || '*').trim() || '*';
    const policy = String(cmd.executionPolicy || 'IF_IDLE').trim().toUpperCase();
    const canonicalV2 = `${cmd.id}|${cmd.storeId}|${target}|${cmd.commandType}|${policy}|${cmd.nonce}|${cmd.issuedAt}|${cmd.expiresAt}|${cmd.payloadJson}`;
    const canonicalLegacy = `${cmd.id}|${cmd.storeId}|${cmd.commandType}|${cmd.nonce}|${cmd.issuedAt}|${cmd.expiresAt}|${cmd.payloadJson}`;

    const enc = new TextEncoder();
    let ok = await verifyAsync(sigBytes, enc.encode(canonicalV2), pubKey).catch(() => false);
    if (!ok && !cmd.targetTerminalId) {
      ok = await verifyAsync(sigBytes, enc.encode(canonicalLegacy), pubKey).catch(() => false);
    }
    if (ok) {
      SEEN_NONCES.add(cmd.nonce);
      if (SEEN_NONCES.size > 300) SEEN_NONCES.clear();
    }
    return ok;
  } catch {
    return false;
  }
}

async function collectDeviceTelemetry() {
  const terminalId = getSavedTerminalId();
  const storeId = getActiveStoreId();
  const isNative = Capacitor.isNativePlatform();
  let hw: any = {
    osType: isNative ? 'android' : 'web',
    osVersion: typeof navigator !== 'undefined' ? navigator.platform : 'web',
    deviceModel: isNative ? 'Android POS Terminal' : 'Web Browser POS',
    deviceOwnerActive: false,
    kioskLocked: false,
    batteryPct: null,
    wifiRssiDbm: null,
    diskFreeGb: null,
    ramFreeMb: null,
    rustdeskInstalled: false
  };

  if (isNative) {
    try {
      const nativeInfo = await AskarMdm.getHardwareTelemetry();
      if (nativeInfo && typeof nativeInfo === 'object') {
        hw = { ...hw, ...nativeInfo };
      }
    } catch {}
  } else if (typeof (navigator as any)?.getBattery === 'function') {
    try {
      const bat = await (navigator as any).getBattery();
      if (bat && typeof bat.level === 'number') {
        hw.batteryPct = Math.round(bat.level * 100);
      }
    } catch {}
  }

  let capgoBundleVersion = '';
  if (isNative) {
    try {
      const { CapacitorUpdater } = await import('@capgo/capacitor-updater');
      const cur = await CapacitorUpdater.current().catch(() => null);
      capgoBundleVersion = String(cur?.bundle?.version || cur?.native || '');
    } catch {}
  }

  let fcmToken = '';
  try {
    fcmToken = (localStorage.getItem('askar_fcm_token') || '').trim();
  } catch {}

  return {
    storeId,
    terminalId,
    hostname: terminalId,
    deviceModel: String(hw.deviceModel || 'Android POS'),
    osType: String(hw.osType || (isNative ? 'android' : 'web')),
    osVersion: String(hw.osVersion || ''),
    appVersion: capgoBundleVersion || 'web-2026.12',
    capgoBundleVersion: capgoBundleVersion || null,
    batteryPct: hw.batteryPct ?? null,
    wifiRssiDbm: hw.wifiRssiDbm ?? null,
    diskFreeGb: hw.diskFreeGb ?? null,
    ramFreeMb: hw.ramFreeMb ?? null,
    deviceOwnerActive: Boolean(hw.deviceOwnerActive),
    kioskLocked: Boolean(hw.kioskLocked),
    fcmToken: fcmToken || null,
    printerStatus: isNative ? 'SUNMI_READY' : 'BROWSER',
    nfcStatus: isNative ? 'ACTIVE' : 'UNSUPPORTED',
    capabilities: {
      capgoOta: isNative,
      screenshot: isNative,
      silentApkInstall: Boolean(hw.deviceOwnerActive),
      kioskLock: Boolean(hw.deviceOwnerActive),
      rustdeskInstalled: Boolean(hw.rustdeskInstalled),
      logTail: true
    }
  };
}

async function sendTelemetryHeartbeat() {
  const seatToken = getSavedTerminalSeatToken();
  if (!seatToken) return;
  try {
    const payload = await collectDeviceTelemetry();
    await fetch(`${CONTROL_PLANE_URL}/ingest/heartbeat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-terminal-seat-token': seatToken
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000)
    });
  } catch {}
}

function sendWsFrame(frame: any) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(frame));
      return true;
    } catch {}
  }
  return false;
}

async function executeVerifiedAndroidCommand(cmd: any): Promise<{ status: string; result: any }> {
  let payload: any = {};
  try {
    payload = JSON.parse(cmd.payloadJson || '{}');
  } catch {}

  const policy = String(cmd.executionPolicy || 'IF_IDLE').toUpperCase();
  const checkoutProtected = new Set([
    'TRIGGER_CAPGO_OTA',
    'INSTALL_NATIVE_APK',
    'RELOAD_POS_UI',
    'SET_KIOSK_LOCK',
    'REBOOT_DEVICE',
    'CLEAR_WEBVIEW_CACHE'
  ]);
  if (policy === 'IF_IDLE' && checkoutProtected.has(cmd.commandType) && checkoutBusyFn()) {
    return {
      status: 'DEFERRED_CHECKOUT_ACTIVE',
      result: { deferred: true, reason: 'Cashier cart/checkout active (IF_IDLE guard).' }
    };
  }

  switch (cmd.commandType) {
    case 'PING_DIAGNOSTICS': {
      const telemetry = await collectDeviceTelemetry();
      return { status: 'EXECUTED', result: { ok: true, telemetry, ts: new Date().toISOString() } };
    }
    case 'CAPTURE_POS_SNAPSHOT': {
      const telemetry = await collectDeviceTelemetry();
      let shotOk = false;
      if (Capacitor.isNativePlatform()) {
        const snap = await AskarMdm.captureWebViewSnapshot().catch(() => null);
        if (snap?.ok && snap?.imageBase64) {
          shotOk = sendWsFrame({
            type: 'SCREEN_FRAME',
            terminalId: getSavedTerminalId(),
            data: {
              terminalId: getSavedTerminalId(),
              mimeType: snap.mimeType || 'image/jpeg',
              imageBase64: snap.imageBase64
            },
            timestamp: new Date().toISOString()
          });
        }
      }
      return {
        status: 'EXECUTED',
        result: {
          ok: true,
          screenshotCaptured: shotOk,
          route: typeof window !== 'undefined' ? window.location.pathname + window.location.search : '/',
          telemetry,
          recentLogs: LOG_BUFFER.slice(-15)
        }
      };
    }
    case 'START_LOG_TAIL': {
      const ttl = Math.min(600, Math.max(30, Number(payload.ttlSeconds || 300)));
      logTailExpiresAt = Date.now() + ttl * 1000;
      lastFlushedLogIdx = Math.max(0, LOG_BUFFER.length - 30);
      if (logTailTimer) clearInterval(logTailTimer);
      const flushLogs = () => {
        if (Date.now() > logTailExpiresAt) {
          if (logTailTimer) clearInterval(logTailTimer);
          logTailTimer = null;
          return;
        }
        if (lastFlushedLogIdx < LOG_BUFFER.length) {
          const lines = LOG_BUFFER.slice(lastFlushedLogIdx);
          lastFlushedLogIdx = LOG_BUFFER.length;
          sendWsFrame({
            type: 'LOG_STREAM_CHUNK',
            terminalId: getSavedTerminalId(),
            data: { file: 'android-webview.log', text: lines.join('\n') + '\n' },
            timestamp: new Date().toISOString()
          });
        }
      };
      flushLogs();
      logTailTimer = setInterval(flushLogs, 1500);
      return { status: 'EXECUTED', result: { ok: true, streaming: true, ttlSeconds: ttl } };
    }
    case 'STOP_LOG_TAIL': {
      if (logTailTimer) clearInterval(logTailTimer);
      logTailTimer = null;
      logTailExpiresAt = 0;
      return { status: 'EXECUTED', result: { ok: true, streaming: false } };
    }
    case 'TRIGGER_CAPGO_OTA': {
      const explicitUrl = payload.bundleUrl || payload.artifactUrl
        ? String(payload.bundleUrl || payload.artifactUrl).trim()
        : '';
      if (explicitUrl) {
        const chk = validateArtifactOrigin(explicitUrl);
        if (!chk.ok) throw new Error(chk.error);
      }
      const res = await syncCapgoOtaChannel({
        storeId: getActiveStoreId(),
        controlPlaneUrl: CONTROL_PLANE_URL,
        overrideVersion: payload.version ? String(payload.version) : undefined,
        overrideBundleUrl: explicitUrl || undefined,
        overrideSha256: payload.sha256 ? String(payload.sha256) : undefined,
        // Signed Ed25519 manual push from Control Plane explicitly bypasses RING_3_PINNED_FLAGSHIP auto-update guard
        bypassPinGuard: Boolean(explicitUrl && payload.version && payload.sha256),
        applyImmediatelyIfIdle: true,
        isCheckoutActive: () => policy === 'IF_IDLE' && checkoutBusyFn()
      });
      if (res.deferred) {
        return { status: 'DEFERRED_CHECKOUT_ACTIVE', result: res };
      }
      if (res.skipped) {
        return { status: res.reason === 'ALREADY_CURRENT' ? 'EXECUTED' : 'FAILED', result: res };
      }
      return { status: 'EXECUTED', result: res };
    }
    case 'INSTALL_NATIVE_APK': {
      if (!Capacitor.isNativePlatform()) {
        throw new Error('INSTALL_NATIVE_APK is only supported on native Android terminals.');
      }
      const chk = validateArtifactOrigin(payload.artifactUrl);
      if (!chk.ok) throw new Error(chk.error);
      const sha = String(payload.sha256 || '').trim().toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(sha)) {
        throw new Error('INSTALL_NATIVE_APK requires 64-char sha256 digest.');
      }
      const inst = await AskarMdm.installNativeApk({ url: chk.url, sha256: sha });
      if (!inst?.ok) throw new Error(inst?.error || 'APK install failed');
      return { status: 'EXECUTED', result: inst };
    }
    case 'SET_KIOSK_LOCK': {
      const locked = payload.locked !== false;
      localStorage.setItem('askar_mdm_kiosk_locked', locked ? '1' : '0');
      window.dispatchEvent(new CustomEvent('askar-mdm-kiosk-lock', { detail: { locked } }));
      let nativeRes = null;
      if (Capacitor.isNativePlatform()) {
        nativeRes = await AskarMdm.setKioskLock({ locked }).catch(() => null);
      }
      return { status: 'EXECUTED', result: { ok: true, locked, native: nativeRes } };
    }
    case 'REBOOT_DEVICE': {
      if (!Capacitor.isNativePlatform()) throw new Error('REBOOT_DEVICE requires Android Device Owner.');
      const res = await AskarMdm.rebootDevice();
      if (!res?.ok) throw new Error(res?.error || 'Device Owner required for reboot.');
      return { status: 'EXECUTED', result: res };
    }
    case 'RELOAD_POS_UI': {
      setTimeout(() => window.location.reload(), 600);
      return { status: 'EXECUTED', result: { ok: true, reloading: true } };
    }
    case 'CLEAR_WEBVIEW_CACHE': {
      if ('caches' in window) {
        const names = await caches.keys().catch(() => []);
        await Promise.all(names.map((n) => caches.delete(n).catch(() => false)));
      }
      setTimeout(() => window.location.reload(), 700);
      return { status: 'EXECUTED', result: { ok: true, cachesCleared: true } };
    }
    case 'TEST_SUNMI_PRINTER': {
      window.dispatchEvent(new CustomEvent('askar-mdm-test-print'));
      return { status: 'EXECUTED', result: { ok: true, dispatchedPrintTest: true } };
    }
    case 'FLUSH_LOCAL_OUTBOX': {
      window.dispatchEvent(new CustomEvent('askar-mdm-flush-sync'));
      return { status: 'EXECUTED', result: { ok: true, triggeredSync: true } };
    }
    case 'SHOW_COACH_OVERLAY': {
      window.dispatchEvent(new CustomEvent('askar-mdm-coach-overlay', { detail: payload }));
      return { status: 'EXECUTED', result: { ok: true, xPct: payload.xPct, yPct: payload.yPct } };
    }
    case 'OPEN_REMOTE_TUNNEL': {
      if (String(payload.mode || '') === 'rustdesk' && Capacitor.isNativePlatform()) {
        const rd = await AskarMdm.launchRustDesk().catch(() => ({ ok: false }));
        return { status: rd?.ok ? 'EXECUTED' : 'FAILED', result: rd };
      }
      return { status: 'EXECUTED', result: { ok: true, mode: 'wss_snapshot' } };
    }
    default:
      throw new Error(`Unsupported Android MDM command: ${cmd.commandType}`);
  }
}

async function processCommand(cmd: any) {
  const myId = getSavedTerminalId();
  const target = String(cmd?.targetTerminalId || '*').trim();
  if (target !== '*' && target !== myId) return;

  let status = 'EXECUTED';
  let result: any = {};
  const valid = await verifySignedCommand(cmd);
  if (!valid) {
    status = 'FAILED';
    result = { error: 'Ed25519 signature or expiry verification failed on terminal' };
  } else {
    try {
      const execOut = await executeVerifiedAndroidCommand(cmd);
      status = execOut.status;
      result = execOut.result;
    } catch (err: any) {
      status = 'FAILED';
      result = { error: err?.message || 'Android command execution failed' };
    }
  }

  pushRingLog('CMD', `${cmd.commandType} -> ${status}`);
  sendWsFrame({
    type: 'COMMAND_ACK',
    commandId: cmd.id,
    terminalId: myId,
    commandType: cmd.commandType,
    status,
    result,
    timestamp: new Date().toISOString()
  });

  // Always send HTTP ACK (idempotent upsert) so half-open WebSockets never strand receipts as DELIVERED
  if (cmd.id) {
    const seatToken = getSavedTerminalSeatToken();
    if (seatToken) {
      await fetch(`${CONTROL_PLANE_URL}/ingest/commands/${encodeURIComponent(cmd.id)}/ack`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-terminal-seat-token': seatToken
        },
        body: JSON.stringify({ terminalId: myId, status, result }),
        signal: AbortSignal.timeout(4500)
      }).catch(() => {});
    }
  }
}

async function pollAndroidCommands() {
  const seatToken = getSavedTerminalSeatToken();
  if (!seatToken) return;
  try {
    const termId = encodeURIComponent(getSavedTerminalId());
    const res = await fetch(`${CONTROL_PLANE_URL}/ingest/commands/poll?terminalId=${termId}`, {
      headers: { 'x-terminal-seat-token': seatToken },
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) return;
    const data = await res.json().catch(() => null);
    if (typeof data?.serverEpoch === 'number') {
      syncedServerEpochOffsetMs = data.serverEpoch - Date.now();
    }
    const commands = Array.isArray(data?.commands) ? data.commands : [];
    for (const cmd of commands) {
      await processCommand(cmd);
    }
  } catch {}
}

function connectMdmWebSocket() {
  const seatToken = getSavedTerminalSeatToken();
  if (!seatToken) return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

  const wsOrigin = CONTROL_PLANE_URL.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
  const termId = encodeURIComponent(getSavedTerminalId());
  const url = `${wsOrigin}/ingest/stream?terminalId=${termId}&seatToken=${encodeURIComponent(seatToken)}`;

  try {
    ws = new WebSocket(url);
    ws.onopen = async () => {
      connectAttempt = 0;
      if (wsPingTimer) clearInterval(wsPingTimer);
      let lastPongAt = Date.now();
      wsPingTimer = setInterval(() => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          if (Date.now() - lastPongAt > 65_000) {
            try { ws.close(); } catch {}
            return;
          }
          try {
            ws.send(JSON.stringify({ type: 'PING' }));
          } catch {
            try { ws.close(); } catch {}
          }
        }
      }, 25_000);
      pushRingLog('MDM', `Connected WSS uplink (${getSavedTerminalId()})`);
      const snap = await collectDeviceTelemetry();
      sendWsFrame({
        type: 'HARDWARE_DELTA',
        terminalId: snap.terminalId,
        persistDb: false,
        data: snap,
        timestamp: new Date().toISOString()
      });
      (ws as any).__onPong = () => {
        lastPongAt = Date.now();
      };
    };
    ws.onmessage = async (evt) => {
      try {
        const msg = JSON.parse(String(evt.data || '{}'));
        if (msg?.type === 'PONG') {
          (ws as any)?.__onPong?.();
          return;
        }
        if (msg?.type === 'SIGNED_COMMAND' && msg?.command) {
          await processCommand(msg.command);
        } else if (msg?.type === 'COACH_OVERLAY') {
          window.dispatchEvent(new CustomEvent('askar-mdm-coach-overlay', { detail: msg }));
        }
      } catch {}
    };
    ws.onclose = () => {
      ws = null;
      if (wsPingTimer) {
        clearInterval(wsPingTimer);
        wsPingTimer = null;
      }
      const delay = Math.min(45000, 2000 * Math.pow(2, Math.min(connectAttempt, 5)));
      connectAttempt += 1;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(connectMdmWebSocket, delay);
    };
    ws.onerror = () => {
      try { ws?.close(); } catch {}
    };
  } catch {}
}

let configuredApiBase: string | undefined;
let autoClaimTimer: ReturnType<typeof setInterval> | null = null;
let autoClaimInFlight = false;
let lastAutoClaimAttemptAt = 0;
let bindingListenersAttached = false;
let bootHooksAttached = false;

function isLanServerUrl(url: string): boolean {
  const clean = String(url || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(clean)) return false;
  if (/workers\.dev|layali-askar-pos|vercel\.app/i.test(clean)) return false;
  if (/:5173$/i.test(clean)) return false;
  return true;
}

/**
 * Automatically claims a scoped MDM terminal seatToken from the store's LAN master
 * on already-paired LAN Sunmi / Android / Web terminals without requiring re-onboarding.
 */
export async function ensureTerminalSeatToken(explicitApiBase?: string): Promise<boolean> {
  if (getSavedTerminalSeatToken()) return true;
  if (autoClaimInFlight) return false;
  const now = Date.now();
  if (now - lastAutoClaimAttemptAt < 25_000) return false;

  const candidateBase = String(
    explicitApiBase ||
      configuredApiBase ||
      (typeof window !== 'undefined'
        ? localStorage.getItem('POS_SERVER_URL') || localStorage.getItem('LAN_SERVER_URL') || ''
        : '') ||
      getApiBaseUrl() ||
      ''
  )
    .trim()
    .replace(/\/+$/, '');

  if (!isLanServerUrl(candidateBase)) return false;

  autoClaimInFlight = true;
  lastAutoClaimAttemptAt = now;
  try {
    const deviceId = getSavedTerminalId();
    const res = await fetch(`${candidateBase}/api/setup/claim-lan-seat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-pos-client': 'store-pos',
      },
      body: JSON.stringify({
        deviceId,
        terminalId: deviceId,
        deviceName: Capacitor.isNativePlatform() ? `Sunmi-${deviceId}` : `Terminal-${deviceId}`,
        platform: Capacitor.isNativePlatform() ? 'android' : 'web',
        mintSeatToken: true,
      }),
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return false;
    const data = await res.json().catch(() => null);
    if (data?.seatToken && String(data.seatToken).trim()) {
      saveTerminalMdmBinding(String(data.seatToken).trim(), data.terminalId || deviceId);
      return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    autoClaimInFlight = false;
  }
}

async function drainAndroidNativeEvents() {
  if (!Capacitor.isNativePlatform()) return;
  try {
    const res = await AskarMdm.drainNativeEvents();
    const events = Array.isArray(res?.events) ? res.events : [];
    const ackCount = Number(res?.count ?? events.length);
    if (events.length === 0) return;
    let queued = 0;
    for (const ev of events) {
      const rec = logTerminalAction({
        eventType: String(ev?.eventType || 'NATIVE_ANDROID_EVENT'),
        actionLabel: String(ev?.actionLabel || ev?.eventType || 'Android Native Event'),
        screen: 'android_native',
        status: (String(ev?.status || 'INFO').toUpperCase() as any),
        details: {
          note: ev?.note || null,
          epochMs: ev?.epochMs || null,
          deviceOwner: Boolean(ev?.deviceOwner)
        }
      });
      if (rec) queued++;
    }
    if (queued > 0 && ackCount > 0) {
      await AskarMdm.ackNativeEvents({ count: ackCount }).catch(() => {});
    }
  } catch {}
}

function activateMdmSession() {
  if (started) return;
  if (!getSavedTerminalSeatToken()) return;
  started = true;

  if (autoClaimTimer) {
    clearInterval(autoClaimTimer);
    autoClaimTimer = null;
  }

  if (typeof window !== 'undefined' && !bootHooksAttached) {
    bootHooksAttached = true;
    const origError = console.error;
    console.error = (...args: any[]) => {
      pushRingLog('ERROR', args.map((a) => String(a)).join(' '));
      origError.apply(console, args);
    };
    window.addEventListener('error', (e) => {
      pushRingLog('UNCAUGHT', e?.message || 'Unknown error');
    });
  }

  if (Capacitor.isNativePlatform()) {
    AskarMdm.startKeepAliveService().catch(() => {});
    void drainAndroidNativeEvents();
  }

  setTimeout(() => {
    connectMdmWebSocket();
    sendTelemetryHeartbeat().catch(() => {});
    pollAndroidCommands().catch(() => {});
  }, 3000);

  if (heartbeatTimer) clearInterval(heartbeatTimer);
  if (pollTimer) clearInterval(pollTimer);
  heartbeatTimer = setInterval(() => {
    void drainAndroidNativeEvents();
    sendTelemetryHeartbeat().catch(() => {});
  }, 60_000);

  pollTimer = setInterval(() => {
    pollAndroidCommands().catch(() => {});
  }, 45_000);
}

const onBindingOrNetworkChange = () => {
  if (started) return;
  if (getSavedTerminalSeatToken()) {
    activateMdmSession();
    return;
  }
  void ensureTerminalSeatToken(configuredApiBase).then((ok) => {
    if (ok) activateMdmSession();
  });
};

export function startTerminalMdmUplink(options?: { apiBase?: string; isCheckoutActive?: () => boolean }) {
  if (options?.apiBase) configuredApiBase = options.apiBase;
  if (options?.isCheckoutActive) checkoutBusyFn = options.isCheckoutActive;

  if (started) return;

  if (typeof window !== 'undefined' && !bindingListenersAttached) {
    bindingListenersAttached = true;
    window.addEventListener('askar-mdm-binding-updated', onBindingOrNetworkChange);
    window.addEventListener('askar-failover-changed', onBindingOrNetworkChange);
  }

  if (getSavedTerminalSeatToken()) {
    activateMdmSession();
    return;
  }

  void ensureTerminalSeatToken(configuredApiBase).then((ok) => {
    if (ok) activateMdmSession();
  });

  if (!autoClaimTimer) {
    autoClaimTimer = setInterval(() => {
      if (started) {
        if (autoClaimTimer) {
          clearInterval(autoClaimTimer);
          autoClaimTimer = null;
        }
        return;
      }
      if (getSavedTerminalSeatToken()) {
        activateMdmSession();
        return;
      }
      void ensureTerminalSeatToken(configuredApiBase).then((ok) => {
        if (ok) activateMdmSession();
      });
    }, 30_000);
  }
}

export function stopTerminalMdmUplink() {
  started = false;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  if (pollTimer) clearInterval(pollTimer);
  if (wsPingTimer) clearInterval(wsPingTimer);
  if (logTailTimer) clearInterval(logTailTimer);
  if (autoClaimTimer) clearInterval(autoClaimTimer);
  reconnectTimer = null;
  heartbeatTimer = null;
  pollTimer = null;
  wsPingTimer = null;
  logTailTimer = null;
  autoClaimTimer = null;
  if (typeof window !== 'undefined' && bindingListenersAttached) {
    window.removeEventListener('askar-mdm-binding-updated', onBindingOrNetworkChange);
    window.removeEventListener('askar-failover-changed', onBindingOrNetworkChange);
    bindingListenersAttached = false;
  }
  try { ws?.close(); } catch {}
  ws = null;
}
