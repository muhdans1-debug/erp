/**
 * Layali Supermarket Khata - 4-Layer Persistent Vault Utility
 * 1. Synchronous LocalStorage (instant UI boot)
 * 2. 10-Year Cookie (cross-webview fallback)
 * 3. Durable IndexedDB Vault
 * 4. Native Android SharedPreferences (@capacitor/preferences — survives APK updates & cache purges)
 */
import { Preferences } from '@capacitor/preferences';

const DB_NAME = 'LayaliKhataPersistentDB';
const DB_VERSION = 1;
const STORE_NAME = 'session_vault';

let dbPromise = null;

function getDB() {
  if (typeof window === 'undefined' || !window.indexedDB) {
    return Promise.resolve(null);
  }
  if (!dbPromise) {
    dbPromise = new Promise((resolve) => {
      try {
        const req = window.indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = (e) => {
          const db = e.target.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME);
          }
        };
        req.onsuccess = (e) => resolve(e.target.result);
        req.onerror = (err) => {
          console.warn('Layali persistent vault IndexedDB open failed:', err);
          resolve(null);
        };
      } catch (err) {
        console.warn('Layali persistent vault IndexedDB init error:', err);
        resolve(null);
      }
    });
  }
  return dbPromise;
}

/**
 * Request OS-level permanent storage lock
 */
export async function ensurePersistentStorage() {
  try {
    if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.persist) {
      const isPersisted = await navigator.storage.persist();
      return Boolean(isPersisted);
    }
  } catch (err) {
    console.warn('Persistent storage lock request error:', err);
  }
  return false;
}

/**
 * Store a key-value pair in IndexedDB
 */
export async function setVaultItem(key, value) {
  try {
    const db = await getDB();
    if (!db) return false;
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.put(value, key);
      req.onsuccess = () => resolve(true);
      req.onerror = () => resolve(false);
    });
  } catch {
    return false;
  }
}

/**
 * Retrieve a key-value pair from IndexedDB
 */
export async function getVaultItem(key) {
  try {
    const db = await getDB();
    if (!db) return null;
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(key);
      req.onsuccess = (e) => resolve(e.target.result ?? null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

/**
 * Save customer identity with Triple-Lock Synchronization
 */
export async function persistCustomerSession(customerId, deviceToken = null) {
  if (!customerId) return;

  // 1. Layer 1: Synchronous LocalStorage
  try {
    localStorage.setItem('my_khata_customer_id', customerId);
    if (deviceToken) {
      localStorage.setItem(`khata_device_token_${customerId}`, deviceToken);
    }
    localStorage.setItem('khata_session_lock_v2', 'true');
  } catch (e) {
    console.warn('LocalStorage save error:', e);
  }

  // 2. Layer 2: 10-Year Cross-Webview Cookie (Max-Age: 315,360,000s = 10 years)
  try {
    document.cookie = `khata_customer_id=${encodeURIComponent(customerId)}; path=/; max-age=315360000; SameSite=Lax`;
  } catch (e) {
    console.warn('Cookie save error:', e);
  }

  // 3. Layer 3: Durable IndexedDB Vault
  try {
    await setVaultItem('my_khata_customer_id', customerId);
    if (deviceToken) {
      await setVaultItem(`khata_device_token_${customerId}`, deviceToken);
    }
    await setVaultItem('session_saved_at', Date.now());
  } catch (e) {
    console.warn('IndexedDB vault save error:', e);
  }

  // 4. Layer 4: Native Android SharedPreferences (@capacitor/preferences)
  try {
    await Preferences.set({ key: 'my_khata_customer_id', value: String(customerId) });
    if (deviceToken) {
      await Preferences.set({ key: `khata_device_token_${customerId}`, value: String(deviceToken) });
      await Preferences.set({ key: 'khata_device_token', value: String(deviceToken) });
    }
  } catch {}

  // Request permanent storage lock from OS
  ensurePersistentStorage().catch(() => {});
}

/**
 * Resolves the highest-trust customer session token, prioritizing server-signed `khata_tok.*`
 * over legacy browser-minted `dev_token_*` receipts and automatically restoring LocalStorage if stale.
 */
export async function getBestDeviceToken(customerId) {
  const candidates = [];
  const lsSpecific = customerId ? `khata_device_token_${customerId}` : '';
  try {
    if (lsSpecific) {
      const v = localStorage.getItem(lsSpecific);
      if (v) candidates.push(v);
    }
    const vGlobal = localStorage.getItem('khata_device_token');
    if (vGlobal) candidates.push(vGlobal);
  } catch {}

  const directSigned = candidates.find((t) => String(t).startsWith('khata_tok.'));
  if (directSigned) return directSigned;

  // Check durable IndexedDB & Capacitor Preferences for an un-overwritten server-signed token
  try {
    if (lsSpecific) {
      const idbTok = await getVaultItem(lsSpecific);
      if (idbTok) candidates.push(idbTok);
    }
    const idbGlobal = await getVaultItem('khata_device_token');
    if (idbGlobal) candidates.push(idbGlobal);
  } catch {}

  try {
    if (lsSpecific) {
      const prefSpec = await Preferences.get({ key: lsSpecific }).catch(() => ({}));
      if (prefSpec?.value) candidates.push(prefSpec.value);
    }
    const prefGlobal = await Preferences.get({ key: 'khata_device_token' }).catch(() => ({}));
    if (prefGlobal?.value) candidates.push(prefGlobal.value);
  } catch {}

  const recoveredSigned = candidates.find((t) => String(t).startsWith('khata_tok.'));
  if (recoveredSigned) {
    try {
      if (lsSpecific) localStorage.setItem(lsSpecific, recoveredSigned);
      localStorage.setItem('khata_device_token', recoveredSigned);
    } catch {}
    return recoveredSigned;
  }

  return candidates.find(Boolean) || '';
}

export async function persistSavedCustomerProfile({ customerId, customerName, maskedPhone } = {}) {
  if (!customerId) return;
  const profile = {
    customerId: String(customerId),
    customerName: String(customerName || 'Customer'),
    maskedPhone: String(maskedPhone || ''),
    savedAt: Date.now()
  };
  const serialized = JSON.stringify(profile);
  try { localStorage.setItem('khata_saved_profile', serialized); } catch {}
  try { await setVaultItem('khata_saved_profile', profile); } catch {}
  try { await Preferences.set({ key: 'khata_saved_profile', value: serialized }); } catch {}
}

export async function getSavedCustomerProfile() {
  try {
    const raw = localStorage.getItem('khata_saved_profile');
    if (raw) return JSON.parse(raw);
  } catch {}
  try {
    const { value } = await Preferences.get({ key: 'khata_saved_profile' });
    if (value) return JSON.parse(value);
  } catch {}
  try {
    const idb = await getVaultItem('khata_saved_profile');
    if (idb && idb.customerId) return idb;
  } catch {}
  return null;
}

/**
 * Resolve customer identity across all 4 layers with Auto-Healing
 */
export async function resolveCustomerSession() {
  let customerId = null;

  // Check Layer 1: LocalStorage (Fastest)
  try {
    customerId = localStorage.getItem('my_khata_customer_id');
    if (!customerId) {
      customerId = localStorage.getItem('my_khata_id') || localStorage.getItem('khata_last_customer_id');
    }
  } catch {}

  // Check Layer 2: Cookie
  if (!customerId && typeof document !== 'undefined') {
    try {
      const match = document.cookie.match(/(?:^|;\s*)khata_customer_id=([^;]+)/);
      if (match) customerId = decodeURIComponent(match[1]);
    } catch {}
  }

  // Check Layer 3: Native Android SharedPreferences
  if (!customerId) {
    try {
      const { value } = await Preferences.get({ key: 'my_khata_customer_id' });
      if (value) customerId = value;
    } catch {}
  }

  // Check Layer 4: IndexedDB Vault
  if (!customerId) {
    try {
      customerId = await getVaultItem('my_khata_customer_id');
    } catch {}
  }

  // Hydrate missing deviceToken from Native Preferences or IndexedDB into LocalStorage for instant auth headers
  if (customerId) {
    try {
      const existingTok = localStorage.getItem(`khata_device_token_${customerId}`) || localStorage.getItem('khata_device_token');
      let hydratedTok = existingTok;
      if (!hydratedTok) {
        const prefTok = await Preferences.get({ key: `khata_device_token_${customerId}` }).catch(() => ({}));
        hydratedTok = prefTok?.value || await getVaultItem(`khata_device_token_${customerId}`);
        if (hydratedTok) {
          localStorage.setItem(`khata_device_token_${customerId}`, hydratedTok);
          localStorage.setItem('khata_device_token', hydratedTok);
        }
      }
      persistCustomerSession(customerId, hydratedTok || null).catch(() => {});
    } catch {}
  }

  if (customerId === 'CUST-8492' || customerId === 'demo' || (typeof customerId === 'string' && customerId.startsWith('demo_'))) {
    customerId = null;
  }

  return customerId;
}

/**
 * Stable per-device identifier stored across LocalStorage, IndexedDB & Native Preferences
 */
export function getOrCreateDeviceId() {
  const key = 'khata_device_uuid';
  let id = '';
  try {
    id = localStorage.getItem(key) || '';
    if (!id) {
      id = (typeof crypto !== 'undefined' && crypto.randomUUID)
        ? `dev_${crypto.randomUUID().slice(0, 12)}`
        : `dev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      localStorage.setItem(key, id);
      setVaultItem(key, id).catch(() => {});
      Preferences.set({ key, value: id }).catch(() => {});
    }
  } catch {
    id = `dev_${Math.random().toString(36).slice(2, 10)}`;
  }
  return id;
}

export function getDeviceLabel() {
  if (typeof navigator === 'undefined') return 'Mobile Phone';
  const ua = navigator.userAgent || '';
  if (/Android/i.test(ua)) return 'Android Phone';
  if (/iPhone|iPad/i.test(ua)) return 'iPhone / iPad';
  return 'Mobile Browser';
}
