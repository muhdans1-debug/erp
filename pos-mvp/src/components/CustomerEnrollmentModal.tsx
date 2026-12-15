// pos-mvp/src/components/CustomerEnrollmentModal.tsx
// 3/4-Screen Enterprise Khata & NFC Card Studio:
// Supports 1-tap Cart Linking, Live NFC Card Inspection, Safe Unbinding, and Account-to-Account Rebinding.

import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  CreditCard,
  Search,
  UserPlus,
  RefreshCw,
  ArrowRight,
  Link2Off,
  ShieldAlert,
  Lock,
  CheckCircle2,
  X,
  Radio,
  Users,
  ShoppingCart,
} from 'lucide-react';
import { Customer } from '../types/pos';
import { createManagerAuthHeaders, getManagerPin } from '../utils/authUtils';
import { getApiBaseUrl } from '../utils/apiConfig';

export interface CustomerEnrollmentModalProps {
  isOpen: boolean;
  onClose: () => void;
  customersList: Customer[];
  onSelectCustomer: (customer: Customer) => void;
  onCreateCustomer: (
    name: string,
    phone?: string,
    cardUid?: string,
    previousBalance?: number,
    cardDepositAmount?: number,
    cardType?: string,
    paydayDayOfMonth?: number,
    depositPaymentMode?: 'DEFERRED_PAYDAY' | 'CASH_UPFRONT'
  ) => Promise<any> | void;
  onBindCard: (customerId: string, cardUid: string, depositAmount?: number) => void;
  lastDetectedUid: string | null;
  bindingCustomerId: string | null;
  setBindingCustomerId: (id: string | null) => void;
  newCustCardUid: string;
  setNewCustCardUid: (uid: string) => void;
  apiBase?: string;
  onCardsUpdated?: () => void | Promise<void>;
}

type StudioMode = 'CARD' | 'CUSTOMER' | 'CREATE';
type DirectoryFilter = 'ALL' | 'WITH_CARD' | 'NO_CARD' | 'FROZEN';

interface CardInspectState {
  status: 'AVAILABLE' | 'BOUND_PERSONAL' | 'BOUND_INACTIVE' | 'BOUND_MESS';
  tag_id: string;
  requiresManagerPin: boolean;
  holder: {
    id: string;
    name: string;
    phone?: string | null;
    cardType?: string;
    isActive?: boolean;
    currentBalance: number;
    cardDepositAmount: number;
    cardDepositStatus: string;
    memberCount?: number;
  } | null;
}

const getCustCardUid = (c: any): string =>
  String(c?.cardUid || c?.nfcCardId || c?.nfc_card_id || '').trim().toUpperCase();

const getCustBalance = (c: any): number =>
  Number(c?.currentBalance ?? c?.personalBalance ?? c?.balance ?? 0);

export const CustomerEnrollmentModal: React.FC<CustomerEnrollmentModalProps> = ({
  isOpen,
  onClose,
  customersList,
  onSelectCustomer,
  onCreateCustomer,
  lastDetectedUid,
  setBindingCustomerId,
  newCustCardUid,
  setNewCustCardUid,
  apiBase,
  onCardsUpdated,
}) => {
  const [mode, setMode] = useState<StudioMode>('CREATE');
  const [dirFilter, setDirFilter] = useState<DirectoryFilter>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCustomerId, setSelectedCustomerId] = useState<string | null>(null);

  // Live Card Inspector & Rebind State
  const [inspectUid, setInspectUid] = useState('');
  const [inspectState, setInspectState] = useState<CardInspectState | null>(null);
  const [inspectLoading, setInspectLoading] = useState(false);
  const [targetCustomerId, setTargetCustomerId] = useState<string>('');
  const [targetSearch, setTargetSearch] = useState('');
  const [transferDepositMode, setTransferDepositMode] = useState<'NONE' | 'DEFERRED_PAYDAY' | 'CASH_UPFRONT'>('NONE');
  const [transferDepositAmt, setTransferDepositAmt] = useState('0.000');
  const [managerPinInput, setManagerPinInput] = useState('');
  const [needsPinPrompt, setNeedsPinPrompt] = useState(false);
  const [confirmDebtTransfer, setConfirmDebtTransfer] = useState(false);
  const [rebindBusy, setRebindBusy] = useState(false);
  const [studioNotice, setStudioNotice] = useState<{ type: 'ok' | 'err' | 'warn'; text: string } | null>(null);

  // New Customer Enrollment State
  const [newCustName, setNewCustName] = useState('');
  const [newCustPhone, setNewCustPhone] = useState('');
  const [newCustPrevBalance, setNewCustPrevBalance] = useState('');
  const [cardType, setCardType] = useState<'PHYSICAL_NFC' | 'DIGITAL_PASS'>('PHYSICAL_NFC');
  const [depositAmount, setDepositAmount] = useState('3.000');
  const [depositPaymentMode, setDepositPaymentMode] = useState<'DEFERRED_PAYDAY' | 'CASH_UPFRONT'>('DEFERRED_PAYDAY');
  const [paydayDay, setPaydayDay] = useState('28');

  const resolvedBase = useMemo(
    () => String(apiBase || getApiBaseUrl() || '').replace(/\/+$/, ''),
    [apiBase]
  );

  const selectedCustomer = useMemo(
    () => customersList.find((c) => c.id === selectedCustomerId) || null,
    [customersList, selectedCustomerId]
  );

  const inspectCardUid = useCallback(
    async (rawUid: string, switchToCardMode = true) => {
      const clean = String(rawUid || '').trim().toUpperCase();
      if (!clean) return;
      setInspectUid(clean);
      setNewCustCardUid(clean);
      setStudioNotice(null);
      setNeedsPinPrompt(false);
      setConfirmDebtTransfer(false);
      if (switchToCardMode) setMode('CARD');
      setInspectLoading(true);
      try {
        const res = await fetch(`${resolvedBase}/api/nfc/inspect/${encodeURIComponent(clean)}`, {
          cache: 'no-store',
        });
        const data = await res.json();
        if (res.ok && data?.success) {
          setInspectState(data);
          setNeedsPinPrompt(Boolean(data.requiresManagerPin));
          // Default physical transfer deposit to BD 0.000 (no double-charging customer)
          setTransferDepositMode('NONE');
          setTransferDepositAmt('0.000');
        } else {
          setStudioNotice({ type: 'err', text: data?.error || 'Could not inspect NFC card.' });
        }
      } catch (err: any) {
        setStudioNotice({ type: 'err', text: err?.message || 'Network error inspecting card.' });
      } finally {
        setInspectLoading(false);
      }
    },
    [resolvedBase, setNewCustCardUid]
  );

  // Auto-listen to NFC taps while modal is open
  useEffect(() => {
    if (!isOpen) return;
    const handleNfc = (e: any) => {
      const uid = e?.detail?.tag_id || e?.detail?.nfcId || (typeof e?.detail === 'string' ? e.detail : '');
      if (uid) {
        inspectCardUid(uid, true);
      }
    };
    window.addEventListener('sunmi-nfc-scan', handleNfc);
    window.addEventListener('sunmi-nfc-broadcast', handleNfc);
    return () => {
      window.removeEventListener('sunmi-nfc-scan', handleNfc);
      window.removeEventListener('sunmi-nfc-broadcast', handleNfc);
    };
  }, [isOpen, inspectCardUid]);

  // If checkout already detected an unregistered UID right before opening modal, inspect it automatically
  useEffect(() => {
    if (isOpen && lastDetectedUid) {
      inspectCardUid(lastDetectedUid, true);
    }
  }, [isOpen, lastDetectedUid, inspectCardUid]);

  // Esc key to close
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
        setBindingCustomerId(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose, setBindingCustomerId]);

  const filteredDirectory = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return customersList.filter((c: any) => {
      const uid = getCustCardUid(c);
      if (dirFilter === 'WITH_CARD' && !uid) return false;
      if (dirFilter === 'NO_CARD' && uid) return false;
      if (dirFilter === 'FROZEN' && !c.is_frozen) return false;
      if (!q) return true;
      return (
        String(c.name || '').toLowerCase().includes(q) ||
        String(c.phone || '').toLowerCase().includes(q) ||
        uid.toLowerCase().includes(q) ||
        String(c.id || '').toLowerCase().includes(q)
      );
    });
  }, [customersList, dirFilter, searchQuery]);

  const targetCustomerOptions = useMemo(() => {
    const q = targetSearch.trim().toLowerCase();
    return customersList
      .filter((c) => c.id !== inspectState?.holder?.id)
      .filter((c: any) => {
        if (!q) return true;
        return (
          String(c.name || '').toLowerCase().includes(q) ||
          String(c.phone || '').toLowerCase().includes(q) ||
          getCustCardUid(c).toLowerCase().includes(q)
        );
      })
      .slice(0, 40);
  }, [customersList, targetSearch, inspectState?.holder?.id]);

  if (!isOpen) return null;

  const executeRebindOrUnbind = async (
    action: 'UNBIND' | 'REBIND',
    overrideTargetId?: string,
    overrideForce?: boolean
  ) => {
    const uid = inspectUid.trim().toUpperCase();
    const finalTarget = overrideTargetId || targetCustomerId;
    if (!uid) return;
    if (action === 'REBIND' && !finalTarget) {
      setStudioNotice({ type: 'warn', text: 'Select a target customer to transfer/bind this card.' });
      return;
    }

    setRebindBusy(true);
    setStudioNotice(null);
    try {
      const pinToUse = managerPinInput.trim() || getManagerPin();
      const mgrHeaders = await createManagerAuthHeaders(pinToUse || undefined);
      const depVal =
        action === 'REBIND'
          ? transferDepositMode === 'NONE'
            ? 0
            : Number(transferDepositAmt) || 0
          : undefined;

      const res = await fetch(`${resolvedBase}/api/nfc/rebind`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-pos-client': 'store-pos',
          ...mgrHeaders,
        },
        body: JSON.stringify({
          tag_id: uid,
          action,
          targetCustomerId: action === 'REBIND' ? finalTarget : undefined,
          forceTransfer: Boolean(overrideForce || confirmDebtTransfer),
          depositAmount: depVal,
          depositPaymentMode: transferDepositMode === 'CASH_UPFRONT' ? 'CASH_UPFRONT' : 'DEFERRED_PAYDAY',
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (res.status === 403 && data?.requiresManagerPin) {
        setNeedsPinPrompt(true);
        setStudioNotice({ type: 'warn', text: data.error || 'Enter Manager PIN to transfer/unbind this card.' });
        return;
      }
      if (res.status === 409 && data?.code === 'CONFIRM_DEBT_TRANSFER') {
        setNeedsPinPrompt(true);
        setConfirmDebtTransfer(true);
        setStudioNotice({ type: 'warn', text: data.error });
        return;
      }
      if (!res.ok || !data?.success) {
        setStudioNotice({ type: 'err', text: data?.error || `Card ${action.toLowerCase()} failed.` });
        return;
      }

      if (onCardsUpdated) await onCardsUpdated();
      await inspectCardUid(uid, true);
      setManagerPinInput('');
      setConfirmDebtTransfer(false);
      setStudioNotice({
        type: 'ok',
        text:
          action === 'UNBIND'
            ? `Card [${uid}] cleanly unbound and returned to available pool.`
            : `Card [${uid}] bound to ${data.customer?.name || 'selected account'} cleanly.`,
      });
    } catch (err: any) {
      setStudioNotice({ type: 'err', text: err?.message || 'Card operation failed.' });
    } finally {
      setRebindBusy(false);
    }
  };

  const handleCreate = async () => {
    if (!newCustName.trim()) return;
    const prevBal = parseFloat(newCustPrevBalance);
    const depAmt = cardType === 'DIGITAL_PASS' ? 0 : parseFloat(depositAmount) || 0;
    const pDay = parseInt(paydayDay, 10) || 28;
    const rawDigits = newCustPhone.replace(/[^0-9+]/g, '').trim();
    let cleanPhone: string | undefined;
    if (rawDigits.length >= 7) {
      if (rawDigits.startsWith('+')) cleanPhone = rawDigits;
      else if (rawDigits.startsWith('973')) cleanPhone = `+${rawDigits}`;
      else cleanPhone = `+973${rawDigits}`;
    }

    const uidToBind = cardType === 'DIGITAL_PASS' ? undefined : (newCustCardUid.trim().toUpperCase() || undefined);
    await onCreateCustomer(
      newCustName.trim(),
      cleanPhone,
      uidToBind,
      !isNaN(prevBal) && prevBal > 0 ? prevBal : 0,
      depAmt,
      cardType,
      pDay,
      depositPaymentMode
    );
    setNewCustName('');
    setNewCustPhone('');
    setNewCustPrevBalance('');
    setDepositAmount('3.000');
    setDepositPaymentMode('DEFERRED_PAYDAY');
    setCardType('PHYSICAL_NFC');
    setPaydayDay('28');
  };

  const looksLikeUidSearch =
    searchQuery.trim().length >= 4 && /^[0-9A-Fa-f:\-]+$/.test(searchQuery.trim());

  return (
    <div className="fixed inset-0 z-[1100] bg-black/80 flex items-center justify-center p-2 sm:p-4 select-none">
      {/* 3/4-Screen Enterprise Card & Khata Studio */}
      <div className="w-[95vw] lg:w-[82vw] max-w-[1160px] h-[90vh] lg:h-[82vh] max-h-[840px] bg-[#0b090a] border border-[#383336] rounded-2xl shadow-2xl flex flex-col overflow-hidden text-[#f8f9fa]">
        {/* Top Studio Header */}
        <header className="shrink-0 h-14 px-4 bg-[#161416] border-b border-[#383336] flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 shrink-0">
            <span className="w-9 h-9 rounded-xl bg-amber-500/15 border border-amber-400/40 flex items-center justify-center text-amber-300">
              <CreditCard size={18} />
            </span>
            <div>
              <h3 className="text-sm sm:text-base font-black tracking-tight text-white leading-tight">
                Khata &amp; NFC Card Studio
              </h3>
              <div className="flex items-center gap-1.5 text-[10px] font-bold text-emerald-400">
                <Radio size={11} className="animate-pulse" />
                <span>NFC Tap Ready · Atomic Rebind</span>
              </div>
            </div>
          </div>

          {/* Search or Scan Card UID */}
          <div className="flex items-center gap-2 flex-1 max-w-md">
            <div className="relative flex-1">
              <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[#6c757d]" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && searchQuery.trim()) {
                    inspectCardUid(searchQuery.trim(), true);
                  }
                }}
                placeholder="Search customer, phone, or scan/type Card UID..."
                className="w-full h-9 pl-9 pr-3 rounded-xl bg-[#0b090a] border border-[#383336] text-xs text-white placeholder-[#6c757d] focus:outline-none focus:border-amber-400"
              />
            </div>
            {looksLikeUidSearch && (
              <button
                type="button"
                onClick={() => inspectCardUid(searchQuery.trim(), true)}
                className="h-9 px-3 rounded-xl bg-amber-500/20 border border-amber-400/50 text-amber-300 text-xs font-black cursor-pointer whitespace-nowrap"
              >
                Inspect UID
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={() => {
              onClose();
              setBindingCustomerId(null);
            }}
            className="w-9 h-9 rounded-xl bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] flex items-center justify-center text-[#adb5bd] hover:text-white cursor-pointer shrink-0"
            title="Close [Esc]"
          >
            <X size={16} />
          </button>
        </header>

        {/* Two-Pane Body */}
        <div className="flex-1 min-h-0 flex flex-col lg:flex-row">
          {/* LEFT PANE (40%): Customer & Card Directory */}
          <aside className="lg:w-[40%] h-[42%] lg:h-full border-b lg:border-b-0 lg:border-r border-[#383336] bg-[#161416] flex flex-col min-h-0">
            <div className="p-2.5 border-b border-[#2b272a] flex flex-wrap items-center gap-1.5">
              {(
                [
                  ['ALL', `All (${customersList.length})`],
                  ['WITH_CARD', 'With Card'],
                  ['NO_CARD', 'No Card'],
                  ['FROZEN', 'Frozen'],
                ] as Array<[DirectoryFilter, string]>
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setDirFilter(key)}
                  className={`h-8 px-2.5 rounded-lg text-[11px] font-bold border cursor-pointer ${
                    dirFilter === key
                      ? 'bg-amber-500/20 border-amber-400/60 text-amber-300'
                      : 'bg-[#221f21] border-[#383336] text-[#adb5bd] hover:text-white'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="flex-1 overflow-y-auto scroll-zone divide-y divide-[#2b272a]">
              {filteredDirectory.length === 0 ? (
                <div className="p-8 text-center text-xs font-bold text-[#6c757d]">
                  No customers match this filter.
                </div>
              ) : (
                filteredDirectory.map((c: any) => {
                  const uid = getCustCardUid(c);
                  const bal = getCustBalance(c);
                  const isSelected = mode === 'CUSTOMER' && selectedCustomerId === c.id;
                  return (
                    <div
                      key={c.id}
                      onClick={() => {
                        setSelectedCustomerId(c.id);
                        setMode('CUSTOMER');
                        setStudioNotice(null);
                      }}
                      className={`p-3 flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                        isSelected ? 'bg-amber-500/10' : 'hover:bg-[#221f21]/70'
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-black text-white truncate">{c.name}</span>
                          {c.is_frozen ? (
                            <span className="px-1.5 py-0.5 rounded bg-rose-500/20 text-rose-300 text-[9px] font-black">
                              FROZEN
                            </span>
                          ) : null}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-2 text-[10px] font-mono">
                          <span className={uid ? 'text-indigo-300 font-bold' : 'text-[#6c757d]'}>
                            {uid ? `💳 ${uid}` : 'No Card'}
                          </span>
                          {c.phone && <span className="text-[#adb5bd]">{c.phone}</span>}
                          <span className={bal > 0 ? 'text-amber-300 font-bold' : 'text-emerald-400'}>
                            BD {bal.toFixed(3)}
                          </span>
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelectCustomer(c);
                          onClose();
                        }}
                        className="shrink-0 h-8 px-2.5 rounded-lg bg-emerald-600/20 hover:bg-emerald-600 border border-emerald-500/40 text-emerald-300 hover:text-white text-[11px] font-extrabold flex items-center gap-1 cursor-pointer transition-colors"
                        title="Attach customer to active cart"
                      >
                        <ShoppingCart size={12} />
                        <span>Cart</span>
                      </button>
                    </div>
                  );
                })
              )}
            </div>

            <div className="p-2.5 border-t border-[#383336] bg-[#161416] flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setMode('CREATE');
                  setStudioNotice(null);
                }}
                className={`btn-touch flex-1 h-10 rounded-xl font-black text-xs flex items-center justify-center gap-1.5 cursor-pointer border ${
                  mode === 'CREATE'
                    ? 'bg-emerald-600 border-emerald-500 text-white'
                    : 'bg-[#221f21] border-[#383336] text-emerald-300 hover:bg-[#2b272a]'
                }`}
              >
                <UserPlus size={15} />
                <span>+ New Customer &amp; Card</span>
              </button>
              <button
                type="button"
                onClick={() => setMode('CARD')}
                className={`btn-touch h-10 px-3 rounded-xl font-bold text-xs flex items-center gap-1.5 cursor-pointer border ${
                  mode === 'CARD'
                    ? 'bg-amber-500/20 border-amber-400 text-amber-300'
                    : 'bg-[#221f21] border-[#383336] text-[#adb5bd] hover:text-white'
                }`}
              >
                <CreditCard size={14} />
                <span>Inspect UID</span>
              </button>
            </div>
          </aside>

          {/* RIGHT PANE (60%): Card Configuration & Rebinding Workbench */}
          <section className="lg:w-[60%] flex-1 overflow-y-auto scroll-zone p-4 sm:p-5 space-y-4">
            {studioNotice && (
              <div
                className={`rounded-xl p-3 border text-xs font-bold flex items-center justify-between gap-2 ${
                  studioNotice.type === 'ok'
                    ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                    : studioNotice.type === 'warn'
                      ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                      : 'bg-rose-500/15 border-rose-500/40 text-rose-300'
                }`}
              >
                <span>{studioNotice.text}</span>
                <button
                  type="button"
                  onClick={() => setStudioNotice(null)}
                  className="text-[#adb5bd] hover:text-white cursor-pointer"
                >
                  <X size={14} />
                </button>
              </div>
            )}

            {/* MODE A: CARD INSPECTOR & ATOMIC REBIND */}
            {mode === 'CARD' && (
              <div className="space-y-4">
                <div className="bg-[#161416] border border-[#383336] rounded-2xl p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-black uppercase tracking-wider text-[#adb5bd]">
                      Inspect Physical NFC Card
                    </span>
                    <span className="text-[11px] text-emerald-400 font-bold">Tap card or enter UID</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={inspectUid}
                      onChange={(e) => setInspectUid(e.target.value.toUpperCase())}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && inspectUid.trim()) inspectCardUid(inspectUid, true);
                      }}
                      placeholder="Tap card on reader or enter UID (e.g. 04A1B2C3)..."
                      className="flex-1 h-10 px-3 rounded-xl bg-[#0b090a] border border-[#383336] font-mono text-sm font-bold text-white focus:outline-none focus:border-amber-400"
                    />
                    <button
                      type="button"
                      disabled={inspectLoading || !inspectUid.trim()}
                      onClick={() => inspectCardUid(inspectUid, true)}
                      className="btn-touch h-10 px-4 rounded-xl bg-amber-500 hover:bg-amber-400 text-black text-xs font-black flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
                    >
                      <RefreshCw size={14} className={inspectLoading ? 'animate-spin' : ''} />
                      <span>Check Card</span>
                    </button>
                  </div>
                </div>

                {inspectState && (
                  <div className="bg-[#161416] border border-[#383336] rounded-2xl p-4 space-y-4">
                    {/* Status Header */}
                    <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#2b272a]">
                      <div>
                        <div className="text-[11px] font-bold text-[#adb5bd]">NFC Card UID</div>
                        <div className="text-lg font-mono font-black text-white">{inspectState.tag_id}</div>
                      </div>
                      <span
                        className={`px-3 py-1 rounded-xl border text-xs font-black ${
                          inspectState.status === 'AVAILABLE'
                            ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                            : inspectState.status === 'BOUND_INACTIVE'
                              ? 'bg-slate-500/20 border-slate-500/40 text-slate-300'
                              : 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                        }`}
                      >
                        {inspectState.status === 'AVAILABLE'
                          ? 'AVAILABLE · BLANK CARD'
                          : inspectState.status === 'BOUND_INACTIVE'
                            ? 'FORMER HOLDER (REMOVED)'
                            : inspectState.status === 'BOUND_MESS'
                              ? 'LINKED TO MESS GROUP'
                              : 'BOUND TO ACTIVE HOLDER'}
                      </span>
                    </div>

                    {/* Previous / Current Holder Audit Box */}
                    {inspectState.holder && (
                      <div className="bg-[#221f21] border border-[#383336] rounded-xl p-3.5 space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <ShieldAlert size={16} className="text-amber-400 shrink-0" />
                            <span className="text-xs font-black text-white">
                              Current / Previous Holder: {inspectState.holder.name}
                            </span>
                          </div>
                          <span className="font-mono text-xs font-bold text-amber-300">
                            Balance: BD {Number(inspectState.holder.currentBalance || 0).toFixed(3)}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-3 text-[11px] text-[#adb5bd]">
                          <span>
                            Account:{' '}
                            <strong className={inspectState.holder.isActive ? 'text-emerald-400' : 'text-rose-400'}>
                              {inspectState.holder.isActive ? 'Active' : 'Removed / Inactive'}
                            </strong>
                          </span>
                          <span>
                            Deposit:{' '}
                            <strong className="text-white font-mono">
                              BD {Number(inspectState.holder.cardDepositAmount || 0).toFixed(3)} (
                              {inspectState.holder.cardDepositStatus})
                            </strong>
                          </span>
                          {inspectState.holder.phone && <span>Phone: {inspectState.holder.phone}</span>}
                        </div>

                        <div className="pt-1 flex justify-end">
                          <button
                            type="button"
                            disabled={rebindBusy}
                            onClick={() => executeRebindOrUnbind('UNBIND')}
                            className="h-9 px-3 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/40 text-rose-300 text-xs font-extrabold flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
                          >
                            <Link2Off size={14} />
                            <span>Unbind / Release Card Only</span>
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Transfer / Bind Target Account Section */}
                    <div className="space-y-3">
                      <div className="text-xs font-black uppercase tracking-wider text-[#adb5bd]">
                        {inspectState.holder ? 'Transfer / Rebind Card To Another Account' : 'Bind Card To Account'}
                      </div>

                      <input
                        type="text"
                        value={targetSearch}
                        onChange={(e) => setTargetSearch(e.target.value)}
                        placeholder="Filter target customer by name or phone..."
                        className="w-full h-9 px-3 rounded-xl bg-[#0b090a] border border-[#383336] text-xs text-white placeholder-[#6c757d] focus:outline-none focus:border-emerald-500"
                      />

                      <div className="max-h-40 overflow-y-auto scroll-zone rounded-xl border border-[#383336] bg-[#0b090a] divide-y divide-[#221f21]">
                        {targetCustomerOptions.map((c: any) => {
                          const isPicked = targetCustomerId === c.id;
                          const existingUid = getCustCardUid(c);
                          return (
                            <button
                              key={c.id}
                              type="button"
                              onClick={() => setTargetCustomerId(c.id)}
                              className={`w-full px-3 py-2 text-left flex items-center justify-between text-xs cursor-pointer ${
                                isPicked ? 'bg-emerald-500/15 text-emerald-300' : 'hover:bg-[#161416] text-white'
                              }`}
                            >
                              <span className="font-bold truncate">{c.name}</span>
                              <span className="font-mono text-[10px] text-[#adb5bd]">
                                {existingUid ? `Has ${existingUid}` : 'No Card'}
                              </span>
                            </button>
                          );
                        })}
                      </div>

                      {/* Deposit Disposition on Rebind (Defaults BD 0.000 Physical Transfer) */}
                      <div className="bg-[#221f21] border border-[#383336] rounded-xl p-3 space-y-2">
                        <div className="text-[11px] font-bold text-[#adb5bd]">
                          New Holder Card Deposit Handling
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {(
                            [
                              ['NONE', 'BD 0.000 (Physical Transfer)', '0.000'],
                              ['DEFERRED_PAYDAY', 'BD 3.000 (Payday)', '3.000'],
                              ['CASH_UPFRONT', 'BD 3.000 (Cash Paid)', '3.000'],
                            ] as const
                          ).map(([k, label, amt]) => (
                            <button
                              key={k}
                              type="button"
                              onClick={() => {
                                setTransferDepositMode(k);
                                setTransferDepositAmt(amt);
                              }}
                              className={`h-8 px-2.5 rounded-lg text-[11px] font-bold border cursor-pointer ${
                                transferDepositMode === k
                                  ? 'bg-emerald-500/20 border-emerald-500/60 text-emerald-300'
                                  : 'bg-[#161416] border-[#383336] text-[#adb5bd]'
                              }`}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      </div>

                      {/* Manager PIN Gate (Only shown when active holder has debt or held deposit) */}
                      {needsPinPrompt && (
                        <div className="bg-amber-500/10 border border-amber-500/40 rounded-xl p-3 space-y-2">
                          <div className="flex items-center gap-2 text-xs font-bold text-amber-300">
                            <Lock size={14} />
                            <span>Manager PIN Required (Active Balance or Held Deposit)</span>
                          </div>
                          <input
                            type="password"
                            inputMode="numeric"
                            value={managerPinInput}
                            onChange={(e) => setManagerPinInput(e.target.value)}
                            placeholder="Enter Manager PIN (e.g. 0000)"
                            className="w-full h-9 px-3 rounded-lg bg-[#0b090a] border border-amber-400/50 font-mono text-sm text-white focus:outline-none"
                          />
                        </div>
                      )}

                      {/* Transfer Diff Preview + Action */}
                      {targetCustomerId && (
                        <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 flex flex-wrap items-center justify-between gap-2 text-xs">
                          <div className="flex items-center gap-2 font-bold">
                            <span className="text-[#adb5bd]">
                              {inspectState.holder ? `${inspectState.holder.name} (Cleared)` : 'Spare Pool'}
                            </span>
                            <ArrowRight size={14} className="text-emerald-400" />
                            <span className="text-emerald-300">
                              {customersList.find((c) => c.id === targetCustomerId)?.name}
                            </span>
                          </div>
                          <button
                            type="button"
                            disabled={rebindBusy}
                            onClick={() => executeRebindOrUnbind('REBIND')}
                            className="btn-touch h-9 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-black flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
                          >
                            <CheckCircle2 size={14} />
                            <span>
                              {confirmDebtTransfer
                                ? 'Confirm Debt-Safe Transfer'
                                : inspectState.holder
                                  ? 'Rebind Card Now'
                                  : 'Bind Card Now'}
                            </span>
                          </button>
                        </div>
                      )}

                      <div className="pt-1 flex justify-end">
                        <button
                          type="button"
                          onClick={() => {
                            setNewCustCardUid(inspectState.tag_id);
                            setCardType('PHYSICAL_NFC');
                            setMode('CREATE');
                          }}
                          className="text-xs font-bold text-indigo-300 hover:text-indigo-200 underline cursor-pointer"
                        >
                          Or create a brand-new customer with card [{inspectState.tag_id}] &rarr;
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* MODE B: SELECTED CUSTOMER INSPECTOR */}
            {mode === 'CUSTOMER' && selectedCustomer && (
              <div className="space-y-4">
                <div className="bg-[#161416] border border-[#383336] rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <h4 className="text-base font-black text-white">{selectedCustomer.name}</h4>
                      {(selectedCustomer as any).messGroupName && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-indigo-500/20 text-indigo-300 text-[10px] font-bold">
                          <Users size={11} /> {(selectedCustomer as any).messGroupName}
                        </span>
                      )}
                    </div>
                    <div className="mt-1 text-xs font-mono text-[#adb5bd] flex flex-wrap gap-3">
                      <span>{selectedCustomer.phone || 'No Phone'}</span>
                      <span>
                        Balance:{' '}
                        <strong className="text-amber-300">
                          BD {getCustBalance(selectedCustomer).toFixed(3)}
                        </strong>
                      </span>
                      <span>
                        Deposit:{' '}
                        <strong className="text-white">
                          BD {Number((selectedCustomer as any).card_deposit_amount || 0).toFixed(3)} (
                          {(selectedCustomer as any).card_deposit_status || 'NONE'})
                        </strong>
                      </span>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => {
                      onSelectCustomer(selectedCustomer);
                      onClose();
                    }}
                    className="btn-touch h-10 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-black flex items-center gap-1.5 cursor-pointer"
                  >
                    <ShoppingCart size={14} />
                    <span>Attach to Cart</span>
                  </button>
                </div>

                {/* Customer Card Slot */}
                <div className="bg-[#161416] border border-[#383336] rounded-2xl p-4 space-y-3">
                  <div className="text-xs font-black uppercase tracking-wider text-[#adb5bd]">
                    Linked NFC Card Configuration
                  </div>

                  {getCustCardUid(selectedCustomer) ? (
                    <div className="bg-[#221f21] border border-[#383336] rounded-xl p-3.5 flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <div className="text-[11px] text-[#adb5bd]">Active Physical Card UID</div>
                        <div className="text-base font-mono font-black text-indigo-300">
                          {getCustCardUid(selectedCustomer)}
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            inspectCardUid(getCustCardUid(selectedCustomer), true);
                          }}
                          className="h-9 px-3 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/40 text-amber-300 text-xs font-extrabold cursor-pointer"
                        >
                          Manage / Unbind / Transfer
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="bg-[#221f21] border border-[#383336] rounded-xl p-3.5 space-y-3">
                      <div className="text-xs text-[#adb5bd]">
                        No NFC card is linked to <strong className="text-white">{selectedCustomer.name}</strong>.
                        Tap a card on the reader or enter a Card UID below to inspect &amp; bind/rebind.
                      </div>
                      <div className="flex gap-2">
                        <input
                          type="text"
                          value={inspectUid}
                          onChange={(e) => setInspectUid(e.target.value.toUpperCase())}
                          placeholder="Scan or enter Card UID..."
                          className="flex-1 h-10 px-3 rounded-xl bg-[#0b090a] border border-[#383336] font-mono text-xs text-white focus:outline-none focus:border-emerald-500"
                        />
                        <button
                          type="button"
                          disabled={!inspectUid.trim()}
                          onClick={() => {
                            setTargetCustomerId(selectedCustomer.id);
                            inspectCardUid(inspectUid, true);
                          }}
                          className="btn-touch h-10 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-black cursor-pointer disabled:opacity-40"
                        >
                          Inspect &amp; Bind
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* MODE C: NEW CUSTOMER & CARD ENROLLMENT */}
            {mode === 'CREATE' && (
              <div className="bg-[#161416] border border-[#383336] rounded-2xl p-4 sm:p-5 space-y-4">
                <div className="flex items-center justify-between">
                  <h4 className="text-sm font-black text-white">New Khata Account &amp; Card</h4>
                  <span className="text-[11px] text-[#adb5bd]">Sends WhatsApp welcome pass if phone set</span>
                </div>

                {/* Card Type Toggle */}
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setCardType('PHYSICAL_NFC');
                      if (depositAmount === '0.000') setDepositAmount('3.000');
                    }}
                    className={`h-10 rounded-xl border text-xs font-extrabold cursor-pointer ${
                      cardType === 'PHYSICAL_NFC'
                        ? 'bg-indigo-600/20 border-indigo-500 text-white'
                        : 'bg-[#221f21] border-[#383336] text-[#adb5bd]'
                    }`}
                  >
                    💳 Physical NFC Card
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setCardType('DIGITAL_PASS');
                      setDepositAmount('0.000');
                      setNewCustCardUid('');
                    }}
                    className={`h-10 rounded-xl border text-xs font-extrabold cursor-pointer ${
                      cardType === 'DIGITAL_PASS'
                        ? 'bg-emerald-500/20 border-emerald-500 text-emerald-300'
                        : 'bg-[#221f21] border-[#383336] text-[#adb5bd]'
                    }`}
                  >
                    📱 Free Digital Pass (0 BD)
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] font-bold text-[#adb5bd] mb-1">
                      Customer Full Name *
                    </label>
                    <input
                      type="text"
                      value={newCustName}
                      onChange={(e) => setNewCustName(e.target.value)}
                      placeholder="e.g. Ali Hassan"
                      className="w-full h-10 px-3 rounded-xl bg-[#0b090a] border border-[#383336] text-xs font-bold text-white focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold text-[#adb5bd] mb-1">
                      WhatsApp Phone (+973)
                    </label>
                    <input
                      type="tel"
                      value={newCustPhone}
                      onChange={(e) => setNewCustPhone(e.target.value)}
                      placeholder="e.g. 33123456"
                      className="w-full h-10 px-3 rounded-xl bg-[#0b090a] border border-[#383336] font-mono text-xs text-white focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-[11px] font-bold text-[#adb5bd] mb-1">
                      Card Deposit (BHD)
                    </label>
                    <input
                      type="number"
                      step="0.500"
                      min="0"
                      disabled={cardType === 'DIGITAL_PASS'}
                      value={depositAmount}
                      onChange={(e) => setDepositAmount(e.target.value)}
                      className="w-full h-10 px-3 rounded-xl bg-[#0b090a] border border-[#383336] font-mono text-xs text-white disabled:opacity-40"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold text-[#adb5bd] mb-1">
                      Deposit Collection
                    </label>
                    <select
                      disabled={cardType === 'DIGITAL_PASS'}
                      value={depositPaymentMode}
                      onChange={(e) => setDepositPaymentMode(e.target.value as any)}
                      className="w-full h-10 px-2.5 rounded-xl bg-[#0b090a] border border-[#383336] text-xs text-white disabled:opacity-40"
                    >
                      <option value="DEFERRED_PAYDAY">Due on Payday</option>
                      <option value="CASH_UPFRONT">Paid Cash Now</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold text-[#adb5bd] mb-1">
                      Opening Balance (BHD)
                    </label>
                    <input
                      type="number"
                      step="0.005"
                      min="0"
                      value={newCustPrevBalance}
                      onChange={(e) => setNewCustPrevBalance(e.target.value)}
                      placeholder="0.000"
                      className="w-full h-10 px-3 rounded-xl bg-[#0b090a] border border-[#383336] font-mono text-xs text-white"
                    />
                  </div>
                </div>

                {cardType === 'PHYSICAL_NFC' && (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
                    <div className="sm:col-span-2">
                      <label className="block text-[11px] font-bold text-[#adb5bd] mb-1">
                        NFC Card UID (Tap card or enter manually)
                      </label>
                      <div className="flex gap-2">
                        <input
                          type="text"
                          value={newCustCardUid}
                          onChange={(e) => setNewCustCardUid(e.target.value.toUpperCase())}
                          placeholder="Tap physical NFC card..."
                          className="flex-1 h-10 px-3 rounded-xl bg-[#0b090a] border border-[#383336] font-mono text-xs text-white focus:outline-none focus:border-amber-400"
                        />
                        {newCustCardUid.trim() && (
                          <button
                            type="button"
                            onClick={() => inspectCardUid(newCustCardUid.trim(), true)}
                            className="h-10 px-3 rounded-xl bg-amber-500/15 border border-amber-400/50 text-amber-300 text-xs font-bold cursor-pointer whitespace-nowrap"
                          >
                            Check Holder
                          </button>
                        )}
                      </div>
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-[#adb5bd] mb-1">
                        Salary Payday Day
                      </label>
                      <input
                        type="number"
                        min="1"
                        max="31"
                        value={paydayDay}
                        onChange={(e) => setPaydayDay(e.target.value)}
                        className="w-full h-10 px-3 rounded-xl bg-[#0b090a] border border-[#383336] font-mono text-xs text-white"
                      />
                    </div>
                  </div>
                )}

                <div className="pt-2 flex justify-end gap-2">
                  <button
                    type="button"
                    disabled={!newCustName.trim()}
                    onClick={handleCreate}
                    className="btn-touch h-11 px-6 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-black flex items-center gap-2 cursor-pointer disabled:opacity-40"
                  >
                    <UserPlus size={15} />
                    <span>Create Account &amp; Save Card</span>
                  </button>
                </div>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
};

export default CustomerEnrollmentModal;
