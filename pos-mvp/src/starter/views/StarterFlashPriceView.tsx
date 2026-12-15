// pos-mvp/src/starter/views/StarterFlashPriceView.tsx
// Plan 1 60s Prices View: Lightning-fast cost/sell editor with 60-second sprint timer & live margins.

import { useState, useEffect, useMemo } from 'react';
import { Zap, Search, Check, RotateCcw, RefreshCw, AlertTriangle } from 'lucide-react';
import { formatBhd, calcMarginPct } from '../StarterTheme';
import { useStarterProducts, starterFetchJson, StarterProduct } from '../useStarterData';

interface DraftPrices {
  sellingPrice: string;
  purchasePrice: string;
}

export default function StarterFlashPriceView({ apiBase }: { apiBase: string }) {
  const { products, loading, error, refresh } = useStarterProducts(apiBase);
  const [search, setSearch] = useState('');
  const [filterMode, setFilterMode] = useState<'ALL' | 'MODIFIED' | 'LOW_MARGIN'>('ALL');
  const [drafts, setDrafts] = useState<Record<string, DraftPrices>>({});
  const [secondsLeft, setSecondsLeft] = useState(60);
  const [timerRunning, setTimerRunning] = useState(true);
  const [publishing, setPublishing] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    if (!timerRunning || secondsLeft <= 0) return;
    const t = setInterval(() => setSecondsLeft((s) => Math.max(0, s - 1)), 1000);
    return () => clearInterval(t);
  }, [timerRunning, secondsLeft]);

  const modifiedEntries = useMemo(() => {
    const out: Array<{ product: StarterProduct; sell: number; cost: number }> = [];
    for (const p of products) {
      const d = drafts[p.id];
      if (!d) continue;
      const sell = Number(d.sellingPrice);
      const cost = Number(d.purchasePrice);
      if (!Number.isFinite(sell) || !Number.isFinite(cost)) continue;
      if (Math.abs(sell - p.sellingPrice) > 0.0001 || Math.abs(cost - p.purchasePrice) > 0.0001) {
        out.push({ product: p, sell, cost });
      }
    }
    return out;
  }, [products, drafts]);

  const visibleProducts = useMemo(() => {
    const q = search.trim().toLowerCase();
    const modSet = new Set(modifiedEntries.map((m) => m.product.id));
    return products.filter((p) => {
      const d = drafts[p.id];
      const effSell = d ? Number(d.sellingPrice) : p.sellingPrice;
      const effCost = d ? Number(d.purchasePrice) : p.purchasePrice;
      const margin = calcMarginPct(effSell, effCost);

      if (filterMode === 'MODIFIED' && !modSet.has(p.id)) return false;
      if (filterMode === 'LOW_MARGIN' && margin >= 15) return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        p.barcode.toLowerCase().includes(q) ||
        p.category.toLowerCase().includes(q)
      );
    });
  }, [products, drafts, search, filterMode, modifiedEntries]);

  const updateDraftField = (p: StarterProduct, field: 'sellingPrice' | 'purchasePrice', val: string) => {
    setDrafts((prev) => {
      const existing = prev[p.id] || {
        sellingPrice: p.sellingPrice.toFixed(3),
        purchasePrice: p.purchasePrice.toFixed(3),
      };
      return {
        ...prev,
        [p.id]: {
          ...existing,
          [field]: val,
        },
      };
    });
  };

  const handlePublishAll = async () => {
    if (modifiedEntries.length === 0) return;
    const base = (apiBase || '').replace(/\/+$/, '');
    setPublishing(true);
    setStatusMsg(null);
    let updatedCount = 0;

    try {
      for (const entry of modifiedEntries) {
        if (entry.sell < 0 || entry.cost < 0) {
          throw new Error(`Invalid negative price for "${entry.product.name}"`);
        }
        await starterFetchJson(`${base}/api/products/${encodeURIComponent(entry.product.id)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sellingPrice: entry.sell,
            price: entry.sell,
            purchasePrice: entry.cost,
            unitCost: entry.cost,
          }),
        });
        updatedCount++;
      }
      setDrafts({});
      await refresh();
      setStatusMsg({
        type: 'ok',
        text: `Published ${updatedCount} live price updates to POS register!`,
      });
    } catch (err: any) {
      setStatusMsg({
        type: 'err',
        text: err?.message || `Publish failed after ${updatedCount} updates.`,
      });
    } finally {
      setPublishing(false);
    }
  };

  return (
    <div className="max-w-7xl mx-auto space-y-4">
      {/* 60-Second Sprint Header */}
      <div className="bg-[#161416] border border-[#383336] rounded-2xl p-3.5 sm:p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => {
              setSecondsLeft(60);
              setTimerRunning(true);
            }}
            className={`btn-touch h-11 px-4 rounded-xl border font-mono font-black text-base flex items-center gap-2 cursor-pointer ${
              secondsLeft <= 10
                ? 'bg-rose-500/20 border-rose-500/60 text-rose-300'
                : 'bg-amber-500/15 border-amber-500/40 text-amber-300'
            }`}
            title="Click to reset 60s pricing sprint timer"
          >
            <Zap size={17} />
            <span>{String(secondsLeft).padStart(2, '0')}s</span>
            <RotateCcw size={13} className="opacity-70" />
          </button>

          <div>
            <div className="text-sm font-black text-white">60-Second Price Commander</div>
            <div className="text-[11px] text-[#adb5bd]">
              Tap any cost or selling price to edit live margin, then hit Publish.
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setDrafts({})}
            disabled={modifiedEntries.length === 0 || publishing}
            className="btn-touch h-10 px-3 rounded-xl bg-[#221f21] border border-[#383336] text-xs font-bold text-[#adb5bd] hover:text-white cursor-pointer disabled:opacity-40"
          >
            Reset Drafts
          </button>

          <button
            type="button"
            onClick={handlePublishAll}
            disabled={modifiedEntries.length === 0 || publishing}
            className="btn-touch h-10 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-black flex items-center gap-2 cursor-pointer disabled:opacity-40"
          >
            <Check size={15} />
            <span>
              {publishing
                ? 'Publishing...'
                : `Publish ${modifiedEntries.length} Change${modifiedEntries.length === 1 ? '' : 's'}`}
            </span>
          </button>
        </div>
      </div>

      {/* Filters & Search */}
      <div className="bg-[#161416] border border-[#383336] rounded-2xl p-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1.5">
          {(
            [
              ['ALL', `All (${products.length})`],
              ['MODIFIED', `Edited (${modifiedEntries.length})`],
              ['LOW_MARGIN', 'Margin < 15%'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setFilterMode(key)}
              className={`h-9 px-3 rounded-lg text-xs font-bold border cursor-pointer ${
                filterMode === key
                  ? 'bg-indigo-600/25 border-indigo-500/60 text-indigo-300'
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
              placeholder="Scan barcode or type item name..."
              className="w-full h-9 pl-9 pr-3 rounded-xl bg-[#0b090a] border border-[#383336] text-xs text-white placeholder-[#6c757d] focus:outline-none focus:border-emerald-500"
            />
          </div>
          <button
            type="button"
            onClick={refresh}
            className="btn-touch h-9 w-9 rounded-xl bg-[#221f21] border border-[#383336] flex items-center justify-center text-emerald-400 cursor-pointer"
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      {(statusMsg || error) && (
        <div
          className={`rounded-2xl p-3.5 border text-xs font-bold flex items-center gap-2 ${
            statusMsg?.type === 'ok'
              ? 'bg-emerald-500/10 border-emerald-500/40 text-emerald-300'
              : 'bg-rose-500/10 border-rose-500/40 text-rose-300'
          }`}
        >
          <AlertTriangle size={15} />
          <span>{statusMsg?.text || error}</span>
        </div>
      )}

      {/* High-Speed Grid */}
      {loading ? (
        <div className="p-10 text-center text-sm font-bold text-[#adb5bd]">Loading price board...</div>
      ) : visibleProducts.length === 0 ? (
        <div className="bg-[#161416] border border-[#383336] rounded-2xl p-10 text-center text-sm font-bold text-[#6c757d]">
          No items match this filter.
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
          {visibleProducts.map((p) => {
            const draft = drafts[p.id];
            const sellStr = draft ? draft.sellingPrice : formatBhd(p.sellingPrice);
            const costStr = draft ? draft.purchasePrice : formatBhd(p.purchasePrice);
            const sellNum = Number(sellStr) || 0;
            const costNum = Number(costStr) || 0;
            const isModified =
              Boolean(draft) &&
              (Math.abs(sellNum - p.sellingPrice) > 0.0001 || Math.abs(costNum - p.purchasePrice) > 0.0001);
            const margin = calcMarginPct(sellNum, costNum);

            return (
              <div
                key={p.id}
                className={`rounded-2xl p-3.5 border transition-colors ${
                  isModified
                    ? 'bg-[#221f21] border-emerald-500/70'
                    : 'bg-[#161416] border-[#383336]'
                }`}
              >
                <div className="flex items-start justify-between gap-2 mb-3">
                  <div className="min-w-0">
                    <div className="text-xs font-black text-white truncate">{p.name}</div>
                    <div className="text-[11px] font-mono text-[#6c757d] truncate">
                      {p.barcode || p.id} · {p.category}
                    </div>
                  </div>
                  <span
                    className={`shrink-0 px-2 py-0.5 rounded-md font-mono text-[11px] font-black border ${
                      margin < 10
                        ? 'bg-rose-500/15 border-rose-500/40 text-rose-300'
                        : margin < 18
                          ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                          : 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                    }`}
                  >
                    {margin.toFixed(1)}%
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-[10px] font-bold uppercase text-[#adb5bd] mb-1">
                      Cost (BD)
                    </label>
                    <input
                      type="number"
                      step="0.005"
                      min="0"
                      value={costStr}
                      onChange={(e) => updateDraftField(p, 'purchasePrice', e.target.value)}
                      className="w-full h-10 px-2.5 rounded-xl bg-[#0b090a] border border-[#383336] font-mono text-sm font-bold text-[#f8f9fa] focus:outline-none focus:border-indigo-500"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-bold uppercase text-emerald-400 mb-1">
                      Sell Price (BD)
                    </label>
                    <input
                      type="number"
                      step="0.005"
                      min="0"
                      value={sellStr}
                      onChange={(e) => updateDraftField(p, 'sellingPrice', e.target.value)}
                      className="w-full h-10 px-2.5 rounded-xl bg-[#0b090a] border border-emerald-500/40 font-mono text-sm font-black text-emerald-300 focus:outline-none focus:border-emerald-400"
                    />
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
