import { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Clock,
  ShieldAlert,
  ShieldCheck,
  RefreshCw,
  CalendarPlus,
  Banknote,
  MessageCircle,
  CheckCircle2,
  X
} from 'lucide-react';
import { getAdminPin } from '../utils/auth';
import { LAN_SERVER_URL, TAILSCALE_SERVER_URL } from '../utils/apiConfig';

interface KhataDueCollectionsPanelProps {
  apiBase: string;
  onSettleCustomer?: (cust: any) => void;
}

interface DueAccountRow {
  customerId: string;
  name: string;
  phone?: string;
  paydayDay: number;
  isActive: boolean;
  totalDebtBhd: number;
  overdueBhd: number;
  nextDueDate?: string | null;
  graceUntil?: string | null;
  ptpUntil?: string | null;
  activePtpReason?: string | null;
  enforcementLevel: string;
  lifecycleStatus: string;
  trustScore: number;
  mode: 'SHADOW' | 'ENFORCED';
}

interface DueConfig {
  enforcementMode: 'SHADOW' | 'ENFORCED';
  autoSendDueReminders: boolean;
  defaultGraceDays: number;
  softHoldAfterDays: number;
  hardFreezeAfterDays: number;
}

const STATUS_BADGE: Record<string, string> = {
  OPEN_CURRENT: 'bg-slate-100 text-slate-700 border-slate-200',
  DUE_SOON: 'bg-sky-50 text-sky-700 border-sky-200',
  DUE_TODAY: 'bg-amber-50 text-amber-800 border-amber-300',
  GRACE_WINDOW: 'bg-orange-50 text-orange-800 border-orange-300',
  PROMISE_TO_PAY: 'bg-indigo-50 text-indigo-800 border-indigo-300',
  SOFT_HOLD: 'bg-rose-50 text-rose-700 border-rose-300',
  HARD_FROZEN: 'bg-red-100 text-red-900 border-red-400 font-black',
  SETTLED: 'bg-emerald-50 text-emerald-700 border-emerald-200'
};

export function KhataDueCollectionsPanel({ apiBase, onSettleCustomer }: KhataDueCollectionsPanelProps) {
  const [loading, setLoading] = useState(true);
  const [accounts, setAccounts] = useState<DueAccountRow[]>([]);
  const [config, setConfig] = useState<DueConfig>({
    enforcementMode: 'SHADOW',
    autoSendDueReminders: false,
    defaultGraceDays: 3,
    softHoldAfterDays: 4,
    hardFreezeAfterDays: 10
  });
  const [summary, setSummary] = useState<Record<string, number>>({});
  const [filter, setFilter] = useState<string>('ALL');
  const [search, setSearch] = useState('');
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [toast, setToast] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Promise-to-Pay Modal state
  const [ptpTarget, setPtpTarget] = useState<DueAccountRow | null>(null);
  const [ptpDate, setPtpDate] = useState('');
  const [ptpReason, setPtpReason] = useState('SALARY_DELAYED');

  const baseCandidates = useMemo(() => {
    return [
      apiBase,
      TAILSCALE_SERVER_URL,
      LAN_SERVER_URL,
      'http://localhost:3000'
    ].filter((v, i, arr): v is string => Boolean(v) && arr.indexOf(v) === i);
  }, [apiBase]);

  const fetchWithFallback = useCallback(async (path: string, init?: RequestInit) => {
    const pin = getAdminPin();
    const headers = {
      'Content-Type': 'application/json',
      'x-manager-pin': pin,
      ...(init?.headers || {})
    };
    let lastErr: any = null;
    for (const base of baseCandidates) {
      try {
        const res = await fetch(`${base.replace(/\/+$/, '')}${path}`, { ...init, headers });
        if (res.ok) return await res.json();
        const errBody = await res.json().catch(() => null);
        lastErr = new Error(errBody?.error || `HTTP ${res.status}`);
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error('Collections API unreachable');
  }, [baseCandidates]);

  const loadCollections = useCallback(async () => {
    setLoading(true);
    try {
      const data = await fetchWithFallback('/api/khata/due-engine/collections');
      setAccounts(Array.isArray(data.accounts) ? data.accounts : []);
      if (data.config) setConfig(data.config);
      if (data.summary) setSummary(data.summary);
    } catch (err: any) {
      setToast({ type: 'error', text: err?.message || 'Failed to load Khata due collections' });
    } finally {
      setLoading(false);
    }
  }, [fetchWithFallback]);

  useEffect(() => {
    loadCollections();
  }, [loadCollections]);

  const handleToggleMode = async () => {
    const nextMode = config.enforcementMode === 'ENFORCED' ? 'SHADOW' : 'ENFORCED';
    setBusyAction('MODE');
    try {
      const res = await fetchWithFallback('/api/khata/due-engine/config', {
        method: 'POST',
        body: JSON.stringify({ enforcementMode: nextMode })
      });
      if (res.config) setConfig(res.config);
      setToast({
        type: 'success',
        text: nextMode === 'ENFORCED'
          ? 'ENFORCED mode active: Overdue accounts past grace are now blocked from credit checkout.'
          : 'SHADOW mode active: Due dates & risk scores tracked without blocking counter checkouts.'
      });
      await loadCollections();
    } catch (err: any) {
      setToast({ type: 'error', text: err?.message || 'Failed to switch policy mode' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleRunSweep = async () => {
    setBusyAction('SWEEP');
    try {
      const res = await fetchWithFallback('/api/khata/due-engine/sweep', {
        method: 'POST',
        body: JSON.stringify({ sendWhatsApp: false })
      });
      setToast({
        type: 'success',
        text: `Catch-up sweep finished: ${res.evaluatedCustomers || 0} accounts checked, ${res.transitionsUpdated || 0} state transition(s).`
      });
      await loadCollections();
    } catch (err: any) {
      setToast({ type: 'error', text: err?.message || 'Sweep failed' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleGrantPtp = async () => {
    if (!ptpTarget || !ptpDate) return;
    setBusyAction('PTP');
    try {
      await fetchWithFallback('/api/khata/due-engine/promise-to-pay', {
        method: 'POST',
        body: JSON.stringify({
          customerId: ptpTarget.customerId,
          promisedUntil: ptpDate,
          reasonCode: ptpReason
        })
      });
      setToast({ type: 'success', text: `Promise-to-Pay granted for ${ptpTarget.name} until ${ptpDate}.` });
      setPtpTarget(null);
      await loadCollections();
    } catch (err: any) {
      setToast({ type: 'error', text: err?.message || 'Failed to save Promise-to-Pay' });
    } finally {
      setBusyAction(null);
    }
  };

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return accounts.filter((a) => {
      if (filter === 'DUE' && !['DUE_SOON', 'DUE_TODAY'].includes(a.lifecycleStatus)) return false;
      if (filter === 'GRACE' && a.lifecycleStatus !== 'GRACE_WINDOW') return false;
      if (filter === 'PTP' && a.lifecycleStatus !== 'PROMISE_TO_PAY') return false;
      if (filter === 'OVERDUE' && !['SOFT_HOLD', 'HARD_FROZEN'].includes(a.lifecycleStatus)) return false;
      if (q && !a.name?.toLowerCase().includes(q) && !String(a.phone || '').includes(q)) return false;
      return true;
    });
  }, [accounts, filter, search]);

  return (
    <div className="space-y-5">
      {toast && (
        <div className={`p-3.5 rounded-xl border text-xs font-bold flex items-center justify-between ${
          toast.type === 'success' ? 'bg-emerald-50 text-emerald-800 border-emerald-200' : 'bg-rose-50 text-rose-800 border-rose-200'
        }`}>
          <span>{toast.text}</span>
          <button type="button" onClick={() => setToast(null)} className="p-1 opacity-70 hover:opacity-100"><X size={14} /></button>
        </div>
      )}

      {/* Policy Mode Control Banner */}
      <div className="bg-white rounded-2xl border border-slate-200 p-4 flex flex-col md:flex-row justify-between items-start md:items-center gap-4 shadow-xs">
        <div className="flex items-start gap-3">
          {config.enforcementMode === 'ENFORCED' ? (
            <ShieldAlert className="text-rose-600 shrink-0 mt-0.5" size={22} />
          ) : (
            <ShieldCheck className="text-amber-600 shrink-0 mt-0.5" size={22} />
          )}
          <div>
            <div className="flex items-center gap-2">
              <h3 className="font-black text-slate-900 text-sm">
                Khata Due-Date Policy Mode: <span className={config.enforcementMode === 'ENFORCED' ? 'text-rose-600' : 'text-amber-700'}>{config.enforcementMode}</span>
              </h3>
              <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-slate-100 text-slate-600">
                Grace: {config.defaultGraceDays}d • Soft-Hold: {config.softHoldAfterDays}d • Freeze: {config.hardFreezeAfterDays}d
              </span>
            </div>
            <p className="text-xs text-slate-500 mt-0.5">
              {config.enforcementMode === 'ENFORCED'
                ? 'Active enforcement: Overdue accounts past grace are blocked from credit checkout unless Promise-to-Pay or Manager PIN override is granted.'
                : 'Shadow monitoring: Cycles & risk snapshots update on every sale/payment without blocking cashiers.'}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2.5">
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={handleToggleMode}
            className={`px-3.5 py-2 rounded-xl text-xs font-bold border transition-all cursor-pointer disabled:opacity-50 ${
              config.enforcementMode === 'ENFORCED'
                ? 'bg-amber-50 text-amber-800 border-amber-300 hover:bg-amber-100'
                : 'bg-rose-600 text-white border-rose-700 hover:bg-rose-700'
            }`}
          >
            {busyAction === 'MODE' ? 'Saving...' : (config.enforcementMode === 'ENFORCED' ? 'Switch to SHADOW Mode' : 'Enable ENFORCED Blocking')}
          </button>
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={handleRunSweep}
            className="px-3.5 py-2 rounded-xl text-xs font-bold bg-slate-900 text-white hover:bg-slate-800 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            <RefreshCw size={14} className={busyAction === 'SWEEP' ? 'animate-spin' : ''} />
            <span>{busyAction === 'SWEEP' ? 'Sweeping...' : 'Run Catch-Up Sweep'}</span>
          </button>
        </div>
      </div>

      {/* KPI Worklist Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        <button type="button" onClick={() => setFilter('ALL')} className={`text-left p-4 rounded-2xl border bg-white cursor-pointer transition-all ${filter === 'ALL' ? 'ring-2 ring-slate-900' : 'border-slate-200'}`}>
          <p className="text-[11px] font-bold uppercase text-slate-500">Tracked Open Debtors</p>
          <p className="text-xl font-black text-slate-900 mt-1">{summary.totalActiveAccounts ?? accounts.length}</p>
          <p className="text-[11px] text-slate-400 font-mono">BD {(summary.totalReceivablesBhd ?? 0).toFixed(3)}</p>
        </button>
        <button type="button" onClick={() => setFilter('DUE')} className={`text-left p-4 rounded-2xl border bg-white cursor-pointer transition-all ${filter === 'DUE' ? 'ring-2 ring-amber-500' : 'border-slate-200'}`}>
          <p className="text-[11px] font-bold uppercase text-amber-700">Due Soon / Today</p>
          <p className="text-xl font-black text-amber-800 mt-1">{summary.dueSoonCount ?? 0}</p>
          <p className="text-[11px] text-slate-400">Upcoming payday cycle</p>
        </button>
        <button type="button" onClick={() => setFilter('GRACE')} className={`text-left p-4 rounded-2xl border bg-white cursor-pointer transition-all ${filter === 'GRACE' ? 'ring-2 ring-orange-500' : 'border-slate-200'}`}>
          <p className="text-[11px] font-bold uppercase text-orange-700">In Grace Window</p>
          <p className="text-xl font-black text-orange-800 mt-1">{summary.graceCount ?? 0}</p>
          <p className="text-[11px] text-slate-400">Salary clearance delay</p>
        </button>
        <button type="button" onClick={() => setFilter('PTP')} className={`text-left p-4 rounded-2xl border bg-white cursor-pointer transition-all ${filter === 'PTP' ? 'ring-2 ring-indigo-500' : 'border-slate-200'}`}>
          <p className="text-[11px] font-bold uppercase text-indigo-700">Promise-to-Pay (PTP)</p>
          <p className="text-xl font-black text-indigo-800 mt-1">{summary.ptpCount ?? 0}</p>
          <p className="text-[11px] text-slate-400">Active extensions</p>
        </button>
        <button type="button" onClick={() => setFilter('OVERDUE')} className={`text-left p-4 rounded-2xl border bg-white cursor-pointer transition-all ${filter === 'OVERDUE' ? 'ring-2 ring-rose-600' : 'border-slate-200'}`}>
          <p className="text-[11px] font-bold uppercase text-rose-700">Soft Hold / Frozen</p>
          <p className="text-xl font-black text-rose-800 mt-1">{(summary.softHoldCount ?? 0) + (summary.hardFrozenCount ?? 0)}</p>
          <p className="text-[11px] text-rose-500 font-mono">Overdue BD {(summary.overdueAmountBhd ?? 0).toFixed(3)}</p>
        </button>
      </div>

      {/* Filter & Table */}
      <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden shadow-xs">
        <div className="p-3.5 border-b border-slate-100 flex flex-col sm:flex-row justify-between items-stretch sm:items-center gap-3">
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter by customer name or phone..."
            className="px-3.5 py-2 rounded-xl border border-slate-200 text-xs font-medium w-full sm:w-72 focus:outline-none focus:ring-2 focus:ring-slate-900"
          />
          <button
            type="button"
            onClick={loadCollections}
            className="px-3 py-1.5 rounded-lg border border-slate-200 text-xs font-bold text-slate-600 hover:bg-slate-50 flex items-center gap-1.5 cursor-pointer self-end sm:self-auto"
          >
            <RefreshCw size={13} className={loading ? 'animate-spin' : ''} /> Refresh
          </button>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 text-slate-500 uppercase text-[10px] font-bold border-b border-slate-200">
              <tr>
                <th className="px-4 py-3">Customer</th>
                <th className="px-4 py-3">Payday</th>
                <th className="px-4 py-3">Next Due / Grace</th>
                <th className="px-4 py-3 text-right">Total Debt</th>
                <th className="px-4 py-3 text-right">Overdue</th>
                <th className="px-4 py-3">Lifecycle Stage</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-slate-400 font-medium">
                    {loading ? 'Loading collection cycles...' : 'No Khata accounts match this stage filter.'}
                  </td>
                </tr>
              ) : (
                filtered.map((row) => (
                  <tr key={row.customerId} className="hover:bg-slate-50/70">
                    <td className="px-4 py-3">
                      <p className="font-bold text-slate-900">{row.name}</p>
                      <p className="text-[11px] text-slate-400 font-mono">{row.phone || 'No Phone'}</p>
                    </td>
                    <td className="px-4 py-3 font-mono font-bold text-slate-700">{row.paydayDay}th</td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-1 font-mono text-slate-700">
                        <Clock size={12} className="text-slate-400" />
                        <span>{row.nextDueDate || '-'}</span>
                      </div>
                      {row.ptpUntil ? (
                        <p className="text-[10px] text-indigo-700 font-bold">PTP until {row.ptpUntil}</p>
                      ) : row.graceUntil ? (
                        <p className="text-[10px] text-slate-400">Grace: {row.graceUntil}</p>
                      ) : null}
                    </td>
                    <td className="px-4 py-3 text-right font-mono font-bold text-slate-900">
                      BD {row.totalDebtBhd.toFixed(3)}
                    </td>
                    <td className="px-4 py-3 text-right font-mono font-bold text-rose-700">
                      {row.overdueBhd > 0 ? `BD ${row.overdueBhd.toFixed(3)}` : '-'}
                    </td>
                    <td className="px-4 py-3">
                      <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold border ${STATUS_BADGE[row.lifecycleStatus] || STATUS_BADGE.OPEN_CURRENT}`}>
                        {row.lifecycleStatus}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        {onSettleCustomer && (
                          <button
                            type="button"
                            onClick={() => onSettleCustomer({ id: row.customerId, name: row.name, currentBalance: row.totalDebtBhd })}
                            className="px-2.5 py-1 rounded-lg bg-emerald-600 text-white font-bold hover:bg-emerald-700 flex items-center gap-1 cursor-pointer"
                            title="Record Cash or BenefitPay settlement"
                          >
                            <Banknote size={12} /> Settle
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            const fallbackDate = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
                            setPtpTarget(row);
                            setPtpDate(fallbackDate);
                          }}
                          className="px-2.5 py-1 rounded-lg bg-indigo-50 text-indigo-700 border border-indigo-200 font-bold hover:bg-indigo-100 flex items-center gap-1 cursor-pointer"
                          title="Grant Promise-to-Pay grace extension"
                        >
                          <CalendarPlus size={12} /> PTP
                        </button>
                        {row.phone && (
                          <a
                            href={`https://wa.me/${String(row.phone).replace(/\D/g, '').length === 8 ? '973' + String(row.phone).replace(/\D/g, '') : String(row.phone).replace(/\D/g, '')}?text=${encodeURIComponent(`Hello ${row.name}, Askar Supermarket reminder: Balance BD ${row.totalDebtBhd.toFixed(3)} due ${row.nextDueDate || ''}. BenefitPay Fawri+: +973 33843855 (layali sbi).`)}`}
                            target="_blank"
                            rel="noreferrer"
                            className="p-1.5 rounded-lg bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-emerald-100"
                            title="Open WhatsApp reminder"
                          >
                            <MessageCircle size={12} />
                          </a>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Grant Promise-to-Pay Modal */}
      {ptpTarget && (
        <div className="fixed inset-0 bg-black/50 backdrop-blur-xs z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-xl w-full max-w-md p-5 space-y-4">
            <div className="flex justify-between items-center">
              <h4 className="font-black text-slate-900 text-sm">Grant Promise-to-Pay (PTP)</h4>
              <button type="button" onClick={() => setPtpTarget(null)} className="text-slate-400 hover:text-slate-700"><X size={16} /></button>
            </div>
            <div className="text-xs text-slate-600 space-y-1">
              <p>Customer: <strong className="text-slate-900">{ptpTarget.name}</strong></p>
              <p>Outstanding Balance: <strong className="font-mono text-slate-900">BD {ptpTarget.totalDebtBhd.toFixed(3)}</strong></p>
            </div>
            <div className="space-y-3">
              <div>
                <label className="block text-[11px] font-bold text-slate-600 mb-1">Promised Settlement Date</label>
                <input
                  type="date"
                  value={ptpDate}
                  onChange={(e) => setPtpDate(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-300 text-xs font-mono"
                />
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-600 mb-1">Extension Reason</label>
                <select
                  value={ptpReason}
                  onChange={(e) => setPtpReason(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-300 text-xs"
                >
                  <option value="SALARY_DELAYED">Company / Salary Delayed</option>
                  <option value="BANK_HOLIDAY">Bank / BenefitPay Holiday</option>
                  <option value="MEDICAL_EMERGENCY">Medical / Personal Emergency</option>
                  <option value="MANAGER_APPROVED">Owner / Manager Exception</option>
                </select>
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setPtpTarget(null)} className="px-4 py-2 rounded-xl border border-slate-200 text-xs font-bold text-slate-600 cursor-pointer">
                Cancel
              </button>
              <button
                type="button"
                disabled={busyAction === 'PTP' || !ptpDate}
                onClick={handleGrantPtp}
                className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <CheckCircle2 size={14} /> {busyAction === 'PTP' ? 'Saving...' : 'Confirm PTP Extension'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
