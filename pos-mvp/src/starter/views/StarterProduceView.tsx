// pos-mvp/src/starter/views/StarterProduceView.tsx
// Plan 1 Daily Produce View: Weighed fruit/veg per-kg board, PLU editing, Add Item, Batch Save.

import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { Leaf, Plus, Check, Search, RefreshCw, AlertTriangle, X } from 'lucide-react';
import { formatBhd, calcMarginPct } from '../StarterTheme';
import { starterFetchJson } from '../useStarterData';

interface ProduceItem {
  id: string;
  name: string;
  name_ar?: string;
  plu_code: string;
  sellingPrice: number;
  purchasePrice: number;
  image_url?: string;
}

interface ProduceDraft {
  sellingPrice: string;
  purchasePrice: string;
  plu_code: string;
}

export default function StarterProduceView({ apiBase }: { apiBase: string }) {
  const [items, setItems] = useState<ProduceItem[]>([]);
  const [drafts, setDrafts] = useState<Record<string, ProduceDraft>>({});
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Quick Add Produce Modal
  const [showAdd, setShowAdd] = useState(false);
  const [newName, setNewName] = useState('');
  const [newPlu, setNewPlu] = useState('');
  const [newCost, setNewCost] = useState('0.200');
  const [newSell, setNewSell] = useState('0.350');
  const [adding, setAdding] = useState(false);

  const base = (apiBase || '').replace(/\/+$/, '');

  const loadProduce = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await starterFetchJson<any>(`${base}/api/products/produce`);
      const list = Array.isArray(data?.items) ? data.items : Array.isArray(data?.products) ? data.products : [];
      setItems(
        list.map((r: any) => ({
          id: String(r.id),
          name: String(r.name || 'Produce Item'),
          name_ar: r.name_ar ? String(r.name_ar) : undefined,
          plu_code: String(r.plu_code || ''),
          sellingPrice: Number(r.sellingPrice ?? r.price ?? 0),
          purchasePrice: Number(r.purchasePrice ?? r.unitCost ?? 0),
          image_url: r.image_url ? String(r.image_url) : undefined,
        }))
      );
      setDrafts({});
    } catch (err: any) {
      setError(err?.message || 'Failed to load daily produce list');
      setItems([]);
    } finally {
      setLoading(false);
    }
  }, [base]);

  useEffect(() => {
    loadProduce();
  }, [loadProduce]);

  const modifiedUpdates = useMemo(() => {
    const out: Array<any> = [];
    for (const item of items) {
      const d = drafts[item.id];
      if (!d) continue;
      const sell = Number(d.sellingPrice);
      const cost = Number(d.purchasePrice);
      const plu = d.plu_code.trim();
      if (
        Math.abs(sell - item.sellingPrice) > 0.0001 ||
        Math.abs(cost - item.purchasePrice) > 0.0001 ||
        plu !== item.plu_code
      ) {
        out.push({
          id: item.id,
          name: item.name,
          oldPrice: item.sellingPrice,
          oldCost: item.purchasePrice,
          sellingPrice: sell,
          purchasePrice: cost,
          plu_code: plu || null,
        });
      }
    }
    return out;
  }, [items, drafts]);

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((item) => {
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q) ||
        (item.name_ar && item.name_ar.toLowerCase().includes(q)) ||
        item.plu_code.toLowerCase().includes(q)
      );
    });
  }, [items, search]);

  const updateField = (item: ProduceItem, field: keyof ProduceDraft, val: string) => {
    setDrafts((prev) => {
      const cur = prev[item.id] || {
        sellingPrice: formatBhd(item.sellingPrice),
        purchasePrice: formatBhd(item.purchasePrice),
        plu_code: item.plu_code,
      };
      return {
        ...prev,
        [item.id]: { ...cur, [field]: val },
      };
    });
  };

  const handleSaveAll = async () => {
    if (modifiedUpdates.length === 0) return;
    setSaving(true);
    setBanner(null);
    try {
      await starterFetchJson(`${base}/api/products/produce/batch-update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          updates: modifiedUpdates,
          reason: 'Plan 1 Daily Produce Update',
          changedBy: 'Owner',
        }),
      });
      await loadProduce();
      setBanner({
        type: 'ok',
        text: `Updated ${modifiedUpdates.length} daily produce item(s) live on POS!`,
      });
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Batch save failed' });
    } finally {
      setSaving(false);
    }
  };

  const handleAddProduce = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    setAdding(true);
    setBanner(null);
    try {
      await starterFetchJson(`${base}/api/products/produce/add`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: newName.trim(),
          plu_code: newPlu.trim() || undefined,
          sellingPrice: Number(newSell) || 0,
          purchasePrice: Number(newCost) || 0,
          is_weighed_item: 1,
          category: 'PRODUCE',
        }),
      });
      setShowAdd(false);
      setNewName('');
      setNewPlu('');
      await loadProduce();
      setBanner({ type: 'ok', text: `Added "${newName.trim()}" to weighed produce catalog.` });
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to add produce item' });
    } finally {
      setAdding(false);
    }
  };

  return (
    <div className="max-w-7xl mx-auto space-y-4">
      {/* Header Toolbar */}
      <div className="bg-[#161416] border border-[#383336] rounded-2xl p-3.5 sm:p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 flex-1 min-w-[220px]">
          <div className="relative flex-1 max-w-sm">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[#6c757d]" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search fruit, veg, or PLU code..."
              className="w-full h-10 pl-9 pr-3 rounded-xl bg-[#0b090a] border border-[#383336] text-xs text-white placeholder-[#6c757d] focus:outline-none focus:border-emerald-500"
            />
          </div>
          <button
            type="button"
            onClick={loadProduce}
            className="btn-touch h-10 w-10 rounded-xl bg-[#221f21] border border-[#383336] flex items-center justify-center text-emerald-400 cursor-pointer shrink-0"
            title="Refresh Produce"
          >
            <RefreshCw size={15} className={loading ? 'animate-spin' : ''} />
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setShowAdd(true)}
            className="btn-touch h-10 px-3.5 rounded-xl bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] text-xs font-extrabold text-white flex items-center gap-1.5 cursor-pointer"
          >
            <Plus size={15} className="text-emerald-400" />
            <span>Add Produce</span>
          </button>

          <button
            type="button"
            onClick={handleSaveAll}
            disabled={modifiedUpdates.length === 0 || saving}
            className="btn-touch h-10 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-black flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
          >
            <Check size={15} />
            <span>
              {saving
                ? 'Saving...'
                : `Save ${modifiedUpdates.length} Produce Change${modifiedUpdates.length === 1 ? '' : 's'}`}
            </span>
          </button>
        </div>
      </div>

      {(banner || error) && (
        <div
          className={`rounded-2xl p-3.5 border text-xs font-bold flex items-center gap-2 ${
            banner?.type === 'ok'
              ? 'bg-emerald-500/10 border-emerald-500/40 text-emerald-300'
              : 'bg-rose-500/10 border-rose-500/40 text-rose-300'
          }`}
        >
          <AlertTriangle size={15} />
          <span>{banner?.text || error}</span>
        </div>
      )}

      {/* Produce Cards Grid */}
      {loading ? (
        <div className="p-10 text-center text-sm font-bold text-[#adb5bd]">Loading weighed produce...</div>
      ) : filteredItems.length === 0 ? (
        <div className="bg-[#161416] border border-[#383336] rounded-2xl p-10 text-center text-sm font-bold text-[#6c757d]">
          No weighed produce items found. Click &ldquo;Add Produce&rdquo; to create your first vegetable or fruit PLU.
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
          {filteredItems.map((item) => {
            const d = drafts[item.id];
            const sellStr = d ? d.sellingPrice : formatBhd(item.sellingPrice);
            const costStr = d ? d.purchasePrice : formatBhd(item.purchasePrice);
            const pluStr = d ? d.plu_code : item.plu_code;
            const margin = calcMarginPct(Number(sellStr) || 0, Number(costStr) || 0);
            const isModified =
              Boolean(d) &&
              (Math.abs((Number(sellStr) || 0) - item.sellingPrice) > 0.0001 ||
                Math.abs((Number(costStr) || 0) - item.purchasePrice) > 0.0001 ||
                pluStr.trim() !== item.plu_code);

            return (
              <div
                key={item.id}
                className={`rounded-2xl p-3.5 border transition-colors ${
                  isModified ? 'bg-[#221f21] border-emerald-500/70' : 'bg-[#161416] border-[#383336]'
                }`}
              >
                <div className="flex items-center justify-between gap-2 mb-3">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="w-10 h-10 rounded-xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400 shrink-0 overflow-hidden">
                      {item.image_url ? (
                        <img src={item.image_url} alt={item.name} className="w-full h-full object-cover" />
                      ) : (
                        <Leaf size={18} />
                      )}
                    </div>
                    <div className="min-w-0">
                      <div className="text-sm font-black text-white truncate">{item.name}</div>
                      {item.name_ar && (
                        <div className="text-[11px] text-[#adb5bd] truncate">{item.name_ar}</div>
                      )}
                    </div>
                  </div>
                  <span className="px-2 py-0.5 rounded bg-[#221f21] border border-[#383336] font-mono text-[11px] font-bold text-emerald-400 shrink-0">
                    {margin.toFixed(0)}% margin
                  </span>
                </div>

                <div className="grid grid-cols-3 gap-2">
                  <div>
                    <label className="block text-[10px] font-bold text-[#adb5bd] mb-1">PLU</label>
                    <input
                      type="text"
                      value={pluStr}
                      onChange={(e) => updateField(item, 'plu_code', e.target.value)}
                      placeholder="107"
                      className="w-full h-9 px-2 rounded-xl bg-[#0b090a] border border-[#383336] font-mono text-xs text-white focus:outline-none focus:border-indigo-500"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-bold text-[#adb5bd] mb-1">Cost / kg</label>
                    <input
                      type="number"
                      step="0.005"
                      min="0"
                      value={costStr}
                      onChange={(e) => updateField(item, 'purchasePrice', e.target.value)}
                      className="w-full h-9 px-2 rounded-xl bg-[#0b090a] border border-[#383336] font-mono text-xs text-white focus:outline-none focus:border-indigo-500"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-bold text-emerald-400 mb-1">Sell / kg</label>
                    <input
                      type="number"
                      step="0.005"
                      min="0"
                      value={sellStr}
                      onChange={(e) => updateField(item, 'sellingPrice', e.target.value)}
                      className="w-full h-9 px-2 rounded-xl bg-[#0b090a] border border-emerald-500/40 font-mono text-xs font-black text-emerald-300 focus:outline-none focus:border-emerald-400"
                    />
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Add Weighed Produce Modal */}
      {showAdd && (
        <div className="fixed inset-0 z-[1200] bg-black/75 flex items-center justify-center p-4">
          <form
            onSubmit={handleAddProduce}
            className="w-full max-w-md bg-[#161416] border border-[#383336] rounded-2xl p-5 space-y-4 text-white"
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Leaf size={17} className="text-emerald-400" />
                <h3 className="text-sm font-black">Add Daily Produce Item</h3>
              </div>
              <button
                type="button"
                onClick={() => setShowAdd(false)}
                className="text-[#adb5bd] hover:text-white cursor-pointer"
              >
                <X size={16} />
              </button>
            </div>

            <div className="space-y-3">
              <div>
                <label className="block text-xs font-bold text-[#adb5bd] mb-1">Produce Name *</label>
                <input
                  type="text"
                  required
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="e.g. Fresh Banana 1kg"
                  className="w-full h-10 px-3 rounded-xl bg-[#0b090a] border border-[#383336] text-xs text-white focus:outline-none focus:border-emerald-500"
                />
              </div>

              <div className="grid grid-cols-3 gap-2.5">
                <div>
                  <label className="block text-xs font-bold text-[#adb5bd] mb-1">PLU Code</label>
                  <input
                    type="text"
                    value={newPlu}
                    onChange={(e) => setNewPlu(e.target.value)}
                    placeholder="112"
                    className="w-full h-10 px-3 rounded-xl bg-[#0b090a] border border-[#383336] font-mono text-xs text-white focus:outline-none focus:border-emerald-500"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-[#adb5bd] mb-1">Cost / kg</label>
                  <input
                    type="number"
                    step="0.005"
                    min="0"
                    value={newCost}
                    onChange={(e) => setNewCost(e.target.value)}
                    className="w-full h-10 px-3 rounded-xl bg-[#0b090a] border border-[#383336] font-mono text-xs text-white focus:outline-none focus:border-emerald-500"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-emerald-400 mb-1">Sell / kg</label>
                  <input
                    type="number"
                    step="0.005"
                    min="0"
                    value={newSell}
                    onChange={(e) => setNewSell(e.target.value)}
                    className="w-full h-10 px-3 rounded-xl bg-[#0b090a] border border-emerald-500/40 font-mono text-xs text-emerald-300 focus:outline-none"
                  />
                </div>
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowAdd(false)}
                className="h-10 px-4 rounded-xl bg-[#221f21] border border-[#383336] text-xs font-bold text-[#adb5bd] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={adding || !newName.trim()}
                className="h-10 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-xs font-black text-white cursor-pointer disabled:opacity-40"
              >
                {adding ? 'Adding...' : 'Save Produce'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
