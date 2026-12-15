// pos-mvp/src/starter/views/StarterReportsView.tsx
// Plan 1 Reports View: Today & Dated Transactions, Tender Breakdown, Clean Sales/Cash CSV Export.

import { useState, useEffect, useCallback, useMemo } from 'react';
import {
  RefreshCw,
  Download,
  Search,
  Calendar,
  TrendingUp,
  Wallet,
  BookOpen,
  AlertTriangle,
} from 'lucide-react';
import { formatBhd, downloadCsvFile } from '../StarterTheme';
import { starterFetchJson } from '../useStarterData';

type RangeKey = 'TODAY' | 'YESTERDAY' | 'WEEK' | 'MONTH' | 'CUSTOM';
type TxFilter = 'ALL' | 'SALE' | 'CASH' | 'BENEFIT' | 'CARD' | 'KHATA' | 'KHATA_PAYMENT' | 'EXPENSE' | 'WASTAGE';

interface UnifiedTx {
  id: string;
  rawDate: string;
  time: string;
  dateStr: string;
  type: 'SALE' | 'EXPENSE' | 'KHATA_PAYMENT' | 'WASTAGE' | string;
  desc: string;
  paymentType?: string;
  invoiceNo?: string | null;
  customerName?: string | null;
  messName?: string | null;
  shopperName?: string | null;
  amount: number;
  direction: 'IN' | 'OUT';
}

interface UnifiedKpis {
  sales: number;
  expenses: number;
  khataCollected: number;
  wastageLoss: number;
  grossProfit: number;
  netCash: number;
}

export default function StarterReportsView({
  apiBase,
  storeName = 'Starter Coldstore',
}: {
  apiBase: string;
  storeName?: string;
}) {
  const todayIso = useMemo(() => new Date().toISOString().slice(0, 10), []);
  const [range, setRange] = useState<RangeKey>('TODAY');
  const [startDate, setStartDate] = useState<string>(todayIso);
  const [endDate, setEndDate] = useState<string>(todayIso);
  const [filterType, setFilterType] = useState<TxFilter>('ALL');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [kpis, setKpis] = useState<UnifiedKpis>({
    sales: 0,
    expenses: 0,
    khataCollected: 0,
    wastageLoss: 0,
    grossProfit: 0,
    netCash: 0,
  });
  const [transactions, setTransactions] = useState<UnifiedTx[]>([]);

  const loadReport = useCallback(async () => {
    setLoading(true);
    setError(null);
    const base = (apiBase || '').replace(/\/+$/, '');
    const params = new URLSearchParams({ range });
    if (range === 'CUSTOM') {
      params.set('startDate', startDate);
      params.set('endDate', endDate);
    }

    try {
      const data = await starterFetchJson<any>(`${base}/api/reports/unified?${params.toString()}`);
      setKpis({
        sales: Number(data?.kpis?.sales || 0),
        expenses: Number(data?.kpis?.expenses || 0),
        khataCollected: Number(data?.kpis?.khataCollected || 0),
        wastageLoss: Number(data?.kpis?.wastageLoss || 0),
        grossProfit: Number(data?.kpis?.grossProfit || 0),
        netCash: Number(data?.kpis?.netCash || 0),
      });
      setTransactions(Array.isArray(data?.transactions) ? data.transactions : []);
    } catch (err: any) {
      setError(err?.message || 'Failed to load sales report');
      setTransactions([]);
    } finally {
      setLoading(false);
    }
  }, [apiBase, range, startDate, endDate]);

  useEffect(() => {
    loadReport();
  }, [loadReport]);

  const filteredTransactions = useMemo(() => {
    const q = search.trim().toLowerCase();
    return transactions.filter((tx) => {
      if (filterType !== 'ALL') {
        const pay = String(tx.paymentType || '').toUpperCase();
        if (filterType === 'CASH' && !(tx.type === 'SALE' && pay.includes('CASH'))) return false;
        if (filterType === 'BENEFIT' && !(pay.includes('BENEFIT'))) return false;
        if (filterType === 'CARD' && !(pay.includes('CARD'))) return false;
        if (filterType === 'KHATA' && !(tx.type === 'SALE' && (pay.includes('KHATA') || pay.includes('CREDIT')))) return false;
        if (
          (filterType === 'SALE' || filterType === 'KHATA_PAYMENT' || filterType === 'EXPENSE' || filterType === 'WASTAGE') &&
          tx.type !== filterType
        ) {
          return false;
        }
      }
      if (!q) return true;
      return (
        String(tx.desc || '').toLowerCase().includes(q) ||
        String(tx.customerName || '').toLowerCase().includes(q) ||
        String(tx.messName || '').toLowerCase().includes(q) ||
        String(tx.shopperName || '').toLowerCase().includes(q) ||
        String(tx.invoiceNo || '').toLowerCase().includes(q) ||
        String(tx.paymentType || '').toLowerCase().includes(q) ||
        String(tx.type || '').toLowerCase().includes(q) ||
        String(tx.id || '').toLowerCase().includes(q)
      );
    });
  }, [transactions, filterType, search]);

  const handleExportCsv = () => {
    const label = range === 'CUSTOM' ? `${startDate}_to_${endDate}` : range.toLowerCase();
    const safeStore = storeName.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    downloadCsvFile(
      `${safeStore}-sales-report-${label}.csv`,
      ['ID', 'Date', 'Time', 'Type', 'Description', 'Payment Method', 'Direction', 'Amount (BHD)'],
      filteredTransactions.map((tx) => [
        tx.id,
        tx.dateStr || '',
        tx.time || '',
        tx.type,
        tx.desc,
        tx.paymentType || '-',
        tx.direction,
        formatBhd(tx.amount),
      ])
    );
  };

  return (
    <div className="max-w-7xl mx-auto space-y-4">
      {/* Range & Export Toolbar */}
      <div className="bg-[#161416] border border-[#383336] rounded-2xl p-3 sm:p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {(['TODAY', 'YESTERDAY', 'WEEK', 'MONTH', 'CUSTOM'] as RangeKey[]).map((key) => {
            const active = range === key;
            const labels: Record<RangeKey, string> = {
              TODAY: 'Today',
              YESTERDAY: 'Yesterday',
              WEEK: 'Last 7 Days',
              MONTH: 'This Month',
              CUSTOM: 'Custom Dates',
            };
            return (
              <button
                key={key}
                type="button"
                onClick={() => setRange(key)}
                className={`btn-touch h-10 px-3.5 rounded-xl text-xs font-extrabold border cursor-pointer transition-colors ${
                  active
                    ? 'bg-emerald-500/20 border-emerald-500/60 text-emerald-300'
                    : 'bg-[#221f21] border-[#383336] text-[#adb5bd] hover:text-white'
                }`}
              >
                {labels[key]}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {range === 'CUSTOM' && (
            <div className="flex items-center gap-1.5 bg-[#0b090a] border border-[#383336] rounded-xl px-2.5 h-10">
              <Calendar size={14} className="text-emerald-400 shrink-0" />
              <input
                type="date"
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                className="bg-transparent text-xs text-white font-mono focus:outline-none"
              />
              <span className="text-[#6c757d] text-xs">to</span>
              <input
                type="date"
                value={endDate}
                onChange={(e) => setEndDate(e.target.value)}
                className="bg-transparent text-xs text-white font-mono focus:outline-none"
              />
            </div>
          )}

          <button
            type="button"
            onClick={loadReport}
            disabled={loading}
            className="btn-touch h-10 px-3.5 rounded-xl bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] text-xs font-bold text-[#f8f9fa] flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            <RefreshCw size={14} className={loading ? 'animate-spin text-emerald-400' : 'text-emerald-400'} />
            <span>Refresh</span>
          </button>

          <button
            type="button"
            onClick={handleExportCsv}
            disabled={filteredTransactions.length === 0}
            className="btn-touch h-10 px-3.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-extrabold flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
          >
            <Download size={14} />
            <span>Export Sales CSV</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="bg-rose-500/10 border border-rose-500/40 rounded-2xl p-4 flex items-center justify-between gap-3 text-rose-300 text-xs font-bold">
          <div className="flex items-center gap-2">
            <AlertTriangle size={16} className="shrink-0" />
            <span>{error}</span>
          </div>
          <button
            type="button"
            onClick={loadReport}
            className="px-3 py-1.5 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 text-white cursor-pointer"
          >
            Retry
          </button>
        </div>
      )}

      {/* 4 KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-[#221f21] border border-[#383336] rounded-2xl p-4">
          <div className="flex items-center justify-between text-[#adb5bd] text-xs font-bold">
            <span>Total Sales</span>
            <TrendingUp size={15} className="text-emerald-400" />
          </div>
          <div className="mt-2 text-2xl font-black font-mono tabular-nums text-emerald-400">
            BD {formatBhd(kpis.sales)}
          </div>
          <div className="mt-1 text-[11px] text-[#adb5bd]">
            Est. Gross Profit: <span className="text-white font-mono">BD {formatBhd(kpis.grossProfit)}</span>
          </div>
        </div>

        <div className="bg-[#221f21] border border-[#383336] rounded-2xl p-4">
          <div className="flex items-center justify-between text-[#adb5bd] text-xs font-bold">
            <span>Net Cash In Drawer</span>
            <Wallet size={15} className="text-indigo-400" />
          </div>
          <div className="mt-2 text-2xl font-black font-mono tabular-nums text-[#f8f9fa]">
            BD {formatBhd(kpis.netCash)}
          </div>
          <div className="mt-1 text-[11px] text-[#adb5bd]">
            Cash + Khata In - Expenses
          </div>
        </div>

        <div className="bg-[#221f21] border border-[#383336] rounded-2xl p-4">
          <div className="flex items-center justify-between text-[#adb5bd] text-xs font-bold">
            <span>Khata Collections</span>
            <BookOpen size={15} className="text-amber-400" />
          </div>
          <div className="mt-2 text-2xl font-black font-mono tabular-nums text-amber-300">
            BD {formatBhd(kpis.khataCollected)}
          </div>
          <div className="mt-1 text-[11px] text-[#adb5bd]">
            Payments received on credit
          </div>
        </div>

        <div className="bg-[#221f21] border border-[#383336] rounded-2xl p-4">
          <div className="flex items-center justify-between text-[#adb5bd] text-xs font-bold">
            <span>Expenses &amp; Wastage</span>
            <AlertTriangle size={15} className="text-rose-400" />
          </div>
          <div className="mt-2 text-2xl font-black font-mono tabular-nums text-rose-400">
            BD {formatBhd(kpis.expenses + kpis.wastageLoss)}
          </div>
          <div className="mt-1 text-[11px] text-[#adb5bd]">
            Exp: {formatBhd(kpis.expenses)} · Waste: {formatBhd(kpis.wastageLoss)}
          </div>
        </div>
      </div>

      {/* Filter & Search Bar */}
      <div className="bg-[#161416] border border-[#383336] rounded-2xl p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-hide">
          {(
            [
              ['ALL', 'All'],
              ['SALE', 'Sales'],
              ['CASH', 'Cash'],
              ['BENEFIT', 'BenefitPay'],
              ['CARD', 'Card'],
              ['KHATA', 'Khata Credit'],
              ['KHATA_PAYMENT', 'Khata Paid'],
              ['EXPENSE', 'Expenses'],
              ['WASTAGE', 'Wastage'],
            ] as Array<[TxFilter, string]>
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setFilterType(key)}
              className={`shrink-0 h-9 px-3 rounded-lg text-xs font-bold border cursor-pointer transition-colors ${
                filterType === key
                  ? 'bg-indigo-600/25 border-indigo-500/60 text-indigo-300'
                  : 'bg-[#221f21] border-[#383336] text-[#adb5bd] hover:text-white'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="relative w-full sm:w-64 shrink-0">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[#6c757d]" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search receipts or notes..."
            className="w-full h-9 pl-9 pr-3 rounded-xl bg-[#0b090a] border border-[#383336] text-xs text-white placeholder-[#6c757d] focus:outline-none focus:border-emerald-500"
          />
        </div>
      </div>

      {/* Transactions Ledger Table */}
      <div className="bg-[#161416] border border-[#383336] rounded-2xl overflow-hidden">
        <div className="px-4 py-3 border-b border-[#383336] flex items-center justify-between">
          <span className="text-xs font-black uppercase tracking-wider text-[#adb5bd]">
            Transaction Log ({filteredTransactions.length})
          </span>
          <span className="text-[11px] font-mono text-[#6c757d]">Sorted newest first</span>
        </div>

        {loading ? (
          <div className="p-10 text-center text-sm text-[#adb5bd] font-bold">Loading transactions...</div>
        ) : filteredTransactions.length === 0 ? (
          <div className="p-10 text-center text-sm text-[#6c757d] font-bold">
            No transactions recorded for this date range or filter.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-[#221f21] text-[11px] font-black uppercase tracking-wider text-[#adb5bd] border-b border-[#383336]">
                  <th className="py-2.5 px-4">Date &amp; Time</th>
                  <th className="py-2.5 px-4">Type</th>
                  <th className="py-2.5 px-4">Description</th>
                  <th className="py-2.5 px-4">Tender</th>
                  <th className="py-2.5 px-4 text-right">Amount</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#2b272a] text-xs">
                {filteredTransactions.map((tx) => {
                  const isIn = tx.direction === 'IN';
                  const typeColors: Record<string, string> = {
                    SALE: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
                    KHATA_PAYMENT: 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30',
                    EXPENSE: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
                    WASTAGE: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
                  };
                  return (
                    <tr key={tx.id} className="hover:bg-[#221f21]/60 transition-colors">
                      <td className="py-3 px-4 font-mono text-[#adb5bd] whitespace-nowrap">
                        <span className="text-white font-bold">{tx.time}</span>
                        {tx.dateStr && <span className="ml-2 text-[#6c757d]">{tx.dateStr}</span>}
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap">
                        <span
                          className={`px-2 py-0.5 rounded-md border text-[10px] font-black ${
                            typeColors[tx.type] || 'bg-[#221f21] text-[#adb5bd] border-[#383336]'
                          }`}
                        >
                          {tx.type}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-[#f8f9fa] font-semibold max-w-md">
                        <div className="truncate">{tx.desc}</div>
                        {(tx.messName || (tx.customerName && tx.type === 'SALE')) && tx.invoiceNo && (
                          <div className="text-[10px] font-mono text-[#6c757d] truncate mt-0.5">
                            #{tx.invoiceNo}
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-4 font-mono text-[#adb5bd] whitespace-nowrap">
                        {tx.paymentType || '-'}
                      </td>
                      <td
                        className={`py-3 px-4 text-right font-mono font-black tabular-nums whitespace-nowrap ${
                          isIn ? 'text-emerald-400' : 'text-rose-400'
                        }`}
                      >
                        {isIn ? '+' : '-'}BD {formatBhd(tx.amount)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
