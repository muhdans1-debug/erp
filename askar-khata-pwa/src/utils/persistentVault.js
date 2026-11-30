/**
 * Layali Supermarket Khata - Persistent Vault Utility
 * 
 * Solves mobile browser and PWA auto-logout issues:
 * 1. Requests OS-level persistent storage permission (navigator.storage.persist).
 * 2. Uses durable IndexedDB backing store that survives browser cache/cookie eviction.
 * 3. Implements Triple-Lock Session Synchronization:
 *    - Layer 1: Synchronous LocalStorage (instant UI boot)
 *    - Layer 2: 10-Year HTTP Cookie (cross-webview fallback)
 *    - Layer 3: Durable IndexedDB Vault (survives Safari 7-day ITP & Android storage pressure)
 * 4. Auto-heals: If any layer is cleared by browser cleanup, it re-hydrates from the remaining intact layer.
 */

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

  // Request permanent storage lock from OS
  ensurePersistentStorage().catch(() => {});
}

/**
 * Resolve customer identity across all 3 layers with Auto-Healing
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

  // Check Layer 3: IndexedDB Vault (Survives mobile browser cache clearing)
  if (!customerId) {
    try {
      customerId = await getVaultItem('my_khata_customer_id');
    } catch {}
  }

  // Disallow demo/sample accounts from locking real user sessions
  if (customerId === 'CUST-8492' || customerId === 'demo' || (typeof customerId === 'string' && customerId.startsWith('demo_'))) {
    customerId = null;
  }

  // Auto-heal: If found in any layer, re-write to all layers so they stay synchronized
  if (customerId) {
    persistCustomerSession(customerId).catch(() => {});
  }

  return customerId;
}
