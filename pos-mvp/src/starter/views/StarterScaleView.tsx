// pos-mvp/src/starter/views/StarterScaleView.tsx
// Plan 1 Scale Labels View: EAN-13 Scale Weight/Price Tag Studio with live catalog produce + printable white sticker cards.

import { useState, useEffect, useCallback, useMemo } from 'react';
import Barcode from 'react-barcode';
import { Scale, Printer, RefreshCw, AlertTriangle } from 'lucide-react';
import { computeEan13ScaleBarcode, formatBhd } from '../StarterTheme';
import { starterFetchJson } from '../useStarterData';

interface WeighedSku {
  id: string;
  name: string;
  name_ar?: string;
  plu_code: string;
  sellingPrice: number;
}

export default function StarterScaleView({
  apiBase,
  storeName = 'Starter Coldstore',
}: {
  apiBase: string;
  storeName?: string;
}) {
  const [items, setItems] = useState<WeighedSku[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selectedName, setSelectedName] = useState('Fresh Tomatoes');
  const [selectedNameAr, setSelectedNameAr] = useState('طماطم طازجة');
  const [plu, setPlu] = useState('00107');
  const [pricePerKg, setPricePerKg] = useState('0.350');
  const [weightKg, setWeightKg] = useState('1.000');
  const [prefix, setPrefix] = useState<'20' | '21' | '22'>('20');
  const [copies, setCopies] = useState(1);

  const base = (apiBase || '').replace(/\/+$/, '');

  const loadWeighedItems = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await starterFetchJson<any>(`${base}/api/products/produce`);
      const list = Array.isArray(data?.items) ? data.items : [];
      const mapped: WeighedSku[] = list.map((r: any) => ({
        id: String(r.id),
        name: String(r.name || 'Produce Item'),
        name_ar: r.name_ar ? String(r.name_ar) : undefined,
        plu_code: String(r.plu_code || String(r.barcode || r.id || '00101')).replace(/\D/g, '').slice(-5) || '00101',
        sellingPrice: Number(r.sellingPrice ?? r.price ?? 0),
      }));
      setItems(mapped);
      if (mapped.length > 0) {
        const first = mapped[0];
        setSelectedName(first.name);
        setSelectedNameAr(first.name_ar || '');
        setPlu(first.plu_code.padStart(5, '0'));
        setPricePerKg(formatBhd(first.sellingPrice));
      }
    } catch (err: any) {
      setError(err?.message || 'Could not load produce items from server');
    } finally {
      setLoading(false);
    }
  }, [base]);

  useEffect(() => {
    loadWeighedItems();
  }, [loadWeighedItems]);

  const numericWeight = Math.max(0.001, Number(weightKg) || 0);
  const numericRate = Math.max(0, Number(pricePerKg) || 0);
  const totalAmount = numericWeight * numericRate;

  const encoded = useMemo(() => {
    // Prefix 20 encodes 5-digit weight (grams = kg * 1000); 21/22 encodes 5-digit price in fils (BHD * 1000)
    const val = prefix === '20' ? numericWeight : totalAmount;
    return computeEan13ScaleBarcode(prefix, plu, val, 3);
  }, [prefix, plu, numericWeight, totalAmount]);

  const handleSelectItem = (item: WeighedSku) => {
    setSelectedName(item.name);
    setSelectedNameAr(item.name_ar || '');
    setPlu(item.plu_code.padStart(5, '0'));
    setPricePerKg(formatBhd(item.sellingPrice));
  };

  return (
    <div className="max-w-7xl mx-auto grid grid-cols-1 lg:grid-cols-12 gap-4">
      {/* Left Interactive Scale Configurator */}
      <div className="starter-no-print lg:col-span-6 bg-[#161416] border border-[#383336] rounded-2xl p-4 space-y-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Scale size={18} className="text-emerald-400" />
            <h2 className="text-sm font-black text-white">Weighed Scale Label Studio</h2>
          </div>
          <button
            type="button"
            onClick={loadWeighedItems}
            className="h-9 px-3 rounded-xl bg-[#221f21] border border-[#383336] text-xs font-bold text-[#adb5bd] hover:text-white flex items-center gap-1.5 cursor-pointer"
          >
            <RefreshCw size={13} className={loading ? 'animate-spin text-emerald-400' : 'text-emerald-400'} />
            <span>Sync PLUs</span>
          </button>
        </div>

        {error && (
          <div className="p-2.5 rounded-xl bg-rose-500/10 border border-rose-500/40 text-xs text-rose-300 font-bold flex items-center gap-2">
            <AlertTriangle size={14} />
            <span>{error}</span>
          </div>
        )}

        {/* Quick Select from Live Weighed Catalog */}
        <div>
          <label className="block text-[11px] font-black uppercase tracking-wider text-[#adb5bd] mb-1.5">
            Select Live Weighed PLU ({items.length})
          </label>
          {items.length === 0 ? (
            <div className="p-3 rounded-xl bg-[#0b090a] border border-[#383336] text-xs text-[#6c757d]">
              {loading ? 'Loading weighed items...' : 'No weighed produce items in catalog yet — enter custom PLU below.'}
            </div>
          ) : (
            <div className="flex flex-wrap gap-1.5 max-h-36 overflow-y-auto scroll-zone p-2 rounded-xl bg-[#0b090a] border border-[#383336]">
              {items.map((item) => {
                const active = selectedName === item.name;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => handleSelectItem(item)}
                    className={`h-8 px-2.5 rounded-lg text-xs font-bold border cursor-pointer ${
                      active
                        ? 'bg-emerald-500/20 border-emerald-500/60 text-emerald-300'
                        : 'bg-[#221f21] border-[#383336] text-[#adb5bd] hover:text-white'
                    }`}
                  >
                    <span className="font-mono opacity-75 mr-1">[{item.plu_code}]</span>
                    {item.name}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Scale Tag Inputs */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="block text-xs font-bold text-[#adb5bd] mb-1">Item Label Title</label>
            <input
              type="text"
              value={selectedName}
              onChange={(e) => setSelectedName(e.target.value)}
              className="w-full h-10 px-3 rounded-xl bg-[#0b090a] border border-[#383336] text-xs font-bold text-white focus:outline-none focus:border-emerald-500"
            />
          </div>
          <div>
            <label className="block text-xs font-bold text-[#adb5bd] mb-1">Arabic Title (Optional)</label>
            <input
              type="text"
              value={selectedNameAr}
              onChange={(e) => setSelectedNameAr(e.target.value)}
              dir="rtl"
              className="w-full h-10 px-3 rounded-xl bg-[#0b090a] border border-[#383336] text-xs text-white focus:outline-none focus:border-emerald-500"
            />
          </div>
        </div>

        <div className="grid grid-cols-3 gap-2.5">
          <div>
            <label className="block text-xs font-bold text-[#adb5bd] mb-1">5-Digit PLU</label>
            <input
              type="text"
              maxLength={5}
              value={plu}
              onChange={(e) => setPlu(e.target.value.replace(/\D/g, ''))}
              className="w-full h-10 px-3 rounded-xl bg-[#0b090a] border border-[#383336] font-mono text-sm font-bold text-white focus:outline-none focus:border-indigo-500"
            />
          </div>
          <div>
            <label className="block text-xs font-bold text-[#adb5bd] mb-1">Price / kg (BD)</label>
            <input
              type="number"
              step="0.005"
              min="0"
              value={pricePerKg}
              onChange={(e) => setPricePerKg(e.target.value)}
              className="w-full h-10 px-3 rounded-xl bg-[#0b090a] border border-[#383336] font-mono text-sm font-bold text-white focus:outline-none focus:border-emerald-500"
            />
          </div>
          <div>
            <label className="block text-xs font-bold text-emerald-400 mb-1">Weight (KG)</label>
            <input
              type="number"
              step="0.050"
              min="0.001"
              value={weightKg}
              onChange={(e) => setWeightKg(e.target.value)}
              className="w-full h-10 px-3 rounded-xl bg-[#0b090a] border border-emerald-500/50 font-mono text-sm font-black text-emerald-300 focus:outline-none"
            />
          </div>
        </div>

        {/* Quick Weight Presets */}
        <div className="flex flex-wrap items-center gap-1.5">
          {['0.250', '0.500', '1.000', '1.500', '2.000', '5.000'].map((preset) => (
            <button
              key={preset}
              type="button"
              onClick={() => setWeightKg(preset)}
              className={`h-8 px-2.5 rounded-lg font-mono text-xs font-bold border cursor-pointer ${
                weightKg === preset
                  ? 'bg-emerald-500/20 border-emerald-500/60 text-emerald-300'
                  : 'bg-[#221f21] border-[#383336] text-[#adb5bd] hover:text-white'
              }`}
            >
              {preset} kg
            </button>
          ))}
        </div>

        {/* Prefix & Copies */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1 border-t border-[#2b272a]">
          <div>
            <label className="block text-xs font-bold text-[#adb5bd] mb-1">EAN-13 Encoding Mode</label>
            <div className="flex items-center gap-1.5">
              {(
                [
                  ['20', '20 · Weight (kg)'],
                  ['22', '22 · Total (BD)'],
                ] as const
              ).map(([code, label]) => (
                <button
                  key={code}
                  type="button"
                  onClick={() => setPrefix(code)}
                  className={`flex-1 h-9 rounded-xl text-xs font-bold border cursor-pointer ${
                    prefix === code
                      ? 'bg-indigo-600/25 border-indigo-500/60 text-indigo-300'
                      : 'bg-[#221f21] border-[#383336] text-[#adb5bd]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="block text-xs font-bold text-[#adb5bd] mb-1">Copies to Print</label>
            <div className="flex items-center gap-2">
              <input
                type="number"
                min="1"
                max="24"
                value={copies}
                onChange={(e) => setCopies(Math.max(1, Math.min(24, parseInt(e.target.value, 10) || 1)))}
                className="w-20 h-9 px-3 rounded-xl bg-[#0b090a] border border-[#383336] font-mono text-xs font-bold text-white"
              />
              <button
                type="button"
                onClick={() => window.print()}
                className="btn-touch flex-1 h-9 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-black flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Printer size={14} />
                <span>Print Scale Tag{copies > 1 ? `s (${copies})` : ''}</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Right Crisp White Scale Sticker Preview */}
      <div className="lg:col-span-6 starter-print-area bg-[#161416] border border-[#383336] rounded-2xl p-4 flex flex-col items-center justify-start gap-4">
        <div className="starter-no-print w-full flex items-center justify-between border-b border-[#2b272a] pb-2">
          <span className="text-xs font-black uppercase tracking-wider text-[#adb5bd]">
            Scale Sticker Preview (EAN-13)
          </span>
          <span className="font-mono text-xs text-emerald-400 font-bold">{encoded.barcode}</span>
        </div>

        <div className="flex flex-wrap items-start justify-center gap-3 w-full">
          {Array.from({ length: copies }).map((_, idx) => (
            <div
              key={idx}
              className="starter-print-card w-[280px] bg-white text-black rounded-xl border border-slate-300 p-3.5 shadow-sm flex flex-col gap-2"
            >
              <div className="flex items-center justify-between border-b border-slate-200 pb-1.5">
                <span className="text-[10px] font-black uppercase tracking-wider text-slate-600 truncate max-w-[170px]">
                  {storeName}
                </span>
                <span className="font-mono text-[10px] font-bold px-1.5 py-0.5 rounded bg-slate-100 text-slate-800">
                  PLU {encoded.numericPlu}
                </span>
              </div>

              <div>
                <div className="text-base font-black text-slate-900 leading-tight">{selectedName}</div>
                {selectedNameAr && (
                  <div className="text-xs font-bold text-slate-600 mt-0.5" dir="rtl">
                    {selectedNameAr}
                  </div>
                )}
              </div>

              <div className="grid grid-cols-3 gap-1 bg-slate-50 border border-slate-200 rounded-lg p-2 text-center">
                <div>
                  <div className="text-[9px] font-bold uppercase text-slate-500">Weight</div>
                  <div className="font-mono text-xs font-black text-slate-900">
                    {numericWeight.toFixed(3)} kg
                  </div>
                </div>
                <div>
                  <div className="text-[9px] font-bold uppercase text-slate-500">Rate/kg</div>
                  <div className="font-mono text-xs font-bold text-slate-700">
                    BD {formatBhd(numericRate)}
                  </div>
                </div>
                <div>
                  <div className="text-[9px] font-bold uppercase text-slate-500">Total</div>
                  <div className="font-mono text-sm font-black text-black">
                    BD {formatBhd(totalAmount)}
                  </div>
                </div>
              </div>

              <div className="flex justify-center pt-1">
                <Barcode
                  value={encoded.barcode}
                  format="EAN13"
                  width={1.55}
                  height={44}
                  fontSize={11}
                  margin={2}
                  background="#ffffff"
                  lineColor="#000000"
                />
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
