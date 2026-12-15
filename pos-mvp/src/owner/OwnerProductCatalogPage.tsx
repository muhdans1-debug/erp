import React, { useState, useEffect, useCallback, useMemo, useRef, lazy, Suspense } from 'react';
import {
  Plus,
  Upload,
  Download,
  Printer,
  Barcode,
  AlertTriangle,
  CheckCircle2,
  X,
  Trash2,
  Minus,
  FileSpreadsheet,
} from 'lucide-react';
import OwnerPageShell from './OwnerPageShell';
import {
  ownerFetchJson,
  formatBhd,
  calcMarginPct,
  downloadCsvFile,
  type OwnerApiSourceLabel,
} from './ownerApiClient';
import { printF100ShelfTag } from '../utils/printer';

const AddProductModal = lazy(() => import('../components/AddProductModal'));

interface CatalogSku {
  id: string;
  name: string;
  name_ar?: string;
  barcode: string;
  plu_code: string;
  category: string;
  sellingPrice: number;
  purchasePrice: number;
  unitCost: number;
  stockQuantity: number;
  minThreshold: number;
  maxThreshold: number;
  vatRate: number;
  is_weighed_item: boolean;
}

type RiskFilter = 'ALL' | 'NEGATIVE' | 'LOW_MARGIN' | 'LOW_STOCK' | 'VAT_10';

interface OwnerProductCatalogPageProps {
  apiBase?: string;
  storeName?: string;
  terminalLabel?: string;
  isShiftActive?: boolean;
  onBack: () => void;
  onLock?: () => void;
}

function normalizeSku(raw: any): CatalogSku {
  const sell = Number(raw?.sellingPrice ?? raw?.price ?? 0);
  const cost = Number(raw?.purchasePrice ?? raw?.unitCost ?? raw?.costPrice ?? 0);
  return {
    id: String(raw?.id ?? ''),
    name: String(raw?.name ?? 'Unnamed Product'),
    name_ar: raw?.name_ar ? String(raw.name_ar) : '',
    barcode: String(raw?.barcode ?? raw?.id ?? ''),
    plu_code: raw?.plu_code ? String(raw.plu_code) : '',
    category: String(raw?.category ?? 'GROCERY').toUpperCase(),
    sellingPrice: Number.isFinite(sell) ? sell : 0,
    purchasePrice: Number.isFinite(cost) ? cost : 0,
    unitCost: Number.isFinite(Number(raw?.unitCost)) ? Number(raw.unitCost) : (Number.isFinite(cost) ? cost : 0),
    stockQuantity: Number(raw?.stockQuantity ?? 0) || 0,
    minThreshold: Number(raw?.minThreshold ?? 10) || 10,
    maxThreshold: Number(raw?.maxThreshold ?? 50) || 50,
    vatRate: raw?.vatRate !== undefined && raw?.vatRate !== null ? Number(raw.vatRate) : 10,
    is_weighed_item: Boolean(raw?.is_weighed_item === 1 || raw?.is_weighed_item === true || raw?.isScaleItem === true),
  };
}

export default function OwnerProductCatalogPage({
  apiBase,
  storeName = 'Layali Supermarket',
  terminalLabel,
  isShiftActive,
  onBack,
  onLock,
}: OwnerProductCatalogPageProps) {
  const [products, setProducts] = useState<CatalogSku[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sourceLabel, setSourceLabel] = useState<OwnerApiSourceLabel>('LAN Master');
  const [activeBaseUrl, setActiveBaseUrl] = useState(apiBase || '');

  const [search, setSearch] = useState('');
  const [riskFilter, setRiskFilter] = useState<RiskFilter>('ALL');
  const [categoryFilter, setCategoryFilter] = useState('ALL');
  const [selectedId, setSelectedId] = useState<string | null>(null);

  // Quick Touch Editor Draft State
  const [draftName, setDraftName] = useState('');
  const [draftNameAr, setDraftNameAr] = useState('');
  const [draftCost, setDraftCost] = useState('0.000');
  const [draftSell, setDraftSell] = useState('0.000');
  const [draftVat, setDraftVat] = useState<number>(10);
  const [draftStock, setDraftStock] = useState<number>(0);
  const [saving, setSaving] = useState(false);

  // Secondary Modals / Drawers
  const [showAddModal, setShowAddModal] = useState(false);
  const [showCsvPanel, setShowCsvPanel] = useState(false);
  const [csvText, setCsvText] = useState('barcode,name,price,cost,stock,vatRate,category\n');
  const [importingCsv, setImportingCsv] = useState(false);
  const [importSummary, setImportSummary] = useState<{ inserted: number; updated: number; errors: number } | null>(null);
  const [toastMsg, setToastMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const showToast = (type: 'ok' | 'err', text: string) => {
    setToastMsg({ type, text });
    setTimeout(() => setToastMsg(null), 3500);
  };

  const loadCatalog = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      let res;
      try {
        res = await ownerFetchJson<any>('/api/products', { apiBase });
      } catch {
        res = await ownerFetchJson<any>('/products', { apiBase });
      }
      setSourceLabel(res.sourceLabel);
      setActiveBaseUrl(res.baseUrl);
      const rawList = Array.isArray(res.data)
        ? res.data
        : Array.isArray(res.data?.products)
          ? res.data.products
          : Array.isArray(res.data?.data)
            ? res.data.data
            : [];
      const mapped = rawList.map(normalizeSku);
      setProducts(mapped);
      if (mapped.length > 0 && !selectedId) {
        selectSkuForEdit(mapped[0]);
      }
    } catch (err: any) {
      setSourceLabel('Offline');
      setError(err?.message || 'Failed to load product catalog.');
    } finally {
      setLoading(false);
    }
  }, [apiBase, selectedId]);

  useEffect(() => {
    void loadCatalog();
  }, [loadCatalog]);

  const selectSkuForEdit = (sku: CatalogSku) => {
    setSelectedId(sku.id);
    setDraftName(sku.name);
    setDraftNameAr(sku.name_ar || '');
    setDraftCost(sku.purchasePrice.toFixed(3));
    setDraftSell(sku.sellingPrice.toFixed(3));
    setDraftVat(sku.vatRate > 0 ? 10 : 0);
    setDraftStock(sku.stockQuantity);
  };

  const selectedSku = useMemo(
    () => products.find((p) => p.id === selectedId) || null,
    [products, selectedId]
  );

  // Barcode scanner auto-jump on Enter or exact barcode match
  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return;
    const q = search.trim().toLowerCase();
    if (!q) return;
    const exactMatch = products.find(
      (p) =>
        p.barcode.toLowerCase() === q ||
        p.id.toLowerCase() === q ||
        (p.plu_code && p.plu_code.toLowerCase() === q)
    );
    if (exactMatch) {
      selectSkuForEdit(exactMatch);
      showToast('ok', `Loaded "${exactMatch.name}" into Touch Editor.`);
    }
  };

  const counts = useMemo(() => {
    let negative = 0;
    let lowMargin = 0;
    let lowStock = 0;
    let vat10 = 0;
    for (const p of products) {
      const m = calcMarginPct(p.sellingPrice, p.purchasePrice);
      if (m < 0) negative++;
      if (m >= 0 && m < 10) lowMargin++;
      if (p.stockQuantity <= p.minThreshold) lowStock++;
      if (p.vatRate > 0) vat10++;
    }
    return { all: products.length, negative, lowMargin, lowStock, vat10 };
  }, [products]);

  const categories = useMemo(() => {
    const set = new Set<string>(['ALL']);
    for (const p of products) {
      if (p.category) set.add(p.category);
    }
    return Array.from(set).slice(0, 14);
  }, [products]);

  const filteredProducts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return products.filter((p) => {
      const margin = calcMarginPct(p.sellingPrice, p.purchasePrice);
      if (riskFilter === 'NEGATIVE' && margin >= 0) return false;
      if (riskFilter === 'LOW_MARGIN' && !(margin >= 0 && margin < 10)) return false;
      if (riskFilter === 'LOW_STOCK' && p.stockQuantity > p.minThreshold) return false;
      if (riskFilter === 'VAT_10' && p.vatRate <= 0) return false;
      if (categoryFilter !== 'ALL' && p.category !== categoryFilter) return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        (p.name_ar && p.name_ar.toLowerCase().includes(q)) ||
        p.barcode.toLowerCase().includes(q) ||
        p.plu_code.toLowerCase().includes(q) ||
        p.id.toLowerCase().includes(q)
      );
    });
  }, [products, riskFilter, categoryFilter, search]);

  const nudgeDraftField = (field: 'cost' | 'sell', delta: number) => {
    if (field === 'cost') {
      const next = Math.max(0, (parseFloat(draftCost) || 0) + delta);
      setDraftCost(next.toFixed(3));
    } else {
      const next = Math.max(0.01, (parseFloat(draftSell) || 0) + delta);
      setDraftSell(next.toFixed(3));
    }
  };

  const applyMarginPreset = (marginPct: number) => {
    const cost = parseFloat(draftCost) || 0;
    if (cost <= 0) return;
    const rawSell = cost / (1 - marginPct / 100);
    const rounded = Math.round(rawSell * 100) / 100;
    setDraftSell(rounded.toFixed(3));
  };

  const handleSaveSelected = async () => {
    if (!selectedSku || saving) return;
    const sell = parseFloat(draftSell);
    const cost = parseFloat(draftCost);
    if (!draftName.trim() || !Number.isFinite(sell) || sell < 0 || !Number.isFinite(cost) || cost < 0) {
      showToast('err', 'Enter valid product name, cost, and selling price.');
      return;
    }

    setSaving(true);
    try {
      await ownerFetchJson(`/api/products/${encodeURIComponent(selectedSku.id)}`, {
        apiBase,
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: draftName.trim(),
          name_ar: draftNameAr.trim() || null,
          sellingPrice: sell,
          price: sell,
          purchasePrice: cost,
          unitCost: cost,
          vatRate: draftVat,
          stockQuantity: Math.max(0, draftStock),
        }),
      });
      setProducts((prev) =>
        prev.map((p) =>
          p.id === selectedSku.id
            ? {
                ...p,
                name: draftName.trim(),
                name_ar: draftNameAr.trim(),
                sellingPrice: sell,
                purchasePrice: cost,
                unitCost: cost,
                vatRate: draftVat,
                stockQuantity: Math.max(0, draftStock),
              }
            : p
        )
      );
      showToast('ok', `Saved & synced "${draftName.trim()}" to POS!`);
    } catch (err: any) {
      showToast('err', err?.message || 'Failed to save SKU updates.');
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteSelected = async () => {
    if (!selectedSku || saving) return;
    if (!window.confirm(`Delete "${selectedSku.name}" from catalog?`)) return;
    setSaving(true);
    try {
      await ownerFetchJson(`/api/products/${encodeURIComponent(selectedSku.id)}`, {
        apiBase,
        method: 'DELETE',
      });
      const remaining = products.filter((p) => p.id !== selectedSku.id);
      setProducts(remaining);
      if (remaining.length > 0) selectSkuForEdit(remaining[0]);
      else setSelectedId(null);
      showToast('ok', `Deleted "${selectedSku.name}".`);
    } catch (err: any) {
      showToast('err', err?.message || 'Failed to delete SKU.');
    } finally {
      setSaving(false);
    }
  };

  const handlePrintShelfTag = async () => {
    if (!selectedSku) return;
    const ok = await printF100ShelfTag({
      name: draftName || selectedSku.name,
      price: parseFloat(draftSell) || selectedSku.sellingPrice,
      barcode: selectedSku.barcode || selectedSku.id,
      category: selectedSku.category,
      vatRate: draftVat,
      isScaleItem: selectedSku.is_weighed_item,
    });
    showToast(ok ? 'ok' : 'err', ok ? 'Sent shelf tag to thermal printer.' : 'Shelf tag printer unavailable.');
  };

  const handleExportCatalogCsv = () => {
    const safeStore = storeName.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    downloadCsvFile(
      `${safeStore}-catalog-export.csv`,
      ['ID', 'Barcode', 'PLU', 'Name', 'Arabic Name', 'Category', 'Cost (BD)', 'Sell (BD)', 'VAT %', 'Stock'],
      filteredProducts.map((p) => [
        p.id,
        p.barcode,
        p.plu_code,
        p.name,
        p.name_ar || '',
        p.category,
        formatBhd(p.purchasePrice),
        formatBhd(p.sellingPrice),
        p.vatRate,
        p.stockQuantity,
      ])
    );
    showToast('ok', `Exported ${filteredProducts.length} catalog SKUs to CSV.`);
  };

  const handleCsvFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') setCsvText(reader.result);
    };
    reader.readAsText(file);
  };

  const handleImportCsv = async () => {
    if (!csvText.trim() || importingCsv) return;
    setImportingCsv(true);
    setImportSummary(null);
    try {
      const res = await ownerFetchJson<any>('/api/products/import-csv', {
        apiBase,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ csv: csvText, filename: 'owner-catalog-import.csv', createdBy: 'Owner' }),
      });
      setImportSummary({
        inserted: Number(res.data?.insertedRows || 0),
        updated: Number(res.data?.updatedRows || 0),
        errors: Number(res.data?.errorRows || 0),
      });
      await loadCatalog();
      showToast('ok', 'CSV import finished.');
    } catch (err: any) {
      showToast('err', err?.message || 'CSV import failed.');
    } finally {
      setImportingCsv(false);
    }
  };

  const draftMarginPct = calcMarginPct(parseFloat(draftSell) || 0, parseFloat(draftCost) || 0);

  return (
    <OwnerPageShell
      title="Product Catalog"
      subtitle="Product Catalog (Touch Commander)"
      storeName={storeName}
      terminalLabel={terminalLabel}
      isShiftActive={isShiftActive}
      sourceLabel={sourceLabel}
      loading={loading}
      onRefresh={loadCatalog}
      onBack={onBack}
      onLock={onLock}
      headerActions={
        <>
          <button
            type="button"
            onClick={() => setShowAddModal(true)}
            className="btn-touch h-11 px-3.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-black flex items-center gap-1.5 cursor-pointer"
          >
            <Plus size={15} />
            <span>Add Product</span>
          </button>
          <button
            type="button"
            onClick={() => setShowCsvPanel((v) => !v)}
            className={`btn-touch h-11 px-3.5 rounded-xl border text-xs font-bold flex items-center gap-1.5 cursor-pointer ${
              showCsvPanel
                ? 'bg-teal-500/20 border-teal-500/50 text-teal-300'
                : 'bg-[#221f21] border-[#383336] text-[#f8f9fa]'
            }`}
          >
            <FileSpreadsheet size={15} />
            <span className="hidden sm:inline">CSV Import/Export</span>
          </button>
        </>
      }
      subheader={
        <div className="max-w-7xl mx-auto space-y-2.5">
          <div className="relative">
            <Barcode size={17} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-teal-400" />
            <input
              ref={searchInputRef}
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={handleSearchKeyDown}
              placeholder="Scan barcode or search SKU, name, Arabic, PLU... (Press Enter after scan to open editor)"
              className="w-full h-12 pl-11 pr-20 rounded-xl bg-[#0b090a] border border-[#383336] text-xs sm:text-sm text-[#f8f9fa] placeholder-[#6c757d] focus:outline-none focus:border-teal-400"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch('')}
                className="btn-touch absolute right-2 top-1/2 -translate-y-1/2 h-8 px-2.5 rounded-lg bg-[#221f21] text-xs font-bold text-[#adb5bd] cursor-pointer"
              >
                Clear
              </button>
            )}
          </div>

          <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-hide">
            {(
              [
                { id: 'ALL', label: `All SKUs (${counts.all})`, tone: 'teal' },
                { id: 'NEGATIVE', label: `Negative Margin (${counts.negative})`, tone: 'rose' },
                { id: 'LOW_MARGIN', label: `Low Margin <10% (${counts.lowMargin})`, tone: 'amber' },
                { id: 'LOW_STOCK', label: `Low Stock (${counts.lowStock})`, tone: 'neutral' },
                { id: 'VAT_10', label: `VAT 10% (${counts.vat10})`, tone: 'neutral' },
              ] as const
            ).map((chip) => {
              const active = riskFilter === chip.id;
              const toneClass = active
                ? chip.tone === 'rose'
                  ? 'bg-rose-500/25 border-rose-500 text-rose-200'
                  : chip.tone === 'amber'
                    ? 'bg-amber-500/25 border-amber-500 text-amber-200'
                    : 'bg-teal-500/20 border-teal-400 text-teal-200'
                : 'bg-[#221f21] border-[#383336] text-[#adb5bd] hover:text-white';
              return (
                <button
                  key={chip.id}
                  type="button"
                  onClick={() => setRiskFilter(chip.id)}
                  className={`btn-touch shrink-0 h-10 px-3.5 rounded-full text-xs font-extrabold border cursor-pointer ${toneClass}`}
                >
                  {chip.label}
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-hide">
            {categories.map((cat) => (
              <button
                key={cat}
                type="button"
                onClick={() => setCategoryFilter(cat)}
                className={`btn-touch shrink-0 h-9 px-3 rounded-full text-[11px] font-bold border cursor-pointer ${
                  categoryFilter === cat
                    ? 'bg-teal-600/25 border-teal-500/60 text-teal-300'
                    : 'bg-[#0b090a] border-[#2b272a] text-[#adb5bd] hover:text-white'
                }`}
              >
                {cat === 'ALL' ? 'All Categories' : cat}
              </button>
            ))}
          </div>
        </div>
      }
    >
      {toastMsg && (
        <div
          className={`rounded-xl px-4 py-3 text-xs font-bold border flex items-center justify-between ${
            toastMsg.type === 'ok'
              ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
              : 'bg-rose-500/15 border-rose-500/40 text-rose-300'
          }`}
        >
          <span>{toastMsg.text}</span>
          <button type="button" onClick={() => setToastMsg(null)} className="cursor-pointer">
            <X size={15} />
          </button>
        </div>
      )}

      {error && (
        <div className="bg-rose-500/15 border border-rose-500/40 rounded-2xl p-4 flex items-center justify-between gap-3 text-rose-200 text-xs font-bold">
          <div className="flex items-center gap-2">
            <AlertTriangle size={18} className="text-rose-400 shrink-0" />
            <span>{error}</span>
          </div>
          <button
            type="button"
            onClick={loadCatalog}
            className="btn-touch h-10 px-4 rounded-xl bg-rose-600 text-white font-black cursor-pointer shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {/* Collapsible CSV Import / Export Drawer */}
      {showCsvPanel && (
        <div className="bg-[#161416] border border-teal-500/40 rounded-2xl p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-black text-[#f8f9fa]">Batch CSV Import &amp; Catalog Export</h3>
              <p className="text-[11px] text-[#adb5bd]">
                Columns: barcode, name, price, cost, stock, vatRate, category
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleExportCatalogCsv}
                className="btn-touch h-10 px-3.5 rounded-xl bg-[#221f21] border border-[#383336] text-xs font-bold text-[#f8f9fa] flex items-center gap-1.5 cursor-pointer"
              >
                <Download size={14} />
                <span>Export {filteredProducts.length} SKUs</span>
              </button>
              <label className="btn-touch h-10 px-3.5 rounded-xl bg-[#221f21] border border-[#383336] text-xs font-bold text-teal-300 flex items-center gap-1.5 cursor-pointer">
                <Upload size={14} />
                <span>Load CSV File</span>
                <input type="file" accept=".csv,text/csv" onChange={handleCsvFileUpload} className="hidden" />
              </label>
            </div>
          </div>

          <textarea
            rows={4}
            value={csvText}
            onChange={(e) => setCsvText(e.target.value)}
            className="w-full p-3 rounded-xl bg-[#0b090a] border border-[#383336] text-xs font-mono text-[#f8f9fa] focus:outline-none focus:border-teal-400"
          />

          <div className="flex flex-wrap items-center justify-between gap-2">
            {importSummary ? (
              <span className="text-xs font-mono text-emerald-300">
                Inserted: {importSummary.inserted} &bull; Updated: {importSummary.updated} &bull; Errors: {importSummary.errors}
              </span>
            ) : (
              <span className="text-[11px] text-[#adb5bd]">Ready for CSV import</span>
            )}
            <button
              type="button"
              onClick={() => void handleImportCsv()}
              disabled={importingCsv}
              className="btn-touch h-11 px-4 rounded-xl bg-teal-600 hover:bg-teal-500 text-white text-xs font-black cursor-pointer disabled:opacity-50"
            >
              {importingCsv ? 'Importing...' : 'Run CSV Import'}
            </button>
          </div>
        </div>
      )}

      {/* Master-Detail Touch Workspace */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        {/* Left 7 Cols: Readable Touch SKU Cards */}
        <div className="lg:col-span-7 space-y-2.5">
          {loading && products.length === 0 ? (
            <div className="bg-[#161416] border border-[#2b272a] rounded-2xl p-8 text-center text-sm text-[#adb5bd]">
              Loading POS product catalog...
            </div>
          ) : filteredProducts.length === 0 ? (
            <div className="bg-[#161416] border border-[#2b272a] rounded-2xl p-8 text-center text-sm text-[#adb5bd]">
              No matching SKUs found.
            </div>
          ) : (
            filteredProducts.slice(0, 120).map((p) => {
              const margin = calcMarginPct(p.sellingPrice, p.purchasePrice);
              const isSelected = p.id === selectedId;
              const isNeg = margin < 0;
              const isLow = margin >= 0 && margin < 10;

              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => selectSkuForEdit(p)}
                  className={`btn-touch w-full text-left bg-[#161416] border rounded-2xl p-3.5 sm:p-4 flex items-center justify-between gap-3 cursor-pointer transition-colors ${
                    isSelected
                      ? 'border-teal-400 bg-[#182224]'
                      : isNeg
                        ? 'border-[#2b272a] border-l-4 border-l-rose-500 hover:border-[#383336]'
                        : 'border-[#2b272a] hover:border-[#383336]'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="text-sm sm:text-base font-black text-[#f8f9fa] truncate">{p.name}</div>
                    {p.name_ar && (
                      <div className="text-xs text-[#adb5bd] truncate mt-0.5">{p.name_ar}</div>
                    )}
                    <div className="mt-1 flex items-center gap-2 text-[11px] font-mono text-[#6c757d]">
                      <span>#{p.barcode || p.id}</span>
                      {p.plu_code && (
                        <span className="px-1.5 py-0.5 rounded bg-blue-500/15 text-blue-300 font-bold">
                          PLU {p.plu_code}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="text-right shrink-0 space-y-1">
                    <div className="flex items-center justify-end gap-2">
                      <span className="text-xs font-mono text-[#adb5bd]">
                        Cost: BD {formatBhd(p.purchasePrice)} &rarr;
                      </span>
                      <span className="text-sm sm:text-base font-mono font-black text-[#f8f9fa]">
                        BD {formatBhd(p.sellingPrice)}
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-black font-mono ${
                          isNeg
                            ? 'bg-rose-600 text-white'
                            : isLow
                              ? 'bg-amber-500 text-[#0b090a]'
                              : 'bg-emerald-500/20 border border-emerald-500/40 text-emerald-300'
                        }`}
                      >
                        {isNeg ? `${margin.toFixed(1)}% LOSS` : `${margin.toFixed(1)}%`}
                      </span>
                    </div>
                    <div className="text-[11px] font-mono text-[#adb5bd]">
                      VAT {p.vatRate > 0 ? `${p.vatRate}%` : '0%'} &bull; Stock: {p.stockQuantity}
                    </div>
                  </div>
                </button>
              );
            })
          )}
          {filteredProducts.length > 120 && (
            <div className="text-center text-xs text-[#adb5bd] py-2">
              Showing first 120 of {filteredProducts.length} matches — narrow search or scan barcode to jump directly.
            </div>
          )}
        </div>

        {/* Right 5 Cols: Quick Touch SKU Editor */}
        <div className="lg:col-span-5 lg:sticky lg:top-2 bg-[#161416] border border-teal-500/45 rounded-2xl p-4 sm:p-5 space-y-4">
          {!selectedSku ? (
            <div className="py-12 text-center text-sm text-[#adb5bd]">
              Tap any SKU card or scan a barcode to edit price, VAT &amp; stock.
            </div>
          ) : (
            <>
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[11px] font-black uppercase tracking-wider text-teal-400">
                    Quick Touch SKU Editor
                  </div>
                  <h2 className="text-base sm:text-lg font-black text-[#f8f9fa] truncate mt-0.5">
                    {draftName || selectedSku.name}
                  </h2>
                  <div className="text-[11px] font-mono text-[#adb5bd]">
                    Barcode: {selectedSku.barcode || selectedSku.id}
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => void handlePrintShelfTag()}
                    className="btn-touch h-11 px-3 rounded-xl bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] text-xs font-bold text-[#f8f9fa] flex items-center gap-1.5 cursor-pointer"
                  >
                    <Printer size={15} />
                    <span>Shelf Tag</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDeleteSelected()}
                    disabled={saving}
                    className="btn-touch w-11 h-11 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/35 text-rose-300 flex items-center justify-center cursor-pointer"
                    title="Delete SKU"
                  >
                    <Trash2 size={15} />
                  </button>
                </div>
              </div>

              {/* Editable Names */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div>
                  <label className="text-[11px] font-bold text-[#adb5bd] block mb-1">English Name</label>
                  <input
                    type="text"
                    value={draftName}
                    onChange={(e) => setDraftName(e.target.value)}
                    className="w-full h-11 px-3 rounded-xl bg-[#0b090a] border border-[#383336] text-xs font-bold text-[#f8f9fa] focus:outline-none focus:border-teal-400"
                  />
                </div>
                <div>
                  <label className="text-[11px] font-bold text-[#adb5bd] block mb-1">Arabic Name</label>
                  <input
                    type="text"
                    value={draftNameAr}
                    onChange={(e) => setDraftNameAr(e.target.value)}
                    placeholder="Optional"
                    className="w-full h-11 px-3 rounded-xl bg-[#0b090a] border border-[#383336] text-xs font-bold text-[#f8f9fa] focus:outline-none focus:border-teal-400"
                  />
                </div>
              </div>

              {/* Cost & Selling Price Touch Steppers */}
              <div className="grid grid-cols-2 gap-3">
                <div className="bg-[#0b090a] border border-[#2b272a] rounded-xl p-3">
                  <div className="text-[11px] font-bold text-[#adb5bd]">Cost Price (BD)</div>
                  <div className="mt-2 flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => nudgeDraftField('cost', -0.05)}
                      className="btn-touch w-10 h-11 rounded-lg bg-[#221f21] border border-[#383336] text-white flex items-center justify-center cursor-pointer shrink-0"
                    >
                      <Minus size={15} />
                    </button>
                    <input
                      type="number"
                      step="0.001"
                      min="0"
                      value={draftCost}
                      onChange={(e) => setDraftCost(e.target.value)}
                      className="w-full h-11 text-center bg-transparent font-mono font-black text-base text-[#f8f9fa] focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => nudgeDraftField('cost', +0.05)}
                      className="btn-touch w-10 h-11 rounded-lg bg-[#221f21] border border-[#383336] text-white flex items-center justify-center cursor-pointer shrink-0"
                    >
                      <Plus size={15} />
                    </button>
                  </div>
                </div>

                <div className="bg-[#0b090a] border border-[#2b272a] rounded-xl p-3">
                  <div className="flex items-center justify-between text-[11px] font-bold text-[#adb5bd]">
                    <span>Selling Price</span>
                    <span
                      className={`font-mono font-black ${
                        draftMarginPct < 0
                          ? 'text-rose-400'
                          : draftMarginPct < 10
                            ? 'text-amber-300'
                            : 'text-emerald-400'
                      }`}
                    >
                      {draftMarginPct.toFixed(1)}%
                    </span>
                  </div>
                  <div className="mt-2 flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => nudgeDraftField('sell', -0.05)}
                      className="btn-touch w-10 h-11 rounded-lg bg-[#221f21] border border-[#383336] text-white flex items-center justify-center cursor-pointer shrink-0"
                    >
                      <Minus size={15} />
                    </button>
                    <input
                      type="number"
                      step="0.001"
                      min="0"
                      value={draftSell}
                      onChange={(e) => setDraftSell(e.target.value)}
                      className="w-full h-11 text-center bg-transparent font-mono font-black text-base text-emerald-400 focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => nudgeDraftField('sell', +0.05)}
                      className="btn-touch w-10 h-11 rounded-lg bg-[#221f21] border border-[#383336] text-white flex items-center justify-center cursor-pointer shrink-0"
                    >
                      <Plus size={15} />
                    </button>
                  </div>
                </div>
              </div>

              {/* Selling Nudge & Margin Presets */}
              <div className="grid grid-cols-3 gap-2">
                {[-0.05, 0.05, 0.1].map((delta) => (
                  <button
                    key={delta}
                    type="button"
                    onClick={() => nudgeDraftField('sell', delta)}
                    className="btn-touch h-11 rounded-xl bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] font-mono text-xs font-black text-[#f8f9fa] cursor-pointer"
                  >
                    {delta > 0 ? `+${delta.toFixed(3)}` : delta.toFixed(3)}
                  </button>
                ))}
                {[15, 20, 25].map((pct) => (
                  <button
                    key={pct}
                    type="button"
                    onClick={() => applyMarginPreset(pct)}
                    className="btn-touch h-11 rounded-xl bg-[#0b090a] hover:bg-[#221f21] border border-[#383336] text-xs font-black text-teal-300 cursor-pointer"
                  >
                    +{pct}% Margin
                  </button>
                ))}
              </div>

              {/* VAT 10% / 0% Toggle */}
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setDraftVat(10)}
                  className={`btn-touch h-12 rounded-xl text-xs font-black border cursor-pointer ${
                    draftVat > 0
                      ? 'bg-emerald-600 border-emerald-500 text-white'
                      : 'bg-[#221f21] border-[#383336] text-[#adb5bd]'
                  }`}
                >
                  VAT 10% Taxable
                </button>
                <button
                  type="button"
                  onClick={() => setDraftVat(0)}
                  className={`btn-touch h-12 rounded-xl text-xs font-black border cursor-pointer ${
                    draftVat === 0
                      ? 'bg-emerald-600 border-emerald-500 text-white'
                      : 'bg-[#221f21] border-[#383336] text-[#adb5bd]'
                  }`}
                >
                  0% Exempt
                </button>
              </div>

              {/* Stock Stepper */}
              <div className="bg-[#0b090a] border border-[#2b272a] rounded-xl p-3 flex items-center justify-between">
                <span className="text-xs font-bold text-[#adb5bd]">Stock Quantity</span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setDraftStock((s) => Math.max(0, s - 1))}
                    className="btn-touch w-11 h-11 rounded-xl bg-[#221f21] border border-[#383336] text-white flex items-center justify-center cursor-pointer"
                  >
                    <Minus size={16} />
                  </button>
                  <input
                    type="number"
                    value={draftStock}
                    onChange={(e) => setDraftStock(Math.max(0, parseInt(e.target.value, 10) || 0))}
                    className="w-16 h-11 text-center bg-transparent font-mono font-black text-lg text-[#f8f9fa] focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => setDraftStock((s) => s + 1)}
                    className="btn-touch w-11 h-11 rounded-xl bg-[#221f21] border border-[#383336] text-white flex items-center justify-center cursor-pointer"
                  >
                    <Plus size={16} />
                  </button>
                </div>
              </div>

              {/* Save & Sync Button */}
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSaveSelected()}
                className="btn-touch w-full h-12 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-black flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
              >
                <CheckCircle2 size={17} />
                <span>{saving ? 'Saving...' : 'Save & Sync to Counter POS'}</span>
              </button>
            </>
          )}
        </div>
      </div>

      {showAddModal && (
        <Suspense fallback={null}>
          <AddProductModal
            apiBase={activeBaseUrl || apiBase}
            catalog={products}
            onClose={() => setShowAddModal(false)}
            onSuccess={() => {
              setShowAddModal(false);
              void loadCatalog();
              showToast('ok', 'New product added to POS catalog.');
            }}
          />
        </Suspense>
      )}
    </OwnerPageShell>
  );
}
