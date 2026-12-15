// pos-mvp/src/starter/views/StarterKhataView.tsx
// Plan 1 Khata Ledgers View: Customer balances, aging risk buckets, dated statements, print & CSV export.

import { useState, useEffect, useCallback, useMemo } from 'react';
import {
  BookOpen,
  Search,
  RefreshCw,
  AlertTriangle,
  FileText,
  Printer,
  Download,
  X,
  Users,
} from 'lucide-react';
import { formatBhd, downloadCsvFile } from '../StarterTheme';
import { starterFetchJson } from '../useStarterData';

type BucketFilter = 'ALL' | 'DEBTORS' | 'STALE' | 'OVER_LIMIT' | 'MESS';

interface KhataCustomerRow {
  id: string;
  name: string;
  phone?: string;
  currentBalance: number;
  creditLimit?: number;
  isStale?: boolean;
  isOverLimit?: boolean;
  daysSinceLastActivity?: number;
  messGroupName?: string | null;
  mess_id?: string | null;
}

interface StatementEntry {
  id?: string;
  date?: string;
  createdAt?: string;
  description?: string;
  type?: string;
  amount: number;
  runningBalance?: number;
}

export default function StarterKhataView({
  apiBase,
  storeName = 'Starter Coldstore',
}: {
  apiBase: string;
  storeName?: string;
}) {
  const [customers, setCustomers] = useState<KhataCustomerRow[]>([]);
  const [summary, setSummary] = useState({
    totalMarketCredit: 0,
    debtorCount: 0,
    staleDebtTotal: 0,
    staleDebtCount: 0,
    overLimitCount: 0,
  });
  const [agingReport, setAgingReport] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [bucket, setBucket] = useState<BucketFilter>('ALL');
  const [search, setSearch] = useState('');

  // Customer Statement Modal State
  const [activeCustomer, setActiveCustomer] = useState<KhataCustomerRow | null>(null);
  const [statementRows, setStatementRows] = useState<StatementEntry[]>([]);
  const [statementLoading, setStatementLoading] = useState(false);
  const [statementError, setStatementError] = useState<string | null>(null);

  const base = (apiBase || '').replace(/\/+$/, '');

  const loadLedger = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [ledgerData, agingData] = await Promise.all([
        starterFetchJson<any>(`${base}/khata/ledger?sort=highest`),
        starterFetchJson<any>(`${base}/api/khata/aging-report`).catch(() => null),
      ]);

      const rows: KhataCustomerRow[] = Array.isArray(ledgerData?.customers)
        ? ledgerData.customers.map((c: any) => ({
            id: String(c.id),
            name: String(c.name || 'Customer'),
            phone: c.phone ? String(c.phone) : undefined,
            currentBalance: Number(c.currentBalance ?? c.balance ?? 0),
            creditLimit: c.creditLimit !== undefined ? Number(c.creditLimit) : (c.credit_limit !== undefined ? Number(c.credit_limit) : undefined),
            isStale: Boolean(c.isStale),
            isOverLimit: Boolean(c.isOverLimit),
            daysSinceLastActivity: c.daysSinceLastActivity !== undefined ? Number(c.daysSinceLastActivity) : undefined,
            messGroupName: c.messGroupName || c.messName || c.mess_name || null,
            mess_id: c.mess_id || null,
          }))
        : [];

      setCustomers(rows);
      setSummary({
        totalMarketCredit: Number(ledgerData?.totalMarketCredit || 0),
        debtorCount: Number(ledgerData?.debtorCount || 0),
        staleDebtTotal: Number(ledgerData?.staleDebtTotal || 0),
        staleDebtCount: Number(ledgerData?.staleDebtCount || 0),
        overLimitCount: Number(ledgerData?.overLimitCount || 0),
      });
      if (agingData?.report) setAgingReport(agingData.report);
    } catch (err: any) {
      setError(err?.message || 'Failed to load Khata ledger');
      setCustomers([]);
    } finally {
      setLoading(false);
    }
  }, [base]);

  useEffect(() => {
    loadLedger();
  }, [loadLedger]);

  const filteredCustomers = useMemo(() => {
    const q = search.trim().toLowerCase();
    return customers.filter((c) => {
      if (bucket === 'DEBTORS' && c.currentBalance <= 0) return false;
      if (bucket === 'STALE' && !c.isStale) return false;
      if (bucket === 'OVER_LIMIT' && !c.isOverLimit) return false;
      if (bucket === 'MESS' && !c.messGroupName && !c.mess_id) return false;
      if (!q) return true;
      return (
        c.name.toLowerCase().includes(q) ||
        (c.phone && c.phone.toLowerCase().includes(q)) ||
        (c.messGroupName && c.messGroupName.toLowerCase().includes(q))
      );
    });
  }, [customers, bucket, search]);

  const openStatement = async (cust: KhataCustomerRow) => {
    setActiveCustomer(cust);
    setStatementRows([]);
    setStatementError(null);
    setStatementLoading(true);
    try {
      const data = await starterFetchJson<any>(
        `${base}/api/khata/${encodeURIComponent(cust.id)}/statement?pos=true`
      );
      const rawList = Array.isArray(data?.statement)
        ? data.statement
        : Array.isArray(data?.entries)
          ? data.entries
          : Array.isArray(data?.sales)
            ? data.sales
            : [];
      setStatementRows(
        rawList.map((entry: any) => ({
          id: entry.id ? String(entry.id) : undefined,
          date: entry.date || entry.createdAt || entry.timestamp || '',
          description: entry.description || entry.note || entry.itemsSummary || entry.type || 'Ledger Entry',
          type: entry.type ? String(entry.type) : undefined,
          amount: Number(entry.amount ?? entry.totalAmount ?? 0),
          runningBalance:
            entry.runningBalance !== undefined ? Number(entry.runningBalance) : undefined,
        }))
      );
    } catch (err: any) {
      setStatementError(err?.message || 'Could not load customer statement');
    } finally {
      setStatementLoading(false);
    }
  };

  const handleExportLedgerCsv = () => {
    downloadCsvFile(
      'khata-ledger-balances.csv',
      ['Customer ID', 'Name', 'Phone', 'Mess Group', 'Current Balance (BHD)', 'Credit Limit (BHD)', 'Stale Flag', 'Over Limit Flag'],
      filteredCustomers.map((c) => [
        c.id,
        c.name,
        c.phone || '-',
        c.messGroupName || '-',
        formatBhd(c.currentBalance),
        c.creditLimit !== undefined ? formatBhd(c.creditLimit) : '-',
        c.isStale ? 'STALE' : 'OK',
        c.isOverLimit ? 'OVER_LIMIT' : 'OK',
      ])
    );
  };

  return (
    <div className="max-w-7xl mx-auto space-y-4">
      {/* KPI Summary Strip */}
      <div className="starter-no-print grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-[#221f21] border border-[#383336] rounded-2xl p-4">
          <div className="text-xs font-bold text-[#adb5bd]">Total Market Receivables</div>
          <div className="mt-1.5 text-2xl font-black font-mono tabular-nums text-emerald-400">
            BD {formatBhd(summary.totalMarketCredit)}
          </div>
          <div className="mt-1 text-[11px] text-[#adb5bd]">{summary.debtorCount} active debtor(s)</div>
        </div>

        <div className="bg-[#221f21] border border-[#383336] rounded-2xl p-4">
          <div className="text-xs font-bold text-[#adb5bd]">Stale / Overdue Credit</div>
          <div className="mt-1.5 text-2xl font-black font-mono tabular-nums text-amber-300">
            BD {formatBhd(summary.staleDebtTotal)}
          </div>
          <div className="mt-1 text-[11px] text-[#adb5bd]">{summary.staleDebtCount} stale account(s)</div>
        </div>

        <div className="bg-[#221f21] border border-[#383336] rounded-2xl p-4">
          <div className="text-xs font-bold text-[#adb5bd]">Over Credit Limit</div>
          <div className="mt-1.5 text-2xl font-black font-mono tabular-nums text-rose-400">
            {summary.overLimitCount}
          </div>
          <div className="mt-1 text-[11px] text-[#adb5bd]">Accounts exceeding set limit</div>
        </div>

        <div className="bg-[#221f21] border border-[#383336] rounded-2xl p-4">
          <div className="text-xs font-bold text-[#adb5bd]">60+ Days Critical Debt</div>
          <div className="mt-1.5 text-2xl font-black font-mono tabular-nums text-indigo-300">
            BD {formatBhd(agingReport?.buckets?.days60Plus?.total || agingReport?.days60Plus || 0)}
          </div>
          <div className="mt-1 text-[11px] text-[#adb5bd]">FIFO aging bucket analysis</div>
        </div>
      </div>

      {/* Filter & Search Bar */}
      <div className="starter-no-print bg-[#161416] border border-[#383336] rounded-2xl p-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              ['ALL', `All (${customers.length})`],
              ['DEBTORS', 'With Balance'],
              ['STALE', 'Stale Accounts'],
              ['OVER_LIMIT', 'Over Limit'],
              ['MESS', 'Mess Groups'],
            ] as Array<[BucketFilter, string]>
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setBucket(key)}
              className={`h-9 px-3 rounded-xl text-xs font-bold border cursor-pointer ${
                bucket === key
                  ? 'bg-emerald-500/20 border-emerald-500/60 text-emerald-300'
                  : 'bg-[#221f21] border-[#383336] text-[#adb5bd] hover:text-white'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2 flex-1 min-w-[220px] max-w-md justify-end">
          <div className="relative flex-1">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[#6c757d]" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search name, phone, or mess..."
              className="w-full h-9 pl-9 pr-3 rounded-xl bg-[#0b090a] border border-[#383336] text-xs text-white placeholder-[#6c757d] focus:outline-none focus:border-emerald-500"
            />
          </div>
          <button
            type="button"
            onClick={handleExportLedgerCsv}
            disabled={filteredCustomers.length === 0}
            className="btn-touch h-9 px-3 rounded-xl bg-[#221f21] border border-[#383336] text-xs font-bold text-[#adb5bd] hover:text-white flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
          >
            <Download size={13} />
            <span className="hidden sm:inline">CSV</span>
          </button>
          <button
            type="button"
            onClick={loadLedger}
            className="btn-touch h-9 w-9 rounded-xl bg-[#221f21] border border-[#383336] flex items-center justify-center text-emerald-400 cursor-pointer"
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      {error && (
        <div className="starter-no-print bg-rose-500/10 border border-rose-500/40 rounded-2xl p-3.5 text-xs font-bold text-rose-300 flex items-center gap-2">
          <AlertTriangle size={15} />
          <span>{error}</span>
        </div>
      )}

      {/* Customer Receivables Table */}
      <div className="starter-no-print bg-[#161416] border border-[#383336] rounded-2xl overflow-hidden">
        {loading ? (
          <div className="p-10 text-center text-sm font-bold text-[#adb5bd]">Loading Khata ledgers...</div>
        ) : filteredCustomers.length === 0 ? (
          <div className="p-10 text-center text-sm font-bold text-[#6c757d]">
            No Khata accounts found for this filter.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-[#221f21] text-[11px] font-black uppercase tracking-wider text-[#adb5bd] border-b border-[#383336]">
                  <th className="py-2.5 px-4">Customer</th>
                  <th className="py-2.5 px-4">Phone</th>
                  <th className="py-2.5 px-4">Mess Group</th>
                  <th className="py-2.5 px-4">Risk Status</th>
                  <th className="py-2.5 px-4 text-right">Balance Due</th>
                  <th className="py-2.5 px-4 text-right">Statement</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#2b272a] text-xs">
                {filteredCustomers.map((c) => (
                  <tr key={c.id} className="hover:bg-[#221f21]/60 transition-colors">
                    <td className="py-3 px-4 font-bold text-white">{c.name}</td>
                    <td className="py-3 px-4 font-mono text-[#adb5bd]">{c.phone || '-'}</td>
                    <td className="py-3 px-4">
                      {c.messGroupName ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-indigo-500/15 border border-indigo-500/30 text-indigo-300 text-[10px] font-bold">
                          <Users size={11} />
                          {c.messGroupName}
                        </span>
                      ) : (
                        <span className="text-[#6c757d]">Personal</span>
                      )}
                    </td>
                    <td className="py-3 px-4 whitespace-nowrap">
                      {c.isOverLimit ? (
                        <span className="px-2 py-0.5 rounded bg-rose-500/15 border border-rose-500/40 text-rose-300 text-[10px] font-black">
                          OVER LIMIT
                        </span>
                      ) : c.isStale ? (
                        <span className="px-2 py-0.5 rounded bg-amber-500/15 border border-amber-500/40 text-amber-300 text-[10px] font-black">
                          STALE
                        </span>
                      ) : (
                        <span className="px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-[10px] font-black">
                          ACTIVE
                        </span>
                      )}
                    </td>
                    <td
                      className={`py-3 px-4 text-right font-mono font-black tabular-nums ${
                        c.currentBalance > 0
                          ? 'text-amber-300'
                          : c.currentBalance < 0
                            ? 'text-emerald-400'
                            : 'text-[#adb5bd]'
                      }`}
                    >
                      BD {formatBhd(c.currentBalance)}
                    </td>
                    <td className="py-3 px-4 text-right">
                      <button
                        type="button"
                        onClick={() => openStatement(c)}
                        className="h-8 px-3 rounded-lg bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] text-xs font-bold text-white inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <FileText size={13} className="text-emerald-400" />
                        <span>Statement</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Statement Modal (Dark Obsidian UI + Crisp Printable 58mm Slip) */}
      {activeCustomer && (
        <div className="fixed inset-0 z-[1200] bg-black/80 flex items-center justify-center p-4">
          <div className="starter-print-area w-full max-w-2xl bg-[#161416] border border-[#383336] rounded-2xl overflow-hidden flex flex-col max-h-[88vh]">
            <div className="starter-no-print px-4 py-3.5 border-b border-[#383336] flex items-center justify-between">
              <div className="flex items-center gap-2">
                <BookOpen size={17} className="text-emerald-400" />
                <div>
                  <h3 className="text-sm font-black text-white">{activeCustomer.name} · Statement</h3>
                  <div className="text-[11px] font-mono text-[#adb5bd]">
                    {activeCustomer.phone || 'No Phone'} · Balance: BD {formatBhd(activeCustomer.currentBalance)}
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    downloadCsvFile(
                      `statement-${activeCustomer.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.csv`,
                      ['Date', 'Description', 'Amount (BHD)', 'Running Balance (BHD)'],
                      statementRows.map((r) => [
                        r.date || '',
                        r.description || '',
                        formatBhd(r.amount),
                        r.runningBalance !== undefined ? formatBhd(r.runningBalance) : '',
                      ])
                    )
                  }
                  disabled={statementRows.length === 0}
                  className="h-8 px-3 rounded-lg bg-[#221f21] border border-[#383336] text-xs font-bold text-[#adb5bd] hover:text-white flex items-center gap-1 cursor-pointer disabled:opacity-40"
                >
                  <Download size={13} />
                  <span>CSV</span>
                </button>
                <button
                  type="button"
                  onClick={() => window.print()}
                  className="h-8 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-black text-white flex items-center gap-1 cursor-pointer"
                >
                  <Printer size={13} />
                  <span>Print Slip</span>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveCustomer(null)}
                  className="h-8 w-8 rounded-lg bg-[#221f21] border border-[#383336] flex items-center justify-center text-[#adb5bd] hover:text-white cursor-pointer"
                >
                  <X size={15} />
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto scroll-zone p-4 space-y-3">
              {/* Print Header (visible neatly on print) */}
              <div className="starter-print-card bg-white text-black rounded-xl border border-slate-300 p-3 flex items-center justify-between text-xs">
                <div>
                  <div className="font-black uppercase text-sm">{storeName}</div>
                  <div className="text-slate-600 font-bold">
                    Account: {activeCustomer.name} {activeCustomer.phone ? `(${activeCustomer.phone})` : ''}
                  </div>
                </div>
                <div className="text-right">
                  <div className="text-[10px] font-bold uppercase text-slate-500">Current Due</div>
                  <div className="font-mono text-base font-black">
                    BD {formatBhd(activeCustomer.currentBalance)}
                  </div>
                </div>
              </div>

              {statementLoading ? (
                <div className="p-8 text-center text-xs font-bold text-[#adb5bd]">
                  Loading ledger entries...
                </div>
              ) : statementError ? (
                <div className="p-4 rounded-xl bg-rose-500/10 border border-rose-500/40 text-xs text-rose-300 font-bold">
                  {statementError}
                </div>
              ) : statementRows.length === 0 ? (
                <div className="p-8 text-center text-xs font-bold text-[#6c757d]">
                  No statement transactions recorded yet.
                </div>
              ) : (
                <div className="starter-print-card border border-[#383336] rounded-xl overflow-hidden">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-[#221f21] text-[10px] font-black uppercase text-[#adb5bd] border-b border-[#383336]">
                        <th className="py-2 px-3">Date</th>
                        <th className="py-2 px-3">Details</th>
                        <th className="py-2 px-3 text-right">Amount</th>
                        <th className="py-2 px-3 text-right">Balance</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#2b272a]">
                      {statementRows.map((entry, i) => (
                        <tr key={entry.id || i}>
                          <td className="py-2 px-3 font-mono text-[11px] text-[#adb5bd] whitespace-nowrap">
                            {entry.date ? new Date(entry.date).toLocaleDateString() : '-'}
                          </td>
                          <td className="py-2 px-3 text-[#f8f9fa] font-semibold">
                            {entry.description}
                          </td>
                          <td
                            className={`py-2 px-3 text-right font-mono font-bold tabular-nums whitespace-nowrap ${
                              entry.amount < 0 ? 'text-emerald-400' : 'text-amber-300'
                            }`}
                          >
                            {entry.amount > 0 ? '+' : ''}BD {formatBhd(entry.amount)}
                          </td>
                          <td className="py-2 px-3 text-right font-mono text-[#adb5bd] whitespace-nowrap">
                            {entry.runningBalance !== undefined ? formatBhd(entry.runningBalance) : '-'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
