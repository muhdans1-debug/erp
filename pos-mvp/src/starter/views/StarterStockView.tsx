// pos-mvp/src/starter/views/StarterStockView.tsx
// Plan 1 Simplified Stock & Qty View:
// 1. Low Stock Alerts  2. Quick Stock Count / Adjust (-1/+1/+12/Set/Restock)  3. StockMovement History Logbook.
// Strictly excludes Plan 3 Purchase Orders / Distributors / Auto-Reorder workflows.

import { useState, useEffect, useCallback, useMemo } from 'react';
import {
  AlertTriangle,
  Boxes,
  History,
  Search,
  RefreshCw,
  Plus,
  Minus,
  Check,
  PackagePlus,
} from 'lucide-react';
import { useStarterProducts, starterFetchJson, StarterProduct } from '../useStarterData';

type StockSubTab = 'alerts' | 'adjust' | 'history';

interface StockMovementRow {
  id: string;
  productId: string;
  productName: string;
  barcode?: string | null;
  deltaQty: number;
  balanceBefore: number;
  balanceAfter: number;
  reasonCode: string;
  refType?: string;
  refId?: string;
  actorId?: string;
  createdAt: string;
}

export default function StarterStockView({ apiBase }: { apiBase: string }) {
  const { products, setProducts, loading, error, refresh } = useStarterProducts(apiBase);
  const [subTab, setSubTab] = useState<StockSubTab>('alerts');
  const [search, setSearch] = useState('');
  const [customQty, setCustomQty] = useState<Record<string, string>>({});
  const [restockQty, setRestockQty] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // StockMovement log state
  const [movements, setMovements] = useState<StockMovementRow[]>([]);
  const [movLoading, setMovLoading] = useState(false);
  const [movError, setMovError] = useState<string | null>(null);
  const [reasonFilter, setReasonFilter] = useState<string>('ALL');

  const base = (apiBase || '').replace(/\/+$/, '');

  const loadMovements = useCallback(async () => {
    setMovLoading(true);
    setMovError(null);
    const params = new URLSearchParams({ limit: '150' });
    if (reasonFilter !== 'ALL') params.set('reasonCode', reasonFilter);
    try {
      const data = await starterFetchJson<any>(`${base}/api/products/stock-movements?${params.toString()}`);
      setMovements(Array.isArray(data?.movements) ? data.movements : []);
    } catch (err: any) {
      setMovError(err?.message || 'Failed to load StockMovement history');
      setMovements([]);
    } finally {
      setMovLoading(false);
    }
  }, [base, reasonFilter]);

  useEffect(() => {
    if (subTab === 'history') {
      loadMovements();
    }
  }, [subTab, loadMovements]);

  const nonWeighedProducts = useMemo(
    () => products.filter((p) => !p.is_weighed_item),
    [products]
  );

  const lowStockItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    return nonWeighedProducts
      .filter((p) => p.stockQuantity <= p.minThreshold)
      .filter((p) => {
        if (!q) return true;
        return (
          p.name.toLowerCase().includes(q) ||
          p.barcode.toLowerCase().includes(q) ||
          p.category.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => a.stockQuantity - b.stockQuantity);
  }, [nonWeighedProducts, search]);

  const filteredAllItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    return nonWeighedProducts.filter((p) => {
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        p.barcode.toLowerCase().includes(q) ||
        p.category.toLowerCase().includes(q)
      );
    });
  }, [nonWeighedProducts, search]);

  const filteredMovements = useMemo(() => {
    const q = search.trim().toLowerCase();
    return movements.filter((m) => {
      if (!q) return true;
      return (
        String(m.productName || '').toLowerCase().includes(q) ||
        String(m.barcode || '').toLowerCase().includes(q) ||
        String(m.reasonCode || '').toLowerCase().includes(q)
      );
    });
  }, [movements, search]);

  const updateProductStock = async (p: StarterProduct, nextQty: number, modeLabel: string) => {
    const safeNext = Math.max(0, Math.round(nextQty * 1000) / 1000);
    setBusyId(p.id);
    setBanner(null);
    try {
      await starterFetchJson(`${base}/api/products/${encodeURIComponent(p.id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stockQuantity: safeNext }),
      });
      setProducts((prev) =>
        prev.map((item) => (item.id === p.id ? { ...item, stockQuantity: safeNext } : item))
      );
      setCustomQty((prev) => {
        const copy = { ...prev };
        delete copy[p.id];
        return copy;
      });
      setRestockQty((prev) => {
        const copy = { ...prev };
        delete copy[p.id];
        return copy;
      });
      setBanner({
        type: 'ok',
        text: `${p.name}: ${modeLabel} -> New Stock: ${safeNext}`,
      });
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Stock update failed' });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="max-w-7xl mx-auto space-y-4">
      {/* Plan 1 Stock Sub-Navigation & Search */}
      <div className="bg-[#161416] border border-[#383336] rounded-2xl p-3 sm:p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setSubTab('alerts')}
            className={`btn-touch h-10 px-3.5 rounded-xl text-xs font-extrabold border flex items-center gap-2 cursor-pointer ${
              subTab === 'alerts'
                ? 'bg-rose-500/20 border-rose-500/60 text-rose-300'
                : 'bg-[#221f21] border-[#383336] text-[#adb5bd] hover:text-white'
            }`}
          >
            <AlertTriangle size={15} />
            <span>Low Stock Alerts</span>
            <span className="px-1.5 py-0.5 rounded bg-rose-500/25 text-rose-200 font-mono text-[10px]">
              {lowStockItems.length}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setSubTab('adjust')}
            className={`btn-touch h-10 px-3.5 rounded-xl text-xs font-extrabold border flex items-center gap-2 cursor-pointer ${
              subTab === 'adjust'
                ? 'bg-emerald-500/20 border-emerald-500/60 text-emerald-300'
                : 'bg-[#221f21] border-[#383336] text-[#adb5bd] hover:text-white'
            }`}
          >
            <Boxes size={15} />
            <span>Quick Stock &amp; Restock</span>
          </button>

          <button
            type="button"
            onClick={() => setSubTab('history')}
            className={`btn-touch h-10 px-3.5 rounded-xl text-xs font-extrabold border flex items-center gap-2 cursor-pointer ${
              subTab === 'history'
                ? 'bg-indigo-600/25 border-indigo-500/60 text-indigo-300'
                : 'bg-[#221f21] border-[#383336] text-[#adb5bd] hover:text-white'
            }`}
          >
            <History size={15} />
            <span>StockMovement Log</span>
          </button>
        </div>

        <div className="flex items-center gap-2 flex-1 min-w-[220px] max-w-md justify-end">
          <div className="relative flex-1">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[#6c757d]" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search SKU, product or barcode..."
              className="w-full h-10 pl-9 pr-3 rounded-xl bg-[#0b090a] border border-[#383336] text-xs text-white placeholder-[#6c757d] focus:outline-none focus:border-emerald-500"
            />
          </div>
          <button
            type="button"
            onClick={subTab === 'history' ? loadMovements : refresh}
            className="btn-touch h-10 w-10 rounded-xl bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] flex items-center justify-center text-emerald-400 cursor-pointer shrink-0"
            title="Refresh"
          >
            <RefreshCw size={15} className={loading || movLoading ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      {(banner || error || movError) && (
        <div
          className={`rounded-2xl p-3.5 border text-xs font-bold flex items-center justify-between gap-2 ${
            banner?.type === 'ok'
              ? 'bg-emerald-500/10 border-emerald-500/40 text-emerald-300'
              : 'bg-rose-500/10 border-rose-500/40 text-rose-300'
          }`}
        >
          <span>{banner?.text || error || movError}</span>
          <button
            type="button"
            onClick={() => setBanner(null)}
            className="text-[#adb5bd] hover:text-white cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* TAB 1 & 2: Low Stock Alerts OR Full Quick Count & Restock */}
      {(subTab === 'alerts' || subTab === 'adjust') && (
        <div className="bg-[#161416] border border-[#383336] rounded-2xl overflow-hidden">
          <div className="px-4 py-3 border-b border-[#383336] flex items-center justify-between">
            <span className="text-xs font-black uppercase tracking-wider text-[#adb5bd]">
              {subTab === 'alerts'
                ? `Items At or Below Min Threshold (${lowStockItems.length})`
                : `Counter Stock & Restock Entry (${filteredAllItems.length} SKUs)`}
            </span>
            <span className="text-[11px] text-[#6c757d]">All updates write StockMovement audit rows</span>
          </div>

          {loading ? (
            <div className="p-10 text-center text-sm font-bold text-[#adb5bd]">Loading stock counts...</div>
          ) : (subTab === 'alerts' ? lowStockItems : filteredAllItems).length === 0 ? (
            <div className="p-10 text-center text-sm font-bold text-emerald-400">
              {subTab === 'alerts'
                ? 'All tracked non-weighed SKUs are above minimum stock levels.'
                : 'No tracked products match your search.'}
            </div>
          ) : (
            <div className="divide-y divide-[#2b272a]">
              {(subTab === 'alerts' ? lowStockItems : filteredAllItems).map((p) => {
                const isLow = p.stockQuantity <= p.minThreshold;
                const isOut = p.stockQuantity <= 0;
                const draftSet = customQty[p.id] ?? '';
                const draftAdd = restockQty[p.id] ?? '';
                const isBusy = busyId === p.id;

                return (
                  <div
                    key={p.id}
                    className="p-3.5 sm:p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3 hover:bg-[#221f21]/50 transition-colors"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-bold text-white truncate">{p.name}</span>
                        {isOut ? (
                          <span className="px-2 py-0.5 rounded bg-rose-500/20 border border-rose-500/40 text-rose-300 font-black text-[10px]">
                            OUT OF STOCK
                          </span>
                        ) : isLow ? (
                          <span className="px-2 py-0.5 rounded bg-amber-500/20 border border-amber-500/40 text-amber-300 font-black text-[10px]">
                            LOW STOCK
                          </span>
                        ) : null}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-3 text-[11px] text-[#adb5bd] font-mono">
                        <span>SKU: {p.barcode || p.id}</span>
                        <span>Min Alert: {p.minThreshold}</span>
                        <span>
                          Current Qty:{' '}
                          <strong className={isLow ? 'text-rose-400 text-sm' : 'text-emerald-400 text-sm'}>
                            {p.stockQuantity}
                          </strong>
                        </span>
                      </div>
                    </div>

                    {/* Touch Quick Adjust + Restock + Set Controls */}
                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <button
                        type="button"
                        disabled={isBusy || p.stockQuantity <= 0}
                        onClick={() => updateProductStock(p, p.stockQuantity - 1, 'Adjust -1')}
                        className="btn-touch h-9 px-3 rounded-xl bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] text-rose-300 font-mono font-bold text-xs flex items-center gap-1 cursor-pointer disabled:opacity-40"
                      >
                        <Minus size={12} /> 1
                      </button>

                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => updateProductStock(p, p.stockQuantity + 1, 'Adjust +1')}
                        className="btn-touch h-9 px-3 rounded-xl bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] text-emerald-300 font-mono font-bold text-xs flex items-center gap-1 cursor-pointer disabled:opacity-40"
                      >
                        <Plus size={12} /> 1
                      </button>

                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => updateProductStock(p, p.stockQuantity + 12, 'Carton +12')}
                        className="btn-touch h-9 px-3 rounded-xl bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 text-emerald-300 font-mono font-bold text-xs cursor-pointer disabled:opacity-40"
                      >
                        +12 Case
                      </button>

                      {/* Restock (+ Add qty) */}
                      <div className="flex items-center gap-1 bg-[#0b090a] border border-[#383336] rounded-xl p-1">
                        <input
                          type="number"
                          min="1"
                          placeholder="+Restock"
                          value={draftAdd}
                          onChange={(e) => setRestockQty((m) => ({ ...m, [p.id]: e.target.value }))}
                          className="w-20 h-7 px-2 bg-transparent text-xs font-mono text-white placeholder-[#6c757d] focus:outline-none"
                        />
                        <button
                          type="button"
                          disabled={isBusy || !draftAdd || Number(draftAdd) <= 0}
                          onClick={() =>
                            updateProductStock(
                              p,
                              p.stockQuantity + Number(draftAdd),
                              `Restock +${Number(draftAdd)}`
                            )
                          }
                          className="h-7 px-2.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-[11px] font-bold flex items-center gap-1 cursor-pointer disabled:opacity-40"
                        >
                          <PackagePlus size={12} />
                          <span>Add</span>
                        </button>
                      </div>

                      {/* Exact Count Set Qty */}
                      <div className="flex items-center gap-1 bg-[#0b090a] border border-[#383336] rounded-xl p-1">
                        <input
                          type="number"
                          min="0"
                          placeholder="Set Qty"
                          value={draftSet}
                          onChange={(e) => setCustomQty((m) => ({ ...m, [p.id]: e.target.value }))}
                          className="w-18 h-7 px-2 bg-transparent text-xs font-mono text-white placeholder-[#6c757d] focus:outline-none"
                        />
                        <button
                          type="button"
                          disabled={isBusy || draftSet === '' || Number(draftSet) < 0}
                          onClick={() =>
                            updateProductStock(p, Number(draftSet), `Count Set ${Number(draftSet)}`)
                          }
                          className="h-7 px-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-bold flex items-center gap-1 cursor-pointer disabled:opacity-40"
                        >
                          <Check size={12} />
                          <span>Set</span>
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* TAB 3: StockMovement History Logbook */}
      {subTab === 'history' && (
        <div className="bg-[#161416] border border-[#383336] rounded-2xl overflow-hidden space-y-0">
          <div className="px-4 py-3 border-b border-[#383336] flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-black uppercase tracking-wider text-[#adb5bd]">
              Immutable StockMovement Ledger ({filteredMovements.length})
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              {['ALL', 'SALE', 'RECEIVE', 'ADJUSTMENT', 'WASTAGE', 'REFUND'].map((rc) => (
                <button
                  key={rc}
                  type="button"
                  onClick={() => setReasonFilter(rc)}
                  className={`h-8 px-2.5 rounded-lg text-[11px] font-bold border cursor-pointer ${
                    reasonFilter === rc
                      ? 'bg-indigo-600/25 border-indigo-500/60 text-indigo-300'
                      : 'bg-[#221f21] border-[#383336] text-[#adb5bd] hover:text-white'
                  }`}
                >
                  {rc}
                </button>
              ))}
            </div>
          </div>

          {movLoading ? (
            <div className="p-10 text-center text-sm font-bold text-[#adb5bd]">Loading movement log...</div>
          ) : filteredMovements.length === 0 ? (
            <div className="p-10 text-center text-sm font-bold text-[#6c757d]">
              No stock movements recorded yet for this filter.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="bg-[#221f21] text-[11px] font-black uppercase tracking-wider text-[#adb5bd] border-b border-[#383336]">
                    <th className="py-2.5 px-4">Timestamp</th>
                    <th className="py-2.5 px-4">Product</th>
                    <th className="py-2.5 px-4">Reason</th>
                    <th className="py-2.5 px-4 text-right">Delta</th>
                    <th className="py-2.5 px-4 text-right">Before &rarr; After</th>
                    <th className="py-2.5 px-4">Ref / Actor</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#2b272a] text-xs">
                  {filteredMovements.map((m) => {
                    const isPositive = Number(m.deltaQty) >= 0;
                    const dt = m.createdAt ? new Date(m.createdAt).toLocaleString() : '-';
                    return (
                      <tr key={m.id} className="hover:bg-[#221f21]/60">
                        <td className="py-2.5 px-4 font-mono text-[11px] text-[#adb5bd] whitespace-nowrap">
                          {dt}
                        </td>
                        <td className="py-2.5 px-4 font-semibold text-white">
                          {m.productName}
                          {m.barcode && (
                            <span className="ml-2 font-mono text-[10px] text-[#6c757d]">{m.barcode}</span>
                          )}
                        </td>
                        <td className="py-2.5 px-4 whitespace-nowrap">
                          <span className="px-2 py-0.5 rounded bg-[#221f21] border border-[#383336] text-[10px] font-black text-amber-300">
                            {m.reasonCode}
                          </span>
                        </td>
                        <td
                          className={`py-2.5 px-4 text-right font-mono font-black tabular-nums ${
                            isPositive ? 'text-emerald-400' : 'text-rose-400'
                          }`}
                        >
                          {isPositive ? '+' : ''}
                          {m.deltaQty}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono text-[#adb5bd] whitespace-nowrap">
                          {m.balanceBefore} &rarr; <strong className="text-white">{m.balanceAfter}</strong>
                        </td>
                        <td className="py-2.5 px-4 font-mono text-[11px] text-[#6c757d] whitespace-nowrap">
                          {m.refType || '-'} {m.actorId ? `· ${m.actorId}` : ''}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
