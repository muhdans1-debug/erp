import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip
} from 'recharts';
import {
  TrendingUp,
  Package,
  RefreshCw,
  Laptop,
  Smartphone,
  ShieldCheck,
  ArrowUpRight,
  Users,
  AlertTriangle,
  Receipt,
  Sparkles
} from 'lucide-react';
import { fetchSalesReport, fetchFinancialMetrics, fetchCatalogProducts } from '../services/dataService';
import { getWebSocketUrl } from '../utils/apiConfig';
import { getAdminPin } from '../utils/auth';

export interface FinancialOverviewProps {
  apiBase: string;
  onNavigateTab?: (tab: 'pnl' | 'khata' | 'stock' | 'master') => void;
}

export default function FinancialOverview({ apiBase, onNavigateTab }: FinancialOverviewProps) {
  const [period, setPeriod] = useState<'day' | 'month' | 'year'>('day');
  const [pulseTab, setPulseTab] = useState<'sales' | 'khata' | 'stock'>('sales');
  const [metrics, setMetrics] = useState({
    revenue: '0.000',
    cogs: '0.000',
    netProfit: '0.000',
    profitMargin: '0%'
  });
  const [chartData, setChartData] = useState<any[]>([]);
  const [sales, setSales] = useState<any[]>([]);
  const [khataAlerts, setKhataAlerts] = useState<any[]>([]);
  const [lowStockItems, setLowStockItems] = useState<any[]>([]);
  const [fleetTerminals, setFleetTerminals] = useState<any[]>([]);
  const [desktopPosDetected, setDesktopPosDetected] = useState(false);
  const [sunmiDetected, setSunmiDetected] = useState(false);
  const [deepHealthStatus, setDeepHealthStatus] = useState<'healthy' | 'degraded' | 'offline'>('healthy');

  const [loading, setLoading] = useState(true);
  const [loadingSales, setLoadingSales] = useState(false);
  const [auditing, setAuditing] = useState(false);
  const [auditNotice, setAuditNotice] = useState<string | null>(null);

  const chartContainerRef = useRef<HTMLDivElement>(null);
  const [chartWidth, setChartWidth] = useState(860);

  const fetchSales = useCallback(async () => {
    setLoadingSales(true);
    try {
      const salesList = await fetchSalesReport(apiBase);
      setSales(Array.isArray(salesList) ? salesList : []);
    } catch (err) {
      console.warn('Sales report fetch notice:', err);
    } finally {
      setLoadingSales(false);
    }
  }, [apiBase]);

  const fetchFleetStatus = useCallback(async () => {
    try {
      const res = await fetch(`${apiBase}/api/health/deep?t=${Date.now()}`, {
        signal: AbortSignal.timeout(3500)
      });
      if (res.ok) {
        const data = await res.json();
        const terms = data?.components?.webSocket?.terminals || [];
        setFleetTerminals(terms);
        setDeepHealthStatus(data?.status === 'critical' ? 'offline' : (data?.status === 'degraded' ? 'degraded' : 'healthy'));
        const hasDesktop = terms.some((t: any) => t.terminalId === 'T3' || t.ip === '127.0.0.1' || String(t.name || '').toLowerCase().includes('register'));
        const hasSunmi = terms.some((t: any) => t.terminalId === 'REG-01-COUNTER' || t.terminalId === 'T1' || String(t.ip || '').startsWith('192.168.'));
        setDesktopPosDetected(hasDesktop);
        setSunmiDetected(hasSunmi);
      } else {
        setDeepHealthStatus('degraded');
      }
    } catch {
      setDeepHealthStatus('offline');
    }
  }, [apiBase]);

  const fetchPulseExtras = useCallback(async () => {
    try {
      const pin = getAdminPin();
      const headers: Record<string, string> = pin ? { 'x-manager-pin': pin } : {};
      const [agingRes, prodList] = await Promise.all([
        fetch(`${apiBase}/api/reports/khata-aging?t=${Date.now()}`, { headers, signal: AbortSignal.timeout(3500) }).catch(() => null),
        fetchCatalogProducts(apiBase).catch(() => [])
      ]);

      if (agingRes && agingRes.ok) {
        const agingJson = await agingRes.json();
        const accounts = agingJson?.accounts || agingJson?.customers || agingJson?.delinquent || [];
        if (Array.isArray(accounts)) {
          setKhataAlerts(accounts.slice(0, 8));
        }
      }

      if (Array.isArray(prodList)) {
        const low = prodList
          .filter((p: any) => Number(p.stockQuantity ?? 0) <= Number(p.minThreshold ?? 10))
          .sort((a: any, b: any) => Number(a.stockQuantity ?? 0) - Number(b.stockQuantity ?? 0))
          .slice(0, 8);
        setLowStockItems(low);
      }
    } catch {
      // ignore non-fatal pulse extras
    }
  }, [apiBase]);

  const loadFinancials = useCallback(async () => {
    try {
      const data = await fetchFinancialMetrics(apiBase, period);
      if (data) {
        if (data.metrics) {
          setMetrics(data.metrics);
        } else if (data.financials) {
          const rev = Number(data.financials.grossRevenue || 0);
          const cogs = Number(data.financials.cogs || rev * 0.78);
          const profit = Number(data.financials.netProfit || (rev - cogs));
          setMetrics({
            revenue: rev.toFixed(3),
            cogs: cogs.toFixed(3),
            netProfit: profit.toFixed(3),
            profitMargin: rev > 0 ? `${((profit / rev) * 100).toFixed(1)}%` : '0%'
          });
        }
        setChartData(Array.isArray(data.chartData) ? data.chartData : []);
      }
    } catch (err) {
      console.warn('Financials report notice:', err);
    } finally {
      setLoading(false);
    }
  }, [apiBase, period]);

  useEffect(() => {
    fetchSales();
    fetchFleetStatus();
    fetchPulseExtras();
    const interval = setInterval(() => {
      fetchSales();
      fetchFleetStatus();
    }, 20000);

    const wsUrl = getWebSocketUrl(apiBase);
    let ws: WebSocket | null = null;
    if (wsUrl) {
      try {
        ws = new WebSocket(wsUrl);
        ws.onmessage = (e) => {
          try {
            const d = JSON.parse(e.data);
            const refreshEvents = [
              'SALE_COMPLETED',
              'PAYMENT_RECEIVED',
              'KHATA_SETTLED',
              'KHATA_PAYMENT',
              'REFUND_COMPLETED',
              'SHIFT_CLOSED',
              'TERMINAL_HEARTBEAT',
              'SYNC_COMPLETED'
            ];
            if (refreshEvents.includes(d.type)) {
              fetchSales();
              loadFinancials();
              fetchFleetStatus();
            }
          } catch { }
        };
      } catch { }
    }

    return () => {
      clearInterval(interval);
      ws?.close();
    };
  }, [apiBase, fetchSales, fetchFleetStatus, fetchPulseExtras, loadFinancials]);

  useEffect(() => {
    const measure = () => {
      if (chartContainerRef.current && chartContainerRef.current.clientWidth > 0) {
        setChartWidth(chartContainerRef.current.clientWidth);
      }
    };
    measure();
    const t = setTimeout(measure, 150);
    window.addEventListener('resize', measure);
    return () => {
      clearTimeout(t);
      window.removeEventListener('resize', measure);
    };
  }, []);

  useEffect(() => {
    setLoading(true);
    loadFinancials();
    const interval = setInterval(loadFinancials, 30000);
    return () => clearInterval(interval);
  }, [loadFinancials]);

  const handleRunAudit = async () => {
    setAuditing(true);
    setAuditNotice(null);
    try {
      const pin = getAdminPin();
      const res = await fetch(`${apiBase}/api/system/reconcile`, {
        method: 'POST',
        headers: pin ? { 'x-manager-pin': pin } : {}
      });
      if (res.ok) {
        const d = await res.json();
        setAuditNotice(
          d.fixedCount > 0
            ? `Healed ${d.fixedCount} ledger balance discrepancy(ies).`
            : '100% mathematical parity verified across all accounts.'
        );
        fetchFleetStatus();
      } else {
        setAuditNotice('Audit request declined by server.');
      }
    } catch (e: any) {
      setAuditNotice(`Audit unreachable: ${e.message}`);
    } finally {
      setAuditing(false);
    }
  };

  const revNum = Number(metrics.revenue || 0);
  const cogsNum = Number(metrics.cogs || 0);
  const cogsPct = revNum > 0 ? ((cogsNum / revNum) * 100).toFixed(1) : '0.0';
  const onlineTerminals = useMemo(() => {
    let count = fleetTerminals.length;
    if (count === 0) {
      count = (desktopPosDetected ? 1 : 0) + (sunmiDetected ? 1 : 0);
    }
    return count;
  }, [fleetTerminals, desktopPosDetected, sunmiDetected]);

  const totalKhataRiskBhd = useMemo(() => {
    return khataAlerts.reduce((sum, a) => sum + Number(a.balance ?? a.currentBalance ?? 0), 0);
  }, [khataAlerts]);

  return (
    <div className="space-y-4">
      {/* ── Middle Weighted 3-Column Bento Grid ───────────────────────────────── */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* COL 1 (4/12): Net Profit KPI + Autonomous Store Ops Spotlight */}
        <div className="lg:col-span-4 flex flex-col gap-4">
          {/* Top KPI Card */}
          <div className="noir-card noir-glow-corner p-5 flex flex-col justify-between min-h-[164px]">
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-semibold text-[#C6BDB0]">Net Profit</span>
              <div className="flex items-center gap-1 p-0.5 rounded-full bg-black/70 border border-[rgba(245,239,230,0.08)]">
                {(['day', 'month', 'year'] as const).map((p) => (
                  <button
                    key={p}
                    type="button"
                    onClick={() => setPeriod(p)}
                    className={`px-2.5 py-1 text-[11px] font-bold capitalize cursor-pointer ${
                      period === p ? 'noir-pill-active' : 'text-[#7C7367] hover:text-[#F5EFE6]'
                    }`}
                  >
                    {p === 'day' ? 'Today' : p}
                  </button>
                ))}
              </div>
            </div>

            <div className="mt-5">
              {loading ? (
                <div className="h-10 w-44 rounded-xl bg-[#0F0E0D] animate-pulse" />
              ) : (
                <div className="text-3xl xl:text-4xl font-extrabold tracking-tight text-[#F5EFE6] tabular-nums">
                  BD {metrics.netProfit}
                </div>
              )}
              <p className="text-xs text-[#7C7367] mt-1.5">
                Margin <span className="text-[#6EE7B7] font-semibold tabular-nums">{metrics.profitMargin}</span> across active lanes
              </p>
            </div>
          </div>

          {/* Bottom Spotlight Card */}
          <div className="noir-card noir-glow-dome p-5 flex-1 flex flex-col items-center justify-center text-center min-h-[188px]">
            <div className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-[#E5D3B3] mb-1.5">
              <Sparkles size={13} />
              <span>Autonomous Store Ops</span>
            </div>
            <h3 className="text-base font-bold text-[#F5EFE6] m-0">
              Zero-SPOF Ledger Guard
            </h3>
            <p className="text-xs text-[#C6BDB0] mt-1.5 max-w-[270px] leading-relaxed">
              {auditNotice || (deepHealthStatus === 'healthy'
                ? 'SQLite WAL, Turso mirror, and terminal telemetry are running within SLA.'
                : 'Master telemetry reports degraded or offline sync — run ledger verification.')}
            </p>
            <button
              type="button"
              onClick={handleRunAudit}
              disabled={auditing}
              className="noir-cta-cream mt-4 px-5 py-2 text-xs font-extrabold cursor-pointer disabled:opacity-60 inline-flex items-center gap-2"
            >
              <ShieldCheck size={14} />
              <span>{auditing ? 'Auditing Ledgers...' : 'Run Self-Healing Audit'}</span>
            </button>
          </div>
        </div>

        {/* COL 2 (4/12): Live Store Pulse Watchlist */}
        <div className="lg:col-span-4 noir-card p-5 flex flex-col">
          <div className="flex items-center justify-between gap-2 mb-3">
            <h3 className="text-base font-bold text-[#F5EFE6] m-0">Live Store Pulse</h3>
            <button
              type="button"
              onClick={() => { fetchSales(); fetchPulseExtras(); }}
              className="w-7 h-7 rounded-full noir-pill flex items-center justify-center cursor-pointer"
              title="Refresh pulse"
            >
              <RefreshCw size={12} className={loadingSales ? 'animate-spin text-[#E5D3B3]' : ''} />
            </button>
          </div>

          {/* 3 Filter Pills */}
          <div className="flex items-center gap-1.5 mb-3">
            {[
              { key: 'sales', label: 'Recent Sales' },
              { key: 'khata', label: 'Khata Risk' },
              { key: 'stock', label: 'Low Stock' }
            ].map((tab) => (
              <button
                key={tab.key}
                type="button"
                onClick={() => setPulseTab(tab.key as 'sales' | 'khata' | 'stock')}
                className={`px-3 py-1 text-[11px] font-bold cursor-pointer ${
                  pulseTab === tab.key ? 'noir-pill-active' : 'noir-pill'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {/* 4-Row Watchlist */}
          <div className="divide-y divide-[rgba(245,239,230,0.07)] flex-1">
            {pulseTab === 'sales' && (
              sales.length === 0 ? (
                <div className="py-10 text-center text-xs text-[#7C7367]">
                  {loadingSales ? 'Loading recent sales...' : 'No recent sales detected.'}
                </div>
              ) : (
                sales.slice(0, 4).map((sale, idx) => {
                  const inv = sale.invoice_number || sale.invoiceNo || sale.id || `TX-${idx + 1}`;
                  const payType = sale.payment_type || sale.paymentType || 'CASH';
                  const amt = Number(sale.total || sale.grandTotal || sale.totalAmount || 0);
                  return (
                    <div key={inv + idx} className="py-2.5 flex items-center justify-between gap-3">
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="noir-tile w-9 h-9 flex items-center justify-center shrink-0 text-[#E5D3B3]">
                          <Receipt size={15} />
                        </div>
                        <div className="min-w-0">
                          <div className="text-xs font-bold text-[#F5EFE6] truncate">
                            {sale.customerName || sale.customer_name || 'Walk-in Customer'}
                          </div>
                          <div className="text-[11px] text-[#7C7367] truncate font-mono">
                            #{String(inv).slice(-10)}
                          </div>
                        </div>
                      </div>
                      <div className="text-right shrink-0">
                        <div className="text-xs font-bold text-[#F5EFE6] tabular-nums">
                          BD {amt.toFixed(3)}
                        </div>
                        <div className={`text-[11px] font-semibold ${
                          payType === 'CASH' ? 'text-[#6EE7B7]' : payType === 'CREDIT' ? 'text-[#FBBF24]' : 'text-[#E5D3B3]'
                        }`}>
                          {payType}
                        </div>
                      </div>
                    </div>
                  );
                })
              )
            )}

            {pulseTab === 'khata' && (
              khataAlerts.length === 0 ? (
                <div className="py-10 text-center text-xs text-[#7C7367]">
                  No Khata risk alerts loaded.
                </div>
              ) : (
                khataAlerts.slice(0, 4).map((acc, idx) => {
                  const bal = Number(acc.balance ?? acc.currentBalance ?? 0);
                  const days = Number(acc.daysOverdue ?? acc.daysSincePayment ?? 0);
                  return (
                    <div key={acc.id || idx} className="py-2.5 flex items-center justify-between gap-3">
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="noir-tile w-9 h-9 flex items-center justify-center shrink-0 text-[#FBBF24]">
                          <Users size={15} />
                        </div>
                        <div className="min-w-0">
                          <div className="text-xs font-bold text-[#F5EFE6] truncate">{acc.name || 'Customer'}</div>
                          <div className="text-[11px] text-[#7C7367] truncate">
                            {acc.bucket || acc.tier || 'Khata Account'}
                          </div>
                        </div>
                      </div>
                      <div className="text-right shrink-0">
                        <div className="text-xs font-bold text-[#F5EFE6] tabular-nums">
                          BD {bal.toFixed(3)}
                        </div>
                        <div className={`text-[11px] font-semibold ${days > 30 ? 'text-[#F87171]' : 'text-[#FBBF24]'}`}>
                          {days > 0 ? `${days}d aging` : 'Active'}
                        </div>
                      </div>
                    </div>
                  );
                })
              )
            )}

            {pulseTab === 'stock' && (
              lowStockItems.length === 0 ? (
                <div className="py-10 text-center text-xs text-[#7C7367]">
                  All tracked SKUs are above minimum threshold.
                </div>
              ) : (
                lowStockItems.slice(0, 4).map((prod, idx) => {
                  const qty = Number(prod.stockQuantity ?? 0);
                  return (
                    <div key={prod.id || idx} className="py-2.5 flex items-center justify-between gap-3">
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="noir-tile w-9 h-9 flex items-center justify-center shrink-0 text-[#F87171]">
                          <AlertTriangle size={15} />
                        </div>
                        <div className="min-w-0">
                          <div className="text-xs font-bold text-[#F5EFE6] truncate">{prod.name}</div>
                          <div className="text-[11px] text-[#7C7367] truncate font-mono">
                            {prod.barcode || 'SKU'}
                          </div>
                        </div>
                      </div>
                      <div className="text-right shrink-0">
                        <div className="text-xs font-bold text-[#F5EFE6] tabular-nums">
                          {qty} units
                        </div>
                        <div className={`text-[11px] font-semibold ${qty <= 0 ? 'text-[#F87171]' : 'text-[#FBBF24]'}`}>
                          {qty <= 0 ? 'Out of stock' : 'Reorder'}
                        </div>
                      </div>
                    </div>
                  );
                })
              )
            )}
          </div>
        </div>

        {/* COL 3 (4/12): 2x2 Store Snapshot Nested Matrix */}
        <div className="lg:col-span-4 noir-card p-5 flex flex-col">
          <div className="flex items-center justify-between gap-2 mb-4">
            <h3 className="text-base font-bold text-[#F5EFE6] m-0">Store Snapshot</h3>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => onNavigateTab?.('pnl')}
                className="noir-pill px-3 py-1 text-[11px] font-semibold cursor-pointer"
              >
                See all
              </button>
              <button
                type="button"
                onClick={() => onNavigateTab?.('master')}
                className="noir-pill w-7 h-7 flex items-center justify-center cursor-pointer"
                title="Open Command Center"
              >
                <ArrowUpRight size={13} />
              </button>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3 flex-1">
            {/* Tile 1: Revenue */}
            <button
              type="button"
              onClick={() => onNavigateTab?.('pnl')}
              className="noir-tile p-3.5 text-left flex flex-col justify-between cursor-pointer"
            >
              <div>
                <div className="text-base font-extrabold text-[#F5EFE6] tabular-nums truncate">
                  BD {metrics.revenue}
                </div>
                <div className="text-[11px] font-semibold text-[#6EE7B7] mt-0.5 tabular-nums">
                  {metrics.profitMargin} margin
                </div>
              </div>
              <div className="mt-4 flex items-center justify-between text-[#7C7367]">
                <TrendingUp size={15} className="text-[#E5D3B3]" />
                <span className="text-[11px] font-semibold text-[#C6BDB0]">Revenue</span>
              </div>
            </button>

            {/* Tile 2: COGS */}
            <button
              type="button"
              onClick={() => onNavigateTab?.('pnl')}
              className="noir-tile p-3.5 text-left flex flex-col justify-between cursor-pointer"
            >
              <div>
                <div className="text-base font-extrabold text-[#F5EFE6] tabular-nums truncate">
                  BD {metrics.cogs}
                </div>
                <div className="text-[11px] font-semibold text-[#C6BDB0] mt-0.5 tabular-nums">
                  {cogsPct}% ratio
                </div>
              </div>
              <div className="mt-4 flex items-center justify-between text-[#7C7367]">
                <Package size={15} className="text-[#E5D3B3]" />
                <span className="text-[11px] font-semibold text-[#C6BDB0]">COGS</span>
              </div>
            </button>

            {/* Tile 3: Khata Risk / Ledger */}
            <button
              type="button"
              onClick={() => onNavigateTab?.('khata')}
              className="noir-tile p-3.5 text-left flex flex-col justify-between cursor-pointer"
            >
              <div>
                <div className="text-base font-extrabold text-[#F5EFE6] tabular-nums truncate">
                  BD {totalKhataRiskBhd.toFixed(3)}
                </div>
                <div className="text-[11px] font-semibold text-[#FBBF24] mt-0.5">
                  {khataAlerts.length} tracked
                </div>
              </div>
              <div className="mt-4 flex items-center justify-between text-[#7C7367]">
                <Users size={15} className="text-[#E5D3B3]" />
                <span className="text-[11px] font-semibold text-[#C6BDB0]">Khata Risk</span>
              </div>
            </button>

            {/* Tile 4: Active POS Terminals */}
            <button
              type="button"
              onClick={() => onNavigateTab?.('master')}
              className="noir-tile p-3.5 text-left flex flex-col justify-between cursor-pointer"
            >
              <div>
                <div className="text-base font-extrabold text-[#F5EFE6] tabular-nums">
                  {onlineTerminals}
                </div>
                <div className={`text-[11px] font-semibold mt-0.5 ${
                  deepHealthStatus === 'healthy' ? 'text-[#6EE7B7]' : 'text-[#FBBF24]'
                }`}>
                  {deepHealthStatus === 'healthy' ? 'Online' : 'Standby'}
                </div>
              </div>
              <div className="mt-4 flex items-center justify-between text-[#7C7367]">
                <Laptop size={15} className="text-[#E5D3B3]" />
                <span className="text-[11px] font-semibold text-[#C6BDB0]">T1 + T3 Tills</span>
              </div>
            </button>
          </div>
        </div>
      </div>

      {/* ── Bottom Full-Width Area Performance Chart ──────────────────────────── */}
      <div className="noir-card p-6">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-5">
          <div>
            <h3 className="text-base font-bold text-[#F5EFE6] m-0">Revenue & Profit Performance</h3>
            <p className="text-xs text-[#7C7367] mt-0.5 m-0">
              {period === 'day' ? 'Hourly Performance' : period === 'month' ? 'Weekly Performance' : 'Monthly Performance'}
            </p>
          </div>

          <div className="flex items-center gap-1.5">
            {(['day', 'month', 'year'] as const).map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => setPeriod(p)}
                className={`px-3 py-1 text-[11px] font-bold uppercase cursor-pointer ${
                  period === p ? 'noir-pill-active' : 'noir-pill'
                }`}
              >
                {p === 'day' ? '1D' : p === 'month' ? '1M' : '1Y'}
              </button>
            ))}
          </div>
        </div>

        <div ref={chartContainerRef} className="w-full h-[270px]">
          {chartData.length === 0 && !loading ? (
            <div className="h-full flex items-center justify-center text-xs text-[#7C7367] border border-dashed border-[rgba(245,239,230,0.08)] rounded-xl">
              No profit trend buckets recorded for this period yet.
            </div>
          ) : (
            <AreaChart width={chartWidth} height={270} data={chartData} margin={{ top: 10, right: 16, left: 0, bottom: 0 }}>
              <defs>
                <linearGradient id="creamAreaGrad" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#E5D3B3" stopOpacity={0.34} />
                  <stop offset="75%" stopColor="#E5D3B3" stopOpacity={0.06} />
                  <stop offset="100%" stopColor="#000000" stopOpacity={0} />
                </linearGradient>
              </defs>
              <CartesianGrid strokeDasharray="3 4" vertical={false} stroke="rgba(245, 239, 230, 0.06)" />
              <XAxis dataKey="name" axisLine={false} tickLine={false} stroke="#7C7367" fontSize={11} />
              <YAxis
                axisLine={false}
                tickLine={false}
                stroke="#7C7367"
                fontSize={11}
                tickFormatter={(val) => `BD ${val}`}
              />
              <Tooltip
                cursor={{ stroke: 'rgba(245, 239, 230, 0.35)', strokeDasharray: '4 4' }}
                formatter={(value: any) => [`BD ${Number(value).toFixed(3)}`, 'Net Profit']}
                contentStyle={{
                  backgroundColor: '#161513',
                  border: '1px solid rgba(245, 239, 230, 0.22)',
                  borderRadius: '14px',
                  boxShadow: '0 24px 60px rgba(0, 0, 0, 0.98)',
                  color: '#F5EFE6',
                  fontSize: '12px'
                }}
                labelStyle={{ color: '#C6BDB0', fontWeight: 700, marginBottom: '2px' }}
              />
              <Area
                type="monotone"
                dataKey="profit"
                stroke="#E5D3B3"
                strokeWidth={2.5}
                fill="url(#creamAreaGrad)"
                activeDot={{ r: 5.5, fill: '#F5EFE6', stroke: '#000000', strokeWidth: 2 }}
              />
            </AreaChart>
          )}
        </div>
      </div>

      {/* ── Live Register Sales Ledger ────────────────────────────────────────── */}
      <div className="noir-card overflow-hidden">
        <div className="p-5 border-b border-[rgba(245,239,230,0.08)] flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2.5">
              <h3 className="font-bold text-[#F5EFE6] text-base m-0">Recent Register Sales</h3>
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-[#6EE7B7]/10 text-[#6EE7B7] border border-[#6EE7B7]/25">
                <span className="w-1.5 h-1.5 rounded-full bg-[#6EE7B7] animate-pulse" />
                MULTI-LANE LIVE
              </span>
            </div>
            <p className="text-xs text-[#7C7367] mt-0.5 m-0">
              Synchronized across Desktop POS (T3), Sunmi Express Counter (T1) & Mobile Khata (T2)
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold noir-tile text-[#C6BDB0]">
              <Laptop size={12} className="text-[#E5D3B3]" />
              T3 Desktop
            </span>
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold noir-tile text-[#C6BDB0]">
              <Smartphone size={12} className="text-[#E5D3B3]" />
              T1 Sunmi
            </span>
            <button
              type="button"
              onClick={() => { fetchSales(); loadFinancials(); fetchFleetStatus(); }}
              disabled={loadingSales}
              className="noir-pill px-3.5 py-1.5 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
            >
              <RefreshCw size={13} className={loadingSales ? 'animate-spin text-[#E5D3B3]' : ''} />
              <span>Refresh</span>
            </button>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-sm">
            <thead>
              <tr className="bg-[#0F0E0D] border-b border-[rgba(245,239,230,0.08)] text-[11px] uppercase tracking-wider text-[#7C7367] font-bold">
                <th className="py-3 px-4">Invoice #</th>
                <th className="py-3 px-4">Register</th>
                <th className="py-3 px-4">Customer</th>
                <th className="py-3 px-4">Payment</th>
                <th className="py-3 px-4 text-right">Total</th>
                <th className="py-3 px-4 text-center">Status</th>
                <th className="py-3 px-4 text-right">Time</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[rgba(245,239,230,0.06)]">
              {loadingSales && sales.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-[#7C7367] text-xs">Loading sales from server...</td>
                </tr>
              ) : sales.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-[#7C7367] text-xs">No sales recorded yet.</td>
                </tr>
              ) : (
                sales.slice(0, 25).map((sale) => {
                  const invStr = String(sale.invoice_number || sale.invoiceNo || sale.id || '').toUpperCase();
                  const termId = String(sale.terminalId || '').toUpperCase();
                  const isDesktop = termId === 'T3' || termId === 'DESKTOP' || termId === 'LOCAL' || invStr.includes('INV-T3') || invStr.startsWith('INV-82');
                  const isT2 = termId === 'T2' || invStr.includes('T2') || invStr.includes('INV-OFF');

                  return (
                    <tr key={sale.id || sale.invoice_number || sale.invoiceNo} className="hover:bg-[#0F0E0D]/80 transition">
                      <td className="py-3 px-4 font-mono text-xs font-bold text-[#F5EFE6]">
                        #{sale.invoice_number || sale.invoiceNo || sale.id}
                      </td>
                      <td className="py-3 px-4">
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-semibold noir-tile text-[#C6BDB0]">
                          {isDesktop ? 'T3 Desktop' : isT2 ? 'T2 Khata' : 'T1 Express'}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-xs font-medium text-[#C6BDB0]">
                        {sale.customerName || sale.customer_name || 'Walk-in Cash Customer'}
                      </td>
                      <td className="py-3 px-4">
                        <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-semibold border ${
                          (sale.payment_type || sale.paymentType) === 'CREDIT'
                            ? 'bg-[#FBBF24]/10 text-[#FBBF24] border-[#FBBF24]/25'
                            : (sale.payment_type || sale.paymentType) === 'MESS_KHATA'
                              ? 'bg-[#E5D3B3]/10 text-[#E5D3B3] border-[#E5D3B3]/25'
                              : 'bg-[#6EE7B7]/10 text-[#6EE7B7] border-[#6EE7B7]/25'
                        }`}>
                          {sale.payment_type || sale.paymentType || 'CASH'}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-right font-mono text-xs font-bold text-[#F5EFE6] tabular-nums">
                        BD {Number(sale.total || sale.grandTotal || sale.totalAmount || 0).toFixed(3)}
                      </td>
                      <td className="py-3 px-4 text-center">
                        <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-[#6EE7B7]/10 text-[#6EE7B7]">
                          {sale.status || 'COMPLETED'}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-right text-[11px] text-[#7C7367] font-mono">
                        {sale.created_at || sale.createdAt ? new Date(sale.created_at || sale.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : 'Just now'}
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
