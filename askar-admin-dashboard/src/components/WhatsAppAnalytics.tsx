import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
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
  FileText,
  DollarSign,
  ChevronRight,
  ShieldCheck,
  Zap,
  ArrowUpRight
} from 'lucide-react';

interface WhatsAppAnalyticsProps {
  apiBase: string;
  autoOpenBatchModal?: boolean;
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
  body?: string;
  direction?: 'OUTBOUND' | 'INBOUND';
}

interface ChatThread {
  customerId: string;
  customerName: string;
  phone: string;
  balance: number;
  lastMessageAt: string;
  messageCount: number;
  unreadCount: number;
  lastMessageBody: string | null;
  lastMessageType: string;
  lastMessageStatus: string;
  lastMessageDirection: string;
}

interface ChatMessage {
  id: string;
  customerId: string;
  customerName: string;
  phone: string;
  messageType: string;
  status: string;
  sentAt: string;
  deliveredAt: string | null;
  readAt: string | null;
  failedAt: string | null;
  pwaLink: string | null;
  balanceSnapshot: number;
  body: string;
  direction: 'OUTBOUND' | 'INBOUND';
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

export function WhatsAppAnalytics({ apiBase, autoOpenBatchModal }: WhatsAppAnalyticsProps) {
  const getPin = () => localStorage.getItem('askar_manager_pin') || '1234';

  const [viewMode, setViewMode] = useState<'chat' | 'table'>('chat');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [metrics, setMetrics] = useState<AnalyticsMetrics | null>(null);
  const [logs, setLogs] = useState<MessageLog[]>([]);
  const [serviceStatus, setServiceStatus] = useState<any>(null);

  // Chat Messenger state
  const [chats, setChats] = useState<ChatThread[]>([]);
  const [selectedCustomerId, setSelectedCustomerId] = useState<string | null>(null);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [chatLoading, setChatLoading] = useState(false);
  const [chatSearch, setChatSearch] = useState('');
  const [customMessage, setCustomMessage] = useState('');
  const [sendingCustom, setSendingCustom] = useState(false);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  // Filters & Search for Table View
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'READ' | 'DELIVERED' | 'SENT' | 'FAILED'>('ALL');
  const [typeFilter, setTypeFilter] = useState<'ALL' | 'ONBOARDING' | 'PRE_PAYDAY_STATEMENT'>('ALL');

  // Batch Onboarding Modal State
  const [batchModalOpen, setBatchModalOpen] = useState(false);
  const [batchLoading, setBatchLoading] = useState(false);
  const [batchPreview, setBatchPreview] = useState<BatchPreview | null>(null);
  const [includeAlreadyOnboarded, setIncludeAlreadyOnboarded] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{
    running: boolean;
    done: boolean;
    sent: number;
    failed: number;
    total: number;
    percent: number;
    statusText?: string;
  } | null>(null);

  // Quick Action states
  const [actionLoadingId, setActionLoadingId] = useState<string | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [prePaydayRunning, setPrePaydayRunning] = useState(false);
  const [selectedMessage, setSelectedMessage] = useState<MessageLog | null>(null);

  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 3500);
  };

  // 1. Fetch Analytics, Chats & Status
  const fetchData = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);

    try {
      const pin = getPin();
      const [analyticsRes, statusRes, chatsRes] = await Promise.all([
        fetch(`${apiBase}/api/whatsapp/analytics`, {
          headers: { 'x-manager-pin': pin }
        }).then(r => r.json()).catch(() => null),
        fetch(`${apiBase}/api/whatsapp/status`).then(r => r.json()).catch(() => null),
        fetch(`${apiBase}/api/whatsapp/chats`, {
          headers: { 'x-manager-pin': pin }
        }).then(r => r.json()).catch(() => null)
      ]);

      if (analyticsRes?.success) {
        setMetrics(analyticsRes.metrics);
        setLogs(analyticsRes.recentLogs || []);
      }
      if (statusRes?.success) {
        setServiceStatus(statusRes);
      }
      if (chatsRes?.success && Array.isArray(chatsRes.chats)) {
        setChats(chatsRes.chats);
        if (!selectedCustomerId && chatsRes.chats.length > 0) {
          setSelectedCustomerId(chatsRes.chats[0].customerId);
        }
      }
    } catch (err) {
      console.error('Failed to load WhatsApp telemetry:', err);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [apiBase, selectedCustomerId]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // 2. Fetch Chat Thread when selected customer changes
  const loadChatThread = useCallback(async (custId: string) => {
    if (!custId) return;
    setChatLoading(true);
    try {
      const pin = getPin();
      const res = await fetch(`${apiBase}/api/whatsapp/chat/${encodeURIComponent(custId)}`, {
        headers: { 'x-manager-pin': pin }
      }).then(r => r.json()).catch(() => null);

      if (res?.success && Array.isArray(res.messages)) {
        setChatMessages(res.messages);
      }
    } catch (err) {
      console.error('Failed to load customer chat thread:', err);
    } finally {
      setChatLoading(false);
    }
  }, [apiBase]);

  useEffect(() => {
    if (selectedCustomerId) {
      loadChatThread(selectedCustomerId);
    }
  }, [selectedCustomerId, loadChatThread]);

  // Auto-scroll chat to bottom
  useEffect(() => {
    if (viewMode === 'chat' && chatMessages.length > 0) {
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [chatMessages, viewMode]);

  const activeChat = useMemo(() => {
    return chats.find(c => c.customerId === selectedCustomerId) || null;
  }, [chats, selectedCustomerId]);

  // 3. Send Custom Chat Message
  const handleSendCustomMessage = async (textToSend?: string) => {
    const text = (textToSend || customMessage).trim();
    if (!text || !activeChat) return;

    setSendingCustom(true);
    try {
      const pin = getPin();
      const res = await fetch(`${apiBase}/api/whatsapp/send-chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-manager-pin': pin },
        body: JSON.stringify({
          customerId: activeChat.customerId,
          phone: activeChat.phone,
          message: text
        })
      }).then(r => r.json());

      if (res?.success) {
        setCustomMessage('');
        showToast('✅ WhatsApp message delivered to customer!');
        await loadChatThread(activeChat.customerId);
        fetchData(true);
      } else {
        alert(`Failed to send message: ${res?.error || 'Unknown error'}`);
      }
    } catch (err: any) {
      alert(`Network error: ${err.message}`);
    } finally {
      setSendingCustom(false);
    }
  };

  // Quick Action Template Dispatches
  const handleSendTemplate = async (type: 'ONBOARDING' | 'REMINDER' | 'RECEIPT') => {
    if (!activeChat) return;

    if (type === 'ONBOARDING') {
      setSendingCustom(true);
      try {
        const pin = getPin();
        const res = await fetch(`${apiBase}/api/whatsapp/send-onboarding/${encodeURIComponent(activeChat.customerId)}?force=true`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-manager-pin': pin },
          body: JSON.stringify({ force: true })
        }).then(r => r.json());

        if (res?.success) {
          showToast('✅ Official Meta Onboarding Template dispatched!');
          await loadChatThread(activeChat.customerId);
          fetchData(true);
        } else {
          alert(`Failed to send onboarding template: ${res?.error || 'Unknown error'}`);
        }
      } catch (err: any) {
        alert(`Network error: ${err.message}`);
      } finally {
        setSendingCustom(false);
      }
      return;
    }

    if (type === 'REMINDER') {
      setSendingCustom(true);
      try {
        const pin = getPin();
        const res = await fetch(`${apiBase}/api/whatsapp/send-pre-payday/${encodeURIComponent(activeChat.customerId)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-manager-pin': pin }
        }).then(r => r.json());

        if (res?.success) {
          showToast('📋 Official WhatsApp Statement Reminder dispatched!');
          await loadChatThread(activeChat.customerId);
          fetchData(true);
        } else {
          alert(`Failed to send reminder: ${res?.error || 'Unknown error'}`);
        }
      } catch (err: any) {
        alert(`Network error: ${err.message}`);
      } finally {
        setSendingCustom(false);
      }
      return;
    }

    const name = activeChat.customerName;
    const pwaUrl = `https://askar-khata-pwa.vercel.app/tab/${encodeURIComponent(activeChat.customerId)}`;
    let msg = `✅ *Layali Askar Coldstore*\n\nHello *${name}*,\nWe have received your payment! Thank you for clearing your Khata account.\n\n📱 *View Updated Card:*\n${pwaUrl}\n\n*Layali Askar Coldstore, Bahrain*`;

    handleSendCustomMessage(msg);
  };

  // 4. Batch Onboarding Preview
  const handleOpenBatchModal = async (forceParam?: boolean) => {
    const forceReSend = forceParam !== undefined ? forceParam : includeAlreadyOnboarded;
    setBatchModalOpen(true);
    setBatchLoading(true);
    try {
      const pin = getPin();
      const res = await fetch(`${apiBase}/api/whatsapp/batch-onboard-existing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-manager-pin': pin },
        body: JSON.stringify({ dryRun: true, limit: 300, force: forceReSend })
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

  useEffect(() => {
    if (autoOpenBatchModal) {
      setIncludeAlreadyOnboarded(true);  // pre-check the box so all customers show
      handleOpenBatchModal(true);         // force=true: bypass already-onboarded filter
    }
  }, [autoOpenBatchModal]);

  // 5. Execute Batch Onboarding (Resilient Chunked Dispatch)
  const handleRunBatchOnboarding = async () => {
    const totalEligible = batchPreview?.eligibleToSend || 0;
    if (totalEligible === 0) return;
    if (!window.confirm(`Send WhatsApp onboarding messages to ${totalEligible} existing customers?`)) {
      return;
    }

    const CHUNK_SIZE = 15;
    let currentOffset = 0;
    let totalSent = 0;
    let totalFailed = 0;

    setBatchProgress({
      running: true,
      done: false,
      sent: 0,
      failed: 0,
      total: totalEligible,
      percent: 0,
      statusText: `Starting batch dispatch to ${totalEligible} accounts...`
    });

    try {
      const pin = getPin();

      while (currentOffset < totalEligible) {
        const nextBatchCount = Math.min(CHUNK_SIZE, totalEligible - currentOffset);
        setBatchProgress({
          running: true,
          done: false,
          sent: totalSent,
          failed: totalFailed,
          total: totalEligible,
          percent: Math.round((currentOffset / totalEligible) * 100),
          statusText: `Dispatching accounts ${currentOffset + 1} to ${currentOffset + nextBatchCount} of ${totalEligible}...`
        });

        const res = await fetch(`${apiBase}/api/whatsapp/batch-onboard-existing`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-manager-pin': pin },
          body: JSON.stringify({
            dryRun: false,
            limit: CHUNK_SIZE,
            offset: currentOffset,
            delayMs: 200,
            force: includeAlreadyOnboarded
          })
        }).then(r => r.json());

        if (!res?.success) {
          throw new Error(res?.error || 'Batch chunk dispatch failed');
        }

        totalSent += (res.sentCount || 0);
        totalFailed += (res.failCount || 0);
        const attempted = res.attemptedCount || nextBatchCount;
        currentOffset += attempted;

        setBatchProgress({
          running: true,
          done: false,
          sent: totalSent,
          failed: totalFailed,
          total: totalEligible,
          percent: Math.min(100, Math.round((currentOffset / totalEligible) * 100)),
          statusText: `Sent ${totalSent} of ${totalEligible} messages...`
        });

        if (attempted === 0) break; // Avoid infinite loop if no more accounts
      }

      setBatchProgress({
        running: false,
        done: true,
        sent: totalSent,
        failed: totalFailed,
        total: totalEligible,
        percent: 100,
        statusText: `Completed! Sent: ${totalSent}, Failed: ${totalFailed}`
      });

      showToast(`✅ Successfully dispatched ${totalSent} onboarding messages!`);
      fetchData(true);
    } catch (err: any) {
      alert(`Batch error: ${err.message}`);
      setBatchProgress(prev => prev ? { ...prev, running: false, statusText: `Error: ${err.message}` } : null);
    }
  };

  // 6. Retry / Resend Message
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

  // 7. Trigger Pre-Payday Statements Batch
  const handleRunPrePaydayBatch = async () => {
    if (!window.confirm('Run the Pre-Payday Statements check now?')) {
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

  // 8. Copy Link Helper
  const handleCopyLink = (link: string | null) => {
    if (!link) return;
    navigator.clipboard.writeText(link);
    showToast('📋 Link copied to clipboard!');
  };

  // Filtered Chats for Left Sidebar
  const filteredChats = useMemo(() => {
    return chats.filter(c => {
      const q = chatSearch.toLowerCase();
      const matchName = (c.customerName || '').toLowerCase().includes(q);
      const matchPhone = (c.phone || '').includes(q);
      return matchName || matchPhone;
    });
  }, [chats, chatSearch]);

  // Filtered Logs for Table View
  const filteredLogs = useMemo(() => {
    return logs.filter(log => {
      const matchesSearch =
        log.customerName.toLowerCase().includes(searchTerm.toLowerCase()) ||
        log.phone.includes(searchTerm) ||
        log.id.toLowerCase().includes(searchTerm.toLowerCase());

      const matchesStatus = statusFilter === 'ALL' || log.status === statusFilter;
      const matchesType = typeFilter === 'ALL' || log.messageType === typeFilter;

      return matchesSearch && matchesStatus && matchesType;
    });
  }, [logs, searchTerm, statusFilter, typeFilter]);

  return (
    <div className="space-y-6">
      {/* Toast Notification */}
      {toastMessage && (
        <div className="fixed top-5 right-5 z-50 flex items-center gap-2.5 px-4 py-3 rounded-2xl bg-emerald-600 text-white font-medium shadow-2xl animate-in slide-in-from-top-3 duration-200 border border-emerald-400/40">
          <CheckCircle2 size={18} />
          <span>{toastMessage}</span>
        </div>
      )}

      {/* 1. Header Banner & View Switcher */}
      <div className="bg-slate-900 border border-slate-800 rounded-3xl p-6 shadow-xl flex flex-col lg:flex-row lg:items-center justify-between gap-5">
        <div>
          <div className="flex items-center gap-3">
            <div className="w-12 h-12 rounded-2xl bg-emerald-950/80 border border-emerald-500/30 flex items-center justify-center text-emerald-400 shadow-inner">
              <MessageSquare size={24} />
            </div>
            <div>
              <h2 className="text-xl font-bold text-white flex items-center gap-2.5">
                WhatsApp Live Customer Center
                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                  <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse"></span>
                  Meta Cloud API • CONNECTED
                </span>
              </h2>
              <p className="text-sm text-slate-400 mt-0.5">
                Official Business Number: <span className="text-emerald-400 font-mono font-bold">+973 3341 9252</span> (Layali Cold Store)
              </p>
            </div>
          </div>
        </div>

        {/* View Switcher & Action Buttons */}
        <div className="flex flex-wrap items-center gap-3">
          {/* Main View Toggle */}
          <div className="flex items-center p-1 bg-slate-950 border border-slate-800 rounded-2xl shadow-inner">
            <button
              onClick={() => setViewMode('chat')}
              className={`flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-bold transition ${viewMode === 'chat'
                  ? 'bg-emerald-600 text-white shadow-md'
                  : 'text-slate-400 hover:text-white'
                }`}
            >
              <MessageSquare size={14} />
              <span>WhatsApp Chat View</span>
              <span className="ml-1 px-1.5 py-0.2 rounded-full bg-emerald-950 text-emerald-300 text-[10px] font-mono">
                {chats.length}
              </span>
            </button>

            <button
              onClick={() => setViewMode('table')}
              className={`flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-bold transition ${viewMode === 'table'
                  ? 'bg-emerald-600 text-white shadow-md'
                  : 'text-slate-400 hover:text-white'
                }`}
            >
              <FileText size={14} />
              <span>Analytics & Table</span>
            </button>
          </div>

          <button
            onClick={() => fetchData(true)}
            disabled={refreshing}
            className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold transition border border-slate-700 disabled:opacity-50"
          >
            <RefreshCw size={14} className={refreshing ? 'animate-spin text-emerald-400' : ''} />
            <span>Refresh</span>
          </button>

          <button
            onClick={handleRunPrePaydayBatch}
            disabled={prePaydayRunning}
            className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold transition shadow-md disabled:opacity-50"
          >
            <FileText size={14} />
            <span>{prePaydayRunning ? 'Processing...' : 'Run Payday Statements'}</span>
          </button>

          <button
            onClick={() => handleOpenBatchModal()}
            className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-gradient-to-r from-emerald-600 to-green-600 hover:from-emerald-500 hover:to-green-500 text-white text-xs font-bold transition shadow-lg shadow-emerald-900/40 cursor-pointer active:scale-95 border border-emerald-400/30"
            title="Broadcast official digital Khata card via WhatsApp to all eligible customers"
          >
            <Sparkles size={14} />
            <span>🚀 Batch Onboard Existing</span>
          </button>
        </div>
      </div>

      {/* ========================================================
          VIEW 1: AUTHENTIC WHATSAPP WEB CHAT VIEW
         ======================================================== */}
      {viewMode === 'chat' && (
        <div className="bg-[#0b141a] border border-slate-800 rounded-3xl overflow-hidden shadow-2xl flex flex-col md:flex-row h-[740px]">
          {/* LEFT SIDEBAR: Customer Chat List */}
          <div className="w-full md:w-80 lg:w-96 bg-[#111b21] border-r border-[#222e35] flex flex-col h-full">
            {/* Sidebar Header */}
            <div className="p-4 bg-[#202c33] border-b border-[#222e35] flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-full bg-emerald-600 text-white font-bold flex items-center justify-center text-sm shadow">
                  L
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-100">Layali Chats</h3>
                  <div className="flex items-center gap-1 text-[11px] text-emerald-400">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>
                    <span>{chats.length} Contacts Active</span>
                  </div>
                </div>
              </div>
            </div>

            {/* Search Input */}
            <div className="p-3 bg-[#111b21] border-b border-[#222e35]">
              <div className="relative">
                <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  placeholder="Search customer name or phone..."
                  value={chatSearch}
                  onChange={e => setChatSearch(e.target.value)}
                  className="w-full pl-9 pr-3 py-1.5 rounded-xl bg-[#202c33] border border-transparent focus:border-emerald-500 text-xs text-slate-200 placeholder-slate-500 focus:outline-none"
                />
              </div>
            </div>

            {/* Conversation Threads List */}
            <div className="flex-1 overflow-y-auto divide-y divide-[#222e35]/60">
              {filteredChats.length === 0 ? (
                <div className="p-8 text-center text-slate-500 text-xs">
                  No conversations match your search.
                </div>
              ) : (
                filteredChats.map(c => {
                  const isSelected = c.customerId === selectedCustomerId;
                  const initials = (c.customerName || 'C')
                    .split(' ')
                    .map(p => p[0])
                    .slice(0, 2)
                    .join('')
                    .toUpperCase();
                  const bal = Number(c.balance || 0);

                  return (
                    <div
                      key={c.customerId}
                      onClick={() => setSelectedCustomerId(c.customerId)}
                      className={`p-3.5 flex items-start gap-3 cursor-pointer transition ${isSelected
                          ? 'bg-[#2a3942]'
                          : 'hover:bg-[#202c33]/70'
                        }`}
                    >
                      {/* Avatar */}
                      <div className="relative flex-shrink-0">
                        <div className="w-11 h-11 rounded-full bg-gradient-to-br from-slate-700 to-slate-800 text-slate-200 font-bold flex items-center justify-center text-xs border border-slate-600">
                          {initials}
                        </div>
                        {bal > 0 && (
                          <span className="absolute -bottom-1 -right-1 w-3.5 h-3.5 rounded-full bg-amber-500 border-2 border-[#111b21]" title="Has Balance Due"></span>
                        )}
                      </div>

                      {/* Info */}
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center justify-between">
                          <h4 className="text-xs font-bold text-slate-100 truncate">
                            {c.customerName}
                          </h4>
                          <span className="text-[10px] text-slate-400 font-mono ml-1">
                            {c.lastMessageAt ? new Date(c.lastMessageAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''}
                          </span>
                        </div>

                        <div className="flex items-center justify-between mt-1">
                          <p className="text-[11px] text-slate-400 truncate flex items-center gap-1">
                            <CheckCheck size={12} className="text-sky-400 flex-shrink-0" />
                            <span>+{c.phone}</span>
                          </p>
                          {bal > 0 && (
                            <span className="text-[10px] font-mono font-bold text-amber-300 bg-amber-500/10 px-1.5 py-0.2 rounded border border-amber-500/20">
                              BD {bal.toFixed(3)}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* RIGHT CHAT AREA: Message Thread */}
          <div className="flex-1 flex flex-col bg-[#0b141a] h-full relative">
            {!activeChat ? (
              <div className="flex-1 flex flex-col items-center justify-center p-8 text-center bg-[#111b21]">
                <div className="w-16 h-16 rounded-3xl bg-emerald-500/10 text-emerald-400 flex items-center justify-center mb-4 border border-emerald-500/20 shadow-xl">
                  <MessageSquare size={32} />
                </div>
                <h3 className="text-base font-bold text-white">Layali WhatsApp Messenger</h3>
                <p className="text-xs text-slate-400 mt-1 max-w-sm">
                  Select a customer from the left list to inspect their messages and reply in real time.
                </p>
              </div>
            ) : (
              <>
                {/* Active Chat Header */}
                <div className="p-3.5 bg-[#202c33] border-b border-[#222e35] flex items-center justify-between shadow-md">
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-full bg-emerald-700 text-white font-bold flex items-center justify-center text-sm shadow">
                      {activeChat.customerName[0]}
                    </div>
                    <div>
                      <h3 className="text-sm font-bold text-white flex items-center gap-2">
                        <span>{activeChat.customerName}</span>
                        <span className="text-xs font-mono text-emerald-400">+{activeChat.phone}</span>
                      </h3>
                      <div className="flex items-center gap-2 text-[11px] text-slate-400">
                        <span>Khata Balance:</span>
                        <span className="font-mono font-bold text-amber-300">BD {Number(activeChat.balance || 0).toFixed(3)}</span>
                      </div>
                    </div>
                  </div>

                  {/* Header Actions */}
                  <div className="flex items-center gap-2">
                    <a
                      href={`https://wa.me/${activeChat.phone.replace(/\D/g, '')}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold transition shadow"
                    >
                      <ExternalLink size={12} />
                      <span>Open WhatsApp App</span>
                    </a>

                    <a
                      href={`https://askar-khata-pwa.vercel.app/tab/${encodeURIComponent(activeChat.customerId)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#111b21] hover:bg-slate-800 text-slate-200 text-xs font-medium transition border border-[#222e35]"
                    >
                      <span>Digital Card</span>
                      <ArrowUpRight size={12} />
                    </a>
                  </div>
                </div>

                {/* Messages Bubble History */}
                <div className="flex-1 overflow-y-auto p-4 space-y-3 bg-[#0b141a]">
                  {/* WhatsApp Date Divider */}
                  <div className="flex justify-center my-2">
                    <span className="px-3 py-1 rounded-lg bg-[#182229] text-[11px] text-slate-400 font-semibold uppercase tracking-wider shadow">
                      Official Meta WhatsApp Thread
                    </span>
                  </div>

                  {chatLoading ? (
                    <div className="p-8 text-center text-slate-500 text-xs flex items-center justify-center gap-2">
                      <RefreshCw size={14} className="animate-spin text-emerald-400" />
                      <span>Loading message history...</span>
                    </div>
                  ) : chatMessages.length === 0 ? (
                    <div className="p-8 text-center text-slate-500 text-xs">
                      No message history found for this customer.
                    </div>
                  ) : (
                    chatMessages.map(m => {
                      const isOutbound = m.direction === 'OUTBOUND';

                      return (
                        <div
                          key={m.id}
                          className={`flex ${isOutbound ? 'justify-end' : 'justify-start'}`}
                        >
                          <div
                            className={`rounded-2xl px-4 py-2.5 max-w-[85%] md:max-w-[70%] shadow-md text-xs leading-relaxed space-y-1.5 ${isOutbound
                                ? 'bg-[#005c4b] text-white rounded-tr-none'
                                : 'bg-[#202c33] text-slate-100 rounded-tl-none'
                              }`}
                          >
                            {/* Message Header tag */}
                            <div className="flex items-center justify-between text-[10px] opacity-75 font-semibold">
                              <span>
                                {isOutbound ? 'Layali Cold Store (Store Bot)' : m.customerName}
                              </span>
                              <span className="font-mono text-[9px] uppercase px-1.5 py-0.2 rounded bg-black/20">
                                {m.messageType || 'CHAT'}
                              </span>
                            </div>

                            {/* Message Body with preserved line breaks */}
                            <div className="whitespace-pre-wrap font-sans text-[13px] leading-relaxed break-words">
                              {m.body}
                            </div>

                            {/* Bottom row: timestamp & ticks */}
                            <div className="flex items-center justify-end gap-1 text-[10px] opacity-70 font-mono pt-1">
                              <span>
                                {m.sentAt ? new Date(m.sentAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''}
                              </span>
                              {isOutbound && (
                                m.status === 'READ' ? (
                                  <CheckCheck size={13} className="text-sky-300" title="Read (Blue Ticks)" />
                                ) : m.status === 'DELIVERED' ? (
                                  <CheckCheck size={13} className="text-slate-300" title="Delivered" />
                                ) : (
                                  <Check size={13} className="text-slate-300" title="Sent" />
                                )
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })
                  )}
                  <div ref={messagesEndRef} />
                </div>

                {/* Quick Templates Bar */}
                <div className="px-4 py-2 bg-[#202c33] border-t border-[#222e35] flex items-center justify-between gap-2 overflow-x-auto">
                  <div className="flex items-center gap-2 flex-shrink-0">
                    <span className="text-[11px] font-bold text-slate-400 flex-shrink-0">Official Templates:</span>
                    <button
                      onClick={() => handleSendTemplate('ONBOARDING')}
                      disabled={sendingCustom}
                      className="flex-shrink-0 px-2.5 py-1 rounded-lg bg-[#111b21] hover:bg-slate-700 text-emerald-400 hover:text-white text-[11px] font-semibold transition border border-[#222e35] flex items-center gap-1"
                      title="Sends official Meta template 'layali_onboarding' - reaches customer anytime outside 24h window"
                    >
                      <span>⚡ Official Digital Card Link</span>
                    </button>
                    <button
                      onClick={() => handleSendTemplate('REMINDER')}
                      disabled={sendingCustom}
                      className="flex-shrink-0 px-2.5 py-1 rounded-lg bg-[#111b21] hover:bg-slate-700 text-amber-300 hover:text-white text-[11px] font-semibold transition border border-[#222e35] flex items-center gap-1"
                      title="Sends pre-payday balance statement reminder"
                    >
                      <span>💰 Payday Statement Reminder</span>
                    </button>
                    <button
                      onClick={() => handleSendTemplate('RECEIPT')}
                      disabled={sendingCustom}
                      className="flex-shrink-0 px-2.5 py-1 rounded-lg bg-[#111b21] hover:bg-slate-700 text-sky-400 hover:text-white text-[11px] font-semibold transition border border-[#222e35] flex items-center gap-1"
                    >
                      <span>✅ Payment Thanks</span>
                    </button>
                  </div>

                  <a
                    href={`https://wa.me/${activeChat.phone.replace(/\D/g, '')}?text=${encodeURIComponent(customMessage || 'Hello ' + activeChat.customerName)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex-shrink-0 px-2.5 py-1 rounded-lg bg-emerald-600/20 hover:bg-emerald-600 text-emerald-300 hover:text-white text-[11px] font-semibold transition border border-emerald-500/30 flex items-center gap-1"
                    title="Direct 1-on-1 chat in WhatsApp App / Web (no 24h Meta restriction)"
                  >
                    <ExternalLink size={11} />
                    <span>Chat in WhatsApp</span>
                  </a>
                </div>

                {/* 24-Hour Policy Notice */}
                <div className="px-4 py-1.5 bg-[#182229] border-t border-[#222e35] flex items-center justify-between text-[10px] text-slate-400">
                  <span>ℹ️ Official Templates deliver anytime. Free-text requires the customer to have messaged within 24h.</span>
                  <a
                    href={`https://wa.me/${activeChat.phone.replace(/\D/g, '')}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-emerald-400 hover:underline flex items-center gap-0.5 ml-2 font-medium"
                  >
                    Open wa.me chat ↗
                  </a>
                </div>

                {/* Message Input Bar */}
                <div className="p-3 bg-[#202c33] border-t border-[#222e35] flex items-end gap-2">
                  <textarea
                    rows={1}
                    value={customMessage}
                    onChange={e => setCustomMessage(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        handleSendCustomMessage();
                      }
                    }}
                    placeholder={`Type a message to ${activeChat.customerName}... (Press Enter to Send)`}
                    className="flex-1 bg-[#2a3942] text-slate-100 placeholder-slate-400 text-xs rounded-2xl px-4 py-2.5 resize-none focus:outline-none focus:ring-1 focus:ring-emerald-500 max-h-24"
                  />
                  <button
                    onClick={() => handleSendCustomMessage()}
                    disabled={sendingCustom || !customMessage.trim()}
                    className="w-10 h-10 rounded-full bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white flex items-center justify-center flex-shrink-0 transition shadow"
                  >
                    {sendingCustom ? (
                      <RefreshCw size={16} className="animate-spin" />
                    ) : (
                      <Send size={16} />
                    )}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* ========================================================
          VIEW 2: ANALYTICS & RAW LOGS TABLE VIEW
         ======================================================== */}
      {viewMode === 'table' && (
        <>
          {/* Top Metric KPI Cards */}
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

            {/* Card 3: Phone Coverage */}
            <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5 shadow-lg relative overflow-hidden">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold uppercase tracking-wider text-slate-400">Phone Coverage</span>
                <div className="p-2 rounded-xl bg-amber-500/10 text-amber-400 border border-amber-500/20">
                  <Smartphone size={18} />
                </div>
              </div>
              <div className="mt-3 flex items-baseline gap-2">
                <span className="text-3xl font-black text-amber-400">
                  {metrics ? `${metrics.phoneCoveragePct}%` : '---'}
                </span>
                <span className="text-xs text-slate-400 font-medium">Reachability</span>
              </div>
              <p className="mt-1 text-xs text-slate-400">
                {metrics ? `${metrics.customersWithPhone} of ${metrics.totalCustomers} have phone registered` : 'Calculating...'}
              </p>
              <div className="mt-3 h-1.5 w-full bg-slate-800 rounded-full overflow-hidden">
                <div
                  className="h-full bg-amber-500 rounded-full transition-all duration-500"
                  style={{ width: `${Math.min(metrics?.phoneCoveragePct || 0, 100)}%` }}
                ></div>
              </div>
            </div>

            {/* Card 4: Total Onboarded */}
            <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5 shadow-lg relative overflow-hidden">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold uppercase tracking-wider text-slate-400">Digital Cards Issued</span>
                <div className="p-2 rounded-xl bg-indigo-500/10 text-indigo-400 border border-indigo-500/20">
                  <Users size={18} />
                </div>
              </div>
              <div className="mt-3 flex items-baseline gap-2">
                <span className="text-3xl font-black text-indigo-400">
                  {metrics?.onboardedCustomers ?? '---'}
                </span>
                <span className="text-xs text-slate-400 font-medium">Customers</span>
              </div>
              <p className="mt-1 text-xs text-slate-400">
                Personalized PWA card links dispatched
              </p>
              <div className="mt-3 h-1.5 w-full bg-slate-800 rounded-full overflow-hidden">
                <div
                  className="h-full bg-indigo-500 rounded-full transition-all duration-500"
                  style={{
                    width: `${Math.min(
                      metrics?.totalCustomers ? (metrics.onboardedCustomers / metrics.totalCustomers) * 100 : 0,
                      100
                    )}%`
                  }}
                ></div>
              </div>
            </div>
          </div>

          {/* Table Container */}
          <div className="bg-slate-900 border border-slate-800 rounded-3xl p-6 shadow-xl space-y-4">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
              <div>
                <h3 className="text-base font-bold text-white flex items-center gap-2">
                  <span>Live WhatsApp Message Telemetry</span>
                  <span className="text-xs font-normal text-slate-400">
                    ({filteredLogs.length} messages)
                  </span>
                </h3>
                <p className="text-xs text-slate-400">
                  Real-time status updates received directly via Cloudflare Edge Worker Webhook
                </p>
              </div>

              {/* Filters */}
              <div className="flex flex-wrap items-center gap-2.5">
                <div className="relative">
                  <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                  <input
                    type="text"
                    placeholder="Search customer, phone, ID..."
                    value={searchTerm}
                    onChange={e => setSearchTerm(e.target.value)}
                    className="pl-8 pr-3 py-1.5 rounded-xl bg-slate-800 border border-slate-700 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                  />
                </div>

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

            {/* Table */}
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
                        No WhatsApp message logs found.
                      </td>
                    </tr>
                  ) : (
                    filteredLogs.map(log => {
                      const isRead = log.status === 'READ';
                      const isDelivered = log.status === 'DELIVERED';
                      const isSent = log.status === 'SENT';
                      const isFailed = log.status === 'FAILED';

                      return (
                        <tr key={log.id} className="hover:bg-slate-800/40 transition">
                          <td className="py-3.5 px-4 font-semibold text-white">
                            {log.customerName}
                          </td>
                          <td className="py-3.5 px-4 font-mono text-slate-300">
                            {log.phone ? `+${log.phone}` : '---'}
                          </td>
                          <td className="py-3.5 px-4">
                            <span className="inline-block px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-slate-800 text-slate-300 border border-slate-700">
                              {log.messageType}
                            </span>
                          </td>
                          <td className="py-3.5 px-4">
                            {isRead && (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-sky-500/15 text-sky-400 border border-sky-500/30">
                                <CheckCheck size={13} className="text-sky-400" />
                                Read (Seen)
                              </span>
                            )}
                            {isDelivered && (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-slate-700/60 text-slate-200 border border-slate-600">
                                <CheckCheck size={13} className="text-slate-300" />
                                Delivered
                              </span>
                            )}
                            {isSent && (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-500/15 text-amber-300 border border-amber-500/30">
                                <Check size={12} className="text-amber-300" />
                                Sent (Pending)
                              </span>
                            )}
                            {isFailed && (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-rose-500/15 text-rose-300 border border-rose-500/30">
                                <AlertCircle size={12} className="text-rose-400" />
                                Failed
                              </span>
                            )}
                          </td>
                          <td className="py-3.5 px-4 font-mono font-medium text-slate-200">
                            BD {Number(log.balanceSnapshot || 0).toFixed(3)}
                          </td>
                          <td className="py-3.5 px-4 text-slate-400 text-[11px]">
                            <div>{new Date(log.sentAt).toLocaleDateString()}</div>
                            <div className="text-[10px] text-slate-500">{new Date(log.sentAt).toLocaleTimeString()}</div>
                          </td>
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
        </>
      )}

      {/* ========================================================
          BATCH ONBOARDING MODAL
         ======================================================== */}
      {batchModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-3xl max-w-2xl w-full p-6 space-y-6 shadow-2xl animate-in fade-in zoom-in-95 duration-200">
            <div className="flex items-center justify-between border-b border-slate-800 pb-4">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-2xl bg-emerald-500/10 text-emerald-400 flex items-center justify-center border border-emerald-500/20">
                  <Sparkles size={20} />
                </div>
                <div>
                  <h3 className="text-lg font-bold text-white">Batch Onboard Existing Customers</h3>
                  <p className="text-xs text-slate-400">Send personalized digital Khata cards to registered phone numbers</p>
                </div>
              </div>
              <button
                onClick={() => setBatchModalOpen(false)}
                className="p-2 text-slate-400 hover:text-white hover:bg-slate-800 rounded-xl transition"
              >
                <X size={18} />
              </button>
            </div>

            {batchLoading ? (
              <div className="p-12 text-center text-slate-400 flex flex-col items-center justify-center gap-3">
                <RefreshCw size={28} className="animate-spin text-emerald-400" />
                <span className="text-sm font-medium">Scanning database for eligible accounts...</span>
              </div>
            ) : batchPreview ? (
              <div className="space-y-4">
                <div className="grid grid-cols-3 gap-3">
                  <div className="p-3.5 rounded-2xl bg-slate-950 border border-slate-800">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Eligible To Send</span>
                    <div className="text-2xl font-black text-emerald-400 mt-1">{batchPreview.eligibleToSend}</div>
                  </div>
                  <div className="p-3.5 rounded-2xl bg-slate-950 border border-slate-800">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Already Onboarded</span>
                    <div className="text-2xl font-black text-slate-400 mt-1">{batchPreview.alreadyOnboardedCount}</div>
                  </div>
                  <div className="p-3.5 rounded-2xl bg-slate-950 border border-slate-800">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Missing Phone</span>
                    <div className="text-2xl font-black text-rose-400 mt-1">{batchPreview.missingPhoneCount}</div>
                  </div>
                </div>

                <div className="flex items-center justify-between p-3 rounded-2xl bg-slate-950 border border-slate-800">
                  <label className="flex items-center gap-2.5 cursor-pointer text-xs text-slate-300 select-none">
                    <input
                      type="checkbox"
                      checked={includeAlreadyOnboarded}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setIncludeAlreadyOnboarded(checked);
                        handleOpenBatchModal(checked);
                      }}
                      className="w-4 h-4 rounded border-slate-700 text-emerald-500 focus:ring-emerald-500 bg-slate-900 cursor-pointer"
                    />
                    <span>Include already onboarded accounts (Re-send to all registered numbers)</span>
                  </label>
                  {includeAlreadyOnboarded && (
                    <span className="text-[10px] font-bold text-amber-400 bg-amber-500/10 px-2 py-0.5 rounded-full border border-amber-500/20 whitespace-nowrap">
                      Force Re-send
                    </span>
                  )}
                </div>

                <div className="p-4 rounded-2xl bg-emerald-950/20 border border-emerald-500/20 text-xs text-emerald-200">
                  Each customer will receive their personalized link to view balance, check purchases, and pay via BenefitPay.
                </div>

                {batchProgress && (
                  <div className="p-4 rounded-2xl bg-slate-950 border border-slate-800 space-y-2.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold text-slate-300 flex items-center gap-2">
                        {batchProgress.running && <RefreshCw size={13} className="animate-spin text-emerald-400" />}
                        {batchProgress.done && <span>✅</span>}
                        {batchProgress.statusText}
                      </span>
                      <span className="font-mono text-emerald-400 font-bold">{batchProgress.percent}%</span>
                    </div>
                    <div className="w-full bg-slate-800 rounded-full h-2.5 overflow-hidden">
                      <div
                        className="bg-emerald-500 h-2.5 rounded-full transition-all duration-300"
                        style={{ width: `${batchProgress.percent}%` }}
                      />
                    </div>
                    <div className="flex items-center justify-between text-[11px] text-slate-400">
                      <span className="text-emerald-400 font-medium">Successfully Sent: {batchProgress.sent}</span>
                      {batchProgress.failed > 0 && (
                        <span className="text-rose-400 font-medium">Failed: {batchProgress.failed}</span>
                      )}
                    </div>
                  </div>
                )}

                <div className="flex items-center justify-end gap-3 pt-4 border-t border-slate-800">
                  <button
                    onClick={() => setBatchModalOpen(false)}
                    className="px-4 py-2.5 rounded-xl text-slate-300 hover:text-white hover:bg-slate-800 text-xs font-semibold transition"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={handleRunBatchOnboarding}
                    disabled={batchPreview.eligibleToSend === 0 || batchProgress?.running}
                    className="flex items-center gap-2 px-6 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-bold transition shadow-lg shadow-emerald-900/40"
                  >
                    <Send size={14} />
                    <span>{batchProgress?.running ? 'Dispatching...' : `Dispatch to ${batchPreview.eligibleToSend} Customers`}</span>
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      )}

      {/* ========================================================
          SINGLE MESSAGE INSPECTOR MODAL
         ======================================================== */}
      {selectedMessage && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-3xl max-w-lg w-full overflow-hidden shadow-2xl animate-in fade-in zoom-in-95 duration-200">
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

            <div className="p-6 bg-slate-950 space-y-4">
              <div className="bg-[#005c4b] text-white rounded-2xl rounded-tr-none p-4 text-xs leading-relaxed space-y-3 font-sans shadow-md">
                <div className="font-bold text-emerald-200 text-sm flex items-center gap-1.5">
                  <span>🛒</span> Layali Askar Coldstore
                </div>
                <div className="whitespace-pre-wrap text-[13px] leading-relaxed">
                  {selectedMessage.body ||
                    (selectedMessage.messageType === 'ONBOARDING'
                      ? `Hello *${selectedMessage.customerName}*,\nYour Khata grocery account is now ready!\n\nOpen your card: ${selectedMessage.pwaLink}`
                      : `Hello *${selectedMessage.customerName}*,\nReminder: Tomorrow is payday.\nTotal Due: BD ${Number(selectedMessage.balanceSnapshot || 0).toFixed(3)}`)}
                </div>
              </div>
            </div>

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
