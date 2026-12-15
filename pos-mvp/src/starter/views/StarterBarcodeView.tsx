// pos-mvp/src/starter/views/StarterBarcodeView.tsx
// Plan 1 Barcode Labels View: Dark interactive selector + crisp white printable sticker cards (A4 3x7, 58mm Thermal, Shelf Talker).

import { useState, useMemo } from 'react';
import Barcode from 'react-barcode';
import { Search, Printer, CheckSquare, Square, RefreshCw, Plus, Minus } from 'lucide-react';
import { formatBhd } from '../StarterTheme';
import { useStarterProducts, StarterProduct } from '../useStarterData';

type PrintLayout = 'A4_SHEET' | 'THERMAL_58MM' | 'SHELF_TALKER';

export default function StarterBarcodeView({
  apiBase,
  storeName = 'Starter Coldstore',
}: {
  apiBase: string;
  storeName?: string;
}) {
  const { products, loading, error, refresh } = useStarterProducts(apiBase);
  const [search, setSearch] = useState('');
  const [layout, setLayout] = useState<PrintLayout>('A4_SHEET');
  const [selectedQty, setSelectedQty] = useState<Record<string, number>>({});
  const [showPrice, setShowPrice] = useState(true);
  const [showStoreName, setShowStoreName] = useState(true);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return products.filter((p) => {
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        p.barcode.toLowerCase().includes(q) ||
        p.category.toLowerCase().includes(q)
      );
    });
  }, [products, search]);

  const toggleProduct = (p: StarterProduct) => {
    setSelectedQty((prev) => {
      const copy = { ...prev };
      if (copy[p.id]) delete copy[p.id];
      else copy[p.id] = 1;
      return copy;
    });
  };

  const setCopies = (id: string, count: number) => {
    if (count <= 0) {
      setSelectedQty((prev) => {
        const copy = { ...prev };
        delete copy[id];
        return copy;
      });
    } else {
      setSelectedQty((prev) => ({ ...prev, [id]: Math.min(99, count) }));
    }
  };

  const labelsToPrint = useMemo(() => {
    const list: StarterProduct[] = [];
    for (const p of products) {
      const qty = selectedQty[p.id] || 0;
      for (let i = 0; i < qty; i++) list.push(p);
    }
    return list;
  }, [products, selectedQty]);

  return (
    <div className="max-w-7xl mx-auto grid grid-cols-1 lg:grid-cols-12 gap-4">
      {/* Left Interactive Picker (Hidden on Print) */}
      <div className="starter-no-print lg:col-span-5 bg-[#161416] border border-[#383336] rounded-2xl p-4 flex flex-col gap-3 max-h-[calc(100vh-170px)]">
        <div className="flex items-center justify-between gap-2">
          <div className="text-sm font-black text-white">Select SKUs to Print</div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setSelectedQty({})}
              className="h-8 px-2.5 rounded-lg bg-[#221f21] border border-[#383336] text-[11px] font-bold text-[#adb5bd] hover:text-white cursor-pointer"
            >
              Clear ({labelsToPrint.length})
            </button>
            <button
              type="button"
              onClick={refresh}
              className="h-8 w-8 rounded-lg bg-[#221f21] border border-[#383336] flex items-center justify-center text-emerald-400 cursor-pointer"
            >
              <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
            </button>
          </div>
        </div>

        <div className="relative">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[#6c757d]" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search barcode or item name..."
            className="w-full h-10 pl-9 pr-3 rounded-xl bg-[#0b090a] border border-[#383336] text-xs text-white placeholder-[#6c757d] focus:outline-none focus:border-emerald-500"
          />
        </div>

        {error && (
          <div className="p-2.5 rounded-xl bg-rose-500/10 border border-rose-500/40 text-xs text-rose-300 font-bold">
            {error}
          </div>
        )}

        <div className="flex-1 overflow-y-auto scroll-zone divide-y divide-[#2b272a] border border-[#383336] rounded-xl bg-[#0b090a]">
          {loading ? (
            <div className="p-6 text-center text-xs font-bold text-[#adb5bd]">Loading SKUs...</div>
          ) : filtered.length === 0 ? (
            <div className="p-6 text-center text-xs font-bold text-[#6c757d]">No matching products.</div>
          ) : (
            filtered.map((p) => {
              const count = selectedQty[p.id] || 0;
              return (
                <div
                  key={p.id}
                  className={`p-2.5 flex items-center justify-between gap-2 ${
                    count > 0 ? 'bg-emerald-500/10' : 'hover:bg-[#161416]'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => toggleProduct(p)}
                    className="flex items-center gap-2.5 min-w-0 flex-1 text-left cursor-pointer"
                  >
                    {count > 0 ? (
                      <CheckSquare size={16} className="text-emerald-400 shrink-0" />
                    ) : (
                      <Square size={16} className="text-[#6c757d] shrink-0" />
                    )}
                    <div className="min-w-0">
                      <div className="text-xs font-bold text-white truncate">{p.name}</div>
                      <div className="text-[10px] font-mono text-[#adb5bd]">
                        {p.barcode || p.id} · BD {formatBhd(p.sellingPrice)}
                      </div>
                    </div>
                  </button>

                  {count > 0 && (
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => setCopies(p.id, count - 1)}
                        className="h-7 w-7 rounded bg-[#221f21] border border-[#383336] flex items-center justify-center text-white cursor-pointer"
                      >
                        <Minus size={11} />
                      </button>
                      <span className="w-7 text-center font-mono text-xs font-black text-emerald-300">
                        {count}
                      </span>
                      <button
                        type="button"
                        onClick={() => setCopies(p.id, count + 1)}
                        className="h-7 w-7 rounded bg-[#221f21] border border-[#383336] flex items-center justify-center text-white cursor-pointer"
                      >
                        <Plus size={11} />
                      </button>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Right Preview & Print Surface */}
      <div className="lg:col-span-7 space-y-3">
        {/* Format Controls (Hidden on Print) */}
        <div className="starter-no-print bg-[#161416] border border-[#383336] rounded-2xl p-3.5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                ['A4_SHEET', 'A4 (3×7 Grid)'],
                ['THERMAL_58MM', '58mm Thermal'],
                ['SHELF_TALKER', 'Shelf Talker'],
              ] as Array<[PrintLayout, string]>
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                onClick={() => setLayout(k)}
                className={`h-9 px-3 rounded-xl text-xs font-bold border cursor-pointer ${
                  layout === k
                    ? 'bg-emerald-500/20 border-emerald-500/60 text-emerald-300'
                    : 'bg-[#221f21] border-[#383336] text-[#adb5bd]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-3">
            <label className="flex items-center gap-1.5 text-xs font-bold text-[#adb5bd] cursor-pointer">
              <input
                type="checkbox"
                checked={showPrice}
                onChange={(e) => setShowPrice(e.target.checked)}
                className="accent-emerald-500"
              />
              Price
            </label>
            <label className="flex items-center gap-1.5 text-xs font-bold text-[#adb5bd] cursor-pointer">
              <input
                type="checkbox"
                checked={showStoreName}
                onChange={(e) => setShowStoreName(e.target.checked)}
                className="accent-emerald-500"
              />
              Store Name
            </label>
            <button
              type="button"
              onClick={() => window.print()}
              disabled={labelsToPrint.length === 0}
              className="btn-touch h-10 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-black flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
            >
              <Printer size={15} />
              <span>Print {labelsToPrint.length}</span>
            </button>
          </div>
        </div>

        {/* Crisp White Sticker Preview Area (Only white paper inside sticker zone) */}
        <div className="starter-print-area bg-[#161416] border border-[#383336] rounded-2xl p-4 min-h-[380px]">
          {labelsToPrint.length === 0 ? (
            <div className="h-64 flex flex-col items-center justify-center text-center text-xs font-bold text-[#6c757d]">
              <span>Select 1 or more products on the left to preview printable barcode stickers.</span>
            </div>
          ) : (
            <div
              className={
                layout === 'THERMAL_58MM'
                  ? 'flex flex-col items-center gap-3'
                  : layout === 'SHELF_TALKER'
                    ? 'grid grid-cols-1 sm:grid-cols-2 gap-3'
                    : 'grid grid-cols-2 sm:grid-cols-3 gap-2.5'
              }
            >
              {labelsToPrint.map((p, idx) => {
                const rawCode = String(p.barcode || p.id || '00000000').trim();
                const isEan13 = /^\d{12,13}$/.test(rawCode);
                return (
                  <div
                    key={`${p.id}-${idx}`}
                    className={`starter-print-card bg-white text-black rounded-lg border border-slate-300 p-2.5 flex flex-col items-center justify-between text-center ${
                      layout === 'THERMAL_58MM' ? 'w-[220px]' : layout === 'SHELF_TALKER' ? 'p-4' : ''
                    }`}
                  >
                    {showStoreName && (
                      <div className="text-[9px] font-extrabold uppercase tracking-widest text-slate-600 truncate max-w-full">
                        {storeName}
                      </div>
                    )}
                    <div
                      className={`font-black text-slate-900 leading-tight my-1 line-clamp-2 ${
                        layout === 'SHELF_TALKER' ? 'text-sm' : 'text-[11px]'
                      }`}
                    >
                      {p.name}
                    </div>

                    <div className="max-w-full overflow-hidden flex justify-center">
                      <Barcode
                        value={rawCode}
                        format={isEan13 ? 'EAN13' : 'CODE128'}
                        width={layout === 'SHELF_TALKER' ? 1.5 : 1.15}
                        height={layout === 'SHELF_TALKER' ? 42 : 30}
                        fontSize={10}
                        margin={2}
                        background="#ffffff"
                        lineColor="#000000"
                      />
                    </div>

                    {showPrice && (
                      <div
                        className={`font-mono font-black text-slate-900 mt-1 ${
                          layout === 'SHELF_TALKER' ? 'text-xl' : 'text-sm'
                        }`}
                      >
                        BD {formatBhd(p.sellingPrice)}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
