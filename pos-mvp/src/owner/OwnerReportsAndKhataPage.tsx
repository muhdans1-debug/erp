import { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Search,
  Download,
  Calendar,
  TrendingUp,
  Wallet,
  BookOpen,
  AlertTriangle,
  Printer,
  FileText,
  Users,
  X,
  CheckCircle2,
  Clock,
  ShieldAlert,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import OwnerPageShell from './OwnerPageShell';
import {
  ownerFetchJson,
  formatBhd,
  downloadCsvFile,
  type OwnerApiSourceLabel,
} from './ownerApiClient';
import { printKhataStatement, printKhataPaymentReceipt } from '../utils/printer';

interface OwnerReportsAndKhataPageProps {
  apiBase?: string;
  storeName?: string;
  terminalLabel?: string;
  isShiftActive?: boolean;
  onBack: () => void;
  onLock?: () => void;
}

type MainTab = 'SALES' | 'KHATA' | 'MESS';
type RangeKey = 'TODAY' | 'YESTERDAY' | 'WEEK' | 'MONTH' | 'CUSTOM';
type TxFilter = 'ALL' | 'SALE' | 'CASH' | 'BENEFIT' | 'CARD' | 'KHATA' | 'KHATA_PAYMENT' | 'EXPENSE' | 'WASTAGE';
type KhataAgingFilter = 'ALL' | 'CURRENT' | 'WARNING' | 'DELINQUENT' | 'OVER_LIMIT';

interface KhataCustomerRow {
  id: string;
  name: string;
  phone?: string;
  cpr?: string;
  batchNo?: string;
  cardUid?: string;
  currentBalance: number;
  creditLimit?: number;
  isStale?: boolean;
  isOverLimit?: boolean;
  daysSinceLastActivity?: number;
  agingRisk?: string;
  messGroupName?: string | null;
  mess_id?: string | null;
}

export default function OwnerReportsAndKhataPage({
  apiBase,
  storeName = 'Layali Supermarket',
  terminalLabel,
  isShiftActive,
  onBack,
  onLock,
}: OwnerReportsAndKhataPageProps) {
  const todayIso = useMemo(() => new Date().toISOString().slice(0, 10), []);
  const [activeTab, setActiveTab] = useState<MainTab>('KHATA');
  const [sourceLabel, setSourceLabel] = useState<OwnerApiSourceLabel>('LAN Master');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Tab 1: Sales & Tenders State
  const [range, setRange] = useState<RangeKey>('TODAY');
  const [startDate, setStartDate] = useState(todayIso);
  const [endDate, setEndDate] = useState(todayIso);
  const [txFilter, setTxFilter] = useState<TxFilter>('ALL');
  const [txSearch, setTxSearch] = useState('');
  const [salesKpis, setSalesKpis] = useState({
    sales: 0,
    expenses: 0,
    khataCollected: 0,
    wastageLoss: 0,
    grossProfit: 0,
    netCash: 0,
  });
  const [transactions, setTransactions] = useState<any[]>([]);

  // Tab 2: Khata Ledger State
  const [customers, setCustomers] = useState<KhataCustomerRow[]>([]);
  const [agingReport, setAgingReport] = useState<any>(null);
  const [khataFilter, setKhataFilter] = useState<KhataAgingFilter>('ALL');
  const [khataSearch, setKhataSearch] = useState('');

  // Customer Statement Modal State
  const [statementCustomer, setStatementCustomer] = useState<KhataCustomerRow | null>(null);
  const [statementRows, setStatementRows] = useState<any[]>([]);
  const [statementLoading, setStatementLoading] = useState(false);

  // Settle Payment Modal State
  const [settlingCustomer, setSettlingCustomer] = useState<KhataCustomerRow | null>(null);
  const [settleAmount, setSettleAmount] = useState('');
  const [settleMethod, setSettleMethod] = useState<'CASH' | 'BENEFIT_PAY' | 'CARD'>('CASH');
  const [settlingBusy, setSettlingBusy] = useState(false);

  // Tab 3: Mess Groups State
  const [messGroups, setMessGroups] = useState<any[]>([]);
  const [messSearch, setMessSearch] = useState('');
  const [expandedMessId, setExpandedMessId] = useState<string | null>(null);

  const showToast = (type: 'ok' | 'err', text: string) => {
    setToastMsg({ type, text });
    setTimeout(() => setToastMsg(null), 3500);
  };

  const loadSalesReport = useCallback(async () => {
    if (range === 'CUSTOM' && (!startDate || !endDate)) return;
    setLoading(true);
    setError(null);
    const params = new URLSearchParams({ range });
    if (range === 'CUSTOM') {
      params.set('startDate', startDate);
      params.set('endDate', endDate);
    }
    try {
      const res = await ownerFetchJson<any>(`/api/reports/unified?${params.toString()}`, { apiBase });
      setSourceLabel(res.sourceLabel);
      setSalesKpis({
        sales: Number(res.data?.kpis?.sales || 0),
        expenses: Number(res.data?.kpis?.expenses || 0),
        khataCollected: Number(res.data?.kpis?.khataCollected || 0),
        wastageLoss: Number(res.data?.kpis?.wastageLoss || 0),
        grossProfit: Number(res.data?.kpis?.grossProfit || 0),
        netCash: Number(res.data?.kpis?.netCash || 0),
      });
      setTransactions(Array.isArray(res.data?.transactions) ? res.data.transactions : []);
    } catch (err: any) {
      setSourceLabel('Offline');
      setError(err?.message || 'Unable to load sales transactions.');
    } finally {
      setLoading(false);
    }
  }, [apiBase, range, startDate, endDate]);

  const loadKhataAndMess = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [ledgerRes, agingRes, messRes] = await Promise.all([
        ownerFetchJson<any>('/khata/ledger?sort=highest', { apiBase }),
        ownerFetchJson<any>('/api/khata/aging-report', { apiBase }).catch(() => null),
        ownerFetchJson<any>('/api/nfc/mess-groups', { apiBase }).catch(() => null),
      ]);
      setSourceLabel(ledgerRes.sourceLabel);

      const rawCusts = Array.isArray(ledgerRes.data?.customers)
        ? ledgerRes.data.customers
        : Array.isArray(ledgerRes.data)
          ? ledgerRes.data
          : [];

      const mapped: KhataCustomerRow[] = rawCusts.map((c: any) => ({
        id: String(c.id),
        name: String(c.name || 'Customer'),
        phone: c.phone ? String(c.phone) : undefined,
        cpr: c.cpr ? String(c.cpr) : undefined,
        batchNo: c.batchNo ? String(c.batchNo) : undefined,
        cardUid: c.cardUid ? String(c.cardUid) : undefined,
        currentBalance: Number(c.currentBalance ?? c.balance ?? 0),
        creditLimit:
          c.creditLimit !== undefined
            ? Number(c.creditLimit)
            : c.credit_limit !== undefined
              ? Number(c.credit_limit)
              : undefined,
        isStale: Boolean(c.isStale),
        isOverLimit: Boolean(c.isOverLimit),
        daysSinceLastActivity:
          c.maxDebtAgeDays !== undefined
            ? Number(c.maxDebtAgeDays)
            : c.daysSinceLastPayment !== undefined
              ? Number(c.daysSinceLastPayment)
              : c.daysSinceLastActivity !== undefined
                ? Number(c.daysSinceLastActivity)
                : undefined,
        agingRisk: c.agingRisk ? String(c.agingRisk).toUpperCase() : undefined,
        messGroupName: c.messGroupName || c.messName || c.mess_name || null,
        mess_id: c.mess_id || null,
      }));
      setCustomers(mapped);

      if (agingRes?.data?.report) setAgingReport(agingRes.data.report);
      else if (agingRes?.data?.bucketCurrent !== undefined) setAgingReport(agingRes.data);

      const rawGroups =
        messRes?.data?.messGroups ||
        messRes?.data?.groups ||
        (Array.isArray(messRes?.data) ? messRes.data : []);
      setMessGroups(Array.isArray(rawGroups) ? rawGroups : []);
    } catch (err: any) {
      setSourceLabel('Offline');
      setError(err?.message || 'Unable to load Khata Ledger.');
    } finally {
      setLoading(false);
    }
  }, [apiBase]);

  const handleRefresh = useCallback(() => {
    if (activeTab === 'SALES') {
      void loadSalesReport();
    } else {
      void loadKhataAndMess();
    }
  }, [activeTab, loadSalesReport, loadKhataAndMess]);

  useEffect(() => {
    void loadKhataAndMess();
  }, [loadKhataAndMess]);

  useEffect(() => {
    if (activeTab === 'SALES') {
      void loadSalesReport();
    }
  }, [activeTab, loadSalesReport]);

  // Filtered Transactions
  const filteredTransactions = useMemo(() => {
    const q = txSearch.trim().toLowerCase();
    return transactions.filter((tx) => {
      if (txFilter !== 'ALL') {
        const pay = String(tx.paymentType || '').toUpperCase();
        if (txFilter === 'CASH' && !(tx.type === 'SALE' && !pay.includes('CREDIT') && !pay.includes('KHATA') && !pay.includes('BENEFIT') && !pay.includes('CARD'))) return false;
        if (txFilter === 'BENEFIT' && !pay.includes('BENEFIT')) return false;
        if (txFilter === 'CARD' && !pay.includes('CARD')) return false;
        if (txFilter === 'KHATA' && !(tx.type === 'SALE' && (pay.includes('KHATA') || pay.includes('CREDIT')))) return false;
        if (
          (txFilter === 'SALE' || txFilter === 'KHATA_PAYMENT' || txFilter === 'EXPENSE' || txFilter === 'WASTAGE') &&
          tx.type !== txFilter
        ) {
          return false;
        }
      }
      if (!q) return true;
      return `${tx.desc || ''} ${tx.customerName || ''} ${tx.messName || ''} ${tx.invoiceNo || ''} ${tx.paymentType || ''}`
        .toLowerCase()
        .includes(q);
    });
  }, [transactions, txFilter, txSearch]);

  // Khata KPI calculations
  const khataMetrics = useMemo(() => {
    const totalMarketCredit = customers.reduce(
      (sum, c) => sum + (c.currentBalance > 0 ? c.currentBalance : 0),
      0
    );
    const healthy = customers.filter(
      (c) => c.currentBalance > 0 && (c.daysSinceLastActivity ?? 0) <= 30 && c.agingRisk !== 'WARNING' && c.agingRisk !== 'CRITICAL'
    );
    const warning = customers.filter(
      (c) =>
        c.currentBalance > 0 &&
        (c.agingRisk === 'WARNING' || ((c.daysSinceLastActivity ?? 0) > 30 && (c.daysSinceLastActivity ?? 0) <= 60)) &&
        c.agingRisk !== 'CRITICAL'
    );
    const overdue = customers.filter(
      (c) =>
        c.currentBalance > 0 &&
        (c.agingRisk === 'CRITICAL' || c.agingRisk === 'DELINQUENT' || (c.daysSinceLastActivity ?? 0) > 60)
    );
    return {
      totalMarketCredit,
      healthyCount: agingReport?.healthyCount ?? healthy.length,
      healthyTotal: agingReport?.bucketCurrent ?? healthy.reduce((s, c) => s + c.currentBalance, 0),
      warningCount: agingReport?.warningCount ?? warning.length,
      warningTotal: agingReport?.bucketWarning ?? warning.reduce((s, c) => s + c.currentBalance, 0),
      overdueCount: agingReport?.delinquentCount ?? overdue.length,
      overdueTotal: agingReport?.bucketDelinquent ?? overdue.reduce((s, c) => s + c.currentBalance, 0),
    };
  }, [customers, agingReport]);

  const filteredCustomers = useMemo(() => {
    const q = khataSearch.trim().toLowerCase();
    return customers.filter((c) => {
      const days = c.daysSinceLastActivity ?? 0;
      const risk = c.agingRisk || '';
      if (khataFilter === 'CURRENT') {
        if (c.currentBalance <= 0 || days > 30 || risk === 'WARNING' || risk === 'CRITICAL') return false;
      } else if (khataFilter === 'WARNING') {
        if (c.currentBalance <= 0 || !((risk === 'WARNING' || (days > 30 && days <= 60)) && risk !== 'CRITICAL')) return false;
      } else if (khataFilter === 'DELINQUENT') {
        if (c.currentBalance <= 0 || !(risk === 'CRITICAL' || risk === 'DELINQUENT' || days > 60)) return false;
      } else if (khataFilter === 'OVER_LIMIT') {
        if (!c.isOverLimit) return false;
      }

      if (!q) return true;
      return `${c.name} ${c.phone || ''} ${c.cpr || ''} ${c.batchNo || ''} ${c.cardUid || ''} ${c.messGroupName || ''}`
        .toLowerCase()
        .includes(q);
    });
  }, [customers, khataFilter, khataSearch]);

  const filteredMessGroups = useMemo(() => {
    const q = messSearch.trim().toLowerCase();
    if (!q) return messGroups;
    return messGroups.filter((g) => {
      const nameMatch = String(g.group_name || g.name || '').toLowerCase().includes(q);
      const memberMatch = Array.isArray(g.members) && g.members.some((m: any) => String(m.name || '').toLowerCase().includes(q));
      return nameMatch || memberMatch;
    });
  }, [messGroups, messSearch]);

  const openCustomerStatement = async (customer: KhataCustomerRow, autoPrint = false) => {
    setStatementCustomer(customer);
    setStatementLoading(true);
    setStatementRows([]);
    try {
      const res = await ownerFetchJson<any>(`/api/khata/${encodeURIComponent(customer.id)}/statement?pos=true`, {
        apiBase,
      });
      const rawList = Array.isArray(res.data?.statement)
        ? res.data.statement
        : Array.isArray(res.data?.entries)
          ? res.data.entries
          : Array.isArray(res.data?.sales)
            ? res.data.sales
            : [];
      setStatementRows(rawList);
      const latestBal = Number(res.data?.customer?.currentBalance ?? customer.currentBalance ?? 0);
      if (autoPrint) {
        await printKhataStatement({
          shopName: `${storeName.toUpperCase()} - KHATA`,
          customerName: customer.name,
          customerPhone: customer.phone || null,
          customerCpr: customer.cpr || null,
          statement: rawList,
          currentBalance: latestBal,
        });
        showToast('ok', `Sent statement for ${customer.name} to printer.`);
      }
    } catch (err: any) {
      showToast('err', err?.message || 'Could not load customer statement');
    } finally {
      setStatementLoading(false);
    }
  };

  const handleSettlePayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!settlingCustomer || settlingBusy) return;
    const amt = parseFloat(settleAmount);
    if (!Number.isFinite(amt) || amt <= 0) {
      showToast('err', 'Enter a valid settlement amount greater than BD 0.000.');
      return;
    }

    setSettlingBusy(true);
    try {
      const idemKey = `owner_settle_${settlingCustomer.id}_${Math.round(amt * 1000)}_${Date.now()}`;
      const res = await ownerFetchJson<any>('/api/khata/pay', {
        apiBase,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customerId: settlingCustomer.id,
          amount: amt,
          paymentMethod: settleMethod,
          reference: `${settleMethod === 'BENEFIT_PAY' ? 'BenefitPay' : settleMethod === 'CARD' ? 'Card' : 'Cash'} Owner Settlement`,
          idempotencyKey: idemKey,
        }),
      });
      const newBalance = Number(
        res.data?.newBalance ?? Math.max(0, settlingCustomer.currentBalance - amt)
      );
      await printKhataPaymentReceipt({
        customerName: settlingCustomer.name,
        customerPhone: settlingCustomer.phone || null,
        amountPaid: amt,
        previousBalance: settlingCustomer.currentBalance,
        newBalance,
        paymentMethod: settleMethod,
      }).catch(() => {});

      const settledName = settlingCustomer.name;
      setSettlingCustomer(null);
      setSettleAmount('');
      await loadKhataAndMess();
      showToast('ok', `Settled BD ${formatBhd(amt)} for ${settledName}. New bal: BD ${formatBhd(newBalance)}.`);
    } catch (err: any) {
      showToast('err', err?.message || 'Settlement failed.');
    } finally {
      setSettlingBusy(false);
    }
  };

  const handlePrintMessGroupStatement = async (group: any) => {
    const members = Array.isArray(group.members) ? group.members : [];
    const totalBal = Number(group.totalBalance ?? group.balance ?? 0);
    await printKhataStatement({
      shopName: `${storeName.toUpperCase()} - MESS STATEMENT`,
      customerName: group.group_name || group.name || 'Mess Group',
      statement: Array.isArray(group.messLedger) ? group.messLedger : [],
      currentBalance: totalBal,
      isMessStatement: true,
      messGroup: {
        group_name: group.group_name || group.name || 'Mess Group',
        memberCount: Number(group.memberCount || members.length || 0),
        totalBalance: totalBal,
        equalSplitShare: Number(group.equalSplitShare ?? totalBal / Math.max(1, members.length)),
        members,
      },
    });
    showToast('ok', 'Sent Mess Group statement to printer.');
  };

  const handleExportActiveCsv = () => {
    const safeStore = storeName.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    if (activeTab === 'SALES') {
      downloadCsvFile(
        `${safeStore}-sales-tenders-${range.toLowerCase()}.csv`,
        ['Date', 'Time', 'Type', 'Payment', 'Description', 'Direction', 'Amount (BD)'],
        filteredTransactions.map((tx) => [
          tx.dateStr || '',
          tx.time || '',
          tx.type,
          tx.paymentType || '-',
          tx.desc || '',
          tx.direction,
          formatBhd(tx.amount),
        ])
      );
    } else if (activeTab === 'KHATA') {
      downloadCsvFile(
        `${safeStore}-khata-ledger.csv`,
        ['Name', 'Phone', 'Mess Group', 'Debt Age (Days)', 'Balance (BD)', 'Credit Limit (BD)'],
        filteredCustomers.map((c) => [
          c.name,
          c.phone || '-',
          c.messGroupName || '-',
          c.daysSinceLastActivity ?? 0,
          formatBhd(c.currentBalance),
          c.creditLimit !== undefined ? formatBhd(c.creditLimit) : '-',
        ])
      );
    } else {
      downloadCsvFile(
        `${safeStore}-mess-groups.csv`,
        ['Group Name', 'Members', 'Total Balance (BD)', 'Equal Split (BD)'],
        filteredMessGroups.map((g) => [
          g.group_name || g.name || 'Mess Group',
          Number(g.memberCount || g.members?.length || 0),
          formatBhd(g.totalBalance ?? g.balance ?? 0),
          formatBhd(g.equalSplitShare ?? 0),
        ])
      );
    }
    showToast('ok', 'Exported CSV file.');
  };

  return (
    <OwnerPageShell
      title="Reports & Khata Ledger"
      storeName={storeName}
      terminalLabel={terminalLabel}
      isShiftActive={isShiftActive}
      sourceLabel={sourceLabel}
      loading={loading}
      onRefresh={handleRefresh}
      onBack={onBack}
      onLock={onLock}
      headerActions={
        <button
          type="button"
          onClick={handleExportActiveCsv}
          className="btn-touch h-11 px-3.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-black flex items-center gap-1.5 cursor-pointer"
        >
          <Download size={15} />
          <span className="hidden sm:inline">Export CSV</span>
        </button>
      }
      subheader={
        <div className="max-w-7xl mx-auto grid grid-cols-3 gap-2">
          {(
            [
              { id: 'SALES', label: 'Sales & Tenders' },
              { id: 'KHATA', label: 'Customer Khata Ledger' },
              { id: 'MESS', label: 'Mess Groups & Companies' },
            ] as const
          ).map((t) => {
            const active = activeTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setActiveTab(t.id)}
                className={`btn-touch h-12 px-3 rounded-xl text-xs sm:text-sm font-black border cursor-pointer transition-colors truncate ${
                  active
                    ? 'bg-purple-500/20 border-emerald-400/70 text-[#f8f9fa]'
                    : 'bg-[#221f21] border-[#383336] text-[#adb5bd] hover:text-white'
                }`}
              >
                {t.label}
              </button>
            );
          })}
        </div>
      }
      footer={
        activeTab === 'KHATA' ? (
          <div className="max-w-7xl mx-auto flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2 text-[#adb5bd]">
              <Printer size={15} className="text-purple-400 shrink-0" />
              <span>58mm / 80mm Thermal Statement &amp; Settlement Printer Ready</span>
            </div>
            <span className="font-mono font-bold text-[#f8f9fa]">
              Showing {filteredCustomers.length} of {customers.length} accounts
            </span>
          </div>
        ) : undefined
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
          <span>{error}</span>
          <button
            type="button"
            onClick={handleRefresh}
            className="btn-touch h-10 px-4 rounded-xl bg-rose-600 text-white font-black cursor-pointer shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {/* TAB 1: SALES & TENDERS */}
      {activeTab === 'SALES' && (
        <div className="space-y-4">
          <div className="bg-[#161416] border border-[#2b272a] rounded-2xl p-3 flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-hide">
              {(
                [
                  ['TODAY', 'Today'],
                  ['YESTERDAY', 'Yesterday'],
                  ['WEEK', '7 Days'],
                  ['MONTH', 'This Month'],
                  ['CUSTOM', 'Custom Dates'],
                ] as Array<[RangeKey, string]>
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setRange(key)}
                  className={`btn-touch shrink-0 h-11 px-3.5 rounded-xl text-xs font-extrabold border cursor-pointer ${
                    range === key
                      ? 'bg-emerald-500/20 border-emerald-500/60 text-emerald-300'
                      : 'bg-[#221f21] border-[#383336] text-[#adb5bd] hover:text-white'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {range === 'CUSTOM' && (
              <div className="flex items-center gap-1.5 bg-[#0b090a] border border-[#383336] rounded-xl px-2.5 h-11">
                <Calendar size={14} className="text-emerald-400" />
                <input
                  type="date"
                  value={startDate}
                  onChange={(e) => setStartDate(e.target.value)}
                  className="bg-transparent text-xs font-mono text-white focus:outline-none"
                />
                <span className="text-[#6c757d] text-xs">to</span>
                <input
                  type="date"
                  value={endDate}
                  onChange={(e) => setEndDate(e.target.value)}
                  className="bg-transparent text-xs font-mono text-white focus:outline-none"
                />
              </div>
            )}
          </div>

          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="bg-[#161416] border border-[#2b272a] rounded-2xl p-4">
              <div className="flex items-center justify-between text-xs font-bold text-[#adb5bd]">
                <span>Total Sales</span>
                <TrendingUp size={15} className="text-emerald-400" />
              </div>
              <div className="mt-2 text-2xl font-black font-mono text-emerald-400">
                BD {formatBhd(salesKpis.sales)}
              </div>
            </div>
            <div className="bg-[#161416] border border-[#2b272a] rounded-2xl p-4">
              <div className="flex items-center justify-between text-xs font-bold text-[#adb5bd]">
                <span>Net Cash Drawer</span>
                <Wallet size={15} className="text-blue-400" />
              </div>
              <div className="mt-2 text-2xl font-black font-mono text-[#f8f9fa]">
                BD {formatBhd(salesKpis.netCash)}
              </div>
            </div>
            <div className="bg-[#161416] border border-[#2b272a] rounded-2xl p-4">
              <div className="flex items-center justify-between text-xs font-bold text-[#adb5bd]">
                <span>Khata Collections</span>
                <BookOpen size={15} className="text-amber-400" />
              </div>
              <div className="mt-2 text-2xl font-black font-mono text-amber-300">
                BD {formatBhd(salesKpis.khataCollected)}
              </div>
            </div>
            <div className="bg-[#161416] border border-[#2b272a] rounded-2xl p-4">
              <div className="flex items-center justify-between text-xs font-bold text-[#adb5bd]">
                <span>Expenses &amp; Waste</span>
                <AlertTriangle size={15} className="text-rose-400" />
              </div>
              <div className="mt-2 text-2xl font-black font-mono text-rose-400">
                BD {formatBhd(salesKpis.expenses + salesKpis.wastageLoss)}
              </div>
            </div>
          </div>

          <div className="bg-[#161416] border border-[#2b272a] rounded-2xl p-3 flex flex-col lg:flex-row lg:items-center justify-between gap-2.5">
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
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setTxFilter(k)}
                  className={`btn-touch shrink-0 h-10 px-3 rounded-xl text-xs font-bold border cursor-pointer ${
                    txFilter === k
                      ? 'bg-purple-500/20 border-purple-500/60 text-purple-300'
                      : 'bg-[#221f21] border-[#383336] text-[#adb5bd] hover:text-white'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="relative sm:w-72">
              <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-[#adb5bd]" />
              <input
                type="text"
                value={txSearch}
                onChange={(e) => setTxSearch(e.target.value)}
                placeholder="Search invoice, customer..."
                className="w-full h-11 pl-9 pr-3 rounded-xl bg-[#0b090a] border border-[#383336] text-xs text-white focus:outline-none focus:border-emerald-500"
              />
            </div>
          </div>

          <div className="bg-[#161416] border border-[#2b272a] rounded-2xl divide-y divide-[#2b272a]">
            {filteredTransactions.length === 0 ? (
              <div className="p-8 text-center text-sm text-[#adb5bd]">No transactions found.</div>
            ) : (
              filteredTransactions.map((tx, idx) => (
                <div key={tx.id || idx} className="px-4 py-3 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-xs sm:text-sm font-bold text-[#f8f9fa] truncate">{tx.desc}</div>
                    <div className="text-[11px] font-mono text-[#adb5bd]">
                      {tx.dateStr} {tx.time} &bull; {tx.paymentType || tx.type}
                    </div>
                  </div>
                  <div
                    className={`text-sm sm:text-base font-black font-mono tabular-nums shrink-0 ${
                      tx.direction === 'OUT' ? 'text-rose-400' : 'text-emerald-400'
                    }`}
                  >
                    {tx.direction === 'OUT' ? '-' : '+'}BD {formatBhd(tx.amount)}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* TAB 2: CUSTOMER KHATA LEDGER */}
      {activeTab === 'KHATA' && (
        <div className="space-y-4">
          {/* Debt Aging Radar KPI Strip */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <button
              type="button"
              onClick={() => setKhataFilter('ALL')}
              className={`btn-touch text-left bg-[#161416] border rounded-2xl p-4 cursor-pointer transition-colors ${
                khataFilter === 'ALL' ? 'border-[#f8f9fa]/60' : 'border-[#2b272a]'
              }`}
            >
              <div className="flex items-center justify-between text-xs font-bold text-[#adb5bd]">
                <span>Total Market Credit</span>
                <Users size={15} className="text-[#adb5bd]" />
              </div>
              <div className="mt-2 text-2xl font-black font-mono text-amber-200">
                BD {formatBhd(khataMetrics.totalMarketCredit)}
              </div>
              <div className="mt-1 text-[11px] text-[#adb5bd]">All Time</div>
            </button>

            <button
              type="button"
              onClick={() => setKhataFilter('CURRENT')}
              className={`btn-touch text-left bg-[#161416] border rounded-2xl p-4 cursor-pointer transition-colors ${
                khataFilter === 'CURRENT' ? 'border-emerald-500' : 'border-[#2b272a]'
              }`}
            >
              <div className="flex items-center justify-between text-xs font-bold text-emerald-400">
                <span>Healthy &le; 30d</span>
                <CheckCircle2 size={15} />
              </div>
              <div className="mt-2 text-2xl font-black font-mono text-emerald-400">
                {khataMetrics.healthyCount} accounts
              </div>
              <div className="mt-1 text-[11px] font-mono text-emerald-300">
                (BD {formatBhd(khataMetrics.healthyTotal)})
              </div>
            </button>

            <button
              type="button"
              onClick={() => setKhataFilter('WARNING')}
              className={`btn-touch text-left bg-[#161416] border rounded-2xl p-4 cursor-pointer transition-colors ${
                khataFilter === 'WARNING' ? 'border-amber-500' : 'border-[#2b272a]'
              }`}
            >
              <div className="flex items-center justify-between text-xs font-bold text-amber-400">
                <span>Warning 31–60d</span>
                <Clock size={15} />
              </div>
              <div className="mt-2 text-2xl font-black font-mono text-amber-400">
                {khataMetrics.warningCount} accounts
              </div>
              <div className="mt-1 text-[11px] font-mono text-amber-300">
                (BD {formatBhd(khataMetrics.warningTotal)})
              </div>
            </button>

            <button
              type="button"
              onClick={() => setKhataFilter('DELINQUENT')}
              className={`btn-touch text-left bg-[#161416] border rounded-2xl p-4 cursor-pointer transition-colors ${
                khataFilter === 'DELINQUENT' ? 'border-rose-500' : 'border-[#2b272a]'
              }`}
            >
              <div className="flex items-center justify-between text-xs font-bold text-rose-400">
                <span>Overdue &gt; 60d</span>
                <ShieldAlert size={15} />
              </div>
              <div className="mt-2 text-2xl font-black font-mono text-rose-400">
                {khataMetrics.overdueCount} accounts
              </div>
              <div className="mt-1 text-[11px] font-mono text-rose-300">
                (BD {formatBhd(khataMetrics.overdueTotal)})
              </div>
            </button>
          </div>

          {/* Search & Bucket Filters */}
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-2.5">
            <div className="relative flex-1">
              <Search size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[#adb5bd]" />
              <input
                type="text"
                value={khataSearch}
                onChange={(e) => setKhataSearch(e.target.value)}
                placeholder="Search name, phone, CPR, Batch or Card UID..."
                className="w-full h-12 pl-10 pr-4 rounded-xl bg-[#161416] border border-[#383336] text-xs sm:text-sm text-[#f8f9fa] placeholder-[#6c757d] focus:outline-none focus:border-purple-400"
              />
            </div>
            <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-hide">
              {(
                [
                  { id: 'ALL', label: 'All Debtors' },
                  { id: 'WARNING', label: 'Warning 31-60d' },
                  { id: 'DELINQUENT', label: 'Overdue >60d' },
                  { id: 'OVER_LIMIT', label: 'Over Limit' },
                ] as const
              ).map((b) => (
                <button
                  key={b.id}
                  type="button"
                  onClick={() => setKhataFilter(b.id)}
                  className={`btn-touch shrink-0 h-11 px-3.5 rounded-xl text-xs font-extrabold border cursor-pointer ${
                    khataFilter === b.id
                      ? 'bg-[#2b272a] border-[#f8f9fa]/50 text-white'
                      : 'bg-[#161416] border-[#2b272a] text-[#adb5bd] hover:text-white'
                  }`}
                >
                  {b.label}
                </button>
              ))}
            </div>
          </div>

          {/* Customer Ledger Cards */}
          <div className="space-y-2.5">
            {filteredCustomers.length === 0 ? (
              <div className="bg-[#161416] border border-[#2b272a] rounded-2xl p-8 text-center text-sm text-[#adb5bd]">
                No Khata accounts match your filter.
              </div>
            ) : (
              filteredCustomers.map((c) => {
                const days = c.daysSinceLastActivity ?? 0;
                const isOverdue = c.agingRisk === 'CRITICAL' || c.agingRisk === 'DELINQUENT' || days > 60;
                const isWarning = !isOverdue && (c.agingRisk === 'WARNING' || days > 30);

                return (
                  <div
                    key={c.id}
                    className="bg-[#161416] border border-[#2b272a] rounded-2xl p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm sm:text-base font-black text-[#f8f9fa] truncate">
                          {c.name}
                        </span>
                        {c.messGroupName && (
                          <span className="px-2.5 py-0.5 rounded-full bg-purple-600/30 border border-purple-500/40 text-purple-200 text-[10px] font-black">
                            {c.messGroupName}
                          </span>
                        )}
                        {c.isOverLimit && (
                          <span className="px-2 py-0.5 rounded-full bg-rose-500/20 border border-rose-500/40 text-rose-300 text-[10px] font-black">
                            Over Limit
                          </span>
                        )}
                      </div>
                      <div className="mt-1 text-xs text-[#adb5bd]">
                        {c.phone ? `Tel: ${c.phone}` : 'No phone'} &bull;{' '}
                        {days > 0 ? `Last pay: ${days}d ago` : 'Active account'}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between sm:justify-end gap-2.5 shrink-0">
                      <span
                        className={`px-2.5 py-1 rounded-full text-[11px] font-black border ${
                          isOverdue
                            ? 'bg-rose-500/20 border-rose-500/40 text-rose-300'
                            : isWarning
                              ? 'bg-amber-500/20 border-amber-500/40 text-amber-300'
                              : 'bg-emerald-500/20 border-emerald-500/40 text-emerald-300'
                        }`}
                      >
                        {isOverdue ? `Overdue ${days}d` : isWarning ? `Warning ${days}d` : 'Current'}
                      </span>

                      <span className="text-base sm:text-lg font-black font-mono tabular-nums text-[#f8f9fa] min-w-[96px] text-right">
                        BD {formatBhd(c.currentBalance)}
                      </span>

                      <button
                        type="button"
                        onClick={() => void openCustomerStatement(c)}
                        className="btn-touch h-11 px-4 rounded-xl bg-purple-600 hover:bg-purple-500 text-white text-xs font-black flex items-center gap-1.5 cursor-pointer"
                      >
                        <FileText size={14} />
                        <span>Statement &amp; Print</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          setSettlingCustomer(c);
                          setSettleAmount(c.currentBalance > 0 ? formatBhd(c.currentBalance) : '');
                        }}
                        className="btn-touch h-11 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-black cursor-pointer"
                      >
                        Settle
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* TAB 3: MESS GROUPS & COMPANIES */}
      {activeTab === 'MESS' && (
        <div className="space-y-3">
          <div className="relative">
            <Search size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[#adb5bd]" />
            <input
              type="text"
              value={messSearch}
              onChange={(e) => setMessSearch(e.target.value)}
              placeholder="Search mess group or member name..."
              className="w-full h-12 pl-10 pr-4 rounded-xl bg-[#161416] border border-[#383336] text-xs sm:text-sm text-[#f8f9fa] placeholder-[#6c757d] focus:outline-none focus:border-purple-400"
            />
          </div>

          {filteredMessGroups.length === 0 ? (
            <div className="bg-[#161416] border border-[#2b272a] rounded-2xl p-8 text-center text-sm text-[#adb5bd]">
              No Mess Groups or Companies found.
            </div>
          ) : (
            filteredMessGroups.map((g) => {
              const members = Array.isArray(g.members) ? g.members : [];
              const totalBal = Number(g.totalBalance ?? g.balance ?? 0);
              const splitShare = Number(g.equalSplitShare ?? totalBal / Math.max(1, members.length));
              const isOpen = expandedMessId === String(g.id);

              return (
                <div key={g.id} className="bg-[#161416] border border-[#2b272a] rounded-2xl overflow-hidden">
                  <div className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-base font-black text-[#f8f9fa]">
                          {g.group_name || g.name || 'Unnamed Mess Group'}
                        </span>
                        <span className="px-2.5 py-0.5 rounded-full bg-purple-500/20 border border-purple-500/35 text-purple-300 text-[10px] font-black">
                          {Number(g.memberCount || members.length)} Members
                        </span>
                      </div>
                      <div className="mt-1 text-xs text-[#adb5bd] font-mono">
                        Equal Split: BD {formatBhd(splitShare)} / person
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2.5">
                      <span className="text-lg font-black font-mono tabular-nums text-emerald-400">
                        BD {formatBhd(totalBal)}
                      </span>
                      <button
                        type="button"
                        onClick={() => void handlePrintMessGroupStatement(g)}
                        className="btn-touch h-11 px-4 rounded-xl bg-purple-600 hover:bg-purple-500 text-white text-xs font-black flex items-center gap-1.5 cursor-pointer"
                      >
                        <Printer size={14} />
                        <span>Print Group Statement</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setExpandedMessId(isOpen ? null : String(g.id))}
                        className="btn-touch h-11 px-3 rounded-xl bg-[#221f21] border border-[#383336] text-xs font-bold text-[#f8f9fa] flex items-center gap-1 cursor-pointer"
                      >
                        <span>Members</span>
                        {isOpen ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                      </button>
                    </div>
                  </div>

                  {isOpen && members.length > 0 && (
                    <div className="border-t border-[#2b272a] bg-[#0b090a] divide-y divide-[#1e1b1d]">
                      {members.map((m: any) => (
                        <div key={m.id} className="px-4 py-2.5 flex items-center justify-between text-xs">
                          <div>
                            <span className="font-bold text-[#f8f9fa]">{m.name}</span>
                            {m.phone && <span className="ml-2 text-[#adb5bd]">{m.phone}</span>}
                          </div>
                          <span className="font-mono font-black text-amber-300">
                            BD {formatBhd(m.consolidatedBalance ?? m.currentBalance ?? m.messShare ?? splitShare)}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}

      {/* Statement Preview & Thermal Print Modal */}
      {statementCustomer && (
        <div
          className="fixed inset-0 z-50 bg-black/90 flex items-center justify-center p-3 sm:p-6"
          onClick={() => setStatementCustomer(null)}
        >
          <div
            className="w-full max-w-2xl bg-[#161416] border border-[#383336] rounded-2xl overflow-hidden flex flex-col max-h-[90vh]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="p-4 border-b border-[#2b272a] flex items-center justify-between">
              <div>
                <h3 className="text-base font-black text-[#f8f9fa]">{statementCustomer.name} — Statement</h3>
                <p className="text-xs font-mono text-emerald-400">
                  Outstanding Balance: BD {formatBhd(statementCustomer.currentBalance)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setStatementCustomer(null)}
                className="btn-touch w-10 h-10 rounded-xl bg-[#221f21] border border-[#383336] text-white flex items-center justify-center cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4 bg-[#0b090a] divide-y divide-[#1e1b1d]">
              {statementLoading ? (
                <div className="p-6 text-center text-xs text-[#adb5bd]">Loading customer statement...</div>
              ) : statementRows.length === 0 ? (
                <div className="p-6 text-center text-xs text-[#adb5bd]">No statement entries available.</div>
              ) : (
                statementRows.map((row, idx) => (
                  <div key={row.id || idx} className="py-2.5 flex items-center justify-between gap-2 text-xs">
                    <div className="min-w-0">
                      <div className="font-bold text-[#f8f9fa] truncate">
                        {row.description || row.reference || row.type || 'Ledger Entry'}
                      </div>
                      <div className="text-[11px] font-mono text-[#adb5bd]">
                        {row.createdAt || row.timestamp || row.date
                          ? new Date(row.createdAt || row.timestamp || row.date).toLocaleString('en-GB')
                          : ''}
                      </div>
                    </div>
                    <div
                      className={`font-mono font-black shrink-0 ${
                        Number(row.amount || 0) < 0 ? 'text-emerald-400' : 'text-rose-400'
                      }`}
                    >
                      {Number(row.amount || 0) < 0 ? '-' : '+'}BD {formatBhd(Math.abs(Number(row.amount || 0)))}
                    </div>
                  </div>
                ))
              )}
            </div>

            <div className="p-3.5 border-t border-[#2b272a] bg-[#161416] flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={async () => {
                  await printKhataStatement({
                    shopName: `${storeName.toUpperCase()} - KHATA STATEMENT`,
                    customerName: statementCustomer.name,
                    customerPhone: statementCustomer.phone || null,
                    customerCpr: statementCustomer.cpr || null,
                    statement: statementRows,
                    currentBalance: statementCustomer.currentBalance,
                  });
                  showToast('ok', 'Sent Khata statement to thermal printer.');
                }}
                className="btn-touch h-11 px-4 rounded-xl bg-purple-600 hover:bg-purple-500 text-white text-xs font-black flex items-center gap-1.5 cursor-pointer"
              >
                <Printer size={15} />
                <span>Print 58/80mm Statement</span>
              </button>
              <button
                type="button"
                onClick={() => setStatementCustomer(null)}
                className="btn-touch h-11 px-4 rounded-xl bg-[#221f21] border border-[#383336] text-xs font-bold text-white cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Settle Khata Payment Modal */}
      {settlingCustomer && (
        <div
          className="fixed inset-0 z-50 bg-black/90 flex items-center justify-center p-4"
          onClick={() => setSettlingCustomer(null)}
        >
          <form
            onSubmit={handleSettlePayment}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md bg-[#161416] border border-[#383336] rounded-2xl p-5 space-y-4"
          >
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-base font-black text-[#f8f9fa]">Settle Khata Debt</h3>
                <p className="text-xs text-[#adb5bd]">{settlingCustomer.name}</p>
              </div>
              <button
                type="button"
                onClick={() => setSettlingCustomer(null)}
                className="btn-touch w-10 h-10 rounded-xl bg-[#221f21] border border-[#383336] text-white flex items-center justify-center cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <div className="bg-[#0b090a] border border-[#2b272a] rounded-xl p-3 flex items-center justify-between text-xs">
              <span className="text-[#adb5bd] font-bold">Current Debt</span>
              <span className="font-mono font-black text-base text-amber-300">
                BD {formatBhd(settlingCustomer.currentBalance)}
              </span>
            </div>

            <div>
              <label className="text-xs font-bold text-[#adb5bd] block mb-1.5">Amount Received (BD)</label>
              <input
                type="number"
                step="0.001"
                min="0.001"
                required
                value={settleAmount}
                onChange={(e) => setSettleAmount(e.target.value)}
                className="w-full h-12 px-4 rounded-xl bg-[#0b090a] border border-[#383336] text-lg font-mono font-black text-white focus:outline-none focus:border-emerald-500"
              />
            </div>

            <div className="grid grid-cols-3 gap-2">
              {(['CASH', 'BENEFIT_PAY', 'CARD'] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setSettleMethod(m)}
                  className={`btn-touch h-11 rounded-xl text-xs font-black border cursor-pointer ${
                    settleMethod === m
                      ? 'bg-emerald-600/25 border-emerald-500 text-emerald-300'
                      : 'bg-[#221f21] border-[#383336] text-[#adb5bd]'
                  }`}
                >
                  {m === 'BENEFIT_PAY' ? 'BenefitPay' : m}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => setSettlingCustomer(null)}
                className="btn-touch flex-1 h-12 rounded-xl bg-[#221f21] border border-[#383336] text-xs font-bold text-white cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={settlingBusy}
                className="btn-touch flex-1 h-12 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-xs font-black text-white cursor-pointer disabled:opacity-50"
              >
                {settlingBusy ? 'Recording...' : 'Confirm & Print Receipt'}
              </button>
            </div>
          </form>
        </div>
      )}
    </OwnerPageShell>
  );
}
