import { useState, useEffect, useCallback } from 'react';
import { 
  Receipt, 
  X, 
  AlertCircle, 
  RefreshCw, 
  CheckCircle2, 
  Printer as PrinterIcon, 
  ShieldCheck, 
  Delete,
  Ban,
  Clock,
  Calendar
} from 'lucide-react';
import { printCreditNote } from '../utils/printer';
import { getManagerPin, verifyManagerPinAsync } from '../utils/authUtils';
import { getRecentSales } from '../services/recentSalesService';
import { getResilientApiCandidates } from '../utils/apiConfig';

export interface SaleItem {
  id: string;
  name?: string;
  productName?: string;
  productId: string;
  barcode?: string;
  quantity: number;
  priceAtSale?: number;
  unitPrice?: number;
  vatAmount?: number;
}

export interface SaleRecord {
  id: string;
  invoiceNo: string;
  invoiceSeq?: number;
  total: number;
  totalAmount?: number;
  totalVat?: number;
  vatTotal?: number;
  subtotal?: number;
  paymentType: string;
  customerName?: string | null;
  messName?: string | null;
  groupName?: string | null;
  shopperName?: string | null;
  status: 'COMPLETED' | 'VOIDED' | string;
  createdAt: string;
  items?: SaleItem[];
}

export interface OrderHistoryDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  apiBase: string;
  onCatalogRefresh?: () => void;
}

export default function OrderHistoryDrawer({
  isOpen,
  onClose,
  apiBase,
  onCatalogRefresh
}: OrderHistoryDrawerProps) {
  // Manager PIN Security State
  const [isUnlocked, setIsUnlocked] = useState(false);
  const [pinInput, setPinInput] = useState('');
  const [pinError, setPinError] = useState(false);

  // Sales State
  const [sales, setSales] = useState<SaleRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [voidingSaleId, setVoidingSaleId] = useState<string | null>(null);
  const [confirmSale, setConfirmSale] = useState<SaleRecord | null>(null);
  const [statusMessage, setStatusMessage] = useState<{ text: string; type: 'success' | 'error' | 'info' } | null>(null);

  const todayStr = new Date().toISOString().split('T')[0];
  const [filterMode, setFilterMode] = useState<'TODAY' | 'CUSTOM'>('TODAY');
  const [startDate, setStartDate] = useState(todayStr);
  const [endDate, setEndDate] = useState(todayStr);

  // Beep feedback using Web Audio API
  const playBeep = useCallback((isSuccess = true) => {
    try {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = isSuccess ? 'sine' : 'sawtooth';
      osc.frequency.setValueAtTime(isSuccess ? 880 : 320, ctx.currentTime);
      gain.gain.setValueAtTime(0.15, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.15);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.15);
    } catch (_) {}
  }, []);

  // Fetch sales (today or date-to-date)
  const fetchSales = useCallback(async () => {
    // 1. Instant local read from cache: Cashier sees bills immediately (0ms)
    const local = getRecentSales();
    if (local && local.length > 0 && sales.length === 0) {
      setSales(local.map((s: any) => ({
        id: s.id || s.invoiceNo,
        invoiceNo: s.invoiceNo,
        total: s.total,
        subtotal: s.subtotal,
        vatTotal: s.vat,
        paymentType: s.paymentMode || 'CASH',
        status: 'COMPLETED',
        createdAt: s.timestamp,
        items: (s.items || []).map((it: any) => ({
          id: it.name,
          name: it.name,
          productId: it.name,
          quantity: it.qty,
          priceAtSale: it.price
        }))
      })));
    }

    setLoading(sales.length === 0);
    try {
      const candidates = [apiBase, ...getResilientApiCandidates()].filter(
        (val, idx, arr): val is string => Boolean(val && val.trim()) && arr.indexOf(val) === idx
      );

      let fetchedData: any = null;
      for (const base of candidates) {
        try {
          let endpoint = `${base}/api/sales/today`;
          if (filterMode === 'CUSTOM' && startDate && endDate) {
            endpoint = `${base}/api/reports/sales?startDate=${encodeURIComponent(startDate)}&endDate=${encodeURIComponent(endDate)}`;
          }
          const res = await fetch(endpoint, {
            headers: { 'x-manager-pin': getManagerPin() },
            signal: AbortSignal.timeout(2500)
          });
          if (res.ok) {
            fetchedData = await res.json();
            break;
          }
        } catch { }
      }

      if (fetchedData) {
        const list = Array.isArray(fetchedData) ? fetchedData : (fetchedData?.sales || fetchedData?.data || []);
        if (Array.isArray(list) && list.length > 0) {
          setSales(list);
        }
      }
    } catch (err) {
      console.warn('Failed to load sales history from network:', err);
    } finally {
      setLoading(false);
    }
  }, [apiBase, filterMode, startDate, endDate, sales.length]);

  const fetchTodaySales = fetchSales;

  // Handle drawer open/close
  useEffect(() => {
    if (isOpen) {
      setPinInput('');
      setPinError(false);
      fetchSales();
    } else {
      setIsUnlocked(false);
      setConfirmSale(null);
      setStatusMessage(null);
    }
  }, [isOpen, fetchSales]);

  // Handle PIN input digits
  const handlePinDigit = async (digit: string) => {
    if (pinInput.length >= 4) return;
    const nextPin = pinInput + digit;
    setPinInput(nextPin);
    setPinError(false);

    if (nextPin.length === 4) {
      const auth = await verifyManagerPinAsync(nextPin, apiBase);
      if (auth.authorized) {
        setIsUnlocked(true);
        playBeep(true);
      } else {
        setPinError(true);
        playBeep(false);
        setTimeout(() => setPinInput(''), 600);
      }
    }
  };

  const handlePinDelete = () => {
    setPinInput((prev) => prev.slice(0, -1));
    setPinError(false);
  };

  // Void Sale Action
  const handleExecuteVoid = async (sale: SaleRecord) => {
    setVoidingSaleId(sale.id);
    setStatusMessage(null);

    try {
      const res = await fetch(`${apiBase}/api/sales/${sale.id}/void`, {
        method: 'POST',
        headers: { 
          'Content-Type': 'application/json',
          'x-manager-pin': pinInput || getManagerPin()
        }
      });
      const data = await res.json();

      if (res.ok && data.success) {
        playBeep(true);
        setStatusMessage({
          text: `🧾 Bill #${sale.invoiceNo} CANCELLED. Items returned to stock & cancel slip printed.`,
          type: 'success'
        });

        // Trigger thermal print of Bahrain NBR-compliant Cancel Bill Slip (Elder-First 900-Black)
        const isCreditOrder = /CREDIT|KHATA|MESS/i.test(String(sale.paymentType || ''));
        printCreditNote({
          slipType: 'VOID',
          invoiceNo: sale.invoiceNo,
          creditNoteNo: data.creditNote?.creditNoteNo || `CN-${sale.invoiceNo}-V`,
          totalAmount: Number(sale.totalAmount || sale.total || 0),
          vatAmount: Number(sale.totalVat || sale.vatTotal || 0),
          date: new Date().toISOString(),
          cashierName: 'Manager (PIN Verified)',
          customerName: sale.customerName || null,
          messName: sale.messName || sale.groupName || null,
          shopperName: sale.shopperName || null,
          originalPaymentMode: sale.paymentType || 'CASH',
          ledgerAction: isCreditOrder
            ? `Khata Debt Removed: -BD ${Number(sale.totalAmount || sale.total || 0).toFixed(3)}`
            : 'Cash Returned From Till • Stock Returned',
          items: sale.items || []
        }).catch((err) => console.warn('Cancel bill slip print error:', err));

        // Refresh sales list and catalog inventory
        await fetchTodaySales();
        if (onCatalogRefresh) onCatalogRefresh();
        setConfirmSale(null);
      } else {
        playBeep(false);
        setStatusMessage({
          text: data.error || 'Failed to cancel bill.',
          type: 'error'
        });
      }
    } catch (err: any) {
      playBeep(false);
      setStatusMessage({
        text: err.message || 'Network error cancelling bill.',
        type: 'error'
      });
    } finally {
      setVoidingSaleId(null);
    }
  };

  return (
    <div
      className={`fixed inset-y-0 right-0 w-full sm:w-2/3 lg:w-1/2 bg-[#0b090a] text-[#f8f9fa] z-40 transform transition-transform duration-300 ease-in-out shadow-2xl flex flex-col border-l border-[#2b272a] ${
        isOpen ? 'translate-x-0' : 'translate-x-full'
      }`}
    >
      {/* DRAWER HEADER */}
      <div className="h-[60px] bg-[#161416] px-5 flex items-center justify-between border-b border-[#2b272a] shrink-0">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-[#221f21] text-[#f8f9fa] flex items-center justify-center border border-[#383336]">
            <Receipt size={18} />
          </div>
          <div>
            <h2 className="text-sm font-black tracking-wide text-[#f8f9fa] flex items-center gap-2">
              TODAY'S TRANSACTIONS
              {isUnlocked && (
                <span className="text-[10px] font-extrabold px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/40">
                  MANAGER VERIFIED
                </span>
              )}
            </h2>
            <p className="text-[11px] text-[#adb5bd]">Today's Bills &amp; Cancel Bill (Full Returns)</p>
          </div>
        </div>

        <button
          type="button"
          onClick={onClose}
          className="w-9 h-9 rounded-xl bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] text-[#adb5bd] hover:text-white flex items-center justify-center transition-colors cursor-pointer"
          title="Close Drawer"
        >
          <X size={18} />
        </button>
      </div>

      {/* DRAWER BODY */}
      <div className="flex-1 overflow-y-auto flex flex-col p-4 bg-[#0b090a]">
        {/* VIEW 1: PIN AUTHENTICATION REQUIRED */}
        {!isUnlocked ? (
          <div className="flex-1 flex flex-col items-center justify-center max-w-xs mx-auto py-4">
            <div className="w-14 h-14 rounded-full bg-[#161416] border border-[#2b272a] text-[#f8f9fa] flex items-center justify-center mb-3">
              <ShieldCheck size={28} />
            </div>
            <h3 className="text-base font-bold text-[#f8f9fa] mb-1">Manager Access Required</h3>
            <p className="text-xs text-[#adb5bd] text-center mb-6">
              Enter Manager PIN to view bills or cancel a bill &amp; return stock.
            </p>

            {/* PIN Dots */}
            <div className={`flex items-center gap-3 mb-6 ${pinError ? 'animate-bounce text-rose-400' : ''}`}>
              {[0, 1, 2, 3].map((idx) => (
                <div
                  key={idx}
                  className={`w-4 h-4 rounded-full border transition-all ${
                    pinInput.length > idx
                      ? 'bg-[#10b981] border-emerald-300 scale-110'
                      : 'border-[#383336] bg-[#161416]'
                  }`}
                />
              ))}
            </div>

            {pinError && (
              <p className="text-xs font-bold text-rose-400 mb-3 flex items-center gap-1">
                <AlertCircle size={14} /> Incorrect Manager PIN.
              </p>
            )}

            {/* Touch Keypad */}
            <div className="grid grid-cols-3 gap-2.5 w-full">
              {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((digit) => (
                <button
                  key={digit}
                  type="button"
                  onClick={() => handlePinDigit(digit)}
                  className="h-14 rounded-xl bg-[#161416] hover:bg-[#221f21] border border-[#2b272a] text-xl font-black text-[#f8f9fa] active:scale-95 transition-all cursor-pointer"
                >
                  {digit}
                </button>
              ))}
              <button
                type="button"
                onClick={() => setPinInput('')}
                className="h-14 rounded-xl bg-[#161416] hover:bg-[#221f21] text-xs font-bold text-[#adb5bd] border border-[#2b272a] active:scale-95 transition-all cursor-pointer"
              >
                CLEAR
              </button>
              <button
                type="button"
                onClick={() => handlePinDigit('0')}
                className="h-14 rounded-xl bg-[#161416] hover:bg-[#221f21] border border-[#2b272a] text-xl font-black text-[#f8f9fa] active:scale-95 transition-all cursor-pointer"
              >
                0
              </button>
              <button
                type="button"
                onClick={handlePinDelete}
                className="h-14 rounded-xl bg-[#161416] hover:bg-[#221f21] text-[#ced4da] border border-[#2b272a] flex items-center justify-center active:scale-95 transition-all cursor-pointer"
              >
                <Delete size={20} />
              </button>
            </div>
          </div>
        ) : (
          /* VIEW 2: ORDER HISTORY & VOID BILL PANEL */
          <div className="flex-1 flex flex-col">
            {/* Filter Mode Selector & Date Pickers */}
            <div className="bg-[#161416] p-3 rounded-xl border border-[#2b272a] mb-3 space-y-2">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5 bg-[#0b090a] p-1 rounded-lg border border-[#2b272a]">
                  <button
                    type="button"
                    onClick={() => setFilterMode('TODAY')}
                    className={`px-3 py-1 rounded-md text-xs font-bold transition-all cursor-pointer ${
                      filterMode === 'TODAY'
                        ? 'bg-[#f8f9fa] text-[#0b090a]'
                        : 'text-[#adb5bd] hover:text-[#f8f9fa]'
                    }`}
                  >
                    Today
                  </button>
                  <button
                    type="button"
                    onClick={() => setFilterMode('CUSTOM')}
                    className={`px-3 py-1 rounded-md text-xs font-bold transition-all cursor-pointer flex items-center gap-1.5 ${
                      filterMode === 'CUSTOM'
                        ? 'bg-[#f8f9fa] text-[#0b090a]'
                        : 'text-[#adb5bd] hover:text-[#f8f9fa]'
                    }`}
                  >
                    <Calendar size={12} />
                    <span>Date Filter</span>
                  </button>
                </div>

                <button
                  type="button"
                  onClick={fetchSales}
                  className="flex items-center gap-1.5 px-2.5 py-1 bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] text-xs text-[#f8f9fa] rounded-lg font-bold transition-colors cursor-pointer"
                  title="Refresh Sales"
                >
                  <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
                  <span>Refresh</span>
                </button>
              </div>

              {/* Custom Date Range Selector */}
              {filterMode === 'CUSTOM' && (
                <div className="flex items-center gap-2 pt-1 border-t border-[#2b272a]">
                  <div className="flex-1 flex items-center gap-1.5">
                    <span className="text-[11px] text-[#adb5bd] font-bold">From:</span>
                    <input
                      type="date"
                      value={startDate}
                      onChange={(e) => setStartDate(e.target.value)}
                      className="w-full bg-[#0b090a] border border-[#383336] rounded-lg px-2 py-1 text-xs text-[#f8f9fa] focus:outline-none focus:border-[#f8f9fa]"
                    />
                  </div>
                  <div className="flex-1 flex items-center gap-1.5">
                    <span className="text-[11px] text-[#adb5bd] font-bold">To:</span>
                    <input
                      type="date"
                      value={endDate}
                      onChange={(e) => setEndDate(e.target.value)}
                      className="w-full bg-[#0b090a] border border-[#383336] rounded-lg px-2 py-1 text-xs text-[#f8f9fa] focus:outline-none focus:border-[#f8f9fa]"
                    />
                  </div>
                </div>
              )}

              <div className="flex items-center justify-between text-[11px] text-[#adb5bd] font-bold px-0.5 pt-0.5">
                <span>
                  {filterMode === 'TODAY' ? "Today's Receipts" : `Receipts (${startDate} to ${endDate})`}
                </span>
                <span className="text-[#f8f9fa] font-black">{sales.length} Bills</span>
              </div>
            </div>

            {/* Notification Banner */}
            {statusMessage && (
              <div
                className={`text-xs font-bold px-3 py-2.5 rounded-lg mb-3 flex items-center gap-2 ${
                  statusMessage.type === 'success'
                    ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/35'
                    : 'bg-rose-500/15 text-rose-300 border border-rose-500/35'
                }`}
              >
                {statusMessage.type === 'success' ? <CheckCircle2 size={16} /> : <AlertCircle size={16} />}
                <span>{statusMessage.text}</span>
              </div>
            )}

            {/* Confirmation Dialog Overlay */}
            {confirmSale && (
              <div className="bg-[#161416] border border-rose-500/50 rounded-xl p-4 mb-4 shadow-xl">
                <div className="flex items-start gap-3">
                  <div className="w-10 h-10 rounded-full bg-rose-500/15 text-rose-400 border border-rose-500/30 flex items-center justify-center shrink-0 mt-0.5">
                    <Ban size={22} />
                  </div>
                  <div className="flex-1">
                    <h4 className="text-sm font-black text-[#f8f9fa]">Cancel This Bill? (Manager PIN)</h4>
                    <p className="text-xs text-rose-300 mt-1">
                      Are you sure you want to cancel bill <strong className="text-[#f8f9fa]">#{confirmSale.invoiceNo}</strong> (BD {Number(confirmSale.totalAmount || confirmSale.total || 0).toFixed(3)})?
                    </p>
                    <p className="text-[11px] text-[#adb5bd] mt-1">
                      This will reverse the 10% VAT, return all items to stock, remove Khata debt (if credit), and print a Cancel Bill slip.
                    </p>
                    <div className="flex items-center gap-2 mt-3.5">
                      <button
                        type="button"
                        onClick={() => handleExecuteVoid(confirmSale)}
                        disabled={voidingSaleId === confirmSale.id}
                        className="px-4 py-2 bg-rose-600 hover:bg-rose-500 active:scale-95 text-white font-black text-xs rounded-lg transition-all cursor-pointer flex items-center gap-1.5"
                      >
                        <Ban size={14} />
                        {voidingSaleId === confirmSale.id ? 'Cancelling Bill...' : 'Yes, Cancel Bill'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmSale(null)}
                        className="px-3 py-2 bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] text-[#ced4da] font-bold text-xs rounded-lg transition-colors cursor-pointer"
                      >
                        Keep Bill
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* Sales List */}
            {sales.length === 0 ? (
              <div className="bg-[#161416] border border-dashed border-[#383336] rounded-xl p-8 text-center my-6 flex flex-col items-center">
                <Receipt size={36} className="text-[#adb5bd] mb-2" />
                <h4 className="text-sm font-bold text-[#f8f9fa] mb-1">No Transactions Today</h4>
                <p className="text-xs text-[#adb5bd] max-w-xs">
                  Ring up customer sales on the register to view receipt history and cancel bills here.
                </p>
              </div>
            ) : (
              <div className="space-y-3 flex-1 overflow-y-auto pr-1">
                {sales.map((sale) => {
                  const isVoided = sale.status === 'VOIDED';
                  const total = Number(sale.totalAmount || sale.total || 0);
                  const vat = Number(sale.totalVat || sale.vatTotal || 0);
                  const itemCount = sale.items?.reduce((sum, i) => sum + (Number(i.quantity) || 1), 0) || 0;

                  return (
                    <div
                      key={sale.id}
                      className={`p-4 rounded-xl border transition-all ${
                        isVoided
                          ? 'bg-[#0b090a] border-[#2b272a] opacity-60'
                          : 'bg-[#161416] border-[#2b272a]'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div>
                          <div className="flex items-center gap-2">
                            <h4 className="text-sm font-black text-[#f8f9fa] font-mono">
                              {sale.invoiceNo}
                            </h4>
                            <span
                              className={`px-2 py-0.5 rounded text-[10px] font-black tracking-wide uppercase border ${
                                isVoided
                                  ? 'bg-rose-500/15 text-rose-300 border-rose-500/30'
                                  : 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                              }`}
                            >
                              {isVoided ? 'CANCELLED' : 'COMPLETED'}
                            </span>
                            <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-[#221f21] border border-[#383336] text-[#ced4da]">
                              {sale.paymentType}
                            </span>
                          </div>

                          <p className="text-xs text-[#adb5bd] mt-1 flex items-center gap-2">
                            <span className="flex items-center gap-1">
                              <Clock size={12} />
                              {new Date(sale.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                            </span>
                            <span>•</span>
                            <span>{itemCount} units</span>
                            <span>•</span>
                            <span>VAT: BD {vat.toFixed(3)}</span>
                          </p>

                          {/* Line items brief */}
                          {sale.items && sale.items.length > 0 && (
                            <p className="text-[11px] text-[#adb5bd] mt-1.5 line-clamp-1 italic">
                              {sale.items.map((i) => `${i.productName || i.name} (${i.quantity}x)`).join(', ')}
                            </p>
                          )}
                        </div>

                        {/* Amount & Void Button */}
                        <div className="flex flex-col items-end gap-2 shrink-0">
                          <span className={`text-base font-black ${isVoided ? 'line-through text-[#6c757d]' : 'text-[#10b981]'}`}>
                            BHD {total.toFixed(3)}
                          </span>

                          {!isVoided ? (
                            <button
                              type="button"
                              onClick={() => setConfirmSale(sale)}
                              disabled={voidingSaleId === sale.id}
                              className="px-3.5 py-2 rounded-lg bg-rose-600 hover:bg-rose-500 active:scale-95 text-white font-black text-xs cursor-pointer transition-all flex items-center gap-1.5"
                              title="Cancel Bill & Return Items to Stock (Requires Manager PIN)"
                            >
                              <Ban size={13} />
                              Cancel Bill
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => {
                                const isCreditOrder = /CREDIT|KHATA|MESS/i.test(String(sale.paymentType || ''));
                                printCreditNote({
                                  slipType: 'VOID',
                                  invoiceNo: sale.invoiceNo,
                                  creditNoteNo: `CN-${sale.invoiceNo}-V`,
                                  totalAmount: total,
                                  vatAmount: vat,
                                  date: sale.createdAt,
                                  cashierName: 'Manager (PIN Verified)',
                                  customerName: sale.customerName || null,
                                  messName: sale.messName || sale.groupName || null,
                                  shopperName: sale.shopperName || null,
                                  originalPaymentMode: sale.paymentType || 'CASH',
                                  ledgerAction: isCreditOrder
                                    ? `Khata Debt Removed: -BD ${total.toFixed(3)}`
                                    : 'Cash Returned From Till • Stock Returned',
                                  isReprint: true,
                                  items: sale.items || []
                                });
                              }}
                              className="px-2.5 py-1.5 rounded-lg bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] text-[#ced4da] hover:text-[#f8f9fa] font-bold text-[11px] cursor-pointer transition-colors flex items-center gap-1"
                              title="Reprint Cancel Bill Slip"
                            >
                              <PrinterIcon size={12} />
                              Reprint Cancel Slip
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
