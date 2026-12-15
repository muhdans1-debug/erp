import { useState, useEffect, useMemo, useCallback } from 'react';
import { DEFAULT_EDGE_API_URL, LAN_SERVER_URL, TAILSCALE_SERVER_URL } from '../utils/apiConfig';
import {
  TrendingUp,
  TrendingDown,
  ArrowDownLeft,
  ArrowUpRight,
  Search,
  RefreshCw,
  FileText,
  Calendar,
  X,
  CreditCard,
  Banknote,
  DollarSign,
  Receipt,
  MessageCircle,
  ExternalLink,
  Users,
  ShieldCheck,
  Percent,
  CheckCircle2,
  Filter
} from 'lucide-react';

interface UnifiedKhataJournalProps {
  apiBase: string;
  onOpenCustomerStatement?: (customer: any) => void;
  onOpenInvoice?: (invoiceNo: string, saleId?: string) => void;
  onSettleCustomer?: (customer: any) => void;
}

export function UnifiedKhataJournal({
  apiBase,
  onOpenCustomerStatement,
  onOpenInvoice,
  onSettleCustomer
}: UnifiedKhataJournalProps) {
  const [period, setPeriod] = useState<'today' | 'yesterday' | 'week' | 'month' | 'all' | 'custom'>('today');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [typeFilter, setTypeFilter] = useState<'ALL' | 'PAYMENT' | 'SALE' | 'DEPOSIT'>('ALL');
  const [searchTerm, setSearchTerm] = useState('');
  const [includeVoids, setIncludeVoids] = useState<boolean>(false);
  const [loading, setLoading] = useState(true);
  const [transactions, setTransactions] = useState<any[]>([]);
  const [summary, setSummary] = useState({
    totalCreditIssued: 0,
    creditCount: 0,
    totalPaymentsCollected: 0,
    paymentCount: 0,
    totalDeposits: 0,
    depositCount: 0,
    netKhataFlow: 0,
    recoveryRate: 100,
    uniquePartiesCount: 0,
    totalEntries: 0
  });

  const fetchJournal = useCallback(async () => {
    setLoading(true);
    try {
      const q = new URLSearchParams();
      if (period === 'custom') {
        if (startDate) q.set('startDate', startDate);
        if (endDate) q.set('endDate', endDate);
      } else {
        q.set('period', period);
      }
      if (typeFilter !== 'ALL') q.set('type', typeFilter);
      if (searchTerm.trim()) q.set('search', searchTerm.trim());
      if (includeVoids) q.set('includeVoids', 'true');
      q.set('limit', '250');

      const candidates = [
        apiBase,
        DEFAULT_EDGE_API_URL,
        TAILSCALE_SERVER_URL,
        LAN_SERVER_URL,
        'http://localhost:3000'
      ].filter((v, i, a): v is string => Boolean(v) && a.indexOf(v) === i);

      let fetchedData: any = null;
      for (const base of candidates) {
        try {
          const endpoints = [
            `${base}/api/khata/journal?${q.toString()}`,
            `${base}/khata/journal?${q.toString()}`
          ];
          for (const targetUrl of endpoints) {
            try {
              const res = await fetch(targetUrl, {
                headers: {
                  'x-pos-client': 'admin-dashboard'
                },
                signal: AbortSignal.timeout(4000)
              });
              const contentType = res.headers.get('content-type') || '';
              if (res.ok && contentType.includes('application/json')) {
                const data = await res.json();
                if (data && data.success) {
                  fetchedData = data;
                  break;
                }
              }
            } catch {}
          }
          if (fetchedData) break;
        } catch {}
      }

      if (fetchedData) {
        setTransactions(fetchedData.transactions || []);
        if (fetchedData.summary) {
          setSummary(fetchedData.summary);
        }
      }
    } catch (err) {
      console.error('Failed to load Khata journal:', err);
    } finally {
      setLoading(false);
    }
  }, [apiBase, period, startDate, endDate, typeFilter, searchTerm, includeVoids]);

  useEffect(() => {
    const timer = setTimeout(() => {
      fetchJournal();
    }, 200);
    return () => clearTimeout(timer);
  }, [fetchJournal]);

  const handleExportCsv = () => {
    if (transactions.length === 0) {
      alert('No transactions to export for the selected filters.');
      return;
    }
    const headers = [
      'ID',
      'Date & Time',
      'Customer Name',
      'CPR',
      'Phone',
      'Mess Group',
      'Type',
      'Direction',
      'Amount (BD)',
      'Reference / Invoice',
      'Post Running Balance (BD)'
    ];

    const rows = transactions.map((t) => [
      `"${t.id}"`,
      `"${new Date(t.timestamp).toLocaleString()}"`,
      `"${(t.customerName || '').replace(/"/g, '""')}"`,
      `"${t.customerCpr || ''}"`,
      `"${t.customerPhone || ''}"`,
      `"${t.messGroupName || ''}"`,
      `"${t.type}"`,
      `"${t.direction}"`,
      Number(t.amount || 0).toFixed(3),
      `"${(t.reference || '').replace(/"/g, '""')}"`,
      t.runningBalance != null ? Number(t.runningBalance).toFixed(3) : ''
    ]);

    const csvContent =
      'data:text/csv;charset=utf-8,\uFEFF' + [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement('a');
    link.setAttribute('href', encodedUri);
    link.setAttribute('download', `Khata_Journal_${period}_${new Date().toISOString().slice(0, 10)}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const formatTxTime = (ts: any) => {
    if (!ts) return '—';
    try {
      const d = new Date(ts);
      return isNaN(d.getTime()) ? '—' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } catch {
      return '—';
    }
  };

  const formatTxDate = (ts: any) => {
    if (!ts) return '—';
    try {
      const d = new Date(ts);
      return isNaN(d.getTime()) ? '—' : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
    } catch {
      return '—';
    }
  };

  const formatRelativeTime = (timestampStr: string) => {
    if (!timestampStr) return '';
    try {
      const date = new Date(timestampStr);
      if (isNaN(date.getTime())) return '';
      const now = new Date();
      const diffSec = Math.floor((now.getTime() - date.getTime()) / 1000);

      if (diffSec < 60) return 'Just now';
      if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
      if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
      return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
    } catch {
      return '';
    }
  };

  return (
    <div className="space-y-6">
      {/* 4 Hero KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {/* Total Credit Issued */}
        <div className="bg-white p-5 rounded-2xl border border-slate-200/90 shadow-xs flex items-center justify-between border-l-4 border-l-rose-500">
          <div className="space-y-1">
            <div className="flex items-center gap-1.5">
              <ArrowDownLeft size={14} className="text-rose-600" />
              <p className="text-xs font-bold text-slate-500 uppercase tracking-wider">Credit Extended (Udhar)</p>
            </div>
            <p className="text-2xl font-black text-rose-600 font-mono tabular-nums">
              BD {Number(summary.totalCreditIssued || 0).toFixed(3)}
            </p>
            <p className="text-[11px] text-slate-400 font-medium font-sans">
              {summary.creditCount} Credit Purchases
            </p>
          </div>
          <div className="w-12 h-12 bg-rose-50 text-rose-600 rounded-xl flex items-center justify-center shrink-0">
            <TrendingDown size={24} />
          </div>
        </div>

        {/* Total Payments Collected */}
        <div className="bg-white p-5 rounded-2xl border border-slate-200/90 shadow-xs flex items-center justify-between border-l-4 border-l-emerald-500">
          <div className="space-y-1">
            <div className="flex items-center gap-1.5">
              <ArrowUpRight size={14} className="text-emerald-600" />
              <p className="text-xs font-bold text-slate-500 uppercase tracking-wider">Payments Recovered</p>
            </div>
            <p className="text-2xl font-black text-emerald-600 font-mono tabular-nums">
              BD {Number(summary.totalPaymentsCollected || 0).toFixed(3)}
            </p>
            <p className="text-[11px] text-slate-400 font-medium font-sans">
              {summary.paymentCount} Cash/Benefit Collections
            </p>
          </div>
          <div className="w-12 h-12 bg-emerald-50 text-emerald-600 rounded-xl flex items-center justify-center shrink-0">
            <TrendingUp size={24} />
          </div>
        </div>

        {/* Net Khata Flow */}
        <div
          className={`p-5 rounded-2xl border shadow-xs flex items-center justify-between border-l-4 ${
            summary.netKhataFlow >= 0
              ? 'bg-emerald-50/20 border-emerald-200 border-l-emerald-600'
              : 'bg-amber-50/20 border-amber-200 border-l-amber-600'
          }`}
        >
          <div className="space-y-1">
            <div className="flex items-center gap-1.5">
              <Banknote size={14} className={summary.netKhataFlow >= 0 ? 'text-emerald-700' : 'text-amber-700'} />
              <p className="text-xs font-bold text-slate-600 uppercase tracking-wider">Net Cashflow Gap</p>
            </div>
            <p
              className={`text-2xl font-black font-mono tabular-nums ${
                summary.netKhataFlow >= 0 ? 'text-emerald-700' : 'text-amber-700'
              }`}
            >
              {summary.netKhataFlow >= 0 ? '+' : ''}BD {Number(summary.netKhataFlow || 0).toFixed(3)}
            </p>
            <p className="text-[11px] font-bold text-slate-500 font-sans">
              {summary.netKhataFlow >= 0 ? '🟢 Surplus Cash Collected' : '🟡 Receivables Expanded'}
            </p>
          </div>
          <div
            className={`w-12 h-12 rounded-xl flex items-center justify-center shrink-0 ${
              summary.netKhataFlow >= 0 ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-700'
            }`}
          >
            <DollarSign size={24} />
          </div>
        </div>

        {/* Recovery Efficiency Rate */}
        <div className="bg-white p-5 rounded-2xl border border-slate-200/90 shadow-xs flex items-center justify-between border-l-4 border-l-indigo-500">
          <div className="space-y-1">
            <div className="flex items-center gap-1.5">
              <Percent size={14} className="text-indigo-600" />
              <p className="text-xs font-bold text-slate-500 uppercase tracking-wider">Recovery Efficiency</p>
            </div>
            <p className="text-2xl font-black text-indigo-700 font-mono tabular-nums">
              {summary.recoveryRate}%
            </p>
            <p className="text-[11px] text-slate-400 font-medium font-sans">
              {summary.uniquePartiesCount} Unique Customer Accounts
            </p>
          </div>
          <div className="w-12 h-12 bg-indigo-50 text-indigo-600 rounded-xl flex items-center justify-center shrink-0">
            <ShieldCheck size={24} />
          </div>
        </div>
      </div>

      {/* Control Bar: Date Presets & Quick Filters */}
      <div className="bg-white p-4 rounded-2xl border border-slate-200/90 shadow-xs space-y-3">
        <div className="flex flex-col md:flex-row items-stretch md:items-center justify-between gap-3">
          {/* Date Presets */}
          <div className="flex items-center flex-wrap gap-1.5 bg-slate-100 p-1 rounded-xl">
            {(['today', 'yesterday', 'week', 'month', 'all', 'custom'] as const).map((p) => (
              <button
                key={p}
                onClick={() => setPeriod(p)}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer capitalize ${
                  period === p
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {p === 'today'
                  ? 'Today'
                  : p === 'yesterday'
                  ? 'Yesterday'
                  : p === 'week'
                  ? 'This Week'
                  : p === 'month'
                  ? 'This Month'
                  : p === 'all'
                  ? 'All Time'
                  : 'Custom Date'}
              </button>
            ))}
          </div>

          {/* Export & Refresh */}
          <div className="flex items-center gap-2">
            <button
              onClick={fetchJournal}
              disabled={loading}
              className="px-3 py-1.5 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded-xl text-xs font-bold text-slate-700 flex items-center gap-1.5 cursor-pointer shadow-2xs transition-all active:scale-95 disabled:opacity-50"
              title="Refresh journal stream"
            >
              <RefreshCw size={13} className={loading ? 'animate-spin text-blue-600' : ''} />
              <span>Refresh</span>
            </button>
            <button
              onClick={handleExportCsv}
              className="px-3.5 py-1.5 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer shadow-2xs transition-all active:scale-95"
              title="Export current filtered view to CSV"
            >
              <FileText size={13} />
              <span>Export CSV</span>
            </button>
          </div>
        </div>

        {/* Custom Date Pickers (if Custom is chosen) */}
        {period === 'custom' && (
          <div className="flex items-center gap-3 pt-2 border-t border-slate-100">
            <div className="flex items-center gap-1.5 text-xs text-slate-600 font-semibold">
              <Calendar size={14} className="text-slate-400" />
              <span>From:</span>
              <input
                type="date"
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                className="px-2.5 py-1 border border-slate-200 rounded-lg text-xs bg-slate-50 outline-none focus:border-blue-500 font-mono"
              />
            </div>
            <div className="flex items-center gap-1.5 text-xs text-slate-600 font-semibold">
              <span>To:</span>
              <input
                type="date"
                value={endDate}
                onChange={(e) => setEndDate(e.target.value)}
                className="px-2.5 py-1 border border-slate-200 rounded-lg text-xs bg-slate-50 outline-none focus:border-blue-500 font-mono"
              />
            </div>
          </div>
        )}

        {/* Search & Transaction Type Pills */}
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 pt-2 border-t border-slate-100">
          {/* Type Filter Buttons */}
          <div className="flex items-center gap-2">
            <span className="text-[11px] font-bold text-slate-400 uppercase tracking-wider flex items-center gap-1">
              <Filter size={12} /> Filter:
            </span>
            <div className="flex items-center gap-1.5">
              <button
                onClick={() => setTypeFilter('ALL')}
                className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                  typeFilter === 'ALL'
                    ? 'bg-slate-900 text-white shadow-2xs'
                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}
              >
                All Activity ({summary.totalEntries})
              </button>
              <button
                onClick={() => setTypeFilter('PAYMENT')}
                className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer flex items-center gap-1 ${
                  typeFilter === 'PAYMENT'
                    ? 'bg-emerald-600 text-white shadow-2xs'
                    : 'bg-emerald-50 text-emerald-800 border border-emerald-200 hover:bg-emerald-100'
                }`}
              >
                <span>💰 Payments In ({summary.paymentCount})</span>
              </button>
              <button
                onClick={() => setTypeFilter('SALE')}
                className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer flex items-center gap-1 ${
                  typeFilter === 'SALE'
                    ? 'bg-rose-600 text-white shadow-2xs'
                    : 'bg-rose-50 text-rose-800 border border-rose-200 hover:bg-rose-100'
                }`}
              >
                <span>🛍️ Credit Sales ({summary.creditCount})</span>
              </button>
              <button
                onClick={() => setTypeFilter('DEPOSIT')}
                className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer flex items-center gap-1 ${
                  typeFilter === 'DEPOSIT'
                    ? 'bg-sky-600 text-white shadow-2xs'
                    : 'bg-sky-50 text-sky-800 border border-sky-200 hover:bg-sky-100'
                }`}
              >
                <span>💳 Deposits ({summary.depositCount})</span>
              </button>

              <button
                type="button"
                onClick={() => setIncludeVoids(!includeVoids)}
                className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer flex items-center gap-1.5 border ml-1 ${
                  includeVoids
                    ? 'bg-amber-500 text-white border-amber-600 shadow-2xs'
                    : 'bg-slate-50 text-slate-500 border-slate-200 hover:bg-slate-100'
                }`}
                title="Toggle visibility of voided entries and reversal records for audit transparency"
              >
                <span>🛡️ Audit Voids</span>
                {includeVoids && (
                  <span className="bg-amber-700/60 text-white text-[9px] px-1 py-0.2 rounded font-mono">ON</span>
                )}
              </button>
            </div>
          </div>

          {/* Search Box */}
          <div className="relative w-full sm:w-72">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" size={14} />
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Search party, CPR, invoice #..."
              className="w-full pl-9 pr-8 py-1.5 bg-slate-50 border border-slate-200 rounded-xl text-xs font-medium outline-none focus:border-blue-500 focus:bg-white transition-all"
            />
            {searchTerm && (
              <button
                onClick={() => setSearchTerm('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
              >
                <X size={12} />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Transaction List Table */}
      <div className="bg-white rounded-2xl border border-slate-200/90 shadow-xs overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-slate-50/80 border-b border-slate-200 text-[11px] font-bold text-slate-500 uppercase tracking-wider">
                <th className="py-3 px-4">Date / Time</th>
                <th className="py-3 px-4">Customer / Party</th>
                <th className="py-3 px-4">Type & Action</th>
                <th className="py-3 px-4">Reference / Invoice</th>
                <th className="py-3 px-4 text-right">Flow & Amount</th>
                <th className="py-3 px-4 text-right">Post Balance</th>
                <th className="py-3 px-4 text-center">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs">
              {loading && transactions.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-12 text-center text-slate-400 font-semibold">
                    <RefreshCw className="animate-spin inline-block mr-2" size={16} />
                    Loading Khata journal entries...
                  </td>
                </tr>
              ) : transactions.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-12 text-center text-slate-400 font-semibold">
                    No transactions found for the selected filter and date range.
                  </td>
                </tr>
              ) : (
                transactions.map((tx) => {
                  const isVoid =
                    tx.type === 'VOIDED' ||
                    tx.type === 'VOID_REVERSAL' ||
                    tx.type === 'VOID' ||
                    (typeof tx.reference === 'string' &&
                      (tx.reference.startsWith('VOIDED-') ||
                        tx.reference.startsWith('VOID-') ||
                        tx.reference.startsWith('VOID Reversal')));
                  const isPayment = tx.direction === 'IN';
                  const isDeposit = tx.type === 'CARD_DEPOSIT';

                  return (
                    <tr
                      key={tx.id}
                      className={`transition-colors group ${
                        isVoid
                          ? 'bg-rose-50/40 hover:bg-rose-100/40 border-l-2 border-l-rose-400 opacity-80 hover:opacity-100'
                          : 'hover:bg-slate-50/80'
                      }`}
                    >
                      {/* Date & Time */}
                      <td className="py-3 px-4 whitespace-nowrap">
                        <div className="font-semibold text-slate-800 font-mono text-[11px]">
                          {formatTxTime(tx.timestamp)}
                        </div>
                        <div className="text-[10px] text-slate-400 font-sans flex items-center gap-1">
                          <span>{formatTxDate(tx.timestamp)}</span>
                          {formatRelativeTime(tx.timestamp) && (
                            <>
                              <span>•</span>
                              <span className="text-slate-500 font-medium">{formatRelativeTime(tx.timestamp)}</span>
                            </>
                          )}
                        </div>
                      </td>

                      {/* Customer / Party */}
                      <td className="py-3 px-4">
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              if (onOpenCustomerStatement) {
                                onOpenCustomerStatement({
                                  id: tx.customerId,
                                  name: tx.customerName,
                                  phone: tx.customerPhone,
                                  cpr: tx.customerCpr,
                                  mess_id: tx.messId
                                });
                              }
                            }}
                            className="font-bold text-slate-900 hover:text-blue-600 hover:underline cursor-pointer flex items-center gap-1 text-left"
                            title="Click to view full personal ledger"
                          >
                            <span>{tx.customerName}</span>
                            <ExternalLink size={10} className="text-slate-300 group-hover:text-blue-500" />
                          </button>
                        </div>
                        <div className="text-[10px] text-slate-400 flex items-center gap-1.5 mt-0.5">
                          {tx.customerPhone && <span className="font-mono">{tx.customerPhone}</span>}
                          {tx.customerCpr && (
                            <>
                              <span>•</span>
                              <span className="font-mono">CPR: {tx.customerCpr}</span>
                            </>
                          )}
                          {tx.messGroupName && (
                            <span className="bg-indigo-50 text-indigo-700 px-1.5 py-0.2 rounded font-bold text-[9px]">
                              👥 {tx.messGroupName}
                            </span>
                          )}
                        </div>
                      </td>

                      {/* Type Badge */}
                      <td className="py-3 px-4 whitespace-nowrap">
                        {isVoid ? (
                          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[10px] font-bold bg-rose-100 text-rose-800 border border-rose-300">
                            🚫 VOIDED AUDIT
                          </span>
                        ) : isDeposit ? (
                          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[10px] font-bold bg-sky-50 text-sky-700 border border-sky-200">
                            <CreditCard size={11} /> Card Deposit
                          </span>
                        ) : isPayment ? (
                          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[10px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-200">
                            <ArrowUpRight size={11} className="text-emerald-600" /> Payment In
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[10px] font-bold bg-rose-50 text-rose-800 border border-rose-200">
                            <ArrowDownLeft size={11} className="text-rose-600" /> Credit Sale
                          </span>
                        )}
                      </td>

                      {/* Reference / Invoice */}
                      <td className="py-3 px-4">
                        <div className="font-medium text-slate-700 text-xs line-clamp-1" title={tx.reference}>
                          {tx.reference || '—'}
                          {isVoid && (
                            <span className="ml-1.5 text-[9px] font-bold text-rose-600 bg-rose-50 px-1 py-0.2 rounded border border-rose-200">
                              Neutralized
                            </span>
                          )}
                        </div>
                        {tx.saleId && !isVoid && (
                          <button
                            type="button"
                            onClick={() => {
                              if (onOpenInvoice) {
                                onOpenInvoice(tx.reference, tx.saleId);
                              }
                            }}
                            className="text-[10px] font-bold text-blue-600 hover:underline flex items-center gap-0.5 mt-0.5 cursor-pointer"
                          >
                            <Receipt size={10} /> Inspect Bill
                          </button>
                        )}
                      </td>

                      {/* Flow & Amount */}
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        <span
                          className={`font-mono text-sm ${
                            isVoid
                              ? 'line-through text-slate-400 font-semibold'
                              : isPayment
                              ? 'font-black text-emerald-600'
                              : 'font-black text-rose-600'
                          }`}
                        >
                          {isPayment ? '+' : '-'}BD {Number(tx.amount || 0).toFixed(3)}
                        </span>
                        <div className="text-[10px] font-bold text-slate-400">
                          {isVoid ? 'Void Record' : isPayment ? 'Cash Recovered' : 'Credit Given'}
                        </div>
                      </td>

                      {/* Post Balance */}
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        {tx.runningBalance != null ? (
                          <span className="font-mono font-bold text-slate-800 text-xs">
                            BD {Number(tx.runningBalance).toFixed(3)}
                          </span>
                        ) : (
                          <span className="text-slate-300 font-mono text-xs">—</span>
                        )}
                      </td>

                      {/* Actions */}
                      <td className="py-3 px-4 text-center whitespace-nowrap">
                        <div className="flex items-center justify-center gap-1.5">
                          {/* Inspect invoice */}
                          {tx.saleId && onOpenInvoice && (
                            <button
                              type="button"
                              onClick={() => onOpenInvoice(tx.reference, tx.saleId)}
                              className="p-1 hover:bg-slate-100 rounded-lg text-slate-500 hover:text-blue-600 cursor-pointer transition-colors"
                              title="View itemized receipt"
                            >
                              <Receipt size={14} />
                            </button>
                          )}

                          {/* Quick Settle */}
                          {onSettleCustomer && (
                            <button
                              type="button"
                              onClick={() =>
                                onSettleCustomer({
                                  id: tx.customerId,
                                  name: tx.customerName,
                                  phone: tx.customerPhone,
                                  currentBalance: tx.runningBalance || 0
                                })
                              }
                              className="p-1 hover:bg-emerald-50 rounded-lg text-emerald-600 hover:text-emerald-700 cursor-pointer transition-colors"
                              title="Collect payment for this customer"
                            >
                              <DollarSign size={14} />
                            </button>
                          )}

                          {/* Personal Statement */}
                          {onOpenCustomerStatement && (
                            <button
                              type="button"
                              onClick={() =>
                                onOpenCustomerStatement({
                                  id: tx.customerId,
                                  name: tx.customerName,
                                  phone: tx.customerPhone,
                                  cpr: tx.customerCpr,
                                  mess_id: tx.messId
                                })
                              }
                              className="p-1 hover:bg-blue-50 rounded-lg text-slate-400 hover:text-blue-600 cursor-pointer transition-colors"
                              title="Open Customer Statement"
                            >
                              <ExternalLink size={14} />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
