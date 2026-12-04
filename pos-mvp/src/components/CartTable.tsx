// pos-mvp/src/components/CartTable.tsx
import { memo, useRef, useEffect } from 'react';
import { ShoppingCart, Tag, Minus, Plus, Trash2 } from 'lucide-react';
import { useCartStore, CartItem } from '../store/cartStore';

interface CartTableProps {
  onPriceOverrideClick?: (item: CartItem, index: number) => void;
  onWeightEditClick?: (item: CartItem) => void;
  onAdjustQty?: (index: number, delta: number) => void;
  onRemoveItem?: (index: number, item: CartItem) => void;
}

function CartTableComponent({ onPriceOverrideClick, onWeightEditClick, onAdjustQty, onRemoveItem }: CartTableProps) {
  // Fine-grained selector: re-render ONLY when active cart items array mutates
  const items = useCartStore((state) => state.items);
  const lastScannedProductId = useCartStore((state) => state.lastScannedProductId);
  const storeAdjust = useCartStore((state) => state.adjustItemQtyByIndex);
  const storeRemove = useCartStore((state) => state.removeItem);

  const containerRef = useRef<HTMLDivElement>(null);
  const prevItemsLength = useRef(items.length);
  const prevLastScanned = useRef(lastScannedProductId);

  // Auto-scroll to top immediately when a new item is added or scanned (zero smooth-scroll compositor stall)
  useEffect(() => {
    if (items.length > 0 && (items.length > prevItemsLength.current || lastScannedProductId !== prevLastScanned.current)) {
      if (containerRef.current) {
        containerRef.current.scrollTop = 0;
      }
    }
    prevItemsLength.current = items.length;
    prevLastScanned.current = lastScannedProductId;
  }, [items.length, lastScannedProductId]);

  const handleAdjust = (index: number, delta: number) => {
    if (onAdjustQty) {
      onAdjustQty(index, delta);
    } else {
      storeAdjust(index, delta);
    }
  };

  const handleRemove = (index: number, item: CartItem) => {
    if (onRemoveItem) {
      onRemoveItem(index, item);
    } else {
      storeRemove(index);
    }
  };

  if (items.length === 0) {
    return (
      <div className="flex-1 overflow-y-auto scrollbar-hide bg-[#0b090a] p-2.5 min-h-0 scroll-zone pr-[18px]">
        <div className="text-[#adb5bd] text-center py-12 flex flex-col items-center justify-center">
          <ShoppingCart size={38} className="mb-2.5 opacity-25 text-[#f8f9fa]" />
          <p className="font-bold text-[#f8f9fa] text-sm">Receipt is empty</p>
          <p className="text-xs text-[#adb5bd] mt-1">Ready to scan • Pull scanner trigger or tap Quick Items</p>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className="flex-1 overflow-y-auto scrollbar-hide bg-[#0b090a] p-2 space-y-1.5 min-h-0 scroll-zone pr-2.5"
    >
      {items.map((item, index) => {
        const qty = item.quantity ?? item.qty ?? 1;
        const isNegative = qty < 0;
        const unitPrice = Math.max(0, Number(item.sellingPrice ?? item.price ?? 0));
        const lineTotal = unitPrice * qty;

        return (
          <div
            key={item.id ? `${item.id}-${index}` : index}
            className="flex justify-between items-center py-1.5 px-2 rounded-xl transition-colors duration-75 border gap-2 min-h-[62px] bg-[#161416] border-[#2b272a] hover:border-[#383336]"
          >
            {/* Quick 1-Tap Line Item Void/Delete Button (Voids entire item regardless of qty) */}
            <button
              type="button"
              onClick={() => handleRemove(index, item)}
              className="w-10 h-11 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 active:bg-rose-500/35 text-rose-300 hover:text-rose-200 flex items-center justify-center shrink-0 transition-colors duration-75 cursor-pointer border border-rose-500/40"
              aria-label={`Remove "${item.name}" (${qty} units) completely from cart`}
              title={`Remove "${item.name}" (${qty} units) completely from cart`}
            >
              <Trash2 size={17} className="stroke-[2.5]" />
            </button>

            {/* Product Details: Name, Barcode Pill, Unit Base Price, Discount Tag */}
            <div className="min-w-0 flex-1 pr-1">
              <div className="flex items-center gap-1.5 flex-wrap">
                <p className="font-bold text-[#f8f9fa] text-sm truncate leading-tight">
                  {item.name} {(item.vatRate === 10 || (item.vatRate === undefined && item.taxRate !== 0)) ? '*' : ''}
                </p>
              </div>
              <div className="flex items-center gap-1.5 mt-1 flex-wrap">
                {item.barcode && !(item.barcode.length === 36 && item.barcode.includes('-')) && (
                  <span className="bg-[#221f21] border border-[#383336] px-1.5 py-0.5 rounded text-[10px] text-[#ced4da] font-mono font-semibold max-w-[125px] truncate">
                    {item.barcode}
                  </span>
                )}
                <p className="text-[#adb5bd] text-xs font-mono">
                  {item.is_weighed_item
                    ? `${qty.toFixed(3)} kg @ BHD ${unitPrice.toFixed(3)}/kg`
                    : `Qty: ${qty}`}
                </p>
                {item.discountNote && (
                  <span className="inline-flex items-center gap-0.5 bg-amber-500/20 text-amber-300 border border-amber-500/40 px-1.5 py-0.5 rounded text-[10px] font-bold">
                    <Tag size={10} /> {item.discountNote}
                  </span>
                )}
              </div>
            </div>

            {/* Far Right Control Cluster: Tap-to-Edit Price + 52px Steppers */}
            <div className="flex items-center gap-1.5 shrink-0">
              {/* Tap-to-Edit Price/Discount Touch Target */}
              <button
                type="button"
                onClick={() => onPriceOverrideClick?.(item, index)}
                className={`px-2 py-1 rounded-xl active:opacity-80 transition-colors duration-75 border text-right cursor-pointer flex flex-col justify-center items-end min-h-[52px] ${
                  item.originalPrice && item.originalPrice > unitPrice
                    ? 'bg-amber-500/15 border-amber-500/40 hover:border-amber-400'
                    : 'bg-[#0b090a] hover:bg-[#221f21] border-[#383336] hover:border-amber-400/60'
                }`}
                title="Tap to apply discount or price override"
              >
                {item.originalPrice && item.originalPrice > unitPrice && (
                  <span className="text-[10px] line-through text-[#6c757d] font-mono font-bold leading-none mb-0.5">
                    BD {(item.originalPrice * qty).toFixed(3)}
                  </span>
                )}
                <span className={`font-black font-mono text-sm tabular-nums leading-tight ${
                  isNegative ? 'text-rose-400' : (item.originalPrice && item.originalPrice > unitPrice ? 'text-emerald-400' : 'text-[#f8f9fa]')
                }`}>
                  BD {lineTotal.toFixed(3)}
                </span>
                <span className="text-[10px] text-amber-400 font-semibold tracking-tight leading-none mt-0.5 flex items-center gap-0.5">
                  <Tag size={9} /> {item.discountNote || 'edit'}
                </span>
              </button>

              {/* Stepper Cluster: 52px Touch-Friendly Buttons & Quantity Readout */}
              <div className="flex items-center gap-1">
                {/* Decrement / Trash Button */}
                <button
                  type="button"
                  onClick={() => handleAdjust(index, -1)}
                  className={`min-h-[52px] min-w-[52px] w-[52px] h-[52px] rounded-xl flex items-center justify-center active:opacity-80 transition-colors duration-75 cursor-pointer font-black ${
                    (item.is_weighed_item ? qty <= 0.25 : qty === 1)
                      ? 'bg-[#b91c1c] hover:bg-rose-700 text-white border-2 border-[#ef4444]'
                      : 'bg-[#221f21] hover:bg-[#2d292c] text-[#f8f9fa] border-2 border-[#383336]'
                  }`}
                  title={(item.is_weighed_item ? qty <= 0.25 : qty === 1) ? `Remove "${item.name}" from cart` : `Decrease quantity`}
                >
                  {(item.is_weighed_item ? qty <= 0.25 : qty === 1) ? (
                    <Trash2 size={21} className="stroke-[2.5]" />
                  ) : (
                    <Minus size={23} className="stroke-[3]" />
                  )}
                </button>

                {/* Quantity Readout */}
                <div
                  onClick={() => {
                    if (item.is_weighed_item) {
                      onWeightEditClick?.(item);
                    }
                  }}
                  className={`min-w-[40px] h-[52px] flex flex-col items-center justify-center bg-[#0b090a] border border-[#2b272a] rounded-xl px-1 ${
                    item.is_weighed_item ? 'cursor-pointer hover:border-emerald-500/60' : ''
                  }`}
                  title={item.is_weighed_item ? 'Tap to edit weight' : 'Quantity'}
                >
                  <span className={`text-[8px] font-bold uppercase tracking-wider leading-none ${item.is_weighed_item ? 'text-emerald-400' : 'text-[#adb5bd]'}`}>
                    {item.is_weighed_item ? 'KG' : 'QTY'}
                  </span>
                  <span className={`font-mono font-black text-[#f8f9fa] leading-tight ${item.is_weighed_item ? 'text-xs' : 'text-lg'}`}>
                    {item.is_weighed_item ? qty.toFixed(3) : qty}
                  </span>
                </div>

                {/* Increment Button */}
                <button
                  type="button"
                  onClick={() => handleAdjust(index, 1)}
                  className="min-h-[52px] min-w-[52px] w-[52px] h-[52px] rounded-xl flex items-center justify-center bg-[#221f21] hover:bg-[#2d292c] text-[#f8f9fa] border-2 border-[#383336] font-black active:opacity-80 transition-colors duration-75 cursor-pointer"
                  title={`Increase quantity`}
                >
                  <Plus size={23} className="stroke-[3]" />
                </button>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export default memo(CartTableComponent);
