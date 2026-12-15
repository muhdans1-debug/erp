import { useState, useEffect, useMemo } from 'react';
import { Activity, RefreshCw, Calendar, TrendingDown, TrendingUp, AlertCircle, ArrowLeft, ShieldCheck, Printer, Image as ImageIcon, X, Search, Download, CheckCircle2 } from 'lucide-react';
import { TableSkeleton, KpiCardSkeleton } from '../components/Skeleton';
import FinancialReportWidget from '../components/FinancialReportWidget';
import { getManagerPin } from '../utils/authUtils';
import { getApiBaseUrl, getResilientApiCandidates, DEFAULT_EDGE_API_URL } from '../utils/apiConfig';

interface FinancialDashboardProps {
  apiBase?: string;
  fromOwnerHub?: boolean;
  onBackToPos?: () => void;
}

type OutflowTab = 'ALL' | 'SUPPLIERS' | 'OPERATING' | 'SALARIES' | 'PERSONAL';

const SUPPLIER_CATEGORIES = new Set(['SUPPLIER', 'PACKAGING']);
const SALARY_CATEGORIES = new Set(['SALARY']);

export default function FinancialDashboard({ apiBase: propApiBase, fromOwnerHub = false, onBackToPos }: FinancialDashboardProps) {
  const apiBase = (propApiBase && propApiBase !== 'http://localhost:3000') ? propApiBase : getApiBaseUrl();
  
  const [financials, setFinancials] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [period, setPeriod] = useState<'month' | 'day' | 'year' | 'all'>('month');
  const [searchQuery, setSearchQuery] = useState('');
  const [outflowTab, setOutflowTab] = useState<OutflowTab>('ALL');

  // Bahrain NBR Quarterly VAT Return State
  const [vatReturn, setVatReturn] = useState<any>(null);
  const [loadingVat, setLoadingVat] = useState(false);
  const [previewExpense, setPreviewExpense] = useState<{ exp: any; photoSrc: string } | null>(null);
  const [approvingId, setApprovingId] = useState<string | null>(null);
  const [billActionNote, setBillActionNote] = useState<string | null>(null);

  useEffect(() => {
    if (!previewExpense) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPreviewExpense(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [previewExpense]);

  const fetchVatReturn = (startDate?: string, endDate?: string) => {
    setLoadingVat(true);
    const query = (startDate && endDate) ? `?startDate=${encodeURIComponent(startDate)}&endDate=${encodeURIComponent(endDate)}` : '';
    fetch(`${apiBase}/api/reports/vat-return${query}`, {
      headers: { 'x-manager-pin': getManagerPin() }
    })
      .then((res) => res.json())
      .then((data) => {
        if (data.success) {
          setVatReturn(data);
        }
      })
      .catch((err) => console.error("VAT return fetch error:", err))
      .finally(() => setLoadingVat(false));
  };

  const fetchFinancials = async () => {
    setLoading(true);
    setError(null);
    const pin = getManagerPin();
    try {
      const res = await fetch(`${apiBase}/api/reports/pnl?period=${period}`, {
        headers: { 'x-manager-pin': pin }
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success && data.data) {
        setFinancials(data.data);
      } else {
        // Fallback to /api/expenses so Bill Photo Inspection works even on Plan 2 stores
        const expRes = await fetch(`${apiBase}/api/expenses?limit=150`, {
          headers: { 'x-manager-pin': pin }
        });
        const expData = await expRes.json().catch(() => ({}));
        if (expRes.ok && Array.isArray(expData.expenses)) {
          const rows = expData.expenses;
          const biz = rows.filter((r: any) => r.type !== 'PERSONAL').reduce((s: number, r: any) => s + Number(r.amount || 0), 0);
          const pers = rows.filter((r: any) => r.type === 'PERSONAL').reduce((s: number, r: any) => s + Number(r.amount || 0), 0);
          setFinancials({
            totalRevenue: 0,
            totalCogs: 0,
            grossProfit: 0,
            businessExpenses: biz,
            operatingProfit: -biz,
            personalWithdrawals: pers,
            netRetainedCash: -(biz + pers),
            expensesCount: rows.length,
            recentExpenses: rows,
            expensesOnlyFallback: true,
          });
        } else {
          setError(data.error || 'Failed to load financial statement');
        }
      }
    } catch (err) {
      console.error(err);
      setError('Failed to connect to back-office / edge server. Please check network connectivity.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void fetchFinancials();
    fetchVatReturn();
  }, [apiBase, period]);

  const filteredOutflows = useMemo(() => {
    const list: any[] = Array.isArray(financials?.recentExpenses) ? financials.recentExpenses : [];
    const q = searchQuery.trim().toLowerCase();
    return list.filter((exp) => {
      const cat = String(exp.category || '').toUpperCase();
      const isPersonal = exp.type === 'PERSONAL';
      if (outflowTab === 'PERSONAL' && !isPersonal) return false;
      if (outflowTab === 'SUPPLIERS' && (isPersonal || !SUPPLIER_CATEGORIES.has(cat))) return false;
      if (outflowTab === 'SALARIES' && (isPersonal || !SALARY_CATEGORIES.has(cat))) return false;
      if (outflowTab === 'OPERATING' && (isPersonal || SUPPLIER_CATEGORIES.has(cat) || SALARY_CATEGORIES.has(cat))) return false;

      if (!q) return true;
      const hay = `${exp.category || ''} ${exp.type || ''} ${exp.description || ''} ${exp.billImageRef || ''} ${exp.recordedBy || ''} ${Number(exp.amount || 0).toFixed(3)}`.toLowerCase();
      return hay.includes(q);
    });
  }, [financials, searchQuery, outflowTab]);

  const handleDownloadReceiptPhoto = (exp: any, photoSrc: string) => {
    try {
      const a = document.createElement('a');
      a.href = photoSrc;
      const safeCat = String(exp.category || 'bill').toLowerCase().replace(/[^a-z0-9_-]/g, '_');
      const safeRef = String(exp.billImageRef && !String(exp.billImageRef).startsWith('data:') ? exp.billImageRef : exp.id || Date.now())
        .replace(/[^a-zA-Z0-9._-]/g, '_');
      a.download = `bill_${safeCat}_${safeRef}.jpg`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    } catch {
      window.open(photoSrc, '_blank');
    }
  };

  const handleApproveBill = async (exp: any) => {
    if (!exp?.id || approvingId) return;
    setApprovingId(String(exp.id));
    setBillActionNote(null);

    const candidates = [apiBase, ...getResilientApiCandidates(), DEFAULT_EDGE_API_URL]
      .map((u) => (u ? String(u).replace(/\/+$/, '') : ''))
      .filter((v, i, a) => Boolean(v) && a.indexOf(v) === i);

    const pin = getManagerPin();
    let updatedExpense: any = null;
    for (const base of candidates) {
      try {
        const res = await fetch(`${base}/api/expenses/${encodeURIComponent(String(exp.id))}/approve`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-pos-client': 'store-pos',
            'x-manager-pin': pin
          },
          body: JSON.stringify({ approvedBy: 'Owner' }),
          signal: AbortSignal.timeout(3500)
        });
        if (res.ok) {
          const data = await res.json().catch(() => ({}));
          if (data.success) {
            updatedExpense = data.expense || { id: exp.id, approvedBy: 'Owner', approvedAt: new Date().toISOString() };
            break;
          }
        }
      } catch { }
    }

    if (updatedExpense) {
      setFinancials((prev: any) => {
        if (!prev?.recentExpenses) return prev;
        return {
          ...prev,
          recentExpenses: prev.recentExpenses.map((row: any) =>
            row.id === exp.id ? { ...row, approvedBy: updatedExpense.approvedBy || 'Owner', approvedAt: updatedExpense.approvedAt || new Date().toISOString() } : row
          )
        };
      });
      setPreviewExpense((prev) =>
        prev && prev.exp.id === exp.id
          ? { ...prev, exp: { ...prev.exp, approvedBy: updatedExpense.approvedBy || 'Owner', approvedAt: updatedExpense.approvedAt || new Date().toISOString() } }
          : prev
      );
      setBillActionNote(`Bill approved (BD ${Number(exp.amount || 0).toFixed(3)})`);
    } else {
      setBillActionNote('Could not reach server to save approval.');
    }
    setApprovingId(null);
  };

  return (
    <div className="space-y-6 animate-in fade-in duration-500 max-w-7xl mx-auto p-4 sm:p-6 text-slate-800">
      
      {/* Top Breadcrumb + Search + Date Period Bar */}
      <div className="flex flex-col lg:flex-row justify-between items-stretch lg:items-center gap-3 bg-white p-4 sm:p-5 rounded-2xl border border-slate-200 shadow-sm">
        <div className="flex items-center gap-3 min-w-0">
          {onBackToPos && (
            <button
              onClick={onBackToPos}
              className="px-3.5 py-2 rounded-xl border border-slate-300 text-slate-800 font-bold hover:bg-slate-100 transition-colors text-xs sm:text-sm flex items-center gap-1.5 cursor-pointer shrink-0"
            >
              <ArrowLeft size={16} />
              <span>{fromOwnerHub ? 'Back to Owner Hub' : 'Back'}</span>
            </button>
          )}
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs font-bold text-slate-400">
                {fromOwnerHub ? 'Askar POS Owner Hub /' : 'Finance /'}
              </span>
              <h1 className="text-lg sm:text-2xl font-black text-slate-900 tracking-tight truncate">
                P&amp;L &amp; Bill Photos
              </h1>
              <span className="text-[11px] font-bold px-2 py-0.5 bg-emerald-100 text-emerald-800 rounded-full">
                Live Audited
              </span>
            </div>
          </div>
        </div>

        {/* Search + Period Selector */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1 sm:flex-initial min-w-[200px]">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search transactions..."
              className="w-full pl-8 pr-3 py-1.5 rounded-xl border border-slate-200 bg-slate-50 focus:bg-white text-xs font-medium text-slate-800 outline-none focus:border-emerald-500"
            />
          </div>

          <div className="flex p-1 bg-slate-100 rounded-xl border border-slate-200">
            {(['day', 'month', 'year', 'all'] as const).map(p => {
              const active = period === p;
              const label = p === 'day' ? 'Today' : p === 'month' ? 'This Month' : p === 'year' ? 'This Year' : 'All Time';
              return (
                <button
                  key={p}
                  onClick={() => setPeriod(p)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                    active ? 'bg-white shadow-xs text-slate-900' : 'text-slate-500 hover:text-slate-800'
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </div>

          <button
            onClick={fetchFinancials}
            disabled={loading}
            className="p-2 bg-white border border-slate-300 rounded-xl text-slate-600 hover:bg-slate-50 transition-colors cursor-pointer"
            title="Refresh Financials"
          >
            <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      {/* Date-Range Command Center Widget (Full-Day Boundary 23:59:59 & NBR VAT Filing) */}
      <FinancialReportWidget
        apiBase={apiBase}
        onRangeChange={(start, end) => fetchVatReturn(start, end)}
      />

      {loading && !financials ? (
        <div className="space-y-6">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            <KpiCardSkeleton />
            <KpiCardSkeleton />
            <KpiCardSkeleton />
          </div>
          <div className="bg-white p-6 rounded-2xl border border-slate-200">
            <TableSkeleton rows={6} columns={3} />
          </div>
        </div>
      ) : error && !financials ? (
        <div className="p-8 text-center bg-red-50 text-red-700 rounded-2xl border border-red-200">
          <AlertCircle size={36} className="mx-auto mb-2 text-red-500" />
          <p className="font-bold">{error}</p>
        </div>
      ) : financials ? (
        <>
          {/* Primary KPI Cards */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            <div className="bg-white p-6 rounded-2xl border border-slate-200 shadow-xs border-l-4 border-l-blue-500 hover:shadow-md transition-shadow">
              <div className="flex justify-between items-start">
                <div>
                  <p className="text-slate-500 font-bold uppercase text-xs tracking-wider mb-1">Total Revenue (Sales)</p>
                  <h2 className="text-3xl font-black text-slate-900 font-mono">BD {financials.totalRevenue.toFixed(3)}</h2>
                </div>
                <div className="p-3 bg-blue-50 text-blue-600 rounded-xl">
                  <TrendingUp size={24} />
                </div>
              </div>
              <p className="text-xs text-slate-400 mt-3">Gross revenue collected from register transactions</p>
            </div>

            <div className="bg-white p-6 rounded-2xl border border-slate-200 shadow-xs border-l-4 border-l-emerald-500 hover:shadow-md transition-shadow">
              <div className="flex justify-between items-start">
                <div>
                  <p className="text-slate-500 font-bold uppercase text-xs tracking-wider mb-1">Gross Profit (After Stock Costs)</p>
                  <h2 className="text-3xl font-black text-emerald-600 font-mono">BD {financials.grossProfit.toFixed(3)}</h2>
                </div>
                <div className="p-3 bg-emerald-50 text-emerald-600 rounded-xl">
                  <Activity size={24} />
                </div>
              </div>
              <p className="text-xs text-slate-400 mt-3">
                Margin: {financials.totalRevenue > 0 ? `${((financials.grossProfit / financials.totalRevenue) * 100).toFixed(1)}%` : '0%'}
              </p>
            </div>

            <div className="bg-slate-900 p-6 rounded-2xl border border-slate-800 shadow-xs text-white hover:shadow-md transition-shadow">
              <div className="flex justify-between items-start">
                <div>
                  <p className="text-slate-400 font-bold uppercase text-xs tracking-wider mb-1">Net Retained Cash</p>
                  <h2 className={`text-3xl font-black font-mono ${financials.netRetainedCash >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                    BD {financials.netRetainedCash.toFixed(3)}
                  </h2>
                </div>
                <div className="p-3 bg-slate-800 text-emerald-400 rounded-xl">
                  {financials.netRetainedCash >= 0 ? <TrendingUp size={24} /> : <TrendingDown size={24} />}
                </div>
              </div>
              <p className="text-xs text-slate-400 mt-3">Actual cash added to store balance after all bills and draws</p>
            </div>
          </div>

          {/* Detailed P&L Statement Grid */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            
            {/* The Main P&L Statement Sheet */}
            <div className="lg:col-span-2 bg-white rounded-2xl shadow-xs border border-slate-200 overflow-hidden">
              <div className="p-6 border-b border-slate-100 bg-slate-50 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Activity className="text-slate-600" size={20} />
                  <h3 className="text-lg font-bold text-slate-900">Profit & Loss General Ledger</h3>
                </div>
                <span className="text-xs font-bold text-slate-500 uppercase tracking-wider">
                  Period: {period}
                </span>
              </div>
              
              <div className="p-6 space-y-4 font-mono text-base sm:text-lg">
                
                {/* 1. Revenue */}
                <div className="flex justify-between items-center text-slate-800 pb-2">
                  <span className="font-sans font-medium text-sm sm:text-base">Total Sales Revenue</span>
                  <span className="font-bold">BD {financials.totalRevenue.toFixed(3)}</span>
                </div>

                {/* 2. COGS */}
                <div className="flex justify-between items-center text-red-500 border-b border-slate-100 pb-4">
                  <span className="font-sans font-medium text-sm sm:text-base">Less: Cost of Goods Sold (Stock COGS)</span>
                  <span className="font-bold">- BD {financials.totalCogs.toFixed(3)}</span>
                </div>
                
                {/* 3. Gross Profit */}
                <div className="flex justify-between items-center font-bold text-slate-900 pt-1 pb-2">
                  <span className="font-sans text-sm sm:text-base">Gross Profit</span>
                  <span className="text-emerald-700">BD {financials.grossProfit.toFixed(3)}</span>
                </div>

                {/* 4. Operating Expenses */}
                <div className="flex justify-between items-center text-red-600 border-b border-slate-100 pb-4 pt-2">
                  <div>
                    <span className="font-sans font-medium text-sm sm:text-base block">Less: Business Operating Expenses</span>
                    <span className="text-xs font-sans text-slate-400">Rent, EWA Electricity, Salaries, Maintenance</span>
                  </div>
                  <span className="font-bold">- BD {financials.businessExpenses.toFixed(3)}</span>
                </div>

                {/* 5. Business Operating Profit */}
                <div className="flex justify-between items-center font-bold pt-2 pb-2">
                  <div>
                    <span className="font-sans text-sm sm:text-base text-slate-900 block">Business Operating Profit</span>
                    <span className="text-xs font-sans text-slate-400">Pure operational profit before owner withdraws cash</span>
                  </div>
                  <span className={`text-xl ${financials.operatingProfit >= 0 ? 'text-emerald-600' : 'text-red-600'}`}>
                    BD {financials.operatingProfit.toFixed(3)}
                  </span>
                </div>

                {/* 6. Personal Withdrawals */}
                <div className="flex justify-between items-center text-amber-600 border-b border-slate-100 pb-4 pt-2">
                  <div>
                    <span className="font-sans font-medium text-sm sm:text-base block">Less: Owner Personal Withdrawals</span>
                    <span className="text-xs font-sans text-slate-400">Owner Draw, Home Bills, Personal Groceries</span>
                  </div>
                  <span className="font-bold">- BD {financials.personalWithdrawals.toFixed(3)}</span>
                </div>

                {/* 7. Final Net Cash Retained */}
                <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center font-black text-xl sm:text-2xl text-slate-900 bg-slate-50 p-5 rounded-xl border border-slate-200 mt-4 gap-2">
                  <div>
                    <span className="font-sans text-base sm:text-lg block">Final Net Cash Added to Business</span>
                    <span className="text-xs font-sans font-medium text-slate-500">Net retained after operational and personal draws</span>
                  </div>
                  <span className={financials.netRetainedCash >= 0 ? 'text-emerald-600' : 'text-red-600'}>
                    BD {financials.netRetainedCash.toFixed(3)}
                  </span>
                </div>

              </div>
            </div>

            {/* Recent Expenses List Sidebar (With Reference Outflow Tabs + Bill Photos) */}
            <div className="bg-white rounded-2xl shadow-xs border border-slate-200 overflow-hidden flex flex-col">
              <div className="p-4 border-b border-slate-100 bg-slate-50 space-y-2.5">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Calendar size={18} className="text-slate-500" />
                    <h3 className="font-bold text-slate-900 text-sm">Recent Cash Outflows</h3>
                  </div>
                  <span className="text-xs font-bold text-slate-400">
                    {filteredOutflows.length} of {financials.expensesCount ?? 0} Shown
                  </span>
                </div>

                <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-hide pb-0.5">
                  {([
                    { id: 'ALL', label: 'All Outflows' },
                    { id: 'SUPPLIERS', label: 'Suppliers' },
                    { id: 'OPERATING', label: 'Operating Expenses' },
                    { id: 'SALARIES', label: 'Salaries' },
                    { id: 'PERSONAL', label: 'Owner Draws' },
                  ] as const).map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setOutflowTab(tab.id)}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-bold whitespace-nowrap cursor-pointer border transition-colors ${
                        outflowTab === tab.id
                          ? 'bg-slate-900 text-white border-slate-900'
                          : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-100'
                      }`}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="p-4 divide-y divide-slate-100 overflow-y-auto max-h-[500px] flex-1">
                {filteredOutflows.length > 0 ? (
                  filteredOutflows.map((exp: any) => {
                    const photoSrc =
                      [exp.receiptPhotoUrl, exp.billImageRef].find(
                        (v) => typeof v === 'string' && /^(data:image\/|https?:\/\/|\/)/i.test(v.trim())
                      )?.trim() || null;
                    const textRef =
                      typeof exp.billImageRef === 'string' && exp.billImageRef.trim() && exp.billImageRef.trim() !== photoSrc
                        ? exp.billImageRef.trim()
                        : null;
                    const isApproved = Boolean(exp.approvedAt);

                    return (
                      <div key={exp.id} className="py-3 first:pt-0 last:pb-0 flex items-start justify-between gap-3">
                        <div className="flex items-start gap-2.5 min-w-0 flex-1">
                          {photoSrc && (
                            <button
                              type="button"
                              onClick={() => {
                                setBillActionNote(null);
                                setPreviewExpense({ exp, photoSrc });
                              }}
                              className="w-11 h-11 rounded-lg overflow-hidden border border-slate-200 hover:border-emerald-500 shrink-0 bg-slate-100 cursor-pointer transition-all"
                              title="Inspect delivery bill photo"
                            >
                              <img src={photoSrc} alt={`${exp.category} bill`} className="w-full h-full object-cover" />
                            </button>
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className={`text-[10px] font-black px-1.5 py-0.5 rounded ${
                                exp.type === 'BUSINESS' ? 'bg-red-100 text-red-700' : 'bg-amber-100 text-amber-700'
                              }`}>
                                {exp.type}
                              </span>
                              <span className="font-bold text-xs text-slate-800">{exp.category}</span>
                              {isApproved && (
                                <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-700 inline-flex items-center gap-0.5">
                                  <CheckCircle2 size={10} /> Approved
                                </span>
                              )}
                            </div>
                            {exp.description && (
                              <p className="text-xs text-slate-500 mt-1 line-clamp-1">{exp.description}</p>
                            )}
                            <div className="flex items-center gap-2 flex-wrap mt-0.5">
                              <span className="text-[10px] text-slate-400 font-mono">
                                {new Date(exp.createdAt).toLocaleDateString()} {new Date(exp.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                              </span>
                              {textRef && (
                                <span className="text-[10px] text-slate-500 font-mono bg-slate-100 px-1.5 py-0.5 rounded">
                                  Ref: {textRef}
                                </span>
                              )}
                              {photoSrc && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setBillActionNote(null);
                                    setPreviewExpense({ exp, photoSrc });
                                  }}
                                  className="text-[10px] font-bold text-emerald-700 hover:text-emerald-800 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 px-1.5 py-0.5 rounded inline-flex items-center gap-1 cursor-pointer"
                                >
                                  <ImageIcon size={10} />
                                  <span>View Bill Photo</span>
                                </button>
                              )}
                            </div>
                          </div>
                        </div>

                        <div className="text-right shrink-0">
                          <span className="font-black text-sm font-mono text-red-600">
                            - BD {Number(exp.amount).toFixed(3)}
                          </span>
                        </div>
                      </div>
                    );
                  })
                ) : (
                  <div className="py-12 text-center text-xs text-slate-400 font-semibold">
                    No matching expenses or draws in this filter.
                  </div>
                )}
              </div>
            </div>

          </div>

          {/* BAHRAIN NBR QUARTERLY VAT RETURN AUDIT CARD */}
          <div className="bg-white rounded-2xl shadow-xs border border-slate-200 overflow-hidden mt-6">
            <div className="p-6 border-b border-slate-100 bg-linear-to-r from-emerald-950 to-slate-900 text-white flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div>
                <div className="flex items-center gap-2">
                  <ShieldCheck className="text-emerald-400" size={24} />
                  <h3 className="text-xl font-black tracking-tight text-white">Bahrain NBR Quarterly VAT Return</h3>
                  <span className="text-[10px] font-black px-2 py-0.5 bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 rounded-full">
                    NBR VAT Act Compliant
                  </span>
                </div>
                <p className="text-xs text-slate-300 mt-1">
                  National Bureau for Revenue (NBR) Audit Schedule • VAT Reg No: <strong className="text-emerald-400 font-mono">200012345678901</strong>
                </p>
              </div>

              <div className="flex items-center gap-2">
                <button
                  onClick={() => fetchVatReturn()}
                  disabled={loadingVat}
                  className="px-3 py-1.5 bg-white/10 hover:bg-white/20 text-white rounded-lg text-xs font-bold transition-colors flex items-center gap-1.5 cursor-pointer"
                >
                  <RefreshCw size={14} className={loadingVat ? 'animate-spin' : ''} /> Recalculate VAT
                </button>
                <button
                  onClick={() => window.print()}
                  className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg text-xs font-bold transition-colors flex items-center gap-1.5 cursor-pointer shadow-xs"
                >
                  <Printer size={14} /> Print for Auditor
                </button>
              </div>
            </div>

            {vatReturn ? (
              <div className="p-6">
                {/* 3 Metric Cards: Output VAT vs Input VAT vs Net VAT Due */}
                <div className="grid grid-cols-1 md:grid-cols-3 gap-6 mb-6">
                  
                  <div className="p-5 bg-blue-50/60 rounded-xl border border-blue-200/80">
                    <div className="flex justify-between items-start">
                      <div>
                        <span className="text-xs font-black uppercase text-blue-900 tracking-wider">1. Output VAT Collected</span>
                        <div className="text-2xl font-black text-blue-700 font-mono mt-1">
                          BD {Number(vatReturn.outputVatCollected || 0).toFixed(3)}
                        </div>
                      </div>
                      <span className="text-xs font-bold bg-blue-200/60 text-blue-900 px-2 py-0.5 rounded-full">
                        From Customers
                      </span>
                    </div>
                    <p className="text-xs text-blue-800/80 mt-2">
                      Extracted from 10% standard rated sales. Zero-rated basic foods are taxed at 0%.
                    </p>
                  </div>

                  <div className="p-5 bg-amber-50/60 rounded-xl border border-amber-200/80">
                    <div className="flex justify-between items-start">
                      <div>
                        <span className="text-xs font-black uppercase text-amber-900 tracking-wider">2. Input VAT Deductible</span>
                        <div className="text-2xl font-black text-amber-700 font-mono mt-1">
                          - BD {Number(vatReturn.inputVatPaid || 0).toFixed(3)}
                        </div>
                      </div>
                      <span className="text-xs font-bold bg-amber-200/60 text-amber-900 px-2 py-0.5 rounded-full">
                        Paid to Suppliers
                      </span>
                    </div>
                    <p className="text-xs text-amber-800/80 mt-2">
                      Tax paid on business expenses, utility bills, and supplier stock purchases.
                    </p>
                  </div>

                  <div className={`p-5 rounded-xl border ${
                    vatReturn.netVatDueToNBR >= 0 
                      ? 'bg-emerald-50/80 border-emerald-300' 
                      : 'bg-purple-50/80 border-purple-300'
                  }`}>
                    <div className="flex justify-between items-start">
                      <div>
                        <span className="text-xs font-black uppercase text-emerald-950 tracking-wider">
                          3. Net Payable to NBR
                        </span>
                        <div className={`text-2xl font-black font-mono mt-1 ${
                          vatReturn.netVatDueToNBR >= 0 ? 'text-emerald-700' : 'text-purple-700'
                        }`}>
                          BD {Number(vatReturn.netVatDueToNBR || 0).toFixed(3)}
                        </div>
                      </div>
                      <span className={`text-xs font-bold px-2 py-0.5 rounded-full ${
                        vatReturn.netVatDueToNBR >= 0 ? 'bg-emerald-200 text-emerald-900' : 'bg-purple-200 text-purple-900'
                      }`}>
                        {vatReturn.netVatDueToNBR >= 0 ? 'Net Tax Due' : 'Refund Claimable'}
                      </span>
                    </div>
                    <p className="text-xs text-emerald-900 mt-2 font-medium">
                      {vatReturn.netVatDueToNBR >= 0 
                        ? 'Amount store owner must wire to Bahrain NBR quarterly.' 
                        : 'Credit forward available from Bahrain NBR.'}
                    </p>
                  </div>

                </div>

                {/* Audit Schedule Table */}
                <div className="border border-slate-200 rounded-xl overflow-hidden font-mono text-xs">
                  <div className="bg-slate-50 px-4 py-2.5 font-sans font-bold text-slate-700 border-b border-slate-200 flex justify-between">
                    <span>Tax Category Breakdown</span>
                    <span>Quarter Period Audit</span>
                  </div>
                  <div className="divide-y divide-slate-100">
                    <div className="px-4 py-3 flex justify-between items-center">
                      <span className="font-sans text-slate-600">Standard Rated Sales (10% VAT Items - Cosmetics, Electronics, Confectionery)</span>
                      <span className="font-bold text-slate-900">BD {Number(vatReturn.standardRatedSales || 0).toFixed(3)}</span>
                    </div>
                    <div className="px-4 py-3 flex justify-between items-center">
                      <span className="font-sans text-slate-600">Zero-Rated Basic Food Sales (0% VAT - Fresh Milk, Bread, Fresh Meat, Produce)</span>
                      <span className="font-bold text-emerald-600">BD {Number(vatReturn.zeroRatedSales || 0).toFixed(3)} (0% Rate)</span>
                    </div>
                    <div className="px-4 py-3 flex justify-between items-center bg-slate-50/50">
                      <span className="font-sans font-bold text-slate-800">Total Taxable Turnover</span>
                      <span className="font-black text-slate-900 text-sm">BD {Number(vatReturn.totalTaxableSales || 0).toFixed(3)}</span>
                    </div>
                  </div>
                </div>

              </div>
            ) : (
              <div className="p-8 text-center text-xs text-slate-400">
                Loading NBR VAT return calculation...
              </div>
            )}
          </div>
        </>
      ) : null}

      {previewExpense && (
        <div
          className="fixed inset-0 z-50 bg-black/85 flex items-center justify-center p-4"
          onClick={() => setPreviewExpense(null)}
        >
          <div
            className="bg-[#161416] text-[#f8f9fa] rounded-2xl shadow-2xl border border-[#2b272a] max-w-2xl w-full overflow-hidden flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Dark Modal Header */}
            <div className="px-5 py-3.5 bg-[#161416] border-b border-[#2b272a] flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-[11px] font-black px-2.5 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/35 font-mono">
                    {previewExpense.exp.category} - BD {Number(previewExpense.exp.amount || 0).toFixed(3)}
                    {Number(previewExpense.exp.vatPaid || 0) > 0 ? ` (VAT BD ${Number(previewExpense.exp.vatPaid).toFixed(3)})` : ''}
                  </span>
                  {previewExpense.exp.approvedAt && (
                    <span className="text-[11px] font-bold text-emerald-400 inline-flex items-center gap-1">
                      <CheckCircle2 size={12} /> Approved
                    </span>
                  )}
                </div>
                <h4 className="text-sm font-black text-white mt-1.5">Bill Photo Inspection</h4>
              </div>
              <button
                type="button"
                onClick={() => setPreviewExpense(null)}
                className="w-8 h-8 rounded-lg bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] text-[#adb5bd] hover:text-white flex items-center justify-center cursor-pointer shrink-0"
                title="Close"
              >
                <X size={16} />
              </button>
            </div>

            {/* Bill Photo Stage */}
            <div className="bg-[#0b090a] p-4 sm:p-5 flex flex-col items-center justify-center max-h-[64vh] overflow-auto">
              <img
                src={previewExpense.photoSrc}
                alt="Expense bill full inspection"
                className="max-w-full max-h-[58vh] object-contain rounded-xl border border-[#2b272a] bg-white"
              />
              {billActionNote && (
                <div className="mt-3 text-xs font-bold text-emerald-300 bg-emerald-500/10 border border-emerald-500/30 px-3 py-1 rounded-lg">
                  {billActionNote}
                </div>
              )}
            </div>

            {/* Exact 3 Footer Actions: Download Receipt | Approve Bill | Close */}
            <div className="px-5 py-3.5 bg-[#161416] border-t border-[#2b272a] flex flex-wrap items-center justify-end gap-2.5">
              <button
                type="button"
                onClick={() => handleDownloadReceiptPhoto(previewExpense.exp, previewExpense.photoSrc)}
                className="h-9 px-3.5 rounded-lg bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] text-xs font-bold text-[#f8f9fa] inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Download size={14} />
                <span>Download Receipt</span>
              </button>

              <button
                type="button"
                disabled={Boolean(previewExpense.exp.approvedAt) || approvingId === String(previewExpense.exp.id)}
                onClick={() => void handleApproveBill(previewExpense.exp)}
                className="h-9 px-4 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:bg-emerald-800/50 disabled:text-emerald-200 text-xs font-black text-white inline-flex items-center gap-1.5 cursor-pointer"
              >
                <CheckCircle2 size={14} />
                <span>
                  {previewExpense.exp.approvedAt
                    ? `Approved ✓ (BD ${Number(previewExpense.exp.amount || 0).toFixed(3)})`
                    : approvingId === String(previewExpense.exp.id)
                      ? 'Approving...'
                      : `Approve Bill (BD ${Number(previewExpense.exp.amount || 0).toFixed(3)})`}
                </span>
              </button>

              <button
                type="button"
                onClick={() => setPreviewExpense(null)}
                className="h-9 px-3.5 rounded-lg bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] text-xs font-bold text-[#ced4da] cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
}
