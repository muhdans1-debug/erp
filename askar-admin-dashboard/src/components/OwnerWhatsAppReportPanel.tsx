import { useState, useEffect, useCallback } from 'react';
import {
  MessageSquare,
  Send,
  Copy,
  Check,
  Clock,
  Calendar,
  ExternalLink,
  RefreshCw,
  ShieldCheck,
  AlertTriangle,
  Smartphone,
  Save
} from 'lucide-react';
import { getAdminPin } from '../utils/auth';

interface OwnerWhatsAppReportPanelProps {
  apiBase: string;
}

type ReportType = 'daily' | 'monthly' | 'yearly';
type ReportLanguage = 'en' | 'bilingual';

interface OwnerConfig {
  enabled: boolean;
  ownerPhones: string[];
  ownerName: string;
  storeName: string;
  language: ReportLanguage;
  dailyEnabled: boolean;
  dailyTime: string;
  sendOnShiftClose: boolean;
  monthlyEnabled: boolean;
  monthlyDay: number;
  monthlyTime: string;
  yearlyEnabled: boolean;
  yearlyTime: string;
}

interface WaMeLink {
  rawPhone: string;
  normalizedPhone: string;
  url: string;
}

interface HistoryRow {
  id: string;
  reportType: string;
  periodKey: string;
  recipientPhone: string;
  status: string;
  triggerSource: string;
  sentAt: string;
  errorMessage?: string | null;
}

function getTodayBahrainStr() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Bahrain',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
}

export default function OwnerWhatsAppReportPanel({ apiBase }: OwnerWhatsAppReportPanelProps) {
  const todayStr = getTodayBahrainStr();
  const [reportType, setReportType] = useState<ReportType>('daily');
  const [selectedDate, setSelectedDate] = useState<string>(todayStr);
  const [selectedMonth, setSelectedMonth] = useState<string>(todayStr.slice(0, 7));
  const [selectedYear, setSelectedYear] = useState<string>(todayStr.slice(0, 4));
  const [language, setLanguage] = useState<ReportLanguage>('en');

  const [config, setConfig] = useState<OwnerConfig>({
    enabled: false,
    ownerPhones: [],
    ownerName: 'Owner',
    storeName: 'Askar Supermarket',
    language: 'en',
    dailyEnabled: true,
    dailyTime: '23:30',
    sendOnShiftClose: true,
    monthlyEnabled: true,
    monthlyDay: 1,
    monthlyTime: '09:00',
    yearlyEnabled: true,
    yearlyTime: '10:00'
  });
  const [phonesInput, setPhonesInput] = useState<string>('');
  const [whatsappApiConfigured, setWhatsappApiConfigured] = useState<boolean>(false);

  const [reportData, setReportData] = useState<any>(null);
  const [messageText, setMessageText] = useState<string>('');
  const [waMeLinks, setWaMeLinks] = useState<WaMeLink[]>([]);
  const [history, setHistory] = useState<HistoryRow[]>([]);

  const [loadingPreview, setLoadingPreview] = useState<boolean>(true);
  const [savingConfig, setSavingConfig] = useState<boolean>(false);
  const [sending, setSending] = useState<boolean>(false);
  const [copied, setCopied] = useState<boolean>(false);
  const [toast, setToast] = useState<{ type: 'success' | 'error'; msg: string } | null>(null);

  const authHeaders = useCallback(() => ({
    'Content-Type': 'application/json',
    'x-manager-pin': getAdminPin() || ''
  }), []);

  const showToast = (type: 'success' | 'error', msg: string) => {
    setToast({ type, msg });
    setTimeout(() => setToast(null), 5000);
  };

  const loadConfigAndHistory = useCallback(async () => {
    try {
      const [cfgRes, histRes] = await Promise.all([
        fetch(`${apiBase}/api/reports/owner-whatsapp/config`, { headers: authHeaders() }),
        fetch(`${apiBase}/api/reports/owner-whatsapp/history?limit=15`, { headers: authHeaders() })
      ]);

      if (cfgRes.ok) {
        const cfgJson = await cfgRes.json();
        if (cfgJson.config) {
          setConfig(cfgJson.config);
          setPhonesInput((cfgJson.config.ownerPhones || []).join(', '));
          setLanguage(cfgJson.config.language === 'bilingual' ? 'bilingual' : 'en');
        }
        setWhatsappApiConfigured(Boolean(cfgJson.whatsappApiConfigured));
      }

      if (histRes.ok) {
        const histJson = await histRes.json();
        setHistory(Array.isArray(histJson.history) ? histJson.history : []);
      }
    } catch (err) {
      console.warn('Owner WhatsApp config load notice:', err);
    }
  }, [apiBase, authHeaders]);

  const loadPreview = useCallback(async () => {
    setLoadingPreview(true);
    try {
      const params = new URLSearchParams({
        type: reportType,
        language
      });
      if (reportType === 'daily') params.set('date', selectedDate);
      if (reportType === 'monthly') params.set('month', selectedMonth);
      if (reportType === 'yearly') params.set('year', selectedYear);

      const res = await fetch(`${apiBase}/api/reports/owner-whatsapp/preview?${params.toString()}`, {
        headers: authHeaders()
      });
      const json = await res.json();
      if (res.ok && json.success) {
        setReportData(json.reportData);
        setMessageText(json.messageText || '');
        setWaMeLinks(Array.isArray(json.waMeLinks) ? json.waMeLinks : []);
        setWhatsappApiConfigured(Boolean(json.whatsappApiConfigured));
      } else {
        showToast('error', json.error || 'Could not generate report preview.');
      }
    } catch (err: any) {
      showToast('error', err?.message || 'Failed to load owner report preview.');
    } finally {
      setLoadingPreview(false);
    }
  }, [apiBase, authHeaders, reportType, language, selectedDate, selectedMonth, selectedYear]);

  useEffect(() => {
    loadConfigAndHistory();
  }, [loadConfigAndHistory]);

  useEffect(() => {
    loadPreview();
  }, [loadPreview]);

  const handleSaveConfig = async () => {
    setSavingConfig(true);
    try {
      const phones = phonesInput
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean);

      const res = await fetch(`${apiBase}/api/reports/owner-whatsapp/config`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          ...config,
          ownerPhones: phones,
          language
        })
      });
      const json = await res.json();
      if (res.ok && json.success) {
        setConfig(json.config);
        setPhonesInput((json.config.ownerPhones || []).join(', '));
        showToast('success', 'Owner WhatsApp schedule saved.');
        loadPreview();
      } else {
        showToast('error', json.error || 'Failed to save schedule.');
      }
    } catch (err: any) {
      showToast('error', err?.message || 'Failed to save schedule.');
    } finally {
      setSavingConfig(false);
    }
  };

  const handleSendNow = async () => {
    const phones = phonesInput
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);

    if (phones.length === 0) {
      showToast('error', 'Enter at least one owner WhatsApp number first.');
      return;
    }

    setSending(true);
    try {
      const body: Record<string, string> = {
        type: reportType,
        language,
        phoneOverride: phones.join(',')
      };
      if (reportType === 'daily') body.date = selectedDate;
      if (reportType === 'monthly') body.month = selectedMonth;
      if (reportType === 'yearly') body.year = selectedYear;

      const res = await fetch(`${apiBase}/api/reports/owner-whatsapp/send`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify(body)
      });
      const json = await res.json();
      if (res.ok && json.success) {
        const first = json.deliveryResults?.[0];
        if (first?.simulated) {
          showToast('success', `Saved preview log for ${first.recipient} (WhatsApp API token not set yet — use "Open in WhatsApp" to send directly).`);
        } else {
          showToast('success', `Report sent to ${json.deliveryResults?.length || 1} owner number(s) on WhatsApp.`);
        }
        loadConfigAndHistory();
      } else {
        showToast('error', json.error || json.deliveryResults?.[0]?.error || 'WhatsApp send failed.');
      }
    } catch (err: any) {
      showToast('error', err?.message || 'Failed to send WhatsApp report.');
    } finally {
      setSending(false);
    }
  };

  const handleCopy = async () => {
    if (!messageText) return;
    try {
      await navigator.clipboard.writeText(messageText);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      showToast('error', 'Clipboard copy failed.');
    }
  };

  const stats = reportData?.stats || {};
  const box = reportData?.cashBox || {};
  const primaryWaLink = waMeLinks[0]?.url || (
    phonesInput.trim()
      ? `https://wa.me/${phonesInput.split(',')[0].replace(/\D/g, '').replace(/^(\d{8})$/, '973$1')}?text=${encodeURIComponent(messageText)}`
      : ''
  );

  return (
    <div className="space-y-4 text-[#F5EFE6]">
      {/* Header & Mode Switcher */}
      <div className="noir-card p-5 flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <MessageSquare size={18} className="text-[#E5D3B3]" />
            <h2 className="text-lg font-extrabold tracking-tight m-0 text-[#F5EFE6]">
              Owner WhatsApp Reports
            </h2>
            <span className="text-[10px] font-extrabold px-2.5 py-0.5 rounded-full bg-[#0F0E0D] border border-[rgba(245,239,230,0.16)] text-[#E5D3B3]">
              SIMPLE FORMAT
            </span>
          </div>
          <p className="text-xs text-[#7C7367] mt-1 m-0">
            Plain-language Daily, Monthly & Yearly summaries designed for easy reading on the owner&apos;s phone.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center gap-1 p-1 rounded-full bg-[#060607] border border-[rgba(245,239,230,0.08)]">
            {([
              { id: 'daily', label: 'Daily' },
              { id: 'monthly', label: 'Monthly' },
              { id: 'yearly', label: 'Yearly' }
            ] as const).map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setReportType(t.id)}
                className={`px-3.5 py-1.5 text-xs font-bold cursor-pointer ${
                  reportType === t.id ? 'noir-pill-active' : 'text-[#7C7367] hover:text-[#F5EFE6]'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>

          <div className="inline-flex items-center gap-1 p-1 rounded-full bg-[#060607] border border-[rgba(245,239,230,0.08)]">
            <button
              type="button"
              onClick={() => setLanguage('en')}
              className={`px-3 py-1.5 text-xs font-bold cursor-pointer ${
                language === 'en' ? 'noir-pill-active' : 'text-[#7C7367] hover:text-[#F5EFE6]'
              }`}
            >
              English
            </button>
            <button
              type="button"
              onClick={() => setLanguage('bilingual')}
              className={`px-3 py-1.5 text-xs font-bold cursor-pointer ${
                language === 'bilingual' ? 'noir-pill-active' : 'text-[#7C7367] hover:text-[#F5EFE6]'
              }`}
            >
              EN + عربي
            </button>
          </div>

          {reportType === 'daily' && (
            <input
              type="date"
              value={selectedDate}
              onChange={(e) => setSelectedDate(e.target.value)}
              className="bg-[#0F0E0D] border border-[rgba(245,239,230,0.14)] rounded-full px-3.5 py-1.5 text-xs font-semibold text-[#F5EFE6]"
            />
          )}
          {reportType === 'monthly' && (
            <input
              type="month"
              value={selectedMonth}
              onChange={(e) => setSelectedMonth(e.target.value)}
              className="bg-[#0F0E0D] border border-[rgba(245,239,230,0.14)] rounded-full px-3.5 py-1.5 text-xs font-semibold text-[#F5EFE6]"
            />
          )}
          {reportType === 'yearly' && (
            <select
              value={selectedYear}
              onChange={(e) => setSelectedYear(e.target.value)}
              className="bg-[#0F0E0D] border border-[rgba(245,239,230,0.14)] rounded-full px-3.5 py-1.5 text-xs font-semibold text-[#F5EFE6]"
            >
              {[0, 1, 2].map((offset) => {
                const yr = String(Number(todayStr.slice(0, 4)) - offset);
                return <option key={yr} value={yr}>{yr}</option>;
              })}
            </select>
          )}

          <button
            type="button"
            onClick={loadPreview}
            className="noir-pill w-8 h-8 flex items-center justify-center cursor-pointer"
            title="Refresh numbers"
          >
            <RefreshCw size={14} className={loadingPreview ? 'animate-spin text-[#E5D3B3]' : 'text-[#C6BDB0]'} />
          </button>
        </div>
      </div>

      {toast && (
        <div className={`px-4 py-3 rounded-xl text-xs font-bold border ${
          toast.type === 'success'
            ? 'bg-[#6EE7B7]/10 border-[#6EE7B7]/30 text-[#6EE7B7]'
            : 'bg-[#F87171]/10 border-[#F87171]/30 text-[#F87171]'
        }`}>
          {toast.msg}
        </div>
      )}

      {/* Main Split Grid: Plain Summary + Settings (Left) vs Live Phone WhatsApp Preview (Right) */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        {/* Left Column (7 cols) */}
        <div className="xl:col-span-7 space-y-4">
          {/* 4 Easy Owner Tiles */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="noir-tile p-4">
              <p className="text-[11px] text-[#7C7367] font-semibold m-0">Total Sales</p>
              <p className="text-lg font-extrabold text-[#F5EFE6] mt-1 mb-0 tabular-nums">
                BD {Number(stats.totalSales || 0).toFixed(3)}
              </p>
              <p className="text-[10px] text-[#C6BDB0] mt-1 m-0">{stats.billCount || 0} bills</p>
            </div>
            <div className="noir-tile p-4">
              <p className="text-[11px] text-[#7C7367] font-semibold m-0">Cash in Drawer</p>
              <p className="text-lg font-extrabold text-[#E5D3B3] mt-1 mb-0 tabular-nums">
                BD {Number(box.expectedDrawerCash || 0).toFixed(3)}
              </p>
              <p className="text-[10px] text-[#C6BDB0] mt-1 m-0">
                {box.hasClosedShift ? `Counted: BD ${Number(box.countedDrawerCash || 0).toFixed(3)}` : 'Shift open'}
              </p>
            </div>
            <div className="noir-tile p-4">
              <p className="text-[11px] text-[#7C7367] font-semibold m-0">Bank & BenefitPay</p>
              <p className="text-lg font-extrabold text-[#F5EFE6] mt-1 mb-0 tabular-nums">
                BD {Number(stats.bankSales || 0).toFixed(3)}
              </p>
              <p className="text-[10px] text-[#C6BDB0] mt-1 m-0">Direct to bank</p>
            </div>
            <div className="noir-tile p-4">
              <p className="text-[11px] text-[#7C7367] font-semibold m-0">Net Profit (Est.)</p>
              <p className="text-lg font-extrabold text-[#6EE7B7] mt-1 mb-0 tabular-nums">
                BD {Number(stats.netProfit || 0).toFixed(3)}
              </p>
              <p className="text-[10px] text-[#C6BDB0] mt-1 m-0">
                After BD {Number(stats.businessExpenses || 0).toFixed(3)} exp.
              </p>
            </div>
          </div>

          {/* Safety & API Notice */}
          <div className="noir-card p-4 flex items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              {reportData?.safety?.hasWarning ? (
                <AlertTriangle size={18} className="text-[#FBBF24] shrink-0" />
              ) : (
                <ShieldCheck size={18} className="text-[#6EE7B7] shrink-0" />
              )}
              <div>
                <p className="text-xs font-bold m-0 text-[#F5EFE6]">
                  {reportData?.safety?.hasWarning
                    ? 'Attention flagged in this period (cash variance, voids, or drawer alerts)'
                    : 'All numbers checked cleanly — no unusual activity detected'}
                </p>
                <p className="text-[11px] text-[#7C7367] mt-0.5 m-0">
                  {whatsappApiConfigured
                    ? 'WhatsApp Cloud API is active — scheduled reports send automatically.'
                    : 'Auto-send uses WhatsApp Cloud API when WHATSAPP_TOKEN is set; "Open in WhatsApp" works immediately without setup.'}
                </p>
              </div>
            </div>
          </div>

          {/* Owner WhatsApp Schedule Settings */}
          <div className="noir-card p-5 space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Clock size={16} className="text-[#E5D3B3]" />
                <h3 className="text-sm font-extrabold m-0 text-[#F5EFE6]">
                  Owner Delivery & Auto-Schedule (Bahrain Time)
                </h3>
              </div>
              <label className="flex items-center gap-2 text-xs font-bold cursor-pointer">
                <input
                  type="checkbox"
                  checked={config.enabled}
                  onChange={(e) => setConfig((prev) => ({ ...prev, enabled: e.target.checked }))}
                  className="accent-[#E5D3B3] w-4 h-4"
                />
                <span>Auto-Send Enabled</span>
              </label>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] font-bold text-[#C6BDB0] mb-1">
                  Owner WhatsApp Number(s)
                </label>
                <input
                  type="text"
                  value={phonesInput}
                  onChange={(e) => setPhonesInput(e.target.value)}
                  placeholder="e.g. +973 39001122, +973 33445566"
                  className="w-full bg-[#0F0E0D] border border-[rgba(245,239,230,0.14)] rounded-xl px-3 py-2 text-xs text-[#F5EFE6] placeholder:text-[#7C7367] focus:outline-none focus:border-[#E5D3B3]"
                />
                <p className="text-[10px] text-[#7C7367] mt-1 m-0">Separate multiple numbers with commas (owner + manager/son).</p>
              </div>

              <div>
                <label className="block text-[11px] font-bold text-[#C6BDB0] mb-1">
                  Nightly Daily Report Time (AST)
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="time"
                    value={config.dailyTime}
                    onChange={(e) => setConfig((prev) => ({ ...prev, dailyTime: e.target.value }))}
                    className="bg-[#0F0E0D] border border-[rgba(245,239,230,0.14)] rounded-xl px-3 py-2 text-xs text-[#F5EFE6] focus:outline-none focus:border-[#E5D3B3]"
                  />
                  <label className="flex items-center gap-1.5 text-[11px] text-[#C6BDB0] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={config.sendOnShiftClose}
                      onChange={(e) => setConfig((prev) => ({ ...prev, sendOnShiftClose: e.target.checked }))}
                      className="accent-[#E5D3B3]"
                    />
                    <span>Also on Shift Close</span>
                  </label>
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
              <label className="noir-tile p-3 flex items-center gap-2.5 text-xs font-semibold cursor-pointer">
                <input
                  type="checkbox"
                  checked={config.dailyEnabled}
                  onChange={(e) => setConfig((prev) => ({ ...prev, dailyEnabled: e.target.checked }))}
                  className="accent-[#E5D3B3]"
                />
                <span>Daily ({config.dailyTime})</span>
              </label>
              <label className="noir-tile p-3 flex items-center gap-2.5 text-xs font-semibold cursor-pointer">
                <input
                  type="checkbox"
                  checked={config.monthlyEnabled}
                  onChange={(e) => setConfig((prev) => ({ ...prev, monthlyEnabled: e.target.checked }))}
                  className="accent-[#E5D3B3]"
                />
                <span>Monthly (1st @ {config.monthlyTime})</span>
              </label>
              <label className="noir-tile p-3 flex items-center gap-2.5 text-xs font-semibold cursor-pointer">
                <input
                  type="checkbox"
                  checked={config.yearlyEnabled}
                  onChange={(e) => setConfig((prev) => ({ ...prev, yearlyEnabled: e.target.checked }))}
                  className="accent-[#E5D3B3]"
                />
                <span>Yearly (Jan 1 @ {config.yearlyTime})</span>
              </label>
            </div>

            <div className="flex justify-end">
              <button
                type="button"
                onClick={handleSaveConfig}
                disabled={savingConfig}
                className="noir-pill px-4 py-2 text-xs font-bold flex items-center gap-2 cursor-pointer"
              >
                <Save size={14} className="text-[#E5D3B3]" />
                <span>{savingConfig ? 'Saving...' : 'Save Schedule'}</span>
              </button>
            </div>
          </div>

          {/* Delivery Log */}
          <div className="noir-card p-5">
            <div className="flex items-center gap-2 mb-3">
              <Calendar size={15} className="text-[#E5D3B3]" />
              <h3 className="text-sm font-extrabold m-0 text-[#F5EFE6]">Recent Delivery History</h3>
            </div>
            {history.length === 0 ? (
              <p className="text-xs text-[#7C7367] m-0">No owner reports sent yet.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="text-[#7C7367] border-b border-[rgba(245,239,230,0.08)]">
                      <th className="py-2 pr-3">Report</th>
                      <th className="py-2 pr-3">Period</th>
                      <th className="py-2 pr-3">Phone</th>
                      <th className="py-2 pr-3">Trigger</th>
                      <th className="py-2">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {history.map((row) => (
                      <tr key={row.id} className="border-b border-[rgba(245,239,230,0.05)]">
                        <td className="py-2 pr-3 font-bold text-[#E5D3B3]">{row.reportType}</td>
                        <td className="py-2 pr-3 tabular-nums">{row.periodKey}</td>
                        <td className="py-2 pr-3 tabular-nums text-[#C6BDB0]">+{row.recipientPhone}</td>
                        <td className="py-2 pr-3 text-[#7C7367]">{row.triggerSource}</td>
                        <td className="py-2">
                          <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                            row.status === 'SENT'
                              ? 'bg-[#6EE7B7]/15 text-[#6EE7B7]'
                              : row.status === 'SIMULATED'
                                ? 'bg-[#E5D3B3]/15 text-[#E5D3B3]'
                                : 'bg-[#F87171]/15 text-[#F87171]'
                          }`}>
                            {row.status}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>

        {/* Right Column (5 cols): Live Phone Preview + Instant Send */}
        <div className="xl:col-span-5">
          <div className="noir-card p-5 space-y-4 sticky top-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Smartphone size={16} className="text-[#E5D3B3]" />
                <h3 className="text-sm font-extrabold m-0 text-[#F5EFE6]">
                  Owner&apos;s Phone Preview
                </h3>
              </div>
              <button
                type="button"
                onClick={handleCopy}
                className="noir-pill px-3 py-1 text-[11px] font-bold flex items-center gap-1.5 cursor-pointer"
              >
                {copied ? <Check size={12} className="text-[#6EE7B7]" /> : <Copy size={12} />}
                <span>{copied ? 'Copied' : 'Copy Text'}</span>
              </button>
            </div>

            <div className="bg-[#0B141A] border border-[rgba(245,239,230,0.12)] rounded-2xl p-4 max-h-[540px] overflow-y-auto">
              <div className="bg-[#005C4B]/45 border border-[#6EE7B7]/15 rounded-xl p-3.5 text-[12.5px] leading-relaxed whitespace-pre-wrap font-sans text-[#F5EFE6]">
                {loadingPreview ? 'Preparing simple summary...' : (messageText || 'No data yet for this period.')}
              </div>
            </div>

            <div className="flex flex-col sm:flex-row gap-2.5">
              <button
                type="button"
                onClick={handleSendNow}
                disabled={sending || loadingPreview}
                className="flex-1 noir-cta-cream px-4 py-2.5 text-xs font-extrabold flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
              >
                <Send size={14} />
                <span>{sending ? 'Sending...' : 'Send to Owner Now'}</span>
              </button>

              {primaryWaLink && (
                <a
                  href={primaryWaLink}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="noir-pill px-4 py-2.5 text-xs font-bold flex items-center justify-center gap-1.5 no-underline text-[#F5EFE6]"
                >
                  <ExternalLink size={14} className="text-[#6EE7B7]" />
                  <span>Open in WhatsApp</span>
                </a>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
