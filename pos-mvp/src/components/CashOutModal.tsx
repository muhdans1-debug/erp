import { useState, useRef } from 'react';
import { MinusCircle, X, Banknote, ShieldAlert, CheckCircle2, Camera, Truck, Trash2 } from 'lucide-react';
import { kickCashDrawer } from '../services/cashDrawerService';
import { getResilientApiCandidates, DEFAULT_EDGE_API_URL } from '../utils/apiConfig';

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

        setFeedback({ type: 'success', message: `Expense of BD ${numAmount.toFixed(3)} recorded! Cash drawer balance adjusted.` });
        if (onExpenseRecorded) onExpenseRecorded();
        setTimeout(() => {
          onClose();
        }, 800);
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
          <button 
            onClick={onClose} 
            className="w-9 h-9 rounded-xl bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] text-[#adb5bd] hover:text-white flex items-center justify-center transition-colors cursor-pointer"
          >
            <X size={18}/>
          </button>
        </div>

        {feedback && (
          <div className={`p-3 text-xs font-bold flex items-center gap-2 border-b ${feedback.type === 'success' ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300' : 'bg-rose-500/15 border-rose-500/35 text-rose-300'}`}>
            {feedback.type === 'success' ? <CheckCircle2 size={16} /> : <ShieldAlert size={16} />}
            <span>{feedback.message}</span>
          </div>
        )}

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
      </div>
    </div>
  );
}
