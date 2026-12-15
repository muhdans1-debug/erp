// pos-mvp/src/starter/StarterHubShell.tsx
// Unified Dark Matte Obsidian Chrome for Plan 1 (BD 19/mo) Self-Contained Counter Tools.

import React, { Suspense, lazy } from 'react';
import {
  ArrowLeft,
  BarChart3,
  Package,
  Boxes,
  Zap,
  Leaf,
  Barcode,
  Scale,
  BookOpen,
  Lock,
} from 'lucide-react';
import { STARTER_TABS, STARTER_PRINT_STYLES, StarterTabId } from './StarterTheme';

const StarterReportsView = lazy(() => import('./views/StarterReportsView'));
const StarterCatalogView = lazy(() => import('./views/StarterCatalogView'));
const StarterStockView = lazy(() => import('./views/StarterStockView'));
const StarterFlashPriceView = lazy(() => import('./views/StarterFlashPriceView'));
const StarterProduceView = lazy(() => import('./views/StarterProduceView'));
const StarterBarcodeView = lazy(() => import('./views/StarterBarcodeView'));
const StarterScaleView = lazy(() => import('./views/StarterScaleView'));
const StarterKhataView = lazy(() => import('./views/StarterKhataView'));

const TAB_ICONS: Record<StarterTabId, React.ReactNode> = {
  master: <BarChart3 size={16} />,
  catalog: <Package size={16} />,
  stock: <Boxes size={16} />,
  price_change: <Zap size={16} />,
  produce: <Leaf size={16} />,
  barcodes: <Barcode size={16} />,
  scale_labels: <Scale size={16} />,
  khata: <BookOpen size={16} />,
};

export interface StarterHubShellProps {
  activeTab: StarterTabId;
  onSelectTab: (tab: StarterTabId) => void;
  onBackToPos: () => void;
  onLockTools?: () => void;
  apiBase: string;
  storeName?: string;
}

export default function StarterHubShell({
  activeTab,
  onSelectTab,
  onBackToPos,
  onLockTools,
  apiBase,
  storeName = 'Starter Coldstore',
}: StarterHubShellProps) {
  const activeMeta = STARTER_TABS.find((t) => t.id === activeTab) || STARTER_TABS[0];

  const renderActiveView = () => {
    switch (activeTab) {
      case 'master':
        return <StarterReportsView apiBase={apiBase} storeName={storeName} />;
      case 'catalog':
        return <StarterCatalogView apiBase={apiBase} />;
      case 'stock':
        return <StarterStockView apiBase={apiBase} />;
      case 'price_change':
        return <StarterFlashPriceView apiBase={apiBase} />;
      case 'produce':
        return <StarterProduceView apiBase={apiBase} />;
      case 'barcodes':
        return <StarterBarcodeView apiBase={apiBase} storeName={storeName} />;
      case 'scale_labels':
        return <StarterScaleView apiBase={apiBase} storeName={storeName} />;
      case 'khata':
        return <StarterKhataView apiBase={apiBase} storeName={storeName} />;
      default:
        return <StarterReportsView apiBase={apiBase} storeName={storeName} />;
    }
  };

  return (
    <div className="h-screen w-screen overflow-hidden flex flex-col bg-[#0b090a] text-[#f8f9fa] select-none">
      <style>{STARTER_PRINT_STYLES}</style>

      {/* Top Navigation Header (56px, Dark Matte Obsidian) */}
      <header className="starter-no-print shrink-0 h-14 px-3 sm:px-4 bg-[#161416] border-b border-[#383336] flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={onBackToPos}
            className="btn-touch shrink-0 h-10 px-3 rounded-xl bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] text-[#f8f9fa] font-bold text-xs sm:text-sm flex items-center gap-2 cursor-pointer transition-colors"
          >
            <ArrowLeft size={16} className="text-emerald-400" />
            <span>Counter POS</span>
          </button>

          <div className="hidden sm:flex items-center gap-2 min-w-0 pl-1">
            <span className="text-sm font-black tracking-tight text-[#f8f9fa] truncate max-w-[180px]">
              {storeName}
            </span>
            <span className="px-2 py-0.5 rounded-md bg-emerald-500/15 border border-emerald-500/30 text-emerald-400 font-mono text-[10px] font-black tracking-wide shrink-0">
              PLAN 1 STARTER
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <div className="hidden md:flex flex-col items-end pr-2">
            <span className="text-xs font-extrabold text-[#f8f9fa] leading-tight">
              {activeMeta.label}
            </span>
            <span className="text-[10px] text-[#adb5bd] leading-tight">
              {activeMeta.shortDesc}
            </span>
          </div>

          {onLockTools && (
            <button
              type="button"
              onClick={onLockTools}
              title="Lock Management Tools (Requires Owner PIN)"
              className="btn-touch h-10 px-3 rounded-xl bg-[#221f21] hover:bg-amber-500/15 border border-[#383336] hover:border-amber-500/40 text-amber-300 font-bold text-xs flex items-center gap-1.5 cursor-pointer transition-colors"
            >
              <Lock size={14} />
              <span className="hidden sm:inline">Lock Tools</span>
            </button>
          )}
        </div>
      </header>

      {/* Scrollable 8-Tab Switcher Bar */}
      <nav
        aria-label="Plan 1 Counter Tools"
        className="starter-no-print shrink-0 bg-[#161416] border-b border-[#383336] px-3 py-2 flex items-center gap-1.5 scroll-zone-x scrollbar-hide"
      >
        {STARTER_TABS.map((tab) => {
          const isActive = tab.id === activeTab;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => onSelectTab(tab.id)}
              className={`btn-touch shrink-0 h-10 px-3.5 rounded-xl text-xs font-extrabold flex items-center gap-2 border cursor-pointer transition-colors whitespace-nowrap ${
                isActive
                  ? 'bg-emerald-500/15 border-emerald-500/60 text-emerald-300'
                  : 'bg-[#221f21] border-[#383336] text-[#adb5bd] hover:bg-[#2b272a] hover:text-[#f8f9fa]'
              }`}
            >
              <span className={isActive ? 'text-emerald-400' : 'text-[#6c757d]'}>
                {TAB_ICONS[tab.id]}
              </span>
              <span>{tab.label}</span>
            </button>
          );
        })}
      </nav>

      {/* Main Active Screen Canvas */}
      <main className="flex-1 min-h-0 overflow-y-auto scroll-zone p-3 sm:p-4 lg:p-5">
        <Suspense
          fallback={
            <div className="h-full min-h-[260px] flex flex-col items-center justify-center gap-3 text-[#adb5bd]">
              <div className="w-8 h-8 rounded-full border-2 border-emerald-500 border-t-transparent animate-spin" />
              <span className="text-sm font-bold">Loading {activeMeta.label}...</span>
            </div>
          }
        >
          {renderActiveView()}
        </Suspense>
      </main>
    </div>
  );
}
