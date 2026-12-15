import { getApiBaseUrl, DEFAULT_EDGE_API_URL } from './apiConfig';
import { computeTrimmedBoundsFromSamples, type TrimBounds } from './pcmTrim';
import {
  THANK_YOU_ASKAR_B64,
  THANK_YOU_KHATA_B64,
  THANK_YOU_SALE_B64,
  WELCOME_GENERIC_B64
} from './audioAssets';

export { computeTrimmedBoundsFromSamples, type TrimBounds };

export interface VoiceCustomerRef {
  id?: string;
  name?: string;
}

export type VoiceCadenceMode = 'rush' | 'auto';

export interface VoicePrefs {
  enabled: boolean;
  welcomeEnabled: boolean;
  thankYouEnabled: boolean;
  privacyMode: boolean;
  cadenceMode: VoiceCadenceMode;
  volume: number; // 0.0 - 1.0
}

export interface VoiceActivityEvent {
  speaking: boolean;
  kind: 'WELCOME' | 'THANK_YOU';
  text: string;
  source: 'ram-sync' | 'memory' | 'idb' | 'bundled' | 'lan' | 'static-fallback' | 'tts';
  rushActive?: boolean;
  customerName?: string;
  isCustom?: boolean;
}

interface DecodedEntry {
  buffer: AudioBuffer;
  trim: TrimBounds;
  hash?: string;
}

interface IdbClipRecord {
  hash: string;
  bytes: ArrayBuffer;
}

const PREFS_STORAGE_KEY = 'layali_voice_prefs_v2';
const IDB_NAME = 'layali-voice-cache-v2';
const IDB_STORE = 'clips';
const SAME_CUSTOMER_COOLDOWN_MS = 4000;
const THANKYOU_DEBOUNCE_MS = 650;
const RUSH_WINDOW_MS = 25000;
const RUSH_THRESHOLD_EVENTS = 3;

const DEFAULT_PREFS: VoicePrefs = {
  enabled: true,
  welcomeEnabled: true,
  thankYouEnabled: true,
  privacyMode: false,
  cadenceMode: 'rush',
  volume: 0.92
};

function sanitizeNameForDisplay(raw?: string): string {
  if (!raw || typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[#*_~`|<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\s+\d+$/g, '')
    .trim();
  if (cleaned.length < 2 || /^\d+$/.test(cleaned) || /(.)\1{3,}/i.test(cleaned) || /^test(\s+user|\s*\d*)?$/i.test(cleaned)) {
    return '';
  }
  return cleaned;
}

function extractFirstName(raw?: string): string {
  const full = sanitizeNameForDisplay(raw);
  if (!full) return '';
  const parts = full.split(/\s+/);
  if (parts.length >= 2 && /^(mr|mrs|ms|dr|md|mohd|shk|sheikh)\.?$/i.test(parts[0])) {
    return `${parts[0].replace('.', '')} ${parts[1]}`;
  }
  return parts[0];
}

export function getVoicePrefs(): VoicePrefs {
  if (typeof window === 'undefined') return { ...DEFAULT_PREFS };
  try {
    const raw = localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    const parsed = JSON.parse(raw);
    return {
      enabled: parsed.enabled !== false,
      welcomeEnabled: parsed.welcomeEnabled !== false,
      thankYouEnabled: parsed.thankYouEnabled !== false,
      privacyMode: Boolean(parsed.privacyMode),
      cadenceMode: parsed.cadenceMode === 'auto' ? 'auto' : 'rush',
      volume: typeof parsed.volume === 'number' && parsed.volume >= 0 && parsed.volume <= 1 ? parsed.volume : 0.92
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export function saveVoicePrefs(next: Partial<VoicePrefs>): VoicePrefs {
  const merged = { ...getVoicePrefs(), ...next };
  if (typeof window !== 'undefined') {
    try {
      localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(merged));
    } catch { }
  }
  return merged;
}

function isMutedRouteOrHidden(): boolean {
  if (typeof window === 'undefined') return true;
  const path = window.location?.pathname || '';
  if (path.includes('customer-display')) return true;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return true;
  return false;
}

// --- Rush Velocity Governor ---
const recentVelocityTimestamps: number[] = [];

export function recordPosVelocityEvent(): void {
  const now = Date.now();
  recentVelocityTimestamps.push(now);
  while (recentVelocityTimestamps.length > 0 && now - recentVelocityTimestamps[0] > RUSH_WINDOW_MS) {
    recentVelocityTimestamps.shift();
  }
}

export function isRushHourActive(): boolean {
  const prefs = getVoicePrefs();
  if (prefs.cadenceMode === 'rush') return true;
  const now = Date.now();
  while (recentVelocityTimestamps.length > 0 && now - recentVelocityTimestamps[0] > RUSH_WINDOW_MS) {
    recentVelocityTimestamps.shift();
  }
  return recentVelocityTimestamps.length >= RUSH_THRESHOLD_EVENTS;
}

// --- Shared Web Audio Engine, Keep-Warm DSP & Boot Pre-Hydration Pool ---
let sharedAudioCtx: AudioContext | null = null;
let keepAliveOsc: OscillatorNode | null = null;
let activeBufferSource: AudioBufferSourceNode | null = null;
let activeGainNode: GainNode | null = null;
let activeHtmlAudio: HTMLAudioElement | null = null;

// Monotonic sequence counters prevent slow async lookups from bleeding after a newer tap
let activeVoiceSeqId = 0;
let activeWelcomeTapSeq = 0;

const decodedBufferCache = new Map<string, DecodedEntry>();
const rawBytesMemoryCache = new Map<string, ArrayBuffer>();
const rawHashMemoryCache = new Map<string, string>();
const expectedClipHashMap = new Map<string, string>();
const expectedClipUrlMap = new Map<string, string>();
const customCustomerClipSet = new Set<string>();
const lastWelcomePerCustomer = new Map<string, number>();
let lastWelcomeCustomerId = '';
let lastThankYouAt = 0;

const activityListeners = new Set<(evt: VoiceActivityEvent | null) => void>();

export function subscribeVoiceActivity(listener: (evt: VoiceActivityEvent | null) => void): () => void {
  activityListeners.add(listener);
  return () => {
    activityListeners.delete(listener);
  };
}

function emitActivity(evt: VoiceActivityEvent | null) {
  for (const fn of activityListeners) {
    try { fn(evt); } catch { }
  }
}

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!sharedAudioCtx) {
    sharedAudioCtx = new Ctor();
  }
  if (sharedAudioCtx.state === 'suspended') {
    sharedAudioCtx.resume().catch(() => { });
  }
  return sharedAudioCtx;
}

/**
 * Keep Android 8.1 WebView audio DSP awake cleanly on active POS screen so cold taps have 0ms wake lag.
 */
export function armAudioKeepWarm(): void {
  if (typeof window === 'undefined' || isMutedRouteOrHidden()) return;
  const ctx = getAudioContext();
  if (!ctx || keepAliveOsc) return;
  try {
    const osc = ctx.createOscillator();
    const silentGain = ctx.createGain();
    osc.frequency.setValueAtTime(20, ctx.currentTime);
    silentGain.gain.setValueAtTime(0.00001, ctx.currentTime);
    osc.connect(silentGain);
    silentGain.connect(ctx.destination);
    osc.start();
    keepAliveOsc = osc;
  } catch { }
}

function stopPreviousAudioSmoothly(): void {
  if (activeBufferSource && activeGainNode && sharedAudioCtx) {
    const prevSrc = activeBufferSource;
    const prevGain = activeGainNode;
    activeBufferSource = null;
    activeGainNode = null;
    try {
      const now = sharedAudioCtx.currentTime;
      prevGain.gain.cancelScheduledValues(now);
      prevGain.gain.setValueAtTime(Math.max(0.001, prevGain.gain.value), now);
      prevGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.015);
      setTimeout(() => {
        try { prevSrc.stop(); } catch { }
        try { prevSrc.disconnect(); } catch { }
        try { prevGain.disconnect(); } catch { }
      }, 18);
    } catch {
      try { prevSrc.stop(); } catch { }
    }
  } else if (activeBufferSource) {
    try { activeBufferSource.stop(); } catch { }
    activeBufferSource = null;
  }

  if (activeHtmlAudio) {
    try {
      activeHtmlAudio.pause();
      activeHtmlAudio.currentTime = 0;
    } catch { }
    activeHtmlAudio = null;
  }
}

export function stopCurrentPlayback(): void {
  activeVoiceSeqId++;
  activeWelcomeTapSeq++;
  stopPreviousAudioSmoothly();
  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    try { window.speechSynthesis.cancel(); } catch { }
  }
  emitActivity(null);
}

function dataUrlToArrayBuffer(dataUrl: string): ArrayBuffer {
  const idx = dataUrl.indexOf(',');
  const base64 = idx >= 0 ? dataUrl.slice(idx + 1) : dataUrl;
  const binStr = atob(base64);
  const len = binStr.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binStr.charCodeAt(i);
  }
  return bytes.buffer;
}

// --- IndexedDB Helper ---
let dbPromise: Promise<IDBDatabase | null> | null = null;

function openVoiceDb(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || !('indexedDB' in window)) return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

async function idbGetClipEntry(key: string): Promise<IdbClipRecord | null> {
  const db = await openVoiceDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => {
        const val = req.result;
        if (val instanceof ArrayBuffer) {
          resolve({ hash: '', bytes: val });
        } else if (val && typeof val === 'object' && val.bytes instanceof ArrayBuffer) {
          resolve({ hash: String(val.hash || ''), bytes: val.bytes });
        } else {
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbPutClip(key: string, bytes: ArrayBuffer, hash = ''): Promise<void> {
  const db = await openVoiceDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put({ hash, bytes } satisfies IdbClipRecord, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function getVoiceCacheStats(): Promise<{ cachedCount: number; ramReadyCount: number }> {
  const ramReadyCount = decodedBufferCache.size;
  const db = await openVoiceDb();
  if (!db) return { cachedCount: rawBytesMemoryCache.size, ramReadyCount };
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).count();
      req.onsuccess = () => resolve({ cachedCount: Number(req.result || 0), ramReadyCount });
      req.onerror = () => resolve({ cachedCount: 0, ramReadyCount });
    } catch {
      resolve({ cachedCount: 0, ramReadyCount });
    }
  });
}

async function fetchAudioBytes(url: string, timeoutMs: number): Promise<ArrayBuffer | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('text/html')) return null;
    const buf = await res.arrayBuffer();
    return buf.byteLength > 1024 ? buf : null;
  } catch {
    return null;
  }
}

async function decodeIntoRamCache(
  cacheKey: string,
  bytes: ArrayBuffer,
  hash = '',
  forceReplace = false
): Promise<DecodedEntry | null> {
  const existing = decodedBufferCache.get(cacheKey);
  if (existing && !forceReplace && (!hash || existing.hash === hash)) {
    return existing;
  }
  const ctx = getAudioContext();
  if (!ctx) return null;
  try {
    const copy = bytes.slice(0);
    const decoded = await ctx.decodeAudioData(copy);
    const trim = computeTrimmedBoundsFromSamples(decoded.getChannelData(0), decoded.sampleRate);
    const entry: DecodedEntry = { buffer: decoded, trim, hash };
    if (decodedBufferCache.size > 400) {
      const firstKey = decodedBufferCache.keys().next().value;
      if (firstKey && !firstKey.startsWith('static:')) {
        decodedBufferCache.delete(firstKey);
      }
    }
    decodedBufferCache.set(cacheKey, entry);
    return entry;
  } catch {
    return null;
  }
}

function playDecodedEntrySync(
  entry: DecodedEntry,
  volume: number,
  playbackRate: number,
  meta: Omit<VoiceActivityEvent, 'speaking'>,
  mySeqId: number
): boolean {
  const ctx = getAudioContext();
  if (!ctx || mySeqId !== activeVoiceSeqId) return false;

  stopPreviousAudioSmoothly();
  emitActivity({ ...meta, speaking: true });

  try {
    const src = ctx.createBufferSource();
    const gain = ctx.createGain();
    src.buffer = entry.buffer;
    src.playbackRate.setValueAtTime(playbackRate, ctx.currentTime);
    gain.gain.setValueAtTime(Math.max(0, Math.min(1, volume)), ctx.currentTime);
    src.connect(gain);
    gain.connect(ctx.destination);
    activeBufferSource = src;
    activeGainNode = gain;

    src.onended = () => {
      if (activeBufferSource === src) {
        activeBufferSource = null;
        activeGainNode = null;
      }
      if (mySeqId === activeVoiceSeqId) {
        emitActivity(null);
      }
    };

    src.start(0, entry.trim.offsetSec, entry.trim.durationSec);
    return true;
  } catch {
    if (mySeqId === activeVoiceSeqId) emitActivity(null);
    return false;
  }
}

async function playAudioBytesAsync(
  cacheKey: string,
  bytes: ArrayBuffer,
  volume: number,
  playbackRate: number,
  meta: Omit<VoiceActivityEvent, 'speaking'>,
  mySeqId: number
): Promise<boolean> {
  if (mySeqId !== activeVoiceSeqId) return false;

  const entry = await decodeIntoRamCache(cacheKey, bytes);
  if (mySeqId !== activeVoiceSeqId) return false;
  if (entry) {
    return playDecodedEntrySync(entry, volume, playbackRate, meta, mySeqId);
  }

  return new Promise((resolve) => {
    try {
      stopPreviousAudioSmoothly();
      emitActivity({ ...meta, speaking: true });
      const blobUrl = URL.createObjectURL(new Blob([bytes], { type: 'audio/mpeg' }));
      const audio = new Audio(blobUrl);
      audio.volume = Math.max(0, Math.min(1, volume));
      audio.playbackRate = playbackRate;
      activeHtmlAudio = audio;
      const cleanup = () => {
        try { URL.revokeObjectURL(blobUrl); } catch { }
        if (activeHtmlAudio === audio) activeHtmlAudio = null;
        if (mySeqId === activeVoiceSeqId) emitActivity(null);
      };
      audio.onended = () => { cleanup(); resolve(true); };
      audio.onerror = () => { cleanup(); resolve(false); };
      audio.play().catch(() => { cleanup(); resolve(false); });
    } catch {
      if (mySeqId === activeVoiceSeqId) emitActivity(null);
      resolve(false);
    }
  });
}

function getStaticFallbackDataUrl(kind: 'welcome' | 'thankyou' | 'khata' | 'askar'): string {
  switch (kind) {
    case 'welcome':
      return WELCOME_GENERIC_B64;
    case 'khata':
      return THANK_YOU_KHATA_B64;
    case 'askar':
      return THANK_YOU_ASKAR_B64;
    case 'thankyou':
    default:
      return THANK_YOU_SALE_B64;
  }
}

function ensureStaticRawBytes(kind: 'welcome' | 'thankyou' | 'khata' | 'askar'): ArrayBuffer {
  const key = `static:${kind}`;
  if (!rawBytesMemoryCache.has(key)) {
    rawBytesMemoryCache.set(key, dataUrlToArrayBuffer(getStaticFallbackDataUrl(kind)));
  }
  return rawBytesMemoryCache.get(key)!;
}

async function resolveClipAsync(
  kind: 'welcome' | 'thankyou' | 'khata' | 'askar',
  customerId?: string,
  allowLanWaitMs = 350
): Promise<{ cacheKey: string; bytes: ArrayBuffer; source: VoiceActivityEvent['source']; isCustom?: boolean }> {
  const staticKey = `static:${kind}`;

  if (customerId && kind !== 'askar') {
    const clipKey = `${kind}:${customerId}`;
    const expectedHash = expectedClipHashMap.get(clipKey) || '';
    const isKnownCustom = customCustomerClipSet.has(clipKey) || expectedHash.startsWith('custom:');

    if (rawBytesMemoryCache.has(clipKey)) {
      const memHash = rawHashMemoryCache.get(clipKey) || '';
      if (!expectedHash || memHash === expectedHash) {
        return {
          cacheKey: clipKey,
          bytes: rawBytesMemoryCache.get(clipKey)!,
          source: 'memory',
          isCustom: isKnownCustom || memHash.startsWith('custom:')
        };
      }
    }

    const idbEntry = await idbGetClipEntry(clipKey);
    if (idbEntry && (!expectedHash || idbEntry.hash === expectedHash)) {
      rawBytesMemoryCache.set(clipKey, idbEntry.bytes);
      rawHashMemoryCache.set(clipKey, idbEntry.hash);
      return {
        cacheKey: clipKey,
        bytes: idbEntry.bytes,
        source: 'idb',
        isCustom: isKnownCustom || idbEntry.hash.startsWith('custom:')
      };
    }

    const apiBase = getApiBaseUrl() || DEFAULT_EDGE_API_URL;
    const manifestUrl = expectedClipUrlMap.get(clipKey);
    if (manifestUrl && manifestUrl.startsWith('/voices/')) {
      const directBundled = await fetchAudioBytes(manifestUrl, 350);
      if (directBundled) {
        rawBytesMemoryCache.set(clipKey, directBundled);
        rawHashMemoryCache.set(clipKey, expectedHash);
        void idbPutClip(clipKey, directBundled, expectedHash);
        return {
          cacheKey: clipKey,
          bytes: directBundled,
          source: 'bundled',
          isCustom: isKnownCustom || manifestUrl.includes('/voices/custom/')
        };
      }
    }

    if (kind === 'welcome' || kind === 'thankyou') {
      const customBundledBytes = await fetchAudioBytes(`/voices/custom/${kind}/${encodeURIComponent(customerId)}.mp3`, 300);
      if (customBundledBytes) {
        const hashToStore = expectedHash || 'custom:bundled';
        rawBytesMemoryCache.set(clipKey, customBundledBytes);
        rawHashMemoryCache.set(clipKey, hashToStore);
        customCustomerClipSet.add(clipKey);
        void idbPutClip(clipKey, customBundledBytes, hashToStore);
        return { cacheKey: clipKey, bytes: customBundledBytes, source: 'bundled', isCustom: true };
      }

      if (!isKnownCustom) {
        const bundledBytes = await fetchAudioBytes(`/voices/${kind}/${encodeURIComponent(customerId)}.mp3`, 350);
        if (bundledBytes) {
          rawBytesMemoryCache.set(clipKey, bundledBytes);
          rawHashMemoryCache.set(clipKey, expectedHash);
          void idbPutClip(clipKey, bundledBytes, expectedHash);
          return { cacheKey: clipKey, bytes: bundledBytes, source: 'bundled', isCustom: false };
        }
      }
    }

    const lanUrl = manifestUrl && !manifestUrl.startsWith('/voices/')
      ? (manifestUrl.startsWith('http') ? manifestUrl : `${apiBase}${manifestUrl}`)
      : `${apiBase}/api/voice/clip/${kind}/${encodeURIComponent(customerId)}`;
    const lanPromise = fetchAudioBytes(lanUrl, 4000).then((buf) => {
      if (buf) {
        const hashToStore = expectedHash || 'lan';
        rawBytesMemoryCache.set(clipKey, buf);
        rawHashMemoryCache.set(clipKey, hashToStore);
        void idbPutClip(clipKey, buf, hashToStore);
        void decodeIntoRamCache(clipKey, buf, hashToStore, true);
      }
      return buf;
    });

    const raceResult = await Promise.race([
      lanPromise,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), allowLanWaitMs))
    ]);

    if (raceResult) {
      return { cacheKey: clipKey, bytes: raceResult, source: 'lan', isCustom: isKnownCustom };
    }
  }

  return {
    cacheKey: staticKey,
    bytes: ensureStaticRawBytes(kind),
    source: 'static-fallback'
  };
}

/**
 * INSTANT (< 15ms onset on cached hits) Neerja Welcome greeting when customer punches NFC card or arrives at counter.
 */
export async function speakWelcome(
  customer?: VoiceCustomerRef | null,
  options?: { delayMs?: number; ignoreCooldown?: boolean }
): Promise<boolean> {
  const prefs = getVoicePrefs();
  if (!prefs.enabled || !prefs.welcomeEnabled || isMutedRouteOrHidden()) {
    return false;
  }

  armAudioKeepWarm();
  recordPosVelocityEvent();

  const custId = customer?.id ? String(customer.id) : undefined;
  const cleanName = sanitizeNameForDisplay(customer?.name);
  const firstName = extractFirstName(customer?.name);
  const now = Date.now();

  if (custId && !options?.ignoreCooldown) {
    // Only suppress duplicate taps for the SAME customer; different customer overrides immediately (0ms)!
    if (lastWelcomeCustomerId === custId) {
      const prev = lastWelcomePerCustomer.get(custId) || 0;
      if (now - prev < SAME_CUSTOMER_COOLDOWN_MS) {
        return false;
      }
    }
    lastWelcomeCustomerId = custId;
    lastWelcomePerCustomer.set(custId, now);
  }

  const targetCustomerId = prefs.privacyMode || !cleanName ? undefined : custId;
  const myVoiceSeq = ++activeVoiceSeqId;
  const myWelcomeSeq = ++activeWelcomeTapSeq;
  const rushActive = isRushHourActive();
  const rate = rushActive ? 1.05 : 1.0;

  const spokenText = targetCustomerId && firstName ? `Welcome, ${firstName}!` : 'Welcome back!';
  const delayMs = options?.delayMs ?? (rushActive ? 0 : 25);
  if (delayMs > 0) {
    await new Promise((r) => setTimeout(r, delayMs));
    if (myVoiceSeq !== activeVoiceSeqId || myWelcomeSeq !== activeWelcomeTapSeq) return false;
  }

  // Zero-wait Synchronous RAM AudioBuffer fast path!
  const targetKey = targetCustomerId ? `welcome:${targetCustomerId}` : 'static:welcome';
  const expectedHash = targetCustomerId ? expectedClipHashMap.get(targetKey) : undefined;
  const cachedRamEntry = decodedBufferCache.get(targetKey);
  const isCustomVoice = Boolean(
    targetCustomerId && (customCustomerClipSet.has(targetKey) || expectedHash?.startsWith('custom:') || cachedRamEntry?.hash?.startsWith('custom:'))
  );
  if (cachedRamEntry && (!expectedHash || cachedRamEntry.hash === expectedHash)) {
    return playDecodedEntrySync(
      cachedRamEntry,
      prefs.volume,
      rate,
      { kind: 'WELCOME', text: spokenText, source: 'ram-sync', rushActive, customerName: firstName || undefined, isCustom: isCustomVoice },
      myVoiceSeq
    );
  }

  // Fallback async resolution guarded by monotonic sequence cancellation
  const resolved = await resolveClipAsync('welcome', targetCustomerId, 320);
  if (myVoiceSeq !== activeVoiceSeqId || myWelcomeSeq !== activeWelcomeTapSeq) {
    return false;
  }

  return playAudioBytesAsync(
    resolved.cacheKey,
    resolved.bytes,
    prefs.volume,
    rate,
    {
      kind: 'WELCOME',
      text: spokenText,
      source: resolved.source,
      rushActive,
      customerName: firstName || undefined,
      isCustom: Boolean(resolved.isCustom || isCustomVoice)
    },
    myVoiceSeq
  );
}

/**
 * Crisp Sub-1s Neerja Checkout / Khata Settlement Thank-You voice.
 */
export async function speakThankYou(params?: {
  type?: 'SALE' | 'KHATA_PAYMENT' | 'ASKAR';
  customer?: VoiceCustomerRef | null;
  delayMs?: number;
  ignoreDebounce?: boolean;
}): Promise<boolean> {
  const prefs = getVoicePrefs();
  if (!prefs.enabled || !prefs.thankYouEnabled || isMutedRouteOrHidden()) {
    return false;
  }

  armAudioKeepWarm();
  recordPosVelocityEvent();

  const now = Date.now();
  if (!params?.ignoreDebounce && now - lastThankYouAt < THANKYOU_DEBOUNCE_MS) {
    return false;
  }
  lastThankYouAt = now;

  const myVoiceSeq = ++activeVoiceSeqId;
  activeWelcomeTapSeq++; // Preempt any pending welcome tap resolution

  const type = params?.type || 'SALE';
  const kind: 'thankyou' | 'khata' | 'askar' =
    type === 'KHATA_PAYMENT' ? 'khata' : type === 'ASKAR' ? 'askar' : 'thankyou';
  const cleanFirst = extractFirstName(params?.customer?.name);
  const targetCustomerId =
    !prefs.privacyMode && cleanFirst && params?.customer?.id && kind !== 'askar'
      ? String(params.customer.id)
      : undefined;

  const rushActive = isRushHourActive();
  const rate = rushActive ? 1.05 : 1.0;

  let spokenText = 'Thank you!';
  if (kind === 'khata') {
    spokenText = targetCustomerId && cleanFirst ? `Thank you, ${cleanFirst}!` : 'Payment received, thank you!';
  } else if (kind === 'askar') {
    spokenText = 'Settled, thank you!';
  } else if (targetCustomerId && cleanFirst) {
    spokenText = `Thank you, ${cleanFirst}!`;
  }

  const delayMs = params?.delayMs ?? (rushActive ? 45 : 90);
  if (delayMs > 0) {
    await new Promise((r) => setTimeout(r, delayMs));
    if (myVoiceSeq !== activeVoiceSeqId) return false;
  }

  // Zero-wait RAM fast path for personalized thankyou (or khata mapped to thankyou:<id> short clip)
  const ramKey = targetCustomerId ? `thankyou:${targetCustomerId}` : `static:${kind}`;
  const expectedHash = targetCustomerId ? expectedClipHashMap.get(ramKey) : undefined;
  const cachedRamEntry = decodedBufferCache.get(ramKey);
  const isCustomVoice = Boolean(
    targetCustomerId && (customCustomerClipSet.has(ramKey) || expectedHash?.startsWith('custom:') || cachedRamEntry?.hash?.startsWith('custom:'))
  );
  if (cachedRamEntry && (!expectedHash || cachedRamEntry.hash === expectedHash)) {
    return playDecodedEntrySync(
      cachedRamEntry,
      prefs.volume,
      rate,
      { kind: 'THANK_YOU', text: spokenText, source: 'ram-sync', rushActive, customerName: cleanFirst || undefined, isCustom: isCustomVoice },
      myVoiceSeq
    );
  }

  // In rush mode for Khata with personalized name, try bundled thankyou/<id>.mp3 first ("Thank you, <FirstName>!")
  const resolveKind = targetCustomerId && kind === 'khata' ? 'thankyou' : kind;
  const resolved = await resolveClipAsync(resolveKind, targetCustomerId, 320);
  if (myVoiceSeq !== activeVoiceSeqId) return false;

  return playAudioBytesAsync(
    resolved.cacheKey,
    resolved.bytes,
    prefs.volume,
    rate,
    {
      kind: 'THANK_YOU',
      text: spokenText,
      source: resolved.source,
      rushActive,
      customerName: cleanFirst || undefined,
      isCustom: Boolean(resolved.isCustom || isCustomVoice)
    },
    myVoiceSeq
  );
}

/**
 * Boot-time pre-hydration & hash-aware delta sync:
 * Decodes static fallback clips + bundled/LAN welcome & thankyou clips into RAM AudioBuffers
 * and invalidates IndexedDB/RAM whenever a customer's clip hash changes (e.g. custom special voices).
 */
let preloadStarted = false;
let inFlightSyncPromise: Promise<void> | null = null;

export async function refreshVoiceClipForCustomer(customerId: string): Promise<void> {
  if (!customerId) return;
  return syncVoicePackInBackground({ force: true, targetCustomerId: String(customerId) });
}

export async function syncVoicePackInBackground(options?: {
  force?: boolean;
  targetCustomerId?: string;
}): Promise<void> {
  if (typeof window === 'undefined' || isMutedRouteOrHidden()) return;
  if (!options?.force && preloadStarted) return;
  if (inFlightSyncPromise && !options?.targetCustomerId) {
    return inFlightSyncPromise;
  }
  preloadStarted = true;

  const runSync = async () => {
    // 1. Pre-decode all 4 static clips into RAM immediately
    for (const kind of ['welcome', 'thankyou', 'khata', 'askar'] as const) {
      if (!decodedBufferCache.has(`static:${kind}`)) {
        const bytes = ensureStaticRawBytes(kind);
        await decodeIntoRamCache(`static:${kind}`, bytes, 'static');
      }
    }

    try {
      // 2. Load bundled static manifest first (works completely offline inside APK / dist!)
      const mergedItems: Record<string, any> = {};
      const staticRes = await fetch('/voices/manifest.json', { cache: 'no-cache', signal: AbortSignal.timeout(2000) }).catch(() => null);
      if (staticRes && staticRes.ok) {
        const m = await staticRes.json().catch(() => null);
        if (m?.items && typeof m.items === 'object') {
          Object.assign(mergedItems, m.items);
        }
      }

      // 3. Merge fresh deltas & custom runtime overrides from LAN Lenovo server if reachable
      const apiBase = getApiBaseUrl() || DEFAULT_EDGE_API_URL;
      let urlPrefix = '';
      const lanRes = await fetch(`${apiBase}/api/voice/manifest`, { cache: 'no-cache', signal: AbortSignal.timeout(3500) }).catch(() => null);
      if (lanRes && lanRes.ok) {
        const m = await lanRes.json().catch(() => null);
        if (m?.items && typeof m.items === 'object') {
          Object.assign(mergedItems, m.items);
          urlPrefix = apiBase;
        }
      }

      let entries = Object.entries(mergedItems);
      if (options?.targetCustomerId) {
        entries = entries.filter(([custId]) => custId === options.targetCustomerId);
      }

      // Register expected hashes & URLs upfront so even immediate taps never use stale RAM/IDB clips
      for (const [custId, info] of entries) {
        const wHash = String(info?.welcomeHash || info?.nameHash || '');
        const tHash = String(info?.thankYouHash || info?.nameHash || '');
        if (wHash) expectedClipHashMap.set(`welcome:${custId}`, wHash);
        if (tHash) expectedClipHashMap.set(`thankyou:${custId}`, tHash);
        if (info?.welcomeUrl) expectedClipUrlMap.set(`welcome:${custId}`, info.welcomeUrl);
        if (info?.thankYouUrl) expectedClipUrlMap.set(`thankyou:${custId}`, info.thankYouUrl);

        if (info?.isCustom || wHash.startsWith('custom:') || info?.welcomeUrl?.includes('/voices/custom/')) {
          customCustomerClipSet.add(`welcome:${custId}`);
        } else {
          customCustomerClipSet.delete(`welcome:${custId}`);
        }
        if (info?.isCustom || tHash.startsWith('custom:') || info?.thankYouUrl?.includes('/voices/custom/')) {
          customCustomerClipSet.add(`thankyou:${custId}`);
        } else {
          customCustomerClipSet.delete(`thankyou:${custId}`);
        }
      }

      // 4. Hydrate Welcome + Thank-You clips in throttled 6-item micro-batches into IDB + RAM AudioBuffer
      const hydrateItem = async (
        custId: string,
        kind: 'welcome' | 'thankyou',
        rawUrl?: string,
        expectedHash = ''
      ) => {
        if (!rawUrl) return;
        const clipKey = `${kind}:${custId}`;
        const existingRam = decodedBufferCache.get(clipKey);
        if (existingRam && (!expectedHash || existingRam.hash === expectedHash)) {
          return;
        }

        let bytes: ArrayBuffer | null = null;
        const memBytes = rawBytesMemoryCache.get(clipKey);
        const memHash = rawHashMemoryCache.get(clipKey) || '';
        if (memBytes && (!expectedHash || memHash === expectedHash)) {
          bytes = memBytes;
        } else {
          const idbEntry = await idbGetClipEntry(clipKey);
          if (idbEntry && (!expectedHash || idbEntry.hash === expectedHash)) {
            bytes = idbEntry.bytes;
            rawBytesMemoryCache.set(clipKey, bytes);
            rawHashMemoryCache.set(clipKey, idbEntry.hash);
          }
        }

        if (!bytes) {
          // Stale or missing: evict old memory/RAM buffer and fetch fresh clip
          decodedBufferCache.delete(clipKey);
          rawBytesMemoryCache.delete(clipKey);
          rawHashMemoryCache.delete(clipKey);

          const isBundledPath = rawUrl.startsWith('/voices/');
          const targetUrl = isBundledPath ? rawUrl : (rawUrl.startsWith('http') ? rawUrl : `${urlPrefix || apiBase}${rawUrl}`);
          bytes = await fetchAudioBytes(targetUrl, 3000);
          if (bytes) {
            rawBytesMemoryCache.set(clipKey, bytes);
            rawHashMemoryCache.set(clipKey, expectedHash);
            void idbPutClip(clipKey, bytes, expectedHash);
          }
        }

        if (bytes) {
          await decodeIntoRamCache(clipKey, bytes, expectedHash, true);
        }
      };

      const BATCH = 6;
      for (let i = 0; i < entries.length; i += BATCH) {
        const chunk = entries.slice(i, i + BATCH);
        await Promise.all(
          chunk.map(async ([custId, info]) => {
            const wHash = String(info?.welcomeHash || info?.nameHash || '');
            const tHash = String(info?.thankYouHash || info?.nameHash || '');
            await hydrateItem(custId, 'welcome', info?.welcomeUrl, wHash);
            await hydrateItem(custId, 'thankyou', info?.thankYouUrl, tHash);
          })
        );
        await new Promise((r) => setTimeout(r, 20));
      }
    } catch { }
  };

  if (options?.targetCustomerId) {
    await runSync();
    return;
  }

  inFlightSyncPromise = runSync().finally(() => {
    inFlightSyncPromise = null;
  });
  return inFlightSyncPromise;
}
