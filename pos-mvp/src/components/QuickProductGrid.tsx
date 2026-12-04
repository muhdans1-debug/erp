import React, { useMemo } from 'react';
import { Plus } from 'lucide-react';
import { Product } from '../types/pos';

export interface QuickProductGridProps {
  products: Product[];
  catalog: Product[];
  onProductClick: (product: Product) => void;
  isEditMode?: boolean;
  isPositionSwapActive?: boolean;
  swapSourceProduct?: Product | null;
  onAddQuickProduct?: () => void;
  onSelectAllCategory?: () => void;
  getCategoryTheme?: (cat?: string) => { card: string; badge: string; label: string };
}

const defaultGetCategoryTheme = (cat?: string) => {
  const raw = (cat || 'ESSENTIALS').toUpperCase();
  const label = cat ? cat.charAt(0) + cat.slice(1).toLowerCase() : 'Essentials';
  switch (raw) {
    case 'PRODUCE':
      return {
        card: 'bg-[#283618] hover:bg-[#31421e] border-[rgba(163,190,128,0.36)] text-[#F8F7F4] shadow-[0_12px_26px_-6px_rgba(0,0,0,0.94),0_6px_16px_-4px_rgba(40,54,24,0.65),inset_0_1px_0_rgba(205,224,174,0.22)]',
        badge: 'bg-[rgba(248,247,244,0.14)] text-[#F8F7F4] border border-[rgba(248,247,244,0.22)]',
        label
      };
    case 'BAKERY':
      return {
        card: 'bg-[#dda15e] hover:bg-[#e5ad6e] border-[rgba(255,224,178,0.55)] text-[#1D1D1F] shadow-[0_12px_26px_-6px_rgba(0,0,0,0.94),0_6px_18px_-4px_rgba(221,161,94,0.34),inset_0_1px_0_rgba(255,244,224,0.55)]',
        badge: 'bg-[rgba(29,29,31,0.14)] text-[#1D1D1F] border border-[rgba(29,29,31,0.18)]',
        label
      };
    case 'DAIRY':
      return {
        card: 'bg-[#F8F7F4] hover:bg-[#ffffff] border-[rgba(255,255,255,0.9)] text-[#1D1D1F] shadow-[0_12px_26px_-6px_rgba(0,0,0,0.94),0_6px_16px_-4px_rgba(248,247,244,0.24),inset_0_1px_0_rgba(255,255,255,0.98)]',
        badge: 'bg-[rgba(29,29,31,0.09)] text-[#1D1D1F] border border-[rgba(29,29,31,0.15)]',
        label
      };
    case 'MEAT':
    case 'PROMO':
      return {
        card: 'bg-[#011b4c] hover:bg-[#022463] border-[rgba(96,165,250,0.36)] text-[#F8F7F4] shadow-[0_12px_26px_-6px_rgba(0,0,0,0.94),0_6px_18px_-4px_rgba(1,27,76,0.78),inset_0_1px_0_rgba(147,197,253,0.22)]',
        badge: 'bg-[rgba(248,247,244,0.14)] text-[#F8F7F4] border border-[rgba(147,197,253,0.28)]',
        label
      };
    default:
      return {
        card: 'bg-[#1D1D1F] hover:bg-[#262629] border-[rgba(248,247,244,0.16)] text-[#F8F7F4] shadow-[0_12px_26px_-6px_rgba(0,0,0,0.94),0_4px_12px_-2px_rgba(248,247,244,0.08),inset_0_1px_0_rgba(255,255,255,0.15)]',
        badge: 'bg-[rgba(248,247,244,0.11)] text-[#F8F7F4] border border-[rgba(248,247,244,0.16)]',
        label
      };
  }
};

/**
 * High-Performance Memoized Quick Product Grid
 * Wrapped with React.memo so hardware barcode scans, cart mutations,
 * and cashier typing do NOT trigger re-renders of the product catalog.
 */
export const QuickProductGrid = React.memo<QuickProductGridProps>(({
  products,
  catalog,
  onProductClick,
  isEditMode = false,
  isPositionSwapActive = false,
  swapSourceProduct = null,
  onAddQuickProduct,
  onSelectAllCategory: _onSelectAllCategory,
  getCategoryTheme = defaultGetCategoryTheme
}) => {
  const { catalogById, catalogByBarcode } = useMemo(() => {
    const byId = new Map<string, Product>();
    const byBarcode = new Map<string, Product>();
    for (let i = 0; i < catalog.length; i++) {
      const p = catalog[i];
      if (!p) continue;
      if (p.id !== undefined && p.id !== null) byId.set(String(p.id), p);
      if (p.barcode) byBarcode.set(String(p.barcode), p);
    }
    return { catalogById: byId, catalogByBarcode: byBarcode };
  }, [catalog]);

  return (
    <div className="grid grid-cols-3 xl:grid-cols-4 gap-2.5">
      {products.map((prod) => {
        const theme = getCategoryTheme(prod.category);
        const catalogItem =
          catalogById.get(String(prod.id)) ??
          (prod.barcode ? catalogByBarcode.get(String(prod.barcode)) : undefined);
        const currentStock = catalogItem?.stockQuantity !== undefined
          ? Number(catalogItem.stockQuantity)
          : (prod.stockQuantity !== undefined ? Number(prod.stockQuantity) : null);
        const isOutOfStock = false; // Unlimited stock mode
        const isLowStock = false;
        const isSelectedForSwap = swapSourceProduct?.id === prod.id;

        return (
          <button
            key={prod.id}
            type="button"
            onClick={() => onProductClick(prod)}
            className={`min-h-[92px] p-3 rounded-2xl flex flex-col justify-between border cursor-pointer active:opacity-85 text-left relative transition-all duration-75 ${
              isSelectedForSwap
                ? 'border-2 border-[#f8f9fa] ring-2 ring-white/40 bg-[#1c191b] text-[#f8f9fa] shadow-lg'
                : isEditMode
                ? 'border-2 border-dashed border-amber-400/80 ring-1 ring-amber-400/30 bg-[#161416] hover:bg-[#221f21] text-[#f8f9fa]'
                : isOutOfStock
                ? 'bg-[#161416] border-[#2b272a] text-[#6c757d] opacity-60'
                : theme.card
            }`}
          >
            {isEditMode && (
              <span className={`absolute -top-2 -right-1.5 px-2 py-0.5 text-[9px] rounded-full font-black uppercase shadow-xs tracking-wider border ${
                isSelectedForSwap
                  ? 'bg-[#f8f9fa] text-[#0b090a] border-white'
                  : isPositionSwapActive
                  ? (swapSourceProduct ? 'bg-[#10b981] text-[#052e16] border-emerald-300' : 'bg-[#f8f9fa] text-[#0b090a] border-white')
                  : 'bg-[#221f21] text-amber-300 border-amber-400/50'
              }`}>
                {isSelectedForSwap
                  ? '1️⃣ SOURCE'
                  : isPositionSwapActive
                  ? (swapSourceProduct ? 'SWAP HERE ↵' : '⇄ SWAP')
                  : '✏️ EDIT'}
              </span>
            )}
            <div className="flex items-center justify-between gap-1 w-full">
              <div className="flex items-center gap-1 overflow-hidden">
                <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded-md uppercase tracking-wider ${theme.badge}`}>
                  {theme.label}
                </span>
                {(prod.plu_code || (prod as any).pluCode || (catalogItem?.plu_code)) && (
                  <span className="text-[10px] font-black font-mono px-1.5 py-0.5 rounded-md bg-[#011b4c] text-[#F8F7F4] border border-blue-400/35 shadow-xs shrink-0">
                    #{prod.plu_code || (prod as any).pluCode || (catalogItem?.plu_code)}
                  </span>
                )}
              </div>
              {isOutOfStock ? (
                <span className="text-[9px] font-black px-1.5 py-0.5 rounded bg-red-600 text-white tracking-wider">
                  OUT OF STOCK
                </span>
              ) : isLowStock ? (
                <span className="text-[9px] font-black px-1.5 py-0.5 rounded bg-amber-500 text-white tracking-wider">
                  {currentStock} LEFT
                </span>
              ) : prod.vatRate === 0 ? (
                <span className="text-[9px] font-mono font-bold opacity-85">
                  0% VAT
                </span>
              ) : null}
            </div>
            <div className="my-1.5">
              <h4 className={`font-extrabold text-xs sm:text-sm leading-tight line-clamp-2 ${isOutOfStock && !isEditMode ? 'line-through opacity-50' : ''}`}>
                {prod.name}
              </h4>
            </div>
            <div className="flex items-center justify-between w-full pt-1.5 border-t border-current/15">
              <span className="font-black text-xs sm:text-sm font-mono tabular-nums">
                BD {Number(prod.price ?? (prod as any).sellingPrice ?? 0).toFixed(3)}
              </span>
              <span className={`text-[10px] font-bold ${
                isEditMode
                  ? 'text-amber-300 underline'
                  : isOutOfStock
                  ? 'text-red-400 font-extrabold'
                  : isLowStock
                  ? 'text-amber-400 font-bold'
                  : 'opacity-70'
              }`}>
                {isEditMode ? 'Customize' : isOutOfStock ? '0 in Stock' : currentStock !== null ? `${currentStock} in stock` : '+ Tap'}
              </span>
            </div>
          </button>
        );
      })}

      {/* Add Quick Product Slot in Edit Mode */}
      {isEditMode && onAddQuickProduct && (
        <button
          type="button"
          onClick={onAddQuickProduct}
          className="min-h-[92px] p-3 rounded-2xl flex flex-col items-center justify-center border-2 border-dashed border-[#383336] bg-[#161416] hover:bg-[#221f21] text-[#f8f9fa] cursor-pointer active:opacity-85"
        >
          <Plus size={22} className="stroke-[3] mb-0.5" />
          <span className="text-xs font-bold">Add Item to Grid</span>
        </button>
      )}

      {products.length === 0 && !isEditMode && (
        <div className="col-span-full text-center py-12 px-4 bg-[#161416] border border-dashed border-[#2b272a] rounded-3xl my-4">
          <div className="text-3xl mb-2">⚡</div>
          <p className="font-black text-[#f8f9fa] text-sm">Quick Grid is Empty</p>
          <p className="text-xs text-[#adb5bd] mt-1 max-w-sm mx-auto">
            Ready for your selective items. Tap <strong className="text-amber-300">"Edit Grid"</strong> in the top-right header to add your specific items.
          </p>
        </div>
      )}
    </div>
  );
});

QuickProductGrid.displayName = 'QuickProductGrid';
