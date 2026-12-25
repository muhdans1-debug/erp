import { useState, useEffect, useMemo, useCallback } from 'react';
import {
  Image as ImageIcon,
  Search,
  CheckCircle2,
  Printer,
  Download,
  X,
  ZoomIn,
  ZoomOut,
  AlertCircle,
  TrendingUp,
  TrendingDown,
  ShieldCheck,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import OwnerPageShell from './OwnerPageShell';
import {
  ownerFetchJson,
  formatBhd,
  type OwnerApiSourceLabel,
} from './ownerApiClient';
import { printExpenseVoucher } from '../utils/printer';

interface OwnerPnlAndBillsPageProps {
  apiBase?: string;
  storeName?: string;
  terminalLabel?: string;
  isShiftActive?: boolean;
  onBack: () => void;
  onLock?: () => void;
}

type PeriodKey = 'day' | 'month' | 'year' | 'all';
type OutflowTab = 'ALL' | 'NEEDS_APPROVAL' | 'SUPPLIERS' | 'OPERATING' | 'SALARIES' | 'PERSONAL';

const SUPPLIER_CATEGORIES = new Set(['SUPPLIER', 'PACKAGING']);
const SALARY_CATEGORIES = new Set(['SALARY']);

function resolvePhotoSrc(exp: any, activeBaseUrl: string): string | null {
  const candidate = [exp?.receiptPhotoUrl, exp?.billImageRef].find(
    (v) => typeof v === 'string' && /^(data:image\/|https?:\/\/|\/)/i.test(v.trim())
  )?.trim();
  if (!candidate) return null;
  if (candidate.startsWith('/') && activeBaseUrl) {
    return `${activeBaseUrl.replace(/\/+$/, '')}${candidate}`;
  }
  return candidate;
}

export default function OwnerPnlAndBillsPage({
  apiBase,
  storeName,
  terminalLabel,
  isShiftActive,
  onBack,
  onLock,
}: OwnerPnlAndBillsPageProps) {
  const [period, setPeriod] = useState<PeriodKey>('month');
  const [searchQuery, setSearchQuery] = useState('');
  const [outflowTab, setOutflowTab] = useState<OutflowTab>('ALL');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sourceLabel, setSourceLabel] = useState<OwnerApiSourceLabel>('LAN Master');
  const [activeBaseUrl, setActiveBaseUrl] = useState<string>(apiBase || '');
  const [financials, setFinancials] = useState<any>(null);
  const [vatReturn, setVatReturn] = useState<any>(null);
  const [showVatPanel, setShowVatPanel] = useState(false);

  const [previewExpense, setPreviewExpense] = useState<{ exp: any; photoSrc: string } | null>(null);
  const [zoomed, setZoomed] = useState(false);
  const [approvingId, setApprovingId] = useState<string | null>(null);
  const [actionToast, setActionToast] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const showActionToast = (type: 'ok' | 'err', text: string) => {
    setActionToast({ type, text });
    setTimeout(() => setActionToast(null), 3500);
  };

  useEffect(() => {
    if (!previewExpense) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPreviewExpense(null);
        setZoomed(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [previewExpense]);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [pnlRes, allExpRes] = await Promise.all([
        ownerFetchJson<any>(`/api/reports/pnl?period=${period}`, { apiBase }),
        ownerFetchJson<any>('/api/expenses?limit=150', { apiBase }).catch(() => null),
      ]);
      setSourceLabel(pnlRes.sourceLabel);
      setActiveBaseUrl(pnlRes.baseUrl);
      if (pnlRes.data?.success && pnlRes.data?.data) {
        const periodRows: any[] = Array.isArray(pnlRes.data.data.recentExpenses)
          ? pnlRes.data.data.recentExpenses
          : [];
        const allRows: any[] = Array.isArray(allExpRes?.data?.expenses)
          ? allExpRes.data.expenses
          : [];
        const mergedMap = new Map<string, any>();
        for (const r of [...periodRows, ...allRows]) {
          const idKey = String(r?.id ?? '');
          if (idKey && !mergedMap.has(idKey)) mergedMap.set(idKey, r);
        }
        const mergedRows = Array.from(mergedMap.values()).sort(
          (a, b) => new Date(b?.createdAt || 0).getTime() - new Date(a?.createdAt || 0).getTime()
        );
        setFinancials({
          ...pnlRes.data.data,
          recentExpenses: mergedRows.length > 0 ? mergedRows : periodRows,
          expensesCount: Math.max(Number(pnlRes.data.data.expensesCount || 0), mergedRows.length),
          auditMode: 'FULL_PNL',
        });
      } else {
        throw new Error(pnlRes.data?.error || 'Unexpected P&L payload');
      }

      // Non-blocking VAT fetch
      ownerFetchJson<any>('/api/reports/vat-return', { apiBase })
        .then((vatRes) => {
          if (vatRes.data?.success) setVatReturn(vatRes.data);
        })
        .catch(() => setVatReturn(null));
    } catch (pnlErr: any) {
      // Plan 1 / Plan 2 fallback: Combine real /api/reports/unified revenue + /api/expenses bill photos
      const unifiedRange = period === 'day' ? 'TODAY' : period === 'month' ? 'MONTH' : 'ALL';
      try {
        const [expRes, unifiedRes] = await Promise.all([
          ownerFetchJson<any>('/api/expenses?limit=150', { apiBase }),
          ownerFetchJson<any>(`/api/reports/unified?range=${unifiedRange}`, { apiBase }).catch(() => null),
        ]);
        setSourceLabel(expRes.sourceLabel);
        setActiveBaseUrl(expRes.baseUrl);
        const rows: any[] = Array.isArray(expRes.data?.expenses) ? expRes.data.expenses : [];
        const biz = rows
          .filter((r) => r.type !== 'PERSONAL')
          .reduce((s, r) => s + Number(r.amount || 0), 0);
        const pers = rows
          .filter((r) => r.type === 'PERSONAL')
          .reduce((s, r) => s + Number(r.amount || 0), 0);
        const totalRev = Number(unifiedRes?.data?.kpis?.sales || 0);
        const totalCogs = Number(unifiedRes?.data?.kpis?.cogs || 0);
        const grossProfit = unifiedRes?.data?.kpis
          ? Number(unifiedRes.data.kpis.grossProfit ?? (totalRev - totalCogs))
          : 0;
        setFinancials({
          totalRevenue: totalRev,
          totalCogs,
          grossProfit,
          grossMarginPct: totalRev > 0 ? (grossProfit / totalRev) * 100 : 0,
          businessExpenses: biz,
          operatingProfit: grossProfit - biz,
          personalWithdrawals: pers,
          netRetainedCash: grossProfit - biz - pers,
          expensesCount: rows.length,
          recentExpenses: rows,
          auditMode: 'STANDARD_AUDIT',
        });
        setVatReturn(null);
      } catch (fallbackErr: any) {
        setSourceLabel('Offline');
        setError(fallbackErr?.message || pnlErr?.message || 'Unable to load P&L or Cash Outflows');
      }
    } finally {
      setLoading(false);
    }
  }, [apiBase, period]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const expensesList: any[] = useMemo(
    () => (Array.isArray(financials?.recentExpenses) ? financials.recentExpenses : []),
    [financials]
  );

  const pendingApprovalCount = useMemo(
    () => expensesList.filter((exp) => resolvePhotoSrc(exp, activeBaseUrl) && !exp.approvedAt).length,
    [expensesList, activeBaseUrl]
  );

  const filteredOutflows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return expensesList.filter((exp) => {
      const cat = String(exp.category || '').toUpperCase();
      const isPersonal = exp.type === 'PERSONAL';
      const hasPhoto = Boolean(resolvePhotoSrc(exp, activeBaseUrl));
      const isApproved = Boolean(exp.approvedAt);

      if (outflowTab === 'NEEDS_APPROVAL' && (!hasPhoto || isApproved)) return false;
      if (outflowTab === 'PERSONAL' && !isPersonal) return false;
      if (outflowTab === 'SUPPLIERS' && (isPersonal || !SUPPLIER_CATEGORIES.has(cat))) return false;
      if (outflowTab === 'SALARIES' && (isPersonal || !SALARY_CATEGORIES.has(cat))) return false;
      if (
        outflowTab === 'OPERATING' &&
        (isPersonal || SUPPLIER_CATEGORIES.has(cat) || SALARY_CATEGORIES.has(cat))
      ) {
        return false;
      }

      if (!q) return true;
      const hay = `${exp.category || ''} ${exp.type || ''} ${exp.description || ''} ${exp.billImageRef || ''} ${exp.supplierName || ''} ${exp.recordedBy || ''} ${Number(exp.amount || 0).toFixed(3)}`.toLowerCase();
      return hay.includes(q);
    });
  }, [expensesList, searchQuery, outflowTab, activeBaseUrl]);

  const handleDownloadPhoto = (exp: any, photoSrc: string) => {
    try {
      const a = document.createElement('a');
      a.href = photoSrc;
      const safeCat = String(exp.category || 'bill').toLowerCase().replace(/[^a-z0-9_-]/g, '_');
      const safeRef = String(
        exp.billImageRef && !String(exp.billImageRef).startsWith('data:') ? exp.billImageRef : exp.id || Date.now()
      ).replace(/[^a-zA-Z0-9._-]/g, '_');
      a.download = `bill_${safeCat}_${safeRef}.jpg`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    } catch {
      window.open(photoSrc, '_blank');
    }
  };

  const handlePrintExpenseVoucher = async (exp: any) => {
    const ok = await printExpenseVoucher({
      voucherNo: String(exp.id || '').slice(-8).toUpperCase(),
      type: exp.type === 'PERSONAL' ? 'PERSONAL' : 'BUSINESS',
      category: String(exp.category || 'MISC'),
      amount: Number(exp.amount || 0),
      vatPaid: Number(exp.vatPaid || 0),
      description: exp.description || exp.supplierName || null,
      recordedBy: exp.recordedBy || 'Store Staff',
      billRef: exp.billImageRef && !String(exp.billImageRef).startsWith('data:') ? String(exp.billImageRef) : null,
      hasBillPhoto: Boolean(resolvePhotoSrc(exp, activeBaseUrl)),
      date: exp.createdAt,
      isReprint: true,
    });
    showActionToast(ok ? 'ok' : 'err', ok ? 'Sent expense voucher to printer.' : 'Printer unavailable or cancelled.');
  };

  const handleApproveBill = async (exp: any) => {
    if (!exp?.id || approvingId) return;
    setApprovingId(String(exp.id));
    try {
      const res = await ownerFetchJson<any>(`/api/expenses/${encodeURIComponent(String(exp.id))}/approve`, {
        apiBase,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ approvedBy: 'Owner' }),
      });
      const updated = res.data?.expense || {
        approvedBy: 'Owner',
        approvedAt: new Date().toISOString(),
      };
      setFinancials((prev: any) => {
        if (!prev?.recentExpenses) return prev;
        return {
          ...prev,
          recentExpenses: prev.recentExpenses.map((row: any) =>
            row.id === exp.id
              ? {
                  ...row,
                  approvedBy: updated.approvedBy || 'Owner',
                  approvedAt: updated.approvedAt || new Date().toISOString(),
                }
              : row
          ),
        };
      });
      setPreviewExpense((prev) =>
        prev && prev.exp.id === exp.id
          ? {
              ...prev,
              exp: {
                ...prev.exp,
                approvedBy: updated.approvedBy || 'Owner',
                approvedAt: updated.approvedAt || new Date().toISOString(),
              },
            }
          : prev
      );
      showActionToast('ok', `Approved bill (BD ${formatBhd(exp.amount)})`);
    } catch (err: any) {
      showActionToast('err', err?.message || 'Failed to approve bill on server');
    } finally {
      setApprovingId(null);
    }
  };

  const totalOutflows = Number(financials?.businessExpenses || 0) + Number(financials?.personalWithdrawals || 0);
  const parsedApiMargin = parseFloat(String(financials?.grossMarginPct ?? ''));
  const grossMarginPct = Number.isFinite(parsedApiMargin)
    ? parsedApiMargin
    : Number(financials?.totalRevenue || 0) > 0
      ? (Number(financials.grossProfit || 0) / Number(financials.totalRevenue)) * 100
      : 0;

  return (
    <OwnerPageShell
      title="P&L & Bill Photos"
      storeName={storeName}
      terminalLabel={terminalLabel}
      isShiftActive={isShiftActive}
      sourceLabel={sourceLabel}
      loading={loading}
      onRefresh={loadData}
      onBack={onBack}
      onLock={onLock}
      subheader={
        <div className="max-w-7xl mx-auto flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-hide">
            {(
              [
                { id: 'day', label: 'Today' },
                { id: 'month', label: 'This Month' },
                { id: 'year', label: 'This Year' },
                { id: 'all', label: 'All Time' },
              ] as const
            ).map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => setPeriod(p.id)}
                className={`btn-touch shrink-0 h-11 px-4 rounded-xl text-xs font-extrabold border cursor-pointer transition-colors ${
                  period === p.id
                    ? 'bg-emerald-500/20 border-emerald-500/60 text-emerald-300'
                    : 'bg-[#221f21] border-[#383336] text-[#adb5bd] hover:text-white'
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>

          <div className="relative sm:w-80">
            <Search size={15} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[#adb5bd]" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search bills, suppliers, ref..."
              className="w-full h-11 pl-10 pr-3 rounded-xl bg-[#0b090a] border border-[#383336] text-xs sm:text-sm text-[#f8f9fa] placeholder-[#6c757d] focus:outline-none focus:border-emerald-500"
            />
          </div>
        </div>
      }
    >
      {actionToast && (
        <div
          className={`rounded-xl px-4 py-3 text-xs font-bold border flex items-center justify-between ${
            actionToast.type === 'ok'
              ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
              : 'bg-rose-500/15 border-rose-500/40 text-rose-300'
          }`}
        >
          <span>{actionToast.text}</span>
          <button type="button" onClick={() => setActionToast(null)} className="cursor-pointer opacity-80 hover:opacity-100">
            <X size={15} />
          </button>
        </div>
      )}

      {error && (
        <div className="bg-rose-500/15 border border-rose-500/40 rounded-2xl p-4 flex items-center justify-between gap-3 text-rose-200 text-xs font-bold">
          <div className="flex items-center gap-2">
            <AlertCircle size={18} className="text-rose-400 shrink-0" />
            <span>{error}</span>
          </div>
          <button
            type="button"
            onClick={loadData}
            className="btn-touch h-10 px-4 rounded-xl bg-rose-600 hover:bg-rose-500 text-white font-black cursor-pointer shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {/* 4 Executive KPI Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-[#161416] border border-[#2b272a] border-t-2 border-t-blue-500 rounded-2xl p-4">
          <div className="flex items-center justify-between text-[11px] font-bold uppercase tracking-wider text-[#adb5bd]">
            <span>Total Revenue</span>
            <TrendingUp size={15} className="text-blue-400" />
          </div>
          <div className="mt-2 text-2xl sm:text-3xl font-black font-mono tabular-nums text-[#f8f9fa]">
            BD {formatBhd(financials?.totalRevenue)}
          </div>
          <div className="mt-1 text-[11px] text-[#adb5bd]">
            {financials?.auditMode === 'STANDARD_AUDIT' ? 'Live Register Sales' : 'Audited Sales Inflow'}
          </div>
        </div>

        <div className="bg-[#161416] border border-[#2b272a] border-t-2 border-t-emerald-500 rounded-2xl p-4">
          <div className="flex items-center justify-between text-[11px] font-bold uppercase tracking-wider text-[#adb5bd]">
            <span>Gross Profit ({grossMarginPct.toFixed(1)}%)</span>
            <TrendingUp size={15} className="text-emerald-400" />
          </div>
          <div className="mt-2 text-2xl sm:text-3xl font-black font-mono tabular-nums text-emerald-400">
            BD {formatBhd(financials?.grossProfit)}
          </div>
          <div className="mt-1 text-[11px] text-[#adb5bd]">
            COGS: BD {formatBhd(financials?.totalCogs)}
          </div>
          {financials?.costAccuracy && (
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              <span
                className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-black border ${
                  Number(financials.costAccuracy.pct ?? 100) >= 85
                    ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                    : Number(financials.costAccuracy.pct ?? 100) >= 60
                      ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                      : 'bg-rose-500/15 border-rose-500/40 text-rose-300'
                }`}
                title={`Verified: BD ${formatBhd(financials.costAccuracy.verifiedRevenue)} | Est: BD ${formatBhd(financials.costAccuracy.estimatedRevenue)} | No Cost: BD ${formatBhd(financials.costAccuracy.missingCostRevenue)}`}
              >
                Cost Accuracy: {Number(financials.costAccuracy.pct ?? 100).toFixed(0)}% Real
              </span>
              {(Number(financials.costAccuracy.estimatedRevenue || 0) > 0 || Number(financials.costAccuracy.missingCostRevenue || 0) > 0) && (
                <span className="text-[9.5px] text-[#adb5bd]">
                  Est {formatBhd(financials.costAccuracy.estimatedRevenue)} · 0-cost {formatBhd(financials.costAccuracy.missingCostRevenue)}
                </span>
              )}
            </div>
          )}
        </div>

        <div className="bg-[#161416] border border-[#2b272a] border-t-2 border-t-rose-500 rounded-2xl p-4">
          <div className="flex items-center justify-between text-[11px] font-bold uppercase tracking-wider text-[#adb5bd]">
            <span>Outflows &amp; Draws</span>
            <TrendingDown size={15} className="text-rose-400" />
          </div>
          <div className="mt-2 text-2xl sm:text-3xl font-black font-mono tabular-nums text-rose-400">
            BD {formatBhd(totalOutflows)}
          </div>
          <div className="mt-1 text-[11px] text-[#adb5bd]">
            {pendingApprovalCount} Pending Approval &bull; Biz: {formatBhd(financials?.businessExpenses)}
          </div>
        </div>

        <div className="bg-[#161416] border border-[#2b272a] border-t-2 border-t-teal-500 rounded-2xl p-4">
          <div className="flex items-center justify-between text-[11px] font-bold uppercase tracking-wider text-[#adb5bd]">
            <span>Net Retained Cash</span>
            <ShieldCheck size={15} className="text-teal-400" />
          </div>
          <div
            className={`mt-2 text-2xl sm:text-3xl font-black font-mono tabular-nums ${
              Number(financials?.netRetainedCash || 0) >= 0 ? 'text-teal-300' : 'text-rose-400'
            }`}
          >
            BD {formatBhd(financials?.netRetainedCash)}
          </div>
          <div className="mt-1 text-[11px] text-[#adb5bd]">
            Draws: BD {formatBhd(financials?.personalWithdrawals)}
          </div>
        </div>
      </div>

      {/* Collapsible NBR 10% VAT Return Card (Plan 3+ stores) */}
      {vatReturn && (
        <div className="shrink-0 relative bg-[#161416] border border-[#2b272a] rounded-2xl">
          <button
            type="button"
            onClick={() => setShowVatPanel((v) => !v)}
            className="w-full min-h-12 px-4 py-3 flex items-center justify-between gap-3 cursor-pointer hover:bg-[#1e1b1d] rounded-2xl"
          >
            <div className="flex items-center gap-2.5 text-left">
              <ShieldCheck size={17} className="text-emerald-400 shrink-0" />
              <span className="text-xs sm:text-sm font-black text-[#f8f9fa]">
                Bahrain NBR 10% VAT Quarter Estimate
              </span>
              <span className="px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 font-mono text-[11px] font-black">
                Net Due: BD {formatBhd(vatReturn.netVatDueToNBR)}
              </span>
            </div>
            {showVatPanel ? <ChevronUp size={16} className="text-[#adb5bd]" /> : <ChevronDown size={16} className="text-[#adb5bd]" />}
          </button>

          {showVatPanel && (
            <div className="px-4 pb-4 pt-2 border-t border-[#2b272a] grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
              <div className="bg-[#0b090a] border border-[#2b272a] rounded-xl p-3">
                <div className="text-[#adb5bd] font-bold">Output VAT (Sales)</div>
                <div className="mt-1 font-mono font-black text-base text-[#f8f9fa]">
                  BD {formatBhd(vatReturn.outputVatCollected)}
                </div>
              </div>
              <div className="bg-[#0b090a] border border-[#2b272a] rounded-xl p-3">
                <div className="text-[#adb5bd] font-bold">Input VAT (Bills/PO)</div>
                <div className="mt-1 font-mono font-black text-base text-emerald-400">
                  BD {formatBhd(vatReturn.inputVatPaid)}
                </div>
              </div>
              <div className="bg-[#0b090a] border border-[#2b272a] rounded-xl p-3">
                <div className="text-[#adb5bd] font-bold">Standard Rated Sales</div>
                <div className="mt-1 font-mono font-black text-base text-[#f8f9fa]">
                  BD {formatBhd(vatReturn.standardRatedSales)}
                </div>
              </div>
              <div className="bg-[#0b090a] border border-[#2b272a] rounded-xl p-3">
                <div className="text-[#adb5bd] font-bold">Zero Rated (0%)</div>
                <div className="mt-1 font-mono font-black text-base text-[#adb5bd]">
                  BD {formatBhd(vatReturn.zeroRatedSales)}
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Main Recent Cash Outflows & Bill Photo Inspection Queue */}
      <div className="bg-[#161416] border border-[#2b272a] rounded-2xl overflow-hidden">
        <div className="p-4 border-b border-[#2b272a] space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm sm:text-base font-black text-[#f8f9fa]">
              Recent Cash Outflows &amp; Bill Inspection
            </h2>
            <span className="text-xs font-mono font-bold text-[#adb5bd]">
              {filteredOutflows.length} of {financials?.expensesCount ?? expensesList.length} shown
            </span>
          </div>

          <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-hide">
            {(
              [
                { id: 'ALL', label: 'All Outflows' },
                { id: 'NEEDS_APPROVAL', label: 'Needs Approval', badge: pendingApprovalCount },
                { id: 'SUPPLIERS', label: 'Suppliers' },
                { id: 'OPERATING', label: 'Operating' },
                { id: 'SALARIES', label: 'Salaries' },
                { id: 'PERSONAL', label: 'Owner Draws' },
              ] as Array<{ id: OutflowTab; label: string; badge?: number }>
            ).map((tab) => {
              const active = outflowTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setOutflowTab(tab.id)}
                  className={`btn-touch shrink-0 h-11 px-3.5 rounded-xl text-xs font-extrabold border flex items-center gap-2 cursor-pointer transition-colors ${
                    active
                      ? 'bg-emerald-500/20 border-emerald-500/60 text-emerald-300'
                      : 'bg-[#221f21] border-[#383336] text-[#adb5bd] hover:text-white'
                  }`}
                >
                  <span>{tab.label}</span>
                  {typeof tab.badge === 'number' && tab.badge > 0 && (
                    <span className="px-1.5 py-0.5 rounded-full bg-amber-500 text-[#0b090a] font-black text-[10px] font-mono">
                      {tab.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        <div className="divide-y divide-[#2b272a]">
          {loading && !financials ? (
            <div className="p-8 text-center text-sm text-[#adb5bd] font-bold">Loading cash outflows &amp; bills...</div>
          ) : filteredOutflows.length === 0 ? (
            <div className="p-8 text-center text-sm text-[#adb5bd]">
              No matching outflows or bills found for this filter.
            </div>
          ) : (
            filteredOutflows.map((exp: any) => {
              const photoSrc = resolvePhotoSrc(exp, activeBaseUrl);
              const isPersonal = exp.type === 'PERSONAL';
              const isApproved = Boolean(exp.approvedAt);
              const textRef =
                typeof exp.billImageRef === 'string' &&
                exp.billImageRef.trim() &&
                !exp.billImageRef.startsWith('data:') &&
                exp.billImageRef.trim() !== photoSrc
                  ? exp.billImageRef.trim()
                  : null;

              return (
                <div
                  key={exp.id}
                  className="p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-[#1b181a] transition-colors"
                >
                  <div className="flex items-start gap-3 min-w-0">
                    {photoSrc ? (
                      <button
                        type="button"
                        onClick={() => {
                          setZoomed(false);
                          setPreviewExpense({ exp, photoSrc });
                        }}
                        className="w-12 h-12 rounded-xl overflow-hidden border border-[#383336] bg-[#0b090a] shrink-0 cursor-pointer"
                      >
                        <img src={photoSrc} alt="Receipt" className="w-full h-full object-cover" />
                      </button>
                    ) : (
                      <div className="w-12 h-12 rounded-xl border border-[#2b272a] bg-[#0b090a] text-[#6c757d] flex items-center justify-center shrink-0">
                        <ImageIcon size={18} />
                      </div>
                    )}

                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span
                          className={`px-2 py-0.5 rounded-md text-[10px] font-black uppercase ${
                            isPersonal
                              ? 'bg-amber-500/20 border border-amber-500/40 text-amber-300'
                              : 'bg-blue-500/20 border border-blue-500/40 text-blue-300'
                          }`}
                        >
                          {isPersonal ? 'OWNER DRAW' : `${exp.category || 'BUSINESS'} | BUSINESS`}
                        </span>
                        {isApproved && (
                          <span className="px-2 py-0.5 rounded-md bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 text-[10px] font-black flex items-center gap-1">
                            <CheckCircle2 size={11} /> Approved
                          </span>
                        )}
                      </div>
                      <div className="mt-1 text-sm font-black text-[#f8f9fa] truncate">
                        {exp.description || exp.supplierName || exp.category || 'Cash Outflow'}
                        {textRef ? ` — Ref: ${textRef}` : ''}
                      </div>
                      <div className="text-[11px] text-[#adb5bd] mt-0.5">
                        {exp.createdAt ? new Date(exp.createdAt).toLocaleString('en-GB') : ''} &bull;{' '}
                        {exp.recordedBy || 'Staff'}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center justify-between sm:justify-end gap-3 shrink-0">
                    <div className="text-right">
                      <div className="text-base sm:text-lg font-black font-mono tabular-nums text-rose-400">
                        - BD {formatBhd(exp.amount)}
                      </div>
                      {Number(exp.vatPaid || 0) > 0 && (
                        <div className="text-[10px] font-mono text-[#adb5bd]">
                          VAT: BD {formatBhd(exp.vatPaid)}
                        </div>
                      )}
                    </div>

                    <div className="flex items-center gap-2">
                      {photoSrc ? (
                        <button
                          type="button"
                          onClick={() => {
                            setZoomed(false);
                            setPreviewExpense({ exp, photoSrc });
                          }}
                          className={`btn-touch h-11 px-4 rounded-xl text-xs font-black border cursor-pointer flex items-center gap-1.5 ${
                            isApproved
                              ? 'bg-[#221f21] border-[#383336] text-[#f8f9fa] hover:bg-[#2d292c]'
                              : 'bg-emerald-600 hover:bg-emerald-500 border-emerald-500 text-white'
                          }`}
                        >
                          <ImageIcon size={15} />
                          <span>{isApproved ? 'View Bill' : 'View & Approve'}</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => void handlePrintExpenseVoucher(exp)}
                          className="btn-touch h-11 px-3.5 rounded-xl bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] text-xs font-bold text-[#f8f9fa] flex items-center gap-1.5 cursor-pointer"
                        >
                          <Printer size={15} />
                          <span>Voucher</span>
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Crisp Dark Bill Photo Inspection Modal (Zero Backdrop Blur) */}
      {previewExpense && (
        <div
          className="fixed inset-0 z-50 bg-black/90 flex items-center justify-center p-3 sm:p-6"
          onClick={() => {
            setPreviewExpense(null);
            setZoomed(false);
          }}
        >
          <div
            className="w-full max-w-3xl bg-[#161416] border border-[#383336] rounded-2xl overflow-hidden shadow-2xl flex flex-col max-h-[92vh]"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div className="px-4 py-3 bg-[#161416] border-b border-[#2b272a] flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="px-2.5 py-0.5 rounded-full bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 font-mono text-[11px] font-black">
                    {String(previewExpense.exp.category || 'EXPENSE').toUpperCase()} - BD {formatBhd(previewExpense.exp.amount)}
                    {Number(previewExpense.exp.vatPaid || 0) > 0
                      ? ` (VAT BD ${formatBhd(previewExpense.exp.vatPaid)})`
                      : ''}
                  </span>
                </div>
                <h3 className="text-base font-black text-[#f8f9fa] mt-1">Bill Photo Inspection</h3>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => setZoomed((z) => !z)}
                  className="btn-touch h-10 px-3 rounded-xl bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] text-xs font-bold text-[#f8f9fa] flex items-center gap-1.5 cursor-pointer"
                >
                  {zoomed ? <ZoomOut size={15} /> : <ZoomIn size={15} />}
                  <span>{zoomed ? '1x Fit' : '2x Zoom'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setPreviewExpense(null);
                    setZoomed(false);
                  }}
                  className="btn-touch w-10 h-10 rounded-xl bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] text-[#f8f9fa] flex items-center justify-center cursor-pointer"
                  aria-label="Close inspection modal"
                >
                  <X size={18} />
                </button>
              </div>
            </div>

            {/* Inspection Stage */}
            <div className="flex-1 bg-[#0b090a] overflow-auto p-4 flex items-center justify-center">
              <img
                src={previewExpense.photoSrc}
                alt="Supplier Bill Photo"
                className={`rounded-lg transition-transform duration-150 ${
                  zoomed ? 'scale-150 cursor-zoom-out' : 'max-h-[58vh] object-contain cursor-zoom-in'
                }`}
                onClick={() => setZoomed((z) => !z)}
              />
            </div>

            {/* Modal Touch Action Footer */}
            <div className="p-3.5 bg-[#161416] border-t border-[#2b272a] flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handlePrintExpenseVoucher(previewExpense.exp)}
                  className="btn-touch h-11 px-4 rounded-xl bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] text-xs font-bold text-[#f8f9fa] flex items-center gap-1.5 cursor-pointer"
                >
                  <Printer size={15} />
                  <span>Print Voucher</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleDownloadPhoto(previewExpense.exp, previewExpense.photoSrc)}
                  className="btn-touch h-11 px-4 rounded-xl bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] text-xs font-bold text-[#f8f9fa] flex items-center gap-1.5 cursor-pointer"
                >
                  <Download size={15} />
                  <span>Download</span>
                </button>
              </div>

              <div className="flex items-center gap-2 ml-auto">
                <button
                  type="button"
                  disabled={Boolean(previewExpense.exp.approvedAt) || approvingId === String(previewExpense.exp.id)}
                  onClick={() => void handleApproveBill(previewExpense.exp)}
                  className={`btn-touch h-11 px-5 rounded-xl text-xs font-black flex items-center gap-1.5 cursor-pointer ${
                    previewExpense.exp.approvedAt
                      ? 'bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 cursor-default'
                      : 'bg-emerald-600 hover:bg-emerald-500 text-white'
                  }`}
                >
                  <CheckCircle2 size={16} />
                  <span>
                    {previewExpense.exp.approvedAt
                      ? 'Approved ✓'
                      : approvingId === String(previewExpense.exp.id)
                        ? 'Approving...'
                        : `Approve Bill (BD ${formatBhd(previewExpense.exp.amount)})`}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setPreviewExpense(null);
                    setZoomed(false);
                  }}
                  className="btn-touch h-11 px-4 rounded-xl bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] text-xs font-bold text-[#f8f9fa] cursor-pointer"
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </OwnerPageShell>
  );
}
