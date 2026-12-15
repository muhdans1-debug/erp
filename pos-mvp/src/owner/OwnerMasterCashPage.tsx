import { useState, useEffect, useCallback, useMemo, lazy, Suspense } from 'react';
import {
  Printer,
  Download,
  Trash2,
  Calendar,
  Search,
  AlertCircle,
  CheckCircle2,
  Wallet,
  CreditCard,
  BookOpen,
  AlertTriangle,
  X,
} from 'lucide-react';
import OwnerPageShell from './OwnerPageShell';
import {
  ownerFetchJson,
  formatBhd,
  downloadCsvFile,
  type OwnerApiSourceLabel,
} from './ownerApiClient';
import { computeMasterCashReconciliation, type UnifiedLedgerTx } from './ownerMath';
import { printMasterCashSummary } from '../utils/printer';

const LogWastageModal = lazy(() => import('../components/LogWastageModal'));

interface OwnerMasterCashPageProps {
  apiBase?: string;
  storeName?: string;
  terminalLabel?: string;
  isShiftActive?: boolean;
  onBack: () => void;
  onLock?: () => void;
}

type RangeKey = 'TODAY' | 'YESTERDAY' | 'WEEK' | 'MONTH' | 'CUSTOM';
type FeedFilter = 'ALL' | 'CASH_IN' | 'OUTFLOWS' | 'KHATA_PAYMENT' | 'WASTAGE';

export default function OwnerMasterCashPage({
  apiBase,
  storeName,
  terminalLabel,
  isShiftActive,
  onBack,
  onLock,
}: OwnerMasterCashPageProps) {
  const todayIso = useMemo(() => new Date().toISOString().slice(0, 10), []);
  const [dateRange, setDateRange] = useState<RangeKey>('TODAY');
  const [startDate, setStartDate] = useState(todayIso);
  const [endDate, setEndDate] = useState(todayIso);
  const [feedFilter, setFeedFilter] = useState<FeedFilter>('ALL');
  const [searchQuery, setSearchQuery] = useState('');

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sourceLabel, setSourceLabel] = useState<OwnerApiSourceLabel>('LAN Master');
  const [activeBaseUrl, setActiveBaseUrl] = useState(apiBase || '');
  const [lastSyncedAt, setLastSyncedAt] = useState<string>('');
  const [kpis, setKpis] = useState<any>({});
  const [transactions, setTransactions] = useState<UnifiedLedgerTx[]>([]);

  const [showWastageModal, setShowWastageModal] = useState(false);
  const [toastMsg, setToastMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const showToast = (type: 'ok' | 'err', text: string) => {
    setToastMsg({ type, text });
    setTimeout(() => setToastMsg(null), 3500);
  };

  const loadMasterLedger = useCallback(async () => {
    if (dateRange === 'CUSTOM' && (!startDate || !endDate)) return;
    setLoading(true);
    setError(null);

    const params = new URLSearchParams({ range: dateRange });
    if (dateRange === 'CUSTOM') {
      params.set('startDate', startDate);
      params.set('endDate', endDate);
    }

    try {
      const res = await ownerFetchJson<any>(`/api/reports/unified?${params.toString()}`, {
        apiBase,
      });
      setSourceLabel(res.sourceLabel);
      setActiveBaseUrl(res.baseUrl);
      if (!res.data?.success || !Array.isArray(res.data?.transactions)) {
        throw new Error(res.data?.error || 'Invalid master cash response from server.');
      }
      setKpis(res.data.kpis || {});
      setTransactions(res.data.transactions);
      setLastSyncedAt(
        new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      );
    } catch (err: any) {
      setSourceLabel('Offline');
      setError(err?.message || 'Unable to load Master Cash Report from LAN Master or Cloud Edge.');
    } finally {
      setLoading(false);
    }
  }, [apiBase, dateRange, startDate, endDate]);

  useEffect(() => {
    void loadMasterLedger();
  }, [loadMasterLedger]);

  const breakdown = useMemo(
    () => computeMasterCashReconciliation(kpis, transactions),
    [kpis, transactions]
  );

  const filteredTransactions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return transactions.filter((tx) => {
      const type = String(tx.type || '').toUpperCase();
      const pay = String(tx.paymentType || '').toUpperCase();
      if (feedFilter === 'CASH_IN') {
        const isCashSale = type === 'SALE' && !pay.includes('CREDIT') && !pay.includes('KHATA') && !pay.includes('BENEFIT') && !pay.includes('CARD');
        if (!isCashSale && type !== 'KHATA_PAYMENT') return false;
      } else if (feedFilter === 'OUTFLOWS') {
        if (type !== 'EXPENSE' && type !== 'REFUND') return false;
      } else if (feedFilter === 'KHATA_PAYMENT') {
        if (type !== 'KHATA_PAYMENT') return false;
      } else if (feedFilter === 'WASTAGE') {
        if (type !== 'WASTAGE') return false;
      }

      if (!q) return true;
      return `${tx.desc || ''} ${tx.type || ''} ${tx.paymentType || ''} ${tx.time || ''} ${Number(tx.amount || 0).toFixed(3)}`
        .toLowerCase()
        .includes(q);
    });
  }, [transactions, feedFilter, searchQuery]);

  const rangeLabel = dateRange === 'CUSTOM' ? `${startDate}_to_${endDate}` : dateRange;

  const handlePrintAudit = async () => {
    const ok = await printMasterCashSummary({
      storeName,
      rangeLabel,
      cashSales: breakdown.cashSales,
      khataCashCollected: breakdown.khataCashCollected,
      cashExpenses: breakdown.cashExpenses,
      salfahAndRefunds: breakdown.salfahAndRefunds,
      expectedDrawerCash: breakdown.expectedDrawerCash,
      benefitPayTotal: breakdown.benefitPayTotal,
      cardTotal: breakdown.cardTotal,
      khataCreditGiven: breakdown.khataCreditGiven,
      wastageLoss: breakdown.wastageLoss,
      totalSales: breakdown.totalSales,
      sourceLabel,
    });
    showToast(ok ? 'ok' : 'err', ok ? 'Master Cash Audit printed.' : 'Printer unavailable or cancelled.');
  };

  const handleExportCsv = () => {
    if (transactions.length === 0) {
      showToast('err', 'No transactions to export in this date range.');
      return;
    }
    const safeStore = (storeName || 'store').toLowerCase().replace(/[^a-z0-9]+/g, '-');
    downloadCsvFile(
      `${safeStore}-master-cash-${rangeLabel}.csv`,
      ['Date', 'Time', 'Type', 'Payment Mode', 'Description', 'Amount In (BD)', 'Amount Out (BD)'],
      filteredTransactions.map((tx) => [
        tx.dateStr || '',
        tx.time || '',
        tx.type,
        tx.paymentType || '-',
        tx.desc || '',
        tx.direction === 'IN' ? formatBhd(tx.amount) : '0.000',
        tx.direction === 'OUT' ? formatBhd(tx.amount) : '0.000',
      ])
    );
    showToast('ok', `Exported ${filteredTransactions.length} rows to CSV.`);
  };

  return (
    <OwnerPageShell
      title="Master Cash Report"
      storeName={storeName}
      terminalLabel={terminalLabel}
      isShiftActive={isShiftActive}
      sourceLabel={sourceLabel}
      loading={loading}
      onRefresh={loadMasterLedger}
      onBack={onBack}
      onLock={onLock}
      headerActions={
        <>
          <button
            type="button"
            onClick={() => void handlePrintAudit()}
            disabled={Boolean(error)}
            className="btn-touch h-11 px-3.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-black flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
          >
            <Printer size={15} />
            <span className="hidden sm:inline">Print Cash Audit</span>
          </button>
          <button
            type="button"
            onClick={handleExportCsv}
            disabled={transactions.length === 0}
            className="btn-touch h-11 px-3.5 rounded-xl bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] text-[#f8f9fa] text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
          >
            <Download size={15} />
            <span className="hidden md:inline">Export CSV</span>
          </button>
          <button
            type="button"
            onClick={() => setShowWastageModal(true)}
            className="btn-touch h-11 px-3.5 rounded-xl bg-rose-600/20 hover:bg-rose-600/30 border border-rose-500/40 text-rose-300 text-xs font-black flex items-center gap-1.5 cursor-pointer"
          >
            <Trash2 size={15} />
            <span className="hidden md:inline">Log Wastage</span>
          </button>
        </>
      }
      subheader={
        <div className="max-w-7xl mx-auto flex flex-col lg:flex-row lg:items-center justify-between gap-2.5">
          <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-hide">
            {(
              [
                { id: 'TODAY', label: 'Today' },
                { id: 'YESTERDAY', label: 'Yesterday' },
                { id: 'WEEK', label: '7 Days' },
                { id: 'MONTH', label: 'This Month' },
                { id: 'CUSTOM', label: 'Custom Dates' },
              ] as const
            ).map((r) => (
              <button
                key={r.id}
                type="button"
                onClick={() => setDateRange(r.id)}
                className={`btn-touch shrink-0 h-11 px-3.5 rounded-xl text-xs font-extrabold border cursor-pointer transition-colors ${
                  dateRange === r.id
                    ? 'bg-emerald-500/20 border-emerald-500/60 text-emerald-300'
                    : 'bg-[#221f21] border-[#383336] text-[#adb5bd] hover:text-white'
                }`}
              >
                {r.label}
              </button>
            ))}

            {dateRange === 'CUSTOM' && (
              <div className="flex items-center gap-1.5 bg-[#0b090a] border border-[#383336] rounded-xl px-2.5 h-11 shrink-0">
                <Calendar size={14} className="text-emerald-400" />
                <input
                  type="date"
                  value={startDate}
                  max={endDate}
                  onChange={(e) => setStartDate(e.target.value)}
                  className="bg-transparent text-xs font-mono text-white focus:outline-none"
                />
                <span className="text-[#6c757d] text-xs">to</span>
                <input
                  type="date"
                  value={endDate}
                  min={startDate}
                  onChange={(e) => setEndDate(e.target.value)}
                  className="bg-transparent text-xs font-mono text-white focus:outline-none"
                />
              </div>
            )}
          </div>

          <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-hide">
            {(
              [
                { id: 'ALL', label: 'All' },
                { id: 'CASH_IN', label: 'Cash In' },
                { id: 'OUTFLOWS', label: 'Outflows' },
                { id: 'KHATA_PAYMENT', label: 'Khata Paid' },
                { id: 'WASTAGE', label: 'Wastage' },
              ] as const
            ).map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setFeedFilter(f.id)}
                className={`btn-touch shrink-0 h-10 px-3 rounded-xl text-xs font-bold border cursor-pointer ${
                  feedFilter === f.id
                    ? 'bg-blue-500/20 border-blue-500/60 text-blue-300'
                    : 'bg-[#221f21] border-[#383336] text-[#adb5bd] hover:text-white'
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>
      }
    >
      {toastMsg && (
        <div
          className={`rounded-xl px-4 py-3 text-xs font-bold border flex items-center justify-between ${
            toastMsg.type === 'ok'
              ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
              : 'bg-rose-500/15 border-rose-500/40 text-rose-300'
          }`}
        >
          <span>{toastMsg.text}</span>
          <button type="button" onClick={() => setToastMsg(null)} className="cursor-pointer">
            <X size={15} />
          </button>
        </div>
      )}

      {error && (
        <div className="bg-rose-500/15 border border-rose-500/40 rounded-2xl p-4 flex items-center justify-between gap-3 text-rose-200 text-xs font-bold">
          <div className="flex items-center gap-2">
            <AlertCircle size={18} className="text-rose-400 shrink-0" />
            <span>{error} (Live data only — no demo figures shown)</span>
          </div>
          <button
            type="button"
            onClick={loadMasterLedger}
            className="btn-touch h-10 px-4 rounded-xl bg-rose-600 hover:bg-rose-500 text-white font-black cursor-pointer shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {/* Physical Cash Drawer Reconciliation Formula Card */}
      <section className="bg-[#161416] border border-[#2b272a] border-l-4 border-l-emerald-500 rounded-2xl p-4 sm:p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm sm:text-base font-black text-[#f8f9fa]">
              Physical Cash Drawer Reconciliation
            </h2>
            <p className="text-[11px] text-[#adb5bd]">
              Formula: (Cash Sales + Khata Cash In) &minus; (Cash Expenses + Salfah &amp; Refunds)
            </p>
          </div>
          {lastSyncedAt && (
            <span className="text-[11px] font-mono text-[#adb5bd]">
              Last Drawer Sync: {lastSyncedAt}
            </span>
          )}
        </div>

        <div className="grid grid-cols-2 md:grid-cols-5 gap-2.5 items-stretch">
          <div className="bg-[#0b090a] border border-[#2b272a] rounded-xl p-3">
            <div className="text-[11px] text-[#adb5bd] font-bold">(+) Cash Sales</div>
            <div className="mt-1 text-lg sm:text-xl font-black font-mono tabular-nums text-[#f8f9fa]">
              BD {formatBhd(breakdown.cashSales)}
            </div>
          </div>

          <div className="bg-[#0b090a] border border-[#2b272a] rounded-xl p-3">
            <div className="text-[11px] text-[#adb5bd] font-bold">(+) Khata Cash In</div>
            <div className="mt-1 text-lg sm:text-xl font-black font-mono tabular-nums text-[#f8f9fa]">
              BD {formatBhd(breakdown.khataCashCollected)}
            </div>
          </div>

          <div className="bg-[#0b090a] border border-[#2b272a] rounded-xl p-3">
            <div className="text-[11px] text-[#adb5bd] font-bold">(&minus;) Cash Expenses</div>
            <div className="mt-1 text-lg sm:text-xl font-black font-mono tabular-nums text-rose-400">
              BD {formatBhd(breakdown.cashExpenses)}
            </div>
          </div>

          <div className="bg-[#0b090a] border border-[#2b272a] rounded-xl p-3">
            <div className="text-[11px] text-[#adb5bd] font-bold">(&minus;) Salfah &amp; Refunds</div>
            <div className="mt-1 text-lg sm:text-xl font-black font-mono tabular-nums text-amber-300">
              BD {formatBhd(breakdown.salfahAndRefunds)}
            </div>
          </div>

          <div className="col-span-2 md:col-span-1 bg-emerald-500/10 border border-emerald-500/50 rounded-xl p-3 flex flex-col justify-between">
            <div className="flex items-center justify-between gap-1 text-[10px] font-black uppercase text-emerald-300">
              <span>= Expected Drawer</span>
              <span className="inline-flex items-center gap-0.5">
                <CheckCircle2 size={11} /> Live
              </span>
            </div>
            <div className="mt-1 text-xl sm:text-2xl font-black font-mono tabular-nums text-emerald-400">
              BD {formatBhd(breakdown.expectedDrawerCash)}
            </div>
          </div>
        </div>
      </section>

      {/* Non-Cash & Operational Exposure Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-[#161416] border border-[#2b272a] rounded-2xl p-4">
          <div className="flex items-center justify-between">
            <span className="px-2 py-0.5 rounded-md bg-purple-500/20 border border-purple-500/35 text-purple-300 text-[10px] font-black">
              BenefitPay
            </span>
            <Wallet size={15} className="text-purple-400" />
          </div>
          <div className="mt-2.5 text-2xl font-black font-mono tabular-nums text-[#f8f9fa]">
            BD {formatBhd(breakdown.benefitPayTotal)}
          </div>
          <div className="mt-1 text-[11px] text-[#adb5bd]">Digital QR settlement</div>
        </div>

        <div className="bg-[#161416] border border-[#2b272a] rounded-2xl p-4">
          <div className="flex items-center justify-between">
            <span className="px-2 py-0.5 rounded-md bg-blue-500/20 border border-blue-500/35 text-blue-300 text-[10px] font-black">
              Card / Mada
            </span>
            <CreditCard size={15} className="text-blue-400" />
          </div>
          <div className="mt-2.5 text-2xl font-black font-mono tabular-nums text-[#f8f9fa]">
            BD {formatBhd(breakdown.cardTotal)}
          </div>
          <div className="mt-1 text-[11px] text-[#adb5bd]">Bank POS terminal sales</div>
        </div>

        <div className="bg-[#161416] border border-[#2b272a] rounded-2xl p-4">
          <div className="flex items-center justify-between">
            <span className="px-2 py-0.5 rounded-md bg-indigo-500/20 border border-indigo-500/35 text-indigo-300 text-[10px] font-black">
              Khata Credit Given
            </span>
            <BookOpen size={15} className="text-indigo-400" />
          </div>
          <div className="mt-2.5 text-2xl font-black font-mono tabular-nums text-[#f8f9fa]">
            BD {formatBhd(breakdown.khataCreditGiven)}
          </div>
          <div className="mt-1 text-[11px] text-[#adb5bd]">Billed to customer tabs</div>
        </div>

        <div className="bg-[#161416] border border-[#2b272a] rounded-2xl p-4">
          <div className="flex items-center justify-between">
            <span className="px-2 py-0.5 rounded-md bg-amber-500/20 border border-amber-500/35 text-amber-300 text-[10px] font-black">
              Wastage Loss
            </span>
            <AlertTriangle size={15} className="text-amber-400" />
          </div>
          <div className="mt-2.5 text-2xl font-black font-mono tabular-nums text-amber-300">
            BD {formatBhd(breakdown.wastageLoss)}
          </div>
          <div className="mt-1 text-[11px] text-[#adb5bd]">Gross Sales: BD {formatBhd(breakdown.totalSales)}</div>
        </div>
      </div>

      {/* Chronological Cash Movement Feed */}
      <div className="bg-[#161416] border border-[#2b272a] rounded-2xl overflow-hidden">
        <div className="p-4 border-b border-[#2b272a] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <h2 className="text-sm sm:text-base font-black text-[#f8f9fa]">
              Chronological Cash Movement Feed
            </h2>
            <span className="text-xs font-mono font-bold text-[#adb5bd]">
              ({filteredTransactions.length} entries)
            </span>
          </div>

          <div className="relative sm:w-72">
            <Search size={15} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[#adb5bd]" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search invoice, customer, note..."
              className="w-full h-11 pl-10 pr-3 rounded-xl bg-[#0b090a] border border-[#383336] text-xs sm:text-sm text-[#f8f9fa] placeholder-[#6c757d] focus:outline-none focus:border-emerald-500"
            />
          </div>
        </div>

        <div className="divide-y divide-[#2b272a]">
          {loading && transactions.length === 0 ? (
            <div className="p-8 text-center text-sm text-[#adb5bd] font-bold">
              Loading live drawer movements...
            </div>
          ) : filteredTransactions.length === 0 ? (
            <div className="p-8 text-center text-sm text-[#adb5bd]">
              No cash or ledger movements recorded for this selection.
            </div>
          ) : (
            filteredTransactions.map((tx, idx) => {
              const isOut = tx.direction === 'OUT';
              const tagLabel =
                tx.type === 'SALE'
                  ? `IN | ${String(tx.paymentType || 'CASH').toUpperCase()}`
                  : tx.type === 'KHATA_PAYMENT'
                    ? 'IN | KHATA'
                    : `OUT | ${tx.type}`;
              const tagClass = isOut
                ? 'bg-rose-500/20 border-rose-500/40 text-rose-300'
                : tx.type === 'KHATA_PAYMENT'
                  ? 'bg-amber-500/20 border-amber-500/40 text-amber-300'
                  : 'bg-emerald-500/20 border-emerald-500/40 text-emerald-300';

              return (
                <div
                  key={tx.id || `${idx}-${tx.rawDate}`}
                  className="px-4 py-3 flex items-center justify-between gap-3 hover:bg-[#1b181a] transition-colors"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="text-[11px] font-mono text-[#adb5bd] w-16 shrink-0">
                      {tx.time || tx.dateStr || '--:--'}
                    </div>
                    <span className={`px-2 py-0.5 rounded-md border text-[10px] font-black shrink-0 ${tagClass}`}>
                      {tagLabel}
                    </span>
                    <div className="text-xs sm:text-sm font-bold text-[#f8f9fa] truncate">
                      {tx.desc || tx.type}
                    </div>
                  </div>
                  <div
                    className={`text-sm sm:text-base font-black font-mono tabular-nums shrink-0 ${
                      isOut ? 'text-rose-400' : 'text-emerald-400'
                    }`}
                  >
                    {isOut ? '-' : '+'}BD {formatBhd(tx.amount)}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {showWastageModal && (
        <Suspense fallback={null}>
          <LogWastageModal
            apiBase={activeBaseUrl || apiBase}
            onClose={() => setShowWastageModal(false)}
            onSuccess={() => {
              setShowWastageModal(false);
              void loadMasterLedger();
              showToast('ok', 'Wastage logged and Master Cash Report updated.');
            }}
          />
        </Suspense>
      )}
    </OwnerPageShell>
  );
}
