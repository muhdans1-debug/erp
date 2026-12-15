import { useState } from 'react';
import { Printer, Scale, ArrowLeft } from 'lucide-react';
import { getActiveStoreName } from '../utils/apiConfig';
import { computeEan13Checksum } from './BarcodeGenerator';

const COMMON_WEIGHED_ITEMS = [
  { plu: '00107', name: 'Loose Red Tomatoes 1kg', pricePerKg: 0.350 },
  { plu: '00110', name: 'Red Onions 1kg', pricePerKg: 0.250 },
  { plu: '00105', name: 'Fresh Cavendish Bananas', pricePerKg: 0.450 },
  { plu: '00112', name: 'Local Cucumber 1kg', pricePerKg: 0.300 },
  { plu: '00201', name: 'Fresh Pakistani Beef Bone-in 1kg', pricePerKg: 2.800 },
  { plu: '00205', name: 'Chilled Mutton Fresh Cuts 1kg', pricePerKg: 3.500 }
];

interface ScaleLabelStudioProps {
  onBackToPos?: () => void;
  storeName?: string;
}

export default function ScaleLabelStudio({ onBackToPos, storeName }: ScaleLabelStudioProps) {
  const [selectedItem, setSelectedItem] = useState(COMMON_WEIGHED_ITEMS[0]);
  const [weightKg, setWeightKg] = useState('1.250');
  const [prefix, setPrefix] = useState<'20' | '21' | '22'>('21');
  const [customStoreName, setCustomStoreName] = useState(() => storeName || getActiveStoreName());
  const [labelFormat, setLabelFormat] = useState<'scale' | 'shelftalker'>('scale');

  const weightFloat = parseFloat(weightKg) || 0;
  const weightGrams = Math.round(weightFloat * 1000);
  const weightPadded = String(Math.max(0, weightGrams)).padStart(5, '0').slice(-5);
  const pluPadded = String(selectedItem.plu).padStart(5, '0').slice(-5);
  const twelveDigits = `${prefix}${pluPadded}${weightPadded}`;
  const checkDigit = computeEan13Checksum(twelveDigits);
  const finalEan13 = `${twelveDigits}${checkDigit}`;
  const calculatedPrice = (weightFloat * selectedItem.pricePerKg).toFixed(3);

  return (
    <div className="min-h-screen bg-slate-50 p-4 sm:p-8 space-y-6 font-sans text-slate-900">
      <div className="print:hidden flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 pb-4 border-b border-slate-200 max-w-6xl mx-auto">
        <div className="flex items-center gap-3">
          {onBackToPos && (
            <button
              type="button"
              onClick={onBackToPos}
              className="flex items-center gap-1.5 px-3.5 py-2 bg-slate-900 hover:bg-slate-800 text-white font-bold rounded-xl text-xs transition cursor-pointer shrink-0"
            >
              <ArrowLeft size={15} />
              <span>Back to POS</span>
            </button>
          )}
          <div>
            <h2 className="text-xl sm:text-2xl font-black text-slate-900 tracking-tight flex items-center gap-2">
              <Scale className="w-6 h-6 text-indigo-600" />
              <span>Scale &amp; Shelf Label Studio</span>
            </h2>
            <p className="text-xs sm:text-sm text-slate-500 mt-0.5">
              Produce EAN-13 weight-embedded scale barcodes (20/21/22 + PLU + grams) and shelf talkers
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => window.print()}
          className="flex items-center gap-2 px-5 py-2.5 bg-indigo-600 hover:bg-indigo-500 text-white font-bold rounded-xl text-xs transition shadow-md active:scale-95 cursor-pointer"
        >
          <Printer className="w-4 h-4" />
          <span>Print Sticky Labels</span>
        </button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 max-w-6xl mx-auto">
        <div className="print:hidden bg-white rounded-3xl shadow-sm border border-slate-200 p-6 space-y-5">
          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-slate-500 mb-2">
              Select Weighed Item
            </label>
            <div className="space-y-2">
              {COMMON_WEIGHED_ITEMS.map((item) => (
                <button
                  type="button"
                  key={item.plu}
                  onClick={() => setSelectedItem(item)}
                  className={`w-full text-left p-3 rounded-xl border text-xs font-semibold transition cursor-pointer flex items-center justify-between ${
                    selectedItem.plu === item.plu
                      ? 'bg-indigo-50 border-indigo-500 text-indigo-900 ring-1 ring-indigo-500'
                      : 'bg-slate-50 hover:bg-slate-100 border-slate-200 text-slate-700'
                  }`}
                >
                  <div>
                    <p className="font-bold">{item.name}</p>
                    <p className="text-[11px] text-slate-500 font-mono">PLU: {item.plu}</p>
                  </div>
                  <span className="font-mono font-bold text-slate-900">
                    BD {item.pricePerKg.toFixed(3)}/kg
                  </span>
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-slate-500 mb-1.5">
                Weight (kg)
              </label>
              <input
                type="number"
                step="0.005"
                min="0.050"
                value={weightKg}
                onChange={(e) => setWeightKg(e.target.value)}
                className="w-full text-base font-mono font-bold py-2 px-3 bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
            </div>
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-slate-500 mb-1.5">
                Scale Prefix
              </label>
              <select
                value={prefix}
                onChange={(e) => setPrefix(e.target.value as '20' | '21' | '22')}
                className="w-full text-sm font-mono font-bold py-2.5 px-3 bg-slate-50 border border-slate-200 rounded-xl"
              >
                <option value="21">21 (Weight)</option>
                <option value="22">22 (Scale Wt)</option>
                <option value="20">20 (Price)</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => setLabelFormat('scale')}
              className={`py-2 px-3 rounded-xl text-xs font-bold border transition cursor-pointer ${
                labelFormat === 'scale'
                  ? 'bg-indigo-600 text-white border-indigo-600'
                  : 'bg-slate-50 hover:bg-slate-100 text-slate-700 border-slate-200'
              }`}
            >
              Scale Barcode
            </button>
            <button
              type="button"
              onClick={() => setLabelFormat('shelftalker')}
              className={`py-2 px-3 rounded-xl text-xs font-bold border transition cursor-pointer ${
                labelFormat === 'shelftalker'
                  ? 'bg-indigo-600 text-white border-indigo-600'
                  : 'bg-slate-50 hover:bg-slate-100 text-slate-700 border-slate-200'
              }`}
            >
              Shelf Talker
            </button>
          </div>

          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-slate-500 mb-1.5">
              Store Header Brand
            </label>
            <input
              type="text"
              value={customStoreName}
              onChange={(e) => setCustomStoreName(e.target.value)}
              className="w-full text-xs font-medium py-2.5 px-3 bg-slate-50 border border-slate-200 rounded-xl"
            />
          </div>
        </div>

        <div className="lg:col-span-2 bg-slate-900 rounded-3xl p-8 shadow-xl flex flex-col items-center justify-center text-center">
          <div className="print:hidden text-xs font-mono text-indigo-400 font-bold uppercase tracking-wider mb-4">
            Live Label Preview ({labelFormat === 'scale' ? '58mm Scale Sticker' : 'Shelf Price Talker'})
          </div>
          <div className="w-80 bg-white text-slate-900 p-5 rounded-2xl shadow-2xl border border-slate-100 flex flex-col items-center text-center">
            <p className="text-xs font-black tracking-tight uppercase text-slate-800">{customStoreName}</p>
            <p className="text-[10px] text-slate-500 mb-2">Fresh Department</p>
            <div className="w-full border-t border-dashed border-slate-300 my-2" />
            <h4 className="text-sm font-black text-slate-900">{selectedItem.name}</h4>
            <div className="flex items-center justify-between w-full px-2 mt-1 text-xs text-slate-600 font-medium">
              <span>Unit: BD {selectedItem.pricePerKg.toFixed(3)}/kg</span>
              <span className="font-bold text-slate-900 font-mono">Net: {weightFloat.toFixed(3)} kg</span>
            </div>
            <div className="my-3 py-2 px-4 bg-slate-50 rounded-xl border border-slate-200 w-full flex items-center justify-between">
              <span className="text-xs font-bold uppercase text-slate-500">Total Price:</span>
              <span className="text-xl font-black font-mono text-emerald-600">BD {calculatedPrice}</span>
            </div>
            <div className="w-full flex flex-col items-center my-2">
              <div className="w-64 h-16 bg-slate-900 flex items-center justify-center rounded">
                <span className="text-[10px] font-mono tracking-[0.25em] text-white">
                  |||||||||||||||||||||||||||||||||||||||||
                </span>
              </div>
              <span className="font-mono text-xs font-bold tracking-widest text-slate-800 mt-1">
                {finalEan13}
              </span>
            </div>
            <div className="w-full border-t border-dashed border-slate-300 my-2" />
            <p className="text-[9px] text-slate-400 font-mono">
              Packed: {new Date().toLocaleDateString('en-GB')} | PLU: {selectedItem.plu}
            </p>
          </div>
          <p className="print:hidden text-xs text-slate-400 mt-6 max-w-sm">
            POS Scanner parses prefixes <strong>20</strong>, <strong>21</strong>, and <strong>22</strong> directly for weighed checkout.
          </p>
        </div>
      </div>
    </div>
  );
}
