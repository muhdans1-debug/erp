import React from 'react';
import { ArrowLeft, Lock, RefreshCw, Wifi, WifiOff } from 'lucide-react';
import type { OwnerApiSourceLabel } from './ownerApiClient';

export interface OwnerPageShellProps {
  title: string;
  subtitle?: string;
  storeName?: string;
  terminalLabel?: string;
  isShiftActive?: boolean;
  sourceLabel?: OwnerApiSourceLabel;
  loading?: boolean;
  onRefresh?: () => void;
  onBack: () => void;
  backLabel?: string;
  onLock?: () => void;
  headerActions?: React.ReactNode;
  subheader?: React.ReactNode;
  footer?: React.ReactNode;
  children: React.ReactNode;
}

export default function OwnerPageShell({
  title,
  subtitle,
  storeName = 'Askar POS',
  terminalLabel = 'Terminal 01',
  isShiftActive = true,
  sourceLabel = 'LAN Master',
  loading = false,
  onRefresh,
  onBack,
  backLabel = 'Owner Hub',
  onLock,
  headerActions,
  subheader,
  footer,
  children,
}: OwnerPageShellProps) {
  const sourceStyle =
    sourceLabel === 'Offline'
      ? 'bg-rose-500/15 border-rose-500/40 text-rose-300'
      : sourceLabel === 'Cloud Edge'
        ? 'bg-blue-500/15 border-blue-500/40 text-blue-300'
        : 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300';

  return (
    <div className="h-screen w-screen overflow-hidden flex flex-col bg-[#0b090a] text-[#f8f9fa] select-none font-sans">
      {/* Unified 56px Obsidian Noir Executive Bar */}
      <header className="shrink-0 min-h-14 px-3 sm:px-5 py-2 bg-[#161416] border-b border-[#2b272a] flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={onBack}
            className="btn-touch shrink-0 h-11 px-3.5 rounded-xl bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] text-xs sm:text-sm font-bold text-[#f8f9fa] flex items-center gap-1.5 cursor-pointer"
          >
            <ArrowLeft size={16} className="text-emerald-400 shrink-0" />
            <span>{backLabel}</span>
          </button>

          <span className="text-[#383336] hidden sm:inline">|</span>

          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-[11px] font-bold text-[#adb5bd] truncate">
              <span className="hidden md:inline truncate max-w-[140px]">{storeName}</span>
              <span className="hidden md:inline text-[#6c757d]">/</span>
              <span className="hidden sm:inline text-[#adb5bd]">Owner Hub</span>
              <span className="hidden sm:inline text-[#6c757d]">/</span>
              <span className="text-emerald-400 truncate">{title}</span>
            </div>
            <h1 className="text-sm sm:text-base font-black text-[#f8f9fa] tracking-tight truncate leading-tight">
              {subtitle || title}
            </h1>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap justify-end">
          <div className="hidden lg:flex items-center gap-2 px-3 h-9 rounded-full bg-emerald-500/10 border border-emerald-500/35 text-[11px] font-bold text-emerald-300">
            <span className={`w-2 h-2 rounded-full ${isShiftActive ? 'bg-emerald-400' : 'bg-amber-400'}`} />
            <span>
              {terminalLabel} &bull; {isShiftActive ? 'Active Shift' : 'Shift Closed'}
            </span>
          </div>

          <div className={`flex items-center gap-1.5 px-2.5 h-9 rounded-full border text-[11px] font-black ${sourceStyle}`}>
            {sourceLabel === 'Offline' ? <WifiOff size={13} /> : <Wifi size={13} />}
            <span>{sourceLabel}</span>
          </div>

          {headerActions}

          {onRefresh && (
            <button
              type="button"
              onClick={onRefresh}
              disabled={loading}
              className="btn-touch h-11 px-3.5 rounded-xl bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] text-xs font-bold text-[#f8f9fa] flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              title="Refresh Data"
            >
              <RefreshCw size={15} className={loading ? 'animate-spin text-emerald-400' : 'text-emerald-400'} />
              <span className="hidden sm:inline">Refresh</span>
            </button>
          )}

          {onLock && (
            <button
              type="button"
              onClick={onLock}
              className="btn-touch h-11 px-3.5 rounded-xl bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] text-xs font-bold text-amber-300 flex items-center gap-1.5 cursor-pointer"
              title="Lock Owner Hub"
            >
              <Lock size={14} />
              <span className="hidden sm:inline">Lock</span>
            </button>
          )}
        </div>
      </header>

      {subheader && (
        <div className="shrink-0 bg-[#161416]/90 border-b border-[#2b272a] px-3 sm:px-5 py-2.5">
          {subheader}
        </div>
      )}

      {/* Controlled Hardware-Accelerated Touch Scroll Container */}
      <main className="flex-1 overflow-y-auto overscroll-contain p-3 sm:p-5">
        <div className="max-w-7xl mx-auto flex flex-col gap-4 pb-6">{children}</div>
      </main>

      {footer && (
        <footer className="shrink-0 bg-[#161416] border-t border-[#2b272a] px-3 sm:px-5 py-2.5">
          {footer}
        </footer>
      )}
    </div>
  );
}
