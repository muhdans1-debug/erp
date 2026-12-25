import { useState, useEffect, useRef, useMemo, useCallback, lazy, Suspense } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { PlusCircle, Trash2, RefreshCw, HardDrive, Lock, Unlock, Truck, Receipt, Banknote, FileText, Printer, X, Tag, RotateCcw, Settings, CreditCard, Radio, Users, Menu, Bell, BarChart3, Layers, Package, Sparkles, Scale, ExternalLink, ShieldCheck } from 'lucide-react';
import { printFullReceipt, printKhataStatement, printRefundReceipt } from '../utils/printer';
import { openCashDrawer } from '../services/cashDrawerService';
import { processSecureRefund } from '../services/salesService';
import { playThankYouVoice, playWelcomeVoice, playNfcChime, armAudioKeepWarm } from '../utils/sound';
import { subscribeVoiceActivity, syncVoicePackInBackground, refreshVoiceClipForCustomer, type VoiceActivityEvent } from '../utils/voiceEngine';
import {
  buildCustomerCardIndex,
  findCustomerFast,
  loadCustomerFastSnapshot,
  saveCustomerFastSnapshot,
  upsertCustomerFastIndex,
  recordRecentKhataCustomer
} from '../utils/customerFastIndex';
import { parseScaleBarcode, findProductByPLU } from '../utils/scaleBarcodeParser';
import {
  classifyExplicitScanToken,
  extractCustomerLookupToken,
  isForbiddenProductBarcode
} from '../../shared/scanClassifier.js';
import { CustomerDisplay } from '../plugins/CustomerDisplay';
import { getManagerPin, verifyManagerPinAsync } from '../utils/authUtils';
import {
  buildCreditCheckoutHeaders,
  classifyCreditRejectResponse,
  isNonRetryableCreditRejectStatus
} from '../utils/creditCheckoutGuard';
import { evaluateCreditFastLane } from '../utils/fastLaneCreditGuard';
import { enqueuePrintJob } from '../utils/printQueue';
import { getActiveStoreId, getActiveStoreName } from '../utils/apiConfig';
import { initPushNotifications, requestNotificationPermission, getNotificationPermissionStatus, showTransactionNotification } from '../utils/pushNotification';
import { useTierEntitlements } from '../hooks/useTierEntitlements';
import { TierUpgradeGate } from '../components/TierUpgradeGate';
import type { StarterTabId } from '../starter/StarterTheme';
// --- LAZY-LOADED BACK-OFFICE PAGES (never parsed on Sunmi in cashier mode) ---
const StarterHubShell = lazy(() => import('../starter/StarterHubShell'));
const StockManagement = lazy(() => import('./StockManagement'));
const BarcodeGenerator = lazy(() => import('./BarcodeGenerator'));
const ScaleLabelStudio = lazy(() => import('./ScaleLabelStudio'));
const ProducePriceCommander = lazy(() => import('./ProducePriceCommander'));
const OwnerPnlAndBillsPage = lazy(() => import('../owner/OwnerPnlAndBillsPage'));
const OwnerMasterCashPage = lazy(() => import('../owner/OwnerMasterCashPage'));
const OwnerReportsAndKhataPage = lazy(() => import('../owner/OwnerReportsAndKhataPage'));
const OwnerProductCatalogPage = lazy(() => import('../owner/OwnerProductCatalogPage'));
const KhataLedger = lazy(() => import('./KhataLedger'));
const NfcManager = lazy(() => import('../components/NfcManager'));
const EnterpriseDeviceHubModal = lazy(() => import('../components/EnterpriseDeviceHubModal'));
const StoreActivationWizard = lazy(() => import('../components/StoreActivationWizard'));

// --- LAZY-LOADED BACK-OFFICE & ADMINISTRATIVE MODALS ---
const KhataHubModal = lazy(() => import('../components/KhataHubModal'));
const DepositAndSalfahWizard = lazy(() => import('../components/DepositAndSalfahWizard').then(m => ({ default: m.DepositAndSalfahWizard })));
const StockInWorkbenchModal = lazy(() => import('../components/StockInWorkbenchModal'));
const ZReportModal = lazy(() => import('../components/ZReportModal'));
const BlindCloseShiftModal = lazy(() => import('../components/BlindCloseShiftModal'));
const CashOutModal = lazy(() => import('../components/CashOutModal'));
const AddProductModal = lazy(() => import('../components/AddProductModal'));
const PosAddProductModal = lazy(() => import('../components/PosAddProductModal'));
const UnknownBarcodeWorkbench = lazy(() => import('../components/UnknownBarcodeWorkbench'));
const RefundModal = lazy(() => import('../components/RefundModal'));
const QuickProductEditModal = lazy(() => import('../components/QuickProductEditModal').then(m => ({ default: m.QuickProductEditModal })));
const AddQuickProductModal = lazy(() => import('../components/AddQuickProductModal').then(m => ({ default: m.AddQuickProductModal })));
const EditQuickTabsModal = lazy(() => import('../components/EditQuickTabsModal'));
const ReceivingDrawer = lazy(() => import('../components/ReceivingDrawer'));
const OrderHistoryDrawer = lazy(() => import('../components/OrderHistoryDrawer'));
const PreviousBillsModal = lazy(() => import('../components/PreviousBillsModal').then(m => ({ default: m.PreviousBillsModal })));
const DeveloperDiagnosticsModal = lazy(() => import('../components/DeveloperDiagnosticsModal'));
const CustomerEnrollmentModal = lazy(() => import('../components/CustomerEnrollmentModal'));
const ProductBarcodeModal = lazy(() => import('../components/ProductBarcodeModal'));
const ServerConfigModal = lazy(() => import('../components/ServerConfigModal'));
const HardCreditLimitModal = lazy(() => import('../components/HardCreditLimitModal'));
const BenefitPayConfigModal = lazy(() => import('../components/BenefitPayConfigModal'));
const PrinterStyleConfigModal = lazy(() => import('../components/PrinterStyleConfigModal'));
const OwnerHubPanel = lazy(() => import('../components/OwnerHubPanel'));

import { QuickCategory, DEFAULT_CATEGORIES } from '../types/quickCategories';
import PaymentModal from '../components/PaymentModal';
import CreditCheckoutModal, { type CardlessCreditMeta } from '../components/CreditCheckoutModal';
import { saveRecentSale, getLastSale } from '../services/recentSalesService';
import PredictiveOmniPad, { DEFAULT_OMNI_ITEMS, OmniItem } from '../components/PredictiveOmniPad';
import PosKeypadOverlay from '../components/PosKeypadOverlay';
import F12SearchOverlay from '../components/F12SearchOverlay';
import { getApiBaseUrl, getServerIp, DEFAULT_EDGE_API_URL, CLOUD_GATEWAY_URL, LAN_SERVER_URL, filterIsolatedApiCandidates, isLocalPosBackendOrigin, getStoreScopedCacheKey, getActiveTerminalId, clearActiveStoreBinding, isPublicSaasOrigin, isIsolatedNonFlagshipStore, buildKhataPwaUrl } from '../utils/apiConfig';
import TapToEditDiscountModal from '../components/TapToEditDiscountModal';
import { Product, Customer, CartTab, CreditLimitBlockedInfo } from '../types/pos';
export type { Product, Customer, CartTab };
import { useCartStore, calculateCartTotals, type CartItem } from '../store/cartStore';
import { useNfcReader } from '../hooks/useNfcReader';
import { useNetworkSync, updateCounterArrivalState } from '../hooks/useNetworkSync';
import { useCheckoutActions } from '../hooks/useCheckoutProcessor';
import { QuickProductGrid } from '../components/QuickProductGrid';
import { LeftCartPane } from '../components/LeftCartPane';
import { db } from '../db.ts';
import { mapDbRowToProduct } from '../services/productMapper';
import { safeUUID } from '../utils/idUtils';
import { reindexCatalog, lookupProductFast } from '../services/localDb';
import { useDisasterRecovery } from '../hooks/useDisasterRecovery';
import SyncTrafficLight from '../components/SyncTrafficLight';
import { useOfflineSync } from '../hooks/useOfflineSync';
import { saveSaleOffline } from '../utils/nativeDb';
import { scheduleOutboxFlush } from '../services/syncService';
import { generateCompliantInvoiceNumber, generateNextInvoiceNumber } from '../utils/nbrInvoice';
import { installGlobalClickAndHotkeyAudit, logTerminalAction, startTerminalTrace } from '../services/terminalTelemetry';

const DEFAULT_PRODUCTS: Product[] = [
  { id: '1', name: 'Arabian Perfume', price: 25.500, unitCost: 15.0, barcode: '1', vatRate: 10, isScaleItem: false, stockQuantity: 99999 },
  { id: '2', name: 'Smart Watch', price: 45.000, unitCost: 30.0, barcode: '2', vatRate: 10, isScaleItem: false, stockQuantity: 99999 },
  { id: '3', name: 'Wireless Earbuds', price: 15.000, unitCost: 8.0, barcode: '3', vatRate: 10, isScaleItem: false, stockQuantity: 99999 },
  { id: '4', name: 'USB-C Cable', price: 3.500, unitCost: 1.5, barcode: '4', vatRate: 10, isScaleItem: false, stockQuantity: 99999 },
  { id: '101', name: 'Fresh Australian Mutton / Lamb', price: 3.800, unitCost: 2.5, barcode: '00101', vatRate: 0, isScaleItem: false, stockQuantity: 99999 },
  { id: '102', name: 'Fresh Local Beef Cubes', price: 3.200, unitCost: 2.0, barcode: '00102', vatRate: 0, isScaleItem: false, stockQuantity: 99999 },
  { id: '103', name: 'Turkish White Feta Cheese', price: 2.400, unitCost: 1.5, barcode: '00103', vatRate: 0, isScaleItem: false, stockQuantity: 99999 },
  { id: '104', name: 'Almarai Fresh Milk 2L', price: 1.100, unitCost: 0.850, barcode: '00104', vatRate: 0, isScaleItem: false, stockQuantity: 99999 },
  { id: '105', name: 'White Sliced Bread', price: 0.400, unitCost: 0.250, barcode: '00105', vatRate: 0, isScaleItem: false, stockQuantity: 99999 },
  { id: '107', name: 'Loose Red Tomatoes 1kg', price: 0.350, unitCost: 0.200, barcode: '00107', vatRate: 0, isScaleItem: true, stockQuantity: 99999 },
  { id: '110', name: 'Red Onions 1kg', price: 0.250, unitCost: 0.150, barcode: '00110', vatRate: 0, isScaleItem: true, stockQuantity: 99999 },
];

export interface CheckoutScreenProps {
  isCashierTrapped?: boolean;
  onLockTerminal?: () => void;
  shiftId?: string | null;
  disasterRecovery?: {
    syncStatus: any;
    lastSyncTime: any;
    offlineHours: any;
    isExporting: any;
    performSync: any;
    exportDatabaseBackup: any;
  };
}

/**
 * Normalize customer.messes across modern object payloads and legacy string-ID arrays.
 */
const normalizeCustomerMesses = (cust: any): any[] => {
  if (!cust) return [];
  if (Array.isArray(cust.messes) && cust.messes.length > 0) {
    return cust.messes
      .map((m: any) =>
        typeof m === 'string'
          ? { id: m, group_name: cust.mess_id === m ? (cust.group_name || cust.messName || 'Mess Group') : 'Mess Group' }
          : m
      )
      .filter((m: any) => m && m.id);
  }
  if (cust.messGroup?.id) return [cust.messGroup];
  if (cust.mess_id) {
    return [{
      id: cust.mess_id,
      group_name: cust.group_name || cust.messName || 'Mess Group',
      members: cust.members,
      memberCount: cust.memberCount || cust.messMemberCount || cust.members?.length || 0
    }];
  }
  return [];
};

export default function CheckoutScreen({ isCashierTrapped: _isCashierTrapped = false, onLockTerminal, shiftId, disasterRecovery }: CheckoutScreenProps) {
  const [viewMode, setViewMode] = useState<'pos' | 'dashboard' | 'stock' | 'pnl' | 'master' | 'catalog' | 'barcodes' | 'scale_labels' | 'produce' | 'price_change' | 'khata' | 'admin_dashboard' | 'sunmi_reports'>(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const view = params.get('view');
      if (view === 'admin_dashboard' || view === 'owner-hub') return 'admin_dashboard';
      if (view === 'dashboard') return 'dashboard';
      if (view === 'stock' || view === 'logistics') return 'stock';
      if (view === 'pnl' || view === 'financials') return 'pnl';
      if (view === 'master' || view === 'report' || view === 'command') return 'master';
      if (view === 'sunmi_reports' || view === 'reports') return 'sunmi_reports';
      if (view === 'catalog' || view === 'pim') return 'catalog';
      if (view === 'barcodes') return 'barcodes';
      if (view === 'scale_labels' || view === 'scale') return 'scale_labels';
      if (view === 'produce') return 'produce';
      if (view === 'price-change' || view === '60s') return 'price_change';
      if (view === 'khata' || view === 'khata-ledger') return 'khata';
    }
    return 'pos';
  });
  const [lockedGateModule, setLockedGateModule] = useState<{
    featureName: string;
    description: string;
    requiredTier: string;
  } | null>(null);
  const [plan1AdminUnlocked, setPlan1AdminUnlocked] = useState<boolean>(() => {
    try {
      return typeof sessionStorage !== 'undefined' && sessionStorage.getItem('askar_plan1_mgr_unlocked') === '1';
    } catch {
      return false;
    }
  });
  const [plan1PinModalOpen, setPlan1PinModalOpen] = useState(false);
  const [plan1PinInput, setPlan1PinInput] = useState('');
  const [plan1PinError, setPlan1PinError] = useState('');
  const [plan1PinVerifying, setPlan1PinVerifying] = useState(false);
  const pendingPlan1ActionRef = useRef<(() => void) | null>(null);
  const [showDeviceHub, setShowDeviceHub] = useState(false);
  const [showStoreSetupWizard, setShowStoreSetupWizard] = useState(false);
  const [showDayZeroBanner, setShowDayZeroBanner] = useState(() => {
    try {
      const curStore = getActiveStoreId();
      return Boolean(curStore && localStorage.getItem('askar_day0_welcome_store') === curStore);
    } catch {
      return false;
    }
  });
  const [emergencyUnlocked, setEmergencyUnlocked] = useState(false);
  const [emergencyPinInput, setEmergencyPinInput] = useState('');
  const [emergencyPinError, setEmergencyPinError] = useState(false);

  const [catalog, setCatalog] = useState<Product[]>(() =>
    isIsolatedNonFlagshipStore() ? [] : DEFAULT_PRODUCTS
  );
  const lastCatalogSyncAtRef = useRef<number>(0);
  const fetchCatalogInFlightRef = useRef<Promise<void> | null>(null);
  const catalogVersionRef = useRef<number>(0);
  const lastCustomersSyncAtRef = useRef<number>(0);
  const verifiedCustomerAtRef = useRef<Map<string, number>>(new Map());

  // 🛒 Decoupled Global Zustand Cart Store actions (non-subscribing so root screen never re-renders on item taps)
  const {
    clearCart: storeClearCart,
    addNewTab: storeAddNewTab,
    closeTab: storeCloseTab,
    setCustomer,
    attachNfcCustomerSmart,
    refreshCustomerAcrossCarts,
    updateCustomersAcrossCarts
  } = useCheckoutActions();

  const cartStoreSnap = useCartStore.getState();
  const activeCartId = cartStoreSnap.activeCartId;
  const activeCart = cartStoreSnap.carts.find((c) => c.id === activeCartId) || cartStoreSnap.carts[0];
  const cart = cartStoreSnap.items as unknown as (CartItem & Product)[];
  const customer = cartStoreSnap.customer;
  const cartTotals = calculateCartTotals(cart);

  // Tab Management Functions bound to global store
  const addNewTab = () => {
    if (useCartStore.getState().carts.length >= 4) {
      showToast("⚠️ Maximum 4 parked carts allowed.", "info");
      return;
    }
    storeAddNewTab();
  };

  const closeTab = (idToClose: string, e?: React.MouseEvent) => {
    e?.stopPropagation(); // Prevent clicking tab underneath X
    storeCloseTab(idToClose);
  };

  const clearActiveCart = () => {
    storeClearCart();
    setIsReturnMode(false);
  };
  const [apiBase, setApiBase] = useState<string>(() => {
    return getApiBaseUrl();
  });

  // Native PWA Push Notification Permission State
  const [, setNotifPermission] = useState<NotificationPermission | 'unsupported'>('default');
  const [showNotifBanner, setShowNotifBanner] = useState(false);

  useEffect(() => {
    initPushNotifications().catch(() => { });
    const perm = getNotificationPermissionStatus();
    setNotifPermission(perm);

    const onTx = (e: any) => {
      const payload = e?.detail;
      if (payload) {
        showTransactionNotification(payload).catch(() => { });
      }
    };
    const onSystemAlert = (e: any) => {
      const payload = e?.detail;
      if (payload) {
        const icon = payload.severity === 'CRITICAL' ? '🚨' : (payload.severity === 'RECOVERED' ? '🟢' : '⚠️');
        showToast(`${icon} ${payload.title}: ${payload.message}`, payload.severity === 'CRITICAL' ? 'error' : (payload.severity === 'RECOVERED' ? 'success' : 'info'));
      }
    };
    window.addEventListener('pwa-transaction-notification', onTx);
    window.addEventListener('system-alert-event', onSystemAlert);
    return () => {
      window.removeEventListener('pwa-transaction-notification', onTx);
      window.removeEventListener('system-alert-event', onSystemAlert);
    };
  }, []);

  const handleEnablePushNotifications = async () => {
    const res = await requestNotificationPermission();
    setNotifPermission(res);
    if (res === 'granted') {
      setShowNotifBanner(false);
      showToast('🔔 Transaction Push Notifications Enabled!', 'success');
      showTransactionNotification({
        txType: 'SALE',
        title: 'POS Push Notifications Active 🔔',
        message: 'This device will now receive real-time notifications for every transaction.',
        amount: 0,
        formattedAmount: 'Ready'
      });
    } else {
      setShowNotifBanner(false);
      showToast('⚠️ Notification permission was blocked or denied.', 'error');
    }
  };

  const handleDismissNotifBanner = () => {
    setShowNotifBanner(false);
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('dismiss_notif_banner', 'true');
    }
  };

  // Resolve working API base across candidates (Prioritizes Sovereign Cloud for laptop-free resilience)
  const resolveApiBase = useCallback(async (): Promise<string | null> => {
    const configuredTarget = getApiBaseUrl();
    const candidates = [
      configuredTarget,
      DEFAULT_EDGE_API_URL,
      CLOUD_GATEWAY_URL,
      LAN_SERVER_URL
    ].filter((val, idx, arr): val is string => Boolean(val) && arr.indexOf(val) === idx);

    for (const url of candidates) {
      try {
        const res = await fetch(`${url}/api/products`, { signal: AbortSignal.timeout(2500) });
        if (res.ok) { setApiBase(url); return url; }
      } catch { }
      try {
        const res = await fetch(`${url}/products`, { signal: AbortSignal.timeout(2000) });
        if (res.ok) { setApiBase(url); return url; }
      } catch { }
    }
    return configuredTarget;
  }, [apiBase]);

  // Disaster Recovery Protocol: Traffic Light & Physical Backup
  // If parent App passed disasterRecovery, disable inner hook to eliminate duplicate listeners & CPU churn
  const innerDr = useDisasterRecovery(apiBase, !disasterRecovery);
  const {
    syncStatus,
    lastSyncTime,
    offlineHours,
    isExporting,
    performSync,
    exportDatabaseBackup,
  } = disasterRecovery || innerDr;

  const {
    pendingCount: offlinePendingCount,
    isDraining: isDrainingOfflineSales,
    lastError: offlineSyncError,
    drainQueue: drainOfflineQueue,
    updatePendingCount: updateOfflinePendingCount,
    getQueueDetails,
    dismissQueueItem,
  } = useOfflineSync(apiBase);

  const [outboxSyncFailure, setOutboxSyncFailure] = useState<string | null>(null);
  useEffect(() => {
    const onFailed = (e: any) => {
      const reason = e?.detail?.reason ? String(e.detail.reason) : 'Sync failed';
      setOutboxSyncFailure(reason);
    };
    const onFlushed = () => setOutboxSyncFailure(null);
    window.addEventListener('pos-outbox-sync-failed', onFailed);
    window.addEventListener('pos-outbox-flushed', onFlushed);
    return () => {
      window.removeEventListener('pos-outbox-sync-failed', onFailed);
      window.removeEventListener('pos-outbox-flushed', onFlushed);
    };
  }, []);

  const [showQueueModal, setShowQueueModal] = useState(false);
  const [queueDetails, setQueueDetails] = useState<{
    sales: any[];
    settlements: any[];
    products: any[];
    khataEvents: any[];
  }>({ sales: [], settlements: [], products: [], khataEvents: [] });

  const refreshQueueDetails = useCallback(async () => {
    const details = await getQueueDetails();
    setQueueDetails(details);
  }, [getQueueDetails]);

  const openQueueInspector = useCallback(async () => {
    await refreshQueueDetails();
    setShowQueueModal(true);
  }, [refreshQueueDetails]);

  // Master Back-Office Server Configuration State
  const [showServerConfigModal, setShowServerConfigModal] = useState(false);
  const [voiceActivity, setVoiceActivity] = useState<VoiceActivityEvent | null>(null);
  const { planLabel, hasEntitlement, brandProfile } = useTierEntitlements(apiBase);
  // BenefitPay Owner Account Configuration State
  const [showBenefitPayConfigModal, setShowBenefitPayConfigModal] = useState(false);
  const [showPrinterStyleModal, setShowPrinterStyleModal] = useState(false);
  const [offlineBannerDismissed, setOfflineBannerDismissed] = useState(false);

  // Active Linked Customer is stored per CartTab in useCartStore
  const [nfcConflictPrompt, setNfcConflictPrompt] = useState<{
    scannedCustomer: Customer;
    previousCustomer: Customer;
  } | null>(null);
  const [customerAtCounter, setCustomerAtCounter] = useState<Customer | any | null>(null);
  const [counterQueue, setCounterQueue] = useState<any[]>([]);
  const [showMultiMessPickerModal, setShowMultiMessPickerModal] = useState(false);

  // Customer Management & Enrollment State
  const [showCustomersModal, setShowCustomersModal] = useState(false);
  const [customersList, setCustomersList] = useState<Customer[]>(() => loadCustomerFastSnapshot());
  const [bindingCustomerId, setBindingCustomerId] = useState<string | null>(null);
  const [newCustCardUid, setNewCustCardUid] = useState('');

  // Hardware Barcode Scanner State
  const [lastScannedBarcode, setLastScannedBarcode] = useState<string | null>(null);

  // Barcode Assigner & Product Management State
  const [showProductsModal, setShowProductsModal] = useState(false);
  const [bindingProductId, setBindingProductId] = useState<string | null>(null);
  const [unassignedBarcode, setUnassignedBarcode] = useState<string | null>(null);
  const [manualBarcodeAssignInput, setManualBarcodeAssignInput] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [bufferMode] = useState<'PLU' | 'QTY' | 'KHATA' | 'TENDER' | 'SEARCH'>('PLU');
  const [isReturnMode, setIsReturnMode] = useState(false);
  const [showKhataHub, setShowKhataHub] = useState(false);
  const [showDepositSalfahWizard, setShowDepositSalfahWizard] = useState(false);
  const [showStockInWorkbench, setShowStockInWorkbench] = useState(false);
  const showKhataHubRef = useRef(showKhataHub);
  useEffect(() => {
    showKhataHubRef.current = showKhataHub;
  }, [showKhataHub]);
  const [showMessModal, setShowMessModal] = useState(false);
  const [showCreditCheckoutModal, setShowCreditCheckoutModal] = useState(false);
  const [showZReportModal, setShowZReportModal] = useState(false);
  const [showBlindCloseModal, setShowBlindCloseModal] = useState(false);
  const [showCashOutModal, setShowCashOutModal] = useState(false);
  const [showDevPanel, setShowDevPanel] = useState(false);
  const [showReceivingDrawer, setShowReceivingDrawer] = useState(false);
  const [showOrderHistoryDrawer, setShowOrderHistoryDrawer] = useState(false);
  const [showPreviousBillsModal, setShowPreviousBillsModal] = useState(false);
  const [showHamburgerMenu, setShowHamburgerMenu] = useState(() => typeof window !== 'undefined' && window.location.search.includes('menu=open'));
  const [openedFromOwnerHub, setOpenedFromOwnerHub] = useState(false);
  const [showNumpad, setShowNumpad] = useState(false);
  const [changeFlashNotice, setChangeFlashNotice] = useState<{ changeDue: number; tendered: number } | null>(null);
  const [lastCompletedSale, setLastCompletedSale] = useState<{
    invoiceNo: string;
    items: CartItem[];
    subtotal: number;
    totalVat: number;
    total: number;
    paymentMode: string;
    cashTendered?: number;
    changeDue?: number;
    date: string;
    cashierName: string;
    customerName?: string;
  } | null>(() => {
    const last = getLastSale();
    if (!last) return null;
    return {
      invoiceNo: last.invoiceNo,
      items: (last.items || []) as any,
      subtotal: last.subtotal,
      totalVat: last.vat,
      total: last.total,
      paymentMode: last.paymentMode,
      cashTendered: last.cashTendered,
      changeDue: last.changeDue,
      date: last.timestamp,
      cashierName: last.cashierName || 'Register 01',
      customerName: last.customerName
    };
  });
  const changeFlashTimeoutRef = useRef<any>(null);
  const receivingScanCallbackRef = useRef<((barcode: string) => boolean) | null>(null);
  const handleRegisterReceivingScanListener = useCallback((cb: ((barcode: string) => boolean) | null) => {
    receivingScanCallbackRef.current = cb;
  }, []);

  // In-app non-blocking toast notification
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'info' | 'error' } | null>(null);

  const showToast = useCallback((message: string, type: 'success' | 'info' | 'error' = 'info') => {
    setToast({ message, type });
    setTimeout(() => {
      setToast((curr) => (curr?.message === message ? null : curr));
    }, 3500);
  }, []);

  // Selective receipt printing preference (default: false / selective on-demand)
  const [isAutoPrintEnabled, setIsAutoPrintEnabled] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('pos_auto_print_receipt');
      if (saved !== null) return JSON.parse(saved);
    } catch { }
    return false; // Default: selective printing (off)
  });

  // Thermal paper roll format preference: '58mm' (compact) vs '80mm' (standard desktop POS)
  const [receiptFormat, setReceiptFormat] = useState<'58mm' | '80mm'>(() => {
    try {
      const saved = localStorage.getItem('pos_receipt_format');
      if (saved === '80mm') return '80mm';
    } catch { }
    return '58mm';
  });

  const toggleAutoPrint = useCallback(() => {
    setIsAutoPrintEnabled((prev) => {
      const next = !prev;
      localStorage.setItem('pos_auto_print_receipt', JSON.stringify(next));
      showToast(
        next
          ? '🖨️ Auto-Receipt Print: ON (Every sale will print)'
          : '🖨️ Auto-Receipt Print: OFF (Selective mode - print on demand)',
        'info'
      );
      return next;
    });
  }, [showToast]);

  const handleReprintLastReceipt = useCallback(async () => {
    const saleToPrint = lastCompletedSale || getLastSale();
    if (!saleToPrint) {
      showToast('⚠️ No completed sale to print', 'info');
      return;
    }
    try {
      showToast(`🖨️ Printing Receipt #${saleToPrint.invoiceNo}...`, 'info');
      await printFullReceipt({
        invoiceNo: saleToPrint.invoiceNo,
        items: (saleToPrint.items || []).map((it: any) => ({
          name: it.name,
          nameAr: it.nameAr || it.name_ar,
          qty: it.qty ?? it.quantity ?? 1,
          price: it.price ?? it.sellingPrice ?? 0,
          vatRate: it.vatRate,
          is_weighed_item: it.is_weighed_item || it.isScaleItem,
          scaleWeight: it.scaleWeight
        })),
        subtotal: saleToPrint.subtotal,
        vat: (saleToPrint as any).totalVat ?? (saleToPrint as any).vat ?? 0,
        total: saleToPrint.total,
        paymentMode: saleToPrint.paymentMode,
        cashTendered: saleToPrint.cashTendered,
        changeDue: saleToPrint.changeDue,
        customerName: (saleToPrint as any).customerName,
        customerCardUid: (saleToPrint as any).customerCardUid || (saleToPrint as any).cardUid,
        previousBalance: (saleToPrint as any).previousBalance,
        newBalance: (saleToPrint as any).newBalance,
        personalBalance: (saleToPrint as any).personalBalance,
        messBalance: (saleToPrint as any).messBalance,
        isMess: (saleToPrint as any).isMess,
        groupName: (saleToPrint as any).groupName,
        shopperName: (saleToPrint as any).shopperName,
        saleDate: (saleToPrint as any).timestamp || (saleToPrint as any).date || undefined,
        reprintDate: new Date(),
        cashierName: saleToPrint.cashierName || 'Register 01',
        isReprint: true // 🏷️ NBR Duplicate Watermark
      });
      showToast(`✅ Receipt #${saleToPrint.invoiceNo} Printed`, 'success');
    } catch (e) {
      console.error('Failed to print last receipt:', e);
      showToast('❌ Failed to print receipt', 'error');
    }
  }, [lastCompletedSale, showToast]);

  // Quick Products State & Dynamic Fetching
  const normalizeCategories = (rawCats: any[]): QuickCategory[] => {
    if (!Array.isArray(rawCats) || rawCats.length === 0) return DEFAULT_CATEGORIES;
    return rawCats.map((c) => {
      if (typeof c === 'string') {
        const id = c.trim().toUpperCase();
        const matched = DEFAULT_CATEGORIES.find((dc) => dc.id === id);
        return matched || { id, label: id === 'ALL' ? 'All Items' : (c.charAt(0).toUpperCase() + c.slice(1).toLowerCase()), color: 'slate' };
      }
      if (c && typeof c === 'object') {
        const id = String(c.id || c.name || c.category || 'ESSENTIALS').trim().toUpperCase();
        const label = String(c.label || c.name || id);
        return { id, label, color: c.color || 'slate' };
      }
      return { id: 'ESSENTIALS', label: 'Essentials', color: 'slate' };
    });
  };

  const [quickProducts, setQuickProducts] = useState<any[]>([]);
  const [selectedQuickCategory, setSelectedQuickCategory] = useState<string>('ALL');
  const [quickCategories, setQuickCategories] = useState<QuickCategory[]>(() => {
    try {
      const saved = localStorage.getItem(getStoreScopedCacheKey('pos_quick_categories'));
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) return normalizeCategories(parsed);
      }
    } catch (e) {
      console.warn('Failed to parse cached quick categories', e);
    }
    return DEFAULT_CATEGORIES;
  });
  const [showEditTabsModal, setShowEditTabsModal] = useState(false);

  // Gated Edit Mode State (Prevents accidental edits during fast checkout)
  const [isEditMode, setIsEditMode] = useState(false);
  const [editingQuickProduct, setEditingQuickProduct] = useState<Product | null>(null);
  const [showAddQuickModal, setShowAddQuickModal] = useState(false);

  // 5. Tap-to-Edit Price & Line-Item Discount Modal State (Sunmi UX Rule 5)
  const [priceOverrideItem, setPriceOverrideItem] = useState<{
    index: number;
    product: Product;
  } | null>(null);

  // Hard Credit Limit POS Blocking State (Idea 2)
  const [creditLimitBlockedInfo, setCreditLimitBlockedInfo] = useState<CreditLimitBlockedInfo | null>(null);

  const handleAuthorizeCreditOverride = async (pin: string): Promise<boolean> => {
    const cleanPin = pin.trim();
    const info = creditLimitBlockedInfo;
    logTerminalAction({
      eventType: 'CREDIT_LIMIT_OVERRIDE_ATTEMPT',
      actionLabel: 'Manager Override PIN Attempt',
      screen: viewMode,
      customerId: info?.customer?.id || null,
      customerName: info?.customer?.name || null,
      messId: info?.overrideMessGroup?.id || info?.customer?.mess_id || null,
      messName: info?.overrideMessGroup?.group_name || info?.customer?.group_name || null,
      amount: info?.saleAmount ?? total,
      status: 'INFO',
      details: { paymentMethod: info?.paymentMethod }
    });
    const auth = await verifyManagerPinAsync(cleanPin, apiBase);
    if (!auth.authorized) {
      logTerminalAction({
        eventType: 'CREDIT_LIMIT_OVERRIDE_REJECTED',
        actionLabel: 'Invalid Manager Override PIN',
        screen: viewMode,
        customerId: info?.customer?.id || null,
        customerName: info?.customer?.name || null,
        amount: info?.saleAmount ?? total,
        status: 'BLOCKED'
      });
      return false;
    }
    setCreditLimitBlockedInfo(null);
    if (info) {
      showToast(`🔓 Manager Override Authorized for ${info.customer.name}`, 'success');
      await processCheckout(
        info.paymentMethod || 'CREDIT',
        true,
        undefined,
        info.overrideMessGroup,
        cleanPin,
        info.customer
      );
    }
    return true;
  };

  // Weighed Produce Item Manual Numpad Modal State (Sunmi D2 Mini)
  const [selectedWeighedItem, setSelectedWeighedItem] = useState<Product | null>(null);
  const [isWeightModalOpen, setIsWeightModalOpen] = useState(false);
  const [showFreshProduceGrid, setShowFreshProduceGrid] = useState(false);
  const [showPluModal, setShowPluModal] = useState(false);
  const [showOmniPadModal, setShowOmniPadModal] = useState(false);
  const [rightPaneMode, setRightPaneMode] = useState<'GRID' | 'OMNIPAD'>('GRID');

  // Dynamic Sovereign Produce Items (100% in sync with PIM, Daily Produce & Veggies, and 60-Sec Price Commander)
  const [produceItems, setProduceItems] = useState<OmniItem[]>(() => {
    if (typeof window !== 'undefined') {
      try {
        const cached = localStorage.getItem(PRODUCE_CACHE_KEY);
        if (cached) {
          const parsed = JSON.parse(cached);
          if (Array.isArray(parsed) && parsed.length > 0) return parsed;
        }
      } catch { }
    }
    return [];
  });

  // Helper: Determine rich emoji icon for produce, grains, and meats
  const getProduceIcon = (name: string): string => {
    const lower = (name || '').toLowerCase();
    if (lower.includes('tomato')) return '🍅';
    if (lower.includes('cucumber') || lower.includes('cucab')) return '🥒';
    if (lower.includes('chicken') || lower.includes('poultry')) return '🍗';
    if (lower.includes('potato')) return '🥔';
    if (lower.includes('onion')) return '🧅';
    if (lower.includes('banana')) return '🍌';
    if (lower.includes('apple')) return '🍎';
    if (lower.includes('orange')) return '🍊';
    if (lower.includes('carrot') || lower.includes('carat')) return '🥕';
    if (lower.includes('lemon') || lower.includes('iemon')) return '🍋';
    if (lower.includes('chilly') || lower.includes('chilli') || lower.includes('pepper')) return '🌶️';
    if (lower.includes('ginger') || lower.includes('ginjar')) return '🧄';
    if (lower.includes('garlic')) return '🧄';
    if (lower.includes('eggplant') || lower.includes('baigan')) return '🍆';
    if (lower.includes('cabbage') || lower.includes('cabaj') || lower.includes('lettuce')) return '🥬';
    if (lower.includes('flower') || lower.includes('cauli') || lower.includes('broccoli')) return '🥦';
    if (lower.includes('ladyfinger') || lower.includes('ladey') || lower.includes('okra') || lower.includes('bhindi')) return '🫛';
    if (lower.includes('kerala') || lower.includes('karela')) return '🥒';
    if (lower.includes('moringa') || lower.includes('muriga') || lower.includes('stick')) return '🌿';
    if (lower.includes('mutton') || lower.includes('meat') || lower.includes('beef') || lower.includes('lamb')) return '🥩';
    if (lower.includes('fish') || lower.includes('seafood') || lower.includes('prawn')) return '🐟';
    if (lower.includes('rice') || lower.includes('biryani') || lower.includes('matta')) return '🍚';
    if (lower.includes('atta') || lower.includes('flour') || lower.includes('sudi') || lower.includes('grain')) return '🌾';
    if (lower.includes('dal') || lower.includes('chena') || lower.includes('rajma') || lower.includes('lentil') || lower.includes('beans')) return '🫘';
    if (lower.includes('sweet') || lower.includes('halwa') || lower.includes('mithai')) return '🍬';
    if (lower.includes('papaya')) return '🥭';
    if (lower.includes('grape')) return '🍇';
    if (lower.includes('melon') || lower.includes('water')) return '🍉';
    return '⚖️';
  };

  // Fetch only weighed produce scale items from PIM (single source of truth with Daily Produce & 60s Price Change)
  const fetchProduceItems = useCallback(async () => {
    const url = await resolveApiBase();
    const candidateUrls = filterIsolatedApiCandidates([
      url,
      DEFAULT_EDGE_API_URL,
      CLOUD_GATEWAY_URL,
      'http://localhost:3000'
    ]);

    for (const base of candidateUrls) {
      try {
        const res = await fetch(`${base}/api/products/produce?t=${Date.now()}`, {
          signal: AbortSignal.timeout(3000)
        });
        if (res.ok) {
          const data = await res.json();
          const rawItems = Array.isArray(data.items) ? data.items : (Array.isArray(data) ? data : []);
          if (rawItems.length > 0) {
            // Strictly weighed produce items with is_weighed_item = 1
            const weighedOnly = rawItems.filter(
              (p: any) => p && (p.is_weighed_item === 1 || p.is_weighed_item === true || p.is_weighed_item === '1')
            );

            const mapped: OmniItem[] = weighedOnly.map((p: any) => {
              const explicitPlu = String(p.plu_code || p.pluCode || '').trim();
              const plu = explicitPlu || (p.barcode && /^\d{1,4}$/.test(p.barcode) ? p.barcode.trim() : '');
              return {
                code: plu,
                name: p.name,
                nameAr: p.name_ar || p.nameAr,
                pricePerKg: Number(p.sellingPrice || p.price || 0),
                icon: getProduceIcon(p.name),
                imageUrl: p.image_url || p.imageUrl || null,
                imageUrlThumb: p.image_url_thumb || p.imageUrlThumb || null,
                barcode: p.barcode,
                productId: p.id,
                category: p.category || 'PRODUCE',
                isPopular: Boolean(plu)
              };
            });

            // Fallback unique short code only for produce items without explicit PLU
            const usedCodes = new Set<string>(mapped.map(m => m.code).filter(Boolean));
            let autoCode = 50;
            mapped.forEach(m => {
              if (!m.code) {
                while (usedCodes.has(String(autoCode))) {
                  autoCode++;
                }
                m.code = String(autoCode++);
                usedCodes.add(m.code);
              }
            });

            // Sort with PLU codes first
            mapped.sort((a, b) => {
              const numA = parseInt(a.code, 10) || 9999;
              const numB = parseInt(b.code, 10) || 9999;
              if (numA !== numB) return numA - numB;
              return a.name.localeCompare(b.name);
            });

            setProduceItems(mapped);
            try {
              localStorage.setItem(PRODUCE_CACHE_KEY, JSON.stringify(mapped));
            } catch { }
            return;
          }
        }
      } catch { }
    }
  }, [resolveApiBase]);

  // Dynamic Omni-Pad Items (Strictly Synchronized with PIM & Daily Produce & Veggies)
  const omniItemsList = useMemo<OmniItem[]>(() => {
    // 1. Authoritative produce list from /api/products/produce (in sync with PIM & Daily Produce & Veggies)
    if (produceItems.length > 0) {
      return produceItems;
    }

    // 2. Strict fallback: Only products with explicit is_weighed_item === 1 (NEVER loose categories or regex)
    const weighedOnly = (catalog || []).filter(
      (p: any) => p && (p.is_weighed_item === 1 || p.is_weighed_item === true || p.is_weighed_item === '1')
    );

    if (weighedOnly.length === 0) {
      return DEFAULT_OMNI_ITEMS;
    }

    const mapped: OmniItem[] = weighedOnly.map((p: any) => {
      const explicitPlu = String(p.plu_code || p.pluCode || '').trim();
      const plu = explicitPlu || (p.barcode && /^\d{1,4}$/.test(p.barcode) ? p.barcode.trim() : '');
      return {
        code: plu,
        name: p.name,
        nameAr: p.name_ar || p.nameAr,
        pricePerKg: Number(p.sellingPrice || p.price || 0),
        icon: getProduceIcon(p.name),
        imageUrl: p.image_url || p.imageUrl || null,
        imageUrlThumb: p.image_url_thumb || p.imageUrlThumb || null,
        barcode: p.barcode,
        productId: p.id,
        category: p.category || 'PRODUCE',
        isPopular: ['10', '11', '12', '13', '14', '15', '18', '20', '22', '24', '26', '28', '32', '34', '35', '36', '38', '42', '45', '46', '77'].includes(plu)
      };
    });

    const usedCodes = new Set<string>(mapped.map(m => m.code).filter(Boolean));
    let autoCode = 50;
    mapped.forEach(m => {
      if (!m.code) {
        while (usedCodes.has(String(autoCode))) {
          autoCode++;
        }
        m.code = String(autoCode++);
        usedCodes.add(m.code);
      }
    });

    mapped.sort((a, b) => {
      const numA = parseInt(a.code, 10) || 9999;
      const numB = parseInt(b.code, 10) || 9999;
      if (numA !== numB) return numA - numB;
      return a.name.localeCompare(b.name);
    });

    return mapped;
  }, [produceItems, catalog]);

  const handleOmniAddToCart = (item: OmniItem, weight: number, totalAmt: number, keepOpen?: boolean) => {
    const matchedProduct = catalog.find((p: Product) =>
      (item.productId && p.id === item.productId) ||
      (item.barcode && p.barcode === item.barcode) ||
      p.barcode === item.code ||
      p.id === item.code ||
      p.name.toLowerCase() === item.name.toLowerCase()
    ) || {
      id: item.productId || item.barcode || 'omni_' + item.code,
      name: item.name,
      nameAr: item.nameAr,
      barcode: item.barcode || item.code,
      price: item.pricePerKg,
      unitCost: item.pricePerKg * 0.7,
      vatRate: 0,
      stockQuantity: 999,
      isScaleItem: true
    };

    const productToCart: Product = {
      ...matchedProduct,
      price: item.pricePerKg > 0 ? item.pricePerKg : matchedProduct.price,
      isScaleItem: true
    };

    addToCart(productToCart as Product, weight);
    showToast(`⚖️ ${item.name} (#${item.code}): ${weight.toFixed(3)} kg added (BD ${totalAmt.toFixed(3)})`, 'success');
    setSelectedWeighedItem(null);
    if (!keepOpen) {
      setShowOmniPadModal(false);
      setShowFreshProduceGrid(false);
      setShowPluModal(false);
      setIsWeightModalOpen(false);
    }
  };

  const handleItemSelection = (item: Product) => {
    // Unlimited Stock Mode: Stock check bypassed for high-speed Khata onboarding
    if (item.isScaleItem || (item as any).is_weighed_item) {
      // Intercept and open the Numpad Modal
      setSelectedWeighedItem(item);
      setIsWeightModalOpen(true);
    } else {
      // Standard 1-quantity addition
      const added = addToCart(item, 1);
      if (added) {
        showToast(`+1 ${item.name}`, 'info');
      }
    }
  };

  // Massive F12 Full Inventory Search Overlay State
  const [showF12SearchModal, setShowF12SearchModal] = useState(false);
  const [lastScannedProductId, setLastScannedProductId] = useState<string | null>(null);

  // Card-to-Card Position Reordering & Swap Mode State
  const [isPositionSwapActive, setIsPositionSwapActive] = useState(false);
  const [swapSourceProduct, setSwapSourceProduct] = useState<Product | null>(null);

  // Strictly respect the user's explicit quick products state (including empty array [])
  const activeQuickProducts = useMemo(() => {
    if (Array.isArray(quickProducts)) {
      return quickProducts;
    }
    return [];
  }, [quickProducts]);

  const displayedQuickProducts = useMemo(() => {
    if (selectedQuickCategory === 'ALL') return activeQuickProducts;
    return activeQuickProducts.filter((p) => (p.category || 'ESSENTIALS') === selectedQuickCategory);
  }, [activeQuickProducts, selectedQuickCategory]);

  // Single-pass memoized category product count tally (Zero-GC, O(1) header lookups)
  const quickCategoryCounts = useMemo(() => {
    const map: Record<string, number> = { ALL: activeQuickProducts.length };
    for (let i = 0; i < activeQuickProducts.length; i++) {
      const cat = (activeQuickProducts[i]?.category || 'ESSENTIALS').toUpperCase();
      map[cat] = (map[cat] || 0) + 1;
    }
    return map;
  }, [activeQuickProducts]);

  // Helper to persist quick products to state and localStorage immediately (Local-First Guarantee)
  const updateQuickProductsLocally = useCallback((newItems: any[]) => {
    setQuickProducts(newItems);
    writeQuickCache(newItems);
  }, []);

  // 1. Swap Product with another catalog item in-place
  const handleSwapQuickProduct = useCallback((oldProduct: Product, newProduct: Product, newCategory?: string) => {
    const currentList = Array.isArray(activeQuickProducts) ? [...activeQuickProducts] : [];
    const oldIndex = currentList.findIndex((p) => p.id === oldProduct.id || (p.barcode && oldProduct.barcode && p.barcode === oldProduct.barcode));

    const targetCategory = newCategory || oldProduct.category || (selectedQuickCategory !== 'ALL' ? selectedQuickCategory : 'ESSENTIALS');
    const formattedNew: any = {
      ...newProduct,
      category: targetCategory,
      isQuickProduct: true,
    };

    if (oldIndex !== -1) {
      currentList[oldIndex] = formattedNew;
    } else {
      currentList.push(formattedNew);
    }

    updateQuickProductsLocally(currentList);

    // Persist swap to backend and edge cloud
    const swapPayload = {
      oldId: oldProduct.id || oldProduct.barcode,
      newId: newProduct.id || newProduct.barcode,
      category: targetCategory
    };
    const quickHeaders = {
      'Content-Type': 'application/json',
      'x-pos-client': 'store-pos',
      'x-pos-key': '457738d4f57ef4ccdd606b4cbf78aa7de5c5e27327ce32b53e0a5fc4bf7f9d06'
    };
    fetch(`${apiBase}/api/quick-products/swap`, {
      method: 'POST',
      headers: quickHeaders,
      body: JSON.stringify(swapPayload)
    }).catch(() => { });
    fetch(`${DEFAULT_EDGE_API_URL}/api/quick-products/swap`, {
      method: 'POST',
      headers: quickHeaders,
      body: JSON.stringify(swapPayload)
    }).catch(() => { });
  }, [activeQuickProducts, selectedQuickCategory, updateQuickProductsLocally, apiBase]);

  // 2. Change category/color of a quick product
  const handleUpdateQuickProductColor = useCallback((product: Product, newCategory: string) => {
    const currentList = Array.isArray(activeQuickProducts) ? [...activeQuickProducts] : [];
    const index = currentList.findIndex((p) => p.id === product.id || (p.barcode && product.barcode && p.barcode === product.barcode));

    if (index !== -1) {
      currentList[index] = {
        ...currentList[index],
        category: newCategory,
      };
      updateQuickProductsLocally(currentList);

      // Persist update to backend and edge cloud
      const updatePayload = {
        id: product.id,
        barcode: product.barcode,
        category: newCategory,
        isQuickProduct: true
      };
      const quickHeaders = {
        'Content-Type': 'application/json',
        'x-pos-client': 'store-pos',
        'x-pos-key': '457738d4f57ef4ccdd606b4cbf78aa7de5c5e27327ce32b53e0a5fc4bf7f9d06'
      };
      fetch(`${apiBase}/api/quick-products/update`, {
        method: 'POST',
        headers: quickHeaders,
        body: JSON.stringify(updatePayload)
      }).catch(() => { });
      fetch(`${DEFAULT_EDGE_API_URL}/api/quick-products/update`, {
        method: 'POST',
        headers: quickHeaders,
        body: JSON.stringify(updatePayload)
      }).catch(() => { });
    }
  }, [activeQuickProducts, updateQuickProductsLocally, apiBase]);

  // 3. Remove quick product from grid
  const handleRemoveQuickProduct = useCallback((product: Product) => {
    const currentList = Array.isArray(activeQuickProducts) ? [...activeQuickProducts] : [];
    const updated = currentList.filter((p) => p.id !== product.id && (!product.barcode || p.barcode !== product.barcode));
    updateQuickProductsLocally(updated);

    // Persist remove to backend and edge cloud
    const removePayload = { id: product.id, barcode: product.barcode };
    const quickHeaders = {
      'Content-Type': 'application/json',
      'x-pos-client': 'store-pos',
      'x-pos-key': '457738d4f57ef4ccdd606b4cbf78aa7de5c5e27327ce32b53e0a5fc4bf7f9d06'
    };
    fetch(`${apiBase}/api/quick-products/remove`, {
      method: 'POST',
      headers: quickHeaders,
      body: JSON.stringify(removePayload)
    }).catch(() => { });
    fetch(`${DEFAULT_EDGE_API_URL}/api/quick-products/remove`, {
      method: 'POST',
      headers: quickHeaders,
      body: JSON.stringify(removePayload)
    }).catch(() => { });
  }, [activeQuickProducts, updateQuickProductsLocally, apiBase]);

  // 4. Add product to grid
  const handleAddQuickProduct = useCallback((product: Product, category: string) => {
    const currentList = Array.isArray(activeQuickProducts) ? [...activeQuickProducts] : [];
    const exists = currentList.some((p) => p.id === product.id || (p.barcode && product.barcode && p.barcode === product.barcode));
    if (!exists) {
      const targetCategory = category || (selectedQuickCategory !== 'ALL' ? selectedQuickCategory : 'ESSENTIALS');
      currentList.push({
        ...product,
        category: targetCategory,
        isQuickProduct: true,
      });
      updateQuickProductsLocally(currentList);

      // Persist add to backend and edge cloud
      const addPayload = {
        id: product.id,
        barcode: product.barcode,
        isQuickProduct: true,
        category: targetCategory
      };
      const quickHeaders = {
        'Content-Type': 'application/json',
        'x-pos-client': 'store-pos',
        'x-pos-key': '457738d4f57ef4ccdd606b4cbf78aa7de5c5e27327ce32b53e0a5fc4bf7f9d06'
      };
      fetch(`${apiBase}/api/quick-products/update`, {
        method: 'POST',
        headers: quickHeaders,
        body: JSON.stringify(addPayload)
      }).catch(() => { });
      fetch(`${DEFAULT_EDGE_API_URL}/api/quick-products/update`, {
        method: 'POST',
        headers: quickHeaders,
        body: JSON.stringify(addPayload)
      }).catch(() => { });
    }
  }, [activeQuickProducts, selectedQuickCategory, updateQuickProductsLocally, apiBase]);

  // 5. Swap positions of two cards in the grid
  const handleSwapPosition = useCallback((sourceProduct: Product, targetProduct: Product) => {
    const currentList = Array.isArray(activeQuickProducts) ? [...activeQuickProducts] : [];
    const sourceIdx = currentList.findIndex((p) => p.id === sourceProduct.id || (p.barcode && sourceProduct.barcode && p.barcode === sourceProduct.barcode));
    const targetIdx = currentList.findIndex((p) => p.id === targetProduct.id || (p.barcode && targetProduct.barcode && p.barcode === targetProduct.barcode));

    if (sourceIdx !== -1 && targetIdx !== -1 && sourceIdx !== targetIdx) {
      const temp = currentList[sourceIdx];
      currentList[sourceIdx] = currentList[targetIdx];
      currentList[targetIdx] = temp;
      updateQuickProductsLocally(currentList);
      showToast(`🔄 Swapped positions: "${sourceProduct.name}" ⇄ "${targetProduct.name}"`, 'success');
    }
  }, [activeQuickProducts, updateQuickProductsLocally, showToast]);

  // 6. Move card position left/right by 1 step
  const handleMovePosition = useCallback((product: Product, direction: 'left' | 'right') => {
    const currentList = Array.isArray(activeQuickProducts) ? [...activeQuickProducts] : [];
    const index = currentList.findIndex((p) => p.id === product.id || (p.barcode && product.barcode && p.barcode === product.barcode));
    if (index === -1) return;

    const newIndex = direction === 'left' ? index - 1 : index + 1;
    if (newIndex < 0 || newIndex >= currentList.length) return;

    const temp = currentList[index];
    currentList[index] = currentList[newIndex];
    currentList[newIndex] = temp;
    updateQuickProductsLocally(currentList);
    showToast(`↔️ Moved "${product.name}" ${direction === 'left' ? 'left' : 'right'}`, 'info');
  }, [activeQuickProducts, catalog, updateQuickProductsLocally, showToast]);

  // Intercept Quick Product clicks: In Edit Mode supports position swapping or editing; otherwise checkout
  const handleQuickItemClick = (item: Product) => {
    if (isEditMode) {
      if (isPositionSwapActive) {
        if (!swapSourceProduct) {
          setSwapSourceProduct(item);
          showToast(`1️⃣ Selected "${item.name}". Tap another card to swap positions.`, 'info');
        } else if (swapSourceProduct.id === item.id) {
          setSwapSourceProduct(null);
          showToast('Deselected card', 'info');
        } else {
          handleSwapPosition(swapSourceProduct, item);
          setSwapSourceProduct(null);
          setIsPositionSwapActive(false);
        }
        return;
      }
      setEditingQuickProduct(item);
    } else {
      // Safety guard: quick items tapped from the counter grid are ALWAYS positive retail sales
      if (isReturnMode) {
        setIsReturnMode(false);
      }
      handleItemSelection(item);
    }
  };

  const getCategoryTheme = useCallback((cat?: string) => {
    const raw = (cat || 'ESSENTIALS').toUpperCase();
    const matched = quickCategories.find((c) => (c?.id || '').toUpperCase() === raw);
    const color = matched?.color || (
      raw === 'PRODUCE' ? 'emerald' :
        raw === 'BAKERY' ? 'amber' :
          raw === 'DAIRY' ? 'sky' :
            raw === 'MEAT' ? 'rose' :
              raw === 'PROMO' ? 'purple' : 'slate'
    );
    const label = matched?.label || (cat ? cat.charAt(0) + cat.slice(1).toLowerCase() : 'Essentials');

    switch (color) {
      case 'emerald':
        return {
          card: 'bg-[#283618] hover:bg-[#31421e] border-[rgba(163,190,128,0.36)] text-[#F8F7F4] shadow-[0_12px_26px_-6px_rgba(0,0,0,0.94),0_6px_16px_-4px_rgba(40,54,24,0.65),inset_0_1px_0_rgba(205,224,174,0.22)]',
          badge: 'bg-[rgba(248,247,244,0.14)] text-[#F8F7F4] border border-[rgba(248,247,244,0.22)]',
          label,
        };
      case 'amber':
        return {
          card: 'bg-[#dda15e] hover:bg-[#e5ad6e] border-[rgba(255,224,178,0.55)] text-[#1D1D1F] shadow-[0_12px_26px_-6px_rgba(0,0,0,0.94),0_6px_18px_-4px_rgba(221,161,94,0.34),inset_0_1px_0_rgba(255,244,224,0.55)]',
          badge: 'bg-[rgba(29,29,31,0.14)] text-[#1D1D1F] border border-[rgba(29,29,31,0.18)]',
          label,
        };
      case 'sky':
        return {
          card: 'bg-[#F8F7F4] hover:bg-[#ffffff] border-[rgba(255,255,255,0.9)] text-[#1D1D1F] shadow-[0_12px_26px_-6px_rgba(0,0,0,0.94),0_6px_16px_-4px_rgba(248,247,244,0.24),inset_0_1px_0_rgba(255,255,255,0.98)]',
          badge: 'bg-[rgba(29,29,31,0.09)] text-[#1D1D1F] border border-[rgba(29,29,31,0.15)]',
          label,
        };
      case 'rose':
      case 'purple':
        return {
          card: 'bg-[#011b4c] hover:bg-[#022463] border-[rgba(96,165,250,0.36)] text-[#F8F7F4] shadow-[0_12px_26px_-6px_rgba(0,0,0,0.94),0_6px_18px_-4px_rgba(1,27,76,0.78),inset_0_1px_0_rgba(147,197,253,0.22)]',
          badge: 'bg-[rgba(248,247,244,0.14)] text-[#F8F7F4] border border-[rgba(147,197,253,0.28)]',
          label,
        };
      default:
        return {
          card: 'bg-[#1D1D1F] hover:bg-[#262629] border-[rgba(248,247,244,0.16)] text-[#F8F7F4] shadow-[0_12px_26px_-6px_rgba(0,0,0,0.94),0_4px_12px_-2px_rgba(248,247,244,0.08),inset_0_1px_0_rgba(255,255,255,0.15)]',
          badge: 'bg-[rgba(248,247,244,0.11)] text-[#F8F7F4] border border-[rgba(248,247,244,0.16)]',
          label,
        };
    }
  }, [quickCategories]);

  // Quick Add Product Form State
  const [showPosAddModal, setShowPosAddModal] = useState(false);
  const [showAddProductModal, setShowAddProductModal] = useState(false);
  const [showRefundModal, setShowRefundModal] = useState(false);
  const [showPaymentModal, setShowPaymentModal] = useState(false);
  const [paymentModalMethod, setPaymentModalMethod] = useState<'CASH' | 'BENEFIT_PAY' | 'CARD'>('BENEFIT_PAY');
  const [pendingBenefitPayment, setPendingBenefitPayment] = useState<any>(null);

  // Secondary Customer Display State
  const [customerScreenReady, setCustomerScreenReady] = useState(false);




  // Customer Statement Modal State & Handlers
  const [statementCustomer, setStatementCustomer] = useState<Customer | null>(null);
  const [customerStatementList, setCustomerStatementList] = useState<any[]>([]);
  const [statementCycleBreakdown, setStatementCycleBreakdown] = useState<any>(null);
  const [isLoadingStatement, setIsLoadingStatement] = useState(false);
  const [statementFilter, setStatementFilter] = useState<'ALL' | 'CHARGES' | 'PAYMENTS'>('ALL');
  const [statementStartDate, setStatementStartDate] = useState('');
  const [statementEndDate, setStatementEndDate] = useState('');

  const setStatementQuickRange = (preset: 'TODAY' | 'THIS_MONTH' | 'LAST_MONTH' | 'ALL') => {
    const now = new Date();
    if (preset === 'ALL') {
      setStatementStartDate('');
      setStatementEndDate('');
    } else if (preset === 'TODAY') {
      const todayStr = now.toISOString().slice(0, 10);
      setStatementStartDate(todayStr);
      setStatementEndDate(todayStr);
    } else if (preset === 'THIS_MONTH') {
      const firstDay = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().slice(0, 10);
      const todayStr = now.toISOString().slice(0, 10);
      setStatementStartDate(firstDay);
      setStatementEndDate(todayStr);
    } else if (preset === 'LAST_MONTH') {
      const firstDay = new Date(now.getFullYear(), now.getMonth() - 1, 1).toISOString().slice(0, 10);
      const lastDay = new Date(now.getFullYear(), now.getMonth(), 0).toISOString().slice(0, 10);
      setStatementStartDate(firstDay);
      setStatementEndDate(lastDay);
    }
  };

  const filteredCustomerStatement = useMemo(() => {
    if (!customerStatementList || !Array.isArray(customerStatementList)) return [];
    return customerStatementList.filter((item) => {
      if (statementFilter === 'CHARGES') {
        const isCharge = item.type === 'SALE' || item.type === 'CHARGE' || Number(item.amount) > 0;
        if (!isCharge) return false;
      }
      if (statementFilter === 'PAYMENTS') {
        const isPayment = item.type === 'PAYMENT' || item.type === 'WRITE_OFF' || Number(item.amount) < 0;
        if (!isPayment) return false;
      }

      if (!statementStartDate && !statementEndDate) return true;
      const dateStr = item.created_at || item.timestamp || item.createdAt;
      if (!dateStr) return true;
      const txDate = new Date(dateStr);
      const start = statementStartDate ? new Date(statementStartDate) : new Date('2000-01-01');
      const end = statementEndDate ? new Date(statementEndDate) : new Date('2100-01-01');
      if (statementEndDate) end.setHours(23, 59, 59, 999);
      return txDate >= start && txDate <= end;
    });
  }, [customerStatementList, statementFilter, statementStartDate, statementEndDate]);

  const filteredCustomerDebitTotal = useMemo(() => {
    return filteredCustomerStatement.reduce((acc, item) => {
      const isCharge = item.type === 'SALE' || item.type === 'CHARGE' || Number(item.amount) > 0;
      return isCharge ? acc + Math.abs(Number(item.amount || item.total || 0)) : acc;
    }, 0);
  }, [filteredCustomerStatement]);

  const filteredCustomerCreditTotal = useMemo(() => {
    return filteredCustomerStatement.reduce((acc, item) => {
      const isPayment = item.type === 'PAYMENT' || item.type === 'WRITE_OFF' || Number(item.amount) < 0;
      return isPayment ? acc + Math.abs(Number(item.amount || item.total || 0)) : acc;
    }, 0);
  }, [filteredCustomerStatement]);

  const openCustomerStatement = async (cust: Customer) => {
    setStatementCustomer(cust);
    setStatementCycleBreakdown(null);
    setIsLoadingStatement(true);
    setStatementFilter('ALL');
    setStatementStartDate('');
    setStatementEndDate('');

    const candidates = filterIsolatedApiCandidates([
      apiBase,
      getApiBaseUrl(),
      DEFAULT_EDGE_API_URL
    ]);

    let loaded = false;
    for (const url of candidates) {
      try {
        const res = await fetch(`${url}/api/customers/${cust.id}/statement`, { signal: AbortSignal.timeout(3000) });
        if (res.ok) {
          const data = await res.json();
          if (data.success && Array.isArray(data.statement)) {
            setCustomerStatementList(data.statement);
            setStatementCycleBreakdown(data.cycleBreakdown || null);
            loaded = true;
            break;
          }
        }
      } catch { }
    }

    if (!loaded) {
      try {
        const localRows = await db.execute({
          sql: `SELECT * FROM KhataLedger WHERE customerId = ? ORDER BY timestamp DESC`,
          args: [cust.id]
        });
        if (localRows.rows && localRows.rows.length > 0) {
          setCustomerStatementList(localRows.rows as any[]);
          loaded = true;
        }
      } catch (err) {
        console.warn('Local ledger read error', err);
      }
    }

    if (!loaded) {
      showToast('⚠️ Could not load statement records from server.', 'error');
      setCustomerStatementList([]);
    }
    setIsLoadingStatement(false);
  };

  const handlePrintStatement = () => {
    if (!statementCustomer) return;
    const formattedStatement = filteredCustomerStatement.map((item) => ({
      id: item.id,
      amount: Number(item.amount || item.total || 0),
      type: item.type === 'SALE' || item.type === 'CHARGE' ? 'SALE' : 'PAYMENT',
      reference: item.reference || item.invoiceNo || 'Store Purchase',
      formattedDate: item.formattedDate || (item.created_at || item.timestamp ? new Date(item.created_at || item.timestamp).toLocaleDateString() : ''),
      formattedTime: item.formattedTime || (item.created_at || item.timestamp ? new Date(item.created_at || item.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''),
      runningBalance: Number(item.running_balance ?? item.runningBalance ?? 0)
    }));

    printKhataStatement({
      shopName: "ASKAR STORE - KHATA STATEMENT",
      customerName: statementCustomer.name,
      customerPhone: statementCustomer.phone,
      customerCpr: statementCustomer.cpr,
      statement: formattedStatement,
      currentBalance: Number(statementCustomer.currentBalance ?? statementCustomer.balance ?? 0),
      cycleBreakdown: statementCycleBreakdown,
      dateRange: (statementStartDate || statementEndDate)
        ? `${statementStartDate || 'Start'} to ${statementEndDate || 'Today'}`
        : undefined
    });
    showToast(`🖨️ Printing 58mm statement slip for ${statementCustomer.name}...`, 'info');
  };

  // Unified Single-Pipeline NFC Reader State
  const [lastDetectedUid, setLastDetectedUid] = useState<string | null>(null);
  const clearScan = useCallback(() => setLastDetectedUid(null), []);
  const hardwareSupported = true;

  // Connect & Save Master Server IP Address
  const handleSaveMasterIp = async (targetIp: string) => {
    let clean = targetIp.trim();
    if (!clean) return;
    if (!clean.startsWith('http://') && !clean.startsWith('https://')) {
      clean = `http://${clean}`;
    }
    if (!clean.includes(':', 7)) {
      clean = `${clean}:3000`;
    }
    showToast(`🌐 Connecting to Master Server at ${clean}...`, 'info');
    try {
      const res = await fetch(`${clean}/products`);
      if (res.ok) {
        localStorage.setItem('master_server_url', clean);
        localStorage.setItem('server_ip', clean.replace(/^https?:\/\//, '').replace(/:[0-9]+.*$/, '').replace(/\/.*$/, ''));
        setApiBase(clean);
        // Also inform the local sync engine if running
        fetch(`http://localhost:3000/api/config/master-url`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ masterUrl: clean })
        }).catch(() => { });
        showToast(`✅ Connected to Master Back-Office: ${clean}!`, 'success');
        setShowServerConfigModal(false);
        fetchCatalog();
        checkSyncStatus();
      } else {
        showToast(`⚠️ Server replied with status: ${res.status}`, 'error');
      }
    } catch {
      showToast(`❌ Cannot reach ${clean}. Verify Wi-Fi and firewall.`, 'error');
    }
  };

  // --------------------------------------------------------------------------
  // CACHE-FIRST PRODUCT LOADING (Sunmi optimized — 0ms cold start)
  // Products are cached in localStorage after first fetch.
  // On startup: serve from cache instantly, then refresh silently in background.
  // On barcode miss: call refreshCatalogNow() for targeted re-fetch.
  // Never polls in background — products don't change mid-transaction.
  // --------------------------------------------------------------------------
  const CATALOG_CACHE_KEY = getStoreScopedCacheKey('askar_catalog_cache');
  const QUICK_PRODUCTS_CACHE_KEY = getStoreScopedCacheKey('askar_quick_products_v2');
  const PRODUCE_CACHE_KEY = getStoreScopedCacheKey('askar_produce_cache');
  const QUICK_CATEGORIES_CACHE_KEY = getStoreScopedCacheKey('pos_quick_categories');
  const CATALOG_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes stale threshold

  const readCatalogCache = (): Product[] | null => {
    try {
      let catalogList: Product[] = [];
      const raw = localStorage.getItem(CATALOG_CACHE_KEY);
      if (raw) {
        const { data } = JSON.parse(raw);
        if (Array.isArray(data) && data.length > 0) catalogList = data;
      }
      // Merge with askar_local_db_cache_Product so locally added products are never lost
      const localDbRaw = localStorage.getItem(getStoreScopedCacheKey('askar_local_db_cache_Product'));
      if (localDbRaw) {
        const localList = JSON.parse(localDbRaw);
        if (Array.isArray(localList) && localList.length > 0) {
          const existingIds = new Set(catalogList.map(p => p.id));
          const existingBarcodes = new Set(catalogList.map(p => p.barcode).filter(Boolean));
          for (const item of localList) {
            if (!existingIds.has(item.id) && (!item.barcode || !existingBarcodes.has(item.barcode))) {
              catalogList.unshift(mapDbRowToProduct(item));
            }
          }
        }
      }
      if (catalogList.length > 0) {
        reindexCatalog(catalogList);
        return catalogList;
      }
      return null;
    } catch { return null; }
  };

  const catalogPersistTimerRef = useRef<any>(null);
  const lastCatalogSigRef = useRef<string>('');
  const writeCatalogCache = (data: Product[]) => {
    // Update in-memory barcode index immediately (O(1) instant scan!)
    reindexCatalog(data);
    // Defer heavy JSON.stringify + eMMC localStorage write off Sunmi D2 Mini critical path
    if (catalogPersistTimerRef.current) clearTimeout(catalogPersistTimerRef.current);
    const runPersist = () => {
      try {
        const slim = data.map((p: any) => ({
          id: p.id,
          name: p.name,
          arabicName: p.arabicName,
          barcode: p.barcode,
          price: p.price,
          sellingPrice: p.sellingPrice ?? p.price,
          purchasePrice: p.purchasePrice ?? p.unitCost ?? 0,
          unitCost: p.unitCost ?? p.purchasePrice ?? 0,
          stockQuantity: p.stockQuantity ?? 0,
          category: p.category,
          vatRate: p.vatRate,
          taxRate: p.taxRate,
          is_weighed_item: p.is_weighed_item,
          isQuickTab: p.isQuickTab,
          distributorId: p.distributorId,
          image_url: p.image_url,
          updatedAt: p.updatedAt
        }));
        const firstId = slim[0]?.id || '';
        const lastId = slim[slim.length - 1]?.id || '';
        const totalStock = slim.reduce((s, p) => s + Number(p.stockQuantity || 0), 0);
        const sig = `${slim.length}|${firstId}|${lastId}|${totalStock.toFixed(2)}`;
        if (sig === lastCatalogSigRef.current) return;
        lastCatalogSigRef.current = sig;
        const json = JSON.stringify(slim);
        localStorage.setItem(CATALOG_CACHE_KEY, `{"ts":${Date.now()},"data":${json}}`);
        localStorage.setItem(getStoreScopedCacheKey('askar_local_db_cache_Product'), json);
      } catch { }
    };
    const ric = typeof window !== 'undefined' ? (window as any).requestIdleCallback : null;
    if (typeof ric === 'function') {
      catalogPersistTimerRef.current = setTimeout(() => ric(runPersist, { timeout: 2500 }), 400);
    } else {
      catalogPersistTimerRef.current = setTimeout(runPersist, 1200);
    }
  };

  const readQuickCache = (): any[] | null => {
    try {
      const raw = localStorage.getItem(QUICK_PRODUCTS_CACHE_KEY);
      if (!raw) return null;
      const { data, ts } = JSON.parse(raw);
      if (Date.now() - ts < CATALOG_CACHE_TTL_MS && Array.isArray(data)) return data;
      return Array.isArray(data) ? data : null;
    } catch { return null; }
  };

  const writeQuickCache = (data: any[]) => {
    try { localStorage.setItem(QUICK_PRODUCTS_CACHE_KEY, JSON.stringify({ data, ts: Date.now() })); } catch { }
  };

  // Fetch fresh catalog from network (background, non-blocking) & purge deleted products
  const fetchCatalog = useCallback(async (opts?: { force?: boolean; delta?: boolean }) => {
    // Prevent duplicate 3x catalog bursts on 10-min intervals / overlapping triggers
    if (fetchCatalogInFlightRef.current) {
      return fetchCatalogInFlightRef.current;
    }
    const now = Date.now();
    if (!opts?.force && lastCatalogSyncAtRef.current > 0 && now - lastCatalogSyncAtRef.current < 20_000) {
      return;
    }
    const run = (async () => {
      const url = await resolveApiBase();
      if (!url) { setCatalog(prev => prev.length > 0 ? prev : (isIsolatedNonFlagshipStore() ? [] : DEFAULT_PRODUCTS)); return; }
      try {
        const useDelta = Boolean(opts?.delta && catalogVersionRef.current > 0);
        const query = useDelta ? `?since=${catalogVersionRef.current}` : '';
        let prodRes: any = null;
        try {
          prodRes = await fetch(`${url}/api/products${query}`, { signal: AbortSignal.timeout(4000) });
          if (!prodRes.ok) throw new Error('not ok');
        } catch {
          prodRes = await fetch(`${url}/products${query}`, { signal: AbortSignal.timeout(3000) }).catch(() => null);
        }
        const deletedIds = new Set<string>();
        const deletedBarcodes = new Set<string>();

        if (prodRes && prodRes.ok) {
          try {
            const data = await prodRes.json();
            if (data && data.unchanged === true) {
              lastCatalogSyncAtRef.current = Date.now();
              if (Number(data.catalogVersion) > 0) catalogVersionRef.current = Number(data.catalogVersion);
              return;
            }
            if (data && Number(data.catalogVersion) > 0) {
              catalogVersionRef.current = Number(data.catalogVersion);
            } else {
              catalogVersionRef.current = Date.now();
            }
            const rawList = Array.isArray(data) ? data : (data?.products || data?.data || []);
            if (Array.isArray(rawList) && rawList.length > 0) {
              const activeList = rawList.filter((p: any) => {
                const id = String(p.id || '');
                const barcode = String(p.barcode || '');
                return !deletedIds.has(id) && (!barcode || !deletedBarcodes.has(barcode));
              });
              const mapped = activeList.map(mapDbRowToProduct);

              // Merge local unsynced/optimistic products so background refresh never wipes them out
              setCatalog((prev) => {
                const serverIdSet = new Set(mapped.map(m => m.id));
                const serverBarcodeSet = new Set(mapped.map(m => m.barcode).filter(Boolean));
                const localUnsynced = prev.filter(p =>
                  !serverIdSet.has(p.id) &&
                  (!p.barcode || !serverBarcodeSet.has(p.barcode)) &&
                  !deletedIds.has(p.id) &&
                  (!p.barcode || !deletedBarcodes.has(p.barcode))
                );
                const merged = [...localUnsynced, ...mapped];
                writeCatalogCache(merged);
                lastCatalogSyncAtRef.current = Date.now();
                return merged;
              });
            }
          } catch { }
        }
      } catch { }
    })();
    fetchCatalogInFlightRef.current = run;
    try {
      await run;
    } finally {
      fetchCatalogInFlightRef.current = null;
    }
  }, [resolveApiBase]);

  const fetchQuickProducts = useCallback(async () => {
    const configuredTarget = getApiBaseUrl();
    const candidates = filterIsolatedApiCandidates([
      configuredTarget,
      CLOUD_GATEWAY_URL,
      DEFAULT_EDGE_API_URL,
      LAN_SERVER_URL
    ]);
    for (const url of candidates) {
      try {
        const res = await fetch(`${url}/api/quick-products`, { signal: AbortSignal.timeout(2500) });
        if (res.ok) {
          const data = await res.json();
          const qList = Array.isArray(data) ? data : (data?.products || data?.data || []);
          if (Array.isArray(qList)) {
            setQuickProducts(qList);
            writeQuickCache(qList);
            return;
          }
        }
      } catch { }
    }
  }, [apiBase]);

  const fetchQuickCategories = useCallback(async () => {
    const configuredTarget = getApiBaseUrl();
    const candidates = filterIsolatedApiCandidates([configuredTarget, DEFAULT_EDGE_API_URL]);
    for (const url of candidates) {
      try {
        const res = await fetch(`${url}/api/quick-categories`, { signal: AbortSignal.timeout(2500) });
        if (res.ok) {
          const data = await res.json();
          if (data?.categories && Array.isArray(data.categories) && data.categories.length > 0) {
            const normalized = normalizeCategories(data.categories);
            setQuickCategories(normalized);
            try {
              localStorage.setItem(QUICK_CATEGORIES_CACHE_KEY, JSON.stringify(normalized));
            } catch { }
            return;
          }
        }
      } catch { }
    }
  }, [apiBase]);

  const handleSaveCategories = async (newCategories: QuickCategory[]) => {
    setQuickCategories(newCategories);
    try {
      localStorage.setItem(QUICK_CATEGORIES_CACHE_KEY, JSON.stringify(newCategories));
    } catch { }

    const configuredTarget = getApiBaseUrl();
    const candidates = filterIsolatedApiCandidates([configuredTarget, DEFAULT_EDGE_API_URL]);
    for (const url of candidates) {
      try {
        const res = await fetch(`${url}/api/quick-categories`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ categories: newCategories }),
        });
        if (res.ok) break;
      } catch { }
    }
  };

  // Public: force a manual catalog refresh (called after barcode scan miss or manual sync)
  const refreshCatalogNow = useCallback(() => {
    fetchCatalog();
    fetchProduceItems();
    fetchQuickProducts();
    fetchQuickCategories();
  }, [fetchCatalog, fetchProduceItems, fetchQuickProducts, fetchQuickCategories]);

  // On mount: serve from cache INSTANTLY, then refresh in background (non-blocking)
  useEffect(() => {
    // 1. Serve from localStorage cache immediately (0ms)
    const cachedCatalog = readCatalogCache();
    if (cachedCatalog && cachedCatalog.length > 0) setCatalog(cachedCatalog);
    else setCatalog(isIsolatedNonFlagshipStore() ? [] : DEFAULT_PRODUCTS);

    const cachedQuick = readQuickCache();
    if (Array.isArray(cachedQuick)) setQuickProducts(cachedQuick);

    try {
      const cachedTabs = localStorage.getItem(QUICK_CATEGORIES_CACHE_KEY);
      if (cachedTabs) {
        const parsed = JSON.parse(cachedTabs);
        if (Array.isArray(parsed) && parsed.length > 0) setQuickCategories(normalizeCategories(parsed));
      }
    } catch { }

    // 2. Background refresh — does NOT block or re-render above
    fetchCatalog();
    fetchProduceItems();
    fetchQuickProducts();
    fetchQuickCategories();

    // 3. Passive Background Sync (Every 10 minutes, non-blocking when idle)
    // Avoids 30s CPU spikes on ARM Cortex-A53 during active cashier scanning
    const catInterval = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      fetchCatalog({ delta: true });
      fetchProduceItems();
      fetchQuickProducts();
      fetchQuickCategories();
    }, 10 * 60 * 1000);
    return () => clearInterval(catInterval);
  }, [fetchProduceItems]);

  // Auto-refresh produce items whenever cashier opens Omni-Pad or switches to Omni-Pad pane
  useEffect(() => {
    if (showOmniPadModal || showFreshProduceGrid || showPluModal || isWeightModalOpen || rightPaneMode === 'OMNIPAD') {
      fetchProduceItems();
    }
  }, [showOmniPadModal, showFreshProduceGrid, showPluModal, isWeightModalOpen, rightPaneMode, fetchProduceItems]);

  // Real-time catalog broadcast receiver via Master WebSocket bus
  useEffect(() => {
    const handleWsCatalogUpdate = (e: any) => {
      const data = e?.detail;
      if (!data) return;

      if (data.type === 'PRODUCE_PRICES_UPDATED') {
        if (Array.isArray(data.updates)) {
          const updateMap = new Map<string, any>(data.updates.map((u: any) => [String(u.id), u]));

          // Update produceItems directly for instantaneous UI sync in Omni-Pad
          setProduceItems((prev) => {
            const nextList = prev
              .filter((p) => {
                const upd: any = updateMap.get(String(p.productId || p.barcode));
                if (upd && (upd.is_weighed_item === 0 || upd.is_weighed_item === false)) {
                  return false; // Removed from Daily Produce!
                }
                return true;
              })
              .map((p) => {
                const upd: any = updateMap.get(String(p.productId || p.barcode));
                if (!upd) return p;
                const newSellingPrice = Number(upd.sellingPrice ?? p.pricePerKg);
                const pluVal = upd.plu_code !== undefined ? (upd.plu_code ? String(upd.plu_code).trim() : p.code) : p.code;
                const imgVal = upd.image_url !== undefined ? upd.image_url : p.imageUrl;
                const imgThumbVal = upd.image_url_thumb !== undefined ? upd.image_url_thumb : (upd.imageUrlThumb !== undefined ? upd.imageUrlThumb : (p as any).imageUrlThumb);
                const arNameVal = upd.name_ar !== undefined ? upd.name_ar : p.nameAr;
                return {
                  ...p,
                  pricePerKg: newSellingPrice,
                  code: pluVal,
                  imageUrl: imgVal,
                  imageUrlThumb: imgThumbVal,
                  nameAr: arNameVal
                };
              });
            try { localStorage.setItem(PRODUCE_CACHE_KEY, JSON.stringify(nextList)); } catch { }
            return nextList;
          });

          setCatalog((prev) => {
            const nextList = prev.map((p) => {
              const upd: any = updateMap.get(String(p.id));
              if (!upd) return p;
              const newSellingPrice = Number(upd.sellingPrice ?? p.sellingPrice ?? p.price);
              const newUnitCost = Number(upd.purchasePrice ?? upd.unitCost ?? p.purchasePrice ?? p.unitCost);
              const pluVal = upd.plu_code !== undefined ? (upd.plu_code ? String(upd.plu_code).trim() : null) : (p as any).plu_code;
              const imgVal = upd.image_url !== undefined ? (upd.image_url ? String(upd.image_url).trim() : null) : (p as any).image_url;
              const arNameVal = upd.name_ar !== undefined ? (upd.name_ar ? String(upd.name_ar).trim() : null) : (p as any).name_ar;
              const isWeighedVal = upd.is_weighed_item !== undefined ? Boolean(upd.is_weighed_item) : ((p as any).is_weighed_item !== undefined ? Boolean((p as any).is_weighed_item) : p.isScaleItem);

              return {
                ...p,
                price: newSellingPrice,
                sellingPrice: newSellingPrice,
                unitCost: newUnitCost,
                purchasePrice: newUnitCost,
                plu_code: pluVal,
                pluCode: pluVal,
                name_ar: arNameVal,
                nameAr: arNameVal,
                image_url: imgVal,
                imageUrl: imgVal,
                is_weighed_item: isWeighedVal ? 1 : 0,
                isScaleItem: isWeighedVal,
              };
            });
            writeCatalogCache(nextList);
            try {
              localStorage.setItem(getStoreScopedCacheKey('askar_local_db_cache_Product'), JSON.stringify(nextList));
            } catch { }
            return nextList;
          });
          showToast(`⚡ ${data.updates.length} Produce Prices Updated Live via Master Broadcast!`, 'info');
        }

        // Single item update or removal
        if (data.itemId) {
          const targetId = String(data.itemId);
          if (data.is_weighed_item === 0 || data.is_weighed_item === false) {
            setProduceItems((prev) => {
              const filtered = prev.filter(p => p.productId !== targetId && p.barcode !== targetId);
              try { localStorage.setItem(PRODUCE_CACHE_KEY, JSON.stringify(filtered)); } catch { }
              return filtered;
            });
          }
        }

        fetchProduceItems();
        fetchCatalog();
      }

      if (data.type === 'CATALOG_UPDATED') {
        if (data.action === 'DELETE' && (data.deletedId || data.productId)) {
          const targetId = String(data.deletedId || data.productId);
          const targetBarcode = data.barcode ? String(data.barcode) : null;
          setProduceItems((prev) => {
            const filtered = prev.filter(p => p.productId !== targetId && (!targetBarcode || p.barcode !== targetBarcode));
            try { localStorage.setItem(PRODUCE_CACHE_KEY, JSON.stringify(filtered)); } catch { }
            return filtered;
          });
          setCatalog((prev) => {
            const nextList = prev.filter(p => String(p.id) !== targetId && (!targetBarcode || String(p.barcode) !== targetBarcode));
            writeCatalogCache(nextList);
            try {
              localStorage.setItem(getStoreScopedCacheKey('askar_local_db_cache_Product'), JSON.stringify(nextList));
            } catch { }
            return nextList;
          });
        } else if (data.action === 'BULK_DELETE' && Array.isArray(data.deletedIds)) {
          const idSet = new Set(data.deletedIds.map(String));
          setProduceItems((prev) => {
            const filtered = prev.filter(p => !idSet.has(String(p.productId)));
            try { localStorage.setItem(PRODUCE_CACHE_KEY, JSON.stringify(filtered)); } catch { }
            return filtered;
          });
          setCatalog((prev) => {
            const nextList = prev.filter(p => !idSet.has(String(p.id)));
            writeCatalogCache(nextList);
            try {
              localStorage.setItem(getStoreScopedCacheKey('askar_local_db_cache_Product'), JSON.stringify(nextList));
            } catch { }
            return nextList;
          });
        } else if (data.payload) {
          const prod = mapDbRowToProduct(data.payload);
          setCatalog((prev) => {
            const idx = prev.findIndex(p => p.id === prod.id || (p.barcode && prod.barcode && p.barcode === prod.barcode));
            let nextList: Product[];
            if (idx !== -1) {
              nextList = [...prev];
              nextList[idx] = prod;
            } else {
              nextList = [prod, ...prev];
            }
            writeCatalogCache(nextList);
            try {
              localStorage.setItem(getStoreScopedCacheKey('askar_local_db_cache_Product'), JSON.stringify(nextList));
            } catch { }
            return nextList;
          });
        }
      }

      if (data.type === 'KHATA_CUSTOMER_CREATED' || data.type === 'KHATA_CUSTOMER_DELETED' || data.type === 'KHATA_BALANCE_UPDATED' || data.type === 'SALE_VOIDED' || data.type === 'KHATA_LEDGER_VOIDED') {
        loadCustomers();
      }

      if (data.type === 'REMOTE_SALE_THANK_YOU' && data.payload) {
        const p = data.payload;
        const amt = Number(p.total || 0);
        const label = p.isMess
          ? (p.groupName || 'MESS')
          : (p.customerName || '');
        // Update Sunmi 4.3" Customer Display (non-blocking — never clears cashier's active cart!)
        if (p.isMess) {
          CustomerDisplay.updateDisplay?.({
            text: `THANK YOU!\n${String(label).toUpperCase()}\n\nTOTAL: BD ${amt.toFixed(3)}\nSPLIT: BD ${Number(p.splitAmount || 0).toFixed(3)} / EA`
          }).catch(() => {});
        } else if (label && (p.paymentType === 'CREDIT' || p.paymentType === 'NFC_CREDIT')) {
          CustomerDisplay.updateDisplay?.({
            text: `THANK YOU, ${String(label).toUpperCase()}!\n\nPAID: BD ${amt.toFixed(3)}${p.newBalance !== null && p.newBalance !== undefined ? `\nNEW BALANCE: BD ${Number(p.newBalance).toFixed(3)}` : ''}`
          }).catch(() => {});
        } else {
          CustomerDisplay.updateDisplay?.({
            text: `THANK YOU!\nVISIT AGAIN\n\n${String(p.paymentType || 'PAID').replace('_', ' ')}: BD ${amt.toFixed(3)}`
          }).catch(() => {});
        }
        playThankYouVoice('SALE', undefined, label ? { name: label } : undefined);
        showToast(
          `🙏 Thank You! Phone Sale ${p.invoiceNo || ''} • BD ${amt.toFixed(3)}${label ? ` • ${label}` : ''} (${p.isMess ? 'MESS SPLIT' : String(p.paymentType || '').replace('_', ' ')})`,
          'success'
        );
        loadCustomers();
      }

      // ⚡ Owner Phone Confirmed Drawer Cash Payout (instant auto-pop!)
      if (data.type === 'REMOTE_DRAWER_CASH_APPROVED') {
        const amt = Number(data.amountBhd || 0);
        const sName = String(data.supplierName || 'Supplier');
        openCashDrawer({ reason: 'OWNER_REMOTE_APPROVAL' }).catch(() => {});
        showToast(
          `✅ Owner Approved Drawer Cash! Pay BD ${amt.toFixed(3)} to ${sName}${data.billNo ? ` (Inv #${data.billNo})` : ''}`,
          'success'
        );
      }

      // ✅ Owner Paid Supplier Outside (Bank / BenefitPay / Weekly Tab / Dispute)
      if (data.type === 'SUPPLIER_BILL_PAID' && data.status !== 'APPROVED_DRAWER_NOW') {
        const amt = Number(data.amountBhd || 0);
        const sName = String(data.supplierName || 'Supplier');
        const mLabel = String(data.paymentMethod || data.status || 'PAID').replace(/_/g, ' ');
        showToast(
          `✅ Owner ${mLabel}: ${sName} • BD ${amt.toFixed(3)}${data.paymentRef ? ` • Ref ${data.paymentRef}` : ''}`,
          'success'
        );
      }

      // ⚡ Owner Price Desk unlocked a held item — update catalog instantly!
      if (data.type === 'PRODUCT_PRICE_READY' && data.product) {
        const up = mapDbRowToProduct(data.product);
        setCatalog((prev) => {
          const next = [up, ...prev.filter((x) => x.id !== up.id)];
          writeCatalogCache(next);
          return next;
        });
        showToast(`✅ Price Ready: ${up.name} → BD ${Number(up.price || 0).toFixed(3)}`, 'success');
      }
    };
    window.addEventListener('master-ws-message', handleWsCatalogUpdate);
    return () => window.removeEventListener('master-ws-message', handleWsCatalogUpdate);
  }, []);

  // Fetch all customers for enrollment list
  const loadCustomers = async () => {
    try {
      const headers = { 'x-pos-client': 'store-pos', 'x-manager-pin': getManagerPin() };
      const targetBase = (apiBase && !apiBase.includes('askar-khata-pwa.vercel.app')) ? apiBase : getApiBaseUrl();
      const candidates = filterIsolatedApiCandidates([
        targetBase,
        'http://192.168.8.45:3000',
        'http://localhost:3000',
        DEFAULT_EDGE_API_URL
      ]);

      for (const url of candidates) {
        try {
          const res = await fetch(`${url}/api/customers`, { headers, signal: AbortSignal.timeout(4000) });
          if (res.ok) {
            const data = await res.json();
            const cList = Array.isArray(data) ? data : (data?.customers || data?.data || []);
            if (Array.isArray(cList) && cList.length > 0) {
              const nowTs = Date.now();
              lastCustomersSyncAtRef.current = nowTs;
              for (const c of cList) {
                if (c?.id) verifiedCustomerAtRef.current.set(String(c.id), nowTs);
              }
              buildCustomerCardIndex(cList);
              saveCustomerFastSnapshot(cList);
              setCustomersList(cList);
              return;
            }
          }
        } catch { }

        try {
          const res2 = await fetch(`${url}/khata/ledger`, { headers, signal: AbortSignal.timeout(4000) });
          if (res2.ok) {
            const data = await res2.json();
            const cList = (data && data.customers) || (Array.isArray(data) ? data : []);
            if (Array.isArray(cList) && cList.length > 0) {
              const nowTs = Date.now();
              lastCustomersSyncAtRef.current = nowTs;
              for (const c of cList) {
                if (c?.id) verifiedCustomerAtRef.current.set(String(c.id), nowTs);
              }
              buildCustomerCardIndex(cList);
              saveCustomerFastSnapshot(cList);
              setCustomersList(cList);
              return;
            }
          }
        } catch { }
      }
    } catch (e) {
      console.error("Failed to load customers:", e);
    }
  };

  // Non-blocking background live verification for cardless customer highlight (Layer 2 SWR)
  const refreshSingleCustomerLive = useCallback(async (custId: string): Promise<any | null> => {
    const cleanId = String(custId || '').trim();
    if (!cleanId) return null;
    try {
      const headers = { 'x-pos-client': 'store-pos', 'x-manager-pin': getManagerPin() };
      const targetBase = (apiBase && !apiBase.includes('askar-khata-pwa.vercel.app')) ? apiBase : getApiBaseUrl();
      const candidates = filterIsolatedApiCandidates([
        targetBase,
        'http://192.168.8.45:3000',
        'http://localhost:3000',
        DEFAULT_EDGE_API_URL
      ]);
      for (const url of candidates) {
        try {
          const res = await fetch(`${url}/api/customers/${encodeURIComponent(cleanId)}`, {
            headers,
            signal: AbortSignal.timeout(1200)
          });
          if (!res.ok) continue;
          const data = await res.json();
          const fresh = data?.customer || data;
          if (fresh && fresh.id) {
            verifiedCustomerAtRef.current.set(String(fresh.id), Date.now());
            upsertCustomerFastIndex(fresh);
            updateCustomersAcrossCarts(String(fresh.id), () => fresh);
            setCustomersList((prev) => prev.map((c: any) => (String(c.id) === String(fresh.id) ? fresh : c)));
            return fresh;
          }
        } catch {}
      }
    } catch {}
    return null;
  }, [apiBase, updateCustomersAcrossCarts]);

  // Eagerly pre-load customer directory on terminal startup
  useEffect(() => {
    loadCustomers();
  }, [apiBase]);

  // Keep KhataHubModal lazy on demand instead of pulling 269 KB during POS boot on Sunmi

  // Check Outbox Sync Status
  const [syncInfo, setSyncInfo] = useState<{ pendingCount: number; syncedCount: number } | null>(null);

  const checkSyncStatus = async () => {
    try {
      const res = await fetch(`${apiBase}/api/sync/status`);
      if (res.ok) {
        const data = await res.json();
        setSyncInfo(data);
      }
    } catch { }
  };

  useEffect(() => {
    checkSyncStatus();
    // Reduced from 15s → 60s: sync status indicator doesn't need near-realtime updates on Sunmi
    const interval = setInterval(checkSyncStatus, 60000);
    return () => clearInterval(interval);
  }, [apiBase]);

  // Bind a scanned UID to a customer
  const handleBindCard = async (customerId: string, uidToBind: string, depositAmount?: number) => {
    clearScan();
    const traceId = startTerminalTrace('nfc_bind');
    try {
      const res = await fetch(`${apiBase}/api/customers/${customerId}/bind-card`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-pos-client': 'store-pos'
        },
        body: JSON.stringify({
          cardUid: uidToBind,
          depositAmount: depositAmount !== undefined ? depositAmount : 3.000,
          card_deposit_amount: depositAmount !== undefined ? depositAmount : 3.000
        })
      });
      const data = await res.json();
      if (data && data.success) {
        logTerminalAction({
          eventType: 'NFC_CARD_BIND_OK',
          actionLabel: `NFC Card Bound [${uidToBind}] -> ${data.customer?.name || customerId}`,
          screen: viewMode,
          customerId,
          customerName: data.customer?.name || null,
          amount: depositAmount !== undefined ? depositAmount : 3.0,
          status: 'SUCCESS',
          traceId,
          details: { uid: uidToBind }
        });
        showToast(`✅ Card [${uidToBind}] successfully bound to ${data.customer?.name || 'customer'}!`, 'success');
        setBindingCustomerId(null);
        loadCustomers();
      } else {
        logTerminalAction({
          eventType: 'NFC_CARD_BIND_FAIL',
          actionLabel: `NFC Card Bind Failed [${uidToBind}]`,
          screen: viewMode,
          customerId,
          status: 'ERROR',
          traceId,
          details: { uid: uidToBind, error: data?.error || 'Unknown error' }
        });
        showToast(`❌ Binding failed: ${data && data.error ? data.error : 'Unknown error'}`, 'error');
      }
    } catch (err: any) {
      console.error(err);
      logTerminalAction({
        eventType: 'NFC_CARD_BIND_FAIL',
        actionLabel: `NFC Card Bind Network Error [${uidToBind}]`,
        screen: viewMode,
        customerId,
        status: 'ERROR',
        traceId,
        details: { uid: uidToBind, error: err?.message || 'Network error' }
      });
      showToast("❌ Error saving card binding to backend.", 'error');
    }
  };

  // Smart Multi-Cart NFC Router: stays on current checkout when busy & queues punched card in background tab
  const applySmartNfcCustomer = useCallback((cust: any, options?: { focusOnTap?: boolean }) => {
    const res = attachNfcCustomerSmart(cust, {
      focusOnTap: options?.focusOnTap,
      isPaymentOpen: showPaymentModal
    });

    if (res.action === 'FULL_CONFLICT' && res.previousCustomer) {
      setNfcConflictPrompt({
        scannedCustomer: cust,
        previousCustomer: res.previousCustomer
      });
      showToast(`⚠️ All 4 carts are occupied — choose how to assign ${cust.name}`, 'info');
      return false;
    }

    if (!res.stayedPut && (res.action === 'PARKED_NEW' || res.action === 'REUSED_EMPTY') && showPaymentModal) {
      setShowPaymentModal(false);
    }

    const bal = Number(cust.personalBalance ?? cust.currentBalance ?? cust.balance ?? 0);
    const rawLim = Number(cust.creditLimit ?? cust.credit_limit);
    const lim = rawLim > 0 ? rawLim : 30.0;

    if (res.stayedPut) {
      showToast(`💳 Queued ${cust.name} in ${res.tabName} — tap tab when ready (BD ${bal.toFixed(3)})`, 'info');
    } else if (res.action === 'RESUMED') {
      showToast(`🛒 Resumed ${cust.name}'s ${res.tabName} (Balance: BD ${bal.toFixed(3)})`, 'success');
    } else if (res.action === 'PARKED_NEW' || res.action === 'REUSED_EMPTY') {
      const prevName = res.previousCustomer?.name || 'Previous Cart';
      showToast(`🛒 Parked ${prevName} → Opened ${res.tabName} for ${cust.name}`, 'success');
    } else if (bal > lim) {
      showToast(`⚠️ Warning: ${cust.name} has exceeded Khata limit (Owed: BD ${bal.toFixed(3)} / Limit: BD ${lim.toFixed(3)})`, 'error');
    } else if (cust.hasMessGroup && cust.isDual) {
      showToast(`💳 ${cust.name} (Personal) & 👥 ${cust.group_name} linked!`, 'success');
    } else if (cust.isMess) {
      showToast(`👥 Linked to Mess Group: ${cust.group_name} (${cust.members?.length || 0} members)`, 'success');
    } else {
      showToast(`💳 Linked to ${cust.name} (Khata Balance: BD ${bal.toFixed(3)})`, 'success');
    }
    return true;
  }, [attachNfcCustomerSmart, showPaymentModal, showToast]);

  // Dedupe ref for relaying Sunmi customer barcode/QR/NFC reads to walk-around /mpos
  const lastPhoneRelayRef = useRef<{ id: string; at: number }>({ id: '', at: 0 });
  const relayCustomerToPhone = useCallback((cust: any, rawCode: string) => {
    try {
      const custKey = String(cust?.id || rawCode || '').trim();
      if (!custKey) return;
      const now = Date.now();
      if (lastPhoneRelayRef.current.id === custKey && now - lastPhoneRelayRef.current.at < 2500) return;
      lastPhoneRelayRef.current = { id: custKey, at: now };
      const primaryBase = getApiBaseUrl() || apiBase || DEFAULT_EDGE_API_URL;
      if (!primaryBase || primaryBase.includes('workers.dev')) return;
      fetch(`${primaryBase}/api/nfc/relay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-terminal-id': 'T1' },
        body: JSON.stringify({
          tag_id: String(cust?.cardUid || cust?.nfcCardId || rawCode || custKey),
          customer: cust,
          terminalId: 'T1',
          source: 'SUNMI_SCAN'
        })
      }).catch(() => {});
    } catch {}
  }, [apiBase]);

  // Lookup customer by Card UID, Customer ID, or Digital Khata Pass QR Code (Instant non-blocking response)
  const fetchCustomerByCard = async (uid: string, traceId?: string | null) => {
    clearScan();
    const rawTarget = uid.trim();
    const cleanTarget = extractCustomerLookupToken(rawTarget);
    const activeTrace = traceId || startTerminalTrace('nfc');

    // 0. O(1) Microsecond Hash Index Fast Path (supports cardUid, nfcCardId, nfc_card_id, phone, CPR & cold snapshot)
    const localMatch =
      findCustomerFast(cleanTarget, customersList) ||
      (rawTarget !== cleanTarget ? findCustomerFast(rawTarget, customersList) : null);
    if (localMatch) {
      logTerminalAction({
        eventType: 'NFC_LOOKUP_MATCHED',
        actionLabel: `NFC Matched (FastPath) -> ${localMatch.name || localMatch.group_name || localMatch.id}`,
        screen: viewMode,
        customerId: localMatch.id || null,
        customerName: localMatch.name || null,
        messId: localMatch.mess_id || (localMatch.isMess ? localMatch.id : null),
        messName: localMatch.group_name || null,
        amount: Number(localMatch.personalBalance ?? localMatch.balance ?? 0),
        status: 'SUCCESS',
        traceId: activeTrace,
        details: { uid: cleanTarget, source: 'LOCAL_FAST_INDEX' }
      });
      try { playNfcChime(); } catch { }
      try { void playWelcomeVoice(localMatch, { delayMs: 0 }); } catch { }
      applySmartNfcCustomer(localMatch);
      relayCustomerToPhone(localMatch, cleanTarget);

      // Immediate background re-fetch from primary server scoped strictly by customer ID across all tabs
      const primaryBase = getApiBaseUrl() || apiBase || DEFAULT_EDGE_API_URL;
      fetch(`${primaryBase}/api/customers/${encodeURIComponent(localMatch.id)}`, {
        headers: { 'x-pos-client': 'store-pos' },
        signal: AbortSignal.timeout(2000)
      }).then(r => r.ok ? r.json() : null).then(fresh => {
        if (fresh && (fresh.id || fresh.name)) {
          const activeCust = fresh.customer || fresh.data || fresh;
          if (activeCust?.id) verifiedCustomerAtRef.current.set(String(activeCust.id), Date.now());
          upsertCustomerFastIndex(activeCust);
          refreshCustomerAcrossCarts(activeCust);
          setCustomersList(prev => prev.map(c => c.id === activeCust.id ? { ...c, ...activeCust } : c));
        }
      }).catch(() => { });
      return;
    }

    try {
      const primaryBase = getApiBaseUrl() || apiBase || DEFAULT_EDGE_API_URL;
      const candidates = filterIsolatedApiCandidates([
        primaryBase,
        primaryBase !== DEFAULT_EDGE_API_URL ? DEFAULT_EDGE_API_URL : ''
      ]);

      let foundCust: any = null;
      for (const base of candidates) {
        try {
          // Single high-speed lookup by card UID (Fast 1.8s timeout)
          const res = await fetch(`${base}/api/customers/by-card/${encodeURIComponent(cleanTarget)}`, {
            headers: { 'x-pos-client': 'store-pos' },
            signal: AbortSignal.timeout(1800)
          });
          if (res.ok) {
            const custData = await res.json();
            const activeCust = custData.customer || custData.data || custData;
            if (activeCust && (activeCust.id || activeCust.name)) {
              foundCust = activeCust;
              // Cache in local memory list for 0ms subsequent scans
              setCustomersList((prev) => {
                if (!prev) return [activeCust];
                const exists = prev.some((c: any) => c.id === activeCust.id);
                return exists ? prev.map((c: any) => c.id === activeCust.id ? activeCust : c) : [...prev, activeCust];
              });
              break;
            }
          } else if (res.status === 404) {
            // Card explicitly not registered on server: stop querying redundant endpoints
            break;
          }
        } catch { }
      }

      if (foundCust) {
        const activeCust = foundCust;
        logTerminalAction({
          eventType: 'NFC_LOOKUP_MATCHED',
          actionLabel: `NFC Matched (Server) -> ${activeCust.name || activeCust.group_name || activeCust.id}`,
          screen: viewMode,
          customerId: activeCust.id || null,
          customerName: activeCust.name || null,
          messId: activeCust.mess_id || (activeCust.isMess ? activeCust.id : null),
          messName: activeCust.group_name || null,
          amount: Number(activeCust.personalBalance ?? activeCust.balance ?? 0),
          status: 'SUCCESS',
          traceId: activeTrace,
          details: { uid: cleanTarget, source: 'SERVER_API' }
        });
        if (activeCust?.id) verifiedCustomerAtRef.current.set(String(activeCust.id), Date.now());
        upsertCustomerFastIndex(activeCust);
        try { playNfcChime(); } catch { }
        try { void playWelcomeVoice(activeCust, { delayMs: 0 }); } catch { }
        applySmartNfcCustomer(activeCust);
        relayCustomerToPhone(activeCust, cleanTarget);
      } else {
        logTerminalAction({
          eventType: 'NFC_LOOKUP_NOT_FOUND',
          actionLabel: `NFC Card Not Registered [${cleanTarget}]`,
          screen: viewMode,
          status: 'WARN',
          traceId: activeTrace,
          details: { uid: cleanTarget, rawTarget }
        });
        showToast(`⚠️ Card/Pass [${cleanTarget}] is not linked to any customer.`, 'info');
      }
    } catch (err: any) {
      console.error("Card lookup failed:", err);
      logTerminalAction({
        eventType: 'NFC_LOOKUP_ERROR',
        actionLabel: `NFC Server Lookup Failed [${cleanTarget}]`,
        screen: viewMode,
        status: 'ERROR',
        traceId: activeTrace,
        details: { uid: cleanTarget, error: err?.message || 'Network unreachable' }
      });
      showToast("❌ Could not reach backend server.", 'error');
    }
  };

  // ✅ Unified Single Authoritative NFC Pipeline Hook (Single network call & chime per tap)
  const fetchCustomerByCardRef = useRef(fetchCustomerByCard);
  const handleBindCardRef = useRef(handleBindCard);
  const activeCartTabRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    fetchCustomerByCardRef.current = fetchCustomerByCard;
    handleBindCardRef.current = handleBindCard;
  });

  const lastLookupRef = useRef<{ uid: string; at: number }>({ uid: '', at: 0 });
  const handleKhataLookup = useCallback((cleanUid: string) => {
    const now = Date.now();
    if (lastLookupRef.current.uid === cleanUid && now - lastLookupRef.current.at < 250) {
      return;
    }
    lastLookupRef.current = { uid: cleanUid, at: now };
    console.log("📡 [Unified NFC Reader]:", cleanUid);
    setLastDetectedUid(cleanUid);
    const traceId = startTerminalTrace('nfc');
    logTerminalAction({
      eventType: 'NFC_TAP_DETECTED',
      actionLabel: `NFC Card Tap [${cleanUid}]`,
      screen: showKhataHubRef.current ? 'khata_hub' : viewMode,
      amount: total,
      status: 'INFO',
      traceId,
      details: { uid: cleanUid, itemCount: cart.length }
    });

    // If Khata Hub is open, let Khata Hub handle the scan internally (enrollment or settlement)
    if (showKhataHubRef.current) {
      return;
    }

    // If Customer Drawer is open, attach scanned UID to new customer form
    if (showCustomersModal) {
      setNewCustCardUid(cleanUid);
      showToast(`💳 NFC Card Detected: ${cleanUid}`, 'info');
      return;
    }

    if (bindingCustomerId) {
      // FLOW 2: ENROLLMENT - Manager is binding card to customer
      handleBindCardRef.current(bindingCustomerId, cleanUid);
    } else {
      // FLOW 1: TAP-TO-PAY - Customer taps card at register
      fetchCustomerByCardRef.current(cleanUid, traceId);
    }
    // Do NOT stop scanning: keep NFC antenna continuously active
  }, [showCustomersModal, bindingCustomerId, showToast]);

  const handleNfcUnavailable = useCallback(() => {
    // Desktop / Laptop: Web NFC is mobile-only; cloud relay poller and USB wedge scanner run in background.
    console.info("ℹ️ [Desktop POS]: Physical Web NFC not present; Cloud Relay & USB Wedge active.");
  }, []);

  const { isScanning: isNfcReaderScanning, nfcError } = useNfcReader(
    handleKhataLookup,
    handleNfcUnavailable
  );

  // Zero-Touch Speed Workflow: Always receive hardware NFC card taps directly without touching any button
  useEffect(() => {
    const handleZeroTouchScan = (e: any) => {
      if (e?.detail?.isRelayed || e?.detail?.fromRelay) return;
      const rawId = e?.detail?.nfcId || e?.detail?.tag_id || e?.detail;
      if (typeof rawId === 'string' && rawId.trim()) {
        const cleanUid = rawId.replace(/[:\-]/g, '').toUpperCase();
        console.log('⚡ [Zero-Touch Hardware NFC Scan]:', cleanUid);
        handleKhataLookup(cleanUid);
      }
    };

    window.addEventListener('sunmi-nfc-scan', handleZeroTouchScan);
    window.addEventListener('sunmi-nfc-broadcast', handleZeroTouchScan);
    return () => {
      window.removeEventListener('sunmi-nfc-scan', handleZeroTouchScan);
      window.removeEventListener('sunmi-nfc-broadcast', handleZeroTouchScan);
    };
  }, [handleKhataLookup]);

  const simulateScan = useCallback((mockUid?: string) => {
    const uid = mockUid || '04A1B2C3D4';
    handleKhataLookup(uid);
  }, [handleKhataLookup]);

  const addToCart = (product: Product, quantity = 1): boolean => {
    // Counter Safety Guard: never allow BD 0.000 or PRICE_PENDING items into active basket!
    const effPrice = Number((product as any).sellingPrice ?? product.price ?? 0);
    const isPending = String((product as any).priceStatus || '').toUpperCase() === 'PRICE_PENDING';
    if (!isReturnMode && (isPending || effPrice <= 0)) {
      showToast(`Price Needed: "${product.name}" held for Owner Price Desk. Keep scanning other items!`, 'error');
      fetch(`${apiBase}/api/products/${encodeURIComponent(product.id)}/hold-for-pricing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ terminalId: 'T1' })
      }).catch(() => {});
      return false;
    }
    // Unlimited Stock Mode: Stock limits bypassed for Khata transactions
    setLastScannedProductId(product.id);
    useCartStore.getState().addItem(product as any, Math.abs(quantity), isReturnMode);
    return true;
  };

  // Assign / Bind or Unbind Barcode to a Product
  const handleBindBarcode = async (productId: string, barcodeToBind: string) => {
    const cleanBarcode = barcodeToBind.trim();
    const product = catalog.find((p) => p.id === productId);
    if (cleanBarcode && isForbiddenProductBarcode(cleanBarcode)) {
      showToast('🚫 Cannot bind a Customer Pass / Badge or Receipt Invoice onto a Product barcode.', 'error');
      return;
    }
    let managerPin = getManagerPin();
    if (!managerPin) {
      const pinInput = (window.prompt('🔒 Manager Authorization Required to Modify Barcodes\nEnter 4-digit PIN:') || '').trim();
      if (!pinInput) {
        showToast('❌ Manager authorization required to bind barcode', 'error');
        return;
      }
      const auth = await verifyManagerPinAsync(pinInput, apiBase);
      if (!auth.authorized) {
        showToast(auth.error || '❌ Invalid Manager PIN', 'error');
        return;
      }
      managerPin = pinInput;
    }
    try {
      const res = await fetch(`${apiBase}/api/products/${productId}/bind-barcode`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-manager-pin': managerPin,
          'x-pos-client': 'store-pos'
        },
        body: JSON.stringify({ barcode: cleanBarcode })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        if (!cleanBarcode) {
          showToast(`🗑️ Barcode unassigned from "${product?.name || 'product'}"`, 'info');
        } else {
          showToast(`✅ Barcode [${cleanBarcode}] assigned to "${data.product?.name || product?.name || 'product'}"!`, 'success');
        }
        setBindingProductId(null);
        setUnassignedBarcode(null);
        setManualBarcodeAssignInput('');
        await fetchCatalog();
      } else {
        showToast(`❌ ${data.error || 'Failed to assign barcode'}`, 'error');
      }
    } catch (err) {
      console.error(err);
      showToast("❌ Network error assigning barcode.", 'error');
    }
  };

  const handleScaleBarcodeCandidate = useCallback((rawBarcode: string): boolean => {
    const scaleParsed = parseScaleBarcode(rawBarcode, 3);
    if (!scaleParsed.isScaleBarcode) return false;
    const matchedProduct = findProductByPLU(catalog, scaleParsed);
    if (!matchedProduct) {
      setUnassignedBarcode(rawBarcode);
      showToast(
        `⚠️ Deli Scale PLU [${scaleParsed.plu}] (${scaleParsed.formattedValue} ${scaleParsed.type === 'WEIGHT' ? 'kg' : 'BD'}) not registered.`,
        'info'
      );
      setShowPosAddModal(true);
      return true;
    }

    let unitSellingPrice = matchedProduct.price ?? (matchedProduct as any).sellingPrice;
    let displayName = matchedProduct.name;
    let weightKg: number | undefined;
    if (scaleParsed.type === 'WEIGHT') {
      weightKg = scaleParsed.extractedValue || 0;
      unitSellingPrice = Number((weightKg * (matchedProduct.price || (matchedProduct as any).sellingPrice || 1)).toFixed(3));
      displayName = `${matchedProduct.name} (${weightKg.toFixed(3)} kg)`;
    } else {
      unitSellingPrice = scaleParsed.extractedValue || matchedProduct.price || (matchedProduct as any).sellingPrice;
      displayName = `${matchedProduct.name} (Scale Pack BD ${unitSellingPrice.toFixed(3)})`;
    }

    const scaleCartItem: Product = {
      ...matchedProduct,
      id: `${matchedProduct.id}_scale_${rawBarcode}`,
      productId: matchedProduct.id,
      name: displayName,
      price: unitSellingPrice,
      barcode: rawBarcode,
      isScaleItem: true,
      scaleWeight: weightKg
    };
    setLastScannedProductId(scaleCartItem.id);
    addToCart(scaleCartItem);
    setUnassignedBarcode(null);
    showToast(
      `🥩 Scale Item: ${displayName} [PLU: ${scaleParsed.plu}] -> BD ${unitSellingPrice.toFixed(3)}`,
      'success'
    );
    return true;
  }, [catalog, showToast]);

  // Hardware Barcode Scan Handler (Triggered by the SUNMI 50ms speed trap or scanner input)
  const handleBarcodeScan = (scannedBarcode: string) => {
    const cleanCode = scannedBarcode.trim();
    if (!cleanCode) return;
    setLastScannedBarcode(cleanCode);

    // MODE 0: RECEIVING DRAWER BARCODE AUDIT
    if (showReceivingDrawer && receivingScanCallbackRef.current) {
      const handled = receivingScanCallbackRef.current(cleanCode);
      if (handled) return;
    }

    // If Refund Modal is already open, do not trigger main screen checkout interception
    if (showRefundModal) {
      return;
    }

    // MODE 1: BARCODE ASSIGNMENT MODE
    // Manager/cashier clicked "Assign Barcode" on a product and is now pulling the hardware scanner trigger
    if (bindingProductId) {
      handleBindBarcode(bindingProductId, cleanCode);
      return;
    }

    // MODE 1.5 & 1.6: Canonical Scan Namespace Check (Receipts vs Unambiguous Customer Badges)
    const explicit = classifyExplicitScanToken(cleanCode);
    if (explicit.kind === 'RECEIPT_INVOICE') {
      const activeShift =
        shiftId ||
        (typeof localStorage !== 'undefined'
          ? localStorage.getItem('active_shift_id') || localStorage.getItem('askar_shift_id')
          : null);
      const confirmed = window.confirm(
        `🧾 Scanned Return Receipt: #${cleanCode}\n\nDo you want to process an automated refund for this transaction?`
      );
      if (confirmed) {
        const enteredPin = window.prompt("MANAGER AUTHORIZATION REQUIRED\nEnter PIN to process refund:");
        if (!enteredPin) {
          showToast("Refund cancelled: Manager PIN required.", "info");
          return;
        }

        processSecureRefund(cleanCode, enteredPin, {
          shiftId: activeShift,
          reason: 'CUSTOMER_RETURN',
          destination: 'CASH',
        }).then(async (res) => {
          await printRefundReceipt(cleanCode, res);
          showToast(`↩️ Refund processed for Invoice #${cleanCode}`, 'success');
        }).catch((err) => {
          showToast(`Refund Failed: ${err.message}`, 'error');
        });
      }
      return;
    }

    if (explicit.kind === 'CUSTOMER_BADGE') {
      fetchCustomerByCard(explicit.normalizedToken);
      return;
    }

    // MODE 2: CHECKOUT RING-UP MODE (Products ALWAYS take priority before phone/legacy 29 fallback!)
    // 2A: Check for Scale/Deli Variable Measure Barcode (Prefixes 20, 21, 22)
    if (handleScaleBarcodeCandidate(cleanCode)) {
      return;
    }

    // 2B: Standard Barcode or PLU Short Code Lookup
    // Microsecond O(1) in-memory fast-path lookup (< 0.005ms)
    let product: any = lookupProductFast(cleanCode);
    if (!product) {
      product = catalog.find(
        (p) =>
          (p.barcode && p.barcode.toLowerCase() === cleanCode.toLowerCase()) ||
          p.id.toLowerCase() === cleanCode.toLowerCase() ||
          (p.plu_code && String(p.plu_code).trim().toLowerCase() === cleanCode.toLowerCase()) ||
          ((p as any).pluCode && String((p as any).pluCode).trim().toLowerCase() === cleanCode.toLowerCase()) ||
          p.name.toLowerCase() === cleanCode.toLowerCase()
      );
    }

    // Also match against produceItems by PLU / short code
    if (!product && produceItems && produceItems.length > 0) {
      const matchProduce = produceItems.find(
        (pi) => pi.code && pi.code.trim().toLowerCase() === cleanCode.toLowerCase()
      );
      if (matchProduce) {
        product = catalog.find((p) => p.id === matchProduce.productId) || {
          id: matchProduce.productId || `prod_${matchProduce.code}`,
          name: matchProduce.name,
          name_ar: matchProduce.nameAr,
          price: matchProduce.pricePerKg,
          sellingPrice: matchProduce.pricePerKg,
          unitCost: matchProduce.pricePerKg * 0.7,
          purchasePrice: matchProduce.pricePerKg * 0.7,
          barcode: matchProduce.barcode || matchProduce.code,
          plu_code: matchProduce.code,
          category: matchProduce.category || 'PRODUCE',
          stockQuantity: 9999,
          vatRate: 0,
          isScaleItem: true,
          is_weighed_item: 1
        } as any;
      }
    }

    if (product) {
      setLastScannedProductId(product.id);
      handleItemSelection(product);
      setUnassignedBarcode(null);
      if (!product.isScaleItem && !(product as any).is_weighed_item) {
        showToast(`🏷️ Scanned: ${product.name} (BD ${(product.price ?? (product as any).sellingPrice).toFixed(3)})`, 'success');
      }
    } else {
      // Barcode not in local product catalog: check in-memory customer fast index (phone, CPR, cardUid, legacy 29...) then server
      const lookupToken = extractCustomerLookupToken(cleanCode);
      const localCustomerHit = findCustomerFast(lookupToken, customersList) || findCustomerFast(cleanCode, customersList);
      if (localCustomerHit) {
        fetchCustomerByCard(localCustomerHit.id);
        return;
      }

      fetch(`${apiBase}/api/customers/by-card/${encodeURIComponent(lookupToken || cleanCode)}`, {
        headers: { 'x-pos-client': 'store-pos' },
        signal: AbortSignal.timeout(500)
      })
        .then(async (res) => {
          if (res.ok) {
            const custData = await res.json();
            const activeCust = custData.customer || custData.data || custData;
            if (activeCust && (activeCust.id || activeCust.name)) {
              console.log("💳 [Barcode Scan Matched Customer]:", activeCust.name);
              fetchCustomerByCard(activeCust.id || lookupToken);
              return;
            }
          }
          // Not a customer -> Truly an unassigned retail barcode
          setUnassignedBarcode(cleanCode);
          showToast(`⚠️ Unassigned Barcode: [${cleanCode}]. Quick Add triggered.`, 'info');
          setShowPosAddModal(true);
        })
        .catch(() => {
          setUnassignedBarcode(cleanCode);
          showToast(`⚠️ Unassigned Barcode: [${cleanCode}]. Quick Add triggered.`, 'info');
          setShowPosAddModal(true);
        });
    }
  };

  // Intercept events from headless useBarcodeWedge (Decoupled from top-level React render cycle)
  useEffect(() => {
    const handleScanSuccess = (e: any) => {
      const prod = e?.detail?.product;
      if (prod) {
        setLastScannedProductId(prod.id);
        setUnassignedBarcode(null);
        showToast(`🏷️ Scanned: ${prod.name} (BD ${Number(prod.price ?? prod.sellingPrice ?? 0).toFixed(3)})`, 'success');
      }
    };

    const handleCustomerBarcodeScan = (e: any) => {
      const { customerId, rawCode } = e?.detail || {};
      const target = customerId || rawCode;
      if (target) {
        console.log("💳 [Dedicated Customer Barcode Intercepted]:", target);
        fetchCustomerByCard(target);
      }
    };

    const handleScanMiss = async (e: any) => {
      const code = e?.detail?.scannedCode;
      if (!code) return;

      // When Khata Hub or other modal is open, NEVER hijack cashier context with Quick Add Product
      if (showKhataHubRef.current) {
        console.log("Khata Hub is active; skipping barcode scan miss for Quick Add");
        return;
      }

      const rawClean = String(code).trim();
      if (handleScaleBarcodeCandidate(rawClean)) {
        return;
      }

      const cleanCode = extractCustomerLookupToken(rawClean);
      const localCustMatch = findCustomerFast(rawClean, customersList) || findCustomerFast(cleanCode, customersList);
      if (localCustMatch) {
        console.log("💳 [Barcode Scan Matched Customer in Memory]:", localCustMatch.name);
        fetchCustomerByCard(localCustMatch.id);
        return;
      }

      const explicit = classifyExplicitScanToken(rawClean);
      if (explicit.kind === 'CUSTOMER_BADGE') {
        fetchCustomerByCard(explicit.normalizedToken);
        return;
      }

      // Check server API for customer match before showing Quick Add!
      // This checks customer phone, CPR, card UID, or Khata pass against SQL/Cloudflare
      try {
        const res = await fetch(`${apiBase}/api/customers/by-card/${encodeURIComponent(cleanCode)}`, {
          headers: { 'x-pos-client': 'store-pos' },
          signal: AbortSignal.timeout(600)
        });
        if (res.ok) {
          const custData = await res.json();
          const activeCust = custData.customer || custData.data || custData;
          if (activeCust && (activeCust.id || activeCust.name)) {
            console.log("💳 [Server Confirmed Customer on Scan Miss]:", cleanCode, activeCust.name);
            fetchCustomerByCard(activeCust.id || cleanCode);
            return;
          }
        }
      } catch (err) {
        console.warn("Card check on scan miss error:", err);
      }

      // Truly an unassigned retail merchandise product -> open Quick Add
      setUnassignedBarcode(code);
      showToast(`⚠️ Unassigned Barcode: [${code}]. Quick Add triggered.`, 'info');
      setShowPosAddModal(true);
    };

    const handleReceiptScan = (e: any) => {
      const cleanCode = e?.detail;
      if (!cleanCode) return;
      const activeShift =
        shiftId ||
        (typeof localStorage !== 'undefined'
          ? localStorage.getItem('active_shift_id') || localStorage.getItem('askar_shift_id')
          : null);
      const confirmed = window.confirm(
        `🧾 Scanned Return Receipt: #${cleanCode}\n\nDo you want to process an automated refund for this transaction?`
      );
      if (confirmed) {
        const enteredPin = window.prompt("MANAGER AUTHORIZATION REQUIRED\nEnter PIN to process refund:");
        if (!enteredPin) {
          showToast("Refund cancelled: Manager PIN required.", "info");
          return;
        }

        processSecureRefund(cleanCode, enteredPin, {
          shiftId: activeShift,
          reason: 'CUSTOMER_RETURN',
          destination: 'CASH',
        }).then(async (res) => {
          await printRefundReceipt(cleanCode, res);
          showToast(`↩️ Refund processed for Invoice #${cleanCode}`, 'success');
        }).catch((err) => {
          showToast(`Refund Failed: ${err.message}`, 'error');
        });
      }
    };

    const handleRawHardwareScan = (e: any) => {
      const cleanCode = e?.detail;
      if (!cleanCode) return;
      setLastScannedBarcode(cleanCode);

      // Check receiving drawer
      if (showReceivingDrawer && receivingScanCallbackRef.current) {
        const handled = receivingScanCallbackRef.current(cleanCode);
        if (handled) {
          e.preventDefault?.();
          return;
        }
      }

      // Check barcode assignment mode
      if (bindingProductId) {
        e.preventDefault?.();
        handleBindBarcode(bindingProductId, cleanCode);
      }
    };

    window.addEventListener('barcode-scan-success', handleScanSuccess);
    window.addEventListener('barcode-scan-miss', handleScanMiss);
    window.addEventListener('customer-barcode-scanned', handleCustomerBarcodeScan);
    window.addEventListener('receipt-barcode-scanned', handleReceiptScan);
    window.addEventListener('hardware-barcode-scan', handleRawHardwareScan);

    const handleCustomerAtCounterEvent = (e: any) => {
      const arrived = e?.detail?.customer || e?.detail;
      const itemId = e?.detail?.id || arrived?._beaconId;
      if (arrived) {
        const tagged = itemId ? { ...arrived, _beaconId: itemId } : arrived;
        setCustomerAtCounter(tagged);
      }
    };
    const handleCounterQueueSyncEvent = (e: any) => {
      const list = Array.isArray(e?.detail?.queue) ? e.detail.queue : [];
      setCounterQueue(list);
      if (list.length > 0 && list[0]?.customer) {
        setCustomerAtCounter((prev: any) => {
          if (prev && list.some((q: any) => q.customer?.id === prev.id)) return prev;
          return { ...list[0].customer, _beaconId: list[0].id };
        });
      } else {
        setCustomerAtCounter(null);
      }
    };
    const handleFreezeChangedEvent = (e: any) => {
      const d = e?.detail;
      if (!d?.customerId) return;
      const nextFrozen = Boolean(d.isFrozen);
      const patchCust = (c: any) => ({
        ...c,
        isFrozen: nextFrozen,
        is_frozen: nextFrozen ? 1 : 0,
        is_active: nextFrozen ? 0 : 1,
        isActive: !nextFrozen
      });
      updateCustomersAcrossCarts(d.customerId, patchCust);
      setCustomersList((prev) => prev.map((c) => (c.id === d.customerId ? patchCust(c) : c)));
      showToast(
        nextFrozen
          ? `🔒 Khata FROZEN for ${d.customerName || 'customer'} (${d.freezeReason || 'Security Lock'})`
          : `🔓 Khata UNLOCKED for ${d.customerName || 'customer'}`,
        nextFrozen ? 'error' : 'success'
      );
    };
    window.addEventListener('customer-at-counter', handleCustomerAtCounterEvent);
    window.addEventListener('counter-queue-sync', handleCounterQueueSyncEvent);
    window.addEventListener('customer-freeze-changed', handleFreezeChangedEvent);

    return () => {
      window.removeEventListener('barcode-scan-success', handleScanSuccess);
      window.removeEventListener('barcode-scan-miss', handleScanMiss);
      window.removeEventListener('customer-barcode-scanned', handleCustomerBarcodeScan);
      window.removeEventListener('receipt-barcode-scanned', handleReceiptScan);
      window.removeEventListener('hardware-barcode-scan', handleRawHardwareScan);
      window.removeEventListener('customer-at-counter', handleCustomerAtCounterEvent);
      window.removeEventListener('counter-queue-sync', handleCounterQueueSyncEvent);
      window.removeEventListener('customer-freeze-changed', handleFreezeChangedEvent);
    };
  }, [bindingProductId, showReceivingDrawer, shiftId, showToast, handleBindBarcode, updateCustomersAcrossCarts]);

  // Decoupled Hardware Barcode Scanner Hook: unified via useBarcodeWedge in App.tsx
  // (useBarcodeScanner removed to prevent duplicate event listeners and double item scans)


  // Bahrain NBR Compliant Cart Totals provided directly by useCheckoutProcessor
  const subtotal = cartTotals.subtotal;
  const vat = cartTotals.totalVat;
  const total = cartTotals.finalTotal;

  // Unified Master Host resolution via Sovereign Cloudflare Edge
  const masterIp = getServerIp();

  // 📡 Decoupled Network & Offline Synchronization Hook with Cloud DR Fallback:
  // Handles WebSocket connection, 10s auto-sync polling loop, 60s outage watchdog, and CRDT Khata balance sync
  const {
    showDrPrompt,
    isCloudModeActive,
    setIsCloudModeActive,
    activeApiBase
  } = useNetworkSync(masterIp, useCallback((data: any) => {
    if (data.type === 'KHATA_BALANCE_UPDATED' && data.customerId) {
      const delta = Number(data.delta) || 0;
      const directBalance = data.balance !== undefined ? Number(data.balance) : null;
      const directPersonal = data.personalBalance !== undefined ? Number(data.personalBalance) : null;
      const directMessShare = data.messShare !== undefined ? Number(data.messShare) : null;

      // 1. Update matching customer across all parked & active carts
      updateCustomersAcrossCarts(data.customerId, (prev) => {
        const oldBal = Number(prev.currentBalance ?? prev.balance ?? 0);
        const newBal = directBalance !== null ? directBalance : Number((oldBal + delta).toFixed(3));
        const newPersonal = directPersonal !== null
          ? directPersonal
          : (prev.personalBalance !== undefined ? Math.max(0, Number((Number(prev.personalBalance) + delta).toFixed(3))) : newBal);
        return {
          ...prev,
          currentBalance: newBal,
          balance: newBal,
          personalBalance: newPersonal,
          messShare: directMessShare !== null ? directMessShare : (prev as any)?.messShare
        };
      });

      // 2. Update cached customers list
      setCustomersList((prev) =>
        prev.map((c) => {
          if (c.id === data.customerId) {
            const oldBal = Number(c.currentBalance ?? c.balance ?? 0);
            const newBal = directBalance !== null ? directBalance : Number((oldBal + delta).toFixed(3));
            const newPersonal = directPersonal !== null
              ? directPersonal
              : (c.personalBalance !== undefined ? Math.max(0, Number((Number(c.personalBalance) + delta).toFixed(3))) : newBal);
            return {
              ...c,
              currentBalance: newBal,
              balance: newBal,
              personalBalance: newPersonal,
              messShare: directMessShare !== null ? directMessShare : (c as any)?.messShare
            };
          }
          return c;
        })
      );
    }

    if (data.type === 'CUSTOMER_AT_COUNTER' && data.customer) {
      const arrivedCustomer = data.id ? { ...data.customer, _beaconId: data.id } : data.customer;
      setCustomerAtCounter(arrivedCustomer);
      showToast(`🟢 ${arrivedCustomer.name} is at Counter 1! [Press F4 to Link]`, 'success');
      try {
        playNfcChime();
        void playWelcomeVoice(arrivedCustomer, { delayMs: 140 });
      } catch { }
    }

    if (data.type === 'VOICE_PACK_UPDATED') {
      if (data.customerId) {
        void refreshVoiceClipForCustomer(String(data.customerId));
      } else {
        void syncVoicePackInBackground({ force: true });
      }
    }
  }, [showToast]), { enableTransport: false });

  useEffect(() => {
    const unsub = subscribeVoiceActivity(setVoiceActivity);
    const armHandler = () => armAudioKeepWarm();
    window.addEventListener('pointerdown', armHandler, { once: true, passive: true });
    window.addEventListener('keydown', armHandler, { once: true, passive: true });
    const timer = setTimeout(() => { void syncVoicePackInBackground(); }, 1500);
    return () => {
      unsub();
      clearTimeout(timer);
      window.removeEventListener('pointerdown', armHandler);
      window.removeEventListener('keydown', armHandler);
    };
  }, []);

  // Dynamically synchronize active API base when cloud mode toggles
  useEffect(() => {
    setApiBase(getApiBaseUrl());
  }, [isCloudModeActive, activeApiBase]);

  // Secondary Customer Display Initialization & Availability Check
  useEffect(() => {
    CustomerDisplay.isAvailable?.()
      .then((res) => setCustomerScreenReady(res.available))
      .catch(() => setCustomerScreenReady(false));
  }, []);

  // Project cart & running total to Customer Display on second screen
  const telemetryCtxRef = useRef({
    screen: 'pos',
    customerId: null as string | null,
    customerName: null as string | null,
    messId: null as string | null,
    messName: null as string | null,
    amount: 0,
    itemCount: 0
  });
  telemetryCtxRef.current = {
    screen: showCreditCheckoutModal
      ? 'credit_checkout_modal'
      : showMultiMessPickerModal
        ? 'multi_mess_picker'
        : creditLimitBlockedInfo
          ? 'hard_credit_limit_modal'
          : showPaymentModal
            ? 'payment_modal'
            : viewMode,
    customerId: customer?.id || null,
    customerName: customer?.name || null,
    messId: customer?.messGroup?.id || customer?.mess_id || null,
    messName: customer?.group_name || customer?.messName || null,
    amount: total,
    itemCount: cart.length
  };

  useEffect(() => {
    return installGlobalClickAndHotkeyAudit(() => {
      const st = useCartStore.getState();
      const totals = calculateCartTotals(st.items);
      return {
        ...telemetryCtxRef.current,
        customerId: st.customer?.id || null,
        customerName: st.customer?.name || null,
        messId: st.customer?.messGroup?.id || st.customer?.mess_id || null,
        messName: st.customer?.group_name || st.customer?.messName || null,
        amount: totals.finalTotal,
        itemCount: st.items.length
      };
    });
  }, []);

  // Checkout & Payment Processing
  const processCheckout = async (
    paymentMethod: 'CASH' | 'BENEFIT_PAY' | 'CARD' | 'CREDIT' | 'CREDIT_PERSONAL' | 'CREDIT_MESS',
    isManagerOverridden: boolean = false,
    cashTendered?: number,
    overrideMessGroup?: any,
    overrideManagerPin?: string,
    overrideCustomer?: any,
    cardlessMeta?: CardlessCreditMeta
  ) => {
    if (cart.length === 0) {
      showToast("⚠️ Cart is empty!", 'info');
      return;
    }

    const activeCustomer = overrideCustomer ?? customer;
    const activeTendered = cashTendered !== undefined ? cashTendered : total;
    const changeDue = activeTendered > total ? activeTendered - total : 0;

    let customerId: string | null = null;
    let customerName = "";
    let previousBalance = 0;
    let newBalance = 0;
    const isMessCheckout = paymentMethod === 'CREDIT_MESS' || (paymentMethod === 'CREDIT' && Boolean((activeCustomer as any)?.isMess || ((activeCustomer as any)?.hasMessGroup && !(activeCustomer as any)?.isDual && (!(activeCustomer as any)?.messes || (activeCustomer as any)?.messes?.length <= 1))));

    const isCreditPayment = paymentMethod === 'CREDIT' || paymentMethod === 'CREDIT_PERSONAL' || paymentMethod === 'CREDIT_MESS';

    if (isCreditPayment) {
      if (!activeCustomer) {
        CustomerDisplay.updateDisplay?.({
          text: `TOTAL: BD ${total.toFixed(3)}\n\nPlease tap your NFC Khata card now.`
        }).catch(() => { });
        showToast("⚠️ Please tap an NFC card or select a customer for Credit sale!", 'info');
        return;
      }

      // 🔒 Sovereign Khata Freeze Enforcement (Account Locked by Customer)
      const isCustFrozen = activeCustomer.is_active === 0 || (activeCustomer as any).isActive === false || (activeCustomer as any).isFrozen;
      if (isCustFrozen) {
        CustomerDisplay.updateDisplay?.({
          text: `${activeCustomer.name.toUpperCase()}\n\n🚫 KHATA ACCOUNT FROZEN!\nStore credit purchases are locked.`
        }).catch(() => { });
        showToast(`🚫 KHATA FROZEN: ${activeCustomer.name}'s account is locked. In-store credit purchases are disabled.`, 'error');
        return;
      }

      // Check RJ45 write-lock: Prevent concurrent adjustments from Sunmi if Laptop is editing this customer
      const bridgeLock = typeof window !== 'undefined' ? (window as any).__sunmiActiveLock : null;
      if (bridgeLock && (String(bridgeLock.customerId) === String(activeCustomer.id) || !bridgeLock.customerId)) {
        showToast(`🔒 Customer [${activeCustomer.name}] is currently being edited on Manager Laptop. Transaction paused.`, 'error');
        return;
      }

      customerId = activeCustomer.id;
      customerName = activeCustomer.name;
      recordRecentKhataCustomer(customerId);

      // Precision Wallet Separation:
      // If customer has a mess group, personal credit purchases track purely personalBalance
      const isPersonalCredit = paymentMethod === 'CREDIT_PERSONAL' || paymentMethod === 'CREDIT';
      if (isPersonalCredit && !isMessCheckout) {
        if (activeCustomer.personalBalance !== undefined && activeCustomer.personalBalance !== null) {
          previousBalance = Number(activeCustomer.personalBalance);
        } else if ((activeCustomer as any).hasMessGroup && Array.isArray((activeCustomer as any).messes) && (activeCustomer as any).messes.length > 0) {
          const messDebt = normalizeCustomerMesses(activeCustomer).reduce((s: number, m: any) => s + Number(m.memberShare ?? m.myShare ?? 0), 0);
          previousBalance = Math.max(0, Number((Number(activeCustomer.balance || 0) - messDebt).toFixed(3)));
        } else {
          previousBalance = Number(activeCustomer.personalBalance ?? activeCustomer.balance ?? activeCustomer.currentBalance ?? 0);
        }
      } else if (isMessCheckout) {
        previousBalance = Number(overrideMessGroup?.totalBalance ?? overrideMessGroup?.groupTotal ?? (activeCustomer as any).groupTotal ?? (activeCustomer as any).totalBalance ?? (activeCustomer as any).messGroup?.totalBalance ?? 0);
      } else {
        previousBalance = Number(activeCustomer.balance ?? activeCustomer.personalBalance ?? activeCustomer.currentBalance ?? 0);
      }
      newBalance = Number((previousBalance + total).toFixed(3));

      // Hard Credit Limit Enforcement (Idea 2: POS Blocking)
      // Server enforces limit against consolidated Customer.balance (personal + messShare),
      // while receipts preserve isolated personalBalance before/after.
      const rawLimit = Number(activeCustomer.creditLimit ?? activeCustomer.credit_limit);
      const limit = rawLimit > 0 ? rawLimit : 30.0;
      const consolidatedDebtForLimit = !isMessCheckout
        ? Math.max(previousBalance, Number(activeCustomer.currentBalance ?? activeCustomer.balance ?? previousBalance))
        : previousBalance;
      const consolidatedProjectedForLimit = Number((consolidatedDebtForLimit + total).toFixed(3));
      if (consolidatedProjectedForLimit > limit && !isManagerOverridden && paymentMethod !== 'CREDIT_MESS') {
        CustomerDisplay.updateDisplay?.({
          text: `${activeCustomer.name.toUpperCase()}\n\nLIMIT EXCEEDED!\nLIMIT: BD ${limit.toFixed(3)}\nOWED: BD ${consolidatedProjectedForLimit.toFixed(3)}`
        }).catch(() => { });

        logTerminalAction({
          eventType: 'CHECKOUT_BLOCKED_CLIENT',
          actionLabel: `Credit Limit Block (${activeCustomer.name})`,
          screen: viewMode,
          customerId: activeCustomer.id,
          customerName: activeCustomer.name,
          messId: overrideMessGroup?.id || activeCustomer.mess_id || null,
          messName: overrideMessGroup?.group_name || activeCustomer.group_name || null,
          amount: total,
          status: 'BLOCKED',
          details: {
            consolidatedDebtForLimit,
            consolidatedProjectedForLimit,
            limit,
            paymentMethod,
            ...(cardlessMeta ? { lookupMethod: cardlessMeta.lookupMethod, cardlessReason: cardlessMeta.reason } : {})
          }
        });
        setCreditLimitBlockedInfo({
          customer: activeCustomer,
          currentBalance: consolidatedDebtForLimit,
          saleAmount: total,
          projectedBalance: consolidatedProjectedForLimit,
          creditLimit: limit,
          exceededBy: Number((consolidatedProjectedForLimit - limit).toFixed(3)),
          paymentMethod,
          overrideMessGroup
        });
        return;
      }

      CustomerDisplay.updateDisplay?.({
        text: `${activeCustomer.name.toUpperCase()}\n\nCHARGE: BD ${total.toFixed(3)}\nBALANCE: BD ${newBalance.toFixed(3)}`
      }).catch(() => { });
    }

    // 1. If physical cash is handed over, pop the drawer immediately in background (non-blocking)
    if (paymentMethod === 'CASH') {
      openCashDrawer(changeDue).catch(() => { });
    }

    try {
      const configuredTerminalId = typeof window !== 'undefined'
        ? (localStorage.getItem('terminal_id') || localStorage.getItem('active_terminal_id') || 'T1')
        : 'T1';
      const activeStoreId = (getActiveStoreId() || 'store_askar_01').trim();
      const activeTenantId = activeStoreId === 'store_askar_01'
        ? 'tenant_askar_01'
        : (activeStoreId.startsWith('store_') ? `tenant_${activeStoreId.slice(6)}` : `tenant_${activeStoreId}`);

      // 2. Build the sale payload with per-item frozen VAT rates and extracted VAT amounts
      const salePayload = {
        id: safeUUID(),
        tenantId: activeTenantId,
        terminalId: configuredTerminalId,
        storeId: activeStoreId,
        invoiceNo: `INV-${Date.now()}`,
        cart: [...cart],
        subtotal: cartTotals.subtotal,
        totalVat: cartTotals.totalVat,
        vatTotal: cartTotals.totalVat,
        vat: cartTotals.totalVat,
        total: cartTotals.finalTotal,
        totalAmount: cartTotals.finalTotal,
        paymentType: paymentMethod,
        cashTendered: paymentMethod === 'CASH' ? activeTendered : undefined,
        changeDue: paymentMethod === 'CASH' ? changeDue : undefined,
        customerId: activeCustomer?.id || customerId || null,
        customerName: activeCustomer?.name || customerName || null,
        shiftId: shiftId || localStorage.getItem('active_shift_id') || null,
        employeeId: localStorage.getItem('active_employee_id') || 'emp_cashier_1',
        items: cart.map((item) => {
          const qty = item.qty ?? (item as any).quantity ?? 1;
          const unitPrice = item.price ?? (item as any).sellingPrice ?? 0;
          const lineTotal = Number((unitPrice * qty).toFixed(3));
          const rate = item.vatRate !== undefined
            ? Number(item.vatRate)
            : ((item as any).taxRate !== undefined && (item as any).taxRate === 0 ? 0 : 10);
          const lineTax = rate === 10 ? Number((lineTotal - (lineTotal / 1.10)).toFixed(3)) : 0;
          const prodName = item.name || (item as any).productName || 'Item';
          return {
            id: safeUUID(),
            productId: item.productId || item.id,
            name: prodName,
            productName: prodName,
            barcode: item.barcode || item.productId || item.id,
            quantity: qty,
            qty,
            price: unitPrice,
            sellingPrice: unitPrice,
            priceAtSale: unitPrice,
            unitPrice: unitPrice,
            total_price: lineTotal,
            total: lineTotal,
            costAtSale: item.unitCost ?? (item as any).purchasePrice ?? 0,
            unitCost: item.unitCost ?? (item as any).purchasePrice ?? 0,
            vatRateAtSale: rate,
            vatRate: rate,
            vatAmount: lineTax,
          };
        }),
      };

      // Fast Local-First Checkout Classification:
      // Cash / Card / BenefitPay bills require no live credit check -> enqueue locally (< 50 ms), print immediately, and flush in background.
      // Personal / Mess Khata bills perform a fast bounded solvency check (<= 900 ms LAN, transient Edge fallback) before local fallback.
      const isCreditFlow =
        isMessCheckout ||
        paymentMethod === 'CREDIT_PERSONAL' ||
        (paymentMethod === 'CREDIT' && Boolean(activeCustomer));

      let checkoutEndpoint = `${apiBase}/checkout`;
      let checkoutPayload: any = salePayload;

      if (isMessCheckout) {
        checkoutEndpoint = `${apiBase}/api/sales/mess-checkout`;
        const chosenMessId = overrideMessGroup?.id || (activeCustomer?.isMess ? (activeCustomer?.mess_id || activeCustomer?.id) : (overrideMessGroup?.id || activeCustomer?.messGroup?.id || normalizeCustomerMesses(activeCustomer)[0]?.id || activeCustomer?.mess_id));
        checkoutPayload = {
          ...salePayload,
          paymentType: 'MESS_KHATA',
          messId: chosenMessId,
          mess_id: chosenMessId,
          groupName: overrideMessGroup?.group_name || activeCustomer?.group_name,
          cardUid: cardlessMeta ? undefined : (activeCustomer?.tag_id || activeCustomer?.cardUid || lastDetectedUid),
          shopperName: activeCustomer?.shopper?.name || activeCustomer?.name,
          shopperId: activeCustomer?.shopper?.id || activeCustomer?.id,
          ...(cardlessMeta ? { lookupMethod: cardlessMeta.lookupMethod, cardlessReason: cardlessMeta.reason } : {}),
          ...(isManagerOverridden ? { managerOverride: true } : {})
        };
      } else if (paymentMethod === 'CREDIT_PERSONAL' || (paymentMethod === 'CREDIT' && activeCustomer)) {
        checkoutEndpoint = `${apiBase}/checkout`;
        checkoutPayload = {
          ...salePayload,
          paymentType: 'CREDIT',
          customerId: activeCustomer?.id || customerId,
          ...(cardlessMeta ? { lookupMethod: cardlessMeta.lookupMethod, cardlessReason: cardlessMeta.reason } : {})
        };
      }

      logTerminalAction({
        eventType: 'CHECKOUT_ATTEMPT',
        actionLabel: `${isMessCheckout ? 'MESS_KHATA' : paymentMethod} Checkout Attempt`,
        screen: viewMode,
        customerId: activeCustomer?.id || customerId || null,
        customerName: activeCustomer?.name || customerName || null,
        messId: checkoutPayload.messId || activeCustomer?.mess_id || null,
        messName: checkoutPayload.groupName || activeCustomer?.group_name || null,
        amount: total,
        status: 'INFO',
        details: {
          paymentMethod,
          isMessCheckout,
          isManagerOverridden,
          itemCount: cart.length,
          ...(cardlessMeta ? { lookupMethod: cardlessMeta.lookupMethod, cardlessReason: cardlessMeta.reason } : {})
        }
      });

      let data: any = null;
      let verifiedInvoiceNo = '';
      let isOnlineSuccess = false;
      let isFastLaneCreditSuccess = false;

      const applyCustomerDebtDeltaInRam = (targetCustId: string, deltaBhd: number) => {
        const adjust = (c: any) => {
          const prevBal = Number(c?.personalBalance ?? c?.currentBalance ?? c?.balance ?? 0);
          const nextBal = Number((prevBal + deltaBhd).toFixed(3));
          return {
            ...c,
            personalBalance: nextBal,
            currentBalance: nextBal,
            balance: nextBal
          };
        };
        updateCustomersAcrossCarts(targetCustId, adjust);
        setCustomersList((prev) =>
          prev.map((c: any) => {
            if (String(c.id) !== String(targetCustId)) return c;
            const nextCust = adjust(c);
            upsertCustomerFastIndex(nextCust);
            return nextCust;
          })
        );
        if (activeCustomer && String(activeCustomer.id) === String(targetCustId)) {
          upsertCustomerFastIndex(adjust(activeCustomer));
        }
      };

      const enqueueLocalSaleTurnaround = async (payloadToQueue: any, flushDelayMs: number) => {
        try {
          const { invoiceNo: seqNo, invoiceSeq: seqNum } = await generateNextInvoiceNumber(configuredTerminalId);
          verifiedInvoiceNo = seqNo;
          payloadToQueue = { ...payloadToQueue, invoiceNo: seqNo, invoiceSeq: seqNum };
        } catch {
          verifiedInvoiceNo = generateCompliantInvoiceNumber(configuredTerminalId);
          payloadToQueue = { ...payloadToQueue, invoiceNo: verifiedInvoiceNo };
        }

        try {
          await saveSaleOffline({
            ...payloadToQueue,
            id: payloadToQueue.id || verifiedInvoiceNo,
            invoiceNo: verifiedInvoiceNo,
            offlineTimestamp: new Date().toISOString()
          });
          await updateOfflinePendingCount();
        } catch (err) {
          console.warn('Local-first queue save warning:', err);
        }

        scheduleOutboxFlush(flushDelayMs);
        return payloadToQueue;
      };

      const targetCustomerId = String(activeCustomer?.id || customerId || '');
      const lastVerifiedAtMs = targetCustomerId
        ? (verifiedCustomerAtRef.current.get(targetCustomerId) ?? lastCustomersSyncAtRef.current)
        : null;
      const fastLaneDecision = isCreditFlow
        ? evaluateCreditFastLane({
            customer: activeCustomer,
            saleTotal: total,
            isMessCheckout,
            isManagerOverridden,
            lastVerifiedAtMs
          })
        : null;

      if (!isCreditFlow) {
        // LOCAL-FIRST INSTANT QUEUE (< 50ms UI turnaround, zero blocking network wait)
        checkoutPayload = await enqueueLocalSaleTurnaround(checkoutPayload, 10);
      } else if (fastLaneDecision?.approved) {
        // FAST-LANE PRE-AUTHORIZED CREDIT QUEUE (< 30ms turnaround for verified solvent coldstore accounts)
        checkoutPayload = await enqueueLocalSaleTurnaround(
          { ...checkoutPayload, fastLaneApproved: true },
          10
        );
        if (targetCustomerId) {
          applyCustomerDebtDeltaInRam(targetCustomerId, total);
        }
        isFastLaneCreditSuccess = true;
      } else {
        // CREDIT / MESS KHATA: Live solvency check for frozen/near-limit/high-value/stale/Mess bills
        const drSecret = typeof window !== 'undefined' ? localStorage.getItem('DR_SECRET') : null;
        const reqHeaders = await buildCreditCheckoutHeaders({
          drSecret,
          overrideManagerPin,
          isManagerOverridden
        });

        let nonRetryableBusinessReject = false;
        try {
          if (isCloudModeActive) {
            checkoutEndpoint = isMessCheckout
              ? `${activeApiBase}/api/sales/mess-checkout`
              : `${activeApiBase}/api/sales/sync`;
          }

          // Allow 3000ms on LAN credit/mess checkouts so Sunmi Wi-Fi latency spikes don't trigger false failovers
          const primaryTimeout = checkoutEndpoint.includes('.workers.dev') ? 3500 : 3000;
          const res = await fetch(checkoutEndpoint, {
            method: 'POST',
            headers: reqHeaders,
            body: JSON.stringify(checkoutPayload),
            signal: AbortSignal.timeout(primaryTimeout)
          });
          if (res.ok) {
            data = await res.json();
          } else {
            try { data = await res.json(); } catch { }
            if (isNonRetryableCreditRejectStatus(res.status)) {
              nonRetryableBusinessReject = true;
            }
          }
        } catch (netErr) {
          console.warn('Primary credit checkout timed out/failed (trying transient failover):', netErr);
        }

        const handleBusinessReject = (rejectData: any): boolean => {
          const fallbackLimit = Number(activeCustomer?.creditLimit ?? activeCustomer?.credit_limit) > 0
            ? Number(activeCustomer?.creditLimit ?? activeCustomer?.credit_limit)
            : 30.0;
          const action = classifyCreditRejectResponse(rejectData, {
            currentBalance: previousBalance,
            saleAmount: total,
            projectedBalance: newBalance,
            creditLimit: fallbackLimit
          });
          if (!action) return false;

          if (action.kind === 'CREDIT_LIMIT' && activeCustomer) {
            logTerminalAction({
              eventType: 'CHECKOUT_BLOCKED_SERVER',
              actionLabel: `Server Limit Reject (${action.blockedMemberName || activeCustomer.name})`,
              screen: viewMode,
              customerId: activeCustomer.id,
              customerName: activeCustomer.name,
              messId: overrideMessGroup?.id || activeCustomer.mess_id || null,
              messName: overrideMessGroup?.group_name || activeCustomer.group_name || null,
              amount: total,
              status: 'BLOCKED',
              details: { blockedMemberName: action.blockedMemberName, projectedBalance: action.projectedBalance, creditLimit: action.creditLimit, serverError: action.serverError }
            });
            CustomerDisplay.updateDisplay?.({
              text: `${activeCustomer.name.toUpperCase()}\n\nLIMIT EXCEEDED!\nLIMIT: BD ${action.creditLimit.toFixed(3)}\nOWED: BD ${action.projectedBalance.toFixed(3)}`
            }).catch(() => { });
            setCreditLimitBlockedInfo({
              customer: activeCustomer,
              currentBalance: action.currentBalance,
              saleAmount: action.saleAmount,
              projectedBalance: action.projectedBalance,
              creditLimit: action.creditLimit,
              exceededBy: action.exceededBy,
              paymentMethod,
              overrideMessGroup,
              blockedMemberName: action.blockedMemberName,
              blockedMembers: action.blockedMembers,
              serverError: action.serverError
            });
            return true;
          }

          if (action.kind === 'ACCOUNT_FROZEN') {
            CustomerDisplay.updateDisplay?.({
              text: `${activeCustomer?.name?.toUpperCase() || 'CUSTOMER'}\n\n🚫 KHATA ACCOUNT FROZEN!\nStore credit purchases are locked.`
            }).catch(() => { });
          }
          showToast(`🚫 ${action.kind === 'CREDIT_LIMIT' ? (rejectData?.error || 'Credit limit exceeded.') : action.message}`, 'error');
          return true;
        };

        if (nonRetryableBusinessReject && handleBusinessReject(data)) {
          return;
        }

        // Transient high-availability failover (single-request only; leaves master_server_url intact on LAN)
        if (!data || !data.success) {
          const altCandidates = [DEFAULT_EDGE_API_URL].filter(u => !checkoutEndpoint.startsWith(u));
          for (const altBase of altCandidates) {
            try {
              const altUrl = isMessCheckout ? `${altBase}/api/sales/mess-checkout` : `${altBase}/checkout`;
              const altRes = await fetch(altUrl, {
                method: 'POST',
                headers: reqHeaders,
                body: JSON.stringify(checkoutPayload),
                signal: AbortSignal.timeout(3500)
              });
              if (altRes.ok) {
                const altData = await altRes.json();
                if (altData && altData.success) {
                  data = altData;
                  break;
                }
              } else if (isNonRetryableCreditRejectStatus(altRes.status)) {
                const altReject = await altRes.json().catch(() => null);
                if (handleBusinessReject(altReject)) {
                  return;
                }
              }
            } catch (altErr) {
              console.warn('Transient Edge credit failover attempt failed:', altErr);
            }
          }
        }

        isOnlineSuccess = Boolean(data && data.success);
        verifiedInvoiceNo = isOnlineSuccess
          ? (data.formattedInvoice || data.invoice || data.invoiceNo || '')
          : '';
        if (!verifiedInvoiceNo) {
          try {
            const { invoiceNo: seqNo } = await generateNextInvoiceNumber(configuredTerminalId);
            verifiedInvoiceNo = seqNo;
          } catch {
            verifiedInvoiceNo = generateCompliantInvoiceNumber(configuredTerminalId);
          }
        }

        if (!isOnlineSuccess) {
          logTerminalAction({
            eventType: 'CHECKOUT_OFFLINE_QUEUED',
            actionLabel: `Credit Checkout Queued Offline (#${verifiedInvoiceNo})`,
            screen: viewMode,
            customerId: customer?.id || customerId || null,
            customerName: customer?.name || customerName || null,
            messId: checkoutPayload.messId || customer?.mess_id || null,
            messName: checkoutPayload.groupName || customer?.group_name || null,
            invoiceNo: verifiedInvoiceNo,
            amount: total,
            status: 'WARN',
            details: { paymentMethod, isMessCheckout }
          });
          try {
            await saveSaleOffline({
              ...checkoutPayload,
              id: checkoutPayload.id || verifiedInvoiceNo,
              invoiceNo: verifiedInvoiceNo,
              offlineTimestamp: new Date().toISOString()
            });
            await updateOfflinePendingCount();
            scheduleOutboxFlush(1500);
          } catch (err) {
            console.warn('Offline save error:', err);
          }
        }
      }

      // Update pole / customer display
      if (isMessCheckout) {
        CustomerDisplay.updateDisplay?.({
          text: `${(overrideMessGroup?.group_name || activeCustomer?.group_name || 'MESS').toUpperCase()}\n\nTOTAL: BD ${total.toFixed(3)}\nSPLIT: BD ${(data?.splitAmount || 0).toFixed(3)} / EA`
        }).catch(() => { });
      } else if (paymentMethod === 'CASH') {
        CustomerDisplay.updateDisplay?.({
          text: `THANK YOU!\n\nTOTAL: BD ${total.toFixed(3)}\nTENDER: BD ${activeTendered.toFixed(3)}\nCHANGE: BD ${changeDue.toFixed(3)}`
        }).catch(() => { });
      } else if ((paymentMethod === 'CREDIT' || paymentMethod === 'CREDIT_PERSONAL') && activeCustomer) {
        CustomerDisplay.updateDisplay?.({
          text: `THANK YOU, ${activeCustomer.name.toUpperCase()}!\n\nPAID: BD ${total.toFixed(3)}\nNEW BALANCE: BD ${newBalance.toFixed(3)}`
        }).catch(() => { });
      } else {
        const displayLabel = paymentMethod === 'BENEFIT_PAY' ? 'BENEFIT PAY' : paymentMethod;
        CustomerDisplay.updateDisplay?.({
          text: `THANK YOU!\nVISIT AGAIN\n\n${displayLabel}: BD ${total.toFixed(3)}`
        }).catch(() => { });
      }

      // SELECTIVE SERIAL THERMAL PRINTING:
      // Queue receipt into 1-at-a-time FIFO printer queue so consecutive Sunmi receipts never collide
      if (isAutoPrintEnabled) {
        const printProps = {
          invoiceNo: verifiedInvoiceNo,
          items: [...cart],
          subtotal,
          vat,
          total,
          paymentMode: isMessCheckout ? 'MESS_KHATA' : paymentMethod,
          cashTendered: paymentMethod === 'CASH' ? activeTendered : undefined,
          changeDue: paymentMethod === 'CASH' ? changeDue : undefined,
          isMess: isMessCheckout,
          groupName: overrideMessGroup?.group_name || activeCustomer?.group_name || activeCustomer?.messGroup?.group_name,
          shopperName: isMessCheckout ? (activeCustomer?.shopper?.name || activeCustomer?.name) : undefined,
          members: data?.splits || overrideMessGroup?.members || activeCustomer?.members,
          cardUid: cardlessMeta ? undefined : (activeCustomer?.tag_id || activeCustomer?.cardUid || lastDetectedUid || undefined),
          customerId: activeCustomer?.id || (activeCustomer as any)?.customerId || undefined,
          customerUuid: activeCustomer?.id || (activeCustomer as any)?.customerId || undefined,
          customerName: isMessCheckout ? (overrideMessGroup?.group_name || activeCustomer?.group_name || activeCustomer?.messGroup?.group_name) : (activeCustomer?.name || customerName),
          customerCardUid: cardlessMeta ? undefined : (activeCustomer?.cardUid || activeCustomer?.tag_id || undefined),
          previousBalance: isMessCheckout
            ? Number(overrideMessGroup?.totalBalance ?? overrideMessGroup?.groupTotal ?? (activeCustomer as any)?.groupTotal ?? (activeCustomer as any)?.totalBalance ?? (activeCustomer as any)?.messGroup?.totalBalance ?? 0)
            : ((paymentMethod === 'CREDIT' || paymentMethod === 'CREDIT_PERSONAL') ? previousBalance : undefined),
          newBalance: isMessCheckout
            ? Number(((Number(overrideMessGroup?.totalBalance ?? overrideMessGroup?.groupTotal ?? (activeCustomer as any)?.groupTotal ?? (activeCustomer as any)?.totalBalance ?? (activeCustomer as any)?.messGroup?.totalBalance ?? 0)) + total).toFixed(3))
            : ((paymentMethod === 'CREDIT' || paymentMethod === 'CREDIT_PERSONAL') ? newBalance : undefined),
          personalBalance: activeCustomer?.personalBalance !== undefined ? Number(activeCustomer.personalBalance) : undefined,
          messBalance: (activeCustomer as any)?.messBalance !== undefined ? Number((activeCustomer as any).messBalance) : ((activeCustomer as any)?.messShare !== undefined ? Number((activeCustomer as any).messShare) : undefined),
          hasMessGroup: Boolean((activeCustomer as any)?.hasMessGroup || (activeCustomer as any)?.isDual || ((activeCustomer as any)?.messBalance && Number((activeCustomer as any).messBalance) > 0) || ((activeCustomer as any)?.messShare && Number((activeCustomer as any).messShare) > 0)),
          cashierName: "Register 01"
        };
        enqueuePrintJob(() => printFullReceipt(printProps), verifiedInvoiceNo);
      }

      if (isMessCheckout) {
        logTerminalAction({
          eventType: 'CHECKOUT_SUCCESS',
          actionLabel: `Mess Checkout Complete (#${verifiedInvoiceNo})`,
          screen: viewMode,
          customerId: activeCustomer?.id || customerId || null,
          customerName: activeCustomer?.name || customerName || null,
          messId: checkoutPayload.messId || activeCustomer?.mess_id || null,
          messName: overrideMessGroup?.group_name || activeCustomer?.group_name || null,
          invoiceNo: verifiedInvoiceNo,
          amount: total,
          status: 'SUCCESS',
          details: {
            paymentMethod: 'MESS_KHATA',
            isOnlineSuccess,
            memberCount: data?.memberCount,
            ...(cardlessMeta ? { lookupMethod: cardlessMeta.lookupMethod, cardlessReason: cardlessMeta.reason } : {})
          }
        });
        const shopperInfo = activeCustomer?.name ? ` (Shopper: ${activeCustomer.name})` : '';
        showToast(`👥 Mess Bill BD ${total.toFixed(3)} charged & split across ${data?.memberCount || overrideMessGroup?.members?.length || activeCustomer?.members?.length || 'mess'} members${shopperInfo}!`, 'success');
      } else if (paymentMethod === 'CREDIT_PERSONAL' || paymentMethod === 'CREDIT') {
        logTerminalAction({
          eventType: 'CHECKOUT_SUCCESS',
          actionLabel: `${isFastLaneCreditSuccess ? 'Fast-Lane ' : ''}Personal Khata Complete (#${verifiedInvoiceNo})`,
          screen: viewMode,
          customerId: activeCustomer?.id || customerId || null,
          customerName: activeCustomer?.name || customerName || null,
          invoiceNo: verifiedInvoiceNo,
          amount: total,
          status: 'SUCCESS',
          details: {
            paymentMethod,
            isOnlineSuccess,
            isFastLaneCreditSuccess,
            ...(cardlessMeta ? { lookupMethod: cardlessMeta.lookupMethod, cardlessReason: cardlessMeta.reason } : {})
          }
        });
        const prefix = isFastLaneCreditSuccess ? '⚡ Fast-Lane Khata' : '📒 Sale';
        showToast(`${prefix} BD ${total.toFixed(3)} charged to ${activeCustomer?.name}'s Personal Khata!`, 'success');
      } else {
        logTerminalAction({
          eventType: 'CHECKOUT_SUCCESS',
          actionLabel: `${paymentMethod} Sale Recorded (#${verifiedInvoiceNo})`,
          screen: viewMode,
          customerId: activeCustomer?.id || customerId || null,
          customerName: activeCustomer?.name || customerName || null,
          invoiceNo: verifiedInvoiceNo,
          amount: total,
          status: 'SUCCESS',
          details: { paymentMethod, isOnlineSuccess }
        });
        const formattedMethod = paymentMethod === 'BENEFIT_PAY' ? 'Benefit Pay' : paymentMethod;
        if (isOnlineSuccess) {
          showToast(`🧾 ${formattedMethod} Sale Recorded (#${verifiedInvoiceNo})${isAutoPrintEnabled ? ' & Printed' : ''}. Cart cleared.`, 'success');
        } else {
          showToast(`🧾 ${formattedMethod} Sale Saved Offline (#${verifiedInvoiceNo})${isAutoPrintEnabled ? ' & Printed' : ''}!`, 'success');
        }
      }

      // Professional retail audio greeting
      playThankYouVoice('SALE', undefined, activeCustomer);

      // Flash Change Due prominently to eliminate cashier calculation mistakes
      if (paymentMethod === 'CASH') {
        setChangeFlashNotice({
          changeDue,
          tendered: activeTendered
        });
        if (changeFlashTimeoutRef.current) clearTimeout(changeFlashTimeoutRef.current);
        changeFlashTimeoutRef.current = setTimeout(() => {
          setChangeFlashNotice(null);
        }, 6000);
      }

      // Record immutable snapshot of completed sale for printable receipt & returns
      const completedSaleSnapshot = {
        invoiceNo: verifiedInvoiceNo,
        items: [...cart],
        subtotal,
        totalVat: vat,
        total,
        paymentMode: isMessCheckout ? 'MESS_KHATA' : paymentMethod,
        cashTendered: paymentMethod === 'CASH' ? activeTendered : undefined,
        changeDue: paymentMethod === 'CASH' ? changeDue : undefined,
        date: `${new Date().toLocaleDateString('en-GB')} ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true })}`,
        cashierName: localStorage.getItem('active_shift_cashier') || 'Register 01',
        customerName: activeCustomer?.name
      };
      setLastCompletedSale(completedSaleSnapshot);
      try {
        saveRecentSale({
          invoiceNo: completedSaleSnapshot.invoiceNo,
          total: completedSaleSnapshot.total,
          subtotal: completedSaleSnapshot.subtotal,
          vat: completedSaleSnapshot.totalVat,
          items: completedSaleSnapshot.items.map((it) => ({
            name: it.name,
            nameAr: it.nameAr || it.name_ar,
            qty: it.qty ?? (it as any).quantity ?? 1,
            price: it.price ?? (it as any).sellingPrice ?? 0,
            vatRate: it.vatRate,
            is_weighed_item: it.is_weighed_item || it.isScaleItem,
            scaleWeight: it.scaleWeight
          })),
          paymentMode: completedSaleSnapshot.paymentMode,
          timestamp: new Date().toISOString(),
          customerName: activeCustomer?.name,
          customerPhone: activeCustomer?.phone || undefined,
          cashTendered: completedSaleSnapshot.cashTendered,
          changeDue: completedSaleSnapshot.changeDue,
          cashierName: completedSaleSnapshot.cashierName,
        });
      } catch (saveErr) {
        console.warn('Failed saving recent sale:', saveErr);
      }

      // Snapshot sold quantities before clearing cart so RAM stock updates in <1ms without full HTTP reload
      const soldQtyByProductId = new Map<string, number>();
      for (const item of cart) {
        const pid = String((item as any).productId || item.id || '');
        if (!pid) continue;
        const qty = Number(item.qty ?? (item as any).quantity ?? 1);
        soldQtyByProductId.set(pid, (soldQtyByProductId.get(pid) || 0) + qty);
      }

      // Instantly reset checkout UI (non-blocking)
      clearActiveCart();

      // Update catalog stock in RAM immediately (no CPU/WebView JSON parse stall on every sale)
      if (soldQtyByProductId.size > 0) {
        setCatalog((prev) => {
          const next = prev.map((p) => {
            const sold = soldQtyByProductId.get(String(p.id));
            if (!sold) return p;
            return { ...p, stockQuantity: Math.max(0, Number(p.stockQuantity || 0) - sold) };
          });
          writeCatalogCache(next);
          return next;
        });
      }

      // Update personal Khata balance in RAM for live-checked credit bills too (fast-lane already updated)
      if (
        isCreditFlow &&
        !isMessCheckout &&
        !isFastLaneCreditSuccess &&
        isOnlineSuccess &&
        targetCustomerId
      ) {
        applyCustomerDebtDeltaInRam(targetCustomerId, total);
      }

      // Refresh full lists only when stale (> 3 min) instead of after every single receipt
      const nowPostSale = Date.now();
      const RELOAD_STALE_MS = 180_000;
      if (nowPostSale - lastCatalogSyncAtRef.current > RELOAD_STALE_MS) {
        fetchCatalog();
        fetchQuickProducts();
      }
      if (nowPostSale - lastCustomersSyncAtRef.current > RELOAD_STALE_MS || isMessCheckout) {
        loadCustomers();
      }

      // Fire-and-forget background sync (never blocks cashier speed)
      setTimeout(() => {
        db.sync().catch(() => { });
      }, 500);
    } catch (err) {
      console.error("Checkout error:", err);
      showToast("❌ Error saving sale. Please try again.", 'error');
    }
  };

  // Dedicated Quick Pay Handler
  const handlePayment = (tender?: number) => {
    if (cart.length === 0) {
      showToast("⚠️ Cart is empty!", 'info');
      return;
    }
    if (tender !== undefined) {
      processCheckout('CASH', false, tender);
    } else {
      setPaymentModalMethod('CASH');
      setShowPaymentModal(true);
    }
  };

  // Adjust quantity of the most recently scanned item for +/- speed keys
  const adjustLastItemQty = (delta: 1 | -1) => {
    if (cart.length === 0) {
      showToast("⚠️ Cart is empty - scan an item first", 'info');
      return;
    }

    // Target the most recently scanned/added item or the top item in cart
    const targetItem =
      (lastScannedProductId && cart.find((p) => p.id === lastScannedProductId)) ||
      cart[0];

    if (!targetItem) return;

    const currentQty = targetItem.qty ?? (targetItem as any).quantity ?? 1;
    const newQty = currentQty + delta;

    if (newQty <= 0) {
      useCartStore.getState().removeItem(targetItem.id);
      showToast(`🗑️ Removed "${targetItem.name}" from cart`, 'info');
    } else {
      useCartStore.getState().updateQuantity(targetItem.id, newQty);
      showToast(`⚡ "${targetItem.name}" Qty: ${newQty} (${delta > 0 ? '+1' : '-1'})`, 'info');
    }
  };

  // Adjust quantity for a specific cart row index (Sunmi 60px touch steppers)
  const adjustItemQtyByIndex = (index: number, delta: number) => {
    const targetItem = cart[index];
    if (!targetItem) return;

    const currentQty = targetItem.qty ?? (targetItem as any).quantity ?? 1;
    const isWeighed = Boolean(targetItem.isScaleItem ?? (targetItem as any).is_weighed_item);
    const step = isWeighed ? 0.250 : 1;
    const newQty = Number((currentQty + delta * step).toFixed(3));

    useCartStore.getState().adjustItemQtyByIndex(index, delta, isReturnMode);

    if (newQty <= 0.001) {
      showToast(`🗑️ Removed "${targetItem.name}" from cart`, 'info');
    } else {
      showToast(`⚡ "${targetItem.name}" ${isWeighed ? 'Weight' : 'Qty'}: ${isWeighed ? `${newQty.toFixed(3)} kg` : newQty} (${delta > 0 ? `+${step}` : `-${step}`})`, 'info');
    }
  };

  // Line item price override or discount applicator (Rule 5: Tap-to-Edit Price)
  const applyPriceOverride = (indexOrId: number | string, newUnitPrice: number, discountLabel?: string) => {
    useCartStore.getState().applyPriceOverride(indexOrId as any, newUnitPrice, discountLabel);
    showToast(`💰 Applied ${discountLabel ? `${discountLabel} ` : ''}price: BD ${newUnitPrice.toFixed(3)}`, 'info');
    setPriceOverrideItem(null);

    // Immediately push discount update to customer pole display
    try {
      const activeItems = useCartStore.getState().items;
      const targetItem = typeof indexOrId === 'number' ? activeItems[indexOrId] : activeItems.find(i => i.id === indexOrId);
      const newTotals = calculateCartTotals(activeItems as any);
      if (targetItem) {
        CustomerDisplay.updateDisplay?.({
          text: `${targetItem.name}\n${discountLabel ? `[${discountLabel}] ` : ''}BD ${newUnitPrice.toFixed(3)}\n\nTOTAL: BD ${newTotals.finalTotalStr}`
        }).catch(() => { });
      }
    } catch { }
  };

  // Set explicit quantity for the most recently scanned item
  const setLastItemQty = (qty: number) => {
    if (cart.length === 0) {
      showToast("⚠️ Cart is empty - scan an item first", 'info');
      return;
    }
    const targetItem =
      (lastScannedProductId && cart.find((p) => p.id === lastScannedProductId)) ||
      cart[0];

    if (!targetItem) return;

    if (qty <= 0) {
      useCartStore.getState().removeItem(targetItem.id);
      showToast(`🗑️ Removed "${targetItem.name}" from cart`, 'info');
    } else {
      useCartStore.getState().updateQuantity(targetItem.id, qty);
      showToast(`⚡ "${targetItem.name}" Qty set to ${qty}`, 'info');
    }
  };

  const handleBufferDigit = useCallback((d: string) => {
    setSearchQuery((prev) => prev + d);
  }, []);

  const handleBufferBackspace = useCallback(() => {
    setSearchQuery((prev) => prev.slice(0, -1));
  }, []);

  const handleBufferClear = useCallback(() => {
    setSearchQuery('');
  }, []);

  const handleBufferConfirm = useCallback(() => {
    const clean = searchQuery.trim();
    if (!clean) return;
    handleBarcodeScan(clean);
    setSearchQuery('');
  }, [searchQuery, handleBarcodeScan]);

  const handleBufferSetQty = useCallback(() => {
    const parsed = parseInt(searchQuery, 10);
    if (!isNaN(parsed) && parsed > 0) {
      setLastItemQty(parsed);
      setSearchQuery('');
    } else {
      showToast("⚠️ Type quantity number first, then press SET QTY", "info");
    }
  }, [searchQuery, setLastItemQty, showToast]);

  // Ref-backed stable callbacks so QuickProductGrid and CartTable stay memoized
  // across NFC countdowns and modal toggles.
  const quickItemClickRef = useRef(handleQuickItemClick);
  quickItemClickRef.current = handleQuickItemClick;
  const onQuickProductClickStable = useCallback((item: Product) => {
    quickItemClickRef.current(item);
  }, []);

  const adjustItemQtyRef = useRef(adjustItemQtyByIndex);
  adjustItemQtyRef.current = adjustItemQtyByIndex;
  const onCartAdjustQtyStable = useCallback((index: number, delta: number) => {
    adjustItemQtyRef.current(index, delta);
  }, []);

  const onCartRemoveItemStable = useCallback((index: number, item: any) => {
    useCartStore.getState().removeItem(index);
    showToast(`🗑️ Removed "${item.name}" from cart`, 'info');
  }, [showToast]);

  const onCartPriceOverrideStable = useCallback((item: any, index: number) => {
    setPriceOverrideItem({ index, product: item as Product });
  }, []);

  const onCartWeightEditStable = useCallback((item: any) => {
    setSelectedWeighedItem(item as Product);
    setIsWeightModalOpen(true);
  }, []);

  const handleOpenAddQuickModal = useCallback(() => {
    setShowAddQuickModal(true);
  }, []);

  const handleSelectAllCategory = useCallback(() => {
    setSelectedQuickCategory('ALL');
  }, []);

  // Global Keyboard Shortcuts Listener (Decoupled with ref to achieve 0ms render latency)
  const shortcutStateRef = useRef({
    viewMode,
    cart,
    customer,
    setCustomer,
    applySmartNfcCustomer,
    customerAtCounter,
    setCustomerAtCounter,
    setCounterQueue,
    priceOverrideItem,
    showF12SearchModal,
    showKhataHub,
    showZReportModal,
    showCashOutModal,
    showPaymentModal,
    showRefundModal,
    showPosAddModal,
    creditLimitBlockedInfo,
    showAddProductModal,
    showProductsModal,
    showCustomersModal,
    handlePayment,
    processCheckout,
    setShowKhataHub,
    loadCustomers,
    showToast,
    adjustLastItemQty,
    fetchCatalog,
    setShowF12SearchModal,
    setShowDevPanel,
    setRightPaneMode,
    showOmniPadModal,
    setShowOmniPadModal,
    showPreviousBillsModal,
    setShowPreviousBillsModal,
    showHamburgerMenu,
    setShowHamburgerMenu,
    showMultiMessPickerModal,
    setShowMultiMessPickerModal,
    showNumpad,
    setShowNumpad,
    searchQuery,
    setSearchQuery,
    handleBarcodeScan,
  });

  useEffect(() => {
    shortcutStateRef.current = {
      viewMode,
      cart,
      customer,
      setCustomer,
      applySmartNfcCustomer,
      customerAtCounter,
      setCustomerAtCounter,
      setCounterQueue,
      priceOverrideItem,
      showF12SearchModal,
      showOmniPadModal,
      setShowOmniPadModal,
      showPreviousBillsModal,
      setShowPreviousBillsModal,
      showHamburgerMenu,
      setShowHamburgerMenu,
      creditLimitBlockedInfo,
      showKhataHub,
      showZReportModal,
      showCashOutModal,
      showPaymentModal,
      showRefundModal,
      showPosAddModal,
      showAddProductModal,
      showProductsModal,
      showCustomersModal,
      handlePayment,
      processCheckout,
      setShowKhataHub,
      loadCustomers,
      showToast,
      adjustLastItemQty,
      fetchCatalog,
      setShowF12SearchModal,
      setShowDevPanel,
      setRightPaneMode,
      showMultiMessPickerModal,
      setShowMultiMessPickerModal,
      showNumpad,
      setShowNumpad,
      searchQuery,
      setSearchQuery,
      handleBarcodeScan,
    };
  });

  useEffect(() => {
    const handleGlobalShortcuts = (e: KeyboardEvent) => {
      const s = shortcutStateRef.current;
      // Don't intercept shortcuts if not on the main POS checkout screen
      if (s.viewMode !== 'pos') return;

      // 1. F12: Open / Close Full Inventory Search Overlay
      if (e.key === 'F12' || e.code === 'F12') {
        e.preventDefault();
        s.fetchCatalog();
        s.setShowF12SearchModal((prev: boolean) => !prev);
        return;
      }

      // 1b. F8: Toggle Full-Screen Predictive Omni-Pad Mode
      if (e.key === 'F8' || e.code === 'F8') {
        e.preventDefault();
        s.setShowOmniPadModal((prev: boolean) => !prev);
        return;
      }

      // Escape: Close F12 Search Modal, Omni-Pad, Keypad Overlay, Previous Bills, Hamburger Menu, or Multi-Mess Picker if open
      if (e.key === 'Escape') {
        if (s.showNumpad) {
          e.preventDefault();
          s.setShowNumpad(false);
          return;
        }
        if (s.showMultiMessPickerModal) {
          e.preventDefault();
          s.setShowMultiMessPickerModal(false);
          return;
        }
        if (s.showHamburgerMenu) {
          e.preventDefault();
          s.setShowHamburgerMenu(false);
          return;
        }
        if (s.showPreviousBillsModal) {
          e.preventDefault();
          s.setShowPreviousBillsModal(false);
          return;
        }
        if (s.showF12SearchModal) {
          e.preventDefault();
          s.setShowF12SearchModal(false);
          return;
        }
        if (s.showOmniPadModal) {
          e.preventDefault();
          s.setShowOmniPadModal(false);
          return;
        }
      }

      // Hotkeys inside Multi-Mess / Dual-Wallet Picker Modal
      if (s.showMultiMessPickerModal) {
        if (e.key === '1') {
          e.preventDefault();
          s.setShowMultiMessPickerModal(false);
          s.processCheckout('CREDIT_PERSONAL');
          return;
        }
        if (e.key >= '2' && e.key <= '9') {
          e.preventDefault();
          const targetIndex = Number(e.key) - 2;
          const messesList = normalizeCustomerMesses(s.customer);
          const targetMess = messesList[targetIndex];
          if (targetMess) {
            s.setShowMultiMessPickerModal(false);
            s.processCheckout('CREDIT_MESS', false, undefined, targetMess);
            return;
          }
        }
        return;
      }

      // Ctrl + Shift + D: Toggle Developer Diagnostics Panel
      if (e.ctrlKey && e.shiftKey && (e.key === 'D' || e.key === 'd')) {
        e.preventDefault();
        s.setShowDevPanel((prev: boolean) => !prev);
        return;
      }

      // Check if modal dialogs are open; don't trigger background checkouts
      const isAnyModalOpen =
        s.creditLimitBlockedInfo !== null ||
        s.showMultiMessPickerModal ||
        s.priceOverrideItem !== null ||
        s.showF12SearchModal ||
        s.showKhataHub ||
        s.showZReportModal ||
        s.showCashOutModal ||
        s.showPaymentModal ||
        s.showRefundModal ||
        s.showPosAddModal ||
        s.showAddProductModal ||
        s.showProductsModal ||
        s.showCustomersModal;

      if (isAnyModalOpen) return;

      // 2. F1: Trigger Cash Payment Modal & Tender Calculator
      if (e.key === 'F1') {
        e.preventDefault();
        s.handlePayment();
        return;
      }

      // 3. F2: Trigger Card Payment
      if (e.key === 'F2') {
        e.preventDefault();
        if (s.cart.length === 0) {
          s.showToast("⚠️ Cannot checkout: Cart is empty", 'info');
          return;
        }
        s.processCheckout('CARD');
        return;
      }

      // 4. F3: If customer attached to cart, execute Khata / Mess checkout. Otherwise open Khata Hub.
      if (e.key === 'F3') {
        e.preventDefault();
        if (s.cart.length > 0 && s.customer) {
          const custMesses = normalizeCustomerMesses(s.customer);

          if (!s.customer.isMess && custMesses.length > 0) {
            // Customer has enrolled Mess group(s) AND a Personal account!
            // Open Multi-Mess / Dual-Wallet Picker modal so cashier chooses Personal vs specific Mess group
            s.setShowMultiMessPickerModal(true);
            return;
          } else if (s.customer.isMess) {
            s.processCheckout('CREDIT_MESS');
            return;
          } else {
            s.processCheckout('CREDIT_PERSONAL');
            return;
          }
        }
        s.setShowKhataHub(true);
        s.loadCustomers();
        s.showToast("👥 Khata Hub opened [F3]", 'info');
        return;
      }

      // 4a2. F4: Link Customer at Counter Beacon to Cart (Smart Multi-Cart Router)
      if (e.key === 'F4' || e.code === 'F4') {
        if (s.customerAtCounter) {
          e.preventDefault();
          const arrived = s.customerAtCounter;
          s.applySmartNfcCustomer(arrived);
          if (arrived._beaconId) {
            updateCounterArrivalState(arrived._beaconId, 'LINKED').catch(() => {});
          }
          s.setCounterQueue((prev: any[]) => prev.filter((q) => q.id !== arrived._beaconId && q.customer?.id !== arrived.id));
          s.setCustomerAtCounter(null);
          return;
        }
      }

      // 4b. F9: Open Previous Bills & Reprints Modal
      if (e.key === 'F9' || e.code === 'F9') {
        e.preventDefault();
        s.setShowPreviousBillsModal(true);
        return;
      }

      // 4c. F10: Remote Cash Drawer Kick across network to Sunmi terminal
      if (e.key === 'F10' || e.code === 'F10') {
        e.preventDefault();
        openCashDrawer({ reason: 'HOTKEY_F10' });
        return;
      }

      // 5. + / - : Increment or decrement quantity of most recently scanned item
      const activeEl = document.activeElement;
      const isInputActive =
        activeEl &&
        (['INPUT', 'TEXTAREA', 'SELECT'].includes(activeEl.tagName) ||
          activeEl?.getAttribute?.('contenteditable') === 'true');

      if (!isInputActive) {
        if (e.key === '+' || e.key === '=' || e.code === 'NumpadAdd') {
          e.preventDefault();
          s.adjustLastItemQty(1);
          return;
        }

        if (e.key === '-' || e.key === '_' || e.code === 'NumpadSubtract') {
          e.preventDefault();
          s.adjustLastItemQty(-1);
          return;
        }

        // Direct numeric keyboard entry into live buffer when not typing in an input or modal
        if (!isAnyModalOpen) {
          if (e.key >= '0' && e.key <= '9' && !e.ctrlKey && !e.altKey && !e.metaKey) {
            s.setSearchQuery((prev: string) => prev + e.key);
            return;
          }
          if (e.key === '.' && !e.ctrlKey && !e.altKey && !e.metaKey) {
            s.setSearchQuery((prev: string) => (prev.includes('.') ? prev : prev + '.'));
            return;
          }
          if (e.key === 'Backspace' && s.searchQuery && s.searchQuery.length > 0) {
            e.preventDefault();
            s.setSearchQuery((prev: string) => prev.slice(0, -1));
            return;
          }
          if (e.key === 'Enter' && s.searchQuery && s.searchQuery.trim().length > 0) {
            e.preventDefault();
            s.handleBarcodeScan(s.searchQuery.trim());
            s.setSearchQuery('');
            return;
          }
        }
      }
    };

    window.addEventListener('keydown', handleGlobalShortcuts);
    return () => window.removeEventListener('keydown', handleGlobalShortcuts);
  }, []);

  // Live Cart & Total Reference to prevent stale closures in event listeners
  const liveCartTotalRef = useRef({ cart, total });
  liveCartTotalRef.current = { cart, total };

  // ⚡ Remote Commands from Manager Laptop (:5175) & Cloudflare Webhook
  useEffect(() => {
    const handleRemoteDrawerKick = (e: any) => {
      console.log('⚡ [POS Terminal] Remote Drawer Kick triggered:', e?.detail);
      openCashDrawer(e?.detail?.saleTotal);
    };

    const handleRemoteClearCart = () => {
      console.log('🗑️ [POS Terminal] Remote Clear Cart triggered by Manager Laptop');
      clearActiveCart();
      showToast('🗑️ Cart cleared remotely by Store Manager', 'info');
    };

    const handleRemoteBenefitSuccess = (e: any) => {
      const detail = e?.detail || {};
      const amt = detail?.amount !== undefined && detail?.amount !== null ? Number(detail.amount) : null;
      console.log('⚡ [POS Terminal] Remote Fawri+ payment received on CheckoutScreen:', detail);
      const { cart: currentCart, total: currentTotal } = liveCartTotalRef.current;
      if (currentCart && currentCart.length > 0 && amt !== null && Math.abs(amt - currentTotal) < 0.005) {
        showToast(`⚡ Fawri+ Payment received (BHD ${amt.toFixed(3)})! Auto-settling...`, 'success');
        setPendingBenefitPayment(detail);
        setPaymentModalMethod('BENEFIT_PAY');
        setShowPaymentModal(true);
      }
    };

    window.addEventListener('sunmi-remote-drawer-kick', handleRemoteDrawerKick);
    window.addEventListener('sunmi-remote-clear-cart', handleRemoteClearCart);
    window.addEventListener('sunmi-remote-benefit-success', handleRemoteBenefitSuccess);

    return () => {
      window.removeEventListener('sunmi-remote-drawer-kick', handleRemoteDrawerKick);
      window.removeEventListener('sunmi-remote-clear-cart', handleRemoteClearCart);
      window.removeEventListener('sunmi-remote-benefit-success', handleRemoteBenefitSuccess);
    };
  }, [activeCartId]);

  if (lockedGateModule) {
    return (
      <div style={{ height: '100vh', width: '100vw', overflowY: 'auto' }}>
        <TierUpgradeGate
          featureName={lockedGateModule.featureName}
          description={lockedGateModule.description}
          requiredTier={lockedGateModule.requiredTier}
          currentTierLabel={planLabel}
          onBack={() => setLockedGateModule(null)}
        />
      </div>
    );
  }

  // Plan 1 Self-Contained Starter UI Suite & Plan 2+ In-App Owner Command (/admin/) & Sunmi In-POS Reports
  const STARTER_TABS_SET = new Set(['master', 'catalog', 'stock', 'price_change', 'produce', 'barcodes', 'scale_labels', 'khata']);
  const isStarterSuiteView = !hasEntitlement('localEdgeServer') && STARTER_TABS_SET.has(viewMode);
  const isEmbeddedAdminView = hasEntitlement('localEdgeServer') && viewMode === 'admin_dashboard';
  const isSunmiReportsView = hasEntitlement('localEdgeServer') && viewMode === 'sunmi_reports';
  if (isStarterSuiteView || isEmbeddedAdminView || isSunmiReportsView) {
    const ownerStoreName = brandProfile?.displayName || getActiveStoreName();
    const terminalRaw = getActiveTerminalId();
    const ownerTerminalLabel = terminalRaw === 'T1' ? 'Terminal 01' : terminalRaw;
    const ownerShiftActive = Boolean(
      shiftId ||
      (typeof localStorage !== 'undefined' &&
        (localStorage.getItem('active_shift_id') || localStorage.getItem('askar_shift_id')))
    );
    const handleLockOwnerTools = () => {
      setPlan1AdminUnlocked(false);
      setEmergencyUnlocked(false);
      setOpenedFromOwnerHub(false);
      try {
        sessionStorage.removeItem('askar_plan1_mgr_unlocked');
        sessionStorage.removeItem('askar_plan1_mgr_pin');
      } catch {}
      setViewMode('pos');
      showToast('🔒 Owner tools locked behind Owner PIN', 'info');
    };
    const hasSessionMgrPin = plan1AdminUnlocked || emergencyUnlocked || Boolean(getManagerPin());
    if (!hasSessionMgrPin) {
      return (
        <div className="h-screen w-screen bg-[#0b090a] flex items-center justify-center p-4 text-[#f8f9fa]">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (plan1PinVerifying || !plan1PinInput.trim()) return;
              setPlan1PinVerifying(true);
              setPlan1PinError('');
              try {
                const res = await verifyManagerPinAsync(plan1PinInput.trim(), apiBase);
                if (res.authorized) {
                  setPlan1AdminUnlocked(true);
                  setEmergencyUnlocked(true);
                  try {
                    sessionStorage.setItem('askar_plan1_mgr_unlocked', '1');
                    sessionStorage.setItem('askar_plan1_mgr_pin', plan1PinInput.trim());
                  } catch {}
                } else {
                  setPlan1PinError(res.error || 'Invalid Manager / Owner PIN');
                }
              } catch {
                setPlan1PinError('PIN verification failed');
              } finally {
                setPlan1PinVerifying(false);
              }
            }}
            className="w-full max-w-sm bg-[#161416] border border-[#383336] rounded-2xl p-6 shadow-2xl space-y-4"
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <span className="w-9 h-9 rounded-xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-400">
                  <Lock size={17} />
                </span>
                <div>
                  <h3 className="text-sm font-black">Owner / Manager PIN</h3>
                  <p className="text-[11px] text-[#adb5bd]">
                    {isEmbeddedAdminView ? 'Unlock Executive Owner Hub' : isSunmiReportsView ? 'Unlock Reports & Ledger' : 'Unlock Plan 1 Counter Tools'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setViewMode('pos')}
                className="text-xs font-bold text-[#adb5bd] hover:text-white px-2 py-1 rounded-lg bg-[#221f21] border border-[#383336] cursor-pointer"
              >
                POS &rarr;
              </button>
            </div>
            <input
              type="password"
              inputMode="numeric"
              autoFocus
              value={plan1PinInput}
              onChange={(e) => {
                setPlan1PinInput(e.target.value);
                setPlan1PinError('');
              }}
              placeholder="Enter PIN (default 0000)"
              className="w-full px-3.5 py-2.5 rounded-xl bg-[#0b090a] border border-[#383336] text-white font-mono text-center tracking-[0.3em] text-lg focus:outline-none focus:border-emerald-500"
            />
            {plan1PinError && <div className="text-xs font-bold text-rose-400 text-center">{plan1PinError}</div>}
            <button
              type="submit"
              disabled={plan1PinVerifying || !plan1PinInput.trim()}
              className="w-full h-11 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-black text-xs cursor-pointer disabled:opacity-40"
            >
              {plan1PinVerifying ? 'Verifying...' : isEmbeddedAdminView ? 'Open Owner Hub' : isSunmiReportsView ? 'Open Reports' : 'Unlock Counter Tools'}
            </button>
          </form>
        </div>
      );
    }

    if (isSunmiReportsView) {
      return (
        <Suspense fallback={<div className="flex items-center justify-center h-screen w-screen bg-[#0b090a] text-[#f8f9fa] font-bold text-sm">Loading Reports &amp; Khata Ledger...</div>}>
          <OwnerReportsAndKhataPage
            apiBase={apiBase}
            storeName={ownerStoreName}
            terminalLabel={ownerTerminalLabel}
            isShiftActive={ownerShiftActive}
            onBack={() => {
              if (openedFromOwnerHub) {
                setOpenedFromOwnerHub(false);
                setViewMode('admin_dashboard');
              } else {
                setViewMode('pos');
              }
            }}
            onLock={handleLockOwnerTools}
          />
        </Suspense>
      );
    }

    if (isEmbeddedAdminView) {
      const terminalRaw = getActiveTerminalId();
      const terminalLabel = terminalRaw === 'T1' ? 'Terminal 01' : terminalRaw;
      const isShiftActive = Boolean(
        shiftId ||
        (typeof localStorage !== 'undefined' &&
          (localStorage.getItem('active_shift_id') || localStorage.getItem('askar_shift_id')))
      );
      return (
        <div className="h-screen w-screen flex flex-col bg-[#0b090a] text-[#f8f9fa]">
          <Suspense fallback={<div className="flex-1 flex items-center justify-center text-[#adb5bd] text-sm font-bold">Loading Owner Hub...</div>}>
            <OwnerHubPanel
              apiBase={apiBase}
              storeName={brandProfile?.displayName || getActiveStoreName()}
              terminalLabel={terminalLabel}
              isShiftActive={isShiftActive}
              onBackToPos={() => {
                fetchCatalog();
                setOpenedFromOwnerHub(false);
                setViewMode('pos');
              }}
              onOpenDeviceHub={() => setShowDeviceHub(true)}
              onNavigateView={(target) => {
                setOpenedFromOwnerHub(true);
                setViewMode(target);
              }}
            />
          </Suspense>
          {showDeviceHub && (
            <Suspense fallback={null}>
              <EnterpriseDeviceHubModal
                isOpen={showDeviceHub}
                onClose={() => setShowDeviceHub(false)}
                apiBase={apiBase}
                hasAdminWorkspace={hasEntitlement('localEdgeServer')}
                onOpenAdminWorkspace={() => setViewMode('admin_dashboard')}
                onOpenStoreSetup={() => setShowStoreSetupWizard(true)}
                onBackupNow={exportDatabaseBackup}
                showToast={showToast}
              />
            </Suspense>
          )}
        </div>
      );
    }

    return (
      <Suspense fallback={<div className="flex items-center justify-center h-screen w-screen bg-[#0b090a] text-[#f8f9fa] font-bold text-lg">Loading Starter Tools...</div>}>
        <StarterHubShell
          activeTab={viewMode as StarterTabId}
          onSelectTab={(tab) => setViewMode(tab)}
          onBackToPos={() => {
            fetchCatalog();
            setViewMode('pos');
          }}
          onLockTools={() => {
            setPlan1AdminUnlocked(false);
            try {
              sessionStorage.removeItem('askar_plan1_mgr_unlocked');
              sessionStorage.removeItem('askar_plan1_mgr_pin');
            } catch {}
            setViewMode('pos');
            showToast('🔒 Manager tools locked behind Owner PIN', 'info');
          }}
          apiBase={apiBase}
          storeName={brandProfile?.displayName || getActiveStoreName()}
        />
      </Suspense>
    );
  }

  // Gated Back-Office views on Sunmi terminal: Prompt for Manager PIN or redirect to Laptop Hub (:5175)
  const isOwnerAuthorized = plan1AdminUnlocked || emergencyUnlocked || Boolean(getManagerPin());
  if (viewMode !== 'pos' && !isOwnerAuthorized) {
    return (
      <div className="flex flex-col items-center justify-center min-h-screen w-screen bg-slate-900 text-slate-100 p-6 select-none font-sans">
        <div className="max-w-md w-full bg-slate-800/90 border border-slate-700/80 rounded-3xl p-8 shadow-2xl text-center">
          <div className="w-16 h-16 rounded-2xl bg-amber-500/10 border border-amber-500/20 text-amber-400 flex items-center justify-center mx-auto mb-5 shadow-lg">
            <Lock className="w-8 h-8" />
          </div>
          <h2 className="text-2xl font-black text-white tracking-tight">Dedicated Cashier Terminal</h2>
          <p className="text-sm text-slate-400 mt-2 leading-relaxed">
            Askar Back-Office ERP, P&amp;L reports, and supplier inventory are managed on the Store Manager's Laptop at:
          </p>
          <div className="mt-3 py-2 px-4 bg-slate-900/80 rounded-xl border border-slate-700 font-mono text-xs text-emerald-400 font-bold flex items-center justify-center gap-2">
            <span>💻 http://localhost:5175/</span>
          </div>

          <div className="mt-6 flex flex-col gap-3">
            <button
              onClick={() => {
                setViewMode('pos');
                if (typeof window !== 'undefined') {
                  const url = new URL(window.location.href);
                  url.searchParams.delete('view');
                  window.history.replaceState({}, '', url.toString());
                }
              }}
              className="w-full py-3.5 bg-emerald-600 hover:bg-emerald-500 text-white font-bold rounded-xl shadow-lg transition active:opacity-85 cursor-pointer text-sm"
            >
              ← Return to Fast Checkout Register
            </button>

            <a
              href="http://localhost:5175/"
              target="_blank"
              rel="noreferrer"
              className="w-full py-2.5 bg-slate-700 hover:bg-slate-600 text-slate-200 font-semibold rounded-xl text-xs transition text-center"
            >
              Open Manager Laptop Hub (:5175) ↗
            </a>
          </div>

          {/* Emergency On-POS Unlock PIN */}
          <div className="mt-8 pt-6 border-t border-slate-700/60">
            <p className="text-xs text-slate-500 mb-3 font-semibold uppercase tracking-wider">
              Emergency Manager Override (Sunmi Local)
            </p>
            <div className="flex gap-2">
              <input
                type="password"
                maxLength={4}
                value={emergencyPinInput}
                onChange={(e) => {
                  setEmergencyPinInput(e.target.value);
                  setEmergencyPinError(false);
                }}
                placeholder="PIN"
                className="flex-1 text-center font-mono text-lg py-2 bg-slate-900 border border-slate-700 rounded-xl text-white placeholder-slate-600 focus:outline-none focus:ring-2 focus:ring-amber-500"
              />
              <button
                onClick={async () => {
                  const auth = await verifyManagerPinAsync(emergencyPinInput.trim(), apiBase);
                  if (auth.authorized) {
                    setEmergencyUnlocked(true);
                    setEmergencyPinError(false);
                  } else {
                    setEmergencyPinError(true);
                  }
                }}
                className="px-4 py-2 bg-amber-600 hover:bg-amber-500 text-white font-bold rounded-xl text-xs transition cursor-pointer"
              >
                Unlock
              </button>
            </div>
            {emergencyPinError && (
              <p className="text-xs text-red-400 mt-2 font-semibold">Invalid PIN. Authorized manager PIN required.</p>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (viewMode === 'dashboard') {
    const dashboardUrl = `http://${typeof window !== 'undefined' ? (window.location.hostname || 'localhost') : 'localhost'}:5177`;
    return (
      <div className="flex flex-col items-center justify-center min-h-screen bg-slate-900 text-white p-8 text-center select-none">
        <div className="w-16 h-16 rounded-2xl bg-blue-600/20 text-blue-400 border border-blue-500/30 flex items-center justify-center mb-4 text-2xl font-black">
          👔
        </div>
        <h2 className="text-2xl font-bold mb-2">Manager Command Center</h2>
        <p className="text-slate-400 max-w-sm mb-6 text-xs">
          The back-office suite runs on the Master Laptop. Tap below to launch or return to the register.
        </p>
        <div className="flex gap-3">
          <a
            href={dashboardUrl}
            target="_blank"
            rel="noreferrer"
            className="px-5 py-2.5 bg-blue-600 hover:bg-blue-700 text-white font-bold rounded-lg text-xs transition shadow-md"
          >
            Open Laptop Suite ↗
          </a>
          <button
            type="button"
            onClick={() => setViewMode('pos')}
            className="px-5 py-2.5 bg-slate-800 hover:bg-slate-700 text-slate-300 font-bold rounded-lg text-xs cursor-pointer"
          >
            Back to Cart
          </button>
        </div>
      </div>
    );
  }

  if (viewMode === 'stock') {
    return (
      <div style={{ height: '100vh', width: '100vw', backgroundColor: '#f8fafc', overflowY: 'auto' }}>
        <Suspense fallback={<div className="flex items-center justify-center h-screen w-screen bg-slate-50 text-slate-700 font-bold text-lg">Loading Stock & Inventory...</div>}>
          <StockManagement
            apiBase={apiBase}
            onBackToPos={() => {
              if (openedFromOwnerHub) {
                setOpenedFromOwnerHub(false);
                setViewMode('admin_dashboard');
              } else {
                setViewMode('pos');
              }
            }}
          />
        </Suspense>
      </div>
    );
  }

  if (viewMode === 'pnl') {
    if (!openedFromOwnerHub && !hasEntitlement('nbrVatAndLivePnl')) {
      return (
        <div style={{ height: '100vh', width: '100vw', overflowY: 'auto' }}>
          <TierUpgradeGate
            featureName="Live P&L & Margin Analytics"
            description="Real-time FIFO gross margin, operating expense deductions, and Bahrain 10% NBR VAT tax accounting are available starting on Plan 3."
            requiredTier="Plan 3 — Auto-Pilot (BD 69/mo)"
            currentTierLabel={planLabel}
            onBack={() => setViewMode('pos')}
          />
        </div>
      );
    }
    const terminalRawPnl = getActiveTerminalId();
    const pnlShiftActive = Boolean(
      shiftId ||
      (typeof localStorage !== 'undefined' &&
        (localStorage.getItem('active_shift_id') || localStorage.getItem('askar_shift_id')))
    );
    return (
      <Suspense fallback={<div className="flex items-center justify-center h-screen w-screen bg-[#0b090a] text-[#f8f9fa] font-bold text-sm">Loading P&amp;L &amp; Bill Photos...</div>}>
        <OwnerPnlAndBillsPage
          apiBase={apiBase}
          storeName={brandProfile?.displayName || getActiveStoreName()}
          terminalLabel={terminalRawPnl === 'T1' ? 'Terminal 01' : terminalRawPnl}
          isShiftActive={pnlShiftActive}
          onBack={() => {
            if (openedFromOwnerHub) {
              setOpenedFromOwnerHub(false);
              setViewMode('admin_dashboard');
            } else {
              setViewMode('pos');
            }
          }}
        />
      </Suspense>
    );
  }

  if (viewMode === 'master') {
    const terminalRawMaster = getActiveTerminalId();
    const masterShiftActive = Boolean(
      shiftId ||
      (typeof localStorage !== 'undefined' &&
        (localStorage.getItem('active_shift_id') || localStorage.getItem('askar_shift_id')))
    );
    return (
      <Suspense fallback={<div className="flex items-center justify-center h-screen w-screen bg-[#0b090a] text-[#f8f9fa] font-bold text-sm">Loading Master Cash Report...</div>}>
        <OwnerMasterCashPage
          apiBase={apiBase}
          storeName={brandProfile?.displayName || getActiveStoreName()}
          terminalLabel={terminalRawMaster === 'T1' ? 'Terminal 01' : terminalRawMaster}
          isShiftActive={masterShiftActive}
          onBack={() => {
            if (openedFromOwnerHub) {
              setOpenedFromOwnerHub(false);
              setViewMode('admin_dashboard');
            } else {
              setViewMode('pos');
            }
          }}
        />
      </Suspense>
    );
  }

  if (viewMode === 'catalog') {
    const terminalRawCatalog = getActiveTerminalId();
    const catalogShiftActive = Boolean(
      shiftId ||
      (typeof localStorage !== 'undefined' &&
        (localStorage.getItem('active_shift_id') || localStorage.getItem('askar_shift_id')))
    );
    return (
      <Suspense fallback={<div className="flex items-center justify-center h-screen w-screen bg-[#0b090a] text-[#f8f9fa] font-bold text-sm">Loading Product Catalog...</div>}>
        <OwnerProductCatalogPage
          apiBase={apiBase}
          storeName={brandProfile?.displayName || getActiveStoreName()}
          terminalLabel={terminalRawCatalog === 'T1' ? 'Terminal 01' : terminalRawCatalog}
          isShiftActive={catalogShiftActive}
          onBack={() => {
            fetchCatalog();
            if (openedFromOwnerHub) {
              setOpenedFromOwnerHub(false);
              setViewMode('admin_dashboard');
            } else {
              setViewMode('pos');
            }
          }}
        />
      </Suspense>
    );
  }

  if (viewMode === 'barcodes') {
    return (
      <div style={{ height: '100vh', width: '100vw', backgroundColor: '#f8fafc', overflowY: 'auto' }}>
        <Suspense fallback={<div className="flex items-center justify-center h-screen w-screen bg-slate-50 text-slate-700 font-bold text-lg">Loading Barcode Studio...</div>}>
          <BarcodeGenerator
            apiBase={apiBase}
            onBackToPos={() => setViewMode('pos')}
          />
        </Suspense>
      </div>
    );
  }

  if (viewMode === 'scale_labels') {
    return (
      <div style={{ height: '100vh', width: '100vw', backgroundColor: '#f8fafc', overflowY: 'auto' }}>
        <Suspense fallback={<div className="flex items-center justify-center h-screen w-screen bg-slate-50 text-slate-700 font-bold text-lg">Loading Scale Label Studio...</div>}>
          <ScaleLabelStudio
            storeName={brandProfile?.displayName || getActiveStoreName()}
            onBackToPos={() => setViewMode('pos')}
          />
        </Suspense>
      </div>
    );
  }

  if (viewMode === 'produce' || viewMode === 'price_change') {
    return (
      <div style={{ height: '100vh', width: '100vw', backgroundColor: '#0b090a', overflowY: 'auto' }}>
        <Suspense fallback={<div className="flex items-center justify-center h-screen w-screen bg-[#0b090a] text-[#f8f9fa] font-bold text-lg">Loading Produce &amp; Price Commander...</div>}>
          <ProducePriceCommander
            apiBase={apiBase}
            initialMode={viewMode === 'price_change' ? '60s' : 'catalog'}
            fromOwnerHub={openedFromOwnerHub}
            onBackToPos={() => {
              fetchCatalog();
              if (openedFromOwnerHub) {
                setOpenedFromOwnerHub(false);
                setViewMode('admin_dashboard');
              } else {
                setViewMode('pos');
              }
            }}
          />
        </Suspense>
      </div>
    );
  }

  if (viewMode === 'khata') {
    return (
      <div style={{ height: '100vh', width: '100vw', backgroundColor: '#f8fafc', overflowY: 'auto' }}>
        <Suspense fallback={<div className="flex items-center justify-center h-screen w-screen bg-slate-50 text-slate-700 font-bold text-lg">Loading Khata Ledgers...</div>}>
          <KhataLedger
            apiBase={apiBase}
            onBackToPos={() => setViewMode('pos')}
          />
        </Suspense>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-screen w-screen bg-[#0b090a] overflow-hidden font-sans select-none text-[#f8f9fa] relative">

      {/* Instant Non-blocking Toast Notification */}
      {toast && (
        <div
          className={`fixed top-4 left-1/2 -translate-x-1/2 z-[9999] px-6 py-3 rounded-xl shadow-2xl font-bold text-sm flex items-center gap-2 text-white animate-in slide-in-from-top-2 ${toast.type === 'success' ? 'bg-emerald-600' : toast.type === 'error' ? 'bg-red-600' : 'bg-slate-800'
            }`}
        >
          {toast.message}
        </div>
      )}

      {/* Disaster Recovery 60s Outage Warning Banner */}
      {showDrPrompt && !isCloudModeActive && (
        <div className="bg-orange-500 text-white px-4 py-2.5 font-bold flex justify-between items-center z-50 shadow-md">
          <span className="text-xs sm:text-sm">⚠️ CRITICAL: Local Server is unresponsive (60s+ outage). Local offline sales active.</span>
          <button
            type="button"
            onClick={() => setIsCloudModeActive(true)}
            className="bg-red-700 hover:bg-red-800 text-white text-xs px-3 py-1.5 rounded-lg shadow-sm font-bold transition active:opacity-85 cursor-pointer ml-3 shrink-0"
          >
            Activate Cloud Fallback Mode
          </button>
        </div>
      )}

      {/* Cloud Mode Active Indicator */}
      {isCloudModeActive && (
        <div className="bg-red-600 text-white p-1.5 text-center font-bold text-xs tracking-widest shadow-md flex items-center justify-center gap-3 z-50">
          <span>⚡ EMERGENCY CLOUD MODE ACTIVE ⚡</span>
          <button
            type="button"
            onClick={() => setIsCloudModeActive(false)}
            className="text-[11px] underline font-normal hover:text-red-200 cursor-pointer"
          >
            (Switch Back to Local Server)
          </button>
        </div>
      )}

      {/* TOP FULL-WIDTH HEADER */}
      {showNotifBanner && (
        <div className="bg-gradient-to-r from-blue-900 via-indigo-900 to-slate-900 text-white px-4 py-2 flex items-center justify-between border-b border-blue-500/30 z-40 shadow-md">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-xl bg-blue-600/30 border border-blue-400/40 flex items-center justify-center text-blue-300 shrink-0">
              <Bell size={16} />
            </div>
            <div>
              <p className="text-xs font-black tracking-tight flex items-center gap-2">
                <span>Enable Transaction Push Alerts</span>
                <span className="text-[9px] px-1.5 py-0.2 rounded bg-blue-500/30 text-blue-200 font-mono font-bold">
                  PWA
                </span>
              </p>
              <p className="text-[11px] text-blue-200/80">
                Receive instant sound & notification banners on this device for all store sales, payments, and refunds.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleEnablePushNotifications}
              className="px-3.5 py-1.5 bg-blue-600 hover:bg-blue-500 text-white font-bold text-xs rounded-xl shadow-md transition-colors duration-75 active:opacity-85 cursor-pointer flex items-center gap-1.5"
            >
              <Bell size={13} />
              <span>Enable Alerts</span>
            </button>
            <button
              type="button"
              onClick={handleDismissNotifBanner}
              className="p-1.5 text-slate-400 hover:text-white rounded-lg transition-colors duration-75 cursor-pointer"
              title="Dismiss"
            >
              <X size={15} />
            </button>
          </div>
        </div>
      )}
      <header className="h-12 bg-[#161416] border-b border-[#2b272a] flex items-center justify-between px-3.5 shrink-0 z-20 select-none">
        {/* Left: Hamburger + Brand Only */}
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => setShowHamburgerMenu(true)}
            className="h-9 w-9 flex items-center justify-center rounded-lg bg-transparent hover:bg-white/5 active:opacity-80 text-[#f8f9fa] transition cursor-pointer border-0"
            title="Open Operations & Tools Menu [Esc to close]"
          >
            <Menu size={20} />
          </button>

          <h1
            onDoubleClick={() => setShowDevPanel((prev) => !prev)}
            className="font-black text-xl tracking-tight text-[#f8f9fa] cursor-pointer select-none whitespace-nowrap"
            title="Double-click to toggle Dev Tools (or Ctrl+Shift+D)"
          >
            {getActiveStoreName()}
          </h1>

          {/* Enterprise Unified System & Devices Hub Pill */}
          <button
            type="button"
            onClick={() => setShowDeviceHub(true)}
            className="h-8 px-2.5 rounded-lg bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] text-[11px] font-bold text-[#ced4da] hover:text-white flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            title="Open System, Printer, NFC, Customer HDMI Screen, Backup & Updates"
          >
            <ShieldCheck size={13} className="text-emerald-400" />
            <span className="hidden sm:inline">Devices</span>
          </button>

          {/* Plan 2+ In-App Executive Owner Hub Switcher (never shown on Plan 1) */}
          {hasEntitlement('localEdgeServer') && (
            <button
              type="button"
              onClick={() => setViewMode('admin_dashboard')}
              className="h-8 px-2.5 rounded-lg bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-400/40 text-[11px] font-bold text-indigo-200 flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
              title="Open Executive Owner Dashboard (/admin/) inside this window"
            >
              <BarChart3 size={13} />
              <span className="hidden md:inline">Owner Hub</span>
            </button>
          )}

          {/* Public SaaS / Canary Exit Pill: switch stores or return to Store #1 safely */}
          {(isPublicSaasOrigin() || getActiveStoreId().startsWith('store_canary_')) && (
            <button
              type="button"
              onClick={() => {
                clearActiveStoreBinding();
                window.location.href = '/login';
              }}
              className="h-8 px-2.5 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/40 text-[11px] font-bold text-amber-200 flex items-center gap-1 cursor-pointer whitespace-nowrap"
              title="Sign out of this store session and switch store"
            >
              <span>{getActiveStoreId().startsWith('store_canary_') ? 'Exit Canary' : 'Switch Store'}</span>
            </button>
          )}
        </div>

        {/* Right: Borderless Text Actions & ONLINE Indicator */}
        <div className="flex items-center gap-1.5">
          {/* F12 SEARCH TRIGGER BUTTON */}
          <button
            type="button"
            onClick={() => {
              fetchCatalog();
              setShowF12SearchModal(true);
            }}
            className="h-9 flex items-center gap-1.5 px-3 bg-transparent hover:bg-white/5 active:opacity-80 text-[#f8f9fa] font-bold rounded-lg text-xs border-0 transition-colors duration-75 cursor-pointer whitespace-nowrap"
            title="Manual item search overlay [F12]"
          >
            <span>Search</span>
          </button>

          {/* KHATA (F3) */}
          <button
            type="button"
            onClick={() => {
              setShowKhataHub(true);
              loadCustomers();
            }}
            className="h-9 flex items-center gap-1.5 px-3 bg-transparent hover:bg-white/5 active:opacity-80 text-[#f8f9fa] font-bold rounded-lg text-xs border-0 transition-colors duration-75 cursor-pointer whitespace-nowrap"
            title="Khata Hub & Customer Ledger [F3]"
          >
            <span>Khata</span>
          </button>

          {/* EXPENSE / CASH OUT */}
          <button
            type="button"
            onClick={() => {
              setShowCashOutModal(true);
            }}
            className="h-9 flex items-center gap-1.5 px-3 bg-transparent hover:bg-white/5 active:opacity-80 text-[#f8f9fa] font-bold rounded-lg text-xs border-0 transition-colors duration-75 cursor-pointer whitespace-nowrap"
            title="Record Expense / Drawer Cash-Out"
          >
            <span>Expense</span>
          </button>

          {/* OFFLINE SALES QUEUE DRAIN BADGE (Only when queued items > 0) */}
          {offlinePendingCount > 0 && (
            <button
              type="button"
              onClick={openQueueInspector}
              disabled={isDrainingOfflineSales}
              className={`h-8 flex items-center gap-1.5 px-2.5 rounded-lg font-bold text-xs transition-colors duration-75 cursor-pointer select-none border ${
                offlineSyncError || outboxSyncFailure
                  ? 'bg-red-500/25 hover:bg-red-500/35 text-red-200 border-red-400/60'
                  : 'bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border-amber-400/40'
              }`}
              title={
                offlineSyncError || outboxSyncFailure
                  ? `Sync error: ${offlineSyncError || outboxSyncFailure}. Tap to inspect or retry.`
                  : 'Offline items queued in device memory. Tap to inspect or sync.'
              }
            >
              <RefreshCw size={12} className={isDrainingOfflineSales ? "animate-spin" : ""} />
              <span>{offlinePendingCount} {offlineSyncError || outboxSyncFailure ? 'Sync Error' : 'Queued'}</span>
            </button>
          )}

          {/* BORDERLESS FULL-CAPS ONLINE STATUS */}
          <SyncTrafficLight
            status={syncStatus}
            lastSyncTime={lastSyncTime}
            offlineHours={offlineHours}
            onSyncNow={performSync}
            onBackupNow={exportDatabaseBackup}
            isExporting={isExporting}
            className="h-9 px-2"
          />
        </div>
      </header>

      {/* ☰ HAMBURGER OPERATIONS & BACK-OFFICE DRAWER (OBSIDIAN DARK) */}
      {showHamburgerMenu && (
        <div className="fixed inset-0 z-50 overflow-hidden select-none">
          {/* Backdrop */}
          <div
            className="fixed inset-0 bg-black/78 transition-opacity"
            onClick={() => setShowHamburgerMenu(false)}
          />

          {/* Slide-out Drawer Panel */}
          <aside className="fixed inset-y-0 left-0 w-[392px] max-w-[92vw] bg-[#0b090a] border-r border-[#2b272a] text-[#f8f9fa] shadow-2xl flex flex-col z-50 animate-in slide-in-from-left duration-200">
            {/* Drawer Header */}
            <div className="px-4 py-3.5 border-b border-[#2b272a] flex items-center justify-between bg-[#161416] shrink-0">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-[#221f21] border border-[#383336] flex items-center justify-center text-[#f8f9fa] font-black text-xs">
                  AP
                </div>
                <div>
                  <h2 className="font-black text-base tracking-tight text-[#f8f9fa] flex items-center gap-2">
                    {brandProfile?.displayName || getActiveStoreName()} Tools
                    <span className="text-[9px] font-mono font-black px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400 border border-emerald-500/40">
                      LIVE
                    </span>
                  </h2>
                  <p className="text-[11px] text-[#adb5bd] font-medium">
                    {localStorage.getItem('active_shift_cashier') || 'Register 01'} • Active Shift
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowHamburgerMenu(false)}
                className="w-9 h-9 rounded-xl bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] text-[#adb5bd] hover:text-white flex items-center justify-center transition cursor-pointer"
                title="Close Menu [Esc]"
              >
                <X size={16} />
              </button>
            </div>

            {/* Content Area */}
            <div className="flex-1 overflow-y-auto p-4 space-y-4">
              {/* GROUP 1: CASHIER & OPERATIONS (TOP SLOT) */}
              <div>
                <div className="text-[10px] font-black uppercase tracking-wider text-[#adb5bd] mb-2 flex items-center justify-between">
                  <span>Cashier &amp; Operations</span>
                  <span className="text-[#6c757d] font-mono text-[9px]">REGISTER</span>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  {/* RECEIVING (Plan 3+ Purchase Order / Blind Receiving only) */}
                  {hasEntitlement('predictiveRestockAndReceiving') && (
                    <button
                      type="button"
                      onClick={() => {
                        setShowHamburgerMenu(false);
                        setShowOrderHistoryDrawer(false);
                        setShowReceivingDrawer(true);
                      }}
                      className="p-3 bg-[#161416] hover:bg-[#221f21] border border-[#2b272a] rounded-xl transition cursor-pointer text-left flex items-center gap-2.5"
                    >
                      <span className="w-8 h-8 rounded-lg bg-[#221f21] border border-[#383336] flex items-center justify-center text-[#f8f9fa] shrink-0">
                        <Truck size={15} />
                      </span>
                      <span className="text-xs font-extrabold text-[#f8f9fa]">Receiving</span>
                    </button>
                  )}

                  {/* REFUND */}
                  <button
                    type="button"
                    onClick={() => {
                      setShowHamburgerMenu(false);
                      setIsReturnMode(false);
                      setShowRefundModal(true);
                    }}
                    className="p-3 bg-[#161416] hover:bg-[#221f21] border border-[#2b272a] rounded-xl transition cursor-pointer text-left flex items-center gap-2.5"
                  >
                    <span className="w-8 h-8 rounded-lg bg-[#221f21] border border-[#383336] flex items-center justify-center text-[#f8f9fa] shrink-0">
                      <RotateCcw size={15} />
                    </span>
                    <span className="text-xs font-extrabold text-[#f8f9fa]">Refund</span>
                  </button>

                  {/* CASH OUT */}
                  <button
                    type="button"
                    onClick={() => {
                      setShowHamburgerMenu(false);
                      setShowCashOutModal(true);
                    }}
                    className="p-3 bg-[#161416] hover:bg-[#221f21] border border-[#2b272a] rounded-xl transition cursor-pointer text-left flex items-center gap-2.5"
                  >
                    <span className="w-8 h-8 rounded-lg bg-[#221f21] border border-[#383336] flex items-center justify-center text-[#f8f9fa] shrink-0">
                      <Banknote size={15} />
                    </span>
                    <span className="text-xs font-extrabold text-[#f8f9fa]">Cash Out</span>
                  </button>

                  {/* CLOSE SHIFT */}
                  <button
                    type="button"
                    onClick={() => {
                      setShowHamburgerMenu(false);
                      setShowBlindCloseModal(true);
                    }}
                    className={`p-3 bg-[#161416] hover:bg-[#221f21] border border-[#2b272a] rounded-xl transition cursor-pointer text-left flex items-center gap-2.5 ${!hasEntitlement('predictiveRestockAndReceiving') ? 'col-span-2' : ''}`}
                  >
                    <span className="w-8 h-8 rounded-lg bg-[#221f21] border border-[#383336] flex items-center justify-center text-[#f8f9fa] shrink-0">
                      <Lock size={15} />
                    </span>
                    <span className="text-xs font-extrabold text-[#f8f9fa]">Close Shift</span>
                  </button>
                </div>
              </div>

              {/* GROUP 2: SALES, KHATA & REPRINTS */}
              <div>
                <div className="text-[10px] font-black uppercase tracking-wider text-[#adb5bd] mb-2 flex items-center justify-between">
                  <span>Sales, Khata &amp; Reprints</span>
                  <span className="text-[#6c757d] font-mono text-[9px]">HISTORY</span>
                </div>
                <div className="space-y-2">
                  {/* STOCK-IN WORKBENCH (BILLS, GRN, AP & PDC) */}
                  <button
                    type="button"
                    onClick={() => {
                      setShowHamburgerMenu(false);
                      setShowStockInWorkbench(true);
                    }}
                    className="w-full flex items-center justify-between p-3 bg-[#161416] hover:bg-[#221f21] border border-emerald-500/35 rounded-xl transition cursor-pointer text-left"
                  >
                    <div className="flex items-center gap-3">
                      <span className="w-8 h-8 rounded-lg bg-emerald-500/15 border border-emerald-500/40 flex items-center justify-center text-emerald-400 shrink-0">
                        <Truck size={15} />
                      </span>
                      <div>
                        <div className="text-xs font-extrabold text-[#f8f9fa]">Stock-In Workbench</div>
                        <div className="text-[10.5px] text-[#adb5bd]">Bill photo QR, GRN, carton scan &amp; supplier AP</div>
                      </div>
                    </div>
                    <span className="px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-[10px] font-mono font-bold text-emerald-300">NEW</span>
                  </button>

                  {/* DEPOSIT / SALFAH */}
                  <button
                    type="button"
                    onClick={() => {
                      setShowHamburgerMenu(false);
                      setShowDepositSalfahWizard(true);
                      loadCustomers();
                    }}
                    className="w-full flex items-center justify-between p-3 bg-[#161416] hover:bg-[#221f21] border border-[#2b272a] rounded-xl transition cursor-pointer text-left"
                  >
                    <div className="flex items-center gap-3">
                      <span className="w-8 h-8 rounded-lg bg-[#221f21] border border-[#383336] flex items-center justify-center text-[#f8f9fa] shrink-0">
                        <Banknote size={15} />
                      </span>
                      <div>
                        <div className="text-xs font-extrabold text-[#f8f9fa]">Deposit / Salfah</div>
                        <div className="text-[10.5px] text-[#adb5bd]">Card security deposit &amp; cash advance wizard</div>
                      </div>
                    </div>
                    <span className="px-2 py-0.5 rounded bg-[#221f21] border border-[#383336] text-[10px] font-mono font-bold text-[#ced4da]">⚡</span>
                  </button>

                  {/* PREVIOUS BILLS (F9) */}
                  <button
                    type="button"
                    onClick={() => {
                      setShowHamburgerMenu(false);
                      setShowPreviousBillsModal(true);
                    }}
                    className="w-full flex items-center justify-between p-3 bg-[#161416] hover:bg-[#221f21] border border-[#2b272a] rounded-xl transition cursor-pointer text-left"
                  >
                    <div className="flex items-center gap-3">
                      <span className="w-8 h-8 rounded-lg bg-[#221f21] border border-[#383336] flex items-center justify-center text-[#f8f9fa] shrink-0">
                        <Receipt size={15} />
                      </span>
                      <div>
                        <div className="text-xs font-extrabold text-[#f8f9fa]">Previous Bills &amp; Reprints</div>
                        <div className="text-[10.5px] text-[#adb5bd]">Search past invoices &amp; re-issue tax receipt</div>
                      </div>
                    </div>
                    <kbd className="text-[10px] font-mono bg-[#221f21] text-[#ced4da] border border-[#383336] px-2 py-0.5 rounded">F9</kbd>
                  </button>

                  {/* ORDER HISTORY DRAWER */}
                  <button
                    type="button"
                    onClick={() => {
                      setShowHamburgerMenu(false);
                      setShowReceivingDrawer(false);
                      setShowOrderHistoryDrawer(true);
                    }}
                    className="w-full flex items-center justify-between p-3 bg-[#161416] hover:bg-[#221f21] border border-[#2b272a] rounded-xl transition cursor-pointer text-left"
                  >
                    <div className="flex items-center gap-3">
                      <span className="w-8 h-8 rounded-lg bg-[#221f21] border border-[#383336] flex items-center justify-center text-[#f8f9fa] shrink-0">
                        <FileText size={15} />
                      </span>
                      <div>
                        <div className="text-xs font-extrabold text-[#f8f9fa]">Today's Bills (Cancel Bill)</div>
                        <div className="text-[10.5px] text-[#adb5bd]">View shift bills or cancel a bill &amp; return stock</div>
                      </div>
                    </div>
                  </button>

                  {/* MESS GROUPS */}
                  <button
                    type="button"
                    onClick={() => {
                      setShowHamburgerMenu(false);
                      setShowMessModal(true);
                    }}
                    className="w-full flex items-center justify-between p-3 bg-[#161416] hover:bg-[#221f21] border border-[#2b272a] rounded-xl transition cursor-pointer text-left"
                  >
                    <div className="flex items-center gap-3">
                      <span className="w-8 h-8 rounded-lg bg-[#221f21] border border-[#383336] flex items-center justify-center text-[#f8f9fa] shrink-0">
                        <Users size={15} />
                      </span>
                      <div>
                        <div className="text-xs font-extrabold text-[#f8f9fa]">Mess &amp; Group Accounts</div>
                        <div className="text-[10.5px] text-[#adb5bd]">Bulk meal billing &amp; corporate ledger</div>
                      </div>
                    </div>
                  </button>

                  {/* SETTINGS (THERMAL RECEIPT STYLE + DIAGNOSTICS) */}
                  <button
                    type="button"
                    onClick={() => {
                      setShowHamburgerMenu(false);
                      setShowPrinterStyleModal(true);
                    }}
                    className="w-full flex items-center justify-between p-3 bg-[#161416] hover:bg-[#221f21] border border-[#2b272a] rounded-xl transition cursor-pointer text-left"
                  >
                    <div className="flex items-center gap-3">
                      <span className="w-8 h-8 rounded-lg bg-[#221f21] border border-[#383336] flex items-center justify-center text-[#f8f9fa] shrink-0">
                        <Settings size={15} />
                      </span>
                      <div>
                        <div className="text-xs font-extrabold text-[#f8f9fa]">Settings</div>
                        <div className="text-[10.5px] text-[#adb5bd]">Thermal Receipt Style &amp; Diagnostics</div>
                      </div>
                    </div>
                      <span className="px-2 py-0.5 rounded bg-[#221f21] text-[#ced4da] border border-[#383336] font-mono text-[10px] font-black">
                      {receiptFormat.toUpperCase()} ›
                    </span>
                  </button>
                </div>
              </div>

              {/* GROUP 3: TIER-SCOPED SURFACE ROUTING (PLAN 1 SELF-CONTAINED vs PLAN 2+ SEPARATE EXECUTIVE SUITE) */}
              <div>
                {(() => {
                  const hasSeparateDashboard = hasEntitlement('localEdgeServer');
                  const cloudAdminUrl = ((import.meta as any).env?.VITE_CLOUD_ADMIN_URL || '').trim().replace(/\/+$/, '');
                  const hasLocalAdmin = isLocalPosBackendOrigin();
                  const runProtectedOwnerAction = (action: () => void) => {
                    setShowHamburgerMenu(false);
                    if (plan1AdminUnlocked) {
                      action();
                      return;
                    }
                    pendingPlan1ActionRef.current = action;
                    setPlan1PinInput('');
                    setPlan1PinError('');
                    setPlan1PinModalOpen(true);
                  };

                  const openSeparateExecutiveDashboard = (tabId?: string) => {
                    setShowHamburgerMenu(false);
                    const storeParam = getActiveStoreId();
                    const queryParts: string[] = [];
                    if (storeParam) queryParts.push(`store=${encodeURIComponent(storeParam)}`);
                    if (tabId) queryParts.push(`tab=${encodeURIComponent(tabId)}`);
                    const qs = queryParts.length > 0 ? `?${queryParts.join('&')}` : '';
                    if (hasLocalAdmin) {
                      window.open(`/admin/${qs}`, '_blank', 'noopener,noreferrer');
                    } else if (cloudAdminUrl) {
                      window.open(`${cloudAdminUrl}/${qs}`, '_blank', 'noopener,noreferrer');
                    } else if (apiBase) {
                      runProtectedOwnerAction(() => setViewMode('admin_dashboard'));
                    } else {
                      showToast('Separate Owner Dashboard URL not configured for remote APK yet.', 'info');
                    }
                  };

                  if (!hasSeparateDashboard) {

                    const starterTools = [
                      {
                        title: 'Reports',
                        sub: 'Today & dated tx',
                        icon: <BarChart3 size={15} />,
                        iconClass: 'text-emerald-400',
                        action: () => setViewMode('master')
                      },
                      {
                        title: 'Product Catalog',
                        sub: 'Full items & prices',
                        icon: <Layers size={15} />,
                        iconClass: 'text-amber-400',
                        action: () => setViewMode('catalog')
                      },
                      {
                        title: 'Stock & Qty',
                        sub: 'Manage inventory',
                        icon: <Package size={15} />,
                        iconClass: 'text-sky-400',
                        action: () => setViewMode('stock')
                      },
                      {
                        title: '60s Prices',
                        sub: 'Flash price update',
                        icon: <Sparkles size={15} />,
                        iconClass: 'text-yellow-400',
                        action: () => setViewMode('price_change')
                      },
                      {
                        title: 'Daily Produce',
                        sub: 'Fruits & veggies',
                        icon: <Tag size={15} />,
                        iconClass: 'text-lime-400',
                        action: () => setViewMode('produce')
                      },
                      {
                        title: 'Barcode Labels',
                        sub: 'Stickers & shelf tags',
                        icon: <Printer size={15} />,
                        iconClass: 'text-purple-400',
                        action: () => setViewMode('barcodes')
                      },
                      {
                        title: 'Scale Labels',
                        sub: 'PLU & weighed barcodes',
                        icon: <Scale size={15} />,
                        iconClass: 'text-indigo-400',
                        action: () => setViewMode('scale_labels')
                      },
                      {
                        title: 'Khata Ledgers',
                        sub: 'Debt radar & parties',
                        icon: <Users size={15} />,
                        iconClass: 'text-rose-400',
                        action: () => setViewMode('khata')
                      }
                    ];

                    return (
                      <>
                        <div className="text-[10px] font-black uppercase tracking-wider text-[#adb5bd] mb-2 flex items-center justify-between">
                          <span>Store Manager Tools (In-POS)</span>
                          {plan1AdminUnlocked ? (
                            <button
                              type="button"
                              onClick={() => {
                                setPlan1AdminUnlocked(false);
                                try {
                                  sessionStorage.removeItem('askar_plan1_mgr_unlocked');
                                  sessionStorage.removeItem('askar_plan1_mgr_pin');
                                } catch {}
                                showToast('🔒 Manager tools locked behind Owner PIN', 'info');
                              }}
                              className="flex items-center gap-1 text-emerald-400 hover:text-amber-300 font-mono text-[9px] cursor-pointer"
                              title="Click to re-lock management screens"
                            >
                              <ShieldCheck size={11} /> UNLOCKED · LOCK
                            </button>
                          ) : (
                            <span className="flex items-center gap-1 text-amber-400 font-mono text-[9px]">
                              <Lock size={10} /> OWNER PIN
                            </span>
                          )}
                        </div>
                        <div className="grid grid-cols-2 gap-2">
                          {starterTools.map((item) => (
                            <button
                              key={item.title}
                              type="button"
                              onClick={() => runProtectedOwnerAction(item.action)}
                              className="p-3 bg-[#161416] hover:bg-[#221f21] border border-[#2b272a] rounded-xl transition cursor-pointer text-left flex items-center gap-2.5"
                            >
                              <span className={`w-8 h-8 rounded-lg bg-[#221f21] border border-[#383336] flex items-center justify-center ${item.iconClass} shrink-0`}>
                                {item.icon}
                              </span>
                              <div className="min-w-0">
                                <div className="text-xs font-extrabold text-[#f8f9fa] truncate">{item.title}</div>
                                <div className="text-[10px] text-[#adb5bd] truncate">{item.sub}</div>
                              </div>
                            </button>
                          ))}
                        </div>
                        <button
                          type="button"
                          onClick={() => runProtectedOwnerAction(() => setShowBenefitPayConfigModal(true))}
                          className="mt-2 w-full flex items-center justify-between p-3 bg-[#161416] hover:bg-[#221f21] border border-[#2b272a] rounded-xl transition cursor-pointer text-left"
                        >
                          <div className="flex items-center gap-3">
                            <span className="w-8 h-8 rounded-lg bg-[#221f21] border border-[#383336] flex items-center justify-center text-cyan-400 shrink-0">
                              <Banknote size={15} />
                            </span>
                            <div>
                              <div className="text-xs font-extrabold text-[#f8f9fa]">BenefitPay Merchant Settings</div>
                              <div className="text-[10.5px] text-[#adb5bd]">Configure Fawri+ IBAN &amp; QR alias inside terminal</div>
                            </div>
                          </div>
                          <span className="px-2 py-0.5 rounded bg-[#221f21] text-[#ced4da] border border-[#383336] font-mono text-[10px] font-black">
                            Fawri+
                          </span>
                        </button>

                        {/* Plan 2 & Plan 3 Upgrade Discovery Tiles (Locked 🔒) */}
                        <div className="mt-3 pt-3 border-t border-[#2b272a]">
                          <div className="text-[10px] font-black uppercase tracking-wider text-amber-300/90 mb-2 flex items-center justify-between">
                            <span>Pro Upgrades (Tap to Preview &amp; Unlock)</span>
                            <Lock size={10} className="text-amber-400" />
                          </div>
                          <div className="grid grid-cols-2 gap-2">
                            <button
                              type="button"
                              onClick={() => {
                                setShowHamburgerMenu(false);
                                setLockedGateModule({
                                  featureName: 'Executive Owner Hub, Shift Audit & Live Eye',
                                  description: 'Run an on-premise Master Edge Box (up to 3 counters over Wi-Fi), watch live Register Spy, audit cashier blind shifts, and get WhatsApp Owner Pulse alerts.',
                                  requiredTier: 'Plan 2 — Live Eye (BD 29/mo)'
                                });
                              }}
                              className="p-3 bg-[#161416] hover:bg-[#221f21] border border-amber-500/25 rounded-xl transition cursor-pointer text-left flex items-center gap-2.5"
                            >
                              <span className="w-8 h-8 rounded-lg bg-amber-500/10 border border-amber-500/30 flex items-center justify-center text-amber-400 shrink-0">
                                <Lock size={14} />
                              </span>
                              <div className="min-w-0">
                                <div className="text-xs font-extrabold text-[#f8f9fa] truncate">Owner Hub &amp; Spy</div>
                                <div className="text-[10px] text-amber-300/90 truncate">Live Eye · BD 29</div>
                              </div>
                            </button>

                            <button
                              type="button"
                              onClick={() => {
                                setShowHamburgerMenu(false);
                                setLockedGateModule({
                                  featureName: 'Live P&L, Bahrain NBR VAT & Receiving OCR',
                                  description: 'Unlock 5 counters, automated 10% NBR VAT receipts, real-time FIFO P&L, Managed Accountant supplier bill OCR (50 bills/mo), and 2-way WhatsApp approvals.',
                                  requiredTier: 'Plan 3 — Auto-Pilot (BD 69/mo)'
                                });
                              }}
                              className="p-3 bg-[#161416] hover:bg-[#221f21] border border-emerald-500/25 rounded-xl transition cursor-pointer text-left flex items-center gap-2.5"
                            >
                              <span className="w-8 h-8 rounded-lg bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-center text-emerald-400 shrink-0">
                                <Lock size={14} />
                              </span>
                              <div className="min-w-0">
                                <div className="text-xs font-extrabold text-[#f8f9fa] truncate">VAT, P&amp;L &amp; Bills</div>
                                <div className="text-[10px] text-emerald-300/90 truncate">Auto-Pilot · BD 69</div>
                              </div>
                            </button>
                          </div>
                        </div>
                      </>
                    );
                  }

                  return (
                    <>
                      <div className="text-[10px] font-black uppercase tracking-wider text-[#adb5bd] mb-2 flex items-center justify-between">
                        <span>Reports &amp; Executive Suite</span>
                        <span className="text-[#6c757d] font-mono text-[9px]">OWNER PIN</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => runProtectedOwnerAction(() => setViewMode('sunmi_reports'))}
                        className="mb-2 w-full flex items-center justify-between p-3 bg-[#161416] hover:bg-[#221f21] border border-emerald-500/35 rounded-xl transition cursor-pointer text-left"
                      >
                        <div className="flex items-center gap-3">
                          <span className="w-8 h-8 rounded-lg bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400 shrink-0">
                            <BarChart3 size={15} />
                          </span>
                          <div>
                            <div className="text-xs font-extrabold text-[#f8f9fa]">Reports &amp; Sales Ledger</div>
                            <div className="text-[10.5px] text-[#adb5bd]">Today, dated tx, Cash/Benefit/Khata &amp; CSV in-POS</div>
                          </div>
                        </div>
                        <span className="px-2 py-0.5 rounded bg-[#221f21] text-emerald-300 border border-emerald-500/30 font-mono text-[10px] font-black">
                          IN-POS
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => openSeparateExecutiveDashboard()}
                        className="w-full flex items-center justify-between p-3 bg-[#161416] hover:bg-[#221f21] border border-amber-500/30 rounded-xl transition cursor-pointer text-left"
                      >
                        <div className="flex items-center gap-3">
                          <span className="w-8 h-8 rounded-lg bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-400 shrink-0">
                            <ExternalLink size={15} />
                          </span>
                          <div>
                            <div className="text-xs font-extrabold text-[#f8f9fa]">Open Separate Owner Dashboard</div>
                            <div className="text-[10.5px] text-[#adb5bd]">Executive UI: Register Spy, Shift Audits, Live P&amp;L, VAT &amp; Fleet</div>
                          </div>
                        </div>
                        <span className="px-2 py-0.5 rounded bg-[#221f21] text-amber-300 border border-amber-500/30 font-mono text-[10px] font-black">
                          {hasLocalAdmin ? '/ADMIN ↗' : cloudAdminUrl ? 'CLOUD ↗' : 'IN-APP'}
                        </span>
                      </button>
                      {!hasEntitlement('nbrVatAndLivePnl') && (
                        <button
                          type="button"
                          onClick={() => {
                            setShowHamburgerMenu(false);
                            setLockedGateModule({
                              featureName: 'Live P&L, Bahrain NBR VAT & Receiving OCR',
                              description: 'Unlock 5 counters, automated 10% NBR VAT receipts, real-time FIFO P&L, Managed Accountant supplier bill OCR (50 bills/mo), and 2-way WhatsApp approvals.',
                              requiredTier: 'Plan 3 — Auto-Pilot (BD 69/mo)'
                            });
                          }}
                          className="mt-2 w-full flex items-center justify-between p-3 bg-[#161416] hover:bg-[#221f21] border border-emerald-500/25 rounded-xl transition cursor-pointer text-left"
                        >
                          <div className="flex items-center gap-3">
                            <span className="w-8 h-8 rounded-lg bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-center text-emerald-400 shrink-0">
                              <Lock size={15} />
                            </span>
                            <div>
                              <div className="text-xs font-extrabold text-[#f8f9fa]">Unlock VAT, P&amp;L &amp; Receiving OCR</div>
                              <div className="text-[10.5px] text-emerald-300/90">Upgrade Live Eye → Auto-Pilot (5 Counters · BD 69/mo)</div>
                            </div>
                          </div>
                          <span className="px-2 py-0.5 rounded bg-[#221f21] text-emerald-300 border border-emerald-500/30 font-mono text-[10px] font-black">
                            LOCKED 🔒
                          </span>
                        </button>
                      )}
                    </>
                  );
                })()}
              </div>
            </div>

            {/* Drawer Footer */}
            <div className="px-4 py-3 border-t border-[#2b272a] bg-[#161416] flex items-center justify-between shrink-0">
              <span className="text-xs font-bold text-[#adb5bd]">{brandProfile?.displayName || getActiveStoreName()} · {planLabel}</span>
              <span className="text-[10px] font-mono text-[#6c757d]">v2.5 • Sunmi D2 Mini</span>
            </div>
          </aside>
        </div>
      )}

      {/* PLAN 1 IN-TERMINAL OWNER PIN MODAL (Session Lock for Catalog / Reports / Stock / Pricing) */}
      {plan1PinModalOpen && (
        <div className="fixed inset-0 z-[1200] bg-black/82 flex items-center justify-center p-4">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (plan1PinVerifying || !plan1PinInput.trim()) return;
              setPlan1PinVerifying(true);
              setPlan1PinError('');
              try {
                const res = await verifyManagerPinAsync(plan1PinInput.trim(), apiBase);
                if (res.authorized) {
                  setPlan1AdminUnlocked(true);
                  try {
                    sessionStorage.setItem('askar_plan1_mgr_unlocked', '1');
                    sessionStorage.setItem('askar_plan1_mgr_pin', plan1PinInput.trim());
                  } catch {}
                  setPlan1PinModalOpen(false);
                  const nextFn = pendingPlan1ActionRef.current;
                  pendingPlan1ActionRef.current = null;
                  if (nextFn) nextFn();
                } else {
                  setPlan1PinError(res.error || 'Invalid Manager / Owner PIN');
                }
              } catch {
                setPlan1PinError('PIN verification failed');
              } finally {
                setPlan1PinVerifying(false);
              }
            }}
            className="w-full max-w-sm bg-[#161416] border border-[#383336] rounded-2xl p-6 shadow-2xl space-y-4 text-[#f8f9fa]"
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <span className="w-9 h-9 rounded-xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-400">
                  <Lock size={17} />
                </span>
                <div>
                  <h3 className="text-sm font-black">Owner / Manager PIN Required</h3>
                  <p className="text-[11px] text-[#adb5bd]">Unlocks management tools for this session</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  pendingPlan1ActionRef.current = null;
                  setPlan1PinModalOpen(false);
                }}
                className="text-[#adb5bd] hover:text-white p-1 cursor-pointer"
              >
                <X size={16} />
              </button>
            </div>
            <input
              type="password"
              inputMode="numeric"
              autoFocus
              value={plan1PinInput}
              onChange={(e) => {
                setPlan1PinInput(e.target.value);
                setPlan1PinError('');
              }}
              placeholder="Enter Manager PIN (default 0000)"
              className="w-full px-3.5 py-2.5 rounded-xl bg-[#0b090a] border border-[#383336] text-white font-mono text-center tracking-[0.3em] text-lg focus:outline-none focus:border-emerald-500"
            />
            {plan1PinError && <div className="text-xs font-bold text-rose-400 text-center">{plan1PinError}</div>}
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => {
                  pendingPlan1ActionRef.current = null;
                  setPlan1PinModalOpen(false);
                }}
                className="flex-1 py-2.5 rounded-xl bg-[#221f21] hover:bg-[#2d292c] text-xs font-bold text-[#ced4da] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={plan1PinVerifying || !plan1PinInput.trim()}
                className="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-xs font-black text-white cursor-pointer"
              >
                {plan1PinVerifying ? 'Checking...' : 'Unlock Tools'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Day-0 Onboarding Quick Start Strip (first session only, dismissible) */}
      {showDayZeroBanner && (
        <div className="bg-emerald-950/80 border-b border-emerald-500/35 text-emerald-100 px-4 py-2 text-xs flex flex-wrap items-center justify-between gap-2 shrink-0">
          <div className="flex flex-wrap items-center gap-2 font-semibold">
            <span className="px-2 py-0.5 rounded-md bg-emerald-500/25 border border-emerald-400/40 text-emerald-200 font-black text-[10px]">
              DAY 0 READY
            </span>
            <span>Your store is live ({catalog.length} SKUs loaded).</span>
            <button
              type="button"
              onClick={() => { fetchCatalog(); setShowF12SearchModal(true); }}
              className="px-2 py-0.5 rounded bg-white/10 hover:bg-white/20 text-white font-bold cursor-pointer"
            >
              1. Pick Item
            </button>
            <button
              type="button"
              onClick={() => { setShowKhataHub(true); loadCustomers(); }}
              className="px-2 py-0.5 rounded bg-white/10 hover:bg-white/20 text-white font-bold cursor-pointer"
            >
              2. Add Khata Customer
            </button>
            <button
              type="button"
              onClick={() => setViewMode('master')}
              className="px-2 py-0.5 rounded bg-white/10 hover:bg-white/20 text-white font-bold cursor-pointer"
            >
              3. Counter Tools
            </button>
          </div>
          <button
            type="button"
            onClick={() => {
              setShowDayZeroBanner(false);
              try { localStorage.removeItem('askar_day0_welcome_store'); } catch {}
            }}
            className="px-2 py-0.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-black text-[11px] cursor-pointer"
          >
            Got it ✕
          </button>
        </div>
      )}

      {/* Prolonged Offline Notice (Only if unsynced sales exist and not dismissed) */}
      {syncStatus === 'OFFLINE_WARNING' && (offlinePendingCount || 0) > 0 && !offlineBannerDismissed && (
        <div className="bg-amber-500/10 border-b border-amber-500/30 text-amber-900 dark:text-amber-200 px-4 py-2 text-xs font-medium flex items-center justify-between shadow-sm shrink-0">
          <div className="flex items-center gap-2">
            <span className="text-base">⚡</span>
            <span>
              Offline Mode ({offlinePendingCount} sale{offlinePendingCount > 1 ? 's' : ''} stored locally). Connect to Wi-Fi to sync with central database.
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => exportDatabaseBackup()}
              className="px-2.5 py-1 bg-amber-600 text-white rounded text-[11px] font-bold hover:bg-amber-700 transition"
            >
              Export Backup
            </button>
            <button
              type="button"
              onClick={() => setOfflineBannerDismissed(true)}
              className="p-1 hover:bg-amber-500/20 rounded text-amber-800 dark:text-amber-300 font-bold text-sm leading-none"
              title="Dismiss notice"
            >
              ✕
            </button>
          </div>
        </div>
      )}

      {/* Barcode Assigner Banner (Only when assigning barcode to product) */}
      {bindingProductId && (() => {
        const targetProduct = catalog.find((p) => p.id === bindingProductId);
        return (
          <div className="bg-amber-50 border-b border-amber-200 px-6 py-2.5 flex items-center justify-between text-sm shrink-0">
            <span className="font-bold text-amber-900">
              📷 Barcode Assigner Active: <span className="underline">{targetProduct?.name || 'Selected Item'}</span>. Pull scanner trigger or type:
            </span>
            <div className="flex items-center gap-2">
              <input
                type="text"
                placeholder="Barcode..."
                value={manualBarcodeAssignInput}
                onChange={(e) => setManualBarcodeAssignInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && manualBarcodeAssignInput.trim()) {
                    handleBindBarcode(bindingProductId, manualBarcodeAssignInput.trim());
                  }
                }}
                className="px-2.5 py-1 bg-white border border-amber-300 rounded text-xs font-mono"
              />
              <button
                type="button"
                onClick={() => {
                  if (manualBarcodeAssignInput.trim()) {
                    handleBindBarcode(bindingProductId, manualBarcodeAssignInput.trim());
                  }
                }}
                className="px-2.5 py-1 bg-amber-600 text-white rounded text-xs font-bold"
              >
                Save
              </button>
              <button
                type="button"
                onClick={() => {
                  setBindingProductId(null);
                  setManualBarcodeAssignInput('');
                }}
                className="px-2 py-1 text-slate-500 text-xs hover:text-slate-800"
              >
                Cancel
              </button>
            </div>
          </div>
        );
      })()}

      {/* MAIN TWO-SECTION WORKSPACE */}
      <div className="flex-1 flex overflow-hidden min-h-0">

        {/* SECTION 1: THE ACTIVE RECEIPT (CART & PAYMENTS) - ISOLATED LEAF COMPONENT */}
        <LeftCartPane
          activeCartTabRef={activeCartTabRef}
          isReturnMode={isReturnMode}
          onExitReturnMode={() => setIsReturnMode(false)}
          onClearActiveCart={clearActiveCart}
          onAddNewTab={addNewTab}
          onCloseTab={closeTab}
          onOpenCustomers={() => {
            loadCustomers();
            setShowCustomersModal(true);
          }}
          onOpenCustomerStatement={openCustomerStatement}
          onClearScan={clearScan}
          onShowToast={showToast}
          onCartAdjustQty={onCartAdjustQtyStable}
          onCartRemoveItem={onCartRemoveItemStable}
          onCartPriceOverride={onCartPriceOverrideStable}
          onCartWeightEdit={onCartWeightEditStable}
          isAutoPrintEnabled={isAutoPrintEnabled}
          onToggleAutoPrint={toggleAutoPrint}
          receiptFormat={receiptFormat}
          onOpenPrinterStyle={() => setShowPrinterStyleModal(true)}
          lastCompletedSale={lastCompletedSale}
          onReprintLastReceipt={handleReprintLastReceipt}
          onOpenPreviousBills={() => setShowPreviousBillsModal(true)}
          onOpenPayment={() => handlePayment()}
          onOpenCreditCheckout={() => {
            loadCustomers();
            setShowCreditCheckoutModal(true);
          }}
          nfcError={nfcError}
          brandDisplayName={brandProfile?.displayName}
          showPaymentModal={showPaymentModal}
          paymentModalMethod={paymentModalMethod}
        />

        {/* SECTION 2: THE QUICK PRODUCTS GRID (RIGHT SIDE) */}
        <div className="flex-1 bg-[#0b090a] flex flex-col h-full overflow-hidden relative">
          {/* Quick Header & Category Selector */}
          <div className="h-12 border-b border-[#2b272a] bg-[#161416] flex items-center justify-between px-3.5 shrink-0">
            <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-hide py-0.5">
              {quickCategories.map((cat) => {
                const catId = (cat?.id || (typeof cat === 'string' ? cat : '') || 'ALL').toUpperCase();
                const count = quickCategoryCounts[catId] || 0;
                const isSelected = selectedQuickCategory === (cat?.id || catId);
                return (
                  <button
                    key={cat?.id || catId}
                    type="button"
                    onClick={() => setSelectedQuickCategory(cat?.id || catId)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-extrabold transition-colors duration-75 cursor-pointer whitespace-nowrap flex items-center gap-1.5 border-0 ${isSelected
                      ? 'bg-[#f8f9fa] text-[#0b090a]'
                      : 'bg-transparent text-[#adb5bd] hover:text-[#f8f9fa]'
                      }`}
                  >
                    <span>{cat?.label || catId}</span>
                    <span className={`text-[10px] font-black ${isSelected ? 'text-[#0b090a]/75' : 'text-[#6c757d]'}`}>
                      {count}
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {rightPaneMode !== 'OMNIPAD' && isEditMode && (
                <button
                  type="button"
                  onClick={() => setShowEditTabsModal(true)}
                  className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-bold bg-[#4f46e5] hover:bg-indigo-500 text-white transition-colors duration-75 cursor-pointer active:opacity-80"
                  title="Rename tabs, reorder, change colors, or add custom category tabs"
                >
                  <span>✏️ Edit Tabs</span>
                </button>
              )}

              {rightPaneMode !== 'OMNIPAD' && (
                <button
                  type="button"
                  onClick={() => {
                    setIsEditMode((prev) => {
                      const next = !prev;
                      showToast(
                        next ? '✏️ Edit Mode UNLOCKED: Tap any card to swap, recolor, or remove' : '🔒 Quick Grid LOCKED: Fast checkout active',
                        next ? 'info' : 'success'
                      );
                      return next;
                    });
                  }}
                  className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-bold transition-colors duration-75 cursor-pointer border-0 ${isEditMode
                    ? 'bg-amber-500 text-[#0b090a] font-black'
                    : 'bg-transparent hover:bg-white/5 text-[#adb5bd] hover:text-[#f8f9fa]'
                    }`}
                  title={isEditMode ? "Exit Edit Mode" : "Unlock Quick Grid to customize items"}
                >
                  {isEditMode ? (
                    <>
                      <Unlock size={14} />
                      <span>Done Editing</span>
                    </>
                  ) : (
                    <>
                      <Lock size={14} />
                      <span>Edit Grid</span>
                    </>
                  )}
                </button>
              )}

              {rightPaneMode !== 'OMNIPAD' && (
                <button
                  type="button"
                  onClick={() => {
                    setUnassignedBarcode(null);
                    setShowPosAddModal(true);
                  }}
                  className="flex items-center gap-1 px-2.5 py-1.5 bg-transparent hover:bg-white/5 text-amber-300 border-0 rounded-lg text-xs font-extrabold transition-colors duration-75 cursor-pointer whitespace-nowrap active:opacity-80"
                  title="Quick Add Product to Catalog [Sunmi Touch]"
                >
                  <PlusCircle size={13} />
                  <span>+ Product</span>
                </button>
              )}
            </div>
          </div>

          {/* Circular Floating Bottom-Right OMNI-PAD FAB */}
          {rightPaneMode !== 'OMNIPAD' && (
            <button
              type="button"
              data-testid="toggle-omni-pad-btn"
              onClick={() => {
                setSelectedWeighedItem(null);
                setShowOmniPadModal(true);
              }}
              className="fixed bottom-12 right-5 z-40 w-[68px] h-[68px] rounded-full bg-gradient-to-br from-[#10b981] to-[#059669] border-2 border-emerald-200/55 text-[#052e16] flex flex-col items-center justify-center shadow-[0_14px_28px_-4px_rgba(0,0,0,0.92),0_6px_18px_rgba(16,185,129,0.45)] hover:scale-105 active:scale-95 transition-transform cursor-pointer select-none"
              title="Launch Full-Screen Predictive Omni-Pad (PLU Code & Loose Item Scale) [F8]"
            >
              <span className="text-lg font-black leading-none">⚡</span>
              <span className="text-[10px] font-black tracking-wider mt-0.5 leading-none">OMNI</span>
              <span className="text-[9px] font-extrabold opacity-85 leading-none mt-0.5">[F8]</span>
            </button>
          )}

          {/* Quick Items Grid View OR Predictive Omni-Pad (Right Pane Mode) */}
          {rightPaneMode === 'OMNIPAD' ? (
            <div className="flex-1 bg-black overflow-hidden flex flex-col">
              <PredictiveOmniPad
                customItems={omniItemsList}
                initialItem={selectedWeighedItem ? {
                  code: String(selectedWeighedItem.plu_code || (selectedWeighedItem as any).pluCode || selectedWeighedItem.barcode || selectedWeighedItem.id),
                  name: selectedWeighedItem.name,
                  nameAr: selectedWeighedItem.nameAr || (selectedWeighedItem as any).name_ar,
                  pricePerKg: Number((selectedWeighedItem as any).sellingPrice || selectedWeighedItem.price || 0),
                  icon: selectedWeighedItem.name.toLowerCase().includes('tomato') ? '🍅' :
                    selectedWeighedItem.name.toLowerCase().includes('chicken') ? '🍗' :
                      selectedWeighedItem.name.toLowerCase().includes('cucumber') ? '🥒' :
                        selectedWeighedItem.name.toLowerCase().includes('banana') ? '🍌' :
                          selectedWeighedItem.name.toLowerCase().includes('potato') ? '🥔' :
                            selectedWeighedItem.name.toLowerCase().includes('onion') ? '🧅' :
                              selectedWeighedItem.name.toLowerCase().includes('sweet') ? '🍬' :
                                selectedWeighedItem.name.toLowerCase().includes('rice') ? '🍚' : '⚖️',
                  barcode: selectedWeighedItem.barcode,
                  productId: selectedWeighedItem.id
                } : null}
                onResetItem={() => setSelectedWeighedItem(null)}
                onAddToCart={handleOmniAddToCart}
                onTenderCash={() => handlePayment()}
                onTenderBenefit={() => {
                  if (cart.length === 0) {
                    showToast("⚠️ Cart is empty!", 'info');
                    return;
                  }
                  setPaymentModalMethod('BENEFIT_PAY');
                  setShowPaymentModal(true);
                }}
                onTenderKhata={() => {
                  if (cart.length === 0) {
                    showToast("⚠️ Cart is empty!", 'info');
                    return;
                  }
                  setShowCreditCheckoutModal(true);
                }}
              />
            </div>
          ) : (
            <div className={`flex-1 overflow-y-auto p-3.5 scroll-zone bg-[#0b090a] transition-colors ${isEditMode ? 'ring-inset ring-2 ring-amber-500/20' : ''
              }`}>
              {/* Edit Mode Alert Banner */}
              {isEditMode && (
                <div className="bg-[#161416] border border-amber-500/40 rounded-2xl px-3.5 py-2.5 mb-3 flex flex-wrap items-center justify-between text-[#f8f9fa] text-xs gap-2">
                  <div className="flex items-center gap-2 font-bold">
                    <span className="text-base">🛠️</span>
                    <span>
                      {swapSourceProduct
                        ? `🔄 Swapping: Tap a 2nd card to swap position with "${swapSourceProduct.name}"`
                        : isPositionSwapActive
                          ? '👉 Tap 1st card, then tap 2nd card to swap positions'
                          : 'Edit Mode: Tap card to customize/replace, or tap "⇄ Reorder Cards" to swap positions'}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        if (swapSourceProduct) {
                          setSwapSourceProduct(null);
                          showToast('Cancelled card selection', 'info');
                        } else {
                          setIsPositionSwapActive((prev) => !prev);
                          if (!isPositionSwapActive) {
                            showToast('👉 Tap 1st card, then tap 2nd card to swap positions!', 'info');
                          }
                        }
                      }}
                      className={`px-3 py-1.5 rounded-xl font-bold text-xs transition-colors duration-75 cursor-pointer ${isPositionSwapActive || swapSourceProduct
                        ? 'bg-[#f8f9fa] text-[#0b090a]'
                        : 'bg-[#221f21] text-[#f8f9fa] border border-[#383336] hover:bg-[#2d292c]'
                        }`}
                    >
                      {swapSourceProduct ? 'Cancel' : isPositionSwapActive ? 'Exit Reorder' : '⇄ Reorder Cards'}
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setIsEditMode(false);
                        setIsPositionSwapActive(false);
                        setSwapSourceProduct(null);
                        showToast('🔒 Quick Grid LOCKED: Fast checkout active', 'success');
                      }}
                      className="px-3.5 py-1.5 bg-[#10b981] hover:bg-emerald-500 text-[#052e16] rounded-xl font-black text-xs cursor-pointer active:opacity-85"
                    >
                      Done Editing
                    </button>
                  </div>
                </div>
              )}

              <QuickProductGrid
                products={displayedQuickProducts}
                catalog={catalog}
                onProductClick={onQuickProductClickStable}
                isEditMode={isEditMode}
                isPositionSwapActive={isPositionSwapActive}
                swapSourceProduct={swapSourceProduct}
                onAddQuickProduct={handleOpenAddQuickModal}
                onSelectAllCategory={handleSelectAllCategory}
                getCategoryTheme={getCategoryTheme}
              />
            </div>
          )}

          {/* Quick Shortcuts Bar */}
          <div className="px-4 py-2 border-t border-[#2b272a] bg-[#161416] flex items-center justify-between text-[11px] text-[#adb5bd] font-medium shrink-0">
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => {
                  setSelectedWeighedItem(null);
                  setShowOmniPadModal(true);
                }}
                className="hover:text-emerald-400 transition-colors cursor-pointer flex items-center gap-1 font-semibold"
              >
                Press <kbd className="px-1.5 py-0.5 bg-[#221f21] border border-[#383336] rounded font-mono font-bold text-[#f8f9fa]">F8</kbd> Omni-Pad
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowF12SearchModal(true);
                }}
                className="hover:text-[#f8f9fa] transition-colors cursor-pointer flex items-center gap-1 font-semibold"
              >
                Press <kbd className="px-1.5 py-0.5 bg-[#221f21] border border-[#383336] rounded font-mono font-bold text-[#f8f9fa]">F12</kbd> Search
              </button>
              <span><kbd className="px-1.5 py-0.5 bg-[#221f21] border border-[#383336] rounded font-mono font-bold text-[#f8f9fa]">F1</kbd> Cash</span>
              <span><kbd className="px-1.5 py-0.5 bg-[#221f21] border border-[#383336] rounded font-mono font-bold text-[#f8f9fa]">F2</kbd> Card</span>
              <span><kbd className="px-1.5 py-0.5 bg-[#221f21] border border-[#383336] rounded font-mono font-bold text-[#f8f9fa]">F3</kbd> Khata</span>
            </div>
            <span className="text-[#6c757d]">Sunmi Obsidian Dark Mode</span>
          </div>
        </div>

      </div>

      {/* MASSIVE F12 FULL INVENTORY SEARCH OVERLAY */}
      {showF12SearchModal && (
        <F12SearchOverlay
          isOpen={showF12SearchModal}
          onClose={() => setShowF12SearchModal(false)}
          catalog={catalog}
          apiBase={apiBase}
          onSelectItem={(item) => handleItemSelection(item)}
        />
      )}

      {/* QUICK PRODUCT EDIT MODAL */}
      <Suspense fallback={null}>
        {Boolean(editingQuickProduct) && (
          <QuickProductEditModal
            isOpen={Boolean(editingQuickProduct)}
            onClose={() => setEditingQuickProduct(null)}
            product={editingQuickProduct}
            catalog={catalog}
            apiBase={apiBase}
            onSwapProduct={handleSwapQuickProduct}
            onUpdateColor={handleUpdateQuickProductColor}
            onRemoveProduct={handleRemoveQuickProduct}
            onMovePosition={handleMovePosition}
            onProductUpdated={() => {
              fetchQuickProducts();
              fetchCatalog();
            }}
            showToast={showToast}
            categories={quickCategories}
          />
        )}

        {/* ADD QUICK PRODUCT MODAL */}
        {showAddQuickModal && (
          <AddQuickProductModal
            isOpen={showAddQuickModal}
            onClose={() => setShowAddQuickModal(false)}
            catalog={catalog}
            currentQuickIds={new Set(activeQuickProducts.map((p) => p.id))}
            apiBase={apiBase}
            onAddProduct={handleAddQuickProduct}
            onProductAdded={() => {
              fetchQuickProducts();
              fetchCatalog();
            }}
            showToast={showToast}
            categories={quickCategories}
          />
        )}

        {/* EDIT QUICK TABS MODAL */}
        {voiceActivity?.speaking && (
          <div className="fixed top-14 right-4 z-[95] flex items-center gap-2.5 rounded-full border border-emerald-400/60 bg-slate-950/95 px-3.5 py-1.5 text-xs font-semibold text-emerald-100 shadow-md">
            <span className="inline-block h-2 w-2 rounded-full bg-emerald-400 animate-ping" />
            <span>Speaking: &ldquo;{voiceActivity.text}&rdquo;</span>
            <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-bold text-emerald-300">
              {voiceActivity.isCustom ? 'Special Voice' : 'Neerja Neural'}
            </span>
          </div>
        )}

        {showEditTabsModal && (
          <EditQuickTabsModal
            isOpen={showEditTabsModal}
            onClose={() => setShowEditTabsModal(false)}
            categories={quickCategories}
            onSaveCategories={handleSaveCategories}
            showToast={showToast}
          />
        )}

        {/* DEVELOPER & HARDWARE DIAGNOSTICS MODAL */}
        {showDevPanel && (
          <DeveloperDiagnosticsModal
            isOpen={showDevPanel}
            onClose={() => setShowDevPanel(false)}
            apiBase={apiBase}
            onOpenServerConfig={() => setShowServerConfigModal(true)}
            onOpenBenefitPayConfig={() => setShowBenefitPayConfigModal(true)}
            onOpenPrinterStyleConfig={() => setShowPrinterStyleModal(true)}
            hardwareSupported={Boolean(hardwareSupported)}
            isScanning={isNfcReaderScanning}
            customerScreenReady={Boolean(customerScreenReady)}
            lastDetectedUid={lastDetectedUid}
            simulateScan={simulateScan}
            lastScannedBarcode={lastScannedBarcode}
            handleBarcodeScan={handleBarcodeScan}
            onOpenCashOut={() => setShowCashOutModal(true)}
            onOpenPnl={() => {
              setShowDevPanel(false);
              setEmergencyUnlocked(true);
              setViewMode('pnl');
            }}
            onOpenMaster={() => {
              setShowDevPanel(false);
              setEmergencyUnlocked(true);
              setViewMode('master');
            }}
            onOpenZReport={() => {
              setShowDevPanel(false);
              setShowZReportModal(true);
            }}
          />
        )}

        {/* CUSTOMER ENROLLMENT & KHATA MODAL */}
        {showCustomersModal && (
          <CustomerEnrollmentModal
            isOpen={showCustomersModal}
            onClose={() => setShowCustomersModal(false)}
            customersList={customersList}
            onSelectCustomer={(c) => applySmartNfcCustomer(c, { focusOnTap: true })}
            onCreateCustomer={async (name, phone, cardUid, previousBalance, cardDepositAmount, cardType, paydayDayOfMonth, depositPaymentMode) => {
              try {
                const res = await fetch(`${apiBase}/api/customers`, {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    'x-pos-client': 'store-pos'
                  },
                  body: JSON.stringify({
                    name,
                    phone: phone || undefined,
                    cardUid: cardUid || undefined,
                    previousBalance: Number(previousBalance) || 0,
                    card_deposit_amount: Number(cardDepositAmount) || 0,
                    card_type: cardType || 'PHYSICAL_NFC',
                    payday_day_of_month: Number(paydayDayOfMonth) || 28,
                    deposit_payment_mode: depositPaymentMode || 'DEFERRED_PAYDAY'
                  })
                });
                const data = await res.json();
                if (res.ok && (data.success || data.id)) {
                  const balNotice = Number(previousBalance) > 0 ? ` with opening balance BD ${Number(previousBalance).toFixed(3)}` : '';
                  const depModeStr = depositPaymentMode === 'CASH_UPFRONT' ? 'Paid Upfront' : 'Due on Payday';
                  const depNotice = Number(cardDepositAmount) > 0 ? ` [Deposit BD ${Number(cardDepositAmount).toFixed(3)} (${depModeStr})]` : '';
                  const waNotice = phone ? ' 📲 WhatsApp Card Sent!' : '';
                  showToast(`✅ Customer "${name}" created${balNotice}${cardUid ? ' & NFC linked' : ''}${depNotice}!${waNotice}`, 'success');
                  setNewCustCardUid('');
                  await loadCustomers();
                } else {
                  showToast(`❌ ${data.error || 'Failed to create customer'}`, 'error');
                }
              } catch (e) {
                console.error(e);
                showToast("❌ Error creating customer", 'error');
              }
            }}
            onBindCard={handleBindCard}
            lastDetectedUid={lastDetectedUid}
            bindingCustomerId={bindingCustomerId}
            setBindingCustomerId={setBindingCustomerId}
            newCustCardUid={newCustCardUid}
            setNewCustCardUid={setNewCustCardUid}
            apiBase={apiBase}
            onCardsUpdated={loadCustomers}
          />
        )}

        {/* UNIFIED ENTERPRISE SYSTEM & DEVICES HUB MODAL */}
        {showDeviceHub && (
          <Suspense fallback={null}>
            <EnterpriseDeviceHubModal
              isOpen={showDeviceHub}
              onClose={() => setShowDeviceHub(false)}
              apiBase={apiBase}
              hasAdminWorkspace={hasEntitlement('localEdgeServer')}
              onOpenAdminWorkspace={() => setViewMode('admin_dashboard')}
              onOpenStoreSetup={() => setShowStoreSetupWizard(true)}
              onBackupNow={exportDatabaseBackup}
              showToast={showToast}
            />
          </Suspense>
        )}

        {/* ON-DEMAND GUIDED STORE SETUP / PAIRING MODAL */}
        {showStoreSetupWizard && (
          <Suspense fallback={null}>
            <StoreActivationWizard
              apiBase={apiBase}
              canClose={true}
              onClose={() => setShowStoreSetupWizard(false)}
              onActivated={(info) => {
                setShowStoreSetupWizard(false);
                window.location.href = `/?store=${encodeURIComponent(info.storeId)}`;
              }}
            />
          </Suspense>
        )}

        {/* PRODUCTS & BARCODES ASSIGNMENT MODAL */}
        {showProductsModal && (
          <ProductBarcodeModal
            isOpen={showProductsModal}
            onClose={() => setShowProductsModal(false)}
            catalog={catalog}
            onReloadCatalog={fetchCatalog}
            onOpenPosAddModal={() => setShowPosAddModal(true)}
            onSaveProduct={async (name, sellingPrice, costPrice, barcode) => {
              try {
                const res = await fetch(`${apiBase}/products`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    name,
                    sellingPrice,
                    purchasePrice: costPrice,
                    stockQuantity: 100,
                    barcode: barcode || undefined
                  })
                });
                if (res.ok) {
                  showToast(`✅ Product "${name}" created!`, 'success');
                  await fetchCatalog();
                } else {
                  const err = await res.json();
                  showToast(`❌ ${err.error || 'Failed to create product'}`, 'error');
                }
              } catch (e) {
                console.error(e);
                showToast("❌ Error creating product", 'error');
              }
            }}
            onBindBarcode={handleBindBarcode}
            lastScannedBarcode={lastScannedBarcode}
            unassignedBarcode={unassignedBarcode}
            bindingProductId={bindingProductId}
            setBindingProductId={setBindingProductId}
          />
        )}

        {/* MASTER BACK-OFFICE SERVER IP CONFIGURATION MODAL */}
        {showServerConfigModal && (
          <ServerConfigModal
            isOpen={showServerConfigModal}
            onClose={() => setShowServerConfigModal(false)}
            activeServerIp={apiBase}
            onSaveServerIp={(ip) => handleSaveMasterIp(ip)}
          />
        )}

        {/* BENEFITPAY OWNER ACCOUNT CONFIGURATION MODAL */}
        {showBenefitPayConfigModal && (
          <BenefitPayConfigModal
            isOpen={showBenefitPayConfigModal}
            onClose={() => setShowBenefitPayConfigModal(false)}
            apiBase={apiBase}
          />
        )}

        {/* SUNMI INNERPRINTER & RECEIPT STYLE CONFIGURATION MODAL */}
        {showPrinterStyleModal && (
          <PrinterStyleConfigModal
            isOpen={showPrinterStyleModal}
            onClose={() => setShowPrinterStyleModal(false)}
            onOpenDiagnostics={() => setShowDevPanel(true)}
          />
        )}

        {/* KHATA HUB MODAL */}
        {showKhataHub && (
          <Suspense fallback={null}>
            <KhataHubModal
              onClose={() => setShowKhataHub(false)}
              apiBase={apiBase}
              lastScannedCardUid={lastDetectedUid}
              initialCustomers={customersList}
              onCustomerUpdated={() => {
                loadCustomers();
              }}
              onSelectCustomerForCart={(selected) => {
                applySmartNfcCustomer(selected);
              }}
              showToast={showToast}
            />
          </Suspense>
        )}

        {/* STOCK-IN WORKBENCH (MULTI-DEVICE BILLS, GRN, SUPPLIER AP & PDC) */}
        {showStockInWorkbench && (
          <Suspense fallback={null}>
            <StockInWorkbenchModal
              isOpen={showStockInWorkbench}
              onClose={() => setShowStockInWorkbench(false)}
              apiBase={apiBase}
              onCatalogRefresh={fetchCatalog}
              showToast={showToast}
            />
          </Suspense>
        )}

        {/* DEPOSIT & SALFAH GUIDED TOUCH WIZARD */}
        {showDepositSalfahWizard && (
          <Suspense fallback={null}>
            <DepositAndSalfahWizard
              isOpen={showDepositSalfahWizard}
              onClose={() => setShowDepositSalfahWizard(false)}
              apiBase={apiBase}
              customersList={customersList}
              initialCustomer={customer}
              onCustomerUpdated={() => {
                loadCustomers();
              }}
              showToast={showToast}
            />
          </Suspense>
        )}

        {/* MESS GROUPS MODAL (CAMP DINING SPLIT-BILLING) */}
        {showMessModal && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/82 p-4">
            <div className="relative w-full max-w-6xl max-h-[92vh] bg-[#0b090a] border border-[#2b272a] rounded-2xl shadow-2xl overflow-hidden flex flex-col">
              <div className="flex items-center justify-between px-6 py-3.5 bg-[#161416] border-b border-[#2b272a] text-[#f8f9fa]">
                <div className="flex items-center gap-2.5">
                  <span className="w-8 h-8 rounded-lg bg-[#221f21] border border-[#383336] flex items-center justify-center text-[#f8f9fa]">
                    <Users size={16} />
                  </span>
                  <span className="font-black text-sm tracking-wide">Mess &amp; Group Accounts — Split-Billing</span>
                </div>
                <button
                  onClick={() => setShowMessModal(false)}
                  className="w-9 h-9 bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] rounded-xl text-[#adb5bd] hover:text-white flex items-center justify-center transition cursor-pointer"
                >
                  <X size={18} />
                </button>
              </div>
              <div className="flex-1 overflow-y-auto">
                <Suspense fallback={<div className="flex items-center justify-center h-64 text-slate-500 font-bold text-sm">Loading Mess Groups...</div>}>
                  <NfcManager
                    apiBase={apiBase}
                    initialTab="MESS_GROUPS"
                    onSelectCustomerForCart={(selectedMess) => {
                      applySmartNfcCustomer(selectedMess);
                      setShowMessModal(false);
                    }}
                    onNavigateToKhata={() => {
                      setShowMessModal(false);
                      setShowKhataHub(true);
                    }}
                  />
                </Suspense>
              </div>
            </div>
          </div>
        )}

        {/* BLIND CLOSEOUT SHIFT MODAL (ENTERPRISE CASH RECONCILIATION) */}
        {showBlindCloseModal && (
          <BlindCloseShiftModal
            shiftId={shiftId || localStorage.getItem('active_shift_id') || localStorage.getItem('askar_shift_id') || ''}
            cashierName={localStorage.getItem('active_shift_cashier') || 'Cashier 1'}
            apiBase={apiBase}
            onSuccess={(reconciliation) => {
              setShowBlindCloseModal(false);
              showToast(`✅ Shift Closed: Declared BHD ${reconciliation.actualCash?.toFixed(3) || '0.000'}`, 'success');
              if (onLockTerminal) onLockTerminal();
            }}
            onCancel={() => setShowBlindCloseModal(false)}
          />
        )}

        {/* END OF DAY Z-REPORT MODAL */}
        {showZReportModal && (
          <ZReportModal
            onClose={() => setShowZReportModal(false)}
            apiBase={apiBase}
            shiftId={shiftId}
            onShiftClosed={() => {
              if (onLockTerminal) onLockTerminal();
            }}
          />
        )}

        {/* CASH OUT / EXPENSE RECORDING MODAL */}
        {showCashOutModal && (
          <CashOutModal
            onClose={() => setShowCashOutModal(false)}
            apiBase={apiBase}
            cashierName={localStorage.getItem('active_shift_cashier') || 'Register 01'}
            onExpenseRecorded={() => {
              showToast("💸 Expense recorded! Cash drawer updated.", 'success');
            }}
          />
        )}

        {/* MULTI-MESS / DUAL-WALLET PICKER MODAL */}
        {showMultiMessPickerModal && customer && (
          <div className="fixed inset-0 z-50 bg-slate-950/80 flex items-center justify-center p-4">
            <div className="bg-slate-900 border border-slate-700/80 rounded-2xl w-full max-w-md p-5 shadow-2xl space-y-4 animate-in fade-in zoom-in-95 duration-150">
              <div className="flex items-center justify-between pb-3 border-b border-slate-800">
                <div className="flex items-center gap-2">
                  <div className="w-8 h-8 rounded-xl bg-amber-500/20 text-amber-400 flex items-center justify-center">
                    <CreditCard size={18} />
                  </div>
                  <div>
                    <h3 className="text-base font-black text-white">Choose Account to Charge</h3>
                    <p className="text-xs text-slate-400">Customer: <strong className="text-slate-200">{customer.name}</strong></p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setShowMultiMessPickerModal(false)}
                  className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800"
                >
                  <X size={18} />
                </button>
              </div>

              <p className="text-xs text-slate-300">
                Select whether to charge {customer.name}'s individual account or split the bill across a shared labor camp mess group:
              </p>

              <div className="space-y-2">
                {/* Option 1: Personal Account */}
                <button
                  type="button"
                  onClick={() => {
                    setShowMultiMessPickerModal(false);
                    processCheckout('CREDIT_PERSONAL');
                  }}
                  className="w-full p-3.5 rounded-xl bg-amber-500/10 hover:bg-amber-500/20 border border-amber-500/30 text-left transition-all active:scale-[0.99] flex items-center justify-between group"
                >
                  <div className="flex items-center gap-3">
                    <span className="w-6 h-6 rounded-lg bg-amber-500 text-slate-950 font-black text-xs flex items-center justify-center shrink-0">1</span>
                    <div>
                      <div className="text-sm font-bold text-amber-200 flex items-center gap-1.5">
                        <span>👤 Personal Account</span>
                      </div>
                      <div className="text-xs text-slate-400">Charge directly to {customer.name}</div>
                    </div>
                  </div>
                  <div className="text-right font-mono text-xs font-bold text-amber-400">
                    Press [1]
                  </div>
                </button>

                {/* Option 2+: Enrolled Mess Groups */}
                {normalizeCustomerMesses(customer).map((mg: any, idx: number) => (
                  <button
                    key={mg.id || idx}
                    type="button"
                    onClick={() => {
                      setShowMultiMessPickerModal(false);
                      setCustomer((prev: any) => ({
                        ...prev,
                        mess_id: mg.id,
                        group_name: mg.group_name,
                        messGroup: mg,
                        members: mg.members,
                        memberCount: mg.memberCount || mg.members?.length || 0
                      }));
                      processCheckout('CREDIT_MESS', false, undefined, mg);
                    }}
                    className="w-full p-3.5 rounded-xl bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/30 text-left transition-all active:scale-[0.99] flex items-center justify-between group"
                  >
                    <div className="flex items-center gap-3">
                      <span className="w-6 h-6 rounded-lg bg-emerald-500 text-slate-950 font-black text-xs flex items-center justify-center shrink-0">{idx + 2}</span>
                      <div>
                        <div className="text-sm font-bold text-emerald-200 flex items-center gap-1.5">
                          <span>👥 Split Mess: {mg.group_name}</span>
                        </div>
                        <div className="text-xs text-slate-400">
                          Split bill equally across all {mg.members?.length || mg.memberCount || 'camp'} members
                        </div>
                      </div>
                    </div>
                    <div className="text-right font-mono text-xs font-bold text-emerald-400">
                      Press [{idx + 2}]
                    </div>
                  </button>
                ))}
              </div>

              <div className="pt-2 border-t border-slate-800 flex justify-end">
                <button
                  type="button"
                  onClick={() => setShowMultiMessPickerModal(false)}
                  className="px-4 py-2 text-xs font-bold text-slate-400 hover:text-white transition-colors"
                >
                  Cancel [Esc]
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ADD PRODUCT MODAL (DISTRIBUTOR BINDING) */}
        {showAddProductModal && (
          <AddProductModal
            onClose={() => setShowAddProductModal(false)}
            onSuccess={() => {
              fetchCatalog();
              showToast("Product added and linked to distributor!", "success");
            }}
            apiBase={apiBase}
          />
        )}

        {/* HORIZONTAL UNKNOWN BARCODE WORKBENCH (SHARED WITH STOCK-IN) */}
        {showPosAddModal && unassignedBarcode && (
          <Suspense fallback={null}>
            <UnknownBarcodeWorkbench
              barcode={unassignedBarcode}
              apiBase={apiBase}
              modeContext="POS"
              onClose={() => {
                setShowPosAddModal(false);
                setUnassignedBarcode(null);
              }}
              showToast={showToast}
              onComplete={({ action, product: newProduct, multiplier = 1, addToCart: shouldAdd = true }) => {
                const price = Number(newProduct?.sellingPrice ?? newProduct?.price ?? 0);
                const cost = Number(newProduct?.unitCost ?? newProduct?.purchasePrice ?? 0);
                const prodToAdd: Product = {
                  id: newProduct.id,
                  name: newProduct.name,
                  price,
                  unitCost: cost,
                  barcode: newProduct.barcode || newProduct.id,
                  category: newProduct.category,
                  isScaleItem: Boolean(newProduct.isScaleItem ?? newProduct.is_weighed_item),
                  vatRate: Number(newProduct.vatRate ?? 0),
                  stockQuantity: Number(newProduct.stockQuantity ?? 0),
                };
                if (shouldAdd) {
                  addToCart(prodToAdd);
                }
                setUnassignedBarcode(null);
                setShowPosAddModal(false);
                setCatalog((prev) => {
                  const existingIdx = prev.findIndex(p => p.id === prodToAdd.id || (p.barcode && p.barcode === prodToAdd.barcode));
                  let nextList: Product[];
                  if (existingIdx !== -1) {
                    nextList = [...prev];
                    nextList[existingIdx] = prodToAdd;
                  } else {
                    nextList = [prodToAdd, ...prev];
                  }
                  writeCatalogCache(nextList);
                  try {
                    localStorage.setItem(getStoreScopedCacheKey('askar_local_db_cache_Product'), JSON.stringify(nextList));
                  } catch { }
                  return nextList;
                });
                setQuickProducts((prev) => {
                  const existingIdx = prev.findIndex(p => p.id === prodToAdd.id || (p.barcode && p.barcode === prodToAdd.barcode));
                  if (existingIdx === -1) return prev;
                  const nextQuick = [...prev];
                  nextQuick[existingIdx] = {
                    ...nextQuick[existingIdx],
                    ...prodToAdd,
                    sellingPrice: price,
                  };
                  writeQuickCache(nextQuick);
                  return nextQuick;
                });
                refreshCatalogNow();
                showToast(
                  action === 'ALIAS'
                    ? `🔗 Bound barcode alias (×${multiplier}) to "${prodToAdd.name}"${shouldAdd ? ' & added to cart' : ''}!`
                    : `✅ "${prodToAdd.name}" saved${shouldAdd ? ' & added to cart' : ''}!`,
                  'success'
                );
              }}
            />
          </Suspense>
        )}

        {/* POS QUICK ADD PRODUCT MODAL (MANUAL ADD ONLY — NO SCANNED BARCODE) */}
        {showPosAddModal && !unassignedBarcode && (
          <PosAddProductModal
            onClose={() => setShowPosAddModal(false)}
            initialBarcode={unassignedBarcode || lastScannedBarcode || ''}
            apiBase={apiBase}
            categories={quickCategories}
            catalog={catalog}
            onProductAdded={(newProduct, andAddToCart = true) => {
              const price = Number(newProduct.sellingPrice || newProduct.price || 0);
              const cost = Number(newProduct.unitCost || newProduct.purchasePrice || 0);
              const prodToAdd: Product = {
                id: newProduct.id,
                name: newProduct.name,
                price,
                unitCost: cost,
                barcode: newProduct.barcode || newProduct.id,
                category: newProduct.category,
                isScaleItem: Boolean(newProduct.isScaleItem ?? newProduct.is_weighed_item),
                vatRate: Number(newProduct.vatRate ?? 0),
                stockQuantity: Number(newProduct.stockQuantity ?? 0),
              };
              if (andAddToCart) {
                addToCart(prodToAdd);
              }
              setUnassignedBarcode(null);
              setCatalog((prev) => {
                const existingIdx = prev.findIndex(p => p.id === prodToAdd.id || (p.barcode && p.barcode === prodToAdd.barcode));
                let nextList: Product[];
                if (existingIdx !== -1) {
                  nextList = [...prev];
                  nextList[existingIdx] = prodToAdd;
                } else {
                  nextList = [prodToAdd, ...prev];
                }
                writeCatalogCache(nextList);
                try {
                  localStorage.setItem(getStoreScopedCacheKey('askar_local_db_cache_Product'), JSON.stringify(nextList));
                } catch { }
                return nextList;
              });

              // ⚡ Update Quick Product Grid ONLY if item was already a quick product
              setQuickProducts((prev) => {
                const existingIdx = prev.findIndex(p => p.id === prodToAdd.id || (p.barcode && p.barcode === prodToAdd.barcode));
                if (existingIdx === -1) return prev;
                const nextQuick = [...prev];
                nextQuick[existingIdx] = {
                  ...nextQuick[existingIdx],
                  ...prodToAdd,
                  sellingPrice: price,
                };
                writeQuickCache(nextQuick);
                return nextQuick;
              });

              refreshCatalogNow();
              showToast(`✅ "${newProduct.name}" saved to catalog${andAddToCart ? ' and added to cart' : ''}!`, 'success');
            }}
          />
        )}

        {/* CUSTOMER KHATA STATEMENT MODAL (TOUCH-OPTIMIZED FOR SUNMI CASHIER) */}
        {statementCustomer && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 animate-in fade-in duration-200">
            <div className="bg-white rounded-2xl shadow-2xl max-w-xl w-full max-h-[90vh] flex flex-col overflow-hidden border border-slate-200">
              {/* Header */}
              <div className="bg-slate-900 text-white p-4 flex items-center justify-between shrink-0">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-blue-500/20 text-blue-400 flex items-center justify-center font-bold">
                    <FileText size={20} />
                  </div>
                  <div>
                    <h3 className="text-lg font-black leading-tight">{statementCustomer.name}</h3>
                    <p className="text-xs text-slate-400 flex items-center gap-2">
                      {statementCustomer.phone && <span>📞 {statementCustomer.phone}</span>}
                      {statementCustomer.cpr && <span>🆔 CPR: {statementCustomer.cpr}</span>}
                      <span>• Balance: <strong className="text-amber-400 font-mono">BD {Number(statementCustomer.currentBalance ?? statementCustomer.balance ?? 0).toFixed(3)}</strong></span>
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handlePrintStatement}
                    className="flex items-center gap-1.5 px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 active:opacity-85 text-white font-bold rounded-xl text-xs shadow-md transition-all cursor-pointer"
                    title="Print 58mm Thermal Statement Slip on Sunmi"
                  >
                    <Printer size={14} />
                    <span>Print (58mm)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setStatementCustomer(null)}
                    className="p-1.5 text-slate-400 hover:text-white hover:bg-slate-800 rounded-lg transition-colors cursor-pointer"
                  >
                    <X size={20} />
                  </button>
                </div>
              </div>

              {/* Monthly Cycle Transparency Breakdown (Eliminates Leftover Balance Confusion) */}
              {statementCycleBreakdown && (statementCycleBreakdown.hasPriorCarryOver || (statementCycleBreakdown.priorCycleBalance && Math.abs(statementCycleBreakdown.priorCycleBalance) > 0.001)) && (
                <div className="bg-amber-50 border-b border-amber-200 p-3 shrink-0">
                  <div className="flex items-center justify-between text-xs font-bold text-amber-900 mb-1.5">
                    <span className="flex items-center gap-1.5">
                      <span>📌 Monthly Cycle Breakdown</span>
                      <span className="text-[10px] bg-amber-200 text-amber-900 px-2 py-0.5 rounded-full font-medium">Brought Forward</span>
                    </span>
                    <span className="text-[10px] text-amber-700 font-mono">{statementCycleBreakdown.currentMonthLabel}</span>
                  </div>
                  <div className="grid grid-cols-3 gap-2 text-center font-mono">
                    <div className="bg-white p-2 rounded-xl border border-amber-200 shadow-2xs">
                      <div className="text-[10px] text-slate-500 font-sans font-medium">Prior Month (B/F)</div>
                      <div className="text-xs font-black text-amber-800 mt-0.5">BD {Number(statementCycleBreakdown.priorCycleBalance || 0).toFixed(3)}</div>
                      <div className="text-[9px] text-slate-400 font-sans">{statementCycleBreakdown.priorMonthLabel}</div>
                    </div>
                    <div className="bg-white p-2 rounded-xl border border-amber-200 shadow-2xs">
                      <div className="text-[10px] text-slate-500 font-sans font-medium">This Month Spent</div>
                      <div className="text-xs font-black text-rose-600 mt-0.5">+BD {Number(statementCycleBreakdown.currentMonthPurchases || 0).toFixed(3)}</div>
                      <div className="text-[9px] text-slate-400 font-sans">Purchases</div>
                    </div>
                    <div className="bg-white p-2 rounded-xl border border-amber-200 shadow-2xs">
                      <div className="text-[10px] text-slate-500 font-sans font-medium">Total Balance Due</div>
                      <div className="text-xs font-black text-emerald-700 mt-0.5">BD {Number(statementCycleBreakdown.currentBalance ?? (statementCustomer.currentBalance ?? statementCustomer.balance ?? 0)).toFixed(3)}</div>
                      <div className="text-[9px] text-slate-400 font-sans">Consolidated</div>
                    </div>
                  </div>
                </div>
              )}

              {/* Filter Tabs & Date to Date Filter Bar */}
              <div className="bg-slate-100 p-3 border-b border-slate-200 space-y-2 shrink-0">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1">
                    {(['ALL', 'CHARGES', 'PAYMENTS'] as const).map((filter) => (
                      <button
                        key={filter}
                        type="button"
                        onClick={() => setStatementFilter(filter)}
                        className={`px-3 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer ${statementFilter === filter
                          ? 'bg-slate-900 text-white shadow-xs'
                          : 'text-slate-600 hover:bg-slate-200'
                          }`}
                      >
                        {filter === 'ALL' ? 'All Transactions' : filter === 'CHARGES' ? 'Purchases (+)' : 'Payments (-)'}
                      </button>
                    ))}
                  </div>
                  <span className="text-xs text-slate-500 font-bold font-mono">
                    {filteredCustomerStatement.length} of {customerStatementList.length} items
                  </span>
                </div>

                {/* Date to Date Filter Row */}
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-slate-200 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="flex items-center gap-1.5 bg-white px-2.5 py-1 rounded-lg border border-slate-300 shadow-2xs">
                      <span className="text-[10px] font-black text-slate-500 uppercase tracking-wider">FROM</span>
                      <input
                        type="date"
                        value={statementStartDate}
                        onChange={(e) => setStatementStartDate(e.target.value)}
                        className="text-xs font-bold text-slate-800 outline-none bg-transparent cursor-pointer"
                      />
                    </div>

                    <div className="flex items-center gap-1.5 bg-white px-2.5 py-1 rounded-lg border border-slate-300 shadow-2xs">
                      <span className="text-[10px] font-black text-slate-500 uppercase tracking-wider">TO</span>
                      <input
                        type="date"
                        value={statementEndDate}
                        onChange={(e) => setStatementEndDate(e.target.value)}
                        className="text-xs font-bold text-slate-800 outline-none bg-transparent cursor-pointer"
                      />
                    </div>

                    {/* Quick Presets */}
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => setStatementQuickRange('TODAY')}
                        className={`px-2 py-1 rounded-md font-bold text-[11px] transition-all cursor-pointer ${statementStartDate && statementStartDate === statementEndDate && statementStartDate === new Date().toISOString().slice(0, 10)
                          ? 'bg-blue-600 text-white shadow-2xs'
                          : 'bg-white hover:bg-slate-200 text-slate-700 border border-slate-200'
                          }`}
                      >
                        Today
                      </button>
                      <button
                        type="button"
                        onClick={() => setStatementQuickRange('THIS_MONTH')}
                        className="px-2 py-1 bg-white hover:bg-slate-200 text-slate-700 border border-slate-200 rounded-md font-bold text-[11px] transition-all cursor-pointer"
                      >
                        This Month
                      </button>
                      <button
                        type="button"
                        onClick={() => setStatementQuickRange('LAST_MONTH')}
                        className="px-2 py-1 bg-white hover:bg-slate-200 text-slate-700 border border-slate-200 rounded-md font-bold text-[11px] transition-all cursor-pointer"
                      >
                        Last Month
                      </button>
                      {(statementStartDate || statementEndDate || statementFilter !== 'ALL') && (
                        <button
                          type="button"
                          onClick={() => { setStatementStartDate(''); setStatementEndDate(''); setStatementFilter('ALL'); }}
                          className="px-2 py-1 text-red-600 hover:bg-red-50 rounded-md font-bold text-[11px] transition-all cursor-pointer"
                        >
                          Clear
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Filtered Range Totals */}
                  <div className="flex items-center gap-3 font-mono text-[11px]">
                    <span className="text-rose-600 font-bold">
                      Charges: +BD {filteredCustomerDebitTotal.toFixed(3)}
                    </span>
                    <span className="text-emerald-600 font-bold">
                      Payments: -BD {filteredCustomerCreditTotal.toFixed(3)}
                    </span>
                  </div>
                </div>
              </div>

              {/* Statement Items List */}
              <div className="flex-1 overflow-y-auto p-4 divide-y divide-slate-100">
                {isLoadingStatement ? (
                  <div className="py-12 text-center text-slate-400 flex flex-col items-center gap-2">
                    <RefreshCw size={24} className="animate-spin text-blue-500" />
                    <span className="text-sm font-bold">Loading statement records...</span>
                  </div>
                ) : filteredCustomerStatement.length === 0 ? (
                  <div className="py-12 text-center text-slate-400">
                    <p className="text-sm font-bold">
                      {customerStatementList.length === 0 ? 'No ledger records found for this account.' : 'No transactions match the selected date filter.'}
                    </p>
                  </div>
                ) : (
                  filteredCustomerStatement
                    .map((item, idx) => {
                      const isPayment = item.type === 'PAYMENT' || item.type === 'WRITE_OFF' || Number(item.amount) < 0;
                      const displayAmt = Math.abs(Number(item.amount || item.total || 0));
                      const dateStr = item.formattedDate || (item.created_at || item.timestamp ? new Date(item.created_at || item.timestamp).toLocaleDateString() : '');
                      const timeStr = item.formattedTime || (item.created_at || item.timestamp ? new Date(item.created_at || item.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '');

                      return (
                        <div key={item.id || idx} className="py-2.5 flex items-center justify-between text-xs">
                          <div className="min-w-0 pr-3">
                            <p className="font-bold text-slate-800 truncate">
                              {item.reference || item.invoiceNo || (isPayment ? 'Cash Payment Received' : 'Store Purchase')}
                            </p>
                            <p className="text-[11px] text-slate-400">
                              {dateStr} {timeStr}
                            </p>
                          </div>
                          <div className="text-right shrink-0">
                            <span className={`font-mono font-bold ${isPayment ? 'text-emerald-600' : 'text-slate-800'}`}>
                              {isPayment ? '-' : '+'}BD {displayAmt.toFixed(3)}
                            </span>
                            {item.runningBalance !== undefined && (
                              <p className="text-[10px] text-slate-400 font-mono">
                                Bal: BD {Number(item.runningBalance).toFixed(3)}
                              </p>
                            )}
                          </div>
                        </div>
                      );
                    })
                )}
              </div>

              {/* Footer Summary & Close */}
              <div className="bg-slate-50 border-t border-slate-200 p-3 px-4 flex items-center justify-between shrink-0">
                <div>
                  <span className="text-[11px] text-slate-500 uppercase font-bold tracking-wider">Current Balance:</span>
                  <p className="text-base font-black font-mono text-slate-900">
                    BD {Number(statementCustomer.currentBalance ?? statementCustomer.balance ?? 0).toFixed(3)}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handlePrintStatement}
                    className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 active:opacity-85 text-white font-bold rounded-xl text-xs flex items-center gap-1.5 shadow-sm transition-all cursor-pointer"
                  >
                    <Printer size={14} />
                    <span>Print Slip</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setStatementCustomer(null)}
                    className="px-4 py-2 bg-slate-200 hover:bg-slate-300 text-slate-700 font-bold rounded-xl text-xs transition-all cursor-pointer"
                  >
                    Close
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* RETURN & REFUND MODAL */}
        {showRefundModal && (
          <RefundModal
            onClose={() => {
              setShowRefundModal(false);
              setIsReturnMode(false);
            }}
            apiBase={apiBase}
            onSuccess={(data) => {
              setIsReturnMode(false);
              fetchCatalog();
              loadCustomers();
              showToast(`✅ Credit Note ${data.creditNoteNo} processed successfully!`, 'success');
            }}
          />
        )}

        {/* PIN-LOCKED RECEIVING DRAWER (IN-TRANSIT POS & BARCODE AUDITING) */}
        {showReceivingDrawer && (
          <ReceivingDrawer
            isOpen={showReceivingDrawer}
            onClose={() => setShowReceivingDrawer(false)}
            apiBase={apiBase}
            onCatalogRefresh={fetchCatalog}
            registerScanListener={handleRegisterReceivingScanListener}
          />
        )}

        {/* PIN-LOCKED ORDER HISTORY & NBR VOID DRAWER */}
        {showOrderHistoryDrawer && (
          <OrderHistoryDrawer
            isOpen={showOrderHistoryDrawer}
            onClose={() => setShowOrderHistoryDrawer(false)}
            apiBase={apiBase}
            onCatalogRefresh={fetchCatalog}
          />
        )}

        {/* HARD CREDIT LIMIT POS BLOCKING MODAL */}
        {creditLimitBlockedInfo && (
          <HardCreditLimitModal
            info={creditLimitBlockedInfo}
            onClose={() => {
              logTerminalAction({
                eventType: 'CREDIT_LIMIT_MODAL_CANCELLED',
                actionLabel: 'Dismissed Credit Limit Modal',
                screen: viewMode,
                customerId: creditLimitBlockedInfo.customer?.id || null,
                customerName: creditLimitBlockedInfo.customer?.name || null,
                messId: creditLimitBlockedInfo.overrideMessGroup?.id || null,
                amount: creditLimitBlockedInfo.saleAmount,
                status: 'WARN'
              });
              setCreditLimitBlockedInfo(null);
            }}
            onAuthorizeOverride={handleAuthorizeCreditOverride}
            onOpenKhataHub={() => setShowKhataHub(true)}
          />
        )}

        {/* TAP-TO-EDIT PRICE & DISCOUNT OVERRIDE MODAL */}
        {priceOverrideItem && (
          <TapToEditDiscountModal
            key={priceOverrideItem ? `${priceOverrideItem.index}-${priceOverrideItem.product.id}` : 'closed'}
            item={priceOverrideItem}
            onClose={() => setPriceOverrideItem(null)}
            onApplyOverride={applyPriceOverride}
            onShowToast={showToast}
            onRemoveItem={(indexOrId) => {
              useCartStore.getState().removeItem(indexOrId as any);
              showToast('🗑️ Removed item from cart', 'info');
              setPriceOverrideItem(null);
            }}
          />
        )}

        {/* UNIFIED PREDICTIVE OMNI-PAD FULLSCREEN MODAL (SUNMI TERMINAL HIGH-SPEED TIKTOK-STYLE WORKFLOW) */}
        {(showOmniPadModal || showFreshProduceGrid || showPluModal || isWeightModalOpen) && (
          <div className="fixed inset-0 z-[9999] bg-black flex flex-col animate-in fade-in duration-150">
            <PredictiveOmniPad
              customItems={omniItemsList}
              isFullscreen={true}
              cartCount={cart.length}
              cartTotal={total}
              initialItem={selectedWeighedItem ? {
                code: String(selectedWeighedItem.plu_code || (selectedWeighedItem as any).pluCode || selectedWeighedItem.barcode || selectedWeighedItem.id),
                name: selectedWeighedItem.name,
                nameAr: selectedWeighedItem.nameAr || (selectedWeighedItem as any).name_ar,
                pricePerKg: Number((selectedWeighedItem as any).sellingPrice || selectedWeighedItem.price || 0),
                icon: selectedWeighedItem.name.toLowerCase().includes('tomato') ? '🍅' :
                  selectedWeighedItem.name.toLowerCase().includes('chicken') ? '🍗' :
                    selectedWeighedItem.name.toLowerCase().includes('cucumber') ? '🥒' :
                      selectedWeighedItem.name.toLowerCase().includes('banana') ? '🍌' :
                        selectedWeighedItem.name.toLowerCase().includes('potato') ? '🥔' :
                          selectedWeighedItem.name.toLowerCase().includes('onion') ? '🧅' :
                            selectedWeighedItem.name.toLowerCase().includes('sweet') ? '🍬' :
                              selectedWeighedItem.name.toLowerCase().includes('rice') ? '🍚' : '⚖️',
                barcode: selectedWeighedItem.barcode,
                productId: selectedWeighedItem.id
              } : null}
              onClose={() => {
                setShowOmniPadModal(false);
                setShowFreshProduceGrid(false);
                setShowPluModal(false);
                setIsWeightModalOpen(false);
                setSelectedWeighedItem(null);
              }}
              onResetItem={() => setSelectedWeighedItem(null)}
              onAddToCart={handleOmniAddToCart}
              onTenderCash={() => {
                setShowOmniPadModal(false);
                setShowFreshProduceGrid(false);
                setShowPluModal(false);
                setIsWeightModalOpen(false);
                setSelectedWeighedItem(null);
                handlePayment();
              }}
              onTenderBenefit={() => {
                setShowOmniPadModal(false);
                setShowFreshProduceGrid(false);
                setShowPluModal(false);
                setIsWeightModalOpen(false);
                setSelectedWeighedItem(null);
                if (cart.length === 0) {
                  showToast("⚠️ Cart is empty!", 'info');
                  return;
                }
                setPaymentModalMethod('BENEFIT_PAY');
                setShowPaymentModal(true);
              }}
              onTenderKhata={() => {
                setShowOmniPadModal(false);
                setShowFreshProduceGrid(false);
                setShowPluModal(false);
                setIsWeightModalOpen(false);
                setSelectedWeighedItem(null);
                if (cart.length === 0) {
                  showToast("⚠️ Cart is empty!", 'info');
                  return;
                }
                setShowKhataHub(true);
              }}
            />
          </div>
        )}

        {/* BENEFITPAY & POS PAYMENT MODAL */}
        {showPaymentModal && (
          <PaymentModal
            isOpen={showPaymentModal}
            onClose={() => {
              setShowPaymentModal(false);
              setPendingBenefitPayment(null);
            }}
            totalAmount={total}
            subtotal={subtotal}
            vat={vat}
            cart={cart}
            customer={customer}
            apiBase={apiBase}
            initialMethod={paymentModalMethod}
            initialBenefitPayment={pendingBenefitPayment}
            autoPrintReceipt={isAutoPrintEnabled}
            onToggleAutoPrint={(enabled) => setIsAutoPrintEnabled(enabled)}
            receiptFormat={receiptFormat}
            onReceiptFormatChange={(format) => setReceiptFormat(format)}
            onSuccess={(receiptData) => {
              setShowPaymentModal(false);
              setPendingBenefitPayment(null);
              if (receiptData) {
                setLastCompletedSale({
                  invoiceNo: receiptData.invoiceNo,
                  items: [...cart],
                  subtotal,
                  totalVat: vat,
                  total,
                  paymentMode: receiptData.paymentMethod || 'BENEFIT_PAY',
                  cashTendered: receiptData.cashTendered,
                  changeDue: receiptData.changeDue,
                  date: `${new Date().toLocaleDateString('en-GB')} ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true })}`,
                  cashierName: localStorage.getItem('active_shift_cashier') || 'Register 01'
                });
              }
              if (receiptData?.paymentMethod === 'CASH' && receiptData?.cashTendered !== undefined) {
                const tendered = Number(receiptData.cashTendered);
                const change = receiptData.changeDue !== undefined ? Number(receiptData.changeDue) : (tendered > total ? tendered - total : 0);
                setChangeFlashNotice({ changeDue: change, tendered });
                if (changeFlashTimeoutRef.current) clearTimeout(changeFlashTimeoutRef.current);
                changeFlashTimeoutRef.current = setTimeout(() => {
                  setChangeFlashNotice(null);
                }, 6000);
              }
              clearActiveCart();
              showToast(`🧾 ${receiptData?.paymentMethod === 'BENEFIT_PAY' ? 'BenefitPay' : (receiptData?.paymentMethod || 'Payment')} Confirmed!`, 'success');
            }}
          />
        )}

        {/* CREDIT / KHATA CHECKOUT MODAL */}
        {showCreditCheckoutModal && (
          <CreditCheckoutModal
            isOpen={showCreditCheckoutModal}
            onClose={() => setShowCreditCheckoutModal(false)}
            cart={cart}
            subtotal={subtotal}
            vat={vat}
            totalAmount={total}
            customer={customer}
            customersList={customersList}
            isAutoPrintEnabled={isAutoPrintEnabled}
            onToggleAutoPrint={(enabled) => setIsAutoPrintEnabled(enabled)}
            onSwitchCustomer={() => {
              setShowCreditCheckoutModal(false);
              loadCustomers();
              setShowKhataHub(true);
            }}
            onSelectCustomerInline={(selectedCust) => {
              setCustomer(selectedCust);
              upsertCustomerFastIndex(selectedCust);
            }}
            onRefreshCustomer={refreshSingleCustomerLive}
            onConfirmCredit={(mode, selectedMessGroup, resolvedCustomer, cardlessMeta) => {
              setShowCreditCheckoutModal(false);
              const targetCust = resolvedCustomer || customer;
              if (targetCust?.id) {
                recordRecentKhataCustomer(String(targetCust.id));
              }
              if (cardlessMeta && targetCust) {
                logTerminalAction({
                  eventType: 'CARDLESS_CREDIT_SELECT',
                  actionLabel: `Cardless Khata Selected (${targetCust.name})`,
                  screen: viewMode,
                  customerId: targetCust.id || null,
                  customerName: targetCust.name || null,
                  messId: selectedMessGroup?.id || targetCust.mess_id || null,
                  messName: selectedMessGroup?.group_name || targetCust.group_name || null,
                  amount: total,
                  status: 'INFO',
                  details: {
                    lookupMethod: cardlessMeta.lookupMethod,
                    reason: cardlessMeta.reason,
                    query: cardlessMeta.query || ''
                  }
                });
              }
              if (resolvedCustomer) {
                setCustomer(
                  selectedMessGroup && mode === 'CREDIT_MESS'
                    ? {
                        ...resolvedCustomer,
                        mess_id: selectedMessGroup.id,
                        group_name: selectedMessGroup.group_name,
                        messGroup: selectedMessGroup,
                        members: selectedMessGroup.members,
                        memberCount: selectedMessGroup.memberCount || selectedMessGroup.members?.length || 0,
                      }
                    : resolvedCustomer
                );
              } else if (selectedMessGroup && mode === 'CREDIT_MESS') {
                setCustomer((prev: any) =>
                  prev
                    ? {
                        ...prev,
                        mess_id: selectedMessGroup.id,
                        group_name: selectedMessGroup.group_name,
                        messGroup: selectedMessGroup,
                        members: selectedMessGroup.members,
                        memberCount: selectedMessGroup.memberCount || selectedMessGroup.members?.length || 0,
                      }
                    : prev
                );
              }
              processCheckout(mode, false, undefined, selectedMessGroup, undefined, targetCust, cardlessMeta);
            }}
          />
        )}

        {/* PREVIOUS BILLS & REPRINTS MODAL [F9] */}
        {showPreviousBillsModal && (
          <PreviousBillsModal
            isOpen={showPreviousBillsModal}
            onClose={() => setShowPreviousBillsModal(false)}
          />
        )}
      </Suspense>

      {/* 🟢 CUSTOMER AT COUNTER BEACON BANNER */}
      {customerAtCounter && (
        <div className="fixed top-14 left-1/2 -translate-x-1/2 z-50 bg-slate-900 text-white px-6 py-3 rounded-2xl shadow-2xl flex items-center gap-4 border-2 border-emerald-400">
          <div className="p-2 bg-emerald-500/20 text-emerald-400 rounded-xl flex items-center justify-center">
            <Radio size={26} />
          </div>
          <div>
            <div className="text-[10px] font-bold uppercase tracking-wider text-emerald-400 flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full bg-emerald-400 inline-block" />
              Customer Standing at Counter
            </div>
            <div className="text-base font-black tracking-tight text-white flex items-center gap-2">
              {customerAtCounter.name}
              {(customerAtCounter.roomNumber || customerAtCounter.group_name || customerAtCounter.messName) && (
                <span className="text-xs bg-slate-800 px-2 py-0.5 rounded-md font-mono text-emerald-300 border border-slate-700 flex items-center gap-1">
                  👥 {customerAtCounter.group_name || customerAtCounter.messName || `Room ${customerAtCounter.roomNumber}`}
                </span>
              )}
            </div>
            <div className="text-xs text-slate-300 font-mono mt-0.5 flex items-center gap-2 flex-wrap">
              <span>Personal: BD {Number(customerAtCounter.personalBalance ?? customerAtCounter.currentBalance ?? customerAtCounter.balance ?? 0).toFixed(3)}</span>
              {Number(customerAtCounter.messShare || 0) > 0 && (
                <span className="text-emerald-300 font-semibold">• Mess: BD {Number(customerAtCounter.messShare).toFixed(3)}</span>
              )}
              {((customerAtCounter.agingRisk === 'DELINQUENT' || customerAtCounter.agingRisk === 'CRITICAL' || (customerAtCounter.maxDebtAgeDays && customerAtCounter.maxDebtAgeDays > 60))) ? (
                <span className="px-2 py-0.5 bg-red-600 text-white rounded-md text-[10px] font-black uppercase tracking-wider border border-red-400">
                  🔴 Delinquent ({customerAtCounter.maxDebtAgeDays ? `${customerAtCounter.maxDebtAgeDays}d` : '61d+'})
                </span>
              ) : (customerAtCounter.agingRisk === 'WARNING' || (customerAtCounter.maxDebtAgeDays && customerAtCounter.maxDebtAgeDays > 30)) ? (
                <span className="px-2 py-0.5 bg-amber-400 text-slate-950 rounded-md text-[10px] font-black uppercase tracking-wider border border-amber-500">
                  🟡 Warning ({customerAtCounter.maxDebtAgeDays ? `${customerAtCounter.maxDebtAgeDays}d` : '31-60d'})
                </span>
              ) : Number(customerAtCounter.personalBalance ?? customerAtCounter.currentBalance ?? customerAtCounter.balance ?? 0) > 0 ? (
                <span className="px-2 py-0.5 bg-emerald-500/20 text-emerald-300 rounded-md text-[10px] font-bold uppercase tracking-wider border border-emerald-500/40">
                  🟢 Current (0-30d)
                </span>
              ) : null}
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              applySmartNfcCustomer(customerAtCounter);
              if ((customerAtCounter as any)._beaconId) {
                updateCounterArrivalState((customerAtCounter as any)._beaconId, 'LINKED').catch(() => {});
              }
              setCounterQueue((prev) => prev.filter((q) => q.id !== (customerAtCounter as any)._beaconId && q.customer?.id !== customerAtCounter.id));
              setCustomerAtCounter(null);
            }}
            className="ml-2 px-4 py-2 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-black rounded-xl text-xs uppercase tracking-wider shadow-lg flex items-center gap-1.5 cursor-pointer transition-transform hover:scale-105 active:opacity-85"
          >
            <span>Link to Cart [F4]{counterQueue.length > 1 ? ` (${counterQueue.length})` : ''}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              if ((customerAtCounter as any)._beaconId) {
                updateCounterArrivalState((customerAtCounter as any)._beaconId, 'DISMISSED').catch(() => {});
              }
              setCounterQueue((prev) => {
                const rest = prev.filter((q) => q.id !== (customerAtCounter as any)._beaconId && q.customer?.id !== customerAtCounter.id);
                setCustomerAtCounter(rest[0]?.customer ? { ...rest[0].customer, _beaconId: rest[0].id } : null);
                return rest;
              });
            }}
            className="p-1.5 text-slate-400 hover:text-white hover:bg-white/10 rounded-lg cursor-pointer"
            title="Dismiss"
          >
            <X size={18} />
          </button>
        </div>
      )}

      {/* 4-CARTS FULL NFC CONFLICT MODAL */}
      {nfcConflictPrompt && (
        <div
          className="fixed inset-0 z-[99999] bg-black/84 flex items-center justify-center p-4"
          onClick={() => setNfcConflictPrompt(null)}
        >
          <div
            className="w-full max-w-[460px] bg-[#0b090a] text-[#f8f9fa] rounded-[22px] border border-[#2b272a] shadow-2xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-4 bg-[#161416] border-b border-[#2b272a] flex items-center justify-between">
              <div>
                <h3 className="text-base font-black text-[#f8f9fa]">All 4 Carts Are Occupied</h3>
                <p className="text-xs text-[#adb5bd] mt-0.5">Choose what to do with new NFC tap</p>
              </div>
              <button
                type="button"
                onClick={() => setNfcConflictPrompt(null)}
                className="w-8 h-8 rounded-full bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] text-[#adb5bd] hover:text-white flex items-center justify-center cursor-pointer"
              >
                <X size={16} />
              </button>
            </div>
            <div className="p-5 space-y-4">
              <div className="grid grid-cols-2 gap-3">
                <div className="bg-[#161416] border border-[#2b272a] rounded-xl p-3">
                  <div className="text-[10px] font-bold uppercase text-[#adb5bd]">Active Tab ({activeCart.name})</div>
                  <div className="text-sm font-black text-[#f8f9fa] mt-1 truncate">{nfcConflictPrompt.previousCustomer.name}</div>
                  <div className="text-xs text-[#adb5bd]">{cart.length} items</div>
                </div>
                <div className="bg-[#4f46e5]/15 border border-[#4f46e5]/50 rounded-xl p-3">
                  <div className="text-[10px] font-bold uppercase text-indigo-300">Just Tapped NFC</div>
                  <div className="text-sm font-black text-[#f8f9fa] mt-1 truncate">{nfcConflictPrompt.scannedCustomer.name}</div>
                  <div className="text-xs text-indigo-300">
                    BD {Number(nfcConflictPrompt.scannedCustomer.personalBalance ?? nfcConflictPrompt.scannedCustomer.currentBalance ?? nfcConflictPrompt.scannedCustomer.balance ?? 0).toFixed(3)}
                  </div>
                </div>
              </div>
              <div className="flex gap-2.5">
                <button
                  type="button"
                  onClick={() => setNfcConflictPrompt(null)}
                  className="flex-1 py-3 rounded-xl bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] text-[#ced4da] text-xs font-bold cursor-pointer"
                >
                  Keep Current Customer
                </button>
                <button
                  type="button"
                  onClick={() => {
                    attachNfcCustomerSmart(nfcConflictPrompt.scannedCustomer, { allowOverwriteIfFull: true });
                    showToast(`💳 Switched ${activeCart.name} to ${nfcConflictPrompt.scannedCustomer.name}`, 'info');
                    setNfcConflictPrompt(null);
                  }}
                  className="flex-1 py-3 rounded-xl bg-[#4f46e5] hover:bg-indigo-500 text-white text-xs font-black cursor-pointer"
                >
                  Replace Customer Here
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* CASH CHANGE TO RETURN FLASH BANNER */}
      {changeFlashNotice && (
        <div className="fixed top-16 left-1/2 -translate-x-1/2 z-50 bg-emerald-600 text-white px-8 py-4 rounded-2xl shadow-2xl flex items-center gap-5 animate-in slide-in-from-top duration-200 border-2 border-emerald-300">
          <div className="p-3 bg-white/20 rounded-xl flex items-center justify-center">
            <Banknote size={36} className="text-white" />
          </div>
          <div>
            <div className="text-xs font-bold uppercase tracking-wider text-emerald-100">
              Change to Return to Customer
            </div>
            <div className="font-mono text-4xl font-black tracking-tight">
              BD {changeFlashNotice.changeDue.toFixed(3)}
            </div>
            <div className="text-xs text-emerald-200 font-mono mt-0.5">
              Customer Handed: BD {changeFlashNotice.tendered.toFixed(3)}
            </div>
          </div>
          {lastCompletedSale && (
            <button
              type="button"
              onClick={handleReprintLastReceipt}
              className="ml-2 px-3 py-1.5 bg-white text-emerald-800 hover:bg-emerald-50 rounded-lg text-xs font-black flex items-center gap-1.5 shadow-sm cursor-pointer transition-colors"
              title="Print thermal receipt on customer request"
            >
              <Printer size={14} />
              <span>Print Receipt</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setChangeFlashNotice(null)}
            className="ml-2 px-3 py-1.5 bg-emerald-700 hover:bg-emerald-800 rounded-lg text-xs font-bold cursor-pointer transition-colors"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* NBR-COMPLIANT SIMPLIFIED TAX INVOICE PRINT STRIP (58mm / 80mm Thermal Receipt - Nesto/NBB Style) */}
      <div className={`hidden print:block print-receipt format-${receiptFormat} bg-white text-black font-mono`}>
        {/* HEADER */}
        <div className="center bold large">{(brandProfile?.receiptHeader || brandProfile?.displayName || getActiveStoreName()).toUpperCase()}</div>
        {(brandProfile?.displayNameAr || getActiveStoreId() === 'store_askar_01') && (
          <div className="center bold">{brandProfile?.displayNameAr || 'أسواق عسكر المركزية'}</div>
        )}
        <div className="center" style={{ fontSize: '9px' }}>Simplified Tax Invoice</div>
        <div className="center" style={{ fontSize: '9px' }}>فاتورة ضريبية مبسطة</div>
        <div className="center" style={{ fontSize: '9px' }}>VAT No: 200012345678901</div>
        <div className="center" style={{ fontSize: '9px' }}>Tel: +973 1700 0000</div>

        <div className="divider" />

        {/* META INFO (Strict Alignment) */}
        <div className="row"><span>Inv:</span> <span className="bold">{lastCompletedSale?.invoiceNo || `INV-${Date.now().toString().slice(-6)}`}</span></div>
        <div className="row"><span>Date:</span> <span>{lastCompletedSale?.date || `${new Date().toLocaleDateString('en-GB')} ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true })}`}</span></div>
        <div className="row"><span>Staff:</span> <span>{lastCompletedSale?.cashierName || 'Register 01'}</span></div>
        <div className="row"><span>Mode:</span> <span>{lastCompletedSale?.paymentMode || 'CASH'}</span></div>

        <div className="divider" />

        {/* ITEMS HEADER */}
        <div className="item-row bold">
          <div className="item-name">Item</div>
          <div className="item-qty">Qty</div>
          <div className="item-amt">Amt(BD)</div>
        </div>

        <div className="divider" />

        {/* ITEMS LIST */}
        {(lastCompletedSale?.items || cart).map((item) => {
          const qty = item.qty ?? (item as any).quantity ?? 1;
          const rate = item.vatRate !== undefined ? Number(item.vatRate) : ((item as any).taxRate === 0 ? 0 : 10);
          const isTaxable = rate === 10;
          const unitPrice = item.price ?? (item as any).sellingPrice ?? 0;
          return (
            <div key={item.id} className="item-row">
              <div className="item-name">{item.name} {isTaxable ? '*' : ''}</div>
              <div className="item-qty">{item.isScaleItem || (item as any).is_weighed_item ? `${qty.toFixed(3)}kg` : qty}</div>
              <div className="item-amt">{(unitPrice * qty).toFixed(3)}</div>
            </div>
          );
        })}

        <div className="divider" />

        {/* TOTALS */}
        <div className="row"><span>Subtotal:</span> <span>BD {lastCompletedSale ? lastCompletedSale.subtotal.toFixed(3) : cartTotals.subtotalStr}</span></div>
        <div className="row"><span>VAT (10%):</span> <span>BD {lastCompletedSale ? lastCompletedSale.totalVat.toFixed(3) : cartTotals.totalVatStr}</span></div>

        {/* Highlighted Total */}
        <div className="divider" />
        <div className="row bold large">
          <span>TOTAL:</span>
          <span>BD {lastCompletedSale ? lastCompletedSale.total.toFixed(3) : cartTotals.finalTotalStr}</span>
        </div>
        <div className="divider" />

        <div className="center bold" style={{ marginTop: '4px' }}>
          *** PAID VIA {lastCompletedSale?.paymentMode || 'CASH'} ***
        </div>

        {(lastCompletedSale?.cashTendered !== undefined || changeFlashNotice) && (
          <>
            <div className="row" style={{ marginTop: '2px' }}>
              <span>Cash Tendered:</span> <span>BD {(lastCompletedSale?.cashTendered ?? changeFlashNotice?.tendered ?? 0).toFixed(3)}</span>
            </div>
            <div className="row">
              <span>Change:</span> <span>BD {(lastCompletedSale?.changeDue ?? changeFlashNotice?.changeDue ?? 0).toFixed(3)}</span>
            </div>
          </>
        )}

        {/* FOOTER & BARCODE */}
        <div className="barcode-container">
          <div style={{ letterSpacing: '2px', fontWeight: 700, fontSize: '11px', lineHeight: 1 }}>
            |||| | ||||| |||| || |||||||
          </div>
          <div style={{ fontSize: '9px', marginTop: '2px', fontWeight: 700 }}>{lastCompletedSale?.invoiceNo || `INV-${Date.now().toString().slice(-6)}`}</div>
        </div>

        <div className="center" style={{ marginTop: '6px', fontSize: '8.5px', lineHeight: 1.2 }}>
          * Item includes 10% VAT<br />
          Thank You For Shopping!<br />
          Please retain invoice for returns.
        </div>

        {/* Khata QR Code */}
        <div className="flex flex-col items-center justify-center mt-2 pt-1 border-t border-dashed border-black">
          <QRCodeSVG
            value={customer?.id ? buildKhataPwaUrl(`/tab/${customer.id}`) : buildKhataPwaUrl('/')}
            size={receiptFormat === '80mm' ? 82 : 68}
            level="M"
          />
          <p className="text-[8px] font-bold text-center mt-1">SCAN FOR LIVE STATEMENT & BENEFITPAY</p>
        </div>
      </div>

      {/* OFFLINE QUEUE INSPECTOR MODAL */}
      {showQueueModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
          onClick={() => setShowQueueModal(false)}
        >
          <div
            className="w-full max-w-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[85vh]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/80">
              <div className="flex items-center gap-2.5">
                <HardDrive size={18} className="text-amber-500" />
                <div>
                  <h3 className="text-sm font-black text-slate-900 dark:text-white">
                    Offline Queue Inspector
                  </h3>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    Device Queue: {offlinePendingCount} • Server Pending: {syncInfo?.pendingCount || 0}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowQueueModal(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-200/60 dark:hover:bg-slate-800"
              >
                <X size={18} />
              </button>
            </div>

            <div className="p-4 overflow-y-auto space-y-4 text-xs">
              {offlineSyncError && (
                <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 font-medium">
                  Last Sync Error: {offlineSyncError}
                </div>
              )}

              {queueDetails.sales.length === 0 &&
                queueDetails.settlements.length === 0 &&
                queueDetails.products.length === 0 &&
                queueDetails.khataEvents.length === 0 && (
                  <div className="py-8 text-center text-slate-500 dark:text-slate-400">
                    No unsynced items in this device&apos;s offline queue.
                  </div>
                )}

              {queueDetails.sales.length > 0 && (
                <div>
                  <h4 className="font-bold text-slate-700 dark:text-slate-300 mb-2">
                    Offline Sales ({queueDetails.sales.length})
                  </h4>
                  <div className="space-y-2">
                    {queueDetails.sales.map((sale: any, idx: number) => {
                      const saleId = String(sale.id || sale.localId || idx);
                      return (
                        <div
                          key={saleId}
                          className="flex items-center justify-between gap-3 p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700"
                        >
                          <div className="min-w-0">
                            <div className="font-bold text-slate-900 dark:text-white truncate">
                              {sale.invoiceNo || saleId} • BD {Number(sale.total ?? sale.totalAmount ?? 0).toFixed(3)}
                            </div>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                              {sale.paymentMethod || 'CASH'} • {sale.createdAt || sale.timestamp || 'Queued'}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={async () => {
                              await dismissQueueItem('sale', saleId);
                              await refreshQueueDetails();
                            }}
                            className="shrink-0 flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-rose-100 hover:bg-rose-200 dark:bg-rose-900/40 dark:hover:bg-rose-900/70 text-rose-700 dark:text-rose-300 font-bold"
                            title="Remove stuck item from device queue"
                          >
                            <Trash2 size={12} />
                            <span>Remove</span>
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {queueDetails.settlements.length > 0 && (
                <div>
                  <h4 className="font-bold text-slate-700 dark:text-slate-300 mb-2">
                    Offline Khata Settlements ({queueDetails.settlements.length})
                  </h4>
                  <div className="space-y-2">
                    {queueDetails.settlements.map((s: any, idx: number) => {
                      const sId = String(s.id || idx);
                      return (
                        <div
                          key={sId}
                          className="flex items-center justify-between gap-3 p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700"
                        >
                          <div className="min-w-0">
                            <div className="font-bold text-slate-900 dark:text-white truncate">
                              {s.customerName || s.customerId || sId} • BD {Number(s.amount ?? 0).toFixed(3)}
                            </div>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                              {s.paymentMethod || 'CASH'} • {s.createdAt || 'Queued'}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={async () => {
                              await dismissQueueItem('settlement', sId);
                              await refreshQueueDetails();
                            }}
                            className="shrink-0 flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-rose-100 hover:bg-rose-200 dark:bg-rose-900/40 dark:hover:bg-rose-900/70 text-rose-700 dark:text-rose-300 font-bold"
                            title="Remove stuck settlement from device queue"
                          >
                            <Trash2 size={12} />
                            <span>Remove</span>
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {queueDetails.products.length > 0 && (
                <div>
                  <h4 className="font-bold text-slate-700 dark:text-slate-300 mb-2">
                    Pending Offline Products ({queueDetails.products.length})
                  </h4>
                  <div className="space-y-2">
                    {queueDetails.products.map((p: any, idx: number) => {
                      const pId = String(p.id || p.barcode || idx);
                      return (
                        <div
                          key={pId}
                          className="flex items-center justify-between gap-3 p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700"
                        >
                          <div className="min-w-0">
                            <div className="font-bold text-slate-900 dark:text-white truncate">
                              {p.name || 'Unnamed Product'} ({p.barcode || pId})
                            </div>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                              BD {Number(p.price ?? 0).toFixed(3)}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={async () => {
                              await dismissQueueItem('product', pId);
                              await refreshQueueDetails();
                            }}
                            className="shrink-0 flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-rose-100 hover:bg-rose-200 dark:bg-rose-900/40 dark:hover:bg-rose-900/70 text-rose-700 dark:text-rose-300 font-bold"
                            title="Remove stuck product from device queue"
                          >
                            <Trash2 size={12} />
                            <span>Remove</span>
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {queueDetails.khataEvents.length > 0 && (
                <div>
                  <h4 className="font-bold text-slate-700 dark:text-slate-300 mb-2">
                    Offline Khata Events ({queueDetails.khataEvents.length})
                  </h4>
                  <div className="space-y-2">
                    {queueDetails.khataEvents.map((ev: any, idx: number) => (
                      <div
                        key={String(ev.id || idx)}
                        className="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700"
                      >
                        <div className="font-bold text-slate-900 dark:text-white truncate">
                          {ev.type || 'KHATA'} • {ev.customerName || ev.customerId || ev.id} • BD {Number(ev.amount ?? 0).toFixed(3)}
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                          {ev.createdAt || 'Queued'}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 px-5 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/80">
              <button
                type="button"
                onClick={async () => {
                  await drainOfflineQueue();
                  await refreshQueueDetails();
                }}
                disabled={isDrainingOfflineSales}
                className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-600 disabled:opacity-60 text-white font-bold text-xs cursor-pointer"
              >
                <RefreshCw size={14} className={isDrainingOfflineSales ? 'animate-spin' : ''} />
                <span>{isDrainingOfflineSales ? 'Syncing...' : 'Retry Sync Now'}</span>
              </button>
              <button
                type="button"
                onClick={() => setShowQueueModal(false)}
                className="px-4 py-2 rounded-xl bg-slate-200 hover:bg-slate-300 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 font-bold text-xs cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* COMPACT SEMI-TRANSPARENT KEYPAD OVERLAY (~34% Screen Height - Zero Squish) */}
      <PosKeypadOverlay
        isOpen={showNumpad}
        onClose={() => setShowNumpad(false)}
        onDigit={handleBufferDigit}
        onBackspace={handleBufferBackspace}
        onClear={handleBufferClear}
        onEnter={handleBufferConfirm}
        onQtySet={handleBufferSetQty}
        onQtyAdjust={(delta) => adjustLastItemQty(delta > 0 ? 1 : -1)}
        onKhataLookup={() => {
          setShowKhataHub(true);
        }}
        onTenderCash={handlePayment}
        currentBuffer={searchQuery}
        activeMode={bufferMode}
      />

    </div>
  );
}