import { useState, useRef } from 'react';
import { MinusCircle, X, Banknote, ShieldAlert, CheckCircle2, Camera, Truck, Trash2, Printer as PrinterIcon, History, Plus } from 'lucide-react';
import { kickCashDrawer } from '../services/cashDrawerService';
import { getResilientApiCandidates, DEFAULT_EDGE_API_URL } from '../utils/apiConfig';
import { printExpenseVoucher, type ExpenseVoucherPrintProps } from '../utils/printer';

const EXPENSE_AUTOPRINT_KEY = 'pos_expense_autoprint';
const RECENT_VOUCHERS_KEY = 'pos_recent_expense_vouchers';

function loadRecentExpenseVouchers(): ExpenseVoucherPrintProps[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = localStorage.getItem(RECENT_VOUCHERS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.slice(0, 10) : [];
  } catch {
    return [];
  }
}

function saveRecentExpenseVoucher(voucher: ExpenseVoucherPrintProps): ExpenseVoucherPrintProps[] {
  const existing = loadRecentExpenseVouchers().filter((v) => v.voucherNo !== voucher.voucherNo);
  const next = [voucher, ...existing].slice(0, 10);
  if (typeof window !== 'undefined') {
    try {
      localStorage.setItem(RECENT_VOUCHERS_KEY, JSON.stringify(next));
    } catch { }
  }
  return next;
}

interface CashOutModalProps {
  onClose: () => void;
  apiBase?: string;
  onExpenseRecorded?: () => void;
  cashierName?: string;
}

async function compressBillPhotoToDataUrl(file: File): Promise<string> {
  const rawDataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Failed to read image file'));
    reader.readAsDataURL(file);
  });

  if (typeof document === 'undefined' || !rawDataUrl.startsWith('data:image/')) {
    return rawDataUrl;
  }

  return await new Promise<string>((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const maxDim = 1024;
        const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(rawDataUrl);
          return;
        }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', 0.72));
      } catch {
        resolve(rawDataUrl);
      }
    };
    img.onerror = () => resolve(rawDataUrl);
    img.src = rawDataUrl;
  });
}

export default function CashOutModal({ onClose, apiBase: propApiBase, onExpenseRecorded, cashierName }: CashOutModalProps) {
  const activeCashier = cashierName || (typeof window !== 'undefined' ? localStorage.getItem('active_cashier_name') || 'Cashier' : 'Cashier');
  
  const [formData, setFormData] = useState({
    type: 'BUSINESS' as 'BUSINESS' | 'PERSONAL',
    category: 'RENT',
    amount: '',
    vatPaid: '',
    description: '',
    recordedBy: activeCashier
  });

  const [paidVanDriver, setPaidVanDriver] = useState(false);
  const [billPhotoDataUrl, setBillPhotoDataUrl] = useState<string>('');
  const [billPhotoRefText, setBillPhotoRefText] = useState<string>('');
  const [billPhotoName, setBillPhotoName] = useState<string>('');
  const photoInputRef = useRef<HTMLInputElement | null>(null);

  const [loading, setLoading] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'error' | 'success'; message: string } | null>(null);
  const [autoPrint, setAutoPrint] = useState<boolean>(() => {
    if (typeof window === 'undefined') return true;
    return localStorage.getItem(EXPENSE_AUTOPRINT_KEY) !== 'false';
  });
  const [recordedVoucher, setRecordedVoucher] = useState<ExpenseVoucherPrintProps | null>(null);
  const [printStatus, setPrintStatus] = useState<'idle' | 'printing' | 'printed' | 'off' | 'failed'>('idle');
  const [showRecentList, setShowRecentList] = useState(false);
  const [recentVouchers, setRecentVouchers] = useState<ExpenseVoucherPrintProps[]>(() => loadRecentExpenseVouchers());

  const handleToggleAutoPrint = () => {
    const next = !autoPrint;
    setAutoPrint(next);
    if (typeof window !== 'undefined') {
      try {
        localStorage.setItem(EXPENSE_AUTOPRINT_KEY, next ? 'true' : 'false');
      } catch { }
    }
  };

  const triggerVoucherPrint = async (voucher: ExpenseVoucherPrintProps) => {
    setPrintStatus('printing');
    try {
      const ok = await printExpenseVoucher(voucher);
      setPrintStatus(ok ? 'printed' : 'failed');
    } catch {
      setPrintStatus('failed');
    }
  };

  const handleResetForAnother = () => {
    setRecordedVoucher(null);
    setPrintStatus('idle');
    setFeedback(null);
    setPaidVanDriver(false);
    setBillPhotoDataUrl('');
    setBillPhotoName('');
    setBillPhotoRefText('');
    if (photoInputRef.current) photoInputRef.current.value = '';
    setFormData({
      type: 'BUSINESS',
      category: 'RENT',
      amount: '',
      vatPaid: '',
      description: '',
      recordedBy: activeCashier
    });
  };

  const handleToggleVanDriver = () => {
    const next = !paidVanDriver;
    setPaidVanDriver(next);
    if (next) {
      setFormData((prev) => ({
        ...prev,
        type: 'BUSINESS',
        category: 'SUPPLIER'
      }));
    }
  };

  const handlePhotoSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const compressed = await compressBillPhotoToDataUrl(file);
      setBillPhotoDataUrl(compressed);
      setBillPhotoName(file.name);
      if (!billPhotoRefText) {
        setBillPhotoRefText(`bill_${Date.now()}_${file.name.replace(/[^a-zA-Z0-9._-]/g, '_')}`);
      }
    } catch {
      setFeedback({ type: 'error', message: 'Could not read selected bill photo.' });
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const numAmount = parseFloat(formData.amount);
    if (isNaN(numAmount) || numAmount <= 0) {
      setFeedback({ type: 'error', message: 'Please enter a valid amount greater than 0.' });
      return;
    }

    const parsedVat = formData.vatPaid.trim() ? parseFloat(formData.vatPaid) : 0;
    if (isNaN(parsedVat) || parsedVat < 0 || parsedVat > numAmount) {
      setFeedback({ type: 'error', message: 'VAT amount must be between 0.000 and the total amount.' });
      return;
    }

    setLoading(true);
    setFeedback(null);

    try {
      const managerPin = (typeof window !== 'undefined' ? localStorage.getItem('active_manager_pin') || sessionStorage.getItem('askar_admin_pin') : null) || '9999';
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'x-pos-client': 'store-pos',
        'x-pos-key': '457738d4f57ef4ccdd606b4cbf78aa7de5c5e27327ce32b53e0a5fc4bf7f9d06',
        'x-manager-pin': managerPin
      };

      const resolvedPhotoRef = (billPhotoDataUrl || billPhotoRefText).trim();
      const payload = {
        type: formData.type,
        category: formData.category,
        amount: numAmount,
        vatPaid: Number(parsedVat.toFixed(3)),
        paidVanDriver,
        description: paidVanDriver && !formData.description.trim()
          ? 'Paid Van Driver (Delivery Bill Payout)'
          : formData.description,
        recordedBy: formData.recordedBy,
        ...(resolvedPhotoRef ? { receiptPhotoUrl: resolvedPhotoRef, billImageRef: billPhotoRefText.trim() || resolvedPhotoRef } : {})
      };

      // Resilient Multi-Candidate Failover (Localhost -> Store LAN -> Cloudflare Edge)
      const rawCandidates = getResilientApiCandidates();
      const primaryCandidate = (propApiBase && !propApiBase.includes('askar-khata-pwa.vercel.app')) ? propApiBase : rawCandidates[0];
      const candidates = [
        primaryCandidate,
        ...rawCandidates,
        'http://localhost:3000',
        'http://192.168.8.45:3000',
        DEFAULT_EDGE_API_URL
      ].filter((v, i, a): v is string => Boolean(v && v.trim()) && a.indexOf(v) === i);

      let saved = false;
      let savedExpenseData: any = null;
      let lastError = '';

      for (const rawBase of candidates) {
        const base = rawBase.replace(/\/+$/, '');
        try {
          const res = await fetch(`${base}/api/expenses`, {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(3500)
          });

          if (res.ok) {
            const data = await res.json().catch(() => ({}));
            if (data.success || data.expense || data.id) {
              saved = true;
              savedExpenseData = data.expense || data;
              break;
            }
          } else {
            const errData = await res.json().catch(() => ({}));
            if (errData.error || errData.details) {
              lastError = errData.error || errData.details;
            }
          }
        } catch (fetchErr: any) {
          console.warn(`[CashOut] Failed candidate ${base}:`, fetchErr?.message);
        }
      }

      if (saved) {
        // ⚡ Pop cash drawer so cashier/manager can physically extract cash
        kickCashDrawer().catch((err) => console.warn('CashOut drawer kick error:', err));

        const rawId = String(savedExpenseData?.id || '').trim();
        const voucherNo = rawId
          ? `EXP-${rawId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toUpperCase()}`
          : `EXP-${Date.now().toString(36).toUpperCase().slice(-8)}`;

        const voucher: ExpenseVoucherPrintProps = {
          voucherNo,
          type: formData.type,
          category: formData.category,
          paidVanDriver,
          amount: numAmount,
          vatPaid: Number(parsedVat.toFixed(3)),
          description: payload.description ? String(payload.description).trim() : null,
          recordedBy: formData.recordedBy,
          billRef: billPhotoRefText.trim() || null,
          hasBillPhoto: Boolean(billPhotoDataUrl || billPhotoRefText.trim()),
          date: savedExpenseData?.createdAt || new Date().toISOString()
        };

        setRecentVouchers(saveRecentExpenseVoucher(voucher));
        setRecordedVoucher(voucher);
        setFeedback({ type: 'success', message: `Expense of BD ${numAmount.toFixed(3)} recorded (${voucherNo})!` });
        if (onExpenseRecorded) onExpenseRecorded();

        if (autoPrint) {
          void triggerVoucherPrint(voucher);
        } else {
          setPrintStatus('off');
        }
      } else {
        setFeedback({
          type: 'error',
          message: lastError || 'Could not connect to back-office or edge server. Please ensure Master Server (port 3000) is running.'
        });
      }
    } catch (err: any) {
      console.error(err);
      setFeedback({ type: 'error', message: err?.message || 'Could not connect to back-office server.' });
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-4">
      <div className="bg-[#0b090a] rounded-2xl shadow-2xl w-full max-w-lg max-h-[92vh] overflow-hidden border border-[#2b272a] text-[#f8f9fa] flex flex-col">
        {/* Header */}
        <div className="bg-[#161416] px-5 py-4 flex justify-between items-center border-b border-[#2b272a]">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-[#221f21] border border-[#383336] flex items-center justify-center text-[#f8f9fa]">
              <MinusCircle size={18} />
            </div>
            <div>
              <h3 className="text-base font-black text-[#f8f9fa] leading-tight">
                Record Cash Out (Drawer Payout)
              </h3>
              <p className="text-[11px] text-[#adb5bd]">Register 01 • Instant Till Deduction</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {!recordedVoucher && recentVouchers.length > 0 && (
              <button
                type="button"
                onClick={() => setShowRecentList((prev) => !prev)}
                className={`h-9 px-3 rounded-xl border text-xs font-black flex items-center gap-1.5 transition-colors cursor-pointer ${
                  showRecentList
                    ? 'bg-[#f8f9fa] text-black border-[#f8f9fa]'
                    : 'bg-[#221f21] hover:bg-[#2d292c] border-[#383336] text-[#f8f9fa]'
                }`}
              >
                <History size={14} />
                <span>{showRecentList ? 'New Cash Out' : `Recent (${recentVouchers.length})`}</span>
              </button>
            )}
            <button 
              onClick={onClose} 
              className="w-9 h-9 rounded-xl bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] text-[#adb5bd] hover:text-white flex items-center justify-center transition-colors cursor-pointer"
            >
              <X size={18}/>
            </button>
          </div>
        </div>

        {feedback && (
          <div className={`p-3 text-xs font-bold flex items-center gap-2 border-b ${feedback.type === 'success' ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300' : 'bg-rose-500/15 border-rose-500/35 text-rose-300'}`}>
            {feedback.type === 'success' ? <CheckCircle2 size={16} /> : <ShieldAlert size={16} />}
            <span>{feedback.message}</span>
          </div>
        )}

        {recordedVoucher ? (
          <div className="p-5 space-y-4 overflow-y-auto">
            <div className="rounded-2xl border border-emerald-500/35 bg-emerald-500/10 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="px-2.5 py-1 rounded-lg bg-black/50 border border-emerald-400/30 text-emerald-300 text-xs font-black font-mono">
                  {recordedVoucher.voucherNo}
                </span>
                <span className={`px-2.5 py-1 rounded-lg text-[11px] font-black uppercase ${
                  recordedVoucher.type === 'PERSONAL'
                    ? 'bg-sky-500/20 text-sky-200 border border-sky-400/40'
                    : recordedVoucher.paidVanDriver
                      ? 'bg-amber-400 text-black'
                      : 'bg-[#221f21] text-[#f8f9fa] border border-[#383336]'
                }`}>
                  {recordedVoucher.type === 'PERSONAL'
                    ? 'PERSONAL DRAW'
                    : recordedVoucher.paidVanDriver
                      ? 'PAID VAN DRIVER'
                      : recordedVoucher.category}
                </span>
              </div>

              <div className="flex items-baseline justify-between pt-1">
                <span className="text-xs font-bold text-[#adb5bd] uppercase tracking-wider">Cash Taken From Drawer</span>
                <span className="text-3xl font-black font-mono text-white">BD {recordedVoucher.amount.toFixed(3)}</span>
              </div>

              {recordedVoucher.description && (
                <p className="text-xs text-[#ced4da] bg-black/30 rounded-lg px-3 py-2 border border-[#2b272a]">
                  {recordedVoucher.description}
                </p>
              )}

              <div className="flex items-center justify-between text-xs pt-1 border-t border-emerald-500/20">
                <span className="text-[#adb5bd]">Voucher Print Status</span>
                <span className={`font-black ${
                  printStatus === 'printed'
                    ? 'text-emerald-300'
                    : printStatus === 'printing'
                      ? 'text-amber-300'
                      : printStatus === 'failed'
                        ? 'text-rose-300'
                        : 'text-[#adb5bd]'
                }`}>
                  {printStatus === 'printing' && 'Printing Voucher...'}
                  {printStatus === 'printed' && 'Voucher Sent to Printer'}
                  {printStatus === 'off' && 'Auto-Print Off'}
                  {printStatus === 'failed' && 'Printer Unavailable (Tap Print Below)'}
                  {printStatus === 'idle' && 'Ready'}
                </span>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-2.5">
              <button
                type="button"
                onClick={() => void triggerVoucherPrint({ ...recordedVoucher, isReprint: printStatus === 'printed' })}
                disabled={printStatus === 'printing'}
                className="w-full h-13 bg-[#f8f9fa] hover:bg-white text-black font-black text-sm rounded-xl flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
              >
                <PrinterIcon size={18} />
                <span>{printStatus === 'printed' ? 'Print Voucher Again' : 'Print Cash-Out Voucher'}</span>
              </button>

              <div className="grid grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={handleResetForAnother}
                  className="h-12 bg-[#161416] hover:bg-[#221f21] border border-[#383336] text-[#f8f9fa] font-black text-xs rounded-xl flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <Plus size={16} />
                  <span>Record Another</span>
                </button>
                <button
                  type="button"
                  onClick={onClose}
                  className="h-12 bg-emerald-600 hover:bg-emerald-500 text-white font-black text-xs rounded-xl flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <CheckCircle2 size={16} />
                  <span>Done</span>
                </button>
              </div>
            </div>
          </div>
        ) : showRecentList ? (
          <div className="p-5 space-y-3 overflow-y-auto">
            <div className="flex items-center justify-between">
              <h4 className="text-xs font-black uppercase tracking-wider text-[#adb5bd]">
                Recent Cash-Out Vouchers (Last {recentVouchers.length})
              </h4>
              <button
                type="button"
                onClick={() => setShowRecentList(false)}
                className="text-xs font-bold text-[#f8f9fa] underline cursor-pointer"
              >
                Back to Form
              </button>
            </div>
            <div className="space-y-2">
              {recentVouchers.map((v) => {
                const timeStr = v.date ? new Date(v.date).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
                return (
                  <div
                    key={v.voucherNo || `${v.date}-${v.amount}`}
                    className="p-3 rounded-xl bg-[#161416] border border-[#2b272a] flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-black font-mono text-white">{v.voucherNo}</span>
                        <span className="px-1.5 py-0.5 rounded bg-[#221f21] text-[10px] font-black text-[#ced4da]">
                          {v.paidVanDriver ? `${v.category} • VAN` : v.category}
                        </span>
                        {timeStr && <span className="text-[10px] text-[#adb5bd] font-mono">{timeStr}</span>}
                      </div>
                      <div className="text-xs text-[#adb5bd] truncate mt-0.5">
                        {v.description || (v.type === 'PERSONAL' ? 'Owner Draw / Personal' : 'Shop Drawer Payout')}
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-sm font-black font-mono text-white">BD {Number(v.amount || 0).toFixed(3)}</span>
                      <button
                        type="button"
                        onClick={() => void printExpenseVoucher({ ...v, isReprint: true })}
                        className="px-3 py-2 rounded-lg bg-[#f8f9fa] hover:bg-white text-black text-xs font-black flex items-center gap-1 cursor-pointer"
                      >
                        <PrinterIcon size={13} />
                        <span>Reprint</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
        <form onSubmit={handleSubmit} className="p-5 space-y-4 overflow-y-auto">
          {/* Paid Van Driver Quick Mode */}
          <button
            type="button"
            onClick={handleToggleVanDriver}
            className={`w-full flex items-center justify-between p-3 rounded-xl border transition-all cursor-pointer text-left ${
              paidVanDriver
                ? 'bg-amber-500/15 border-amber-400/60 text-amber-200'
                : 'bg-[#161416] border-[#2b272a] text-[#ced4da] hover:border-[#383336]'
            }`}
          >
            <div className="flex items-center gap-2.5">
              <div className={`w-8 h-8 rounded-lg flex items-center justify-center ${paidVanDriver ? 'bg-amber-500/25 text-amber-300' : 'bg-[#221f21] text-[#adb5bd]'}`}>
                <Truck size={16} />
              </div>
              <div>
                <div className="text-xs font-black">Paid Van Driver</div>
                <div className="text-[10.5px] opacity-80">Supplier delivery cash payout with bill photo &amp; VAT</div>
              </div>
            </div>
            <span className={`px-2 py-0.5 rounded text-[10px] font-black font-mono ${paidVanDriver ? 'bg-amber-400 text-black' : 'bg-[#221f21] text-[#adb5bd]'}`}>
              {paidVanDriver ? 'ACTIVE' : 'OFF'}
            </span>
          </button>

          {/* Business vs Personal Toggle */}
          <div>
            <label className="block text-[11px] font-black text-[#adb5bd] uppercase tracking-wider mb-1.5">
              Account Classification
            </label>
            <div className="grid grid-cols-2 gap-1.5 p-1.5 bg-[#161416] border border-[#2b272a] rounded-xl">
              <button 
                type="button" 
                onClick={() => setFormData({ ...formData, type: 'BUSINESS', category: 'RENT' })} 
                className={`py-2.5 rounded-lg font-extrabold text-xs sm:text-sm transition-all cursor-pointer ${
                  formData.type === 'BUSINESS' ? 'bg-[#f8f9fa] text-[#0b090a]' : 'text-[#adb5bd] hover:text-white'
                }`}
              >
                Business Expense
              </button>
              <button 
                type="button" 
                onClick={() => {
                  setPaidVanDriver(false);
                  setFormData({ ...formData, type: 'PERSONAL', category: 'OWNER_DRAW' });
                }} 
                className={`py-2.5 rounded-lg font-extrabold text-xs sm:text-sm transition-all cursor-pointer ${
                  formData.type === 'PERSONAL' ? 'bg-[#f8f9fa] text-[#0b090a]' : 'text-[#adb5bd] hover:text-white'
                }`}
              >
                Personal Draw
              </button>
            </div>
            <p className="text-[11px] text-[#6c757d] mt-1.5">
              {formData.type === 'BUSINESS' 
                ? 'Counts as shop operating cost against Gross Profit.' 
                : 'Tracks owner cash withdrawals without skewing business operating profit.'}
            </p>
          </div>

          {/* Category Dropdown */}
          <div>
            <label className="block font-black text-[#adb5bd] text-[11px] uppercase tracking-wider mb-1.5">Category</label>
            <select 
              value={formData.category} 
              onChange={e => setFormData({ ...formData, category: e.target.value })}
              className="w-full p-3 bg-[#161416] border border-[#383336] text-[#f8f9fa] rounded-xl text-sm font-bold outline-none focus:border-[#f8f9fa]"
            >
              {formData.type === 'BUSINESS' ? (
                <>
                  <option value="RENT">Shop Rent</option>
                  <option value="ELECTRICITY">EWA / Electricity</option>
                  <option value="SALARY">Staff Salary</option>
                  <option value="MAINTENANCE">Shop Maintenance</option>
                  <option value="SUPPLIER">Supplier Cash Payment</option>
                  <option value="PACKAGING">Packaging &amp; Bags</option>
                  <option value="MUNICIPAL">Municipal Fees</option>
                  <option value="MISC_BUSINESS">Miscellaneous Shop Expense</option>
                </>
              ) : (
                <>
                  <option value="OWNER_DRAW">Owner Cash Withdrawal</option>
                  <option value="HOME_RENT">Home Rent</option>
                  <option value="ELECTRICITY_HOME">Home Electricity / EWA</option>
                  <option value="GROCERIES">Personal Groceries</option>
                  <option value="FAMILY_EXPENSE">Family / Medical</option>
                  <option value="MISC_PERSONAL">Personal Other</option>
                </>
              )}
            </select>
          </div>

          {/* Amount & Optional VAT in BD */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="sm:col-span-2">
              <label className="block font-black text-[#adb5bd] text-[11px] uppercase tracking-wider mb-1.5">Amount (BD)</label>
              <div className="relative">
                <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[#adb5bd] font-bold font-mono text-lg">
                  BD
                </span>
                <input 
                  type="number" 
                  step="0.001" 
                  min="0.001" 
                  required 
                  value={formData.amount} 
                  onChange={e => setFormData({ ...formData, amount: e.target.value })} 
                  className="w-full text-2xl font-black pl-12 pr-4 py-3 bg-[#161416] border border-[#383336] rounded-xl outline-none focus:border-rose-500 text-rose-400 font-mono placeholder-[#6c757d]" 
                  placeholder="0.000" 
                />
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="block font-black text-[#adb5bd] text-[11px] uppercase tracking-wider">VAT (BD, Opt.)</label>
                <button
                  type="button"
                  onClick={() => {
                    const amt = parseFloat(formData.amount);
                    if (!isNaN(amt) && amt > 0) {
                      setFormData((prev) => ({ ...prev, vatPaid: (amt / 11).toFixed(3) }));
                    }
                  }}
                  className="text-[10px] font-bold text-emerald-400 hover:text-emerald-300 cursor-pointer"
                >
                  10% incl.
                </button>
              </div>
              <input
                type="number"
                step="0.001"
                min="0"
                value={formData.vatPaid}
                onChange={e => setFormData({ ...formData, vatPaid: e.target.value })}
                className="w-full text-lg font-black px-3 py-3.5 bg-[#161416] border border-[#383336] rounded-xl outline-none focus:border-emerald-500 text-emerald-400 font-mono placeholder-[#6c757d]"
                placeholder="0.000"
              />
            </div>
          </div>

          {/* Delivery Bill Photo Capture / Reference */}
          <div className="bg-[#161416] border border-[#2b272a] rounded-xl p-3 space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-black text-[#adb5bd] uppercase tracking-wider">
                {paidVanDriver ? 'Delivery Bill Photo / Ref' : 'Receipt / Bill Photo (Optional)'}
              </span>
              <div className="flex items-center gap-2">
                <input
                  ref={photoInputRef}
                  type="file"
                  accept="image/*"
                  capture="environment"
                  onChange={handlePhotoSelected}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => photoInputRef.current?.click()}
                  className="px-2.5 py-1 rounded-lg bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] text-xs font-bold text-amber-300 flex items-center gap-1.5 cursor-pointer"
                >
                  <Camera size={13} />
                  {billPhotoDataUrl ? 'Retake Photo' : 'Capture / Attach Bill'}
                </button>
                {(billPhotoDataUrl || billPhotoRefText) && (
                  <button
                    type="button"
                    onClick={() => {
                      setBillPhotoDataUrl('');
                      setBillPhotoName('');
                      setBillPhotoRefText('');
                      if (photoInputRef.current) photoInputRef.current.value = '';
                    }}
                    className="p-1.5 rounded-lg bg-rose-500/15 text-rose-300 border border-rose-500/30 cursor-pointer"
                    title="Remove photo"
                  >
                    <Trash2 size={12} />
                  </button>
                )}
              </div>
            </div>

            {billPhotoDataUrl && (
              <div className="flex items-center gap-3 bg-[#0b090a] border border-[#2b272a] rounded-lg p-2">
                <img
                  src={billPhotoDataUrl}
                  alt="Delivery bill preview"
                  className="w-14 h-14 object-cover rounded border border-[#383336] shrink-0"
                />
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-bold text-emerald-300 truncate">{billPhotoName || 'Captured Bill Image'}</div>
                  <div className="text-[10px] text-[#adb5bd] font-mono truncate">Attached for Accountant / VAT proof</div>
                </div>
              </div>
            )}

            <input
              type="text"
              value={billPhotoRefText}
              onChange={(e) => setBillPhotoRefText(e.target.value)}
              className="w-full px-3 py-2 bg-[#0b090a] border border-[#2b272a] text-[#f8f9fa] placeholder-[#6c757d] rounded-lg text-xs font-mono outline-none focus:border-[#f8f9fa]"
              placeholder="Optional invoice/bill ref or photo URL (e.g. INV-ALM-9042)"
            />
          </div>

          {/* Optional Description */}
          <div>
            <label className="block font-black text-[#adb5bd] text-[11px] uppercase tracking-wider mb-1.5">Description / Notes</label>
            <input 
              type="text" 
              value={formData.description} 
              onChange={e => setFormData({ ...formData, description: e.target.value })} 
              className="w-full p-3 bg-[#161416] border border-[#383336] text-[#f8f9fa] placeholder-[#6c757d] rounded-xl text-sm outline-none focus:border-[#f8f9fa]" 
              placeholder="e.g. Almarai fresh milk cash delivery payout" 
            />
          </div>

          {/* Auto-Print Voucher Toggle */}
          <button
            type="button"
            onClick={handleToggleAutoPrint}
            className={`w-full flex items-center justify-between px-3.5 py-2.5 rounded-xl border text-left transition-all cursor-pointer ${
              autoPrint
                ? 'bg-emerald-500/10 border-emerald-500/35 text-emerald-200'
                : 'bg-[#161416] border-[#2b272a] text-[#adb5bd]'
            }`}
          >
            <div className="flex items-center gap-2">
              <PrinterIcon size={15} />
              <span className="text-xs font-black">Auto-Print Elder-Bold 58mm Voucher</span>
            </div>
            <span className={`px-2 py-0.5 rounded text-[10px] font-black font-mono ${autoPrint ? 'bg-emerald-400 text-black' : 'bg-[#221f21] text-[#adb5bd]'}`}>
              {autoPrint ? 'ON' : 'OFF'}
            </span>
          </button>

          {/* Submit Button */}
          <button 
            type="submit" 
            disabled={loading}
            className="w-full h-14 bg-[#dc2626] hover:bg-red-500 text-white font-black text-base rounded-xl active:scale-[0.99] transition-all shadow-lg flex items-center justify-center gap-2 cursor-pointer mt-2 disabled:opacity-50"
          >
            <Banknote size={20} />
            <span>{loading ? 'Recording...' : 'Take Cash from Drawer'}</span>
          </button>
        </form>
        )}
      </div>
    </div>
  );
}
