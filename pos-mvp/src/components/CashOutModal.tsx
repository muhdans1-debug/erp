import { useState } from 'react';
import { MinusCircle, X, Banknote, ShieldAlert, CheckCircle2 } from 'lucide-react';
import { kickCashDrawer } from '../services/cashDrawerService';
import { getResilientApiCandidates, DEFAULT_EDGE_API_URL } from '../utils/apiConfig';

interface CashOutModalProps {
  onClose: () => void;
  apiBase?: string;
  onExpenseRecorded?: () => void;
  cashierName?: string;
}

export default function CashOutModal({ onClose, apiBase: propApiBase, onExpenseRecorded, cashierName }: CashOutModalProps) {
  const activeCashier = cashierName || (typeof window !== 'undefined' ? localStorage.getItem('active_cashier_name') || 'Cashier' : 'Cashier');
  
  const [formData, setFormData] = useState({
    type: 'BUSINESS' as 'BUSINESS' | 'PERSONAL',
    category: 'RENT',
    amount: '',
    description: '',
    recordedBy: activeCashier
  });

  const [loading, setLoading] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'error' | 'success'; message: string } | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const numAmount = parseFloat(formData.amount);
    if (isNaN(numAmount) || numAmount <= 0) {
      setFeedback({ type: 'error', message: 'Please enter a valid amount greater than 0.' });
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

      const payload = {
        ...formData,
        amount: numAmount,
      };

      // Resilient Multi-Candidate Failover (Localhost -> Store LAN -> Cloudflare Edge)
      const rawCandidates = getResilientApiCandidates();
      const primaryCandidate = (propApiBase && !propApiBase.includes('askar-khata-pwa.vercel.app')) ? propApiBase : rawCandidates[0];
      const candidates = [
        primaryCandidate,
        ...rawCandidates,
        'http://localhost:3000',
        'http://192.168.8.7:3000',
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
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-xs p-4 animate-in fade-in">
      <div className="bg-[#0b090a] rounded-2xl shadow-2xl w-full max-w-lg overflow-hidden border border-[#2b272a] text-[#f8f9fa] flex flex-col">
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

        <form onSubmit={handleSubmit} className="p-5 space-y-4">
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
                onClick={() => setFormData({ ...formData, type: 'PERSONAL', category: 'OWNER_DRAW' })} 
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

          {/* Amount in BD */}
          <div>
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
