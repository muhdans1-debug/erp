import { useState, useEffect, useMemo } from 'react';
import { CreditCard, Users, User, Printer, X, CheckCircle2, Radio } from 'lucide-react';
import { CartItem } from '../store/cartStore';
import { getApiBaseUrl } from '../utils/apiConfig';

export type CreditRouteMode = 'PERSONAL' | 'MESS' | 'MULTI_MESS';

export interface CreditCheckoutModalProps {
  isOpen: boolean;
  onClose: () => void;
  cart: CartItem[];
  subtotal: number;
  vat: number;
  totalAmount: number;
  customer: any | null;
  messGroupsList?: any[];
  isAutoPrintEnabled: boolean;
  onToggleAutoPrint?: (val: boolean) => void;
  onSwitchCustomer: () => void;
  onConfirmCredit: (
    mode: 'CREDIT_PERSONAL' | 'CREDIT_MESS',
    selectedMessGroup?: any
  ) => void;
}

export default function CreditCheckoutModal({
  isOpen,
  onClose,
  cart,
  subtotal,
  vat,
  totalAmount,
  customer,
  messGroupsList = [],
  isAutoPrintEnabled,
  onToggleAutoPrint,
  onSwitchCustomer,
  onConfirmCredit,
}: CreditCheckoutModalProps) {
  const [fetchedMessGroups, setFetchedMessGroups] = useState<any[]>([]);
  const [routeMode, setRouteMode] = useState<CreditRouteMode>('PERSONAL');
  const [selectedMessIdx, setSelectedMessIdx] = useState(0);
  const [autoPrint, setAutoPrint] = useState<boolean>(isAutoPrintEnabled);

  useEffect(() => {
    setAutoPrint(isAutoPrintEnabled);
  }, [isAutoPrintEnabled]);

  useEffect(() => {
    if (!isOpen || messGroupsList.length > 0) return;
    let active = true;
    const base = getApiBaseUrl();
    fetch(`${base}/api/nfc/mess-groups`, { signal: AbortSignal.timeout(3500) })
      .then((r) => (r.ok ? r.json() : []))
      .then((data) => {
        if (!active) return;
        const list = Array.isArray(data) ? data : (data?.groups || data?.messGroups || []);
        setFetchedMessGroups(list);
      })
      .catch(() => {});
    return () => { active = false; };
  }, [isOpen, messGroupsList.length]);

  const effectiveMessGroups = messGroupsList.length > 0 ? messGroupsList : fetchedMessGroups;

  const enrolledGroups = useMemo(() => {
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

    return baseGroups.map((mg: any) => {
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
        group_name: mg.group_name || mg.name || matched?.group_name || 'Mess Group',
        members,
        memberCount,
        totalBalance: groupTotal,
        groupTotal,
        myShare,
      };
    });
  }, [customer, effectiveMessGroups]);

  const isMessOnlyCustomer = Boolean(
    customer && (customer.isMess || customer.isMessGroupOnly || (enrolledGroups.length >= 1 && customer.messOnly))
  );

  useEffect(() => {
    if (!isOpen) return;
    if (isMessOnlyCustomer) {
      setRouteMode('MESS');
    } else {
      setRouteMode('PERSONAL');
    }
    setSelectedMessIdx(0);
  }, [isOpen, customer?.id, isMessOnlyCustomer]);

  const currentBalance = Number(
    customer?.personalBalance !== undefined && customer?.personalBalance !== null
      ? customer.personalBalance
      : (customer?.hasMessGroup && customer?.messShare != null
          ? Math.max(0, Number(customer.balance ?? customer.currentBalance ?? 0) - Number(customer.messShare || 0))
          : (customer?.balance ?? customer?.currentBalance ?? 0))
  );
  const depositHeld = Number(customer?.card_deposit_amount ?? customer?.depositAmount ?? customer?.depositHeld ?? 0);
  const creditLimit = Number(customer?.creditLimit ?? customer?.credit_limit ?? 0);
  const projectedBalance = currentBalance + totalAmount;

  const accountDestinations = useMemo(() => {
    if (!customer) return [];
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
        label: customer.name,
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
  }, [customer, isMessOnlyCustomer, currentBalance, projectedBalance, enrolledGroups, totalAmount]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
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
      if (e.key === 'Enter' && customer) {
        e.preventDefault();
        handleSubmit();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  if (!isOpen) return null;

  const activeMess = enrolledGroups[selectedMessIdx] || enrolledGroups[0] || null;
  const activeMessGroupTotal = Number(activeMess?.totalBalance ?? activeMess?.groupTotal ?? 0);
  const projectedMessGroupTotal = activeMessGroupTotal + totalAmount;

  const handleSubmit = () => {
    if (!customer) {
      onSwitchCustomer();
      return;
    }
    if (routeMode === 'PERSONAL') {
      onConfirmCredit('CREDIT_PERSONAL');
    } else {
      if (!activeMess) {
        onSwitchCustomer();
        return;
      }
      onConfirmCredit('CREDIT_MESS', activeMess);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[99999] flex items-center justify-center p-3.5 select-none"
      style={{ backgroundColor: 'rgba(0, 0, 0, 0.78)', backdropFilter: 'blur(4px)' }}
      onClick={onClose}
    >
      <div
        className="w-full max-w-[820px] max-h-[95vh] bg-[#0b090a] text-[#f8f9fa] rounded-[22px] border border-[#2b272a] shadow-[0_28px_64px_rgba(0,0,0,0.88),0_0_0_1px_rgba(255,255,255,0.06)] overflow-hidden flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* HEADER */}
        <div className="px-6 py-4 bg-[#161416] border-b border-[#2b272a] flex items-center justify-between shrink-0">
          <div className="flex items-center gap-3.5">
            <div className="w-11 h-11 rounded-xl bg-indigo-500/15 border border-indigo-400/40 flex items-center justify-center text-indigo-400">
              <CreditCard size={22} />
            </div>
            <div>
              <div className="flex items-center gap-2.5">
                <h2 className="text-[19px] font-black text-[#f8f9fa] tracking-tight m-0">
                  Credit &amp; Khata Checkout
                </h2>
                <span className="px-2 py-0.5 rounded-md bg-indigo-500/20 border border-indigo-400/45 text-indigo-200 text-[10.5px] font-mono font-extrabold">
                  KHATA / NFC
                </span>
              </div>
              <p className="text-xs text-[#adb5bd] mt-0.5">
                Review cart items and select customer credit account
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="w-9 h-9 rounded-xl bg-[#221f21] border border-[#383336] text-[#adb5bd] hover:text-white flex items-center justify-center cursor-pointer"
          >
            <X size={18} />
          </button>
        </div>

        {/* BODY */}
        <div className="px-6 py-4 flex flex-col gap-3.5 overflow-y-auto flex-1 bg-[#0b090a]">
          {/* LINKED ACCOUNT + FULL CART BREAKDOWN */}
          <div className="bg-[#161416] border border-[#2b272a] rounded-2xl p-4 flex flex-col gap-3">
            {/* Customer Bar */}
            <div className="flex items-center justify-between gap-3 pb-3 border-b border-[#2b272a]">
              {customer ? (
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-base font-black text-[#f8f9fa] truncate">
                      {customer.name}
                    </span>
                    {customer.customerCode && (
                      <span className="px-2 py-0.5 rounded-md bg-[#221f21] border border-[#383336] text-[10.5px] font-mono font-extrabold text-[#ced4da]">
                        {customer.customerCode}
                      </span>
                    )}
                    {customer.cardUid && (
                      <span className="px-2 py-0.5 rounded-md bg-emerald-500/15 border border-emerald-500/40 text-[10.5px] font-mono font-extrabold text-emerald-300">
                        NFC: {customer.cardUid}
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
                    {creditLimit > 0 && (
                      <span>
                        Limit: <strong className="font-mono text-[#f8f9fa]">BD {creditLimit.toFixed(3)}</strong>
                      </span>
                    )}
                  </div>
                </div>
              ) : (
                <div className="flex items-center gap-2.5 text-amber-300">
                  <Radio size={18} className="animate-pulse" />
                  <div>
                    <div className="text-sm font-black">No Customer Linked Yet</div>
                    <div className="text-xs text-[#adb5bd]">
                      Tap customer NFC card on Sunmi glass or choose an account below
                    </div>
                  </div>
                </div>
              )}

              <button
                type="button"
                onClick={onSwitchCustomer}
                className="px-3.5 py-2 rounded-xl bg-[#221f21] hover:bg-[#2c282b] border border-[#383336] text-[#f8f9fa] text-xs font-extrabold cursor-pointer whitespace-nowrap"
              >
                {customer ? 'Tap NFC / Switch Customer' : 'Select / Tap NFC'}
              </button>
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
              {customer ? `${customer.name}'s Credit Accounts` : 'Credit Account Destination'}
            </div>

            {customer && accountDestinations.length > 0 ? (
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
            ) : (
              <button
                type="button"
                onClick={onSwitchCustomer}
                className="w-full p-4 rounded-2xl border-[1.5px] border-dashed border-amber-400/45 bg-amber-500/10 hover:bg-amber-500/15 text-left flex items-center justify-between gap-3 cursor-pointer transition-colors"
              >
                <div className="flex items-center gap-3">
                  <Radio size={20} className="text-amber-300 animate-pulse shrink-0" />
                  <div>
                    <div className="text-sm font-black text-[#f8f9fa]">
                      Tap NFC Card on Reader or Click Here to Select Customer
                    </div>
                    <div className="text-xs text-[#adb5bd] mt-0.5">
                      Their Personal Khata and any linked Mess Group accounts will load automatically
                    </div>
                  </div>
                </div>
                <span className="px-3 py-1.5 rounded-xl bg-[#221f21] border border-[#383336] text-xs font-extrabold text-[#f8f9fa] shrink-0">
                  Select Customer
                </span>
              </button>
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
              onClick={handleSubmit}
              className="h-14 flex-1 rounded-2xl bg-[#4f46e5] hover:bg-indigo-500 border border-indigo-400 text-white text-base font-black flex items-center justify-center gap-2 cursor-pointer shadow-[0_10px_26px_rgba(79,70,229,0.34)]"
            >
              <CheckCircle2 size={20} />
              <span>
                {!customer
                  ? `Select / Tap NFC Customer (BD ${totalAmount.toFixed(3)})`
                  : routeMode === 'PERSONAL'
                    ? `Confirm Personal Credit (BD ${totalAmount.toFixed(3)})`
                    : `Confirm Mess Credit — ${activeMess?.group_name || 'Mess'} (BD ${totalAmount.toFixed(3)})`}
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
