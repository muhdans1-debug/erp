import React, { useEffect, useRef } from 'react';
import {
  Plus,
  Trash2,
  ShoppingCart,
  UserPlus,
  Receipt,
  FileText,
  Printer,
  Settings,
  CreditCard,
  Tag
} from 'lucide-react';
import CartTable from './CartTable';
import { useCheckoutProcessor } from '../hooks/useCheckoutProcessor';
import { CustomerDisplay } from '../plugins/CustomerDisplay';
import { getActiveStoreName } from '../utils/apiConfig';
import { generateBenefitPayPayload, getStoredBenefitPayConfig } from '../utils/benefitPay';

export interface LeftCartPaneProps {
  activeCartTabRef: React.RefObject<HTMLDivElement | null>;
  isReturnMode: boolean;
  onExitReturnMode: () => void;
  onClearActiveCart: () => void;
  onAddNewTab: () => void;
  onCloseTab: (idToClose: string, e?: React.MouseEvent) => void;
  onOpenCustomers: () => void;
  onOpenCustomerStatement: (cust: any) => void;
  onClearScan: () => void;
  onShowToast: (msg: string, type?: 'success' | 'error' | 'info') => void;
  onCartAdjustQty: (index: number, delta: number) => void;
  onCartRemoveItem: (index: number, item: any) => void;
  onCartPriceOverride: (item: any, index: number) => void;
  onCartWeightEdit: (item: any) => void;
  isAutoPrintEnabled: boolean;
  onToggleAutoPrint: () => void;
  receiptFormat: '58mm' | '80mm';
  onOpenPrinterStyle: () => void;
  lastCompletedSale: { invoiceNo: string } | null;
  onReprintLastReceipt: () => void;
  onOpenPreviousBills: () => void;
  onOpenPayment: () => void;
  onOpenCreditCheckout: () => void;
  nfcError: string | null;
  brandDisplayName?: string;
  showPaymentModal: boolean;
  paymentModalMethod: string;
}

/**
 * Isolated Left Cart Pane subscribed to Zustand cart slice.
 * Prevents root CheckoutScreen (and QuickProductGrid) from re-rendering on item taps/scans.
 */
export const LeftCartPane = React.memo<LeftCartPaneProps>(({
  activeCartTabRef,
  isReturnMode,
  onExitReturnMode,
  onClearActiveCart,
  onAddNewTab,
  onCloseTab,
  onOpenCustomers,
  onOpenCustomerStatement,
  onClearScan,
  onShowToast,
  onCartAdjustQty,
  onCartRemoveItem,
  onCartPriceOverride,
  onCartWeightEdit,
  isAutoPrintEnabled,
  onToggleAutoPrint,
  receiptFormat,
  onOpenPrinterStyle,
  lastCompletedSale,
  onReprintLastReceipt,
  onOpenPreviousBills,
  onOpenPayment,
  onOpenCreditCheckout,
  nfcError,
  brandDisplayName,
  showPaymentModal,
  paymentModalMethod
}) => {
  const {
    cart,
    carts,
    activeCartId,
    activeCart,
    customer,
    cartTotals,
    setActiveCartId,
    setCustomer
  } = useCheckoutProcessor();

  const subtotal = cartTotals.subtotal;
  const vat = cartTotals.totalVat;
  const total = cartTotals.finalTotal;
  const totalSavings = cartTotals.totalSavings;

  useEffect(() => {
    activeCartTabRef.current?.scrollIntoView({ behavior: 'auto', inline: 'nearest', block: 'nearest' });
  }, [activeCartId, activeCartTabRef]);

  // Debounced Customer Display projection
  useEffect(() => {
    const timer = setTimeout(async () => {
      try {
        if (cart.length === 0) {
          await CustomerDisplay.updateDisplay({
            text: `Welcome to\n${brandDisplayName || getActiveStoreName()}`
          });
        } else {
          const lastItem = cart[0];
          await CustomerDisplay.updateDisplay({
            text: `${lastItem.name}\nBD ${(lastItem.price ?? (lastItem as any).sellingPrice ?? 0).toFixed(3)}\n\nTOTAL: BD ${total.toFixed(3)}`
          });
        }
      } catch {}
    }, 50);
    return () => clearTimeout(timer);
  }, [cart, total, brandDisplayName]);

  const displayChannelRef = useRef<BroadcastChannel | null>(null);
  const dualScreenChannelRef = useRef<BroadcastChannel | null>(null);

  useEffect(() => {
    return () => {
      try { displayChannelRef.current?.close(); } catch {}
      try { dualScreenChannelRef.current?.close(); } catch {}
      displayChannelRef.current = null;
      dualScreenChannelRef.current = null;
    };
  }, []);

  // BroadcastChannel & Dual-Screen sync (80ms debounced; payloads built off hot tap path)
  useEffect(() => {
    const timer = setTimeout(() => {
      try {
        const isBenefitPay = showPaymentModal && paymentModalMethod === 'BENEFIT_PAY';
        const currentBenefitConfig = isBenefitPay ? getStoredBenefitPayConfig() : null;
        const benefitQrString = isBenefitPay && currentBenefitConfig
          ? generateBenefitPayPayload(total, `CHECKOUT-${activeCartId}`, currentBenefitConfig)
          : undefined;

        const projectedItems = cart.map((item) => {
          const sellingPrice = Number(item.sellingPrice ?? item.price ?? 0);
          const originalPrice = Number(item.originalPrice ?? sellingPrice);
          const quantity = Number(item.quantity ?? (item as any).qty ?? 1);
          return {
            id: item.id,
            name: item.name,
            sellingPrice,
            price: sellingPrice,
            originalPrice,
            discountNote: item.discountNote,
            total_price: Number(item.total_price ?? (sellingPrice * quantity)),
            quantity,
            qty: quantity,
          };
        });

        const legacyPayload = {
          total,
          subtotal,
          vat,
          totalSavings,
          recentItems: projectedItems,
          isBenefitPay,
          qrPayload: benefitQrString,
          customerName: customer ? customer.name : undefined,
          customer,
        };

        const dualScreenPayload = {
          type: isBenefitPay ? 'SHOW_QR' : 'STATE_UPDATE',
          payload: isBenefitPay
            ? {
                url: benefitQrString,
                qrPayload: benefitQrString,
                total,
              }
            : {
                cart: projectedItems,
                total,
                subtotal,
                vat,
                totalSavings,
                customer,
              }
        };

        localStorage.setItem('askar_customer_display_state', JSON.stringify(legacyPayload));
        if (typeof BroadcastChannel !== 'undefined') {
          if (!displayChannelRef.current) {
            displayChannelRef.current = new BroadcastChannel('askar_customer_display_channel');
          }
          displayChannelRef.current.postMessage(legacyPayload);

          if (!dualScreenChannelRef.current) {
            dualScreenChannelRef.current = new BroadcastChannel('sunmi_dual_screen');
          }
          dualScreenChannelRef.current.postMessage(dualScreenPayload);
        }
      } catch {}
    }, 80);

    return () => clearTimeout(timer);
  }, [cart, total, subtotal, vat, totalSavings, customer, activeCartId, showPaymentModal, paymentModalMethod]);

  // Counter RJ45 Bridge live broadcast
  useEffect(() => {
    window.dispatchEvent(
      new CustomEvent('sunmi-cart-broadcast', {
        detail: { cart, total, customer, activeCartId }
      })
    );
  }, [cart, total, customer, activeCartId]);

  return (
    <div className="w-[44%] min-w-[390px] max-w-[480px] bg-[#0b090a] border-r border-[#2b272a] flex flex-col h-full overflow-hidden">
      {/* Cart Header */}
      <div className="h-14 border-b border-[#2b272a] flex items-center justify-between gap-2 px-3 shrink-0 bg-[#161416]">
        <div className="flex items-center gap-2 min-w-0">
          <div className="flex items-center gap-2 font-extrabold text-[#f8f9fa] text-[15px] truncate">
            <ShoppingCart size={18} className="text-[#adb5bd] shrink-0" />
            <span>{activeCart.name}</span>
          </div>
          {carts.length < 4 && (
            <button
              type="button"
              onClick={onAddNewTab}
              className="w-[40px] h-[40px] rounded-[10px] bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] text-[#f8f9fa] flex items-center justify-center transition-colors duration-75 cursor-pointer shrink-0 btn-touch"
              title="Park active cart & open new tab"
            >
              <Plus size={18} strokeWidth={2.5} />
            </button>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {customer ? (
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setCustomer(null);
                  onClearScan();
                }}
                className={`h-[40px] px-3 rounded-[10px] text-xs font-extrabold transition-colors duration-75 cursor-pointer border flex items-center gap-1.5 whitespace-nowrap ${
                  customer.is_active === 0 || (customer as any).isActive === false || (customer as any).isFrozen
                    ? 'bg-rose-500/20 hover:bg-rose-500/30 text-rose-200 border-rose-500/60'
                    : 'bg-[#221f21] hover:bg-rose-500/20 hover:text-rose-200 hover:border-rose-500/40 text-[#f8f9fa] border-[#383336]'
                }`}
                title={`Click to unlink ${customer.name}`}
              >
                <span className="max-w-[140px] truncate">
                  {customer.is_active === 0 || (customer as any).isActive === false || (customer as any).isFrozen
                    ? `🔒 ${customer.name.slice(0, 10)}`
                    : customer.isMess
                      ? `👥 ${(customer.group_name || customer.name).slice(0, 12)}`
                      : `${customer.name.slice(0, 12)} (BD ${Number(customer.currentBalance ?? customer.personalBalance ?? customer.balance ?? 0).toFixed(3)})`}
                </span>
                <span className="text-rose-400 font-black">✕</span>
              </button>

              <button
                type="button"
                onClick={() => onOpenCustomerStatement(customer)}
                className="w-[40px] h-[40px] bg-[#221f21] hover:bg-[#2d292c] text-[#f8f9fa] border border-[#383336] rounded-[10px] text-xs font-bold transition-colors duration-75 cursor-pointer flex items-center justify-center shrink-0"
                title="View Customer Khata Statement Ledger"
              >
                <FileText size={15} />
              </button>

              <button
                type="button"
                onClick={onOpenCustomers}
                className="w-[40px] h-[40px] bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-400/50 rounded-[10px] text-xs font-bold transition-colors duration-75 cursor-pointer flex items-center justify-center shrink-0"
                title="Configure / Rebind NFC Card & Khata Accounts"
              >
                <CreditCard size={15} />
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={onOpenCustomers}
              className="h-[40px] px-3.5 bg-amber-500/15 hover:bg-amber-500/25 active:opacity-80 text-amber-300 border border-amber-400/50 rounded-[10px] text-xs font-extrabold transition-colors duration-75 cursor-pointer flex items-center gap-1.5 whitespace-nowrap"
              title="Khata Directory & NFC Card Rebind Studio"
            >
              <UserPlus size={15} />
              <span>+ Khata / Cards</span>
            </button>
          )}
          <button
            type="button"
            onClick={onClearActiveCart}
            className="w-[40px] h-[40px] rounded-[10px] bg-[#221f21] hover:bg-rose-500/20 text-rose-400 hover:text-rose-300 border border-[#383336] hover:border-rose-500/40 flex items-center justify-center transition-colors duration-75 cursor-pointer shrink-0"
            title="Void / Clear Cart"
          >
            <Trash2 size={17} />
          </button>
        </div>
      </div>

      {/* Multi-Cart Tab Strip */}
      {carts.length > 1 && (
        <div
          className="w-full border-b border-[#2b272a] bg-[#121012] px-3 scroll-px-3 py-2 shrink-0 scroll-zone-x scrollbar-hide flex items-center gap-2"
          role="tablist"
          aria-label="Parked and active customer carts"
        >
          {carts.map((c, idx) => {
            const isCurrent = c.id === activeCartId;
            const tabCustName = c.customer?.group_name || c.customer?.name || '';
            const itemCount = c.items?.length || 0;
            const hasTapCue = Boolean(c.hasUnreadNfcTap && !isCurrent);
            return (
              <div
                key={c.id}
                ref={isCurrent ? activeCartTabRef : undefined}
                onClick={() => setActiveCartId(c.id)}
                role="tab"
                aria-selected={isCurrent}
                title={c.customer ? `${c.name}: ${c.customer.name} (${itemCount} items)` : `${c.name} (${itemCount} items)`}
                className={`h-[44px] pl-3 pr-1.5 rounded-xl text-xs font-black transition-colors duration-75 cursor-pointer inline-flex items-center gap-2 border shrink-0 whitespace-nowrap select-none btn-touch ${
                  isCurrent
                    ? 'bg-[#f8f9fa] text-[#0b090a] border-white shadow-sm'
                    : hasTapCue
                      ? 'bg-amber-500/15 text-amber-200 border-amber-400/70 hover:bg-amber-500/25'
                      : 'bg-[#1e1b1d] text-[#f8f9fa] border-[#383336] hover:bg-[#2a2629]'
                }`}
              >
                {c.customer ? (
                  <span className={`w-2 h-2 rounded-full shrink-0 ${isCurrent ? 'bg-[#4f46e5]' : hasTapCue ? 'bg-amber-400 animate-pulse' : 'bg-indigo-400'}`} />
                ) : (
                  <ShoppingCart size={13} className={isCurrent ? 'text-[#0b090a]/70 shrink-0' : 'text-[#adb5bd] shrink-0'} />
                )}
                <span>{idx + 1} · {tabCustName || c.name}</span>
                {hasTapCue && (
                  <span className="text-[9px] font-black uppercase tracking-wider px-1.5 py-0.5 rounded bg-amber-400 text-[#0b090a]">
                    TAP
                  </span>
                )}
                {itemCount > 0 && (
                  <span
                    className={`text-[11px] font-extrabold px-1.5 py-0.5 rounded-md tabular-nums ${
                      isCurrent ? 'bg-[#0b090a]/12 text-[#0b090a]' : 'bg-[#0b090a]/70 text-[#adb5bd]'
                    }`}
                  >
                    {itemCount}
                  </span>
                )}
                <button
                  type="button"
                  onClick={(e) => onCloseTab(c.id, e)}
                  className={`w-7 h-7 rounded-lg flex items-center justify-center transition-colors shrink-0 text-sm font-black ${
                    isCurrent ? 'text-rose-600 hover:bg-rose-500/15' : 'text-rose-400 hover:bg-rose-500/20'
                  }`}
                  title={`Close ${c.name}`}
                  aria-label={`Close ${c.name}`}
                >
                  ×
                </button>
              </div>
            );
          })}
          <div className="w-1 shrink-0" aria-hidden="true" />
        </div>
      )}

      {/* Return Mode Warning Banner */}
      {isReturnMode && (
        <div className="bg-rose-600 text-white px-3 py-1.5 flex items-center justify-between text-xs font-bold shrink-0">
          <span>⚠️ RETURN MODE ACTIVE (Items ring up as returns)</span>
          <button
            type="button"
            onClick={onExitReturnMode}
            className="bg-white text-rose-700 px-2.5 py-0.5 rounded text-[10px] uppercase font-black cursor-pointer hover:bg-rose-50 active:opacity-85 shadow-xs"
          >
            Exit Return Mode
          </button>
        </div>
      )}

      {/* Active Cart Line Items */}
      <CartTable
        onAdjustQty={onCartAdjustQty}
        onRemoveItem={onCartRemoveItem}
        onPriceOverrideClick={onCartPriceOverride}
        onWeightEditClick={onCartWeightEdit}
      />

      {/* Bottom Totals & Dual Primary Tender Buttons */}
      <div className="shrink-0 bg-[#161416] border-t border-[#2b272a]">
        <div className="px-3.5 py-2 space-y-1">
          <div className="flex items-center justify-between text-[#adb5bd] text-[11px] font-bold">
            <span>Subtotal <span className="font-mono text-[#ced4da]">BD {subtotal.toFixed(3)}</span></span>
            <span>VAT (10%) <span className="font-mono text-[#ced4da]">BD {vat.toFixed(3)}</span></span>
          </div>
          {totalSavings > 0 && (
            <div className="flex justify-between text-emerald-300 text-xs font-black bg-emerald-500/15 px-2.5 py-1 rounded-lg border border-emerald-500/35">
              <span className="flex items-center gap-1">
                <Tag size={12} className="text-emerald-400" /> Total Discount
              </span>
              <span className="font-mono">-BD {totalSavings.toFixed(3)}</span>
            </div>
          )}
          <div className="flex justify-between items-baseline pt-0.5">
            <span className="text-[11px] font-black text-[#adb5bd] uppercase tracking-widest">Total Due</span>
            <span className="text-3xl font-black text-[#f8f9fa] tracking-tighter font-mono tabular-nums">BD {total.toFixed(3)}</span>
          </div>
        </div>

        <div className="px-3.5 pb-2 flex items-center justify-between gap-1.5">
          <button
            type="button"
            onClick={onToggleAutoPrint}
            className={`flex-1 py-1.5 px-2.5 rounded-lg border text-xs font-bold flex items-center justify-center gap-1.5 transition-colors duration-75 cursor-pointer active:opacity-80 ${
              isAutoPrintEnabled
                ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                : 'bg-[#221f21] border-[#383336] text-[#adb5bd] hover:text-white'
            }`}
            title="Toggle automatic receipt printing"
          >
            <Printer size={13} className={isAutoPrintEnabled ? 'text-emerald-400' : 'text-[#adb5bd]'} />
            <span>Receipt: <strong className={isAutoPrintEnabled ? 'text-emerald-300' : 'text-[#f8f9fa]'}>{isAutoPrintEnabled ? 'ON' : 'OFF'}</strong></span>
          </button>

          <button
            type="button"
            onClick={onOpenPrinterStyle}
            className="py-1.5 px-2.5 bg-[#221f21] hover:bg-[#2d292c] text-[#ced4da] border border-[#383336] rounded-lg text-xs font-bold flex items-center gap-1 active:opacity-85 cursor-pointer"
            title="Configure Sunmi Innerprinter & Receipt Style"
          >
            <Settings size={11} className="text-[#adb5bd]" />
            <span className="text-[10px] font-mono font-black">{receiptFormat}</span>
          </button>

          {lastCompletedSale && (
            <button
              type="button"
              onClick={onReprintLastReceipt}
              className="py-1.5 px-2.5 bg-[#221f21] hover:bg-[#2d292c] text-[#f8f9fa] border border-[#383336] rounded-lg text-xs font-bold flex items-center gap-1 active:opacity-85 cursor-pointer"
              title={`Print receipt for #${lastCompletedSale.invoiceNo}`}
            >
              <Receipt size={13} className="text-emerald-400" />
              <span>Last (#{lastCompletedSale.invoiceNo.slice(-4)})</span>
            </button>
          )}

          <button
            type="button"
            onClick={onOpenPreviousBills}
            className="py-1.5 px-2.5 bg-[#221f21] hover:bg-[#2d292c] text-[#f8f9fa] border border-[#383336] rounded-lg text-xs font-bold flex items-center gap-1 active:opacity-85 cursor-pointer"
            title="Browse & Reprint Previous Bills [F9]"
          >
            <Receipt size={13} className="text-emerald-400" />
            <span>Bills [F9]</span>
          </button>
        </div>

        <div className="px-3.5 pb-3 pt-0.5 grid grid-cols-2 gap-2.5">
          <button
            type="button"
            onClick={onOpenPayment}
            disabled={cart.length === 0}
            className="h-[72px] bg-[#10b981] hover:bg-emerald-500 text-white rounded-2xl font-black flex flex-col items-center justify-center active:opacity-90 shadow-sm disabled:opacity-45 cursor-pointer border border-emerald-400/50 transition-all"
            title="Open Checkout & Payment Modal (Cash • Card • BenefitPay) [F1]"
          >
            <span className="text-[22px] tracking-wider leading-none">SALE</span>
            <span className="text-[11px] opacity-90 font-semibold mt-1">Cash • Card • Benefit</span>
          </button>

          <button
            type="button"
            onClick={() => {
              if (cart.length === 0) {
                onShowToast('⚠️ Cart is empty! Add items before charging Credit.', 'info');
                return;
              }
              onOpenCreditCheckout();
            }}
            className="h-[72px] bg-[#4f46e5] hover:bg-indigo-500 text-white rounded-2xl font-black flex flex-col items-center justify-center active:opacity-90 shadow-sm cursor-pointer border border-indigo-400/50 transition-all"
            title="Open Credit & Khata Checkout (Personal • Mess • Multi-Mess) [F3]"
          >
            <span className="text-[22px] tracking-wider leading-none">CREDIT</span>
            <span className="text-[11px] opacity-90 font-semibold mt-1">
              {customer ? customer.name.slice(0, 16) : 'Search • NFC • Mess'}
            </span>
          </button>
        </div>
        {nfcError && <div className="text-rose-400 text-[11px] font-bold pb-2 text-center">{nfcError}</div>}
      </div>
    </div>
  );
});
