import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { 
  Truck, 
  X, 
  Barcode, 
  CheckCircle2, 
  AlertCircle, 
  RefreshCw, 
  Plus, 
  Minus, 
  Check, 
  ChevronRight, 
  ArrowLeft,
  PackageCheck,
  ShieldCheck,
  Delete,
  Eye,
  EyeOff,
  AlertTriangle
} from 'lucide-react';
import { getManagerPin, verifyManagerPinAsync } from '../utils/authUtils';

export interface POItem {
  id: string;
  name: string;
  barcode?: string;
  unitCost: number;
  reorderQuantity: number;
  received_qty?: number;
  expected_qty?: number;
}

export interface PurchaseOrder {
  id: string;
  supplierName: string;
  status: string;
  estimatedCost: number;
  whatsappNumber?: string;
  itemsJson: string | POItem[];
  createdAt: string;
}

export interface ReceivingDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  apiBase: string;
  onCatalogRefresh?: () => void;
  registerScanListener?: (callback: ((barcode: string) => boolean) | null) => void;
}

export default function ReceivingDrawer({
  isOpen,
  onClose,
  apiBase,
  onCatalogRefresh,
  registerScanListener
}: ReceivingDrawerProps) {
  // Manager PIN Security State
  const [isUnlocked, setIsUnlocked] = useState(false);
  const [pinInput, setPinInput] = useState('');
  const [pinError, setPinError] = useState(false);

  // Deliveries State
  const [transitOrders, setTransitOrders] = useState<PurchaseOrder[]>([]);
  const [loading, setLoading] = useState(false);
  const [selectedPO, setSelectedPO] = useState<PurchaseOrder | null>(null);
  const [auditedItems, setAuditedItems] = useState<POItem[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{ text: string; type: 'success' | 'error' | 'info' } | null>(null);
  const [lastScannedCode, setLastScannedCode] = useState<string | null>(null);
  const [blindMode, setBlindMode] = useState(true);
  const [blindRevealed, setBlindRevealed] = useState(false);

  // Keep refs to avoid stale closure or effect re-trigger loops
  const auditedItemsRef = useRef<POItem[]>([]);
  auditedItemsRef.current = auditedItems;

  const blindModeRef = useRef(true);
  blindModeRef.current = blindMode;

  const blindRevealedRef = useRef(false);
  blindRevealedRef.current = blindRevealed;

  const selectedPORef = useRef<PurchaseOrder | null>(null);
  selectedPORef.current = selectedPO;

  const isUnlockedRef = useRef(false);
  isUnlockedRef.current = isUnlocked;

  const isOpenRef = useRef(false);
  isOpenRef.current = isOpen;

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

  // Fetch In-Transit POs (strictly updates order list, NEVER wipes active audited items)
  const fetchTransitPOs = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(`${apiBase}/api/purchase-orders/transit`);
      const data = await res.json();
      if (res.ok && data.success && Array.isArray(data.orders)) {
        setTransitOrders(data.orders);
      }
    } catch (err) {
      console.warn('Failed to load in-transit purchase orders:', err);
    } finally {
      setLoading(false);
    }
  }, [apiBase]);

  // Seed sample in-transit PO if list is empty
  const handleSeedDemoPO = async () => {
    setLoading(true);
    try {
      const res = await fetch(`${apiBase}/api/purchase-orders/seed-transit`, { method: 'POST' });
      const data = await res.json();
      if (res.ok && data.success) {
        setStatusMessage({ text: '🚚 Almarai delivery order generated!', type: 'success' });
        await fetchTransitPOs();
      }
    } catch (e) {
      console.error(e);
    } finally {
      setLoading(false);
    }
  };

  // Only run when isOpen toggles
  useEffect(() => {
    if (isOpen) {
      setPinInput('');
      setPinError(false);
      fetchTransitPOs();
    } else {
      setIsUnlocked(false);
      setSelectedPO(null);
      setAuditedItems([]);
      setStatusMessage(null);
      setLastScannedCode(null);
      setBlindMode(true);
      setBlindRevealed(false);
    }
  }, [isOpen, fetchTransitPOs]);

  // When user taps on a PO to receive, unpack its items ONCE into state
  const handleSelectPO = (po: PurchaseOrder) => {
    setSelectedPO(po);
    setStatusMessage(null);
    setBlindRevealed(false);
    let rawItems: POItem[] = [];
    try {
      rawItems = typeof po.itemsJson === 'string'
        ? JSON.parse(po.itemsJson)
        : (po.itemsJson || []);
    } catch {
      rawItems = [];
    }

    const initial = rawItems.map((item) => ({
      ...item,
      received_qty: typeof item.received_qty === 'number' ? item.received_qty : 0
    }));

    setAuditedItems(initial);
  };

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

  // Barcode Scan Handler for Drawer Auditing
  const handleReceivingScan = useCallback((scannedBarcode: string): boolean => {
    if (!isOpenRef.current || !isUnlockedRef.current || !selectedPORef.current) return false;

    const clean = scannedBarcode.trim().toLowerCase();
    setLastScannedCode(scannedBarcode.trim());

    const currentItems = auditedItemsRef.current;
    const index = currentItems.findIndex((item) => {
      const b = (item.barcode || '').toLowerCase();
      const id = (item.id || '').toLowerCase();
      return b === clean || id === clean;
    });

    if (index !== -1) {
      const target = currentItems[index];
      const nextQty = (target.received_qty || 0) + 1;
      
      setAuditedItems((prev) => {
        const next = [...prev];
        next[index] = { ...next[index], received_qty: nextQty };
        return next;
      });

      playBeep(true);
      const expected = target.reorderQuantity || target.expected_qty || 0;
      const isHiddenBlind = blindModeRef.current && !blindRevealedRef.current;
      setStatusMessage({
        text: isHiddenBlind
          ? `✓ Counted: ${target.name} (${nextQty} counted)`
          : `✓ Verified: ${target.name} (${nextQty}/${expected})`,
        type: 'success'
      });
      return true; // Intercepted: Do NOT add to customer checkout cart!
    } else {
      playBeep(false);
      setStatusMessage({
        text: `⚠️ Item [${scannedBarcode}] not found in this delivery manifest!`,
        type: 'error'
      });
      return true; // Intercepted: keep scanner isolated inside drawer
    }
  }, [playBeep]);

  // Register scan listener with CheckoutScreen
  useEffect(() => {
    if (!registerScanListener) return;

    if (isOpen && isUnlocked && selectedPO) {
      registerScanListener(handleReceivingScan);
    } else {
      registerScanListener(null);
    }

    return () => {
      registerScanListener(null);
    };
  }, [isOpen, isUnlocked, selectedPO, registerScanListener, handleReceivingScan]);

  // Manual quantity adjust
  const handleAdjustQty = (index: number, delta: number) => {
    setAuditedItems((prev) => {
      const next = [...prev];
      const current = Number(next[index].received_qty || 0);
      next[index] = { ...next[index], received_qty: Math.max(0, current + delta) };
      return next;
    });
  };

  const handleSetQty = (index: number, value: string) => {
    const parsed = Math.max(0, parseInt(value, 10) || 0);
    setAuditedItems((prev) => {
      const next = [...prev];
      next[index] = { ...next[index], received_qty: parsed };
      return next;
    });
  };

  const handleRevealBlindCounts = () => {
    setBlindRevealed(true);
    const shortCount = auditedItems.filter((item) => {
      const exp = Number(item.reorderQuantity || item.expected_qty || 0);
      const rec = Number(item.received_qty || 0);
      return rec < exp;
    }).length;
    if (shortCount > 0) {
      playBeep(false);
      setStatusMessage({
        text: `⚠️ Short delivery flagged on ${shortCount} item(s). Review variances before ingesting stock.`,
        type: 'error'
      });
    } else {
      playBeep(true);
      setStatusMessage({
        text: '✓ Blind counts match expected quantities with zero shortages.',
        type: 'success'
      });
    }
  };

  // Mark all as verified in 1-tap
  const handleVerifyAll = () => {
    setAuditedItems((prev) =>
      prev.map((item) => {
        const expected = Number(item.reorderQuantity || item.expected_qty || 1);
        return {
          ...item,
          received_qty: expected
        };
      })
    );
    playBeep(true);
    setStatusMessage({ text: 'All items marked as fully received.', type: 'info' });
  };

  // Metrics
  const auditMetrics = useMemo(() => {
    let totalExpected = 0;
    let totalReceived = 0;
    let shortDeliveryCount = 0;
    let overDeliveryCount = 0;
    for (const item of auditedItems) {
      const exp = Number(item.reorderQuantity || item.expected_qty || 0);
      const rec = Number(item.received_qty || 0);
      totalExpected += exp;
      totalReceived += rec;
      if (rec < exp) shortDeliveryCount++;
      else if (rec > exp) overDeliveryCount++;
    }
    const percent = totalExpected > 0 ? Math.min(100, Math.round((totalReceived / totalExpected) * 100)) : 0;
    return { totalExpected, totalReceived, shortDeliveryCount, overDeliveryCount, percent };
  }, [auditedItems]);

  // Finalize Receipt: Commit to SQLite and Update Inventory
  const handleApproveAndReceive = async () => {
    if (!selectedPO) return;
    if (blindMode && !blindRevealed) {
      handleRevealBlindCounts();
      return;
    }
    setSubmitting(true);
    setStatusMessage(null);

    try {
      const itemsToIngest = auditedItems.map((i) => {
        const expected = Number(i.reorderQuantity || i.expected_qty || 1);
        const received = blindMode || blindRevealed || auditMetrics.totalReceived > 0
          ? Number(i.received_qty ?? 0)
          : expected;
        const variance = received - expected;
        return {
          id: i.id,
          barcode: i.barcode,
          qty: received,
          expectedQty: expected,
          variance,
          shortDelivery: received < expected,
          name: i.name
        };
      });

      const shortDeliveries = itemsToIngest
        .filter((item) => item.shortDelivery)
        .map((item) => ({
          id: item.id,
          name: item.name,
          expectedQty: item.expectedQty,
          countedQty: item.qty,
          shortage: item.expectedQty - item.qty
        }));

      const payload = {
        receivedItems: itemsToIngest,
        blindReceiving: blindMode,
        hasShortDelivery: shortDeliveries.length > 0,
        shortDeliveries
      };

      const res = await fetch(`${apiBase}/api/purchase-orders/${selectedPO.id}/receive`, {
        method: 'POST',
        headers: { 
          'Content-Type': 'application/json',
          'x-manager-pin': pinInput || getManagerPin()
        },
        body: JSON.stringify(payload)
      });

      const data = await res.json();
      if (res.ok && data.success) {
        playBeep(true);
        setStatusMessage({ text: `🎉 Delivery received! SQLite stock updated.`, type: 'success' });
        if (onCatalogRefresh) onCatalogRefresh();

        setTimeout(() => {
          setSelectedPO(null);
          fetchTransitPOs();
          onClose();
        }, 900);
      } else {
        setStatusMessage({ text: data.error || 'Failed to update inventory', type: 'error' });
      }
    } catch (err: any) {
      setStatusMessage({ text: err.message || 'Network error updating stock', type: 'error' });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className={`fixed inset-y-0 right-0 w-full sm:w-2/3 lg:w-1/2 bg-[#0b090a] text-[#f8f9fa] z-40 transform transition-transform duration-300 ease-in-out shadow-2xl flex flex-col border-l border-[#2b272a] ${
        isOpen ? 'translate-x-0' : 'translate-x-full'
      }`}
    >
      {/* DRAWER TOP HEADER */}
      <div className="h-[60px] bg-[#161416] px-5 flex items-center justify-between border-b border-[#2b272a] shrink-0">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-[#221f21] text-[#f8f9fa] flex items-center justify-center border border-[#383336]">
            <Truck size={18} />
          </div>
          <div>
            <h2 className="text-sm font-black tracking-wide text-[#f8f9fa] flex items-center gap-2">
              RECEIVING DRAWER
              {isUnlocked && (
                <span className="text-[10px] font-extrabold px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/40">
                  MANAGER VERIFIED
                </span>
              )}
            </h2>
            <p className="text-[11px] text-[#adb5bd]">Front-Counter Delivery &amp; Barcode Verification</p>
          </div>
        </div>

        <button
          type="button"
          onClick={onClose}
          className="w-9 h-9 rounded-xl bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] text-[#adb5bd] hover:text-white flex items-center justify-center transition-colors cursor-pointer"
          title="Close Receiving Drawer"
        >
          <X size={18} />
        </button>
      </div>

      {/* BODY CONTENT */}
      <div className="flex-1 overflow-y-auto flex flex-col p-4 bg-[#0b090a]">
        {/* VIEW 1: PIN AUTHENTICATION REQUIRED */}
        {!isUnlocked ? (
          <div className="flex-1 flex flex-col items-center justify-center max-w-xs mx-auto py-4">
            <div className="w-14 h-14 rounded-full bg-[#161416] border border-[#2b272a] text-[#f8f9fa] flex items-center justify-center mb-3">
              <ShieldCheck size={28} />
            </div>
            <h3 className="text-base font-bold text-[#f8f9fa] mb-1">Manager PIN Required</h3>
            <p className="text-xs text-[#adb5bd] text-center mb-6">
              Enter 4-digit Manager PIN to unlock delivery receiving &amp; stock ingestion.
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
                className="h-14 rounded-xl bg-[#221f21] hover:bg-[#2d292c] text-xs font-bold text-[#adb5bd] border border-[#383336] active:scale-95 transition-all cursor-pointer"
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
                className="h-14 rounded-xl bg-[#221f21] hover:bg-[#2d292c] text-[#f8f9fa] border border-[#383336] flex items-center justify-center active:scale-95 transition-all cursor-pointer"
              >
                <Delete size={20} />
              </button>
            </div>
          </div>
        ) : !selectedPO ? (
          /* VIEW 2: IN-TRANSIT PURCHASE ORDERS LIST */
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between pb-2.5 border-b border-[#2b272a]">
              <span className="text-xs font-black uppercase tracking-wider text-[#adb5bd]">
                In-Transit Shipments ({transitOrders.length})
              </span>
              <button
                type="button"
                onClick={fetchTransitPOs}
                className="flex items-center gap-1.5 px-3 py-1 rounded-lg bg-emerald-500/15 border border-emerald-500/40 text-xs text-emerald-300 font-extrabold cursor-pointer"
              >
                <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
                Refresh
              </button>
            </div>

            {transitOrders.length === 0 ? (
              <div className="bg-[#161416] border border-dashed border-[#2b272a] rounded-xl p-8 text-center my-6 flex flex-col items-center">
                <Truck size={36} className="text-[#6c757d] mb-2" />
                <h4 className="text-sm font-bold text-[#f8f9fa] mb-1">No In-Transit Deliveries</h4>
                <p className="text-xs text-[#adb5bd] mb-4 max-w-xs">
                  There are currently no supplier shipments marked as IN_TRANSIT or APPROVED.
                </p>
                <button
                  type="button"
                  onClick={handleSeedDemoPO}
                  className="px-4 py-2 bg-[#10b981] hover:bg-emerald-500 text-[#052e16] font-black text-xs rounded-lg transition-colors cursor-pointer flex items-center gap-2"
                >
                  <Plus size={14} /> Create Test Delivery (Almarai Milk)
                </button>
              </div>
            ) : (
              <div className="space-y-2.5">
                {transitOrders.map((po) => {
                  let itemsCount = 0;
                  try {
                    const parsed = typeof po.itemsJson === 'string' ? JSON.parse(po.itemsJson) : po.itemsJson;
                    itemsCount = Array.isArray(parsed) ? parsed.length : 0;
                  } catch (_) {}

                  return (
                    <div
                      key={po.id}
                      onClick={() => handleSelectPO(po)}
                      className="bg-[#161416] hover:bg-[#1e1b1e] border border-[#2b272a] hover:border-emerald-500/50 rounded-xl p-4 transition-all cursor-pointer flex items-center justify-between group"
                    >
                      <div className="flex items-start gap-3">
                        <div className="w-10 h-10 rounded-xl bg-[#221f21] text-[#f8f9fa] border border-[#383336] flex items-center justify-center mt-0.5 shrink-0">
                          <Truck size={19} />
                        </div>
                        <div>
                          <div className="flex items-center gap-2">
                            <h4 className="text-sm font-black text-[#f8f9fa] transition-colors">
                              {po.supplierName}
                            </h4>
                            <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-[#221f21] text-[#ced4da] border border-[#383336] font-mono">
                              {po.status}
                            </span>
                          </div>
                          <p className="text-xs text-[#adb5bd] mt-0.5">
                            PO #{po.id.slice(0, 8).toUpperCase()} • {itemsCount} items expected
                          </p>
                          <p className="text-[11px] text-[#6c757d] font-mono">
                            Est. Value: BD {Number(po.estimatedCost || 0).toFixed(3)} • {new Date(po.createdAt).toLocaleDateString()}
                          </p>
                        </div>
                      </div>

                      <div className="flex items-center gap-2">
                        <span className="text-xs font-extrabold text-emerald-400 group-hover:translate-x-1 transition-transform flex items-center gap-1">
                          Receive <ChevronRight size={16} />
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          /* VIEW 3: PO ITEM AUDIT & BARCODE SCANNING */
          <div className="flex-1 flex flex-col">
            {/* Top Back & Header */}
            <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#2b272a]">
              <button
                type="button"
                onClick={() => setSelectedPO(null)}
                className="px-3 py-1.5 rounded-lg bg-[#221f21] border border-[#383336] text-xs font-bold text-[#f8f9fa] hover:bg-[#2d292c] flex items-center gap-1.5 cursor-pointer"
              >
                <ArrowLeft size={14} /> Back to Shipments
              </button>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    const nextBlind = !blindMode;
                    setBlindMode(nextBlind);
                    if (!nextBlind) setBlindRevealed(true);
                  }}
                  className={`text-xs font-extrabold flex items-center gap-1.5 cursor-pointer px-3 py-1.5 rounded-lg border transition-all ${
                    blindMode
                      ? 'bg-amber-500/15 text-amber-300 border-amber-500/40'
                      : 'bg-[#221f21] text-[#adb5bd] border-[#383336]'
                  }`}
                >
                  {blindMode && !blindRevealed ? <EyeOff size={13} /> : <Eye size={13} />}
                  {blindMode ? 'Blind Mode' : 'Standard Mode'}
                </button>

                {(!blindMode || blindRevealed) ? (
                  <button
                    type="button"
                    onClick={handleVerifyAll}
                    className="text-xs font-extrabold text-emerald-300 flex items-center gap-1 cursor-pointer bg-emerald-500/15 px-3 py-1.5 rounded-lg border border-emerald-500/40 active:scale-95 transition-all"
                  >
                    <CheckCircle2 size={13} /> Verify All Expected
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={handleRevealBlindCounts}
                    className="text-xs font-extrabold text-sky-300 flex items-center gap-1 cursor-pointer bg-sky-500/15 px-3 py-1.5 rounded-lg border border-sky-500/40 active:scale-95 transition-all"
                  >
                    <Eye size={13} /> Reveal &amp; Check Variance
                  </button>
                )}
              </div>
            </div>

            {/* Active PO Banner */}
            <div className="bg-[#161416] border border-[#2b272a] rounded-xl p-3.5 my-3">
              <div className="flex items-center justify-between mb-2">
                <div>
                  <h3 className="text-sm font-black text-[#f8f9fa]">{selectedPO.supplierName}</h3>
                  <p className="text-[11px] text-[#adb5bd] font-mono">PO #{selectedPO.id.slice(0, 8).toUpperCase()}</p>
                </div>
                <div className="text-right">
                  {blindMode && !blindRevealed ? (
                    <>
                      <span className="text-xs font-black font-mono text-amber-300">
                        {auditMetrics.totalReceived} Counted
                      </span>
                      <div className="text-[10px] text-[#adb5bd]">Expected Qty Hidden (Blind)</div>
                    </>
                  ) : (
                    <>
                      <span className="text-xs font-black font-mono text-emerald-400">
                        {auditMetrics.totalReceived} / {auditMetrics.totalExpected} Units
                      </span>
                      <div className="text-[10px] text-[#adb5bd]">{auditMetrics.percent}% Verified</div>
                    </>
                  )}
                </div>
              </div>

              {/* Progress bar */}
              <div className="w-full bg-[#221f21] h-2 rounded-full overflow-hidden">
                <div
                  className={`${blindMode && !blindRevealed ? 'bg-amber-400' : 'bg-[#10b981]'} h-full transition-all duration-300`}
                  style={{ width: `${blindMode && !blindRevealed ? (auditMetrics.totalReceived > 0 ? 50 : 0) : auditMetrics.percent}%` }}
                />
              </div>
            </div>

            {(!blindMode || blindRevealed) && auditMetrics.shortDeliveryCount > 0 && (
              <div className="bg-rose-500/15 border border-rose-500/45 rounded-xl px-3.5 py-2.5 mb-3 flex items-center justify-between gap-2 text-xs text-rose-200">
                <div className="flex items-center gap-2 font-bold">
                  <AlertTriangle size={15} className="text-rose-400 shrink-0" />
                  <span>
                    Short Delivery Alert: {auditMetrics.shortDeliveryCount} item(s) below expected quantity!
                  </span>
                </div>
                <span className="font-mono text-[10px] px-2 py-0.5 rounded bg-rose-500/25 border border-rose-400/40 font-black shrink-0">
                  VARIANCE LOGGED
                </span>
              </div>
            )}

            {/* Scanner Active Banner */}
            <div className="bg-[#161416] border border-emerald-500/35 rounded-lg px-3 py-2 mb-3 flex items-center justify-between">
              <div className="flex items-center gap-2 text-xs text-emerald-300 font-bold">
                <Barcode size={16} className="text-emerald-400" />
                <span>Pull SUNMI Scanner trigger on incoming boxes</span>
              </div>
              {lastScannedCode && (
                <span className="text-[10px] font-mono bg-[#0b090a] px-2 py-0.5 rounded text-[#ced4da] border border-[#2b272a]">
                  Last: {lastScannedCode}
                </span>
              )}
            </div>

            {/* Live Status Toast */}
            {statusMessage && (
              <div
                className={`text-xs font-bold px-3 py-2 rounded-lg mb-3 flex items-center gap-2 border ${
                  statusMessage.type === 'success'
                    ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
                    : statusMessage.type === 'error'
                    ? 'bg-rose-500/15 text-rose-300 border-rose-500/40'
                    : 'bg-[#161416] text-[#ced4da] border-[#2b272a]'
                }`}
              >
                {statusMessage.type === 'success' ? <Check size={14} /> : <AlertCircle size={14} />}
                <span>{statusMessage.text}</span>
              </div>
            )}

            {/* Items List */}
            <div className="flex-1 overflow-y-auto space-y-2 pr-1">
              {auditedItems.map((item, idx) => {
                const expected = Number(item.reorderQuantity || item.expected_qty || 0);
                const received = Number(item.received_qty || 0);
                const showExpected = !blindMode || blindRevealed;
                const isShort = showExpected && received < expected;
                const isOver = showExpected && received > expected;
                const isComplete = showExpected && received === expected && expected > 0;

                return (
                  <div
                    key={item.id || idx}
                    className={`p-3 rounded-xl border transition-all ${
                      isShort
                        ? 'bg-rose-500/10 border-rose-500/45'
                        : isComplete || isOver
                        ? 'bg-emerald-500/10 border-emerald-500/45'
                        : 'bg-[#161416] border-[#2b272a]'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          {isComplete && <CheckCircle2 size={15} className="text-emerald-400 shrink-0" />}
                          <h4 className="text-xs font-extrabold text-[#f8f9fa] truncate">{item.name}</h4>
                          {isShort && (
                            <span className="text-[10px] font-black font-mono px-1.5 py-0.5 rounded bg-rose-500/20 text-rose-300 border border-rose-500/40">
                              SHORT -{expected - received}
                            </span>
                          )}
                          {isOver && (
                            <span className="text-[10px] font-black font-mono px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-300 border border-sky-500/40">
                              OVER +{received - expected}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-2 mt-1">
                          <span className="text-[10px] font-mono px-1.5 py-0.5 bg-[#0b090a] rounded text-[#ced4da] border border-[#2b272a]">
                            {item.barcode || item.id}
                          </span>
                          <span className="text-[11px] text-[#adb5bd] font-mono">
                            Cost: BD {Number(item.unitCost || 0).toFixed(3)}
                          </span>
                        </div>
                      </div>

                      {/* Quantity Stepper + Direct Blind Count Input */}
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => handleAdjustQty(idx, -1)}
                          className="w-9 h-9 rounded-lg bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] active:scale-95 text-[#f8f9fa] flex items-center justify-center cursor-pointer"
                        >
                          <Minus size={14} />
                        </button>
                        <div className="w-16 text-center">
                          <input
                            type="number"
                            min={0}
                            value={received}
                            onChange={(e) => handleSetQty(idx, e.target.value)}
                            aria-label={`Counted quantity for ${item.name}`}
                            className={`w-full text-center text-sm font-black font-mono bg-[#0b090a] border border-[#383336] rounded-md py-0.5 outline-none focus:border-emerald-400 ${
                              isShort ? 'text-rose-300' : isComplete ? 'text-emerald-400' : 'text-[#f8f9fa]'
                            }`}
                          />
                          <span className="text-[10px] text-[#adb5bd] block mt-0.5 font-mono">
                            {showExpected ? `/ ${expected}` : '/ ?'}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleAdjustQty(idx, 1)}
                          className="w-9 h-9 rounded-lg bg-[#10b981] hover:bg-emerald-500 active:scale-95 text-[#052e16] flex items-center justify-center cursor-pointer"
                        >
                          <Plus size={14} strokeWidth={3} />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Bottom Finalize Button */}
            <div className="pt-3 border-t border-[#2b272a] mt-2">
              <button
                type="button"
                onClick={handleApproveAndReceive}
                disabled={submitting || auditedItems.length === 0}
                className={`w-full py-4 rounded-xl font-black text-sm tracking-wide transition-all active:scale-[0.99] cursor-pointer shadow-lg flex items-center justify-center gap-2 disabled:bg-[#221f21] disabled:text-[#6c757d] disabled:cursor-not-allowed ${
                  blindMode && !blindRevealed
                    ? 'bg-amber-400 hover:bg-amber-300 text-black'
                    : 'bg-[#10b981] hover:bg-emerald-500 text-[#052e16]'
                }`}
              >
                {blindMode && !blindRevealed ? <Eye size={18} /> : <PackageCheck size={18} />}
                {submitting
                  ? 'Updating SQLite Inventory...'
                  : blindMode && !blindRevealed
                  ? `Submit Blind Count (${auditMetrics.totalReceived} counted) & Reveal`
                  : `Confirm & Ingest Stock (${auditMetrics.totalReceived} units)`}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
