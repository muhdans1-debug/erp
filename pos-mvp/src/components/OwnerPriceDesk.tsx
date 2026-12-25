import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  X,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Undo2,
  SkipForward,
  Search,
  Lock,
  Sparkles,
  Tag
} from 'lucide-react';
import { getManagerPin } from '../utils/authUtils';

interface OwnerPriceDeskProps {
  apiBase?: string;
  standalone?: boolean;
  onClose?: () => void;
  onToast?: (msg: string, type?: 'success' | 'error' | 'info') => void;
  onNeedManagerPin?: (retry: (pin: string) => void) => void;
}

const r3 = (n: number) => Number((Number(n) || 0).toFixed(3));
const roundGccCoin = (n: number) => {
  if (!Number.isFinite(n) || n <= 0) return 0;
  // Round to nearest 25 fils (0.025 BD) for clean Bahrain shelf pricing
  return r3(Math.ceil(n / 0.025 - 1e-9) * 0.025);
};
const bd = (n: number) => `BD ${r3(n).toFixed(3)}`;

const guessDefaultVat = (category = ''): '0' | '10' => {
  const c = String(category || '').toUpperCase();
  if (/PRODUCE|FRUIT|VEG|BREAD|FLOUR|RICE|MILK|EGG|BASIC|SUGAR|OIL|DAIRY/.test(c)) return '0';
  return '10';
};

export const OwnerPriceDesk: React.FC<OwnerPriceDeskProps> = ({
  apiBase = '',
  standalone = false,
  onClose,
  onToast,
  onNeedManagerPin
}) => {
  const base = useMemo(() => {
    const raw = String(apiBase || '').trim().replace(/\/$/, '');
    if (raw) return raw;
    if (typeof window !== 'undefined') return window.location.origin.replace(/\/$/, '');
    return '';
  }, [apiBase]);

  const notify = useCallback((msg: string, type: 'success' | 'error' | 'info' = 'info') => {
    if (onToast) onToast(msg, type);
  }, [onToast]);

  const [scope, setScope] = useState<'all' | 'counter' | 'zero' | 'pending' | 'missingCost'>('all');
  const [zone, setZone] = useState('');
  const [searchQ, setSearchQ] = useState('');
  const [loading, setLoading] = useState(false);
  const [items, setItems] = useState<any[]>([]);
  const [counts, setCounts] = useState<any>({ totalCount: 0, pricedCount: 0, counter: 0, zero: 0, pending: 0, missingCost: 0, allActionable: 0 });
  const [zones, setZones] = useState<string[]>([]);
  const [idx, setIdx] = useState(0);
  const [skippedIds, setSkippedIds] = useState<Set<string>>(() => new Set());

  // Active item pricing inputs
  const [activeField, setActiveField] = useState<'cost' | 'sell'>('cost');
  const [costStr, setCostStr] = useState('');
  const [sellStr, setSellStr] = useState('');
  const [vatStr, setVatStr] = useState<'0' | '10'>('10');
  const [costEstimated, setCostEstimated] = useState(false);
  const [selectedSimilarIds, setSelectedSimilarIds] = useState<Set<string>>(() => new Set());
  const [saving, setSaving] = useState(false);
  const [lastSaved, setLastSaved] = useState<any | null>(null);
  const [sessionPriced, setSessionPriced] = useState(0);

  // Smart Cost Engine sheet state
  const [smartOpen, setSmartOpen] = useState(false);
  const [smartLoading, setSmartLoading] = useState(false);
  const [smartApplying, setSmartApplying] = useState(false);
  const [smartRows, setSmartRows] = useState<any[]>([]);
  const [smartSummary, setSmartSummary] = useState<any>(null);
  const [smartSelected, setSmartSelected] = useState<Set<string>>(() => new Set());
  const [smartApplyCats, setSmartApplyCats] = useState(true);

  // Standalone PIN prompt
  const [pinModal, setPinModal] = useState(false);
  const [pinDraft, setPinDraft] = useState('');
  const [pinRetry, setPinRetry] = useState<((p: string) => void) | null>(null);

  const loadQueue = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams({ scope });
      if (zone) qs.set('zone', zone);
      if (searchQ.trim()) qs.set('q', searchQ.trim());
      const r = await fetch(`${base}/api/products/price-pending?${qs.toString()}`);
      const d = await r.json();
      if (d?.success) {
        setItems(d.items || []);
        setCounts(d.counts || {});
        setZones(d.zones || []);
        setIdx(0);
      }
    } catch {
      notify('Failed to load Price Desk queue', 'error');
    } finally {
      setLoading(false);
    }
  }, [base, scope, zone, searchQ, notify]);

  useEffect(() => {
    void loadQueue();
  }, [loadQueue]);

  // Real-time alert when Sunmi D2 Mini / /mpos holds an unpriced item at counter
  useEffect(() => {
    const onWs = (e: any) => {
      const d = e?.detail;
      if (d?.type === 'PRICE_REQUEST_ALERT') {
        notify(`Customer at counter needs price: ${d.name || d.barcode}!`, 'info');
        void loadQueue();
      }
    };
    window.addEventListener('master-ws-message', onWs);
    return () => window.removeEventListener('master-ws-message', onWs);
  }, [loadQueue, notify]);

  const visibleItems = useMemo(() => {
    const nonSkipped = items.filter((x) => !skippedIds.has(String(x.id)));
    return nonSkipped.length > 0 ? nonSkipped : items;
  }, [items, skippedIds]);

  const current = visibleItems[Math.min(idx, Math.max(0, visibleItems.length - 1))] || null;

  // Populate editor when active item changes
  useEffect(() => {
    if (!current) return;
    const initCost = Number(current.cost || 0);
    const initSell = Number(current.sell || 0) || Number(current.priceHintBhd || 0);
    setCostStr(initCost > 0 ? initCost.toFixed(3) : '');
    setSellStr(initSell > 0 ? initSell.toFixed(3) : '');
    setVatStr(Number(current.vatRate ?? (guessDefaultVat(current.category) === '0' ? 0 : 10)) === 0 ? '0' : '10');
    setCostEstimated(Boolean(current.costEstimated));
    setSelectedSimilarIds(new Set());
    setActiveField(initCost > 0 ? 'sell' : 'cost');
  }, [current?.id]);

  // Smart similar items matcher (brand/size/category tokens)
  const similarItems = useMemo(() => {
    if (!current) return [];
    const tokens = String(current.name || '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 3);
    if (tokens.length === 0) return [];
    return items
      .filter((other) => String(other.id) !== String(current.id))
      .map((other) => {
        const hay = String(other.name || '').toLowerCase();
        const hits = tokens.filter((t) => hay.includes(t)).length;
        return { other, hits };
      })
      .filter((x) => x.hits >= 1 && (x.hits >= 2 || x.other.category === current.category))
      .sort((a, b) => b.hits - a.hits)
      .slice(0, 6)
      .map((x) => x.other);
  }, [items, current]);

  const runWithPin = useCallback((fn: (pin: string) => void) => {
    const existing = getManagerPin();
    if (existing) {
      fn(existing);
      return;
    }
    if (onNeedManagerPin) {
      onNeedManagerPin(fn);
      return;
    }
    setPinDraft('');
    setPinRetry(() => fn);
    setPinModal(true);
  }, [onNeedManagerPin]);

  const tapKey = (k: string) => {
    const setter = activeField === 'cost' ? setCostStr : setSellStr;
    if (activeField === 'cost') setCostEstimated(false);
    setter((prev) => {
      if (k === 'C') return '';
      if (k === 'B') return prev.slice(0, -1);
      if (k === '.' && prev.includes('.')) return prev;
      if (prev.includes('.') && prev.split('.')[1].length >= 3) return prev;
      if (prev === '0' && k !== '.') return k;
      return prev + k;
    });
  };

  const applyMargin = (pct: number) => {
    const c = Number(costStr || 0);
    if (c <= 0) {
      notify('Enter Cost first', 'error');
      setActiveField('cost');
      return;
    }
    setSellStr(roundGccCoin(c * (1 + pct / 100)).toFixed(3));
  };

  const applyEstCost = (pct = 20) => {
    const s = Number(sellStr || 0);
    if (s <= 0) {
      notify('Enter Sell Price first', 'error');
      setActiveField('sell');
      return;
    }
    setCostStr(r3(s * (1 - pct / 100)).toFixed(3));
    setCostEstimated(true);
  };

  const saveCurrent = (pinOverride?: string) => {
    if (!current) return;
    const sell = r3(Number(sellStr || 0));
    const cost = r3(Number(costStr || 0));
    if (sell <= 0) {
      notify('Selling price must be > BD 0.000', 'error');
      setActiveField('sell');
      return;
    }
    const exec = async (pin: string) => {
      setSaving(true);
      try {
        const bulkIds = Array.from(selectedSimilarIds);
        const r = await fetch(`${base}/api/products/price-pending/batch-price`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-manager-pin': pin },
          body: JSON.stringify({
            id: current.id,
            applyToIds: bulkIds,
            purchasePrice: cost,
            sellingPrice: sell,
            vatRate: Number(vatStr),
            costEstimated
          })
        });
        const d = await r.json().catch(() => ({}));
        if (r.status === 401 || r.status === 403 || d?.requiresManagerPin) {
          runWithPin((fresh) => saveCurrent(fresh));
          return;
        }
        if (!r.ok || !d?.success) {
          notify(d?.error || 'Failed to save price', 'error');
          return;
        }
        const savedIds = new Set([String(current.id), ...bulkIds]);
        setLastSaved({
          item: current,
          cost: Number(current.cost || 0),
          sell: Number(current.sell || 0),
          vatRate: Number(current.vatRate || 0),
          appliedCount: d.count || 1
        });
        setSessionPriced((n) => n + (d.count || 1));
        setItems((prev) => prev.filter((x) => !savedIds.has(String(x.id))));
        setCounts((c: any) => ({
          ...c,
          pricedCount: Number(c.pricedCount || 0) + (d.count || 1),
          allActionable: Math.max(0, Number(c.allActionable || 0) - (d.count || 1))
        }));
        setSelectedSimilarIds(new Set());
        notify(
          bulkIds.length > 0
            ? `Priced "${current.name}" + ${bulkIds.length} similar (${bd(sell)})!`
            : `Live in POS: "${current.name}" → ${bd(sell)}`,
          'success'
        );
      } catch {
        notify('Network error saving price', 'error');
      } finally {
        setSaving(false);
      }
    };
    if (pinOverride) void exec(pinOverride);
    else runWithPin((p) => { void exec(p); });
  };

  const handleUndo = () => {
    if (!lastSaved) return;
    runWithPin((pin) => {
      void (async () => {
        try {
          await fetch(`${base}/api/products/${encodeURIComponent(lastSaved.item.id)}/hold-for-pricing`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-manager-pin': pin },
            body: JSON.stringify({})
          });
          notify(`Held "${lastSaved.item.name}" back in queue`, 'info');
          setLastSaved(null);
          void loadQueue();
        } catch {
          notify('Undo failed', 'error');
        }
      })();
    });
  };

  const runSmartSuggest = async (retryPin?: string) => {
    const pin = retryPin || getManagerPin();
    if (!pin) {
      runWithPin((p) => void runSmartSuggest(p));
      return;
    }
    setSmartOpen(true);
    setSmartLoading(true);
    try {
      const r = await fetch(`${base}/api/products/suggest-costs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-manager-pin': pin },
        body: JSON.stringify({ useAi: true, maxAi: 60 })
      });
      if (r.status === 401 || r.status === 403) {
        setSmartLoading(false);
        runWithPin((p) => void runSmartSuggest(p));
        return;
      }
      const d = await r.json();
      if (!r.ok || !d?.success) throw new Error(d?.error || 'Smart suggest failed');
      const list = Array.isArray(d.suggestions) ? d.suggestions : [];
      setSmartRows(list);
      setSmartSummary({ ...(d.summary || {}), aiEnabled: d.aiEnabled, aiUsed: d.aiUsed, globalMedian: d.globalMedian });
      setSmartSelected(new Set(list.map((x: any) => String(x.id))));
    } catch (e: any) {
      notify(e?.message || 'Smart cost suggestion failed', 'error');
    } finally {
      setSmartLoading(false);
    }
  };

  const applySmartCosts = async (retryPin?: string) => {
    const pin = retryPin || getManagerPin();
    if (!pin) {
      runWithPin((p) => void applySmartCosts(p));
      return;
    }
    const chosen = smartRows.filter((x) => smartSelected.has(String(x.id)));
    if (chosen.length === 0) return;
    setSmartApplying(true);
    try {
      const r = await fetch(`${base}/api/products/apply-suggested-costs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-manager-pin': pin },
        body: JSON.stringify({ items: chosen, applyCategories: smartApplyCats })
      });
      if (r.status === 401 || r.status === 403) {
        setSmartApplying(false);
        runWithPin((p) => void applySmartCosts(p));
        return;
      }
      const d = await r.json();
      if (!r.ok || !d?.success) throw new Error(d?.error || 'Apply failed');
      notify(`Saved cost for ${d.appliedCount} items (real bills verified, estimates flagged)`, 'success');
      setSmartOpen(false);
      setSmartRows([]);
      setSmartSelected(new Set());
      void loadQueue();
    } catch (e: any) {
      notify(e?.message || 'Failed to apply costs', 'error');
    } finally {
      setSmartApplying(false);
    }
  };

  const costNum = Number(costStr || 0);
  const sellNum = Number(sellStr || 0);
  const marginPct = sellNum > 0 && costNum > 0 ? Math.round(((sellNum - costNum) / sellNum) * 100) : null;
  const etaMins = Math.max(1, Math.ceil((visibleItems.length || 0) / 20));
  const totalPct = counts.totalCount > 0 ? Math.round((Number(counts.pricedCount || 0) / Number(counts.totalCount || 1)) * 100) : 0;

  return (
    <div className={`${standalone ? 'h-[100dvh] max-h-[100dvh]' : 'flex-1 min-h-0'} flex flex-col bg-[#0b090a] text-[#f8f9fa] max-w-lg mx-auto w-full`}>
      {/* HEADER */}
      <div className="shrink-0 bg-[#121012] border-b border-[#2b272a] px-3 py-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-8 h-8 rounded-xl bg-amber-500/20 border border-amber-500/40 text-amber-300 flex items-center justify-center shrink-0">
            <Tag size={16} />
          </div>
          <div className="min-w-0">
            <div className="text-sm font-black leading-none truncate">Owner Price Desk</div>
            <div className="text-[10px] text-[#adb5bd] mt-0.5 truncate">
              {counts.pricedCount || 0}/{counts.totalCount || 0} priced ({totalPct}%) · {visibleItems.length} left (~{etaMins}m)
            </div>
          </div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {Number(counts.missingCost || 0) > 0 && (
            <button
              type="button"
              onClick={() => void runSmartSuggest()}
              className="px-2 py-1.5 rounded-lg bg-violet-500/20 border border-violet-500/50 text-violet-200 text-[10px] font-black flex items-center gap-1 cursor-pointer"
              title="AI + Bill + Store smart cost fill"
            >
              <Sparkles size={12} /> Smart Cost
            </button>
          )}
          {lastSaved && (
            <button type="button" onClick={handleUndo} className="p-1.5 rounded-lg bg-[#1a1719] border border-[#2b272a] text-amber-300 cursor-pointer" title="Undo last">
              <Undo2 size={14} />
            </button>
          )}
          <button type="button" onClick={() => void loadQueue()} className="p-1.5 rounded-lg bg-[#1a1719] border border-[#2b272a] cursor-pointer">
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
          </button>
          {onClose && (
            <button type="button" onClick={onClose} className="p-1.5 rounded-lg bg-[#1a1719] border border-[#2b272a] cursor-pointer">
              <X size={14} />
            </button>
          )}
        </div>
      </div>

      {/* PROGRESS BAR */}
      <div className="shrink-0 h-1 bg-[#1a1719]">
        <div className="h-full bg-emerald-500 transition-all" style={{ width: `${totalPct}%` }} />
      </div>

      {/* SCOPE CHIPS + SEARCH */}
      <div className="shrink-0 px-3 pt-2 pb-1.5 space-y-1.5 bg-[#0e0c0d] border-b border-[#221f21]">
        <div className="flex gap-1 overflow-x-auto no-scrollbar">
          {([
            ['all', `All (${counts.allActionable || 0})`],
            ['counter', `Counter (${counts.counter || 0})`],
            ['zero', `Zero (${counts.zero || 0})`],
            ['pending', `Pending (${counts.pending || 0})`],
            ['missingCost', `No Cost (${counts.missingCost || 0})`]
          ] as const).map(([k, lbl]) => (
            <button
              key={k}
              type="button"
              onClick={() => setScope(k)}
              className={`px-2.5 py-1 rounded-full text-[9.5px] font-black border whitespace-nowrap cursor-pointer ${
                scope === k
                  ? (k === 'counter' ? 'bg-rose-500/25 border-rose-500/60 text-rose-200' : 'bg-amber-500/20 border-amber-500/50 text-amber-200')
                  : 'bg-[#161416] border-[#2b272a] text-[#adb5bd]'
              }`}
            >
              {lbl}
            </button>
          ))}
        </div>
        <div className="flex gap-1.5">
          <div className="relative flex-1">
            <Search size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[#adb5bd]" />
            <input
              value={searchQ}
              onChange={(e) => setSearchQ(e.target.value)}
              placeholder="Filter name / barcode..."
              className="w-full bg-[#161416] border border-[#2b272a] rounded-lg pl-7 pr-2 py-1 text-[11px] outline-none"
            />
          </div>
          {zones.length > 0 && (
            <select value={zone} onChange={(e) => setZone(e.target.value)} className="bg-[#161416] border border-[#2b272a] rounded-lg px-2 py-1 text-[10px] font-bold">
              <option value="">All Zones</option>
              {zones.map((z) => <option key={z} value={z}>{z}</option>)}
            </select>
          )}
        </div>
      </div>

      {/* MAIN BLITZ CARD */}
      <div className="flex-1 min-h-0 overflow-y-auto px-3 py-2.5 space-y-2">
        {!current ? (
          <div className="bg-[#161416] border border-emerald-500/35 rounded-2xl p-8 text-center space-y-2 mt-4">
            <CheckCircle2 size={32} className="text-emerald-400 mx-auto" />
            <div className="text-sm font-black">All Caught Up!</div>
            <div className="text-xs text-[#adb5bd]">
              {sessionPriced > 0 ? `You priced ${sessionPriced} item(s) this session!` : 'No items waiting for pricing in this filter.'}
            </div>
          </div>
        ) : (
          <>
            {/* ITEM CARD */}
            <div className={`bg-[#161416] border rounded-2xl p-3 space-y-2 ${current.isCounter ? 'border-rose-500/70' : 'border-[#2b272a]'}`}>
              <div className="flex items-start gap-2.5">
                {current.image_url ? (
                  <img src={current.image_url} alt={current.name} className="w-16 h-16 rounded-xl object-cover bg-white shrink-0 border border-[#2b272a]" />
                ) : (
                  <div className="w-16 h-16 rounded-xl bg-[#0b090a] border border-[#2b272a] flex items-center justify-center text-[#6c757d] shrink-0">
                    <Sparkles size={20} />
                  </div>
                )}
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center gap-1 flex-wrap">
                    {current.isCounter && (
                      <span className="px-1.5 py-0.5 rounded bg-rose-500 text-white text-[8.5px] font-black flex items-center gap-0.5">
                        <AlertTriangle size={9} /> AT COUNTER NOW
                      </span>
                    )}
                    {current.holdReason === 'POS_ZERO_PRICE' && (
                      <span className="px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-500/40 text-amber-200 text-[8.5px] font-black">ZERO PRICE</span>
                    )}
                    {current.shelfZone && (
                      <span className="px-1.5 py-0.5 rounded bg-sky-500/15 border border-sky-500/35 text-sky-200 text-[8.5px] font-black">{current.shelfZone}</span>
                    )}
                    {Number(current.rev30d || 0) > 0 && (
                      <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 text-[8.5px] font-black">
                        30d: BD {Number(current.rev30d).toFixed(3)}
                      </span>
                    )}
                  </div>
                  <div className="text-sm font-black leading-snug text-white">{current.name}</div>
                  <div className="text-[10px] font-mono text-[#adb5bd] flex flex-wrap items-center gap-1.5">
                    <span>{current.barcode || current.id}</span>
                    <span>·</span>
                    {current.stockCountStatus === 'UNCOUNTED' && Number(current.stockQuantity || 0) <= 0 ? (
                      <span className="px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-500/40 text-amber-300 text-[9px] font-sans font-black">
                        ? Uncounted
                      </span>
                    ) : (
                      <span>Qty {Number(current.stockQuantity || 0)}</span>
                    )}
                    {current.category ? <span>· {current.category}</span> : null}
                  </div>
                  {current.priceHintBhd != null && Number(current.priceHintBhd) > 0 && (
                    <div className="text-[10px] font-bold text-amber-300">Worker sticker hint: {bd(Number(current.priceHintBhd))}</div>
                  )}
                </div>
              </div>

              {/* COST & SELL INPUT TILES */}
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setActiveField('cost')}
                  className={`rounded-xl border p-2 text-left cursor-pointer ${
                    activeField === 'cost' ? 'bg-sky-500/15 border-sky-400' : 'bg-[#0b090a] border-[#2b272a]'
                  }`}
                >
                  <div className="text-[9px] font-bold text-sky-300 flex justify-between">
                    <span>COST (BD)</span>
                    {costEstimated && <span className="text-amber-300">EST</span>}
                  </div>
                  <div className="text-lg font-mono font-black text-white">{costStr || '0.000'}</div>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveField('sell')}
                  className={`rounded-xl border p-2 text-left cursor-pointer ${
                    activeField === 'sell' ? 'bg-emerald-500/15 border-emerald-400' : 'bg-[#0b090a] border-[#2b272a]'
                  }`}
                >
                  <div className="text-[9px] font-bold text-emerald-300 flex justify-between">
                    <span>SELL (BD)</span>
                    {marginPct != null && <span className={marginPct >= 15 ? 'text-emerald-300' : 'text-amber-300'}>{marginPct}%</span>}
                  </div>
                  <div className="text-lg font-mono font-black text-white">{sellStr || '0.000'}</div>
                </button>
              </div>

              {/* MARGIN, EST COST, VAT CHIPS */}
              <div className="flex flex-wrap gap-1">
                {[15, 20, 25, 30].map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => applyMargin(m)}
                    className="px-2 py-1 rounded-lg bg-[#221f21] border border-[#383336] text-[10px] font-black text-emerald-300 cursor-pointer"
                  >
                    +{m}%
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => applyEstCost(20)}
                  className="px-2 py-1 rounded-lg bg-amber-500/15 border border-amber-500/40 text-[10px] font-black text-amber-200 cursor-pointer"
                >
                  Est. Cost
                </button>
                <div className="ml-auto flex gap-1">
                  {(['0', '10'] as const).map((v) => (
                    <button
                      key={v}
                      type="button"
                      onClick={() => setVatStr(v)}
                      className={`px-2 py-1 rounded-lg border text-[10px] font-black cursor-pointer ${
                        vatStr === v ? 'bg-purple-500/25 border-purple-400 text-purple-200' : 'bg-[#0b090a] border-[#2b272a] text-[#adb5bd]'
                      }`}
                    >
                      VAT {v}%
                    </button>
                  ))}
                </div>
              </div>

              {/* APPLY TO SIMILAR */}
              {similarItems.length > 0 && (
                <div className="bg-[#0b090a] border border-purple-500/35 rounded-xl p-2 space-y-1">
                  <div className="flex items-center justify-between text-[9.5px] font-black text-purple-200">
                    <span>Apply same price to similar ({similarItems.length})</span>
                    <button
                      type="button"
                      onClick={() => {
                        if (selectedSimilarIds.size === similarItems.length) setSelectedSimilarIds(new Set());
                        else setSelectedSimilarIds(new Set(similarItems.map((x) => String(x.id))));
                      }}
                      className="text-purple-300 cursor-pointer"
                    >
                      {selectedSimilarIds.size === similarItems.length ? 'Clear' : 'All'}
                    </button>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {similarItems.map((sim) => {
                      const sid = String(sim.id);
                      const checked = selectedSimilarIds.has(sid);
                      return (
                        <button
                          key={sid}
                          type="button"
                          onClick={() => {
                            setSelectedSimilarIds((prev) => {
                              const next = new Set(prev);
                              if (next.has(sid)) next.delete(sid);
                              else next.add(sid);
                              return next;
                            });
                          }}
                          className={`px-2 py-0.5 rounded-full border text-[9px] font-bold truncate max-w-[160px] cursor-pointer ${
                            checked ? 'bg-purple-500 border-purple-400 text-white' : 'bg-[#161416] border-[#2b272a] text-[#ced4da]'
                          }`}
                        >
                          {checked ? '✓ ' : ''}{sim.name}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            {/* BUILT-IN KEYPAD (NO BOUNCING iOS KEYBOARD!) */}
            <div className="grid grid-cols-4 gap-1.5 select-none">
              {['7', '8', '9', 'B', '4', '5', '6', 'C', '1', '2', '3', '.', '0', '00', '000', 'NEXT'].map((k) => {
                if (k === 'NEXT') {
                  return (
                    <button
                      key={k}
                      type="button"
                      onClick={() => setActiveField((f) => (f === 'cost' ? 'sell' : 'cost'))}
                      className="h-11 rounded-xl bg-sky-500/20 border border-sky-500/40 text-sky-200 text-xs font-black cursor-pointer"
                    >
                      {activeField === 'cost' ? '→ Sell' : '→ Cost'}
                    </button>
                  );
                }
                return (
                  <button
                    key={k}
                    type="button"
                    onClick={() => tapKey(k)}
                    className="h-11 rounded-xl bg-[#161416] border border-[#2b272a] active:bg-[#2a2629] text-base font-mono font-black text-white cursor-pointer"
                  >
                    {k === 'B' ? '⌫' : k}
                  </button>
                );
              })}
            </div>

            {/* ACTION ROW */}
            <div className="flex gap-2 pb-1">
              <button
                type="button"
                onClick={() => {
                  setSkippedIds((prev) => {
                    const next = new Set(prev);
                    next.add(String(current.id));
                    return next;
                  });
                }}
                className="px-3.5 py-3 rounded-xl bg-[#1a1719] border border-[#2b272a] text-xs font-bold flex items-center gap-1 cursor-pointer"
              >
                <SkipForward size={14} /> Skip
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => saveCurrent()}
                className="flex-1 py-3 rounded-xl bg-emerald-500 text-[#052e16] text-sm font-black cursor-pointer disabled:opacity-50"
              >
                {saving
                  ? 'Saving...'
                  : selectedSimilarIds.size > 0
                    ? `Save ${selectedSimilarIds.size + 1} Items & Next →`
                    : 'Save & Next →'}
              </button>
            </div>
          </>
        )}
      </div>

      {/* SMART COST PREVIEW SHEET */}
      {smartOpen && (
        <div className="fixed inset-0 z-[85] bg-black/85 flex items-end sm:items-center justify-center p-0 sm:p-4">
          <div className="bg-[#121012] border border-[#2b272a] rounded-t-2xl sm:rounded-2xl w-full max-w-lg max-h-[88dvh] flex flex-col">
            <div className="px-4 py-3 border-b border-[#2b272a] flex items-center justify-between gap-2 shrink-0">
              <div className="min-w-0">
                <div className="text-sm font-black flex items-center gap-1.5 text-violet-200">
                  <Sparkles size={15} /> Smart Cost Engine
                </div>
                <div className="text-[10px] text-[#adb5bd] mt-0.5">
                  Bill history → Store siblings → Gemini AI → Category median
                </div>
              </div>
              <button type="button" onClick={() => setSmartOpen(false)} className="p-1.5 rounded-lg bg-[#1a1719] border border-[#2b272a] cursor-pointer">
                <X size={14} />
              </button>
            </div>

            {smartSummary && !smartLoading && (
              <div className="px-4 py-2 border-b border-[#221f21] bg-[#0e0c0d] flex flex-wrap items-center gap-1.5 text-[9.5px] font-black shrink-0">
                <span className="px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">BILL {smartSummary.bill || 0}</span>
                <span className="px-2 py-0.5 rounded-full bg-sky-500/20 text-sky-300 border border-sky-500/40">STORE {smartSummary.store || 0}</span>
                <span className="px-2 py-0.5 rounded-full bg-violet-500/20 text-violet-300 border border-violet-500/40">AI {smartSummary.ai || 0}</span>
                <span className="px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/40">CAT {smartSummary.cat || 0}</span>
                <label className="ml-auto flex items-center gap-1 text-[#ced4da] font-bold cursor-pointer">
                  <input type="checkbox" checked={smartApplyCats} onChange={(e) => setSmartApplyCats(e.target.checked)} />
                  Fix Category
                </label>
              </div>
            )}

            <div className="flex-1 overflow-y-auto px-3 py-2 space-y-1.5">
              {smartLoading ? (
                <div className="py-12 text-center space-y-2 text-xs text-[#adb5bd]">
                  <RefreshCw size={22} className="animate-spin mx-auto text-violet-300" />
                  <div>Analyzing bills, store siblings &amp; Bahrain wholesale benchmarks...</div>
                </div>
              ) : smartRows.length === 0 ? (
                <div className="py-10 text-center text-xs text-[#adb5bd]">No missing-cost items found.</div>
              ) : (
                smartRows.map((row: any) => {
                  const sid = String(row.id);
                  const checked = smartSelected.has(sid);
                  const badgeCls =
                    row.source === 'BILL'
                      ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                      : row.source === 'STORE'
                        ? 'bg-sky-500/20 text-sky-300 border-sky-500/40'
                        : row.source === 'AI'
                          ? 'bg-violet-500/20 text-violet-300 border-violet-500/40'
                          : 'bg-amber-500/20 text-amber-300 border-amber-500/40';
                  return (
                    <button
                      key={sid}
                      type="button"
                      onClick={() =>
                        setSmartSelected((prev) => {
                          const next = new Set(prev);
                          if (next.has(sid)) next.delete(sid);
                          else next.add(sid);
                          return next;
                        })
                      }
                      className={`w-full text-left rounded-xl border px-2.5 py-2 flex items-start gap-2 cursor-pointer ${
                        checked ? 'bg-[#1a1719] border-violet-500/45' : 'bg-[#0b090a] border-[#221f21] opacity-60'
                      }`}
                    >
                      <input type="checkbox" readOnly checked={checked} className="mt-1 shrink-0 accent-violet-500" />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className={`px-1.5 py-0.5 rounded border text-[8.5px] font-black ${badgeCls}`}>{row.source}</span>
                          <span className="text-[11px] font-black text-white truncate">{row.name}</span>
                        </div>
                        <div className="text-[9.5px] text-[#adb5bd] mt-0.5 truncate">
                          {row.reason}
                          {row.inferredCategory && row.inferredCategory !== row.category ? ` · → ${row.inferredCategory}` : ''}
                        </div>
                      </div>
                      <div className="text-right shrink-0 font-mono">
                        <div className="text-[9.5px] text-[#adb5bd]">Sell {Number(row.sellBhd || 0).toFixed(3)}</div>
                        <div className="text-[11px] font-black text-emerald-300">Cost {Number(row.costBhd || 0).toFixed(3)}</div>
                        <div className="text-[9px] text-amber-300">{row.marginPct}% mgn</div>
                      </div>
                    </button>
                  );
                })
              )}
            </div>

            {!smartLoading && smartRows.length > 0 && (
              <div className="p-3 border-t border-[#2b272a] bg-[#0e0c0d] space-y-2 shrink-0">
                <div className="flex gap-1.5 text-[10px] font-bold">
                  <button
                    type="button"
                    onClick={() => setSmartSelected(new Set(smartRows.map((x: any) => String(x.id))))}
                    className="px-2.5 py-1 rounded-lg bg-[#1a1719] border border-[#2b272a] cursor-pointer"
                  >
                    Select All
                  </button>
                  <button
                    type="button"
                    onClick={() => setSmartSelected(new Set(smartRows.filter((x: any) => x.source === 'BILL' || x.source === 'STORE' || x.source === 'AI').map((x: any) => String(x.id))))}
                    className="px-2.5 py-1 rounded-lg bg-[#1a1719] border border-[#2b272a] text-sky-300 cursor-pointer"
                  >
                    Bill + Store + AI
                  </button>
                  <button
                    type="button"
                    onClick={() => setSmartSelected(new Set())}
                    className="px-2.5 py-1 rounded-lg bg-[#1a1719] border border-[#2b272a] text-[#adb5bd] cursor-pointer"
                  >
                    Clear
                  </button>
                  {Number(smartSummary?.aiRemaining || 0) > 0 && (
                    <span className="ml-auto self-center text-[9.5px] text-amber-300">
                      +{smartSummary.aiRemaining} more for AI next run
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  disabled={smartApplying || smartSelected.size === 0}
                  onClick={() => void applySmartCosts()}
                  className="w-full py-2.5 rounded-xl bg-violet-500 text-white text-xs font-black cursor-pointer disabled:opacity-50"
                >
                  {smartApplying ? 'Saving Costs...' : `Apply ${smartSelected.size} Costs (Keep Selling Prices)`}
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* STANDALONE PIN MODAL */}
      {pinModal && (
        <div className="fixed inset-0 z-[90] bg-black/85 flex items-center justify-center p-4">
          <div className="bg-[#161416] border border-[#2b272a] rounded-2xl p-4 w-full max-w-xs space-y-3">
            <div className="text-sm font-black flex items-center gap-1.5"><Lock size={14} className="text-amber-300" /> Manager PIN</div>
            <input
              type="password"
              inputMode="numeric"
              autoFocus
              value={pinDraft}
              onChange={(e) => setPinDraft(e.target.value)}
              placeholder="PIN"
              className="w-full text-center tracking-[0.4em] text-lg font-mono bg-[#0b090a] border border-[#2b272a] rounded-xl py-2.5"
            />
            <div className="flex gap-2">
              <button type="button" onClick={() => setPinModal(false)} className="px-4 py-2 rounded-xl bg-[#221f21] text-xs font-bold cursor-pointer">Cancel</button>
              <button
                type="button"
                onClick={() => {
                  const p = pinDraft.trim();
                  if (!p) return;
                  setPinModal(false);
                  if (pinRetry) pinRetry(p);
                }}
                className="flex-1 py-2 rounded-xl bg-emerald-500 text-[#052e16] text-xs font-black cursor-pointer"
              >
                Unlock
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default OwnerPriceDesk;
