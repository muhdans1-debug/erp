/**
 * O(1) Customer & Card Hash Index + Persistent Fast Snapshot
 * Eliminates linear directory scans and 1.8s LAN cold-boot card lookup stalls during rush hours.
 */

import { extractCustomerLookupToken } from '../../shared/scanClassifier.js';

const BASE_SNAPSHOT_KEY = 'layali_customers_fast_snapshot_v1';
const getSnapshotKey = (): string => {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return BASE_SNAPSHOT_KEY;
  let storeId = 'store_askar_01';
  try {
    const saved = localStorage.getItem('askar_pos_store_id');
    if (saved) storeId = saved;
    else {
      const entRaw = localStorage.getItem('askar_pos_tier_entitlements_v1');
      const parsed = entRaw ? JSON.parse(entRaw) : null;
      if (parsed?.storeId) storeId = String(parsed.storeId);
    }
  } catch {}
  const port = window.location?.port || '';
  if (storeId === 'store_askar_01' && (!port || port === '3000')) {
    return BASE_SNAPSHOT_KEY;
  }
  return `${BASE_SNAPSHOT_KEY}_${storeId}_${port || 'default'}`;
};

let indexedMap = new Map<string, any>();
let phoneIndexMap = new Map<string, any>();
let cprIndexMap = new Map<string, any>();
let idCustomerMap = new Map<string, any>();
let lastIndexedCount = 0;

export type CustomerSearchMatchType =
  | 'RECENT'
  | 'CARD'
  | 'PHONE_LAST4'
  | 'PHONE'
  | 'CPR'
  | 'CODE'
  | 'NAME_PREFIX'
  | 'NAME_WORD'
  | 'INITIALS'
  | 'MESS'
  | 'SUBSTRING';

export interface CustomerSearchHit {
  customer: any;
  score: number;
  matchType: CustomerSearchMatchType;
}

export interface CustomerSearchResult {
  hits: CustomerSearchHit[];
  totalIndexed: number;
  durationMs: number;
}

interface SearchableCustomerEntry {
  id: string;
  customer: any;
  nameLower: string;
  nameTokens: string[];
  initials: string;
  phoneDigits: string;
  phoneLast4: string;
  cprDigits: string;
  codeLower: string;
  cardTokens: string[];
  messLower: string;
  isFrozen: boolean;
}

let searchableEntries: SearchableCustomerEntry[] = [];

const BASE_RECENT_KEY = 'pos_recent_khata_customers_v1';
const MAX_RECENT_KHATA_CUSTOMERS = 12;

function getRecentStorageKey(): string {
  return getSnapshotKey().replace(BASE_SNAPSHOT_KEY, BASE_RECENT_KEY);
}

function nowPerfMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function buildSearchEntry(c: any): SearchableCustomerEntry {
  const id = String(c?.id || '').trim();
  const nameLower = String(c?.name || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const nameTokens = nameLower ? nameLower.split(/[\s\-_.]+/).filter(Boolean) : [];
  const initials = nameTokens.map((t) => t[0] || '').join('');
  const phoneDigits = String(c?.phone || '').replace(/\D/g, '');
  const phoneLast4 = phoneDigits.length >= 4 ? phoneDigits.slice(-4) : phoneDigits;
  const cprDigits = String(c?.cpr || '').replace(/\D/g, '');
  const codeLower = String(c?.customerCode || '').trim().toLowerCase();

  const cardTokens: string[] = [];
  const pushCard = (val: unknown) => {
    if (!val || typeof val !== 'string') return;
    const low = val.trim().toLowerCase();
    if (!low) return;
    cardTokens.push(low);
    const noSep = low.replace(/[:\-]/g, '');
    if (noSep && noSep !== low) cardTokens.push(noSep);
  };
  pushCard(c?.cardUid);
  pushCard(c?.nfcCardId);
  pushCard(c?.nfc_card_id);
  if (Array.isArray(c?.nfcCardIds)) {
    for (const extra of c.nfcCardIds) pushCard(extra);
  }

  const messNames: string[] = [];
  if (typeof c?.group_name === 'string' && c.group_name.trim()) {
    messNames.push(c.group_name.trim().toLowerCase());
  }
  if (typeof c?.messGroup?.group_name === 'string' && c.messGroup.group_name.trim()) {
    messNames.push(c.messGroup.group_name.trim().toLowerCase());
  }
  if (Array.isArray(c?.messes)) {
    for (const m of c.messes) {
      const mName = typeof m === 'string' ? m : (m?.group_name || m?.name || '');
      if (mName && typeof mName === 'string') messNames.push(mName.trim().toLowerCase());
    }
  }

  return {
    id,
    customer: c,
    nameLower,
    nameTokens,
    initials,
    phoneDigits,
    phoneLast4,
    cprDigits,
    codeLower,
    cardTokens,
    messLower: messNames.join(' '),
    isFrozen: Boolean(c?.is_frozen || c?.isFrozen || c?.isNfcLocked || c?.is_active === 0 || c?.isActive === false)
  };
}

export function normalizeCardToken(raw?: string | null): string {
  return extractCustomerLookupToken(raw);
}

function addUidKeys(map: Map<string, any>, rawVal: unknown, cust: any, onlyIfMissing = false) {
  if (!rawVal || typeof rawVal !== 'string') return;
  const lower = rawVal.trim().toLowerCase();
  if (!lower) return;
  if (!onlyIfMissing || !map.has(lower)) {
    map.set(lower, cust);
  }
  const noSep = lower.replace(/[:\-]/g, '');
  if (noSep && noSep !== lower && (!onlyIfMissing || !map.has(noSep))) {
    map.set(noSep, cust);
  }
}

/**
 * Rebuild O(1) maps in ~1ms whenever customer directory updates.
 */
export function buildCustomerCardIndex(customers: any[]): void {
  const nextUidMap = new Map<string, any>();
  const nextPhoneMap = new Map<string, any>();
  const nextCprMap = new Map<string, any>();
  const nextIdMap = new Map<string, any>();
  const nextSearchEntries: SearchableCustomerEntry[] = [];

  for (const c of customers || []) {
    if (!c) continue;
    const idLower = String(c.id || '').trim().toLowerCase();
    if (idLower) {
      nextIdMap.set(String(c.id), c);
      nextUidMap.set(idLower, c);
      nextUidMap.set(`cust-${idLower}`, c);
      nextUidMap.set(`akc-${idLower}`, c);
    }
    addUidKeys(nextUidMap, c.cardUid, c);
    addUidKeys(nextUidMap, c.nfcCardId, c);
    addUidKeys(nextUidMap, c.nfc_card_id, c);

    const rawPhone = String(c.phone || '').trim();
    if (rawPhone) {
      nextUidMap.set(rawPhone.toLowerCase(), c);
      const pDigits = rawPhone.replace(/\D/g, '');
      if (pDigits.length >= 8) {
        nextPhoneMap.set(pDigits, c);
        nextPhoneMap.set(pDigits.slice(-8), c);
      }
    }

    const rawCpr = String(c.cpr || '').trim();
    if (rawCpr) {
      nextUidMap.set(rawCpr.toLowerCase(), c);
      const cDigits = rawCpr.replace(/\D/g, '');
      if (cDigits.length >= 7) {
        nextCprMap.set(cDigits, c);
      }
    }

    nextSearchEntries.push(buildSearchEntry(c));
  }

  // Pass 2: Fallback array tags only fill keys not already claimed by any customer's primary card
  for (const c of customers || []) {
    if (!c || !Array.isArray(c.nfcCardIds)) continue;
    for (const extraUid of c.nfcCardIds) {
      addUidKeys(nextUidMap, extraUid, c, true);
    }
  }

  indexedMap = nextUidMap;
  phoneIndexMap = nextPhoneMap;
  cprIndexMap = nextCprMap;
  idCustomerMap = nextIdMap;
  searchableEntries = nextSearchEntries;
  lastIndexedCount = (customers || []).length;
}

/**
 * O(1) instant lookup across cardUid, nfcCardId, nfc_card_id, customerId, phone, and CPR.
 */
export function findCustomerFast(rawTarget: string, fallbackList?: any[]): any | null {
  if (!rawTarget) return null;
  if (fallbackList && fallbackList.length > 0 && lastIndexedCount !== fallbackList.length) {
    buildCustomerCardIndex(fallbackList);
  }

  const rawTrimmed = String(rawTarget).trim();
  const normalized = normalizeCardToken(rawTrimmed);
  const candidates = [
    normalized.toLowerCase(),
    normalized.toLowerCase().replace(/[:\-]/g, ''),
    rawTrimmed.toLowerCase(),
    rawTrimmed.toLowerCase().replace(/[:\-]/g, '')
  ].filter(Boolean);

  for (const key of candidates) {
    const hit = indexedMap.get(key);
    if (hit) return hit;
  }

  const digits = normalized.replace(/\D/g, '');
  if (digits.length >= 8) {
    const pHit = phoneIndexMap.get(digits) || phoneIndexMap.get(digits.slice(-8));
    if (pHit) return pHit;
  }
  if (digits.length >= 7) {
    const cHit = cprIndexMap.get(digits);
    if (cHit) return cHit;
  }

  return null;
}

/**
 * Persist slim directory snapshot in localStorage so terminal boot has 0ms card matching before network finishes.
 */
export function saveCustomerFastSnapshot(customers: any[]): void {
  if (typeof window === 'undefined' || !Array.isArray(customers) || customers.length === 0) return;
  try {
    const slim = customers.map((c) => ({
      id: c.id,
      name: c.name,
      phone: c.phone,
      cpr: c.cpr,
      cardUid: c.cardUid,
      nfcCardId: c.nfcCardId,
      nfc_card_id: c.nfc_card_id,
      nfcCardIds: Array.isArray(c.nfcCardIds) ? c.nfcCardIds : undefined,
      balance: c.balance ?? c.currentBalance,
      currentBalance: c.currentBalance ?? c.balance,
      personalBalance: c.personalBalance,
      messShare: c.messShare,
      messGroupTotal: c.messGroupTotal ?? c.mess_group_total,
      messMemberCount: c.messMemberCount,
      credit_limit: c.credit_limit ?? c.creditLimit,
      customerCode: c.customerCode,
      is_frozen: c.is_frozen,
      isFrozen: c.isFrozen,
      is_active: c.is_active,
      isActive: c.isActive,
      freeze_reason: c.freeze_reason,
      lastNfcTapAt: c.lastNfcTapAt,
      isMess: c.isMess,
      hasMessGroup: c.hasMessGroup,
      isDual: c.isDual,
      isMultiMess: c.isMultiMess,
      messGroup: c.messGroup,
      mess_id: c.mess_id,
      messes: Array.isArray(c.messes)
        ? c.messes.map((m: any) =>
            typeof m === 'string'
              ? { id: m }
              : {
                  id: m.id,
                  group_name: m.group_name || m.name,
                  name: m.name || m.group_name,
                  totalBalance: m.totalBalance ?? m.groupTotal,
                  groupTotal: m.groupTotal ?? m.totalBalance,
                  memberCount: m.memberCount,
                  memberShare: m.memberShare ?? m.myShare,
                  myShare: m.myShare ?? m.memberShare,
                }
          )
        : undefined,
      card_type: c.card_type
    }));
    localStorage.setItem(getSnapshotKey(), JSON.stringify(slim));
  } catch { }
}

export function loadCustomerFastSnapshot(): any[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = localStorage.getItem(getSnapshotKey());
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) {
      buildCustomerCardIndex(parsed);
      return parsed;
    }
  } catch { }
  return [];
}

export function upsertCustomerFastIndex(customer: any): void {
  if (!customer || !customer.id) return;
  const idLower = String(customer.id).trim().toLowerCase();
  indexedMap.set(idLower, customer);
  indexedMap.set(`cust-${idLower}`, customer);
  indexedMap.set(`akc-${idLower}`, customer);
  idCustomerMap.set(String(customer.id), customer);
  addUidKeys(indexedMap, customer.cardUid, customer);
  addUidKeys(indexedMap, customer.nfcCardId, customer);
  addUidKeys(indexedMap, customer.nfc_card_id, customer);
  if (Array.isArray(customer.nfcCardIds)) {
    for (const extraUid of customer.nfcCardIds) addUidKeys(indexedMap, extraUid, customer, true);
  }

  const nextEntry = buildSearchEntry(customer);
  const existingIdx = searchableEntries.findIndex((e) => e.id === nextEntry.id);
  if (existingIdx >= 0) {
    searchableEntries[existingIdx] = nextEntry;
  } else {
    searchableEntries.push(nextEntry);
    lastIndexedCount = searchableEntries.length;
  }
}

export function getRecentKhataCustomerIds(): string[] {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(getRecentStorageKey());
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((id) => String(id)).filter(Boolean) : [];
  } catch {
    return [];
  }
}

/**
 * Records a recently charged Khata customer ID (most-recent first) for 1-tap quick chips.
 */
export function recordRecentKhataCustomer(customerId?: string | null): string[] {
  const id = String(customerId || '').trim();
  if (!id) return getRecentKhataCustomerIds();
  const next = [id, ...getRecentKhataCustomerIds().filter((x) => x !== id)].slice(0, MAX_RECENT_KHATA_CUSTOMERS);
  if (typeof window !== 'undefined' && typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(getRecentStorageKey(), JSON.stringify(next));
    } catch {}
  }
  return next;
}

/**
 * Resolves recent Khata customers straight from RAM index (< 0.1ms).
 */
export function getRecentKhataCustomers(fallbackList?: any[], limit = 6): any[] {
  if (fallbackList && fallbackList.length > 0 && lastIndexedCount !== fallbackList.length) {
    buildCustomerCardIndex(fallbackList);
  }
  const recentIds = getRecentKhataCustomerIds();
  const resolved: any[] = [];
  for (const id of recentIds) {
    const cust = idCustomerMap.get(id);
    if (cust) resolved.push(cust);
    if (resolved.length >= limit) break;
  }
  return resolved;
}

/**
 * Synchronous in-memory search across normalized Name, Word Initials, Phone Last-4, Mess Name, CPR & Card UID.
 */
export function searchCustomersInstant(
  rawQuery: string,
  fallbackList?: any[],
  options?: { limit?: number; includeFrozen?: boolean }
): CustomerSearchResult {
  const t0 = nowPerfMs();
  if (fallbackList && fallbackList.length > 0 && lastIndexedCount !== fallbackList.length) {
    buildCustomerCardIndex(fallbackList);
  }

  const limit = Math.max(1, options?.limit ?? 12);
  const includeFrozen = options?.includeFrozen ?? true;
  const qLower = String(rawQuery || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const recentIds = getRecentKhataCustomerIds();
  const recentRank = new Map<string, number>();
  recentIds.forEach((id, idx) => recentRank.set(id, recentIds.length - idx));

  if (!qLower) {
    const hits: CustomerSearchHit[] = [];
    const seen = new Set<string>();
    for (const rId of recentIds) {
      const cust = idCustomerMap.get(rId);
      if (!cust) continue;
      const entry = searchableEntries.find((e) => e.id === rId);
      if (!includeFrozen && entry?.isFrozen) continue;
      seen.add(rId);
      hits.push({
        customer: cust,
        score: 200 + (recentRank.get(rId) || 0),
        matchType: 'RECENT'
      });
      if (hits.length >= limit) break;
    }
    for (const entry of searchableEntries) {
      if (hits.length >= limit) break;
      if (seen.has(entry.id)) continue;
      if (!includeFrozen && entry.isFrozen) continue;
      hits.push({
        customer: entry.customer,
        score: entry.isFrozen ? 10 : 50,
        matchType: 'RECENT'
      });
    }
    return {
      hits,
      totalIndexed: searchableEntries.length,
      durationMs: Number(Math.max(0.1, nowPerfMs() - t0).toFixed(2))
    };
  }

  const qAlpha = qLower.replace(/[^a-z0-9]/g, '');
  const qWords = qLower.split(/[\s\-_.]+/).filter(Boolean);
  const qDigits = qLower.replace(/\D/g, '');
  const qCardNoSep = qLower.replace(/[:\-]/g, '');
  const matches: CustomerSearchHit[] = [];

  for (const entry of searchableEntries) {
    if (!includeFrozen && entry.isFrozen) continue;

    let bestScore = 0;
    let matchType: CustomerSearchMatchType = 'SUBSTRING';

    if (entry.cardTokens.some((tok) => tok === qCardNoSep || tok === qLower || tok.startsWith(qCardNoSep))) {
      bestScore = 125;
      matchType = 'CARD';
    } else if (entry.codeLower && (entry.codeLower === qLower || entry.codeLower.startsWith(qLower))) {
      bestScore = 120;
      matchType = 'CODE';
    } else if (qDigits.length >= 4 && entry.phoneLast4 === qDigits) {
      bestScore = 115;
      matchType = 'PHONE_LAST4';
    } else if (qDigits.length >= 3 && entry.phoneDigits.includes(qDigits)) {
      bestScore = entry.phoneDigits.endsWith(qDigits) ? 110 : 102;
      matchType = 'PHONE';
    } else if (qDigits.length >= 4 && entry.cprDigits.includes(qDigits)) {
      bestScore = 104;
      matchType = 'CPR';
    } else if (entry.nameLower.startsWith(qLower)) {
      bestScore = 100;
      matchType = 'NAME_PREFIX';
    } else if (
      qWords.length > 0 &&
      qWords.every((qw) => entry.nameTokens.some((nt) => nt.startsWith(qw)))
    ) {
      bestScore = 85;
      matchType = 'NAME_WORD';
    } else if (qAlpha.length >= 2 && entry.initials.startsWith(qAlpha)) {
      bestScore = 70;
      matchType = 'INITIALS';
    } else if (entry.messLower && entry.messLower.includes(qLower)) {
      bestScore = 60;
      matchType = 'MESS';
    } else if (entry.nameLower.includes(qLower)) {
      bestScore = 45;
      matchType = 'SUBSTRING';
    }

    if (bestScore > 0) {
      const mruBonus = recentRank.get(entry.id) ? 12 + (recentRank.get(entry.id) || 0) : 0;
      const activeAdjustment = entry.isFrozen ? -6 : 0;
      matches.push({
        customer: entry.customer,
        score: bestScore + mruBonus + activeAdjustment,
        matchType
      });
    }
  }

  matches.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return String(a.customer?.name || '').localeCompare(String(b.customer?.name || ''));
  });

  return {
    hits: matches.slice(0, limit),
    totalIndexed: searchableEntries.length,
    durationMs: Number(Math.max(0.1, nowPerfMs() - t0).toFixed(2))
  };
}
