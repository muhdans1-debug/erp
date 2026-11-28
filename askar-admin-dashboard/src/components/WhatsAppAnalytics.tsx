import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  MessageSquare,
  CheckCheck,
  Check,
  Eye,
  Smartphone,
  AlertCircle,
  RefreshCw,
  Send,
  Users,
  Search,
  Filter,
  ExternalLink,
  Copy,
  CheckCircle2,
  Calendar,
  Clock,
  Sparkles,
  RotateCcw,
  X,
  FileText
} from 'lucide-react';

interface WhatsAppAnalyticsProps {
  apiBase: string;
}

interface AnalyticsMetrics {
  totalSent: number;
  totalDelivered: number;
  totalRead: number;
  totalFailed: number;
  totalLogged: number;
  deliveryRatePct: number;
  readRatePct: number;
  totalCustomers: number;
  customersWithPhone: number;
  customersWithoutPhone: number;
  phoneCoveragePct: number;
  onboardedCustomers: number;
}

interface MessageLog {
  id: string;
  tenantId: string;
  customerId: string;
  customerName: string;
  phone: string;
  messageType: 'ONBOARDING' | 'PRE_PAYDAY_STATEMENT' | string;
  status: 'SENT' | 'DELIVERED' | 'READ' | 'FAILED' | string;
  sentAt: string;
  deliveredAt: string | null;
  readAt: string | null;
  failedAt: string | null;
  errorMessage: string | null;
  pwaLink: string | null;
  balanceSnapshot: number;
  createdAt: string;
}

interface BatchPreview {
  totalCustomers: number;
  alreadyOnboardedCount: number;
  eligibleToSend: number;
  missingPhoneCount: number;
  eligibleCustomers: Array<{ id: string; name: string; phone: string; balance: number }>;
  missingPhoneCustomers: Array<{ id: string; name: string; balance: number }>;
}

export function WhatsAppAnalytics({ apiBase }: WhatsAppAnalyticsProps) {
  const getPin = () => localStorage.getItem('askar_manager_pin') || '1234';

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [metrics, setMetrics] = useState<AnalyticsMetrics | null>(null);
  const [logs, setLogs] = useState<MessageLog[]>([]);
  const [serviceStatus, setServiceStatus] = useState<any>(null);

  // Filters & Search
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'READ' | 'DELIVERED' | 'SENT' | 'FAILED'>('ALL');
  const [typeFilter, setTypeFilter] = useState<'ALL' | 'ONBOARDING' | 'PRE_PAYDAY_STATEMENT'>('ALL');

  // Batch Onboarding Modal State
  const [batchModalOpen, setBatchModalOpen] = useState(false);
  const [batchLoading, setBatchLoading] = useState(false);
  const [batchPreview, setBatchPreview] = useState<BatchPreview | null>(null);
  const [batchProgress, setBatchProgress] = useState<{ running: boolean; done: boolean; sent: number; failed: number } | null>(null);

  // Quick Action states
  const [actionLoadingId, setActionLoadingId] = useState<string | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [prePaydayRunning, setPrePaydayRunning] = useState(false);
  const [selectedMessage, setSelectedMessage] = useState<MessageLog | null>(null);

  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 3500);
  };

  // 1. Fetch Analytics & Status
  const fetchData = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);

    try {
      const pin = getPin();
      const [analyticsRes, statusRes] = await Promise.all([
        fetch(`${apiBase}/api/whatsapp/analytics`, {
          headers: { 'x-manager-pin': pin }
        }).then(r => r.json()).catch(() => null),
        fetch(`${apiBase}/api/whatsapp/status`).then(r => r.json()).catch(() => null)
      ]);

      if (analyticsRes?.success) {
        setMetrics(analyticsRes.metrics);
        setLogs(analyticsRes.recentLogs || []);
      }
      if (statusRes?.success) {
        setServiceStatus(statusRes);
      }
    } catch (err) {
      console.error('Failed to load WhatsApp telemetry:', err);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [apiBase]);

  useEffect(() => {
    fetchData();
    // Poll telemetry every 30 seconds for live read receipt ticks
    const interval = setInterval(() => fetchData(true), 30000);
    return () => clearInterval(interval);
  }, [fetchData]);

  // 2. Open Batch Onboarding Preview
  const handleOpenBatchModal = async () => {
    setBatchModalOpen(true);
    setBatchLoading(true);
    setBatchProgress(null);
    try {
      const pin = getPin();
      const res = await fetch(`${apiBase}/api/whatsapp/batch-onboard-existing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-manager-pin': pin },
        body: JSON.stringify({ dryRun: true })
      }).then(r => r.json());

      if (res?.success) {
        setBatchPreview(res);
      }
    } catch (err) {
      console.error('Failed to load batch preview:', err);
    } finally {
      setBatchLoading(false);
    }
  };

  // 3. Execute Batch Onboarding
  const handleRunBatchOnboarding = async () => {
    if (!window.confirm(`Are you sure you want to send WhatsApp onboarding messages to ${batchPreview?.eligibleToSend || 0} existing customers? Each message contains their personalized Khata digital card link.`)) {
      return;
    }

    setBatchProgress({ running: true, done: false, sent: 0, failed: 0 });
    try {
      const pin = getPin();
      const res = await fetch(`${apiBase}/api/whatsapp/batch-onboard-existing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-manager-pin': pin },
        body: JSON.stringify({ dryRun: false, delayMs: 200 })
      }).then(r => r.json());

      if (res?.success) {
        setBatchProgress({
          running: false,
          done: true,
          sent: res.sentCount || 0,
          failed: res.failCount || 0
        });
        showToast(`✅ Successfully dispatched ${res.sentCount} onboarding messages!`);
        fetchData(true);
      } else {
        alert(`Batch error: ${res.error || 'Failed to dispatch'}`);
        setBatchProgress(null);
      }
    } catch (err: any) {
      alert(`Network error: ${err.message}`);
      setBatchProgress(null);
    }
  };

  // 4. Retry / Resend Message
  const handleRetryMessage = async (logId: string) => {
    setActionLoadingId(logId);
    try {
      const pin = getPin();
      const res = await fetch(`${apiBase}/api/whatsapp/retry/${encodeURIComponent(logId)}`, {
        method: 'POST',
        headers: { 'x-manager-pin': pin }
      }).then(r => r.json());

      if (res?.success) {
        showToast('✅ WhatsApp message resent successfully!');
        fetchData(true);
      } else {
        alert(`Resend failed: ${res.error || 'Unknown error'}`);
      }
    } catch (err: any) {
      alert(`Error: ${err.message}`);
    } finally {
      setActionLoadingId(null);
    }
  };

  // 5. Trigger Pre-Payday Statements Batch
  const handleRunPrePaydayBatch = async () => {
    if (!window.confirm('Run the Pre-Payday Statements check now? This scans all accounts whose payday is tomorrow with an outstanding balance and sends their bill + PDF statement.')) {
      return;
    }

    setPrePaydayRunning(true);
    try {
      const pin = getPin();
      const res = await fetch(`${apiBase}/api/whatsapp/send-pre-payday-reminders`, {
        method: 'POST',
        headers: { 'x-manager-pin': pin }
      }).then(r => r.json());

      if (res?.success) {
        showToast(`📋 Pre-Payday Statements: ${res.dispatched} sent out of ${res.totalChecked} eligible.`);
        fetchData(true);
      } else {
        alert(`Execution notice: ${res.error || 'No accounts processed'}`);
      }
    } catch (err: any) {
      alert(`Network error: ${err.message}`);
    } finally {
      setPrePaydayRunning(false);
    }
  };

  // 6. Copy PWA Link
  const handleCopyLink = (link: string | null) => {
    if (!link) return;
    navigator.clipboard.writeText(link);
    showToast('📋 Link copied to clipboard!');
  };

  // Filtered Logs
  const filteredLogs = useMemo(() => {
    return logs.filter(log => {
      // Status filter
      if (statusFilter !== 'ALL' && log.status !== statusFilter) return false;
      // Type filter
      if (typeFilter !== 'ALL' && log.messageType !== typeFilter) return false;
      // Search
      if (searchTerm.trim()) {
        const q = searchTerm.toLowerCase();
        const matchesName = log.customerName.toLowerCase().includes(q);
        const matchesPhone = log.phone.includes(q);
        const matchesId = log.customerId.toLowerCase().includes(q) || log.id.toLowerCase().includes(q);
        if (!matchesName && !matchesPhone && !matchesId) return false;
      }
      return true;
    });
  }, [logs, statusFilter, typeFilter, searchTerm]);

  return (
    <div className="space-y-6">
      {/* Toast Notification */}
      {toastMessage && (
        <div className="fixed bottom-6 right-6 z-50 flex items-center gap-2 bg-emerald-600 text-white px-5 py-3 rounded-xl shadow-2xl font-medium animate-bounce border border-emerald-400">
          <CheckCircle2 size={18} />
          <span>{toastMessage}</span>
        </div>
      )}

      {/* 1. Header Banner */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-xl flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-emerald-950/80 border border-emerald-500/30 flex items-center justify-center text-emerald-400">
              <MessageSquare size={22} />
            </div>
            <div>
              <h2 className="text-xl font-bold text-white flex items-center gap-2">
                WhatsApp Delivery Analytics & Customer Telemetry
                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse"></span>
                  Meta API v21.0
                </span>
              </h2>
              <p className="text-sm text-slate-400">
                Official Business Sender: <span className="text-slate-200 font-mono">+973 3341 9252</span> • Tracking real-time delivered & read receipts (blue ticks)
              </p>
            </div>
          </div>
        </div>

        {/* Header Action Buttons */}
        <div className="flex flex-wrap items-center gap-3">
          <button
            onClick={() => fetchData(true)}
            disabled={refreshing}
            className="flex items-center gap-2 px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-sm font-semibold transition border border-slate-700 disabled:opacity-50"
          >
            <RefreshCw size={15} className={refreshing ? 'animate-spin text-emerald-400' : ''} />
            <span>Refresh</span>
          </button>

          <button
            onClick={handleRunPrePaydayBatch}
            disabled={prePaydayRunning}
            className="flex items-center gap-2 px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-semibold transition shadow-md disabled:opacity-50"
          >
            <FileText size={16} />
            <span>{prePaydayRunning ? 'Processing...' : 'Run Pre-Payday Statements'}</span>
          </button>

          <button
            onClick={handleOpenBatchModal}
            className="flex items-center gap-2 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-semibold transition shadow-md shadow-emerald-900/30"
          >
            <Sparkles size={16} />
            <span>Onboard Existing Customers</span>
          </button>
        </div>
      </div>

      {/* 2. Top Metric KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {/* Card 1: Delivery Success Rate */}
        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5 shadow-lg relative overflow-hidden">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold uppercase tracking-wider text-slate-400">Delivery Rate</span>
            <div className="p-2 rounded-xl bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
              <CheckCheck size={18} />
            </div>
          </div>
          <div className="mt-3 flex items-baseline gap-2">
            <span className="text-3xl font-black text-white">
              {metrics ? `${metrics.deliveryRatePct}%` : '---'}
            </span>
            <span className="text-xs text-emerald-400 font-medium">Meta Verified</span>
          </div>
          <p className="mt-1 text-xs text-slate-400">
            {metrics ? `${metrics.totalDelivered} delivered out of ${metrics.totalSent} sent` : 'Calculating...'}
          </p>
          <div className="mt-3 h-1.5 w-full bg-slate-800 rounded-full overflow-hidden">
            <div
              className="h-full bg-emerald-500 rounded-full transition-all duration-500"
              style={{ width: `${Math.min(metrics?.deliveryRatePct || 0, 100)}%` }}
            ></div>
          </div>
        </div>

        {/* Card 2: Read / Open Rate */}
        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5 shadow-lg relative overflow-hidden">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold uppercase tracking-wider text-slate-400">Read / Seen Rate</span>
            <div className="p-2 rounded-xl bg-sky-500/10 text-sky-400 border border-sky-500/20">
              <Eye size={18} />
            </div>
          </div>
          <div className="mt-3 flex items-baseline gap-2">
            <span className="text-3xl font-black text-sky-400">
              {metrics ? `${metrics.readRatePct}%` : '---'}
            </span>
            <span className="text-xs text-sky-400/80 font-medium">Blue Checkmarks</span>
          </div>
          <p className="mt-1 text-xs text-slate-400">
            {metrics ? `${metrics.totalRead} customers opened & viewed message` : 'Calculating...'}
          </p>
          <div className="mt-3 h-1.5 w-full bg-slate-800 rounded-full overflow-hidden">
            <div
              className="h-full bg-sky-500 rounded-full transition-all duration-500"
              style={{ width: `${Math.min(metrics?.readRatePct || 0, 100)}%` }}
            ></div>
          </div>
        </div>

        {/* Card 3: Phone Number Coverage */}
        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5 shadow-lg relative overflow-hidden">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold uppercase tracking-wider text-slate-400">Phone Coverage</span>
            <div className="p-2 rounded-xl bg-amber-500/10 text-amber-400 border border-amber-500/20">
              <Smartphone size={18} />
            </div>
          </div>
          <div className="mt-3 flex items-baseline gap-2">
            <span className="text-3xl font-black text-white">
              {metrics ? `${metrics.phoneCoveragePct}%` : '---'}
            </span>
            <span className="text-xs text-amber-400 font-medium">
              {metrics ? `${metrics.customersWithPhone}/${metrics.totalCustomers}` : ''}
            </span>
          </div>
          <p className="mt-1 text-xs text-slate-400">
            Accounts with active WhatsApp registered
          </p>
          <div className="mt-3 h-1.5 w-full bg-slate-800 rounded-full overflow-hidden">
            <div
              className="h-full bg-amber-500 rounded-full transition-all duration-500"
              style={{ width: `${Math.min(metrics?.phoneCoveragePct || 0, 100)}%` }}
            ></div>
          </div>
        </div>

        {/* Card 4: Action Needed (Missing Phone / Failed) */}
        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5 shadow-lg relative overflow-hidden">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold uppercase tracking-wider text-slate-400">Missing Phones</span>
            <div className="p-2 rounded-xl bg-rose-500/10 text-rose-400 border border-rose-500/20">
              <AlertCircle size={18} />
            </div>
          </div>
          <div className="mt-3 flex items-baseline gap-2">
            <span className="text-3xl font-black text-rose-400">
              {metrics ? metrics.customersWithoutPhone : '---'}
            </span>
            <span className="text-xs text-rose-400/80 font-medium">Accounts</span>
          </div>
          <p className="mt-1 text-xs text-slate-400">
            Collect phone at checkout counter for 100% coverage
          </p>
          <div className="mt-3 flex items-center gap-2 text-[11px] text-slate-500">
            <span>Failed sends: <strong className="text-slate-300">{metrics?.totalFailed || 0}</strong></span>
            <span>•</span>
            <span>Onboarded: <strong className="text-slate-300">{metrics?.onboardedCustomers || 0}</strong></span>
          </div>
        </div>
      </div>

      {/* 3. Existing Customer Onboarding Command Banner */}
      <div className="bg-gradient-to-r from-emerald-950/60 via-slate-900 to-indigo-950/60 border border-emerald-500/30 rounded-2xl p-5 flex flex-col md:flex-row items-center justify-between gap-4">
        <div className="flex items-center gap-4">
          <div className="w-12 h-12 rounded-2xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center text-emerald-400 shrink-0">
            <Users size={24} />
          </div>
          <div>
            <h3 className="text-base font-bold text-white">
              1-Click Onboard Existing Customers
            </h3>
            <p className="text-xs text-slate-300 max-w-2xl mt-0.5">
              Automatically identify accounts created prior to WhatsApp setup. Delivers a clean welcome message in plain English with their personalized digital pass link (<code className="text-emerald-300">askar-khata-pwa.vercel.app</code>) safely rate-limited at 200ms intervals.
            </p>
          </div>
        </div>

        <button
          onClick={handleOpenBatchModal}
          className="px-5 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-sm font-bold transition shadow-lg shrink-0 flex items-center gap-2"
        >
          <Send size={15} />
          <span>Launch Onboarding Wizard</span>
        </button>
      </div>

      {/* 4. Real-Time Delivery Ledger & Activity Table */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-xl">
        {/* Ledger Header & Search/Filter Controls */}
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-5 border-b border-slate-800">
          <div>
            <h3 className="text-base font-bold text-white flex items-center gap-2">
              Delivery Telemetry Ledger
              <span className="px-2 py-0.5 rounded-full text-xs font-semibold bg-slate-800 text-slate-300 border border-slate-700">
                {filteredLogs.length} Records
              </span>
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">
              Real-time audit log of all outbound messages with double checkmark verification
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {/* Search */}
            <div className="relative">
              <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
              <input
                type="text"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Search name, phone, or ID..."
                className="pl-9 pr-3 py-1.5 rounded-xl bg-slate-800 border border-slate-700 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-emerald-500 w-56 transition"
              />
            </div>

            {/* Status Filter */}
            <select
              value={statusFilter}
              onChange={(e: any) => setStatusFilter(e.target.value)}
              className="px-3 py-1.5 rounded-xl bg-slate-800 border border-slate-700 text-xs text-slate-200 focus:outline-none focus:border-emerald-500 font-medium"
            >
              <option value="ALL">All Statuses</option>
              <option value="READ">🔵 Read (Seen)</option>
              <option value="DELIVERED">⚪ Delivered</option>
              <option value="SENT">🟡 Sent</option>
              <option value="FAILED">🔴 Failed</option>
            </select>

            {/* Type Filter */}
            <select
              value={typeFilter}
              onChange={(e: any) => setTypeFilter(e.target.value)}
              className="px-3 py-1.5 rounded-xl bg-slate-800 border border-slate-700 text-xs text-slate-200 focus:outline-none focus:border-emerald-500 font-medium"
            >
              <option value="ALL">All Message Types</option>
              <option value="ONBOARDING">Onboarding (Pass)</option>
              <option value="PRE_PAYDAY_STATEMENT">Pre-Payday Statement</option>
            </select>
          </div>
        </div>

        {/* Ledger Table */}
        <div className="overflow-x-auto mt-4">
          <table className="w-full text-left text-xs border-collapse">
            <thead>
              <tr className="border-b border-slate-800 text-[11px] font-bold uppercase tracking-wider text-slate-400 bg-slate-950/40">
                <th className="py-3 px-4">Customer</th>
                <th className="py-3 px-4">Phone Number</th>
                <th className="py-3 px-4">Message Type</th>
                <th className="py-3 px-4">Status & Telemetry</th>
                <th className="py-3 px-4">Balance Snapshot</th>
                <th className="py-3 px-4">Sent At</th>
                <th className="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {loading && logs.length === 0 ? (
                <tr>
                  <td colSpan={7} className="text-center py-12 text-slate-500">
                    <RefreshCw size={24} className="animate-spin mx-auto text-emerald-400 mb-2" />
                    <span>Loading WhatsApp delivery logs...</span>
                  </td>
                </tr>
              ) : filteredLogs.length === 0 ? (
                <tr>
                  <td colSpan={7} className="text-center py-12 text-slate-500">
                    No message records match your search criteria.
                  </td>
                </tr>
              ) : (
                filteredLogs.map((log) => {
                  const isRead = log.status === 'READ';
                  const isDelivered = log.status === 'DELIVERED';
                  const isSent = log.status === 'SENT';
                  const isFailed = log.status === 'FAILED';

                  return (
                    <tr key={log.id} className="hover:bg-slate-800/40 transition">
                      {/* Customer */}
                      <td className="py-3.5 px-4 font-medium text-white">
                        <div className="font-semibold text-slate-100">{log.customerName}</div>
                        <div className="text-[10px] text-slate-500 font-mono truncate max-w-[140px]">{log.customerId}</div>
                      </td>

                      {/* Phone Number */}
                      <td className="py-3.5 px-4">
                        <a
                          href={`https://wa.me/${log.phone.replace(/\D/g, '')}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="font-mono text-emerald-400 hover:text-emerald-300 hover:underline flex items-center gap-1"
                        >
                          +{log.phone}
                          <ExternalLink size={10} className="opacity-60" />
                        </a>
                      </td>

                      {/* Message Type */}
                      <td className="py-3.5 px-4">
                        {log.messageType === 'ONBOARDING' ? (
                          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[10px] font-bold bg-emerald-500/10 text-emerald-300 border border-emerald-500/20">
                            <Sparkles size={11} />
                            Onboarding Pass
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[10px] font-bold bg-indigo-500/10 text-indigo-300 border border-indigo-500/20">
                            <FileText size={11} />
                            Pre-Payday Bill
                          </span>
                        )}
                      </td>

                      {/* Status & Telemetry */}
                      <td className="py-3.5 px-4">
                        {isRead && (
                          <div className="flex flex-col">
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-sky-500/15 text-sky-400 border border-sky-500/30 w-fit">
                              <CheckCheck size={13} className="text-sky-400" />
                              Read (Seen)
                            </span>
                            {log.readAt && (
                              <span className="text-[10px] text-slate-400 mt-0.5">
                                Read at {new Date(log.readAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                              </span>
                            )}
                          </div>
                        )}

                        {isDelivered && (
                          <div className="flex flex-col">
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-slate-700/60 text-slate-300 border border-slate-600 w-fit">
                              <CheckCheck size={13} className="text-slate-400" />
                              Delivered
                            </span>
                            {log.deliveredAt && (
                              <span className="text-[10px] text-slate-400 mt-0.5">
                                Arrived {new Date(log.deliveredAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                              </span>
                            )}
                          </div>
                        )}

                        {isSent && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-500/15 text-amber-300 border border-amber-500/30">
                            <Check size={12} className="text-amber-300" />
                            Sent (Pending)
                          </span>
                        )}

                        {isFailed && (
                          <div className="flex flex-col">
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-rose-500/15 text-rose-300 border border-rose-500/30 w-fit">
                              <AlertCircle size={12} className="text-rose-400" />
                              Failed
                            </span>
                            {log.errorMessage && (
                              <span className="text-[10px] text-rose-400/90 mt-0.5 max-w-[160px] truncate" title={log.errorMessage}>
                                {log.errorMessage}
                              </span>
                            )}
                          </div>
                        )}
                      </td>

                      {/* Balance Snapshot */}
                      <td className="py-3.5 px-4 font-mono font-medium text-slate-200">
                        BD {Number(log.balanceSnapshot || 0).toFixed(3)}
                      </td>

                      {/* Sent At */}
                      <td className="py-3.5 px-4 text-slate-400 text-[11px]">
                        <div>{new Date(log.sentAt).toLocaleDateString()}</div>
                        <div className="text-[10px] text-slate-500">{new Date(log.sentAt).toLocaleTimeString()}</div>
                      </td>

                      {/* Actions */}
                      <td className="py-3.5 px-4 text-right">
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            onClick={() => setSelectedMessage(log)}
                            title="Inspect Sent Message Text"
                            className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-sky-400 hover:text-white transition border border-slate-700"
                          >
                            <Eye size={13} />
                          </button>

                          {log.pwaLink && (
                            <button
                              onClick={() => handleCopyLink(log.pwaLink)}
                              title="Copy Customer PWA Link"
                              className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white transition border border-slate-700"
                            >
                              <Copy size={13} />
                            </button>
                          )}

                          <button
                            onClick={() => handleRetryMessage(log.id)}
                            disabled={actionLoadingId === log.id}
                            title="Resend WhatsApp Message"
                            className="p-1.5 rounded-lg bg-emerald-950/60 hover:bg-emerald-900 text-emerald-400 hover:text-emerald-300 transition border border-emerald-500/30 disabled:opacity-50"
                          >
                            <RotateCcw size={13} className={actionLoadingId === log.id ? 'animate-spin' : ''} />
                          </button>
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

      {/* 5. Batch Onboarding Modal */}
      {batchModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-2xl max-h-[90vh] shadow-2xl flex flex-col overflow-hidden animate-in fade-in zoom-in-95 duration-150">
            {/* Modal Header */}
            <div className="p-5 border-b border-slate-800 flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center text-emerald-400">
                  <Sparkles size={18} />
                </div>
                <div>
                  <h3 className="text-base font-bold text-white">
                    Onboard Existing Khata Accounts
                  </h3>
                  <p className="text-xs text-slate-400">
                    Send personalized digital pass links to all customers created prior to WhatsApp setup
                  </p>
                </div>
              </div>
              <button
                onClick={() => setBatchModalOpen(false)}
                className="p-2 rounded-xl text-slate-400 hover:text-white hover:bg-slate-800 transition"
              >
                <X size={18} />
              </button>
            </div>

            {/* Modal Body */}
            <div className="p-6 overflow-y-auto space-y-5 flex-1">
              {batchLoading ? (
                <div className="py-12 text-center text-slate-400 space-y-3">
                  <RefreshCw size={28} className="animate-spin mx-auto text-emerald-400" />
                  <p className="text-sm">Scanning database for un-onboarded customers...</p>
                </div>
              ) : batchProgress ? (
                <div className="py-8 text-center space-y-4">
                  {batchProgress.running ? (
                    <>
                      <RefreshCw size={36} className="animate-spin mx-auto text-emerald-400" />
                      <h4 className="text-lg font-bold text-white">Dispatching WhatsApp Messages...</h4>
                      <p className="text-xs text-slate-400 max-w-md mx-auto">
                        Pacing requests at 200ms intervals to comply with Meta Cloud API rate limits. Please keep this window open.
                      </p>
                    </>
                  ) : (
                    <>
                      <div className="w-16 h-16 rounded-full bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-center mx-auto text-emerald-400">
                        <CheckCheck size={32} />
                      </div>
                      <h4 className="text-lg font-bold text-white">Batch Onboarding Complete!</h4>
                      <div className="flex justify-center gap-6 text-sm">
                        <span className="text-emerald-400 font-semibold">
                          ✅ Dispatched: {batchProgress.sent}
                        </span>
                        {batchProgress.failed > 0 && (
                          <span className="text-rose-400 font-semibold">
                            ⚠️ Failed: {batchProgress.failed}
                          </span>
                        )}
                      </div>
                    </>
                  )}
                </div>
              ) : (
                <>
                  {/* Summary Metric Chips */}
                  <div className="grid grid-cols-3 gap-3">
                    <div className="bg-slate-950/60 border border-slate-800 rounded-xl p-3 text-center">
                      <span className="text-[10px] font-bold text-slate-500 uppercase">Total Accounts</span>
                      <div className="text-xl font-bold text-white mt-1">{batchPreview?.totalCustomers || 0}</div>
                    </div>
                    <div className="bg-emerald-950/30 border border-emerald-500/30 rounded-xl p-3 text-center">
                      <span className="text-[10px] font-bold text-emerald-400 uppercase">Ready to Onboard</span>
                      <div className="text-xl font-bold text-emerald-300 mt-1">{batchPreview?.eligibleToSend || 0}</div>
                    </div>
                    <div className="bg-rose-950/30 border border-rose-500/30 rounded-xl p-3 text-center">
                      <span className="text-[10px] font-bold text-rose-400 uppercase">Missing Phone</span>
                      <div className="text-xl font-bold text-rose-300 mt-1">{batchPreview?.missingPhoneCount || 0}</div>
                    </div>
                  </div>

                  {/* Eligible Customers Preview List */}
                  <div>
                    <h4 className="text-xs font-bold uppercase tracking-wider text-slate-400 mb-2 flex items-center justify-between">
                      <span>Eligible Customers Preview ({batchPreview?.eligibleCustomers?.length || 0} shown)</span>
                      <span className="text-[11px] text-emerald-400 font-normal">Valid WhatsApp Registered</span>
                    </h4>
                    <div className="border border-slate-800 rounded-xl max-h-56 overflow-y-auto divide-y divide-slate-800/80 bg-slate-950/30">
                      {batchPreview?.eligibleCustomers?.map((c) => (
                        <div key={c.id} className="p-2.5 px-3 flex items-center justify-between text-xs">
                          <div>
                            <div className="font-semibold text-white">{c.name}</div>
                            <div className="text-[11px] font-mono text-emerald-400">{c.phone}</div>
                          </div>
                          <div className="text-right">
                            <span className="text-xs font-mono font-medium text-slate-300">
                              BD {Number(c.balance || 0).toFixed(3)}
                            </span>
                            <div className="text-[10px] text-slate-500">Current Debt</div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Notice for Missing Phone Customers */}
                  {(batchPreview?.missingPhoneCount || 0) > 0 && (
                    <div className="bg-amber-950/20 border border-amber-500/30 rounded-xl p-3 text-xs text-amber-300 flex items-start gap-2.5">
                      <AlertCircle size={16} className="text-amber-400 shrink-0 mt-0.5" />
                      <div>
                        <strong>{batchPreview?.missingPhoneCount} customer(s) do not have a phone number.</strong>
                        <p className="text-[11px] text-amber-300/80 mt-0.5">
                          They will be automatically skipped in this batch. Cashiers will be prompted to record their phone number during their next in-store transaction.
                        </p>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>

            {/* Modal Footer */}
            <div className="p-4 border-t border-slate-800 bg-slate-950/40 flex items-center justify-between">
              <button
                onClick={() => setBatchModalOpen(false)}
                className="px-4 py-2 rounded-xl text-slate-300 hover:text-white hover:bg-slate-800 text-xs font-medium transition"
              >
                {batchProgress?.done ? 'Close' : 'Cancel'}
              </button>

              {!batchProgress?.done && (
                <button
                  onClick={handleRunBatchOnboarding}
                  disabled={batchLoading || (batchPreview?.eligibleToSend || 0) === 0 || batchProgress?.running}
                  className="flex items-center gap-2 px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold transition shadow-lg disabled:opacity-50"
                >
                  <Send size={14} />
                  <span>Send Onboarding to {batchPreview?.eligibleToSend || 0} Accounts</span>
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 6. Message Body Inspector Modal */}
      {selectedMessage && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-3xl max-w-lg w-full overflow-hidden shadow-2xl animate-in fade-in zoom-in-95 duration-200">
            {/* Header */}
            <div className="p-5 border-b border-slate-800 flex items-center justify-between bg-slate-950/60">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-2xl bg-emerald-500/20 text-emerald-400 flex items-center justify-center border border-emerald-500/30">
                  <MessageSquare size={20} />
                </div>
                <div>
                  <h3 className="text-base font-bold text-white flex items-center gap-2">
                    <span>{selectedMessage.customerName}</span>
                    <span className="text-xs font-mono text-emerald-400">+{selectedMessage.phone}</span>
                  </h3>
                  <p className="text-xs text-slate-400">
                    Dispatched on {new Date(selectedMessage.sentAt).toLocaleString()}
                  </p>
                </div>
              </div>
              <button
                onClick={() => setSelectedMessage(null)}
                className="p-2 text-slate-400 hover:text-white hover:bg-slate-800 rounded-xl transition"
              >
                <X size={18} />
              </button>
            </div>

            {/* Simulated WhatsApp Chat Bubble */}
            <div className="p-6 bg-slate-950 space-y-4">
              <div className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider text-center">
                Official Meta WhatsApp Message Body
              </div>

              <div className="bg-emerald-950/40 border border-emerald-500/30 rounded-2xl p-4 text-emerald-100 text-xs leading-relaxed space-y-3 font-sans shadow-md">
                <div className="font-bold text-emerald-400 text-sm flex items-center gap-1.5">
                  <span>🛒</span> Layali Askar Coldstore
                </div>

                <p>
                  Hello <strong>{selectedMessage.customerName}</strong>,<br />
                  {selectedMessage.messageType === 'ONBOARDING'
                    ? 'Your Khata grocery account is now ready!'
                    : `Reminder: Tomorrow is salary / payday.\nTotal Bill Due: BD ${Number(selectedMessage.balanceSnapshot || 0).toFixed(3)}`}
                </p>

                <div className="bg-black/30 p-2.5 rounded-xl border border-emerald-500/20 text-[11px] space-y-1">
                  <div className="font-semibold text-white">📱 Open your digital card here:</div>
                  <a
                    href={selectedMessage.pwaLink || '#'}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-sky-400 hover:underline break-all font-mono text-[10px] block"
                  >
                    {selectedMessage.pwaLink}
                  </a>
                </div>

                {selectedMessage.messageType === 'ONBOARDING' && (
                  <ul className="text-[11px] text-emerald-200/90 list-disc list-inside space-y-0.5">
                    <li>Check your daily purchases</li>
                    <li>Check your balance anytime</li>
                    <li>Pay easily with BenefitPay</li>
                  </ul>
                )}

                <div className="pt-2 border-t border-emerald-500/20 text-[10px] text-emerald-400/80 flex items-center justify-between">
                  <span>Layali Askar Coldstore, Bahrain</span>
                  <span className="flex items-center gap-1 font-mono text-[9px] text-slate-400">
                    ID: {selectedMessage.id.slice(0, 14)}...
                  </span>
                </div>
              </div>
            </div>

            {/* Footer */}
            <div className="p-4 border-t border-slate-800 bg-slate-900/80 flex items-center justify-between gap-3">
              <a
                href={`https://wa.me/${selectedMessage.phone.replace(/\D/g, '')}`}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold transition shadow"
              >
                <ExternalLink size={13} />
                <span>Open Chat in WhatsApp</span>
              </a>

              {selectedMessage.pwaLink && (
                <a
                  href={selectedMessage.pwaLink}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium transition border border-slate-700"
                >
                  <span>Open Customer Card</span>
                  <ExternalLink size={12} />
                </a>
              )}

              <button
                onClick={() => setSelectedMessage(null)}
                className="px-4 py-2 rounded-xl text-slate-400 hover:text-white hover:bg-slate-800 text-xs font-medium transition"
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
