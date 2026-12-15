// pos-mvp/src/starter/views/StarterCatalogView.tsx
// Plan 1 Product Catalog View: Search, Category Filter, Inline Price/Cost Edit, Add SKU, Batch CSV Import.

import React, { useState, useMemo, lazy, Suspense } from 'react';
import {
  Search,
  Plus,
  Upload,
  RefreshCw,
  Edit3,
  Check,
  X,
  Trash2,
  AlertTriangle,
  Download,
  FileSpreadsheet,
} from 'lucide-react';
import { formatBhd, calcMarginPct, downloadCsvFile } from '../StarterTheme';
import { useStarterProducts, starterFetchJson, StarterProduct } from '../useStarterData';

const AddProductModal = lazy(() => import('../../components/AddProductModal'));

export default function StarterCatalogView({ apiBase }: { apiBase: string }) {
  const { products, setProducts, loading, error, refresh } = useStarterProducts(apiBase);
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('ALL');
  const [showAddModal, setShowAddModal] = useState(false);

  // Inline edit state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<{
    name: string;
    sellingPrice: string;
    purchasePrice: string;
    vatRate: string;
    stockQuantity: string;
  }>({ name: '', sellingPrice: '', purchasePrice: '', vatRate: '', stockQuantity: '' });
  const [savingId, setSavingId] = useState<string | null>(null);
  const [actionMsg, setActionMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // CSV Import state
  const [showCsvPanel, setShowCsvPanel] = useState(false);
  const [csvText, setCsvText] = useState(
    'barcode,name,price,cost,stock,vatRate,category\n'
  );
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<{
    insertedRows: number;
    updatedRows: number;
    errorRows: number;
    errorCsv?: string;
    errorCsvUrl?: string;
    errors?: Array<{ rowNumber: number; error: string; name?: string; barcode?: string }>;
  } | null>(null);

  const categories = useMemo(() => {
    const set = new Set<string>(['ALL']);
    for (const p of products) {
      if (p.category) set.add(p.category.toUpperCase());
    }
    return Array.from(set);
  }, [products]);

  const filteredProducts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return products.filter((p) => {
      if (categoryFilter !== 'ALL' && p.category.toUpperCase() !== categoryFilter) return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        (p.name_ar && p.name_ar.toLowerCase().includes(q)) ||
        p.barcode.toLowerCase().includes(q) ||
        p.plu_code.toLowerCase().includes(q) ||
        p.id.toLowerCase().includes(q)
      );
    });
  }, [products, search, categoryFilter]);

  const startEdit = (p: StarterProduct) => {
    setEditingId(p.id);
    setActionMsg(null);
    setEditDraft({
      name: p.name,
      sellingPrice: p.sellingPrice.toFixed(3),
      purchasePrice: p.purchasePrice.toFixed(3),
      vatRate: String(p.vatRate ?? 10),
      stockQuantity: String(p.stockQuantity ?? 0),
    });
  };

  const saveEdit = async (p: StarterProduct) => {
    const base = (apiBase || '').replace(/\/+$/, '');
    const sell = Number(editDraft.sellingPrice);
    const cost = Number(editDraft.purchasePrice);
    const vat = Number(editDraft.vatRate);
    const stock = Number(editDraft.stockQuantity);
    if (!editDraft.name.trim() || !Number.isFinite(sell) || sell < 0 || !Number.isFinite(cost) || cost < 0) {
      setActionMsg({ type: 'err', text: 'Enter valid name, non-negative selling price and cost.' });
      return;
    }

    setSavingId(p.id);
    setActionMsg(null);
    try {
      await starterFetchJson(`${base}/api/products/${encodeURIComponent(p.id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: editDraft.name.trim(),
          sellingPrice: sell,
          price: sell,
          purchasePrice: cost,
          unitCost: cost,
          vatRate: Number.isFinite(vat) ? vat : p.vatRate,
          stockQuantity: Number.isFinite(stock) ? stock : p.stockQuantity,
        }),
      });
      setProducts((prev) =>
        prev.map((item) =>
          item.id === p.id
            ? {
                ...item,
                name: editDraft.name.trim(),
                sellingPrice: sell,
                purchasePrice: cost,
                unitCost: cost,
                vatRate: Number.isFinite(vat) ? vat : p.vatRate,
                stockQuantity: Number.isFinite(stock) ? stock : p.stockQuantity,
              }
            : item
        )
      );
      setEditingId(null);
      setActionMsg({ type: 'ok', text: `Saved ${editDraft.name.trim()} cleanly.` });
    } catch (err: any) {
      setActionMsg({ type: 'err', text: err?.message || 'Failed to update product' });
    } finally {
      setSavingId(null);
    }
  };

  const handleDelete = async (p: StarterProduct) => {
    if (!window.confirm(`Delete "${p.name}" (${p.barcode || p.id}) from catalog?`)) return;
    const base = (apiBase || '').replace(/\/+$/, '');
    setSavingId(p.id);
    setActionMsg(null);
    try {
      await starterFetchJson(`${base}/api/products/${encodeURIComponent(p.id)}`, {
        method: 'DELETE',
      });
      setProducts((prev) => prev.filter((item) => item.id !== p.id));
      setActionMsg({ type: 'ok', text: `Deleted ${p.name}.` });
    } catch (err: any) {
      setActionMsg({ type: 'err', text: err?.message || 'Delete failed' });
    } finally {
      setSavingId(null);
    }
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
    const base = (apiBase || '').replace(/\/+$/, '');
    setImporting(true);
    setActionMsg(null);
    setImportResult(null);
    try {
      const data = await starterFetchJson<any>(`${base}/api/products/import-csv`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ csv: csvText, filename: 'starter-import.csv', createdBy: 'Owner' }),
      });
      setImportResult({
        insertedRows: Number(data?.insertedRows || 0),
        updatedRows: Number(data?.updatedRows || 0),
        errorRows: Number(data?.errorRows || 0),
        errorCsv: data?.errorCsv,
        errorCsvUrl: data?.errorCsvUrl,
        errors: data?.errors || [],
      });
      await refresh();
    } catch (err: any) {
      setActionMsg({ type: 'err', text: err?.message || 'CSV import failed' });
    } finally {
      setImporting(false);
    }
  };

  const downloadErrorCsv = async () => {
    let csvContent = importResult?.errorCsv || '';
    if (!csvContent && importResult?.errorCsvUrl) {
      const base = (apiBase || '').replace(/\/+$/, '');
      const { getStarterHeaders } = await import('../useStarterData');
      const headers = await getStarterHeaders();
      const res = await fetch(`${base}${importResult.errorCsvUrl}`, { headers });
      if (res.ok) csvContent = await res.text();
    }
    if (!csvContent) return;
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'catalog-import-errors.csv';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  return (
    <div className="max-w-7xl mx-auto space-y-4">
      {/* Top Toolbar */}
      <div className="bg-[#161416] border border-[#383336] rounded-2xl p-3 sm:p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[260px]">
          <div className="relative flex-1 min-w-[200px] max-w-md">
            <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-[#6c757d]" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Scan barcode or search product name..."
              className="w-full h-10 pl-9 pr-3 rounded-xl bg-[#0b090a] border border-[#383336] text-xs text-white placeholder-[#6c757d] focus:outline-none focus:border-emerald-500"
            />
          </div>

          <select
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value)}
            className="h-10 px-3 rounded-xl bg-[#221f21] border border-[#383336] text-xs font-bold text-[#f8f9fa] focus:outline-none focus:border-emerald-500"
          >
            {categories.map((cat) => (
              <option key={cat} value={cat}>
                {cat === 'ALL' ? 'All Categories' : cat}
              </option>
            ))}
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() =>
              downloadCsvFile(
                'starter-catalog-export.csv',
                ['barcode', 'name', 'price', 'cost', 'stock', 'vatRate', 'category'],
                filteredProducts.map((p) => [
                  p.barcode || p.id,
                  p.name,
                  formatBhd(p.sellingPrice),
                  formatBhd(p.purchasePrice),
                  p.stockQuantity,
                  p.vatRate,
                  p.category,
                ])
              )
            }
            disabled={filteredProducts.length === 0}
            className="btn-touch h-10 px-3 rounded-xl bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] text-xs font-bold text-[#adb5bd] hover:text-white flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
          >
            <Download size={14} />
            <span className="hidden sm:inline">Export CSV</span>
          </button>

          <button
            type="button"
            onClick={() => setShowCsvPanel((v) => !v)}
            className={`btn-touch h-10 px-3 rounded-xl border text-xs font-extrabold flex items-center gap-1.5 cursor-pointer ${
              showCsvPanel
                ? 'bg-indigo-600/25 border-indigo-500/60 text-indigo-300'
                : 'bg-[#221f21] border-[#383336] text-[#f8f9fa] hover:bg-[#2b272a]'
            }`}
          >
            <Upload size={14} />
            <span>CSV Import</span>
          </button>

          <button
            type="button"
            onClick={() => setShowAddModal(true)}
            className="btn-touch h-10 px-3.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-extrabold flex items-center gap-1.5 cursor-pointer"
          >
            <Plus size={15} />
            <span>Add SKU</span>
          </button>

          <button
            type="button"
            onClick={refresh}
            disabled={loading}
            className="btn-touch h-10 w-10 rounded-xl bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] flex items-center justify-center text-emerald-400 cursor-pointer"
            title="Refresh Catalog"
          >
            <RefreshCw size={15} className={loading ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      {/* Status Banner */}
      {(actionMsg || error) && (
        <div
          className={`rounded-2xl p-3.5 border flex items-center justify-between gap-3 text-xs font-bold ${
            actionMsg?.type === 'ok'
              ? 'bg-emerald-500/10 border-emerald-500/40 text-emerald-300'
              : 'bg-rose-500/10 border-rose-500/40 text-rose-300'
          }`}
        >
          <div className="flex items-center gap-2">
            <AlertTriangle size={15} />
            <span>{actionMsg?.text || error}</span>
          </div>
          <button
            type="button"
            onClick={() => setActionMsg(null)}
            className="text-[#adb5bd] hover:text-white cursor-pointer"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* Batch CSV Import Drawer */}
      {showCsvPanel && (
        <div className="bg-[#161416] border border-indigo-500/40 rounded-2xl p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <FileSpreadsheet size={16} className="text-indigo-400" />
              <span className="text-xs font-black text-white">Batch CSV Catalog Importer</span>
              <span className="text-[11px] text-[#adb5bd]">
                Columns: barcode, name, price, cost, stock, vatRate, category
              </span>
            </div>
            <label className="btn-touch h-8 px-3 rounded-lg bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] text-[11px] font-bold text-[#f8f9fa] flex items-center gap-1.5 cursor-pointer">
              <Upload size={12} />
              <span>Choose .CSV File</span>
              <input type="file" accept=".csv,text/csv" onChange={handleCsvFileUpload} className="hidden" />
            </label>
          </div>

          <textarea
            value={csvText}
            onChange={(e) => setCsvText(e.target.value)}
            rows={5}
            spellCheck={false}
            placeholder="barcode,name,price,cost,stock,vatRate,category&#10;6081234567890,Almarai Fresh Milk 1L,0.650,0.520,24,0,DAIRY"
            className="w-full rounded-xl bg-[#0b090a] border border-[#383336] p-3 font-mono text-xs text-white focus:outline-none focus:border-indigo-500"
          />

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-[11px] text-[#adb5bd]">
              Existing barcodes update automatically; new SKUs are created &amp; logged to Stock Ledger.
            </div>
            <button
              type="button"
              onClick={handleImportCsv}
              disabled={importing || csvText.trim().split('\n').length < 2}
              className="btn-touch h-9 px-4 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-extrabold cursor-pointer disabled:opacity-40"
            >
              {importing ? 'Importing...' : 'Run CSV Import'}
            </button>
          </div>

          {importResult && (
            <div className="bg-[#221f21] border border-[#383336] rounded-xl p-3 flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-4 font-bold">
                <span className="text-emerald-400">Inserted: {importResult.insertedRows}</span>
                <span className="text-indigo-300">Updated: {importResult.updatedRows}</span>
                <span className={importResult.errorRows > 0 ? 'text-rose-400' : 'text-[#adb5bd]'}>
                  Errors: {importResult.errorRows}
                </span>
              </div>
              {importResult.errorRows > 0 && (importResult.errorCsv || importResult.errorCsvUrl) && (
                <button
                  type="button"
                  onClick={downloadErrorCsv}
                  className="px-3 py-1 rounded-lg bg-rose-500/20 border border-rose-500/40 text-rose-300 text-xs font-bold cursor-pointer"
                >
                  Download Error Rows CSV
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Catalog Table */}
      <div className="bg-[#161416] border border-[#383336] rounded-2xl overflow-hidden">
        <div className="px-4 py-3 border-b border-[#383336] flex items-center justify-between">
          <span className="text-xs font-black uppercase tracking-wider text-[#adb5bd]">
            Store Catalog ({filteredProducts.length} / {products.length} SKUs)
          </span>
          <span className="text-[11px] text-[#6c757d]">Inline edits sync immediately</span>
        </div>

        {loading ? (
          <div className="p-10 text-center text-sm font-bold text-[#adb5bd]">Loading product catalog...</div>
        ) : filteredProducts.length === 0 ? (
          <div className="p-10 text-center text-sm font-bold text-[#6c757d]">
            No products matched your filter. Click &ldquo;Add SKU&rdquo; or run CSV Import.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-[#221f21] text-[11px] font-black uppercase tracking-wider text-[#adb5bd] border-b border-[#383336]">
                  <th className="py-2.5 px-3">Barcode / SKU</th>
                  <th className="py-2.5 px-3">Product Name</th>
                  <th className="py-2.5 px-3">Category</th>
                  <th className="py-2.5 px-3 text-right">Cost</th>
                  <th className="py-2.5 px-3 text-right">Sell Price</th>
                  <th className="py-2.5 px-3 text-right">Margin</th>
                  <th className="py-2.5 px-3 text-right">Stock</th>
                  <th className="py-2.5 px-3 text-right">VAT</th>
                  <th className="py-2.5 px-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#2b272a] text-xs">
                {filteredProducts.map((p) => {
                  const isEditing = editingId === p.id;
                  const margin = calcMarginPct(
                    isEditing ? Number(editDraft.sellingPrice) : p.sellingPrice,
                    isEditing ? Number(editDraft.purchasePrice) : p.purchasePrice
                  );
                  return (
                    <tr key={p.id} className="hover:bg-[#221f21]/60 transition-colors">
                      <td className="py-2.5 px-3 font-mono text-[#adb5bd] whitespace-nowrap">
                        {p.barcode || p.id}
                        {p.plu_code && (
                          <span className="ml-1.5 px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 text-[10px]">
                            PLU {p.plu_code}
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 font-semibold text-white">
                        {isEditing ? (
                          <input
                            type="text"
                            value={editDraft.name}
                            onChange={(e) => setEditDraft((d) => ({ ...d, name: e.target.value }))}
                            className="w-full min-w-[160px] h-8 px-2 rounded-lg bg-[#0b090a] border border-emerald-500/60 text-xs text-white focus:outline-none"
                          />
                        ) : (
                          <span>{p.name}</span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <span className="px-2 py-0.5 rounded-md bg-[#221f21] border border-[#383336] text-[10px] font-bold text-[#adb5bd]">
                          {p.category}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-[#adb5bd]">
                        {isEditing ? (
                          <input
                            type="number"
                            step="0.001"
                            value={editDraft.purchasePrice}
                            onChange={(e) => setEditDraft((d) => ({ ...d, purchasePrice: e.target.value }))}
                            className="w-20 h-8 px-2 rounded-lg bg-[#0b090a] border border-[#383336] text-right font-mono text-xs text-white focus:outline-none focus:border-emerald-500"
                          />
                        ) : (
                          formatBhd(p.purchasePrice)
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums font-bold text-emerald-400">
                        {isEditing ? (
                          <input
                            type="number"
                            step="0.001"
                            value={editDraft.sellingPrice}
                            onChange={(e) => setEditDraft((d) => ({ ...d, sellingPrice: e.target.value }))}
                            className="w-20 h-8 px-2 rounded-lg bg-[#0b090a] border border-emerald-500/60 text-right font-mono text-xs text-emerald-300 focus:outline-none"
                          />
                        ) : (
                          formatBhd(p.sellingPrice)
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                        <span
                          className={
                            margin < 10
                              ? 'text-rose-400 font-bold'
                              : margin < 20
                                ? 'text-amber-300'
                                : 'text-emerald-400'
                          }
                        >
                          {margin.toFixed(1)}%
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-white">
                        {isEditing ? (
                          <input
                            type="number"
                            step="1"
                            value={editDraft.stockQuantity}
                            onChange={(e) => setEditDraft((d) => ({ ...d, stockQuantity: e.target.value }))}
                            className="w-16 h-8 px-2 rounded-lg bg-[#0b090a] border border-[#383336] text-right font-mono text-xs text-white focus:outline-none"
                          />
                        ) : (
                          p.stockQuantity
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-[#adb5bd]">
                        {isEditing ? (
                          <input
                            type="number"
                            step="1"
                            value={editDraft.vatRate}
                            onChange={(e) => setEditDraft((d) => ({ ...d, vatRate: e.target.value }))}
                            className="w-14 h-8 px-2 rounded-lg bg-[#0b090a] border border-[#383336] text-right font-mono text-xs text-white focus:outline-none"
                          />
                        ) : (
                          `${p.vatRate}%`
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-right whitespace-nowrap">
                        {isEditing ? (
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => saveEdit(p)}
                              disabled={savingId === p.id}
                              className="h-8 px-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold flex items-center gap-1 cursor-pointer"
                            >
                              <Check size={13} />
                              <span>Save</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingId(null)}
                              className="h-8 px-2 rounded-lg bg-[#221f21] border border-[#383336] text-[#adb5bd] hover:text-white cursor-pointer"
                            >
                              <X size={13} />
                            </button>
                          </div>
                        ) : (
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => startEdit(p)}
                              className="h-8 px-2.5 rounded-lg bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] text-[#f8f9fa] flex items-center gap-1 cursor-pointer"
                            >
                              <Edit3 size={12} className="text-emerald-400" />
                              <span>Edit</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDelete(p)}
                              disabled={savingId === p.id}
                              className="h-8 w-8 rounded-lg bg-[#221f21] hover:bg-rose-500/20 border border-[#383336] hover:border-rose-500/40 text-rose-400 flex items-center justify-center cursor-pointer"
                              title="Delete Product"
                            >
                              <Trash2 size={13} />
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Reuse Existing AddProductModal */}
      {showAddModal && (
        <Suspense fallback={null}>
          <AddProductModal
            apiBase={apiBase}
            catalog={products}
            onClose={() => setShowAddModal(false)}
            onSuccess={() => {
              setShowAddModal(false);
              refresh();
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
