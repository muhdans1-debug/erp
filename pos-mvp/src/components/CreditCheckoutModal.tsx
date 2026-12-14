import { useState, useEffect, useMemo, useRef } from 'react';
import {
  CreditCard,
  Users,
  User,
  Printer,
  X,
  CheckCircle2,
  Radio,
  Search,
  Zap,
  ShieldAlert,
  Lock,
  UserPlus,
  RefreshCw
} from 'lucide-react';
import { CartItem } from '../store/cartStore';
import { getApiBaseUrl } from '../utils/apiConfig';
import {
  searchCustomersInstant,
  getRecentKhataCustomers,
  loadCustomerFastSnapshot
} from '../utils/customerFastIndex';

export type CreditRouteMode = 'PERSONAL' | 'MESS' | 'MULTI_MESS';
export type CardlessReason = 'Card Left Behind' | 'Damaged Card' | 'Owner Override';

export interface CardlessCreditMeta {
  lookupMethod: 'CARDLESS_SEARCH';
  reason: CardlessReason;
  query?: string;
}

export interface CreditCheckoutModalProps {
  isOpen: boolean;
  onClose: () => void;
  cart: CartItem[];
  subtotal: number;
  vat: number;
  totalAmount: number;
  customer: any | null;
  customersList?: any[];
  messGroupsList?: any[];
  isAutoPrintEnabled: boolean;
  onToggleAutoPrint?: (val: boolean) => void;
  onSwitchCustomer: () => void;
  onSelectCustomerInline?: (customer: any) => void;
  onRefreshCustomer?: (customerId: string) => Promise<any | null>;
  onConfirmCredit: (
    mode: 'CREDIT_PERSONAL' | 'CREDIT_MESS',
    selectedMessGroup?: any,
    resolvedCustomer?: any,
    cardlessMeta?: CardlessCreditMeta
  ) => void;
}

const CARDLESS_REASONS: CardlessReason[] = [
  'Card Left Behind',
  'Damaged Card',
  'Owner Override'
];

let cachedLiteMessGroups: any[] = [];

function isCustomerLockedOrFrozen(c: any): boolean {
  if (!c) return false;
  return Boolean(c.is_frozen || c.isFrozen || c.isNfcLocked || c.is_active === 0 || c.isActive === false);
}

function formatCompactPhone(rawPhone?: string | null): string {
  const digits = String(rawPhone || '').replace(/\D/g, '');
  if (!digits) return 'No Phone';
  if (digits.length >= 4) return `•••• ${digits.slice(-4)}`;
  return digits;
}

function normalizeCustomerMessGroups(customer: any, effectiveMessGroups: any[]): any[] {
  if (!customer) return [];
  let baseGroups: any[] = [];
  if (Array.isArray(customer.messes) && customer.messes.length > 0) {
    baseGroups = customer.messes;
  } else if (customer.messGroup) {
    baseGroups = [customer.messGroup];
  } else if (customer.mess_id) {
    baseGroups = [
      {
        id: customer.mess_id,
        group_name: customer.group_name || customer.messName || customer.mess_name || 'Mess Group',
        members: customer.members,
        memberCount: customer.messMemberCount || customer.memberCount || customer.members?.length || 0,
        groupTotal: customer.messGroupTotal ?? customer.mess_group_total ?? customer.messTotal,
      },
    ];
  }

  return baseGroups.map((rawMg: any) => {
    const mg = typeof rawMg === 'string' ? { id: rawMg } : (rawMg || {});
    const matched = effectiveMessGroups.find((g) => String(g.id) === String(mg.id));
    const members = mg.members || matched?.members || [];
    const memberCount = Number(
      mg.memberCount || members.length || matched?.memberCount || customer.messMemberCount || 0
    );
    const groupTotal = Number(
      mg.totalBalance ?? mg.groupTotal ?? mg.balance ?? matched?.totalBalance ?? customer.messGroupTotal ?? 0
    );
    const myShare = Number(
      mg.memberShare ??
        mg.myShare ??
        mg.equalSplitShare ??
        (memberCount > 0 ? groupTotal / memberCount : customer.messShare ?? 0)
    );
    return {
      ...matched,
      ...mg,
      id: mg.id || matched?.id,
      group_name: mg.group_name || mg.name || matched?.group_name || 'Mess Group',
      members,
      memberCount,
      totalBalance: groupTotal,
      groupTotal,
      myShare,
    };
  });
}

export default function CreditCheckoutModal({
  isOpen,
  onClose,
  cart,
  subtotal,
  vat,
  totalAmount,
  customer,
  customersList = [],
  messGroupsList = [],
  isAutoPrintEnabled,
  onToggleAutoPrint,
  onSwitchCustomer,
  onSelectCustomerInline,
  onRefreshCustomer,
  onConfirmCredit,
}: CreditCheckoutModalProps) {
  const [fetchedMessGroups, setFetchedMessGroups] = useState<any[]>([]);
  const [routeMode, setRouteMode] = useState<CreditRouteMode>('PERSONAL');
  const [selectedMessIdx, setSelectedMessIdx] = useState(0);
  const [autoPrint, setAutoPrint] = useState<boolean>(isAutoPrintEnabled);

  // Lightning Cardless Search state
  const [isSearchMode, setIsSearchMode] = useState<boolean>(!customer);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [selectedInlineCustomer, setSelectedInlineCustomer] = useState<any | null>(customer);
  const [liveVerifiedCustomer, setLiveVerifiedCustomer] = useState<any | null>(null);
  const [verifyStatus, setVerifyStatus] = useState<'idle' | 'checking' | 'live' | 'offline'>('idle');
  const [cardlessReason, setCardlessReason] = useState<CardlessReason>('Card Left Behind');
  const [showCartItemsInSearch, setShowCartItemsInSearch] = useState<boolean>(false);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const refreshCustomerRef = useRef(onRefreshCustomer);
  refreshCustomerRef.current = onRefreshCustomer;
  const lastAutoQueryRef = useRef<string>('');

  useEffect(() => {
    setAutoPrint(isAutoPrintEnabled);
  }, [isAutoPrintEnabled]);

  // Reset modal session cleanly each time it opens
  useEffect(() => {
    if (!isOpen) return;
    setSearchQuery('');
    lastAutoQueryRef.current = '';
    setCardlessReason('Card Left Behind');
    setLiveVerifiedCustomer(null);
    setVerifyStatus('idle');
    setShowCartItemsInSearch(false);
    if (customer) {
      setIsSearchMode(false);
      setSelectedInlineCustomer(customer);
    } else {
      setIsSearchMode(true);
      setSelectedInlineCustomer(null);
    }
  }, [isOpen, customer?.id]);

  // Focus search input only on desktop / non-touch viewports so Android touch screens keep full view unobscured until tapped
  useEffect(() => {
    if (!isOpen || !isSearchMode) return;
    const isSmallTouchViewport =
      typeof window !== 'undefined' &&
      (window.innerHeight <= 820 || (typeof navigator !== 'undefined' && (navigator.maxTouchPoints ?? 0) > 0));
    if (isSmallTouchViewport) return;
    const t = setTimeout(() => {
      searchInputRef.current?.focus();
    }, 20);
    return () => clearTimeout(t);
  }, [isOpen, isSearchMode]);

  useEffect(() => {
    if (!isOpen || messGroupsList.length > 0) return;
    if (cachedLiteMessGroups.length > 0) {
      setFetchedMessGroups(cachedLiteMessGroups);
      return;
    }
    let active = true;
    const base = getApiBaseUrl();
    fetch(`${base}/api/nfc/mess-groups?lite=1`, { signal: AbortSignal.timeout(2500) })
      .then((r) => (r.ok ? r.json() : []))
      .then((data) => {
        if (!active) return;
        const list = Array.isArray(data) ? data : (data?.groups || data?.messGroups || []);
        if (list.length > 0) cachedLiteMessGroups = list;
        setFetchedMessGroups(list);
      })
      .catch(() => {});
    return () => { active = false; };
  }, [isOpen, messGroupsList.length]);

  const effectiveDirectory = useMemo(() => {
    if (Array.isArray(customersList) && customersList.length > 0) return customersList;
    return loadCustomerFastSnapshot();
  }, [customersList, isOpen]);

  const searchResult = useMemo(() => {
    if (!isOpen || !isSearchMode) {
      return { hits: [], totalIndexed: effectiveDirectory.length, durationMs: 0 };
    }
    return searchCustomersInstant(searchQuery, effectiveDirectory, { limit: 14, includeFrozen: true });
  }, [isOpen, isSearchMode, searchQuery, effectiveDirectory]);

  const recentChips = useMemo(() => {
    if (!isOpen || !isSearchMode) return [];
    return getRecentKhataCustomers(effectiveDirectory, 5);
  }, [isOpen, isSearchMode, effectiveDirectory]);

  // Auto-highlight top search match only when search query actually changes or selected customer disappears
  useEffect(() => {
    if (!isOpen || !isSearchMode) return;
    const hits = searchResult.hits;
    const queryChanged = searchQuery !== lastAutoQueryRef.current;
    lastAutoQueryRef.current = searchQuery;

    if (hits.length === 0) {
      setSelectedInlineCustomer(null);
      return;
    }
    const stillVisible = selectedInlineCustomer
      ? hits.find((h) => String(h.customer?.id) === String(selectedInlineCustomer.id))
      : null;
    if (stillVisible && !queryChanged) return;
    const firstNonFrozen = hits.find((h) => !isCustomerLockedOrFrozen(h.customer));
    setSelectedInlineCustomer((firstNonFrozen || hits[0]).customer);
  }, [isOpen, isSearchMode, searchQuery, searchResult.hits]);

  // Active customer being evaluated for checkout (prefer fresh live-verified payload if matching)
  const baseActiveCustomer = isSearchMode ? selectedInlineCustomer : (selectedInlineCustomer || customer);
  const activeCustomer =
    liveVerifiedCustomer && baseActiveCustomer && String(liveVerifiedCustomer.id) === String(baseActiveCustomer.id)
      ? { ...baseActiveCustomer, ...liveVerifiedCustomer }
      : baseActiveCustomer;

  // Layer 2: Silent background stale-while-revalidate refresh whenever a customer is highlighted in search mode
  useEffect(() => {
    const refreshFn = refreshCustomerRef.current;
    if (!isOpen || !isSearchMode || !baseActiveCustomer?.id || !refreshFn) return;
    let cancelled = false;
    setVerifyStatus('checking');
    refreshFn(String(baseActiveCustomer.id))
      .then((fresh) => {
        if (cancelled) return;
        if (fresh && fresh.id) {
          setLiveVerifiedCustomer(fresh);
          setVerifyStatus('live');
        } else {
          setVerifyStatus('offline');
        }
      })
      .catch(() => {
        if (!cancelled) setVerifyStatus('offline');
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, isSearchMode, baseActiveCustomer?.id]);

  const effectiveMessGroups = messGroupsList.length > 0 ? messGroupsList : fetchedMessGroups;

  const enrolledGroups = useMemo(
    () => normalizeCustomerMessGroups(activeCustomer, effectiveMessGroups),
    [activeCustomer, effectiveMessGroups]
  );

  const isMessOnlyCustomer = Boolean(
    activeCustomer &&
      (activeCustomer.isMess || activeCustomer.isMessGroupOnly || (enrolledGroups.length >= 1 && activeCustomer.messOnly))
  );

  useEffect(() => {
    if (!isOpen) return;
    if (isMessOnlyCustomer) {
      setRouteMode('MESS');
    } else {
      setRouteMode('PERSONAL');
    }
    setSelectedMessIdx(0);
  }, [isOpen, activeCustomer?.id, isMessOnlyCustomer]);

  const currentBalance = Number(
    activeCustomer?.personalBalance !== undefined && activeCustomer?.personalBalance !== null
      ? activeCustomer.personalBalance
      : activeCustomer?.hasMessGroup && activeCustomer?.messShare != null
        ? Math.max(0, Number(activeCustomer.balance ?? activeCustomer.currentBalance ?? 0) - Number(activeCustomer.messShare || 0))
        : (activeCustomer?.balance ?? activeCustomer?.currentBalance ?? 0)
  );
  const depositHeld = Number(
    activeCustomer?.card_deposit_amount ?? activeCustomer?.depositAmount ?? activeCustomer?.depositHeld ?? 0
  );
  const creditLimit = Number(activeCustomer?.creditLimit ?? activeCustomer?.credit_limit ?? 0);
  const effectiveLimit = creditLimit > 0 ? creditLimit : 30.0;
  const projectedBalance = currentBalance + totalAmount;
  const isActiveFrozen = isCustomerLockedOrFrozen(activeCustomer);

  const accountDestinations = useMemo(() => {
    if (!activeCustomer) return [];
    const list: Array<{
      key: string;
      type: 'PERSONAL' | 'MESS';
      messIndex?: number;
      messGroup?: any;
      label: string;
      sublabel: string;
      balanceText: string;
    }> = [];

    if (!isMessOnlyCustomer) {
      list.push({
        key: 'PERSONAL',
        type: 'PERSONAL',
        label: activeCustomer.name,
        sublabel: 'Personal Khata Account',
        balanceText: `Bal: BD ${currentBalance.toFixed(3)} → ${projectedBalance.toFixed(3)}`,
      });
    }

    enrolledGroups.forEach((mg: any, idx: number) => {
      const mCount = Number(mg.memberCount || mg.members?.length || 0);
      const gTotal = Number(mg.totalBalance ?? mg.groupTotal ?? 0);
      const curShare = Number(
        mg.myShare ?? mg.memberShare ?? mg.equalSplitShare ?? (mCount > 0 ? gTotal / mCount : 0)
      );
      const perHead = mCount > 0 ? totalAmount / mCount : totalAmount;
      list.push({
        key: `MESS-${mg.id || idx}`,
        type: 'MESS',
        messIndex: idx,
        messGroup: mg,
        label: mg.group_name,
        sublabel: `Split across ${mCount || 'group'} members • Group BD ${gTotal.toFixed(3)}`,
        balanceText: `Share: BD ${curShare.toFixed(3)} → ${(curShare + perHead).toFixed(3)}`,
      });
    });

    return list;
  }, [activeCustomer, isMessOnlyCustomer, currentBalance, projectedBalance, enrolledGroups, totalAmount]);

  const activeMess = enrolledGroups[selectedMessIdx] || enrolledGroups[0] || null;
  const activeMessGroupTotal = Number(activeMess?.totalBalance ?? activeMess?.groupTotal ?? 0);
  const projectedMessGroupTotal = activeMessGroupTotal + totalAmount;

  const isCardlessSession = isSearchMode || (!customer && Boolean(activeCustomer));

  const handleConfirmCurrent = () => {
    if (!activeCustomer) return;
    if (isCardlessSession && isActiveFrozen) return;

    if (isCardlessSession && onSelectCustomerInline) {
      onSelectCustomerInline(activeCustomer);
    }

    const cardlessMeta: CardlessCreditMeta | undefined = isCardlessSession
      ? {
          lookupMethod: 'CARDLESS_SEARCH',
          reason: cardlessReason,
          query: searchQuery.trim() || undefined
        }
      : undefined;

    if (routeMode === 'PERSONAL') {
      onConfirmCredit('CREDIT_PERSONAL', undefined, activeCustomer, cardlessMeta);
    } else {
      if (!activeMess) return;
      onConfirmCredit('CREDIT_MESS', activeMess, activeCustomer, cardlessMeta);
    }
  };

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }

      const isTypingInSearch = document.activeElement === searchInputRef.current;

      if (isSearchMode && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        const hits = searchResult.hits;
        if (hits.length === 0) return;
        e.preventDefault();
        const curIdx = hits.findIndex((h) => String(h.customer?.id) === String(baseActiveCustomer?.id));
        const delta = e.key === 'ArrowDown' ? 1 : -1;
        const nextIdx = curIdx < 0 ? 0 : (curIdx + delta + hits.length) % hits.length;
        setSelectedInlineCustomer(hits[nextIdx].customer);
        return;
      }

      // Allow 1-9 account hotkeys unless the cashier is actively typing digits into the search input
      if (!isTypingInSearch || e.altKey) {
        const num = Number(e.key);
        if (num >= 1 && num <= 9 && accountDestinations[num - 1]) {
          e.preventDefault();
          const target = accountDestinations[num - 1];
          if (target.type === 'PERSONAL') {
            setRouteMode('PERSONAL');
          } else {
            setRouteMode('MESS');
            setSelectedMessIdx(target.messIndex ?? 0);
          }
          return;
        }
      }

      if (e.key === 'Enter' && activeCustomer && !isActiveFrozen) {
        if (isTypingInSearch && accountDestinations.length > 1) {
          // If customer has Personal + Mess options, first Enter moves out of search so cashier picks [1]/[2]/[3] safely
          e.preventDefault();
          searchInputRef.current?.blur();
          return;
        }
        e.preventDefault();
        handleConfirmCurrent();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  if (!isOpen) return null;

  const renderCardlessSearchWorkspace = () => (
    <div className="px-4 py-2.5 flex flex-col gap-2.5 overflow-hidden flex-1 min-h-0 bg-[#0b090a]">
      {/* SEARCH BAR + RECENT REGULAR CHIPS */}
      <div className="bg-[#161416] border border-[#2b272a] rounded-xl p-2.5 flex flex-col gap-2 shrink-0">
        <div className="relative flex items-center">
          <Search size={17} className="absolute left-3 text-indigo-400 pointer-events-none" />
          <input
            ref={searchInputRef}
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Name / Last-4 Phone / Mess / Card #..."
            className="w-full h-10 pl-10 pr-36 bg-[#0b090a] border-[1.5px] border-indigo-500/70 focus:border-indigo-400 focus:outline-none focus:ring-2 focus:ring-indigo-500/30 rounded-xl text-sm font-bold text-[#f8f9fa] placeholder:text-[#6c757d]"
          />
          <div className="absolute right-2.5 flex items-center gap-1.5">
            {searchQuery && (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  searchInputRef.current?.focus();
                }}
                className="px-2 py-1 rounded-lg bg-[#221f21] hover:bg-[#2c282b] text-[11px] font-bold text-[#adb5bd] cursor-pointer"
              >
                Clear
              </button>
            )}
            <span className="hidden sm:inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-indigo-500/15 border border-indigo-400/35 text-[10.5px] font-mono font-extrabold text-indigo-200">
              <Zap size={11} className="text-amber-300" />
              {searchResult.durationMs.toFixed(1)}ms
            </span>
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-[11px] font-bold text-[#adb5bd] mr-0.5">Recent:</span>
            {recentChips.length > 0 ? (
              recentChips.map((rc) => {
                const isPicked = String(baseActiveCustomer?.id) === String(rc.id);
                const frozen = isCustomerLockedOrFrozen(rc);
                return (
                  <button
                    key={rc.id}
                    type="button"
                    onClick={() => setSelectedInlineCustomer(rc)}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-extrabold border transition cursor-pointer ${
                      isPicked
                        ? 'bg-[#4f46e5] border-indigo-400 text-white'
                        : frozen
                          ? 'bg-rose-500/10 border-rose-500/35 text-rose-300'
                          : 'bg-[#221f21] hover:bg-[#2d292c] border-[#383336] text-[#f8f9fa]'
                    }`}
                  >
                    {rc.name}
                  </button>
                );
              })
            ) : (
              <span className="text-[11px] text-[#6c757d]">Start typing any name, phone last 4, or mess group</span>
            )}
          </div>

          <button
            type="button"
            onClick={onSwitchCustomer}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#221f21] hover:bg-[#2c282b] border border-[#383336] text-[11px] font-extrabold text-[#ced4da] cursor-pointer"
          >
            <UserPlus size={12} />
            <span>Register / Khata Hub</span>
          </button>
        </div>
      </div>

      {/* TWO-PANE WORKSPACE */}
      <div className="grid grid-cols-12 gap-2.5 flex-1 min-h-0 overflow-hidden">
        {/* LEFT PANE: LIVE FILTERED MATCHES */}
        <div className="col-span-6 bg-[#161416] border border-[#2b272a] rounded-2xl p-2.5 flex flex-col gap-1.5 min-h-0 overflow-hidden">
          <div className="flex items-center justify-between px-1 shrink-0">
            <span className="text-[11px] font-black text-[#adb5bd] uppercase tracking-wider">
              {searchQuery.trim()
                ? `Search Results (${searchResult.hits.length})`
                : `Quick Khata Directory (${searchResult.totalIndexed} Indexed)`}
            </span>
            {customer && (
              <button
                type="button"
                onClick={() => {
                  setSelectedInlineCustomer(customer);
                  setIsSearchMode(false);
                }}
                className="text-[11px] font-extrabold text-indigo-300 hover:text-indigo-200 cursor-pointer"
              >
                ← Keep {customer.name.split(' ')[0]}
              </button>
            )}
          </div>

          <div className="flex-1 overflow-y-auto space-y-1.5 pr-0.5 min-h-0">
            {searchResult.hits.length === 0 ? (
              <div className="h-full min-h-[200px] flex flex-col items-center justify-center text-center p-4 bg-[#0b090a] rounded-xl border border-dashed border-[#2b272a]">
                <p className="text-sm font-black text-[#f8f9fa]">No match for "{searchQuery}"</p>
                <p className="text-xs text-[#adb5bd] mt-1 mb-3">
                  Try last 4 digits of phone, initials, or register a new customer.
                </p>
                <button
                  type="button"
                  onClick={onSwitchCustomer}
                  className="px-3.5 py-2 rounded-xl bg-[#4f46e5] hover:bg-indigo-500 text-white text-xs font-black cursor-pointer inline-flex items-center gap-1.5"
                >
                  <UserPlus size={14} />
                  <span>Register New Khata Customer</span>
                </button>
              </div>
            ) : (
              searchResult.hits.map(({ customer: hitCust, matchType }) => {
                const isSelected = String(baseActiveCustomer?.id) === String(hitCust.id);
                const frozen = isCustomerLockedOrFrozen(hitCust);
                const bal = Number(hitCust.personalBalance ?? hitCust.currentBalance ?? hitCust.balance ?? 0);
                const lim = Number(hitCust.creditLimit ?? hitCust.credit_limit) > 0
                  ? Number(hitCust.creditLimit ?? hitCust.credit_limit)
                  : 30.0;
                const pct = Math.min(100, Math.round((bal / lim) * 100));
                const hitMesses = normalizeCustomerMessGroups(hitCust, effectiveMessGroups);

                return (
                  <button
                    key={hitCust.id}
                    type="button"
                    onClick={() => setSelectedInlineCustomer(hitCust)}
                    className={`w-full text-left p-3 rounded-xl border-[1.5px] transition-all cursor-pointer ${
                      frozen
                        ? isSelected
                          ? 'bg-rose-950/35 border-rose-500/80 opacity-90'
                          : 'bg-[#0b090a] border-rose-500/30 opacity-75 hover:opacity-95'
                        : isSelected
                          ? 'bg-indigo-500/12 border-indigo-400 shadow-[0_0_0_1px_rgba(99,102,241,0.35)]'
                          : 'bg-[#0b090a] hover:bg-[#1b181b] border-[#2b272a]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-sm font-black text-[#f8f9fa] truncate uppercase">
                          {hitCust.name}
                        </span>
                        <span className="text-[11px] font-mono text-[#adb5bd] shrink-0">
                          {formatCompactPhone(hitCust.phone)}
                        </span>
                      </div>

                      {frozen ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-rose-500/20 border border-rose-500/50 text-[10px] font-black text-rose-300 shrink-0">
                          <Lock size={10} />
                          FROZEN — BLOCKED
                        </span>
                      ) : matchType === 'PHONE_LAST4' || matchType === 'MESS' ? (
                        <span className="px-2 py-0.5 rounded-md bg-indigo-500/20 border border-indigo-400/40 text-[10px] font-mono font-black text-indigo-200 shrink-0">
                          {matchType === 'PHONE_LAST4' ? 'PHONE' : 'MESS'}
                        </span>
                      ) : (
                        <span className="px-2 py-0.5 rounded-md bg-emerald-500/15 border border-emerald-500/40 text-[10px] font-black text-emerald-300 shrink-0">
                          OK
                        </span>
                      )}
                    </div>

                    {/* Headroom Bar */}
                    <div className="mt-2">
                      <div className="h-1.5 w-full rounded-full bg-[#221f21] overflow-hidden">
                        <div
                          className={`h-full rounded-full transition-all ${
                            frozen || pct >= 100
                              ? 'bg-rose-500'
                              : pct >= 85
                                ? 'bg-amber-400'
                                : 'bg-emerald-500'
                          }`}
                          style={{ width: `${Math.max(4, pct)}%` }}
                        />
                      </div>
                      <div className="flex items-center justify-between text-[11px] mt-1">
                        <span className="text-[#adb5bd]">
                          Personal: <strong className="font-mono text-[#f8f9fa]">BD {bal.toFixed(3)}</strong>{' '}
                          <span className="text-[#6c757d]">/ Limit {lim.toFixed(3)}</span>
                        </span>
                      </div>
                    </div>

                    {hitMesses.length > 0 && (
                      <div className="flex items-center gap-1.5 flex-wrap mt-1.5">
                        {hitMesses.map((hm, i) => (
                          <span
                            key={hm.id || i}
                            className="px-2 py-0.5 rounded bg-[#221f21] border border-[#383336] text-[10px] font-extrabold text-indigo-200 uppercase"
                          >
                            {hm.group_name}
                          </span>
                        ))}
                      </div>
                    )}
                  </button>
                );
              })
            )}
          </div>
        </div>

        {/* RIGHT PANE: ONE-SCREEN ACCOUNT & SECURITY CONFIRMATION */}
        <div className="col-span-6 bg-[#161416] border border-[#2b272a] rounded-2xl p-3 flex flex-col justify-between gap-2 min-h-0 overflow-y-auto">
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-black text-[#adb5bd] uppercase tracking-wider">
                One-Screen Account &amp; Security Confirmation
              </span>
              {activeCustomer && (
                <span
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-extrabold border ${
                    verifyStatus === 'live'
                      ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                      : verifyStatus === 'checking'
                        ? 'bg-indigo-500/15 border-indigo-400/40 text-indigo-200'
                        : 'bg-[#221f21] border-[#383336] text-[#adb5bd]'
                  }`}
                >
                  {verifyStatus === 'checking' && <RefreshCw size={10} className="animate-spin" />}
                  {verifyStatus === 'live' ? 'Live Verified' : verifyStatus === 'checking' ? 'Syncing...' : 'Local RAM'}
                </span>
              )}
            </div>

            {/* Bill Pill */}
            <div className="bg-[#0b090a] border border-[#2b272a] rounded-xl px-3.5 py-2.5 flex items-center justify-between">
              <div>
                <div className="text-xs font-black text-[#adb5bd]">
                  THIS BILL:{' '}
                  <span className="font-mono text-sm text-emerald-400">BD {totalAmount.toFixed(3)}</span>{' '}
                  <span className="text-[#f8f9fa]">({cart.length} Items)</span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowCartItemsInSearch((v) => !v)}
                className="px-2.5 py-1 rounded-lg bg-[#221f21] hover:bg-[#2c282b] border border-[#383336] text-[10.5px] font-extrabold text-[#ced4da] cursor-pointer"
              >
                {showCartItemsInSearch ? 'Hide Items' : 'View Items'}
              </button>
            </div>

            {showCartItemsInSearch && (
              <div className="bg-[#0b090a] border border-[#2b272a] rounded-xl px-3 py-2 max-h-[100px] overflow-y-auto divide-y divide-[#161416]">
                {cart.map((item, idx) => {
                  const q = Number(item.qty ?? item.quantity ?? 1);
                  const unitPrice = Math.max(0, Number(item.sellingPrice ?? item.price ?? 0));
                  return (
                    <div key={`${item.id}-${idx}`} className="flex items-center justify-between py-1 text-[11px]">
                      <span className="text-[#f8f9fa] font-bold truncate pr-2">
                        {item.is_weighed_item ? `${q.toFixed(3)} kg` : `${q}×`} {item.name}
                      </span>
                      <span className="font-mono font-black text-[#adb5bd] shrink-0">
                        BD {(unitPrice * q).toFixed(3)}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}

            {/* Account Destination Tiles */}
            {!activeCustomer ? (
              <div className="p-5 rounded-xl bg-[#0b090a] border border-dashed border-[#2b272a] text-center text-xs text-[#adb5bd]">
                Select any customer on the left or tap an NFC card on the reader.
              </div>
            ) : isActiveFrozen ? (
              <div className="p-4 rounded-xl bg-rose-950/35 border border-rose-500/60 text-rose-200 space-y-1">
                <div className="flex items-center gap-2 text-sm font-black text-rose-300">
                  <Lock size={16} />
                  <span>{activeCustomer.name.toUpperCase()} — ACCOUNT FROZEN</span>
                </div>
                <p className="text-xs text-rose-200/85">
                  Cardless credit is blocked on frozen accounts. {activeCustomer.freeze_reason ? `Reason: ${activeCustomer.freeze_reason}` : 'Customer must unfreeze from Khata Hub or Owner PIN.'}
                </p>
              </div>
            ) : (
              <div className="space-y-2 max-h-[210px] overflow-y-auto pr-0.5">
                {accountDestinations.map((dest, idx) => {
                  const isSelected =
                    dest.type === 'PERSONAL'
                      ? routeMode === 'PERSONAL'
                      : routeMode === 'MESS' && selectedMessIdx === dest.messIndex;
                  return (
                    <button
                      key={dest.key}
                      type="button"
                      onClick={() => {
                        if (dest.type === 'PERSONAL') {
                          setRouteMode('PERSONAL');
                        } else {
                          setRouteMode('MESS');
                          setSelectedMessIdx(dest.messIndex ?? 0);
                        }
                      }}
                      className={`w-full p-3 rounded-xl border-[1.5px] text-left flex items-center justify-between gap-3 cursor-pointer transition-all ${
                        isSelected
                          ? 'bg-[#4f46e5]/20 border-indigo-400 text-white shadow-[0_6px_18px_rgba(79,70,229,0.22)]'
                          : 'bg-[#0b090a] hover:bg-[#1e1b1e] border-[#2b272a] text-[#f8f9fa]'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 text-xs font-black">
                          <span className="px-1.5 py-0.5 rounded bg-white/10 font-mono text-[10px]">
                            [{idx + 1}]
                          </span>
                          <span className="truncate">{dest.label}</span>
                        </div>
                        <div className="text-[11px] text-[#adb5bd] mt-0.5 truncate">{dest.sublabel}</div>
                      </div>
                      <div className="text-[11px] font-mono font-extrabold text-emerald-300 shrink-0 text-right">
                        {dest.balanceText.replace(/^Bal:\s*|^Share:\s*/, '')}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* CARDLESS AUDIT STRIP + CONFIRM */}
          <div className="space-y-2.5 pt-1">
            <div className="bg-amber-500/10 border border-amber-500/40 rounded-xl p-2.5 space-y-2">
              <div className="flex items-center gap-2 text-[11px] font-extrabold text-amber-300">
                <ShieldAlert size={14} className="shrink-0" />
                <span>CARDLESS AUDIT: Logged to Blackbox + Instant WhatsApp Alert</span>
              </div>
              <div className="flex items-center gap-1.5 flex-wrap">
                {CARDLESS_REASONS.map((reason) => {
                  const active = cardlessReason === reason;
                  return (
                    <button
                      key={reason}
                      type="button"
                      onClick={() => setCardlessReason(reason)}
                      className={`px-2.5 py-1 rounded-lg text-[10.5px] font-black border cursor-pointer transition ${
                        active
                          ? 'bg-amber-500 text-[#0b090a] border-amber-400'
                          : 'bg-[#161416] text-[#ced4da] border-[#383336] hover:bg-[#221f21]'
                      }`}
                    >
                      {reason}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  const next = !autoPrint;
                  setAutoPrint(next);
                  localStorage.setItem('pos_auto_print_receipt', JSON.stringify(next));
                  onToggleAutoPrint?.(next);
                }}
                className="h-12 px-3.5 rounded-xl bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] text-[#f8f9fa] text-[11px] font-black cursor-pointer inline-flex items-center gap-1.5 shrink-0"
                title="Toggle thermal receipt auto-print"
              >
                <Printer size={15} />
                <span>{autoPrint ? 'PRINT ON' : 'PRINT OFF'}</span>
              </button>

              <button
                type="button"
                disabled={!activeCustomer || isActiveFrozen}
                onClick={handleConfirmCurrent}
                className="h-12 flex-1 rounded-xl bg-[#4f46e5] hover:bg-indigo-500 disabled:opacity-40 disabled:cursor-not-allowed border border-indigo-400 text-white text-sm font-black flex items-center justify-center gap-2 cursor-pointer shadow-[0_10px_26px_rgba(79,70,229,0.34)]"
              >
                <CheckCircle2 size={18} />
                <span>
                  {!activeCustomer
                    ? `Select Customer (BD ${totalAmount.toFixed(3)})`
                    : isActiveFrozen
                      ? 'Account Frozen — Blocked'
                      : routeMode === 'PERSONAL'
                        ? `CONFIRM PERSONAL CREDIT — BD ${totalAmount.toFixed(3)}`
                        : `CONFIRM MESS CREDIT — BD ${totalAmount.toFixed(3)}`}
                </span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );

  const renderLinkedCustomerWorkspace = () => (
    <div className="px-6 py-4 flex flex-col gap-3.5 overflow-y-auto flex-1 bg-[#0b090a]">
      {/* LINKED ACCOUNT + FULL CART BREAKDOWN */}
      <div className="bg-[#161416] border border-[#2b272a] rounded-2xl p-4 flex flex-col gap-3">
        {/* Customer Bar */}
        <div className="flex items-center justify-between gap-3 pb-3 border-b border-[#2b272a]">
          {activeCustomer ? (
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-base font-black text-[#f8f9fa] truncate">
                  {activeCustomer.name}
                </span>
                {activeCustomer.customerCode && (
                  <span className="px-2 py-0.5 rounded-md bg-[#221f21] border border-[#383336] text-[10.5px] font-mono font-extrabold text-[#ced4da]">
                    {activeCustomer.customerCode}
                  </span>
                )}
                {activeCustomer.cardUid && (
                  <span className="px-2 py-0.5 rounded-md bg-emerald-500/15 border border-emerald-500/40 text-[10.5px] font-mono font-extrabold text-emerald-300">
                    NFC: {activeCustomer.cardUid}
                  </span>
                )}
                {activeMess && (
                  <span className="px-2 py-0.5 rounded-md bg-indigo-500/20 border border-indigo-400/45 text-[10.5px] font-extrabold text-indigo-200">
                    {activeMess.group_name}
                  </span>
                )}
              </div>
              <div className="text-xs text-[#adb5bd] mt-1.5 flex items-center gap-2 flex-wrap">
                {!isMessOnlyCustomer && (
                  <span className="px-2 py-0.5 rounded-md bg-[#0b090a] border border-[#2b272a] text-[#f8f9fa]">
                    👤 Personal: <strong className="font-mono text-white">BD {currentBalance.toFixed(3)}</strong>
                  </span>
                )}
                {enrolledGroups.length > 0 ? (
                  enrolledGroups.map((mg: any, i: number) => (
                    <span
                      key={mg.id || i}
                      className="px-2 py-0.5 rounded-md bg-indigo-500/15 border border-indigo-400/35 text-indigo-200"
                    >
                      👥 {mg.group_name}: <strong className="font-mono">BD {Number(mg.totalBalance ?? 0).toFixed(3)}</strong>
                      {mg.memberCount > 0 && (
                        <span className="text-indigo-300/80 ml-1 font-mono">
                          (Share BD {Number(mg.myShare ?? 0).toFixed(3)})
                        </span>
                      )}
                    </span>
                  ))
                ) : (
                  <span className="px-2 py-0.5 rounded-md bg-[#0b090a] border border-[#2b272a] text-[#6c757d]">
                    No mess group linked
                  </span>
                )}
                {depositHeld > 0 && (
                  <span>
                    Deposit: <strong className="font-mono text-emerald-400">BD {depositHeld.toFixed(3)}</strong>
                  </span>
                )}
                <span>
                  Limit: <strong className="font-mono text-[#f8f9fa]">BD {effectiveLimit.toFixed(3)}</strong>
                </span>
              </div>
            </div>
          ) : (
            <div className="flex items-center gap-2.5 text-amber-300">
              <Radio size={18} className="animate-pulse" />
              <div>
                <div className="text-sm font-black">No Customer Linked Yet</div>
                <div className="text-xs text-[#adb5bd]">
                  Tap NFC card or use instant cardless search
                </div>
              </div>
            </div>
          )}

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setIsSearchMode(true)}
              className="px-3.5 py-2 rounded-xl bg-[#4f46e5]/20 hover:bg-[#4f46e5]/30 border border-indigo-400/45 text-indigo-200 text-xs font-extrabold cursor-pointer whitespace-nowrap inline-flex items-center gap-1.5"
            >
              <Search size={14} />
              <span>Search Customer</span>
            </button>
            <button
              type="button"
              onClick={onSwitchCustomer}
              className="px-3 py-2 rounded-xl bg-[#221f21] hover:bg-[#2c282b] border border-[#383336] text-[#f8f9fa] text-xs font-extrabold cursor-pointer whitespace-nowrap"
            >
              Khata Hub
            </button>
          </div>
        </div>

        {/* Itemized Cart Lines */}
        <div className="bg-[#0b090a] border border-[#2b272a] rounded-xl px-3 py-2 max-h-[152px] overflow-y-auto divide-y divide-[#161416]">
          {cart.map((item, idx) => {
            const q = Number(item.qty ?? item.quantity ?? 1);
            const unitPrice = Math.max(0, Number(item.sellingPrice ?? item.price ?? 0));
            const lineTot = unitPrice * q;
            return (
              <div key={`${item.id}-${idx}`} className="flex items-center justify-between py-1.5 text-xs">
                <div className="flex items-center gap-2.5 min-w-0 pr-2">
                  <span className="font-mono font-extrabold text-[#adb5bd] min-w-[74px] shrink-0">
                    {item.is_weighed_item ? `${q.toFixed(3)} kg` : `${q} × ${unitPrice.toFixed(3)}`}
                  </span>
                  <span className="font-extrabold text-[#f8f9fa] truncate">{item.name}</span>
                </div>
                <span className="font-mono font-black text-[#f8f9fa] shrink-0">
                  BD {lineTot.toFixed(3)}
                </span>
              </div>
            );
          })}
        </div>

        {/* 4-Cell Totals Strip */}
        <div className="grid grid-cols-4 gap-2.5">
          <div className="bg-[#0b090a] border border-[#2b272a] rounded-xl px-3 py-2">
            <div className="text-[10px] font-extrabold text-[#adb5bd] uppercase tracking-wider">Subtotal / VAT</div>
            <div className="font-mono text-xs font-black text-[#f8f9fa] mt-0.5">
              {subtotal.toFixed(3)} + {vat.toFixed(3)}
            </div>
          </div>
          <div className="bg-[#0b090a] border border-[#2b272a] rounded-xl px-3 py-2">
            <div className="text-[10px] font-extrabold text-[#adb5bd] uppercase tracking-wider">This Bill</div>
            <div className="font-mono text-sm font-black text-indigo-400 mt-0.5">
              BD {totalAmount.toFixed(3)}
            </div>
          </div>
          <div className="bg-[#0b090a] border border-[#2b272a] rounded-xl px-3 py-2">
            <div className="text-[10px] font-extrabold text-[#adb5bd] uppercase tracking-wider">
              {routeMode !== 'PERSONAL' && activeMess ? 'Mess Group Bal' : 'Personal Khata'}
            </div>
            <div className="font-mono text-sm font-black text-[#f8f9fa] mt-0.5">
              BD {(routeMode !== 'PERSONAL' && activeMess ? activeMessGroupTotal : currentBalance).toFixed(3)}
            </div>
          </div>
          <div className="bg-[#0b090a] border border-indigo-500/45 rounded-xl px-3 py-2">
            <div className="text-[10px] font-extrabold text-[#adb5bd] uppercase tracking-wider">
              {routeMode !== 'PERSONAL' && activeMess ? 'Group After (+Share)' : 'After Charge'}
            </div>
            <div className="font-mono text-sm font-black text-emerald-400 mt-0.5">
              BD {(routeMode !== 'PERSONAL' && activeMess ? projectedMessGroupTotal : projectedBalance).toFixed(3)}
            </div>
          </div>
        </div>
      </div>

      {/* DYNAMIC CUSTOMER ACCOUNTS ONLY (PERSONAL + ENROLLED MESSES) */}
      <div className="space-y-2">
        <div className="text-[11px] font-black text-[#adb5bd] uppercase tracking-wider">
          {activeCustomer ? `${activeCustomer.name}'s Credit Accounts` : 'Credit Account Destination'}
        </div>

        {activeCustomer && accountDestinations.length > 0 && (
          <div
            className={`grid gap-2.5 ${
              accountDestinations.length === 1
                ? 'grid-cols-1'
                : accountDestinations.length === 2
                  ? 'grid-cols-2'
                  : 'grid-cols-2 sm:grid-cols-3'
            }`}
          >
            {accountDestinations.map((dest, idx) => {
              const isSelected =
                dest.type === 'PERSONAL'
                  ? routeMode === 'PERSONAL'
                  : routeMode === 'MESS' && selectedMessIdx === dest.messIndex;

              return (
                <button
                  key={dest.key}
                  type="button"
                  onClick={() => {
                    if (dest.type === 'PERSONAL') {
                      setRouteMode('PERSONAL');
                    } else {
                      setRouteMode('MESS');
                      setSelectedMessIdx(dest.messIndex ?? 0);
                    }
                  }}
                  className={`p-3.5 rounded-2xl border-[1.5px] text-left flex flex-col justify-between gap-2 min-h-[104px] cursor-pointer transition-all ${
                    isSelected
                      ? 'bg-[#4f46e5] border-indigo-400 text-white shadow-[0_10px_26px_rgba(79,70,229,0.34)]'
                      : 'bg-[#161416] hover:bg-[#1e1b1e] border-[#2b272a] text-[#f8f9fa]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 w-full">
                    <span className="flex items-center gap-1.5 text-sm font-black tracking-tight min-w-0">
                      {dest.type === 'PERSONAL' ? <User size={15} className="shrink-0" /> : <Users size={15} className="shrink-0" />}
                      <span className="truncate">{dest.label}</span>
                    </span>
                    <span className="px-1.5 py-0.5 rounded bg-white/15 text-[10px] font-mono font-black shrink-0">
                      [{idx + 1}]
                    </span>
                  </div>
                  <div className={`text-[11.5px] leading-snug ${isSelected ? 'text-indigo-100' : 'text-[#adb5bd]'}`}>
                    {dest.sublabel}
                  </div>
                  <div className={`pt-1.5 border-t text-[11px] font-mono font-extrabold w-full ${isSelected ? 'border-white/20 text-indigo-100' : 'border-[#2b272a] text-[#ced4da]'}`}>
                    {dest.balanceText}
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* PRINT TOGGLE BAR */}
      <div className="flex items-center justify-between px-4 py-2.5 bg-[#161416] border border-[#2b272a] rounded-2xl">
        <div className="flex items-center gap-2.5 text-xs font-bold text-[#f8f9fa]">
          <Printer size={17} className="text-[#adb5bd]" />
          <span>Thermal Khata receipt auto-print &amp; WhatsApp slip</span>
        </div>
        <button
          type="button"
          onClick={() => {
            const next = !autoPrint;
            setAutoPrint(next);
            localStorage.setItem('pos_auto_print_receipt', JSON.stringify(next));
            onToggleAutoPrint?.(next);
          }}
          className="px-4 py-1.5 rounded-xl text-xs font-black bg-[#f8f9fa] hover:bg-white text-[#0b090a] border-2 border-white cursor-pointer"
        >
          {autoPrint ? 'PRINT: ON' : 'PRINT: OFF'}
        </button>
      </div>

      {/* ACTION BUTTONS */}
      <div className="flex items-center gap-3 pt-0.5">
        <button
          type="button"
          onClick={onClose}
          className="h-14 px-7 rounded-2xl bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] text-[#f8f9fa] text-sm font-extrabold cursor-pointer"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={handleConfirmCurrent}
          className="h-14 flex-1 rounded-2xl bg-[#4f46e5] hover:bg-indigo-500 border border-indigo-400 text-white text-base font-black flex items-center justify-center gap-2 cursor-pointer shadow-[0_10px_26px_rgba(79,70,229,0.34)]"
        >
          <CheckCircle2 size={20} />
          <span>
            {routeMode === 'PERSONAL'
              ? `Confirm Personal Credit (BD ${totalAmount.toFixed(3)})`
              : `Confirm Mess Credit — ${activeMess?.group_name || 'Mess'} (BD ${totalAmount.toFixed(3)})`}
          </span>
        </button>
      </div>
    </div>
  );

  return (
    <div
      className={`fixed inset-0 z-[99999] flex ${isSearchMode ? 'items-start pt-2' : 'items-center'} justify-center p-2.5 select-none`}
      style={{ backgroundColor: 'rgba(0, 0, 0, 0.84)' }}
      onClick={onClose}
    >
      <div
        className={`w-full ${isSearchMode ? 'max-w-[1060px] h-[calc(100dvh-16px)] max-h-[680px]' : 'max-w-[820px] max-h-[95vh]'} bg-[#0b090a] text-[#f8f9fa] rounded-[20px] border border-[#2b272a] shadow-[0_24px_48px_rgba(0,0,0,0.88)] overflow-hidden flex flex-col`}
        onClick={(e) => e.stopPropagation()}
      >
        {/* HEADER (Sticky top bar with instant Charge button so soft keyboard never hides action!) */}
        <div className="px-4 py-2.5 bg-[#161416] border-b border-[#2b272a] flex items-center justify-between shrink-0 gap-2.5">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-indigo-500/15 border border-indigo-400/40 flex items-center justify-center text-indigo-400 shrink-0">
              <CreditCard size={18} />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-[16px] font-black text-[#f8f9fa] tracking-tight m-0">
                  Credit &amp; Khata Checkout
                </h2>
                {isSearchMode ? (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-indigo-500/20 border border-indigo-400/45 text-indigo-200 text-[10px] font-mono font-extrabold">
                    <Zap size={10} className="text-amber-300" />
                    {searchResult.durationMs.toFixed(1)}ms • {searchResult.totalIndexed} ACCOUNTS
                  </span>
                ) : (
                  <span className="px-2 py-0.5 rounded-md bg-indigo-500/20 border border-indigo-400/45 text-indigo-200 text-[10px] font-mono font-extrabold">
                    KHATA / NFC
                  </span>
                )}
              </div>
              <p className="text-[11px] text-[#adb5bd] mt-0.5 truncate">
                {isSearchMode
                  ? 'Tap Recent or Search Name / Last-4 Phone / Mess — NFC not required'
                  : 'Review cart items and select customer credit account'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {isSearchMode && activeCustomer && !isActiveFrozen && (
              <button
                type="button"
                onClick={handleConfirmCurrent}
                className="h-9 px-3.5 rounded-xl bg-[#4f46e5] hover:bg-indigo-500 border border-indigo-400 text-white text-xs font-black inline-flex items-center gap-1.5 cursor-pointer shadow-md"
              >
                <CheckCircle2 size={15} />
                <span>
                  {routeMode === 'PERSONAL'
                    ? `CHARGE PERSONAL BD ${totalAmount.toFixed(3)}`
                    : `CHARGE MESS BD ${totalAmount.toFixed(3)}`}
                </span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="w-9 h-9 rounded-xl bg-[#221f21] border border-[#383336] text-[#adb5bd] hover:text-white flex items-center justify-center cursor-pointer shrink-0"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {/* BODY */}
        {isSearchMode ? renderCardlessSearchWorkspace() : renderLinkedCustomerWorkspace()}

        {/* KEYBOARD SHORTCUT FOOTER IN SEARCH MODE */}
        {isSearchMode && (
          <div className="px-6 py-2 bg-[#161416] border-t border-[#2b272a] flex items-center justify-between text-[11px] text-[#adb5bd] shrink-0">
            <div className="flex items-center gap-3 flex-wrap">
              <span><kbd className="px-1.5 py-0.5 rounded bg-[#221f21] border border-[#383336] text-[#f8f9fa] font-mono">F3</kbd> Credit Search</span>
              <span><kbd className="px-1.5 py-0.5 rounded bg-[#221f21] border border-[#383336] text-[#f8f9fa] font-mono">↑↓</kbd> Navigate</span>
              <span><kbd className="px-1.5 py-0.5 rounded bg-[#221f21] border border-[#383336] text-[#f8f9fa] font-mono">1-3</kbd> Select Account</span>
              <span><kbd className="px-1.5 py-0.5 rounded bg-[#221f21] border border-[#383336] text-[#f8f9fa] font-mono">Enter</kbd> Charge</span>
            </div>
            <span className="hidden sm:inline text-[#6c757d]">NFC card taps queue safely in background</span>
          </div>
        )}
      </div>
    </div>
  );
}
