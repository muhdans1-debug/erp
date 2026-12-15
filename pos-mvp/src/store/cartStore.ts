// pos-mvp/src/store/cartStore.ts
import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import { calcCartTotals } from '../utils/posMath';
import { Customer } from '../types/pos';

export interface CartItem {
  id: string;
  barcode?: string;
  name: string;
  nameAr?: string;
  name_ar?: string;
  plu_code?: string | null;
  pluCode?: string | null;
  image_url?: string | null;
  imageUrl?: string | null;
  price: number;
  sellingPrice: number;
  qty: number;
  quantity: number;
  vatRate?: number; // 10% standard in Bahrain, 0% for zero-rated basic foods
  taxRate?: number;
  purchasePrice?: number;
  unitCost?: number;
  stockQuantity?: number;
  isScaleItem?: boolean;
  scaleWeight?: number;
  is_weighed_item?: boolean;
  originalPrice?: number;
  discountNote?: string;
  total_price?: number;
  category?: string;
}

export interface CartTab {
  id: string;
  name: string;
  items: CartItem[];
  customer?: Customer | null;
  lastNfcTapAt?: number;
  hasUnreadNfcTap?: boolean;
}

export interface NfcAttachOptions {
  allowOverwriteIfFull?: boolean;
  focusOnTap?: boolean;
  isPaymentOpen?: boolean;
}

export interface NfcAttachResult {
  action: 'RESUMED' | 'ATTACHED' | 'PARKED_NEW' | 'REUSED_EMPTY' | 'FULL_CONFLICT';
  tabIndex: number;
  cartId: string;
  tabName: string;
  stayedPut?: boolean;
  previousCustomer?: Customer | null;
}

export interface CartTotals {
  subtotal: number;
  totalVat: number;
  finalTotal: number;
  totalSavings: number;
  subtotalStr: string;
  totalVatStr: string;
  finalTotalStr: string;
  totalSavingsStr: string;
}

export function calculateCartTotals(cartItems: CartItem[]): CartTotals {
  return calcCartTotals(cartItems);
}

export interface CartState {
  // Active Tab State
  activeCartId: string;
  carts: CartTab[];
  items: CartItem[]; // Items in currently active cart
  customer: Customer | null; // Customer bound to currently active cart
  lastScannedProductId: string | null;

  // Actions
  addItem: (product: Partial<CartItem> & { id: string; name: string }, quantity?: number, isReturnMode?: boolean) => boolean;
  updateQuantity: (idOrIndex: string | number, newQty: number) => void;
  adjustItemQtyByIndex: (index: number, delta: number, isReturnMode?: boolean) => void;
  removeItem: (idOrIndex: string | number) => void;
  applyPriceOverride: (idOrIndex: string | number, newUnitPrice: number, discountLabel?: string) => void;
  resetCart: () => void;
  clearActiveCart: () => void;
  setCartItems: (items: CartItem[]) => void;

  // Per-Cart Customer & Smart NFC Multi-User Actions
  setCustomer: (updater: Customer | null | ((prev: Customer | null) => Customer | null), targetCartId?: string) => void;
  attachNfcCustomerSmart: (cust: Customer, options?: NfcAttachOptions) => NfcAttachResult;
  refreshCustomerAcrossCarts: (updatedCust: Customer) => void;
  updateCustomersAcrossCarts: (customerId: string, updater: (prev: Customer) => Customer) => void;

  // Parked Cart Tabs Management
  addNewTab: () => void;
  closeTab: (idToClose: string) => void;
  setActiveCartId: (id: string) => void;

  // Selectors / Computed
  getCartTotals: () => CartTotals;
  getCartTotal: () => number;
}

const pendingStorageWrites = new Map<string, { value: string; timer: ReturnType<typeof setTimeout> }>();

function flushPendingCartStorageWrites() {
  if (typeof localStorage === 'undefined') return;
  for (const [k, entry] of pendingStorageWrites.entries()) {
    clearTimeout(entry.timer);
    try {
      localStorage.setItem(k, entry.value);
    } catch {}
    pendingStorageWrites.delete(k);
  }
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('pagehide', flushPendingCartStorageWrites);
  window.addEventListener('beforeunload', flushPendingCartStorageWrites);
}

// Debounce synchronous localStorage writes (80ms) so rapid POS cart taps never stall Sunmi eMMC flash
const debouncedCartStorage = {
  getItem: (name: string): string | null => {
    if (typeof localStorage === 'undefined') return null;
    const pending = pendingStorageWrites.get(name);
    if (pending) return pending.value;
    return localStorage.getItem(name);
  },
  setItem: (name: string, value: string): void => {
    if (typeof localStorage === 'undefined') return;
    const prev = pendingStorageWrites.get(name);
    if (prev) clearTimeout(prev.timer);
    const timer = setTimeout(() => {
      pendingStorageWrites.delete(name);
      try {
        localStorage.setItem(name, value);
      } catch {}
    }, 80);
    pendingStorageWrites.set(name, { value, timer });
  },
  removeItem: (name: string): void => {
    const prev = pendingStorageWrites.get(name);
    if (prev) {
      clearTimeout(prev.timer);
      pendingStorageWrites.delete(name);
    }
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.removeItem(name);
      } catch {}
    }
  }
};

export const useCartStore = create<CartState>()(
  persist(
    (set, get) => ({
      activeCartId: '1',
      carts: [{ id: '1', name: 'Cart 1', items: [], customer: null }],
      items: [],
      customer: null,
      lastScannedProductId: null,

  addItem: (product, quantity = 1, isReturnMode = false) => {
    const state = get();
    const unitPrice = Math.max(0, Math.abs(Number((product.sellingPrice ?? product.price ?? 0).toFixed(3))));
    const qtyModifier = isReturnMode ? -Math.abs(quantity) : Math.abs(quantity);

    const existingIndex = state.items.findIndex((p) => p.id === product.id);

    let updatedItems: CartItem[];
    if (existingIndex !== -1) {
      const existing = state.items[existingIndex];
      const newQty = Number(((existing.quantity ?? 1) + qtyModifier).toFixed(3));

      // In return mode, only remove if net return count reaches exactly 0
      const shouldRemove = isReturnMode ? newQty === 0 : newQty <= 0;

      if (shouldRemove) {
        updatedItems = state.items.filter((_, idx) => idx !== existingIndex);
      } else {
        const updatedItem: CartItem = {
          ...existing,
          qty: newQty,
          quantity: newQty,
          total_price: Number((unitPrice * newQty).toFixed(3))
        };
        // Move updated item to the very top (index 0) so the newly scanned/added item is shown top-by-top
        updatedItems = [updatedItem, ...state.items.filter((_, idx) => idx !== existingIndex)];
      }
    } else {
      const newItem: CartItem = {
        id: product.id,
        barcode: product.barcode || '',
        name: product.name,
        nameAr: product.nameAr,
        price: unitPrice,
        sellingPrice: unitPrice,
        qty: qtyModifier,
        quantity: qtyModifier,
        vatRate: product.vatRate,
        taxRate: product.taxRate,
        purchasePrice: product.purchasePrice,
        unitCost: product.unitCost,
        stockQuantity: product.stockQuantity,
        isScaleItem: product.isScaleItem,
        scaleWeight: product.scaleWeight,
        is_weighed_item: product.is_weighed_item,
        originalPrice: product.originalPrice ?? unitPrice,
        discountNote: product.discountNote,
        total_price: Number((unitPrice * qtyModifier).toFixed(3)),
        category: product.category
      };
      // Place newly added item at the top of the cart (top-by-top ordering)
      updatedItems = [newItem, ...state.items];
    }

    const updatedCarts = state.carts.map((c) =>
      c.id === state.activeCartId ? { ...c, items: updatedItems } : c
    );

    set({
      items: updatedItems,
      carts: updatedCarts,
      lastScannedProductId: product.id
    });

    return true;
  },

  updateQuantity: (idOrIndex, newQty) => {
    const state = get();
    const clampedQty = Math.max(0.001, Number(newQty.toFixed(3)));

    const updatedItems = state.items.map((item, idx) => {
      const match = typeof idOrIndex === 'number' ? idx === idOrIndex : item.id === idOrIndex;
      if (!match) return item;
      return {
        ...item,
        qty: clampedQty,
        quantity: clampedQty,
        total_price: Number(((item.sellingPrice ?? item.price) * clampedQty).toFixed(3))
      };
    });

    const updatedCarts = state.carts.map((c) =>
      c.id === state.activeCartId ? { ...c, items: updatedItems } : c
    );

    set({ items: updatedItems, carts: updatedCarts });
  },

  adjustItemQtyByIndex: (index, delta) => {
    const state = get();
    const targetItem = state.items[index];
    if (!targetItem) return;

    const currentQty = targetItem.quantity ?? targetItem.qty ?? 1;
    const isWeighed = Boolean(targetItem.is_weighed_item);
    const step = isWeighed ? 0.250 : 1;
    const newQty = Number((currentQty + delta * step).toFixed(3));

    let updatedItems: CartItem[];
    if (newQty <= 0.001) {
      updatedItems = state.items.filter((_, idx) => idx !== index);
    } else {
      updatedItems = state.items.map((item, idx) =>
        idx === index
          ? {
              ...item,
              qty: newQty,
              quantity: newQty,
              total_price: Number(((item.sellingPrice ?? item.price) * newQty).toFixed(3))
            }
          : item
      );
    }

    const updatedCarts = state.carts.map((c) =>
      c.id === state.activeCartId ? { ...c, items: updatedItems } : c
    );

    set({ items: updatedItems, carts: updatedCarts });
  },

  removeItem: (idOrIndex) => {
    const state = get();
    const updatedItems = state.items.filter((item, idx) => {
      if (typeof idOrIndex === 'number') return idx !== idOrIndex;
      return item.id !== idOrIndex;
    });

    const updatedCarts = state.carts.map((c) =>
      c.id === state.activeCartId ? { ...c, items: updatedItems } : c
    );

    set({ items: updatedItems, carts: updatedCarts });
  },

  applyPriceOverride: (idOrIndex, newUnitPrice, discountLabel) => {
    const state = get();
    const cleanPrice = Math.max(0, Number(newUnitPrice.toFixed(3)));

    const updatedItems = state.items.map((item, idx) => {
      const isMatch = typeof idOrIndex === 'number' ? idx === idOrIndex : item.id === idOrIndex;
      if (!isMatch) return item;
      const qty = Number(item.quantity ?? item.qty ?? 1);
      const currentOrig = Number(item.originalPrice ?? item.sellingPrice ?? item.price ?? cleanPrice);
      const preservedOrig = currentOrig > 0 ? currentOrig : cleanPrice;
      const effectiveNote = cleanPrice >= preservedOrig && !discountLabel ? undefined : discountLabel;

      return {
        ...item,
        price: cleanPrice,
        sellingPrice: cleanPrice,
        originalPrice: preservedOrig,
        discountNote: effectiveNote,
        total_price: Number((cleanPrice * qty).toFixed(3))
      };
    });

    const updatedCarts = state.carts.map((c) =>
      c.id === state.activeCartId ? { ...c, items: updatedItems } : c
    );

    set({ items: updatedItems, carts: updatedCarts });
  },

  resetCart: () => {
    const state = get();
    const updatedCarts = state.carts.map((c) =>
      c.id === state.activeCartId ? { ...c, items: [], customer: null, lastNfcTapAt: undefined } : c
    );
    set({ items: [], customer: null, carts: updatedCarts, lastScannedProductId: null });
  },

  clearActiveCart: () => {
    const state = get();
    const updatedCarts = state.carts.map((c) =>
      c.id === state.activeCartId ? { ...c, items: [], customer: null, lastNfcTapAt: undefined } : c
    );
    set({ items: [], customer: null, carts: updatedCarts, lastScannedProductId: null });
  },

  setCartItems: (items) => {
    const state = get();
    const updatedCarts = state.carts.map((c) =>
      c.id === state.activeCartId ? { ...c, items } : c
    );
    set({ items, carts: updatedCarts });
  },

  setCustomer: (updater, targetCartId) => {
    const state = get();
    const cartId = targetCartId || state.activeCartId;
    const targetCart = state.carts.find((c) => c.id === cartId);
    const prevCustomer = targetCart?.customer ?? (cartId === state.activeCartId ? state.customer : null);
    const nextCustomer = typeof updater === 'function' ? updater(prevCustomer) : updater;

    const updatedCarts = state.carts.map((c) =>
      c.id === cartId ? { ...c, customer: nextCustomer } : c
    );

    set({
      carts: updatedCarts,
      ...(cartId === state.activeCartId ? { customer: nextCustomer } : {})
    });
  },

  attachNfcCustomerSmart: (cust, options) => {
    const state = get();
    const now = Date.now();
    const activeIdx = Math.max(0, state.carts.findIndex((c) => c.id === state.activeCartId));
    const activeTab = state.carts[activeIdx] || state.carts[0];
    const isActiveBusy = Boolean(
      activeTab?.customer || (activeTab?.items?.length ?? 0) > 0 || options?.isPaymentOpen
    );
    const shouldFocus = Boolean(options?.focusOnTap || !isActiveBusy);

    // 1. If this NFC customer already owns any open cart tab, refresh it (and stay put if active cart is busy)
    const existingIdx = state.carts.findIndex((c) => c.customer?.id && String(c.customer.id) === String(cust.id));
    if (existingIdx !== -1) {
      const existingTab = state.carts[existingIdx];
      const isAlreadyActive = existingTab.id === activeTab?.id;
      const mergedCustomer = { ...(existingTab.customer || {}), ...cust };
      const willSwitch = !isAlreadyActive && shouldFocus;
      const updatedCarts = state.carts.map((c, idx) =>
        idx === existingIdx
          ? {
              ...c,
              customer: mergedCustomer,
              lastNfcTapAt: now,
              hasUnreadNfcTap: isAlreadyActive || willSwitch ? false : true
            }
          : c
      );
      if (isAlreadyActive || willSwitch) {
        set({
          carts: updatedCarts,
          activeCartId: existingTab.id,
          items: existingTab.items,
          customer: mergedCustomer
        });
      } else {
        set({ carts: updatedCarts });
      }
      return {
        action: 'RESUMED',
        tabIndex: existingIdx,
        cartId: existingTab.id,
        tabName: existingTab.name,
        stayedPut: !willSwitch && !isAlreadyActive
      };
    }

    // 2. Active tab is idle (no customer, no items, payment closed) -> attach directly
    if (!isActiveBusy && !activeTab?.customer) {
      const updatedCarts = state.carts.map((c) =>
        c.id === activeTab.id ? { ...c, customer: cust, lastNfcTapAt: now, hasUnreadNfcTap: false } : c
      );
      set({
        carts: updatedCarts,
        customer: cust
      });
      return {
        action: 'ATTACHED',
        tabIndex: activeIdx,
        cartId: activeTab.id,
        tabName: activeTab.name,
        stayedPut: false
      };
    }

    // 3. Active tab is busy -> reuse an empty unlinked tab in background (or focus if explicitly requested)
    const emptyIdx = state.carts.findIndex((c) => c.id !== activeTab.id && !c.customer && c.items.length === 0);
    if (emptyIdx !== -1) {
      const emptyTab = state.carts[emptyIdx];
      const updatedCarts = state.carts.map((c, idx) =>
        idx === emptyIdx
          ? { ...c, customer: cust, lastNfcTapAt: now, hasUnreadNfcTap: !shouldFocus }
          : c
      );
      if (shouldFocus) {
        set({
          carts: updatedCarts,
          activeCartId: emptyTab.id,
          items: emptyTab.items,
          customer: cust
        });
      } else {
        set({ carts: updatedCarts });
      }
      return {
        action: 'REUSED_EMPTY',
        tabIndex: emptyIdx,
        cartId: emptyTab.id,
        tabName: emptyTab.name,
        stayedPut: !shouldFocus,
        previousCustomer: activeTab.customer
      };
    }

    // 4. Open a fresh parked tab automatically if under max 4 carts (stay put if active cart is busy)
    if (state.carts.length < 4) {
      const newId = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : String(now);
      const newTab: CartTab = {
        id: newId,
        name: `Cart ${state.carts.length + 1}`,
        items: [],
        customer: cust,
        lastNfcTapAt: now,
        hasUnreadNfcTap: !shouldFocus
      };
      if (shouldFocus) {
        set({
          carts: [...state.carts, newTab],
          activeCartId: newId,
          items: [],
          customer: cust
        });
      } else {
        set({
          carts: [...state.carts, newTab]
        });
      }
      return {
        action: 'PARKED_NEW',
        tabIndex: state.carts.length,
        cartId: newId,
        tabName: newTab.name,
        stayedPut: !shouldFocus,
        previousCustomer: activeTab.customer
      };
    }

    // 5. All 4 tabs are occupied with customers/items
    if (options?.allowOverwriteIfFull) {
      const updatedCarts = state.carts.map((c) =>
        c.id === activeTab.id ? { ...c, customer: cust, lastNfcTapAt: now } : c
      );
      set({ carts: updatedCarts, customer: cust });
      return {
        action: 'ATTACHED',
        tabIndex: activeIdx,
        cartId: activeTab.id,
        tabName: activeTab.name,
        previousCustomer: activeTab.customer
      };
    }

    return {
      action: 'FULL_CONFLICT',
      tabIndex: activeIdx,
      cartId: activeTab.id,
      tabName: activeTab.name,
      previousCustomer: activeTab.customer
    };
  },

  refreshCustomerAcrossCarts: (updatedCust) => {
    const state = get();
    let changed = false;
    const updatedCarts = state.carts.map((c) => {
      if (c.customer?.id && String(c.customer.id) === String(updatedCust.id)) {
        changed = true;
        return { ...c, customer: { ...c.customer, ...updatedCust } };
      }
      return c;
    });
    if (!changed) return;
    const activeTab = updatedCarts.find((c) => c.id === state.activeCartId);
    set({
      carts: updatedCarts,
      customer: activeTab?.customer ?? state.customer
    });
  },

  updateCustomersAcrossCarts: (customerId, updater) => {
    const state = get();
    let changed = false;
    const updatedCarts = state.carts.map((c) => {
      if (c.customer?.id && String(c.customer.id) === String(customerId)) {
        changed = true;
        return { ...c, customer: updater(c.customer) };
      }
      return c;
    });
    if (!changed) return;
    const activeTab = updatedCarts.find((c) => c.id === state.activeCartId);
    set({
      carts: updatedCarts,
      customer: activeTab?.customer ?? state.customer
    });
  },

  addNewTab: () => {
    const state = get();
    if (state.carts.length >= 4) return;
    const newId = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : String(Date.now());
    const newTab: CartTab = {
      id: newId,
      name: `Cart ${state.carts.length + 1}`,
      items: [],
      customer: null
    };
    set({
      carts: [...state.carts, newTab],
      activeCartId: newId,
      items: [],
      customer: null
    });
  },

  closeTab: (idToClose) => {
    const state = get();
    if (state.carts.length <= 1) {
      set({
        carts: [{ id: state.activeCartId, name: 'Cart 1', items: [], customer: null }],
        items: [],
        customer: null
      });
      return;
    }
    const filtered = state.carts.filter((c) => c.id !== idToClose).map((c, idx) => ({
      ...c,
      name: `Cart ${idx + 1}`
    }));
    const newActiveId = state.activeCartId === idToClose ? filtered[0].id : state.activeCartId;
    const newActiveTab = filtered.find((c) => c.id === newActiveId) || filtered[0];

    set({
      carts: filtered,
      activeCartId: newActiveId,
      items: newActiveTab.items,
      customer: newActiveTab.customer ?? null
    });
  },

  setActiveCartId: (id) => {
    const state = get();
    const targetCart = state.carts.find((c) => c.id === id);
    if (!targetCart) return;
    const hasUnread = state.carts.some((c) => c.id === id && c.hasUnreadNfcTap);
    set({
      ...(hasUnread
        ? {
            carts: state.carts.map((c) => (c.id === id ? { ...c, hasUnreadNfcTap: false } : c))
          }
        : {}),
      activeCartId: id,
      items: targetCart.items,
      customer: targetCart.customer ?? null
    });
  },

  getCartTotals: () => {
    return calculateCartTotals(get().items);
  },

  getCartTotal: () => {
    return calculateCartTotals(get().items).finalTotal;
  }
}),
    {
      name: 'layali_multi_cart_v1',
      storage: createJSONStorage(() => debouncedCartStorage),
      partialize: (state) => ({
        activeCartId: state.activeCartId,
        carts: state.carts
      }),
      onRehydrateStorage: () => (state) => {
        if (!state || !Array.isArray(state.carts) || state.carts.length === 0) return;
        const active = state.carts.find((c) => c.id === state.activeCartId) || state.carts[0];
        state.activeCartId = active.id;
        state.items = Array.isArray(active.items) ? active.items : [];
        state.customer = active.customer ?? null;
      }
    }
  )
);

// Specialized fine-grained hooks for components to subscribe only to their slice
export const useCartItems = () => useCartStore((s) => s.items);
export const useCartCustomer = () => useCartStore((s) => s.customer);
export const useCartTotal = () => useCartStore((s) => calculateCartTotals(s.items).finalTotal);
export const useCartTotals = () => useCartStore((s) => calculateCartTotals(s.items));

