import { useState, useEffect } from 'react';
import { BarChart3, Zap, CreditCard, Image as ImageIcon, Package, Wifi } from 'lucide-react';
import { getManagerPin } from '../utils/authUtils';
import { getResilientApiCandidates, DEFAULT_EDGE_API_URL } from '../utils/apiConfig';
import versionMeta from '../../version.json';

interface OwnerHubPanelProps {
  apiBase: string;
  storeName: string;
  terminalLabel?: string;
  isShiftActive?: boolean;
  onBackToPos: () => void;
  onOpenDeviceHub?: () => void;
  onNavigateView: (view: 'pnl' | 'master' | 'sunmi_reports' | 'price_change' | 'catalog') => void;
}

const POS_API_KEY = '457738d4f57ef4ccdd606b4cbf78aa7de5c5e27327ce32b53e0a5fc4bf7f9d06';

export default function OwnerHubPanel({
  apiBase,
  storeName,
  terminalLabel = 'Terminal 01',
  isShiftActive = true,
  onBackToPos,
  onOpenDeviceHub,
  onNavigateView,
}: OwnerHubPanelProps) {
  const [newBillsCount, setNewBillsCount] = useState<number>(0);
  const [clockText, setClockText] = useState<string>(() =>
    new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
  );

  useEffect(() => {
    const timer = setInterval(() => {
      setClockText(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }));
    }, 30000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const loadPendingBills = async () => {
      const candidates = [apiBase, ...getResilientApiCandidates(), DEFAULT_EDGE_API_URL]
        .map((u) => (u ? String(u).replace(/\/+$/, '') : ''))
        .filter((v, i, a) => Boolean(v) && a.indexOf(v) === i);

      const pin = getManagerPin();
      for (const base of candidates) {
        try {
          const res = await fetch(`${base}/api/expenses?limit=150`, {
            headers: {
              'x-pos-client': 'store-pos',
              'x-pos-key': POS_API_KEY,
              ...(pin ? { 'x-manager-pin': pin } : {}),
            },
            signal: AbortSignal.timeout(3500),
          });
          if (!res.ok) continue;
          const data = await res.json().catch(() => ({}));
          if (cancelled) return;
          if (typeof data.pendingBillsCount === 'number') {
            setNewBillsCount(data.pendingBillsCount);
            return;
          }
          if (Array.isArray(data.expenses)) {
            const count = data.expenses.filter(
              (exp: any) => (exp.receiptPhotoUrl || exp.billImageRef) && !exp.approvedAt
            ).length;
            setNewBillsCount(count);
            return;
          }
        } catch {
          // try next resilient candidate
        }
      }
    };

    void loadPendingBills();
    return () => {
      cancelled = true;
    };
  }, [apiBase]);

  return (
    <div className="h-screen w-screen flex flex-col bg-[#0b090a] text-[#f8f9fa] select-none overflow-hidden">
      {/* Top Executive Owner Hub Bar (Exact Reference Structure + Obsidian Noir Rules) */}
      <header className="h-12 px-4 sm:px-5 bg-[#161416] border-b border-[#2b272a] flex items-center justify-between shrink-0 gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={onBackToPos}
            className="btn-touch h-8 px-3 rounded-lg bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] text-xs font-bold text-[#f8f9fa] cursor-pointer flex items-center gap-1.5 shrink-0"
          >
            <span>&larr; Back to Counter POS</span>
          </button>
          <span className="text-[#383336] hidden sm:inline">|</span>
          <span className="text-xs sm:text-sm font-black tracking-tight text-[#f8f9fa] truncate">
            {storeName ? `${storeName} · ` : ''}Executive Owner Hub
          </span>
        </div>

        <div className="flex items-center gap-2.5 shrink-0">
          <div className="hidden sm:flex items-center gap-2 px-3 py-1 rounded-full bg-emerald-500/10 border border-emerald-500/35 text-[11px] font-bold text-emerald-300">
            <span className={`w-2 h-2 rounded-full ${isShiftActive ? 'bg-emerald-400' : 'bg-amber-400'}`} />
            <span>
              {terminalLabel} &bull; {isShiftActive ? 'Active Shift' : 'Shift Closed'}
            </span>
          </div>
          <Wifi size={14} className="text-[#adb5bd] hidden md:block" />
          <span className="text-xs font-mono font-bold text-[#adb5bd] hidden md:inline">{clockText}</span>
          {onOpenDeviceHub && (
            <button
              type="button"
              onClick={onOpenDeviceHub}
              className="btn-touch h-8 px-3 rounded-lg bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] text-[11px] font-bold text-[#ced4da] cursor-pointer"
            >
              Devices
            </button>
          )}
        </div>
      </header>

      {/* Center Direct Launchpad Container */}
      <main className="flex-1 scroll-zone p-4 sm:p-6 flex items-center justify-center">
        <div className="w-full max-w-3xl bg-[#161416] border border-[#2b272a] rounded-2xl p-5 sm:p-7 shadow-2xl space-y-5">
          <div>
            <h2 className="text-lg sm:text-xl font-black text-[#f8f9fa] tracking-tight">
              Owner Hub &mdash; Direct Launchpad
            </h2>
            <p className="text-xs text-[#adb5bd] mt-1">
              Executive management &amp; financial tools
            </p>
          </div>

          {/* Exact 5 Launchpad Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            {/* 1. P&L & Bill Photos */}
            <button
              type="button"
              onClick={() => onNavigateView('pnl')}
              className="btn-touch relative p-4 sm:p-5 rounded-xl bg-[#0b090a] hover:bg-[#1e1b1d] border border-emerald-500/50 text-left flex flex-col gap-3 cursor-pointer transition-colors"
            >
              <div className="flex items-start justify-between gap-2 w-full">
                <div className="w-10 h-10 rounded-xl bg-emerald-500/15 border border-emerald-500/35 text-emerald-400 flex items-center justify-center shrink-0">
                  <ImageIcon size={20} />
                </div>
                {newBillsCount > 0 && (
                  <span className="px-2.5 py-0.5 rounded-full bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 text-[11px] font-black">
                    {newBillsCount} New {newBillsCount === 1 ? 'Bill' : 'Bills'}
                  </span>
                )}
              </div>
              <div>
                <div className="text-sm sm:text-base font-black text-[#f8f9fa]">P&amp;L &amp; Bill Photos</div>
                <div className="text-xs text-[#adb5bd] mt-0.5">Profit, VAT &amp; expense bill photo previews</div>
              </div>
            </button>

            {/* 2. Master Cash Report */}
            <button
              type="button"
              onClick={() => onNavigateView('master')}
              className="btn-touch p-4 sm:p-5 rounded-xl bg-[#0b090a] hover:bg-[#1e1b1d] border border-[#2b272a] hover:border-[#383336] text-left flex flex-col gap-3 cursor-pointer transition-colors"
            >
              <div className="w-10 h-10 rounded-xl bg-blue-500/15 border border-blue-500/35 text-blue-400 flex items-center justify-center shrink-0">
                <CreditCard size={20} />
              </div>
              <div>
                <div className="text-sm sm:text-base font-black text-[#f8f9fa]">Master Cash Report</div>
                <div className="text-xs text-[#adb5bd] mt-0.5">Cash register audits &amp; end-of-day balances</div>
              </div>
            </button>

            {/* 3. Reports & Khata Ledger */}
            <button
              type="button"
              onClick={() => onNavigateView('sunmi_reports')}
              className="btn-touch p-4 sm:p-5 rounded-xl bg-[#0b090a] hover:bg-[#1e1b1d] border border-[#2b272a] hover:border-[#383336] text-left flex flex-col gap-3 cursor-pointer transition-colors"
            >
              <div className="w-10 h-10 rounded-xl bg-purple-500/15 border border-purple-500/35 text-purple-400 flex items-center justify-center shrink-0">
                <BarChart3 size={20} />
              </div>
              <div>
                <div className="text-sm sm:text-base font-black text-[#f8f9fa]">Reports &amp; Khata Ledger</div>
                <div className="text-xs text-[#adb5bd] mt-0.5">Customer credit, mess balances &amp; statements</div>
              </div>
            </button>

            {/* 4. Daily Produce & 60s Flash Pricing */}
            <button
              type="button"
              onClick={() => onNavigateView('price_change')}
              className="btn-touch p-4 sm:p-5 rounded-xl bg-[#0b090a] hover:bg-[#1e1b1d] border border-[#2b272a] hover:border-[#383336] text-left flex flex-col gap-3 cursor-pointer transition-colors"
            >
              <div className="w-10 h-10 rounded-xl bg-amber-500/15 border border-amber-500/35 text-amber-400 flex items-center justify-center shrink-0">
                <Zap size={20} />
              </div>
              <div>
                <div className="text-sm sm:text-base font-black text-[#f8f9fa]">Daily Produce (60s Flash)</div>
                <div className="text-xs text-[#adb5bd] mt-0.5">60-sec flash pricing, margins &amp; fresh produce PLUs</div>
              </div>
            </button>

            {/* 5. Product Catalog */}
            <button
              type="button"
              onClick={() => onNavigateView('catalog')}
              className="btn-touch p-4 sm:p-5 rounded-xl bg-[#0b090a] hover:bg-[#1e1b1d] border border-[#2b272a] hover:border-[#383336] text-left flex flex-col gap-3 cursor-pointer transition-colors sm:col-span-2"
            >
              <div className="w-10 h-10 rounded-xl bg-teal-500/15 border border-teal-500/35 text-teal-400 flex items-center justify-center shrink-0">
                <Package size={20} />
              </div>
              <div>
                <div className="text-sm sm:text-base font-black text-[#f8f9fa]">Product Catalog</div>
                <div className="text-xs text-[#adb5bd] mt-0.5">Items, price lists, modifiers &amp; tax rules</div>
              </div>
            </button>
          </div>
        </div>
      </main>

      {/* Bottom Status Bar */}
      <footer className="h-9 px-5 bg-[#0b090a] border-t border-[#1e1b1d] flex items-center justify-between text-[11px] text-[#6c757d] font-medium shrink-0">
        <div>
          {isShiftActive ? 'Shift active' : 'Shift closed'} &middot; Logged in: Owner &middot; v{versionMeta?.version || '2.1.0'}
        </div>
        <div className="hidden sm:block font-mono text-[10px]">
          {terminalLabel}
        </div>
      </footer>
    </div>
  );
}
