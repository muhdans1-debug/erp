import { useState, useEffect, useRef, useMemo, useCallback, lazy, Suspense } from 'react';
import { getAdminPin } from './utils/auth';
import { getApiBaseUrl, DEFAULT_EDGE_API_URL } from './utils/apiConfig';
import { fetchSalesReport, fetchFinancialMetrics } from './services/dataService';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip } from 'recharts';
import {
  LayoutDashboard, Users, TrendingUp, Package, ArrowLeft, Receipt, X, Clock,
  CheckCircle, ShoppingCart, RefreshCw, AlertCircle, Check, Truck, PackageCheck,
  Printer, Search, FileText, Activity, MessageCircle, ShieldAlert, ArrowUpDown,
  Layers, Eye, Scale, Send, CreditCard, UserPlus, Trash2, Sliders, XCircle, RotateCcw,
  Flame, Laptop, Smartphone, Sparkles, Banknote, MessageSquare
} from 'lucide-react';
import { DashboardErrorBoundary } from './components/DashboardErrorBoundary';
// --- LAZY-LOADED PAGES (never downloaded until the manager navigates to them) ---
const SystemHealthPanel = lazy(() => import('./components/SystemHealthPanel'));
const StoreAnalyticsHub = lazy(() => import('./components/StoreAnalyticsHub'));
const ResilienceChaosHarbor = lazy(() => import('./components/ResilienceChaosHarbor'));
const BarcodeGenerator = lazy(() => import('./BarcodeGenerator'));
const StockManagement = lazy(() => import('./StockManagement'));
const FinancialDashboard = lazy(() => import('./FinancialDashboard'));
const MasterReport = lazy(() => import('./MasterReport'));
const ProductManagement = lazy(() => import('./ProductManagement'));
const ProducePriceCommander = lazy(() => import('./ProducePriceCommander'));
const RegisterSpyWidget = lazy(() => import('./RegisterSpyWidget'));
const ProcurementLogistics = lazy(() => import('./ProcurementLogistics'));
const FinancialsVatReturn = lazy(() => import('./FinancialsVatReturn'));
const ScaleLabelStudio = lazy(() => import('./ScaleLabelStudio'));
const EmployeeShiftReconciliation = lazy(() => import('./EmployeeShiftReconciliation'));
const NfcManager = lazy(() => import('./NfcManager'));
const BenefitPaySettingsPanel = lazy(() => import('./BenefitPaySettingsPanel'));
const HealthAnalyticsView = lazy(() => import('./components/HealthAnalyticsView'));
// ---
import { TableSkeleton, KpiCardSkeleton } from './Skeleton';
import { useLaptopBridge } from './useLaptopBridge';
import { UnifiedKhataJournal } from './components/UnifiedKhataJournal';
import { WhatsAppAnalytics } from './components/WhatsAppAnalytics';

interface ManagerDashboardProps {
  apiBase?: string;
  onBackToPos?: () => void;
}

export default function ManagerDashboard({ apiBase: propApiBase, onBackToPos }: ManagerDashboardProps) {
  const { remoteDrawerKick, remoteClearCart, remoteLockRegister } = useLaptopBridge();
  const apiBase = propApiBase || getApiBaseUrl();
  const [selectedKhataCustomer, setSelectedKhataCustomer] = useState<any | null>(null);
  const [openBatchOnboardOnLoad, setOpenBatchOnboardOnLoad] = useState(false);
  const [activeTab, setActiveTab] = useState<'overview' | 'master' | 'store_analytics' | 'resilience' | 'pim' | 'produce' | 'price_change' | 'pnl' | 'khata' | 'nfc' | 'whatsapp_analytics' | 'orders' | 'stock' | 'barcodes' | 'spy' | 'vat' | 'whatsapp_po' | 'scale_labels' | 'shifts' | 'benefitpay' | 'health' | 'health_analytics'>(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const tabParam = params.get('tab') || params.get('view');
      if (tabParam === 'health_analytics' || tabParam === 'downtime' || tabParam === 'forensics' || tabParam === 'health-analytics' || tabParam === 'hourly' || tabParam === 'sla' || tabParam === 'incident' || tabParam === 'incidents') return 'health_analytics';
      if (tabParam === 'analytics' || tabParam === 'store_analytics' || tabParam === 'intelligence') return 'store_analytics';
      if (tabParam === 'resilience' || tabParam === 'chaos' || tabParam === 'flight' || tabParam === 'harbor') return 'resilience';
      if (tabParam === 'price_change' || tabParam === 'price-change' || tabParam === '60s' || tabParam === 'flash-pricing') return 'price_change';
      if (tabParam === 'master' || tabParam === 'ledger' || tabParam === 'command') return 'master';
      if (tabParam === 'pim' || tabParam === 'products' || tabParam === 'catalog') return 'pim';
      if (tabParam === 'produce' || tabParam === 'vegetables' || tabParam === 'veggies') return 'produce';
      if (tabParam === 'pnl' || tabParam === 'financials') return 'pnl';
      if (tabParam === 'stock' || tabParam === 'logistics') return 'stock';
      if (tabParam === 'orders') return 'orders';
      if (tabParam === 'khata') return 'khata';
      if (tabParam === 'nfc' || tabParam === 'cards') return 'nfc';
      if (tabParam === 'whatsapp_analytics' || tabParam === 'whatsapp' || tabParam === 'wa-analytics') return 'whatsapp_analytics';
      if (tabParam === 'barcodes') return 'barcodes';
      if (tabParam === 'spy') return 'spy';
      if (tabParam === 'vat') return 'vat';
      if (tabParam === 'whatsapp_po' || tabParam === 'distributors') return 'whatsapp_po';
      if (tabParam === 'scale_labels' || tabParam === 'scale') return 'scale_labels';
      if (tabParam === 'shifts' || tabParam === 'employees' || tabParam === 'reconciliation') return 'shifts';
      if (tabParam === 'benefitpay' || tabParam === 'benefit' || tabParam === 'fawri') return 'benefitpay';
      if (tabParam === 'health' || tabParam === 'status' || tabParam === 'automation' || tabParam === 'sentinel') return 'health';
    }
    return 'overview';
  });
  const [pendingDraftsCount, setPendingDraftsCount] = useState<number>(0);

  // Remote NFC Hardware Relay: Auto-detect physical NFC taps beamed from Sunmi terminal
  const [activeNfcCustomer, setActiveNfcCustomer] = useState<any | null>(null);
  const [unknownNfcTag, setUnknownNfcTag] = useState<string | null>(null);
  const lastProcessedTagTimestamp = useRef<number>(0);

  useEffect(() => {
    let unmounted = false;
    let ws: WebSocket | null = null;
    let pollInterval: any = null;

    const handleNfcScan = async (tagId: string, preloadedCustomer?: any) => {
      const cleanId = (tagId || '').trim().toUpperCase();
      if (!cleanId) return;

      console.log(`📱 [Manager NFC Receiver] Processing remote tag from Sunmi: ${cleanId}`);

      if (preloadedCustomer) {
        setActiveNfcCustomer(preloadedCustomer);
        setUnknownNfcTag(null);
        return;
      }

      try {
        const res = await fetch(`${apiBase}/api/customers/nfc/${encodeURIComponent(cleanId)}`);
        if (res.ok) {
          const data = await res.json();
          if (data?.customer) {
            setActiveNfcCustomer(data.customer);
            setUnknownNfcTag(null);
            return;
          }
        }
      } catch (err) {
        console.warn('NFC customer lookup error:', err);
      }

      setUnknownNfcTag(cleanId);
      setActiveNfcCustomer(null);
    };

    // 1. WebSocket Bridge Connection (:3000/ws)
    const connectWs = () => {
      if (unmounted) return;
      try {
        const wsHost = typeof window !== 'undefined' && window.location.hostname ? window.location.hostname : 'localhost';
        ws = new WebSocket(`ws://${wsHost}:3000/ws`);
        ws.onopen = () => {
          console.log(`⚡ [Manager Dashboard] Remote NFC Relay WebSocket connected to ws://${wsHost}:3000/ws`);
        };
        ws.onmessage = (event) => {
          try {
            const data = JSON.parse(event.data);
            if (data.type === 'NFC_SCANNED' || data.type === 'UNKNOWN_NFC_SCANNED') {
              const tag = data.payload?.tag_id || data.payload?.id;
              if (tag) {
                lastProcessedTagTimestamp.current = Date.now();
                handleNfcScan(tag, data.payload?.customer);
              }
            }
          } catch { }
        };
        ws.onerror = () => ws?.close();
        ws.onclose = () => {
          if (!unmounted) setTimeout(connectWs, 3000);
        };
      } catch { }
    };

    connectWs();

    return () => {
      unmounted = true;
      ws?.close();
    };
  }, [apiBase]);

  const fetchDraftsCount = () => {
    fetch(`${apiBase}/api/purchase-orders/drafts`)
      .then((res) => res.json())
      .then((data) => {
        if (data.success && Array.isArray(data.drafts)) {
          setPendingDraftsCount(data.drafts.length);
        }
      })
      .catch(() => { });
  };

  useEffect(() => {
    fetchDraftsCount();
    const interval = setInterval(fetchDraftsCount, 15000);
    return () => clearInterval(interval);
  }, [apiBase]);

  return (
    <div
      style={{
        display: 'flex',
        height: '100vh',
        width: '100vw',
        backgroundColor: '#f8fafc',
        color: '#0f172a',
        fontFamily: 'system-ui, -apple-system, sans-serif',
        overflow: 'hidden',
      }}
      className="flex h-screen w-screen bg-slate-50 text-slate-900 overflow-hidden"
    >
      {/* Pinned Fixed Sidebar Navigation (288px) with Full Scrolling */}
      <div
        className="fixed left-0 top-0 h-screen w-[288px] bg-slate-900 text-white flex flex-col shadow-2xl z-30 overflow-hidden select-none border-r border-slate-800"
      >
        <div style={{ padding: '18px 20px', borderBottom: '1px solid #1e293b', flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div>
            <h2 style={{ fontSize: '18px', fontWeight: 800, color: '#10b981', margin: 0, letterSpacing: '-0.02em' }}>
              Askar Supermarket
            </h2>
            <p style={{ fontSize: '11px', color: '#94a3b8', margin: '2px 0 0 0', fontWeight: 600 }}>
              Back-Office Control Center
            </p>
          </div>
          <span className="w-2.5 h-2.5 rounded-full bg-emerald-500 animate-pulse" title="System Online" />
        </div>

        <nav
          className="custom-sidebar-scroll flex-1 select-none"
          style={{
            flex: 1,
            overflowY: 'auto',
            overflowX: 'hidden',
            minHeight: 0,
            padding: '10px 10px 30px 10px',
            display: 'flex',
            flexDirection: 'column',
            gap: '4px',
            scrollbarWidth: 'thin',
            scrollbarColor: '#334155 #0f172a',
          }}
        >
          <div className="px-2 pt-1 pb-1 text-[10px] font-bold uppercase tracking-wider text-slate-500">
            Overview & Operations
          </div>

          <button
            onClick={() => setActiveTab('overview')}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              padding: '9px 12px',
              borderRadius: '8px',
              border: 'none',
              fontWeight: 600,
              fontSize: '13px',
              cursor: 'pointer',
              transition: 'all 0.15s ease',
              backgroundColor: activeTab === 'overview' ? '#059669' : 'transparent',
              color: activeTab === 'overview' ? '#ffffff' : '#cbd5e1',
            }}
          >
            <LayoutDashboard size={18} />
            <span>Overview & Analytics</span>
          </button>

          <button
            onClick={() => setActiveTab('store_analytics')}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '9px 12px',
              borderRadius: '8px',
              border: 'none',
              fontWeight: 600,
              fontSize: '13px',
              cursor: 'pointer',
              transition: 'all 0.15s ease',
              backgroundColor: activeTab === 'store_analytics' ? '#4f46e5' : 'transparent',
              color: activeTab === 'store_analytics' ? '#ffffff' : '#cbd5e1',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <TrendingUp size={18} />
              <span>Retail Intelligence</span>
            </div>
            <span style={{
              fontSize: '10px',
              fontWeight: 800,
              padding: '2px 6px',
              borderRadius: '9999px',
              backgroundColor: activeTab === 'store_analytics' ? '#ffffff' : '#312e81',
              color: activeTab === 'store_analytics' ? '#4f46e5' : '#a5b4fc',
            }}>
              VIP
            </span>
          </button>

          <button
            onClick={() => setActiveTab('resilience')}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '9px 12px',
              borderRadius: '8px',
              border: 'none',
              fontSize: '13px',
              cursor: 'pointer',
              transition: 'all 0.15s ease',
              backgroundColor: activeTab === 'resilience' ? '#d97706' : 'transparent',
              color: activeTab === 'resilience' ? '#ffffff' : '#cbd5e1',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <Flame size={18} />
              <span>Chaos & Resilience</span>
            </div>
            <span style={{
              fontSize: '10px',
              fontWeight: 800,
              padding: '2px 6px',
              borderRadius: '9999px',
              backgroundColor: activeTab === 'resilience' ? '#ffffff' : '#78350f',
              color: activeTab === 'resilience' ? '#d97706' : '#fde68a',
            }}>
              PRO
            </span>
          </button>

          <button
            onClick={() => setActiveTab('master')}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              padding: '9px 12px',
              borderRadius: '8px',
              border: 'none',
              fontWeight: 600,
              fontSize: '13px',
              cursor: 'pointer',
              transition: 'all 0.15s ease',
              backgroundColor: activeTab === 'master' ? '#059669' : 'transparent',
              color: activeTab === 'master' ? '#ffffff' : '#cbd5e1',
            }}
          >
            <Activity size={18} />
            <span>Command Center (Master)</span>
          </button>

          <button
            onClick={() => setActiveTab('spy')}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              padding: '9px 12px',
              borderRadius: '8px',
              border: 'none',
              fontWeight: 600,
              fontSize: '13px',
              cursor: 'pointer',
              transition: 'all 0.15s ease',
              backgroundColor: activeTab === 'spy' ? '#059669' : 'transparent',
              color: activeTab === 'spy' ? '#ffffff' : '#cbd5e1',
            }}
          >
            <Eye size={18} />
            <span>Register Spy (Till)</span>
          </button>

          <div className="px-2 pt-3 pb-1 text-[10px] font-bold uppercase tracking-wider text-slate-500">
            Catalog & Pricing
          </div>

          <button
            onClick={() => setActiveTab('pim')}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              padding: '9px 12px',
              borderRadius: '8px',
              border: 'none',
              fontWeight: 600,
              fontSize: '13px',
              cursor: 'pointer',
              transition: 'all 0.15s ease',
              backgroundColor: activeTab === 'pim' ? '#059669' : 'transparent',
              color: activeTab === 'pim' ? '#ffffff' : '#cbd5e1',
            }}
          >
            <Layers size={18} />
            <span>Product Catalog (PIM)</span>
          </button>

          <button
            onClick={() => setActiveTab('price_change')}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              padding: '9px 12px',
              borderRadius: '8px',
              border: 'none',
              fontWeight: 700,
              fontSize: '13px',
              cursor: 'pointer',
              transition: 'all 0.15s ease',
              backgroundColor: activeTab === 'price_change' ? '#f59e0b' : 'transparent',
              color: activeTab === 'price_change' ? '#0f172a' : '#cbd5e1',
            }}
          >
            <span style={{ fontSize: '16px' }}>⚡</span>
            <span>60-Sec Price Change</span>
          </button>

          <button
            onClick={() => setActiveTab('produce')}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              padding: '9px 12px',
              borderRadius: '8px',
              border: 'none',
              fontWeight: 600,
              fontSize: '13px',
              cursor: 'pointer',
              transition: 'all 0.15s ease',
              backgroundColor: activeTab === 'produce' ? '#059669' : 'transparent',
              color: activeTab === 'produce' ? '#ffffff' : '#cbd5e1',
            }}
          >
            <span style={{ fontSize: '16px' }}>🥦</span>
            <span>Daily Produce & Veggies</span>
          </button>

          <button
            onClick={() => setActiveTab('barcodes')}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              padding: '9px 12px',
              borderRadius: '8px',
              border: 'none',
              fontWeight: 600,
              fontSize: '13px',
              cursor: 'pointer',
              transition: 'all 0.15s ease',
              backgroundColor: activeTab === 'barcodes' ? '#059669' : 'transparent',
              color: activeTab === 'barcodes' ? '#ffffff' : '#cbd5e1',
            }}
          >
            <Printer size={18} />
            <span>Barcode Labels</span>
          </button>

          <button
            onClick={() => setActiveTab('scale_labels')}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              padding: '9px 12px',
              borderRadius: '8px',
              border: 'none',
              fontWeight: 600,
              fontSize: '13px',
              cursor: 'pointer',
              transition: 'all 0.15s ease',
              backgroundColor: activeTab === 'scale_labels' ? '#059669' : 'transparent',
              color: activeTab === 'scale_labels' ? '#ffffff' : '#cbd5e1',
            }}
          >
            <Scale size={18} />
            <span>Scale & Produce Labels</span>
          </button>

          <div className="px-2 pt-3 pb-1 text-[10px] font-bold uppercase tracking-wider text-slate-500">
            Orders & Inventory
          </div>

          <button
            onClick={() => setActiveTab('orders')}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '9px 12px',
              borderRadius: '8px',
              border: 'none',
              fontWeight: 600,
              fontSize: '13px',
              cursor: 'pointer',
              transition: 'all 0.15s ease',
              backgroundColor: activeTab === 'orders' ? '#059669' : 'transparent',
              color: activeTab === 'orders' ? '#ffffff' : '#cbd5e1',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <ShoppingCart size={18} />
              <span>Purchase Orders</span>
            </div>
            {pendingDraftsCount > 0 && (
              <span
                style={{
                  backgroundColor: '#f59e0b',
                  color: '#ffffff',
                  fontSize: '10px',
                  fontWeight: 'bold',
                  padding: '2px 7px',
                  borderRadius: '9999px',
                }}
              >
                {pendingDraftsCount}
              </span>
            )}
          </button>

          <button
            onClick={() => setActiveTab('stock')}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '9px 12px',
              borderRadius: '8px',
              border: 'none',
              fontWeight: 600,
              fontSize: '13px',
              cursor: 'pointer',
              transition: 'all 0.15s ease',
              backgroundColor: activeTab === 'stock' ? '#059669' : 'transparent',
              color: activeTab === 'stock' ? '#ffffff' : '#cbd5e1',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <Truck size={18} />
              <span>Stock & Logistics</span>
            </div>
            {pendingDraftsCount > 0 && (
              <span
                style={{
                  backgroundColor: '#f59e0b',
                  color: '#ffffff',
                  fontSize: '10px',
                  fontWeight: 'bold',
                  padding: '2px 7px',
                  borderRadius: '9999px',
                }}
              >
                {pendingDraftsCount}
              </span>
            )}
          </button>

          <button
            onClick={() => setActiveTab('whatsapp_po')}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              padding: '9px 12px',
              borderRadius: '8px',
              border: 'none',
              fontWeight: 600,
              fontSize: '13px',
              cursor: 'pointer',
              transition: 'all 0.15s ease',
              backgroundColor: activeTab === 'whatsapp_po' ? '#059669' : 'transparent',
              color: activeTab === 'whatsapp_po' ? '#ffffff' : '#cbd5e1',
            }}
          >
            <Send size={18} />
            <span>WhatsApp Distributor POs</span>
          </button>

          <div className="px-2 pt-3 pb-1 text-[10px] font-bold uppercase tracking-wider text-slate-500">
            Khata & Customers
          </div>

          <button
            onClick={() => setActiveTab('khata')}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              padding: '9px 12px',
              borderRadius: '8px',
              border: 'none',
              fontWeight: 600,
              fontSize: '13px',
              cursor: 'pointer',
              transition: 'all 0.15s ease',
              backgroundColor: activeTab === 'khata' ? '#059669' : 'transparent',
              color: activeTab === 'khata' ? '#ffffff' : '#cbd5e1',
            }}
          >
            <Users size={18} />
            <span>Khata Ledgers</span>
          </button>

          <button
            onClick={() => setActiveTab('whatsapp_analytics')}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              padding: '9px 12px',
              borderRadius: '8px',
              border: 'none',
              fontWeight: 600,
              fontSize: '13px',
              cursor: 'pointer',
              transition: 'all 0.15s ease',
              backgroundColor: activeTab === 'whatsapp_analytics' ? '#059669' : 'transparent',
              color: activeTab === 'whatsapp_analytics' ? '#ffffff' : '#cbd5e1',
            }}
          >
            <MessageSquare size={18} />
            <span>WhatsApp Analytics</span>
            <span style={{
              marginLeft: 'auto',
              fontSize: '10px',
              fontWeight: 'bold',
              padding: '2px 7px',
              borderRadius: '9999px',
              backgroundColor: activeTab === 'whatsapp_analytics' ? '#ffffff' : '#064e3b',
              color: activeTab === 'whatsapp_analytics' ? '#065f46' : '#6ee7b7'
            }}>
              Live
            </span>
          </button>

          <button
            onClick={() => setActiveTab('nfc')}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              padding: '9px 12px',
              borderRadius: '8px',
              border: 'none',
              fontWeight: 600,
              fontSize: '13px',
              cursor: 'pointer',
              transition: 'all 0.15s ease',
              backgroundColor: activeTab === 'nfc' ? '#059669' : 'transparent',
              color: activeTab === 'nfc' ? '#ffffff' : '#cbd5e1',
            }}
          >
            <CreditCard size={18} />
            <span>NFC Card Manager</span>
            <span style={{
              marginLeft: 'auto',
              fontSize: '10px',
              fontWeight: 'bold',
              padding: '2px 7px',
              borderRadius: '9999px',
              backgroundColor: activeTab === 'nfc' ? '#ffffff' : '#064e3b',
              color: activeTab === 'nfc' ? '#065f46' : '#6ee7b7'
            }}>
              Relay
            </span>
          </button>

          <div className="px-2 pt-3 pb-1 text-[10px] font-bold uppercase tracking-wider text-slate-500">
            Finance & Audits
          </div>

          <button
            onClick={() => setActiveTab('pnl')}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              padding: '9px 12px',
              borderRadius: '8px',
              border: 'none',
              fontWeight: 600,
              fontSize: '13px',
              cursor: 'pointer',
              transition: 'all 0.15s ease',
              backgroundColor: activeTab === 'pnl' ? '#059669' : 'transparent',
              color: activeTab === 'pnl' ? '#ffffff' : '#cbd5e1',
            }}
          >
            <TrendingUp size={18} />
            <span>Profit & Loss (P&L)</span>
          </button>

          <button
            onClick={() => setActiveTab('vat')}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              padding: '9px 12px',
              borderRadius: '8px',
              border: 'none',
              fontWeight: 600,
              fontSize: '13px',
              cursor: 'pointer',
              transition: 'all 0.15s ease',
              backgroundColor: activeTab === 'vat' ? '#059669' : 'transparent',
              color: activeTab === 'vat' ? '#ffffff' : '#cbd5e1',
            }}
          >
            <Receipt size={18} />
            <span>Bahrain NBR VAT Return</span>
          </button>

          <button
            onClick={() => setActiveTab('shifts')}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              padding: '9px 12px',
              borderRadius: '8px',
              border: 'none',
              fontWeight: 600,
              fontSize: '13px',
              cursor: 'pointer',
              transition: 'all 0.15s ease',
              backgroundColor: activeTab === 'shifts' ? '#059669' : 'transparent',
              color: activeTab === 'shifts' ? '#ffffff' : '#cbd5e1',
            }}
          >
            <Clock size={18} />
            <span>Shift & Cashier Audits</span>
          </button>

          <button
            onClick={() => setActiveTab('benefitpay')}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              padding: '9px 12px',
              borderRadius: '8px',
              border: 'none',
              fontWeight: 600,
              fontSize: '13px',
              cursor: 'pointer',
              transition: 'all 0.15s ease',
              backgroundColor: activeTab === 'benefitpay' ? '#dc2626' : 'transparent',
              color: activeTab === 'benefitpay' ? '#ffffff' : '#cbd5e1',
            }}
          >
            <CreditCard size={18} />
            <span>BenefitPay Account</span>
            <span
              style={{
                marginLeft: 'auto',
                fontSize: '10px',
                fontWeight: 'bold',
                padding: '2px 7px',
                borderRadius: '9999px',
                backgroundColor: activeTab === 'benefitpay' ? '#ffffff' : '#450a0a',
                color: activeTab === 'benefitpay' ? '#dc2626' : '#fca5a5',
              }}
            >
              Fawri+ ⚡
            </span>
          </button>

          <div className="px-2 pt-3 pb-1 text-[10px] font-bold uppercase tracking-wider text-slate-500">
            System Diagnostics
          </div>

          <button
            onClick={() => setActiveTab('health')}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              padding: '9px 12px',
              borderRadius: '8px',
              border: 'none',
              fontWeight: 600,
              fontSize: '13px',
              cursor: 'pointer',
              transition: 'all 0.15s ease',
              backgroundColor: activeTab === 'health' ? '#0284c7' : 'transparent',
              color: activeTab === 'health' ? '#ffffff' : '#cbd5e1',
            }}
          >
            <Activity size={18} />
            <span>System Health & Sentinel</span>
            <span
              style={{
                marginLeft: 'auto',
                fontSize: '10px',
                fontWeight: 'bold',
                padding: '2px 7px',
                borderRadius: '9999px',
                backgroundColor: activeTab === 'health' ? '#ffffff' : '#0c4a6e',
                color: activeTab === 'health' ? '#0284c7' : '#38bdf8',
              }}
            >
              LIVE
            </span>
          </button>

          <button
            onClick={() => setActiveTab('health_analytics')}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '10px',
              padding: '9px 12px',
              borderRadius: '8px',
              border: 'none',
              fontWeight: 700,
              fontSize: '13px',
              cursor: 'pointer',
              transition: 'all 0.15s ease',
              backgroundColor: activeTab === 'health_analytics' ? '#4f46e5' : 'transparent',
              color: activeTab === 'health_analytics' ? '#ffffff' : '#cbd5e1',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <TrendingUp size={18} />
              <span>Downtime & Health Graphs</span>
            </div>
            <span
              style={{
                fontSize: '10px',
                fontWeight: 'bold',
                padding: '2px 7px',
                borderRadius: '9999px',
                backgroundColor: activeTab === 'health_analytics' ? '#ffffff' : '#312e81',
                color: activeTab === 'health_analytics' ? '#4f46e5' : '#a5b4fc',
              }}
            >
              24H LIVE
            </span>
          </button>
        </nav>

        {/* Back to POS Navigation */}
        {onBackToPos && (
          <div style={{ padding: '12px 14px', borderTop: '1px solid #1e293b', flexShrink: 0, backgroundColor: '#090d16' }}>
            <button
              onClick={onBackToPos}
              style={{
                width: '100%',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px',
                padding: '10px 14px',
                borderRadius: '8px',
                backgroundColor: '#1e293b',
                color: '#e2e8f0',
                border: '1px solid #334155',
                fontWeight: 'bold',
                fontSize: '12px',
                cursor: 'pointer',
              }}
            >
              <ArrowLeft size={15} />
              <span>Back to Register</span>
            </button>
          </div>
        )}
      </div>

      {/* Main Content Area with ml-[288px] and max-w-7xl containment */}
      <main className={`ml-[288px] flex-1 h-screen overflow-y-auto bg-slate-50 ${activeTab === 'barcodes' || activeTab === 'pim' || activeTab === 'produce' || activeTab === 'price_change' ? 'p-0' : 'p-6 lg:p-8'}`}>
        <div className={activeTab === 'barcodes' || activeTab === 'pim' || activeTab === 'produce' || activeTab === 'price_change' ? 'w-full h-full' : 'max-w-7xl mx-auto w-full'}>
          {/* Sleek Toast when an NFC Card is tapped on Sunmi while on another tab */}
          {activeTab !== 'nfc' && (activeNfcCustomer || unknownNfcTag) && (
            <div className="mb-5 px-5 py-3.5 bg-slate-900 border-2 border-emerald-500 rounded-2xl shadow-xl flex items-center justify-between gap-4 text-white animate-in slide-in-from-top-3">
              <div className="flex items-center gap-3">
                <span className="w-2.5 h-2.5 rounded-full bg-emerald-400 animate-pulse shrink-0" />
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-bold">
                    {activeNfcCustomer
                      ? `⚡ Sunmi Tap: ${activeNfcCustomer.name} (Debt: ${(Number(activeNfcCustomer.balance || activeNfcCustomer.outstanding_balance || 0)).toFixed(3)} BHD)`
                      : `⚠️ Unregistered Card Tapped on Sunmi: ${unknownNfcTag}`
                    }
                  </span>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  onClick={() => {
                    setActiveTab('nfc');
                    setActiveNfcCustomer(null);
                    setUnknownNfcTag(null);
                  }}
                  className="px-4 py-1.5 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-black text-xs rounded-xl shadow transition flex items-center gap-1.5 cursor-pointer"
                >
                  <CreditCard size={14} />
                  <span>Open in NFC Manager</span>
                </button>
                <button
                  onClick={() => {
                    setActiveNfcCustomer(null);
                    setUnknownNfcTag(null);
                  }}
                  className="p-1.5 hover:bg-slate-800 text-slate-400 hover:text-white rounded-lg transition cursor-pointer"
                >
                  <X size={15} />
                </button>
              </div>
            </div>
          )}

          {activeTab === 'overview' && <FinancialOverview apiBase={apiBase} />}
          <DashboardErrorBoundary fallbackTitle="Dashboard Module Error">
            <Suspense fallback={<div className="flex items-center justify-center h-64 text-slate-500 font-bold text-sm">Loading...</div>}>
              {activeTab === 'master' && <MasterReport apiBase={apiBase} />}
              {activeTab === 'pim' && <ProductManagement apiBase={apiBase} />}
              {activeTab === 'produce' && <ProducePriceCommander apiBase={apiBase} initialMode="catalog" />}
              {activeTab === 'price_change' && <ProducePriceCommander apiBase={apiBase} initialMode="60s" />}
              {activeTab === 'pnl' && <FinancialDashboard apiBase={apiBase} />}
              {activeTab === 'khata' && (
                <KhataLedger
                  apiBase={apiBase}
                  initialCustomer={selectedKhataCustomer}
                  onOpenWhatsAppAnalytics={() => {
                    setOpenBatchOnboardOnLoad(true);
                    setActiveTab('whatsapp_analytics');
                    // Reset flag after a tick so the effect only fires once
                    setTimeout(() => setOpenBatchOnboardOnLoad(false), 500);
                  }}
                />
              )}
              {activeTab === 'whatsapp_analytics' && (
                <WhatsAppAnalytics apiBase={apiBase} autoOpenBatchModal={openBatchOnboardOnLoad} />
              )}
              {activeTab === 'nfc' && (
                <NfcManager
                  apiBase={apiBase}
                  onNavigateToKhata={() => {
                    setSelectedKhataCustomer(null);
                    setActiveTab('khata');
                  }}
                  onOpenCustomerStatement={(cust) => {
                    setSelectedKhataCustomer(cust);
                    setActiveTab('khata');
                  }}
                />
              )}
              {activeTab === 'orders' && <PendingOrders apiBase={apiBase} onOrdersUpdated={fetchDraftsCount} />}
              {activeTab === 'stock' && <StockManagement apiBase={apiBase} />}
              {activeTab === 'barcodes' && <BarcodeGenerator apiBase={apiBase} />}
              {activeTab === 'spy' && (
                <RegisterSpyWidget
                  apiBase={apiBase}
                  onDrawerKick={remoteDrawerKick}
                  onClearCart={remoteClearCart}
                  onLockRegister={remoteLockRegister}
                />
              )}
              {activeTab === 'vat' && <FinancialsVatReturn apiBase={apiBase} />}
              {activeTab === 'whatsapp_po' && <ProcurementLogistics apiBase={apiBase} />}
              {activeTab === 'scale_labels' && <ScaleLabelStudio />}
              {activeTab === 'shifts' && <EmployeeShiftReconciliation apiBase={apiBase} />}
              {activeTab === 'benefitpay' && <BenefitPaySettingsPanel apiBase={apiBase} />}
              {activeTab === 'store_analytics' && <StoreAnalyticsHub apiBase={apiBase} />}
              {activeTab === 'resilience' && <ResilienceChaosHarbor apiBase={apiBase} />}
              {activeTab === 'health' && <SystemHealthPanel apiBase={apiBase} />}
              {activeTab === 'health_analytics' && <HealthAnalyticsView apiBase={apiBase} />}
            </Suspense>
          </DashboardErrorBoundary>
        </div>
      </main>
    </div>
  );
}

// --- SUB-COMPONENTS ---

function FinancialOverview({ apiBase }: { apiBase: string }) {
  const [period, setPeriod] = useState<'day' | 'month' | 'year'>('day');
  const [metrics, setMetrics] = useState({
    revenue: '0.000',
    cogs: '0.000',
    netProfit: '0.000',
    profitMargin: '0%',
  });
  const [chartData, setChartData] = useState<any[]>([
    { name: 'Week 1', profit: 120.500 },
    { name: 'Week 2', profit: 210.250 },
    { name: 'Week 3', profit: 180.000 },
    { name: 'Week 4', profit: 240.750 },
  ]);

  const [sales, setSales] = useState<any[]>([]);
  const [loadingSales, setLoadingSales] = useState(false);
  const [fleetTerminals, setFleetTerminals] = useState<any[]>([]);
  const [desktopPosDetected, setDesktopPosDetected] = useState(false);
  const [sunmiDetected, setSunmiDetected] = useState(false);

  const chartContainerRef = useRef<HTMLDivElement>(null);
  const [chartWidth, setChartWidth] = useState(860);
  const [loading, setLoading] = useState(true);

  const fetchSales = useCallback(async () => {
    setLoadingSales(true);
    try {
      const salesList = await fetchSalesReport(apiBase);
      setSales(salesList);
    } catch (err) {
      console.warn('Sales report fetch notice:', err);
    } finally {
      setLoadingSales(false);
    }
  }, [apiBase]);

  const fetchFleetStatus = useCallback(async () => {
    try {
      const res = await fetch(`${apiBase}/api/health/deep`, {
        signal: AbortSignal.timeout(3000)
      });
      if (res.ok) {
        const data = await res.json();
        const terms = data?.components?.webSocket?.terminals || [];
        setFleetTerminals(terms);
        const hasDesktop = terms.some((t: any) => t.terminalId === 'T3' || t.ip === '127.0.0.1' || String(t.name || '').toLowerCase().includes('register'));
        const hasSunmi = terms.some((t: any) => t.terminalId === 'REG-01-COUNTER' || t.terminalId === 'T1' || String(t.ip || '').startsWith('192.168.'));
        setDesktopPosDetected(hasDesktop);
        setSunmiDetected(hasSunmi);
      }
    } catch (e) {
      console.warn('Fleet status fetch notice:', e);
    }
  }, [apiBase]);

  const loadFinancials = useCallback(async () => {
    try {
      const data = await fetchFinancialMetrics(apiBase, period);
      if (data) {
        if (data.metrics) {
          setMetrics(data.metrics);
        } else if (data.financials) {
          const rev = Number(data.financials.grossRevenue || 0);
          const cogs = Number(data.financials.cogs || (rev * 0.78));
          const profit = Number(data.financials.netProfit || (rev - cogs));
          setMetrics({
            revenue: rev.toFixed(3),
            cogs: cogs.toFixed(3),
            netProfit: profit.toFixed(3),
            profitMargin: rev > 0 ? `${((profit / rev) * 100).toFixed(1)}%` : '0%'
          });
        }
        if (Array.isArray(data.chartData) && data.chartData.length > 0) {
          setChartData(data.chartData);
        }
      }
    } catch (err) {
      console.warn('Financials report notice:', err);
    } finally {
      setLoading(false);
    }
  }, [apiBase, period]);

  useEffect(() => {
    fetchSales();
    fetchFleetStatus();
    const interval = setInterval(() => {
      fetchSales();
      fetchFleetStatus();
    }, 20000);

    const host = typeof window !== 'undefined' && window.location.hostname ? window.location.hostname : 'localhost';
    let ws: WebSocket | null = null;
    try {
      ws = new WebSocket(`ws://${host}:3000/ws`);
      ws.onmessage = (e) => {
        try {
          const d = JSON.parse(e.data);
          const refreshEvents = [
            'SALE_COMPLETED',
            'PAYMENT_RECEIVED',
            'KHATA_SETTLED',
            'KHATA_PAYMENT',
            'REFUND_COMPLETED',
            'SHIFT_CLOSED',
            'TERMINAL_HEARTBEAT',
            'SYNC_COMPLETED'
          ];
          if (refreshEvents.includes(d.type)) {
            fetchSales();
            loadFinancials();
            fetchFleetStatus();
          }
        } catch { }
      };
    } catch { }

    return () => {
      clearInterval(interval);
      ws?.close();
    };
  }, [apiBase, fetchSales, fetchFleetStatus, loadFinancials]);

  useEffect(() => {
    const measure = () => {
      if (chartContainerRef.current && chartContainerRef.current.clientWidth > 0) {
        setChartWidth(chartContainerRef.current.clientWidth);
      }
    };
    measure();
    const t = setTimeout(measure, 150);
    window.addEventListener('resize', measure);
    return () => {
      clearTimeout(t);
      window.removeEventListener('resize', measure);
    };
  }, []);

  useEffect(() => {
    setLoading(true);
    loadFinancials();
    const interval = setInterval(loadFinancials, 30000);
    return () => clearInterval(interval);
  }, [loadFinancials]);

  return (
    <div style={{ maxWidth: '1200px', margin: '0 auto' }}>
      {/* Top Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '28px' }}>
        <div>
          <h1 style={{ fontSize: '28px', fontWeight: 'bold', color: '#0f172a', margin: 0 }}>
            Financial Reports
          </h1>
          <p style={{ fontSize: '14px', color: '#64748b', margin: '4px 0 0 0' }}>
            Live revenue, COGS, and profit margin analytics
          </p>
        </div>

        {/* Period Selector Tabs */}
        <div
          style={{
            display: 'flex',
            backgroundColor: '#ffffff',
            borderRadius: '10px',
            border: '1px solid #e2e8f0',
            padding: '4px',
            boxShadow: '0 1px 3px rgba(0,0,0,0.05)',
            gap: '4px',
          }}
        >
          {(['day', 'month', 'year'] as const).map((p) => {
            const isActive = period === p;
            return (
              <button
                key={p}
                onClick={() => setPeriod(p)}
                style={{
                  padding: '8px 18px',
                  borderRadius: '8px',
                  fontWeight: isActive ? 'bold' : '500',
                  fontSize: '13px',
                  textTransform: 'capitalize',
                  border: 'none',
                  cursor: 'pointer',
                  backgroundColor: isActive ? '#ecfdf5' : 'transparent',
                  color: isActive ? '#065f46' : '#64748b',
                  transition: 'all 0.15s ease',
                }}
              >
                {p === 'day' ? 'Today' : `This ${p}`}
              </button>
            );
          })}
        </div>
      </div>

      {/* Hardware Fleet & Active POS Terminal Bar */}
      <div className="mb-6 bg-slate-900 text-white rounded-2xl p-4 shadow-sm border border-slate-800">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-xl bg-slate-800 text-emerald-400 border border-slate-700">
              <Activity size={20} className="animate-pulse" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h4 className="text-sm font-black tracking-wide uppercase text-white">
                  Active POS Fleet Detection
                </h4>
                <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                  REAL-TIME SYNC
                </span>
              </div>
              <p className="text-xs text-slate-400 mt-0.5">
                Automatically discovering local desktop register & handheld Sunmi counter via live WebSocket
              </p>
            </div>
          </div>

          {/* Connected Terminals Badges */}
          <div className="flex flex-wrap items-center gap-2.5">
            {/* T3 Desktop POS Badge */}
            <div className={`flex items-center gap-2 px-3.5 py-2 rounded-xl border text-xs font-bold transition ${desktopPosDetected || fleetTerminals.some(t => t.terminalId === 'T3')
                ? 'bg-amber-950/40 border-amber-500/40 text-amber-200'
                : 'bg-slate-800/80 border-slate-700 text-slate-400'
              }`}>
              <Laptop size={16} className={desktopPosDetected || fleetTerminals.some(t => t.terminalId === 'T3') ? 'text-amber-400' : 'text-slate-500'} />
              <div>
                <div className="flex items-center gap-1.5 leading-none">
                  <span>T3 Desktop POS</span>
                  <span className={`w-2 h-2 rounded-full ${desktopPosDetected || fleetTerminals.some(t => t.terminalId === 'T3')
                      ? 'bg-amber-400 animate-ping'
                      : 'bg-slate-600'
                    }`}></span>
                </div>
                <span className="text-[10px] opacity-75 font-mono">127.0.0.1 • Counter Checkout</span>
              </div>
              <span className={`ml-1 text-[10px] px-2 py-0.5 rounded font-black ${desktopPosDetected || fleetTerminals.some(t => t.terminalId === 'T3')
                  ? 'bg-amber-500/30 text-amber-300'
                  : 'bg-slate-700 text-slate-400'
                }`}>
                {desktopPosDetected || fleetTerminals.some(t => t.terminalId === 'T3') ? 'ONLINE' : 'DETECTING'}
              </span>
            </div>

            {/* T1 Sunmi Terminal Badge */}
            <div className={`flex items-center gap-2 px-3.5 py-2 rounded-xl border text-xs font-bold transition ${sunmiDetected || fleetTerminals.some(t => t.terminalId === 'REG-01-COUNTER' || t.terminalId === 'T1')
                ? 'bg-indigo-950/40 border-indigo-500/40 text-indigo-200'
                : 'bg-slate-800/80 border-slate-700 text-slate-400'
              }`}>
              <Smartphone size={16} className={sunmiDetected || fleetTerminals.some(t => t.terminalId === 'REG-01-COUNTER' || t.terminalId === 'T1') ? 'text-indigo-400' : 'text-slate-500'} />
              <div>
                <div className="flex items-center gap-1.5 leading-none">
                  <span>T1 Sunmi V2 Pro</span>
                  <span className={`w-2 h-2 rounded-full ${sunmiDetected || fleetTerminals.some(t => t.terminalId === 'REG-01-COUNTER' || t.terminalId === 'T1')
                      ? 'bg-indigo-400 animate-ping'
                      : 'bg-slate-600'
                    }`}></span>
                </div>
                <span className="text-[10px] opacity-75 font-mono">192.168.8.12 • Express Lane</span>
              </div>
              <span className={`ml-1 text-[10px] px-2 py-0.5 rounded font-black ${sunmiDetected || fleetTerminals.some(t => t.terminalId === 'REG-01-COUNTER' || t.terminalId === 'T1')
                  ? 'bg-indigo-500/30 text-indigo-300'
                  : 'bg-slate-700 text-slate-400'
                }`}>
                {sunmiDetected || fleetTerminals.some(t => t.terminalId === 'REG-01-COUNTER' || t.terminalId === 'T1') ? 'ONLINE' : 'STANDBY'}
              </span>
            </div>

            <button
              onClick={() => { fetchFleetStatus(); fetchSales(); loadFinancials(); }}
              className="p-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white border border-slate-700 transition cursor-pointer"
              title="Refresh Fleet Status"
            >
              <RefreshCw size={14} className={loadingSales ? 'animate-spin' : ''} />
            </button>
          </div>
        </div>
      </div>

      {/* KPI Cards Grid - F-Pattern: Most critical metric (Net Profit) at top-left */}
      {loading ? (
        <KpiCardSkeleton count={4} />
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5 mb-8">
          <KpiCard
            title="Net Profit"
            value={`BD ${metrics.netProfit}`}
            icon={<TrendingUp size={24} className="text-emerald-600" />}
            iconBg="#ecfdf5"
            highlight="emerald"
          />
          <KpiCard
            title="Total Revenue"
            value={`BD ${metrics.revenue}`}
            icon={<TrendingUp size={24} className="text-blue-600" />}
            iconBg="#eff6ff"
          />
          <KpiCard
            title="COGS (Cost of Goods)"
            value={`BD ${metrics.cogs}`}
            icon={<Package size={24} className="text-amber-600" />}
            iconBg="#fffbeb"
          />
          <KpiCard
            title="Profit Margin"
            value={metrics.profitMargin}
            icon={<LayoutDashboard size={24} className="text-purple-600" />}
            iconBg="#f5f3ff"
          />
        </div>
      )}

      {/* Recharts Profit Trend Container */}
      <div
        style={{
          backgroundColor: '#ffffff',
          padding: '24px',
          borderRadius: '16px',
          border: '1px solid #e2e8f0',
          boxShadow: '0 2px 6px rgba(0,0,0,0.04)',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '20px' }}>
          <h3 style={{ fontSize: '17px', fontWeight: 'bold', color: '#1e293b', margin: 0 }}>
            Profit Trend
          </h3>
          <span style={{ fontSize: '12px', fontWeight: 600, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
            {period === 'day' ? 'Hourly Performance' : period === 'month' ? 'Weekly Performance' : 'Monthly Performance'}
          </span>
        </div>

        <div ref={chartContainerRef} style={{ width: '100%', height: '320px' }}>
          <BarChart width={chartWidth} height={320} data={chartData} margin={{ top: 10, right: 20, left: 0, bottom: 0 }}>
            <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#f1f5f9" />
            <XAxis dataKey="name" axisLine={false} tickLine={false} stroke="#64748b" fontSize={12} />
            <YAxis
              axisLine={false}
              tickLine={false}
              stroke="#64748b"
              fontSize={12}
              tickFormatter={(val) => `BD ${val}`}
            />
            <Tooltip
              cursor={{ fill: '#f8fafc' }}
              formatter={(value: any) => [`BD ${Number(value).toFixed(3)}`, 'Net Profit']}
              contentStyle={{ borderRadius: '8px', border: '1px solid #e2e8f0', boxShadow: '0 4px 6px rgba(0,0,0,0.05)' }}
            />
            <Bar dataKey="profit" fill="#10B981" radius={[6, 6, 0, 0]} maxBarSize={60} />
          </BarChart>
        </div>
      </div>

      {/* Live Sales Activity Table (From Cloudflare Edge API /api/reports/sales) */}
      <div className="mt-8 bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
        <div className="p-5 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2.5">
              <h3 className="font-bold text-slate-900 text-base">Recent Register Sales</h3>
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
                MULTI-LANE LIVE
              </span>
            </div>
            <p className="text-xs text-slate-500 mt-0.5">
              Live transactions synchronized across Desktop POS (T3), Sunmi Express Counter (T1) & Mobile Khata (T2)
            </p>
          </div>
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold bg-amber-50 text-amber-800 border border-amber-200">
              <Laptop size={12} className="text-amber-700" />
              <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse"></span>
              T3 Desktop POS
            </span>
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold bg-indigo-50 text-indigo-700 border border-indigo-100">
              <Smartphone size={12} className="text-indigo-600" />
              <span className="w-1.5 h-1.5 rounded-full bg-indigo-500"></span>
              T1 Express (Sunmi)
            </span>
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold bg-cyan-50 text-cyan-700 border border-cyan-100">
              <span className="w-1.5 h-1.5 rounded-full bg-cyan-500 animate-pulse"></span>
              T2 Khata (F100)
            </span>
            <button
              onClick={() => { fetchSales(); loadFinancials(); fetchFleetStatus(); }}
              disabled={loadingSales}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-xl transition cursor-pointer"
            >
              <RefreshCw size={14} className={loadingSales ? 'animate-spin' : ''} />
              <span>Refresh</span>
            </button>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-sm">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 text-xs uppercase tracking-wider text-slate-500 font-bold">
                <th className="py-3 px-4">Invoice #</th>
                <th className="py-3 px-4">Register</th>
                <th className="py-3 px-4">Customer</th>
                <th className="py-3 px-4">Payment Method</th>
                <th className="py-3 px-4 text-right">Total Amount</th>
                <th className="py-3 px-4 text-center">Status</th>
                <th className="py-3 px-4 text-right">Date / Time</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loadingSales && sales.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-slate-400 font-medium">Loading sales from server...</td>
                </tr>
              ) : sales.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-slate-400 font-medium">No sales recorded yet.</td>
                </tr>
              ) : (
                sales.slice(0, 30).map((sale) => {
                  const invStr = String(sale.invoice_number || sale.invoiceNo || sale.id || '').toUpperCase();
                  const termId = String(sale.terminalId || '').toUpperCase();
                  const isDesktop = termId === 'T3' || termId === 'DESKTOP' || termId === 'LOCAL' || invStr.includes('INV-T3') || invStr.startsWith('INV-82');
                  const isT2 = termId === 'T2' || invStr.includes('T2') || invStr.includes('INV-OFF');

                  return (
                    <tr key={sale.id || sale.invoice_number || sale.invoiceNo} className="hover:bg-slate-50/80 transition">
                      <td className="py-3 px-4 font-mono font-bold text-slate-900">
                        #{sale.invoice_number || sale.invoiceNo || sale.id}
                      </td>
                      <td className="py-3 px-4">
                        {isDesktop ? (
                          <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-bold bg-amber-50 text-amber-800 border border-amber-200 shadow-xs">
                            <Laptop size={12} className="text-amber-700" />
                            <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse"></span>
                            T3 DESKTOP POS
                          </span>
                        ) : isT2 ? (
                          <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-bold bg-cyan-50 text-cyan-800 border border-cyan-200">
                            <span className="w-1.5 h-1.5 rounded-full bg-cyan-600 animate-pulse"></span>
                            T2 KHATA (F100)
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-bold bg-indigo-50 text-indigo-800 border border-indigo-200">
                            <Smartphone size={12} className="text-indigo-600" />
                            <span className="w-1.5 h-1.5 rounded-full bg-indigo-600"></span>
                            T1 EXPRESS (Sunmi)
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-4 font-medium text-slate-700">
                        {sale.customerName || sale.customer_name || 'Walk-in Cash Customer'}
                      </td>
                      <td className="py-3 px-4">
                        <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-semibold ${(sale.payment_type || sale.paymentType) === 'MESS_KHATA'
                            ? 'bg-purple-100 text-purple-800 border border-purple-200'
                            : (sale.payment_type || sale.paymentType) === 'CREDIT'
                              ? 'bg-amber-100 text-amber-800 border border-amber-200'
                              : (sale.payment_type || sale.paymentType) === 'CARD'
                                ? 'bg-blue-100 text-blue-800 border border-blue-200'
                                : 'bg-emerald-100 text-emerald-800 border border-emerald-200'
                          }`}>
                          {sale.payment_type || sale.paymentType || 'CASH'}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-right font-mono font-black text-slate-900">
                        BD {Number(sale.total || sale.grandTotal || sale.totalAmount || 0).toFixed(3)}
                      </td>
                      <td className="py-3 px-4 text-center">
                        <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-bold bg-emerald-100 text-emerald-800">
                          {sale.status || 'COMPLETED'}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-right text-xs text-slate-500 font-mono">
                        {sale.created_at || sale.createdAt ? new Date(sale.created_at || sale.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : 'Just now'}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

function KhataLedger({
  apiBase = getApiBaseUrl(),
  initialCustomer = null,
  onOpenWhatsAppAnalytics
}: {
  apiBase?: string;
  initialCustomer?: any | null;
  onOpenWhatsAppAnalytics?: () => void;
}) {
  const { sendStatementPrintRequest } = useLaptopBridge();
  const [khataViewMode, setKhataViewMode] = useState<'JOURNAL' | 'PARTIES'>('JOURNAL');
  const [customers, setCustomers] = useState<any[]>([]);
  const [agingReport, setAgingReport] = useState<any | null>(null);
  const [agingFilter, setAgingFilter] = useState<'ALL' | 'CURRENT' | 'WARNING' | 'DELINQUENT'>('ALL');
  const [loadingCustomers, setLoadingCustomers] = useState(true);
  const [search, setSearch] = useState('');
  const [sortParam, setSortParam] = useState<'highest' | 'lowest' | 'alpha' | 'stale' | 'overlimit'>('highest');
  const [onlyDebtors, setOnlyDebtors] = useState(false);
  const [onlyMess, setOnlyMess] = useState(false);
  const [statementCustomer, setStatementCustomer] = useState<any | null>(initialCustomer);
  const [statementSales, setStatementSales] = useState<any[]>([]);
  const [statementMessGroup, setStatementMessGroup] = useState<any | null>(null);
  const [statementTab, setStatementTab] = useState<'PERSONAL' | 'MESS'>('PERSONAL');
  const [selectedMessMemberFilter, setSelectedMessMemberFilter] = useState<string | null>(null);
  const [loadingStatement, setLoadingStatement] = useState(false);
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [remotePrintNotification, setRemotePrintNotification] = useState<string | null>(null);
  const [thermalSlipCustomer, setThermalSlipCustomer] = useState<any | null>(null);
  const [thermalSlipEntries, setThermalSlipEntries] = useState<any[]>([]);
  const [thermalSlipIsMess, setThermalSlipIsMess] = useState<boolean>(false);
  const [thermalSlipMessGroup, setThermalSlipMessGroup] = useState<any | null>(null);

  // New Khata Customer Modal State (Supports Previous Book Balance)
  const [showAddCustomerModal, setShowAddCustomerModal] = useState(false);
  const [isCreatingCustomer, setIsCreatingCustomer] = useState(false);
  const [newCustForm, setNewCustForm] = useState({
    name: '',
    phone: '',
    cpr: '',
    cardUid: '',
    creditLimit: '30.000',
    previousBalance: '',
    description: ''
  });

  const handleCreateCustomer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newCustForm.name.trim()) return;
    setIsCreatingCustomer(true);
    try {
      const prevBal = parseFloat(newCustForm.previousBalance);
      const limit = parseFloat(newCustForm.creditLimit);
      const targetBase = (apiBase && !apiBase.includes('askar-khata-pwa.vercel.app')) ? apiBase : getApiBaseUrl();
      const res = await fetch(`${targetBase}/api/customers`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-manager-pin': getAdminPin(),
          'x-pos-client': 'dashboard'
        },
        body: JSON.stringify({
          name: newCustForm.name.trim(),
          phone: newCustForm.phone.trim() || undefined,
          cpr: newCustForm.cpr.trim() || undefined,
          cardUid: newCustForm.cardUid.trim() || undefined,
          creditLimit: !isNaN(limit) && limit > 0 ? limit : 30.0,
          previousBalance: !isNaN(prevBal) && prevBal > 0 ? prevBal : 0,
          description: newCustForm.description.trim() || undefined
        })
      });
      const data = await res.json();
      if (res.ok && (data.success || data.customer)) {
        setWriteOffToast({
          type: 'success',
          message: `✅ Khata customer "${newCustForm.name}" registered successfully${prevBal > 0 ? ` with opening balance BD ${prevBal.toFixed(3)}` : ''}!`
        });
        setTimeout(() => setWriteOffToast(null), 5000);
        setShowAddCustomerModal(false);
        setNewCustForm({
          name: '',
          phone: '',
          cpr: '',
          cardUid: '',
          creditLimit: '30.000',
          previousBalance: '',
          description: ''
        });
        await loadCustomers();
      } else {
        alert(data.error || 'Failed to create customer');
      }
    } catch (err: any) {
      alert(err.message || 'Error creating customer');
    } finally {
      setIsCreatingCustomer(false);
    }
  };

  const print58mmLocalSlip = (customer: any, entries: any[], isMess: boolean = false, messGroup: any = null) => {
    if (!customer) return;
    const sanitizedMessGroup = (isMess && messGroup) ? {
      ...messGroup,
      equalSplitShare: messGroup.equalSplitShare || (messGroup.totalBalance / Math.max(1, messGroup.members?.length || 1)),
      members: (messGroup.members || []).map((m: any) => ({
        ...m,
        equalSplitShare: m.equalSplitShare || messGroup.equalSplitShare || (messGroup.totalBalance / Math.max(1, messGroup.members?.length || 1))
      }))
    } : null;
    setThermalSlipCustomer(customer);
    setThermalSlipEntries(entries);
    setThermalSlipIsMess(isMess);
    setThermalSlipMessGroup(sanitizedMessGroup);
    setTimeout(() => {
      window.print();
    }, 150);
  };

  const print58mmRemoteSunmi = (customer: any, entries: any[], isMess: boolean = false, messGroup: any = null) => {
    if (!customer) return;
    const sanitizedMessGroup = (isMess && messGroup) ? {
      ...messGroup,
      equalSplitShare: messGroup.equalSplitShare || (messGroup.totalBalance / Math.max(1, messGroup.members?.length || 1)),
      members: (messGroup.members || []).map((m: any) => ({
        ...m,
        equalSplitShare: m.equalSplitShare || messGroup.equalSplitShare || (messGroup.totalBalance / Math.max(1, messGroup.members?.length || 1))
      }))
    } : undefined;

    const formattedStatement = entries.map((s: any) => ({
      id: s.id,
      amount: Number(s.amount ?? s.total ?? 0),
      type: s.type || s.paymentType || 'CHARGE',
      reference: s.reference || s.invoiceNo || 'Store Purchase',
      shopperName: s.shopperName || s.memberName,
      formattedDate: s.formattedDate || new Date(s.created_at || s.timestamp || s.createdAt || Date.now()).toLocaleDateString(),
      formattedTime: s.formattedTime || new Date(s.created_at || s.timestamp || s.createdAt || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      runningBalance: Number(s.running_balance ?? s.runningBalance ?? s.total ?? 0)
    }));

    const payload = {
      shopName: isMess && messGroup ? `ASKAR - MESS: ${messGroup.group_name}` : "ASKAR SUPERMARKET",
      customerName: isMess && messGroup ? messGroup.group_name : customer.name,
      customerPhone: customer.phone,
      customerCpr: customer.cpr,
      statement: formattedStatement,
      currentBalance: isMess && messGroup ? Number(messGroup.totalBalance || 0) : Number(customer.currentBalance || customer.balance || 0),
      isMessStatement: isMess,
      messGroup: sanitizedMessGroup
    };

    const sent = sendStatementPrintRequest(payload);
    if (sent) {
      setRemotePrintNotification(`🖨️ Statement beamed to Sunmi POS built-in 58mm printer for ${payload.customerName}!`);
      setTimeout(() => setRemotePrintNotification(null), 4500);
    } else {
      alert("Sunmi POS bridge not connected. Ensure Sunmi POS is powered on and connected to the network, or use Local 58mm Print.");
    }
  };

  // Client-side date range & member filtering for dispute resolution & targeted monthly thermal printing
  const filteredStatement = useMemo(() => {
    let source = statementSales;
    if (statementTab === 'MESS' && statementMessGroup?.messLedger) {
      source = statementMessGroup.messLedger;
      if (selectedMessMemberFilter) {
        source = source.filter((tx: any) => tx.customerId === selectedMessMemberFilter);
      }
    }
    if (!source || !Array.isArray(source)) return [];

    return source.filter((tx: any) => {
      if (!startDate && !endDate) return true;

      const dateStr = tx.created_at || tx.timestamp || tx.createdAt;
      const txDate = new Date(dateStr);
      const start = startDate ? new Date(startDate) : new Date('2000-01-01');
      const end = endDate ? new Date(endDate) : new Date('2100-01-01');

      if (endDate) end.setHours(23, 59, 59, 999);

      return txDate >= start && txDate <= end;
    });
  }, [statementSales, startDate, endDate, statementTab, statementMessGroup, selectedMessMemberFilter]);

  // Customer Settle Modal State (Receive Payment)
  const [settleCustomer, setSettleCustomer] = useState<any | null>(null);
  const [settleAmount, setSettleAmount] = useState('');
  const [settleMethod, setSettleMethod] = useState<'CASH' | 'BENEFIT_PAY'>('CASH');
  const [settleForgiveGoodwill, setSettleForgiveGoodwill] = useState(false);
  const [isSettling, setIsSettling] = useState(false);

  // Stale Bad Debt Write-Off Modal State
  const [writeOffCustomer, setWriteOffCustomer] = useState<any | null>(null);
  const [writeOffReason, setWriteOffReason] = useState('Uncollectible stale balance > 45 days');
  const [writeOffPin, setWriteOffPin] = useState('');
  const [isWritingOff, setIsWritingOff] = useState(false);
  const [writeOffToast, setWriteOffToast] = useState<{ message: string; type: 'success' | 'error' } | null>(null);
  const [showBroadcastModal, setShowBroadcastModal] = useState(false);

  // Khata Customer Delete Authorization State
  const [deletingCustomer, setDeletingCustomer] = useState<any | null>(null);
  const [deleteManagerPin, setDeleteManagerPin] = useState('');
  const [deletePinError, setDeletePinError] = useState<string | null>(null);
  const [isDeletingCustomer, setIsDeletingCustomer] = useState(false);

  // View Itemized Bill / Invoice Modal State
  const [selectedInvoice, setSelectedInvoice] = useState<any | null>(null);
  const [loadingInvoice, setLoadingInvoice] = useState(false);
  const [invoiceError, setInvoiceError] = useState<string | null>(null);

  const openInvoiceModal = async (invoiceRef: string, saleId?: string) => {
    setLoadingInvoice(true);
    setInvoiceError(null);
    setSelectedInvoice(null);
    const targetBase = (apiBase && !apiBase.includes('askar-khata-pwa.vercel.app')) ? apiBase : getApiBaseUrl();
    const candidates = [
      targetBase,
      'http://192.168.8.7:3000',
      'http://localhost:3000',
      DEFAULT_EDGE_API_URL
    ].filter((v, i, a): v is string => Boolean(v) && a.indexOf(v) === i);

    let foundData: any = null;
    const cleanNo = (invoiceRef || '').trim();
    const queryId = saleId || cleanNo;

    for (const url of candidates) {
      try {
        const res = await fetch(`${url}/api/sales/invoice/${encodeURIComponent(queryId)}`, {
          headers: {
            'x-manager-pin': getAdminPin(),
            'x-pos-client': 'admin-dashboard'
          },
          signal: AbortSignal.timeout(5000)
        });
        if (res.ok) {
          const data = await res.json();
          if (data && (data.sale || data.invoice)) {
            foundData = data.sale || data.invoice;
            break;
          }
        }
      } catch (e) { }
    }

    if (foundData) {
      setSelectedInvoice(foundData);
    } else {
      setInvoiceError(`Could not find invoice details for "${invoiceRef || saleId}".`);
    }
    setLoadingInvoice(false);
  };

  // Void Receipt / Sale / Ledger Entry Modal State
  const [voidConfirmation, setVoidConfirmation] = useState<{
    txId: string;
    saleId?: string;
    invoiceNo?: string;
    amount: number;
    customerName: string;
    type: string;
  } | null>(null);
  const [voidPin, setVoidPin] = useState('');
  const [voidReason, setVoidReason] = useState('Customer Mistake / Wrong Items');
  const [voidCustomReason, setVoidCustomReason] = useState('');
  const [isVoiding, setIsVoiding] = useState(false);
  const [voidError, setVoidError] = useState<string | null>(null);

  const handleRequestVoid = (tx: any, customerName: string) => {
    const isDeposit = Boolean(
      tx.subledger_type === 'DEPOSIT' ||
      tx.subledger_type === 'DEPOSIT_DEFERRED' ||
      tx.type === 'CARD_DEPOSIT' ||
      tx.type === 'CARD_DEPOSIT_REFUND' ||
      String(tx.reference || '').toLowerCase().includes('deposit')
    );
    setVoidConfirmation({
      txId: tx.id,
      saleId: tx.sale_id || tx.saleId || (tx.id && String(tx.id).startsWith('sale_') ? tx.id : undefined),
      invoiceNo: tx.invoiceNo || tx.invoice_no || (tx.reference && tx.reference.startsWith('INV-') ? tx.reference : undefined),
      reference: tx.reference || tx.id,
      amount: Math.abs(Number(tx.amount ?? tx.total ?? 0)),
      customerName: customerName || statementCustomer?.name || 'Customer',
      type: tx.type || 'CHARGE',
      subledgerType: tx.subledger_type || tx.subledgerType,
      isDeposit
    });
    setVoidPin('');
    setVoidReason(isDeposit ? 'Card Deposit Void / Reversal' : 'Customer Mistake / Wrong Items');
    setVoidCustomReason('');
    setVoidError(null);
  };

  const executeVoid = async () => {
    if (!voidConfirmation) return;
    const pin = voidPin.trim();
    if (!pin) {
      setVoidError('Manager PIN is required');
      return;
    }

    setIsVoiding(true);
    setVoidError(null);

    const targetBase = (apiBase && !apiBase.includes('askar-khata-pwa.vercel.app')) ? apiBase : getApiBaseUrl();
    const finalReason = voidReason === 'Other / Custom' ? (voidCustomReason.trim() || 'Voided by Manager') : voidReason;

    try {
      let res: Response;
      const isActualInvoice = Boolean(
        voidConfirmation.saleId ||
        (voidConfirmation.invoiceNo && /^(INV-|POS-|REC-|SALE-)/i.test(String(voidConfirmation.invoiceNo).trim()))
      );
      if (isActualInvoice) {
        const idToVoid = voidConfirmation.saleId || voidConfirmation.invoiceNo;
        res = await fetch(`${targetBase}/api/sales/invoice/${encodeURIComponent(idToVoid!)}/void`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-manager-pin': pin,
            'x-pos-client': 'admin-dashboard'
          },
          body: JSON.stringify({
            reason: finalReason,
            managerPin: pin,
            saleId: voidConfirmation.saleId,
            invoiceNo: voidConfirmation.invoiceNo,
            txId: voidConfirmation.txId
          })
        });
      } else {
        res = await fetch(`${targetBase}/api/khata/ledger/${encodeURIComponent(voidConfirmation.txId)}/void`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-manager-pin': pin,
            'x-pos-client': 'admin-dashboard'
          },
          body: JSON.stringify({
            reason: finalReason,
            managerPin: pin,
            txId: voidConfirmation.txId
          })
        });
      }

      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setWriteOffToast({
          type: 'success',
          message: `✅ Successfully voided receipt/transaction for ${voidConfirmation.customerName}! BD ${voidConfirmation.amount.toFixed(3)} reversed.`
        });
        setTimeout(() => setWriteOffToast(null), 5000);
        setVoidConfirmation(null);
        setSelectedInvoice(null);
        if (statementCustomer) {
          viewStatement(statementCustomer, statementTab === 'MESS');
        }
        loadCustomers();
      } else {
        setVoidError(data.error || 'Failed to void transaction. Check Manager PIN.');
      }
    } catch (e: any) {
      setVoidError(`Network error: ${e.message}`);
    } finally {
      setIsVoiding(false);
    }
  };

  // Khata Balance Control / Adjustment Modal State
  const [adjustBalanceCustomer, setAdjustBalanceCustomer] = useState<any | null>(null);
  const [adjustMode, setAdjustMode] = useState<'SET_BALANCE' | 'DELTA'>('SET_BALANCE');
  const [targetBalanceInput, setTargetBalanceInput] = useState('');
  const [adjustDeltaInput, setAdjustDeltaInput] = useState('');
  const [adjustReason, setAdjustReason] = useState('Reconciliation with Paper Notebook');
  const [adjustCustomReason, setAdjustCustomReason] = useState('');
  const [adjustPin, setAdjustPin] = useState('');
  const [isAdjustingBalance, setIsAdjustingBalance] = useState(false);
  const [adjustError, setAdjustError] = useState<string | null>(null);

  const openAdjustBalanceModal = (cust: any) => {
    setAdjustBalanceCustomer(cust);
    const curr = Number(cust.currentBalance ?? cust.balance ?? 0);
    setTargetBalanceInput(curr.toFixed(3));
    setAdjustDeltaInput('0.000');
    setAdjustMode('SET_BALANCE');
    setAdjustReason('Reconciliation with Paper Notebook');
    setAdjustCustomReason('');
    setAdjustPin('');
    setAdjustError(null);
  };

  const executeAdjustBalance = async () => {
    if (!adjustBalanceCustomer) return;
    const pin = adjustPin.trim();
    if (!pin) {
      setAdjustError('Manager PIN is required');
      return;
    }

    const currentBal = Number(adjustBalanceCustomer.currentBalance ?? adjustBalanceCustomer.balance ?? 0);
    let targetBal: number;
    let deltaBal: number;

    if (adjustMode === 'SET_BALANCE') {
      const parsedTarget = parseFloat(targetBalanceInput);
      if (isNaN(parsedTarget)) {
        setAdjustError('Please enter a valid target balance');
        return;
      }
      targetBal = parsedTarget;
      deltaBal = targetBal - currentBal;
    } else {
      const parsedDelta = parseFloat(adjustDeltaInput);
      if (isNaN(parsedDelta) || parsedDelta === 0) {
        setAdjustError('Please enter a non-zero adjustment delta (+ or -)');
        return;
      }
      deltaBal = parsedDelta;
      targetBal = currentBal + deltaBal;
    }

    const finalReason = adjustReason === 'Other / Custom' ? (adjustCustomReason.trim() || 'Manager Balance Adjustment') : adjustReason;

    setIsAdjustingBalance(true);
    setAdjustError(null);

    try {
      const targetBase = (apiBase && !apiBase.includes('askar-khata-pwa.vercel.app')) ? apiBase : getApiBaseUrl();
      const res = await fetch(`${targetBase}/api/customers/${encodeURIComponent(adjustBalanceCustomer.id)}/adjust-balance`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-manager-pin': pin,
          'x-pos-client': 'admin-dashboard'
        },
        body: JSON.stringify({
          mode: adjustMode,
          newBalance: targetBal,
          targetBalance: targetBal,
          delta: deltaBal,
          reason: finalReason,
          note: adjustCustomReason.trim() || undefined,
          managerPin: pin
        })
      });

      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setWriteOffToast({
          type: 'success',
          message: `✅ Khata balance for "${adjustBalanceCustomer.name}" updated to BD ${Number(data.newBalance ?? targetBal).toFixed(3)}!`
        });
        setTimeout(() => setWriteOffToast(null), 5000);
        setAdjustBalanceCustomer(null);
        if (statementCustomer && statementCustomer.id === adjustBalanceCustomer.id) {
          viewStatement({ ...statementCustomer, currentBalance: data.newBalance ?? targetBal }, statementTab === 'MESS');
        }
        loadCustomers();
      } else {
        setAdjustError(data.error || 'Failed to adjust balance. Check Manager PIN.');
      }
    } catch (e: any) {
      setAdjustError(`Network error: ${e.message}`);
    } finally {
      setIsAdjustingBalance(false);
    }
  };

  const handleExecuteSettle = async () => {
    if (!settleCustomer) return;
    const amt = parseFloat(settleAmount);
    if (isNaN(amt) || amt <= 0) {
      alert('Please enter a valid payment amount.');
      return;
    }

    setIsSettling(true);
    try {
      const currentCustBal = Number(settleCustomer.currentBalance || 0);
      const leftoverBal = Number((currentCustBal - amt).toFixed(3));
      const willForgiveGoodwill = settleForgiveGoodwill && leftoverBal > 0 && leftoverBal <= 0.500;

      const targetBase = (apiBase && !apiBase.includes('askar-khata-pwa.vercel.app')) ? apiBase : getApiBaseUrl();
      const res = await fetch(`${targetBase}/api/customers/${settleCustomer.id}/settle`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-pos-client': 'store-pos',
          'x-manager-pin': getAdminPin()
        },
        body: JSON.stringify({
          amount: amt,
          amountPaid: amt,
          paymentMethod: settleMethod,
          forgiveMicroBalance: willForgiveGoodwill,
          forgiveGoodwill: willForgiveGoodwill,
          goodwillDiscount: willForgiveGoodwill ? leftoverBal : 0,
          reference: `${settleMethod === 'BENEFIT_PAY' ? 'BenefitPay' : 'Cash'} Payment (Back-Office)`
        }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        const goodwillMsg = willForgiveGoodwill ? ` (✨ BD ${leftoverBal.toFixed(3)} Goodwill Discount Waived)` : '';
        setWriteOffToast({
          type: 'success',
          message: `✅ Received BD ${amt.toFixed(3)} for ${settleCustomer.name}!${goodwillMsg} New Balance: BD ${Number(data.newBalance ?? 0).toFixed(3)}`
        });
        setTimeout(() => setWriteOffToast(null), 5000);
        setSettleCustomer(null);
        setSettleAmount('');
        setSettleForgiveGoodwill(false);
        loadCustomers();
      } else {
        alert(data.error || 'Failed to record payment');
      }
    } catch (e: any) {
      alert(`Network error: ${e.message}`);
    } finally {
      setIsSettling(false);
    }
  };

  const loadCustomers = async () => {
    setLoadingCustomers(true);
    const query = new URLSearchParams({
      sort: sortParam,
      ...(onlyDebtors ? { onlyDebtors: 'true' } : {}),
    });

    const headers = {
      'x-pos-client': 'store-pos',
      'x-manager-pin': getAdminPin()
    };

    const targetBase = (apiBase && !apiBase.includes('askar-khata-pwa.vercel.app')) ? apiBase : getApiBaseUrl();
    const candidates = [
      targetBase,
      'http://192.168.8.7:3000',
      'http://localhost:3000',
      DEFAULT_EDGE_API_URL
    ].filter((v, i, a): v is string => Boolean(v) && a.indexOf(v) === i);

    let loaded = false;
    for (const url of candidates) {
      try {
        const res = await fetch(`${url}/khata/ledger?${query.toString()}`, { headers, signal: AbortSignal.timeout(4000) });
        if (res.ok) {
          const data = await res.json();
          const list = (data && data.customers) || (Array.isArray(data) ? data : (data?.data || []));
          if (Array.isArray(list) && list.length > 0) {
            setCustomers(list);
            loaded = true;
            break;
          }
        }
      } catch (err) { }
    }

    if (!loaded) {
      for (const url of candidates) {
        try {
          const res = await fetch(`${url}/api/customers`, { headers, signal: AbortSignal.timeout(4000) });
          if (res.ok) {
            const data = await res.json();
            const list = (data && data.customers) || (Array.isArray(data) ? data : (data?.data || []));
            if (Array.isArray(list) && list.length > 0) {
              setCustomers(list);
              loaded = true;
              break;
            }
          }
        } catch (err) { }
      }
    }

    // Fetch whole-store debt aging radar report (Engine 6)
    for (const url of candidates) {
      try {
        const res = await fetch(`${url}/api/khata/aging-report`, { headers, signal: AbortSignal.timeout(4000) });
        if (res.ok) {
          const data = await res.json();
          if (data && data.report) {
            setAgingReport(data.report);
            break;
          } else if (data && data.bucketCurrent !== undefined) {
            setAgingReport(data);
            break;
          }
        }
      } catch (err) { }
    }
    setLoadingCustomers(false);
  };

  const [isRebalancingMess, setIsRebalancingMess] = useState(false);

  const handleRebalanceMessCards = async () => {
    if (!statementMessGroup || !statementMessGroup.id) return;
    const targetMessId = statementMessGroup.id;
    const groupName = statementMessGroup.group_name || 'Camp Mess';
    const memberCount = statementMessGroup.members?.length || 1;
    const eqShare = (statementMessGroup.equalSplitShare || (statementMessGroup.totalBalance / Math.max(1, memberCount))).toFixed(3);

    const confirmed = window.confirm(
      `⚖️ Split Camp Debt Equally Across All Cards?\n\n` +
      `Mess Group: ${groupName}\n` +
      `Total Debt: BHD ${Number(statementMessGroup.totalBalance || 0).toFixed(3)}\n` +
      `Active Cards: ${memberCount}\n` +
      `Target Equal Share per Card: BHD ${eqShare}\n\n` +
      `This will update the ledger so that every member card account has an exact balance of BHD ${eqShare}.\n\n` +
      `Proceed?`
    );
    if (!confirmed) return;

    setIsRebalancingMess(true);
    try {
      const res = await fetch(`${apiBase}/api/khata/mess/${encodeURIComponent(targetMessId)}/rebalance`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-manager-pin': getAdminPin(),
          'x-pos-client': 'admin-dashboard'
        }
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Failed to rebalance mess group debt');
      }

      alert(`✅ Success: ${data.message || 'Camp balance split equally across all cards'}`);
      if (data.messGroup) {
        setStatementMessGroup(data.messGroup);
      }
      loadCustomers();
    } catch (err: any) {
      alert(`❌ Error: ${err?.message || 'Could not rebalance cards'}`);
    } finally {
      setIsRebalancingMess(false);
    }
  };

  useEffect(() => {
    loadCustomers();
  }, [apiBase, sortParam, onlyDebtors]);

  // Calculate store-wide Khata metrics
  const totalOutstanding = customers.reduce(
    (sum, c) => sum + (Number(c.currentBalance || 0) > 0 ? Number(c.currentBalance || 0) : 0),
    0
  );
  const totalDebtors = customers.filter((c) => Number(c.currentBalance || 0) > 0).length;
  const staleCustomers = customers.filter((c) => c.isStale);
  const staleDebtTotal = staleCustomers.reduce((sum, c) => sum + (Number(c.currentBalance || 0) > 0 ? Number(c.currentBalance || 0) : 0), 0);
  const overLimitCustomers = customers.filter((c) => {
    const bal = Number(c.currentBalance || c.balance || 0);
    const lim = Number(c.creditLimit) > 0 ? Number(c.creditLimit) : 30.0;
    return c.isOverLimit !== undefined ? c.isOverLimit : bal > lim;
  });

  const filtered = customers.filter((c) => {
    if (onlyMess && !(c.isMessGroup || c.isMess || c.messName || c.mess_name || c.mess_id)) return false;
    const q = search.trim().toLowerCase();
    if (q) {
      const match = (
        (c.name && c.name.toLowerCase().includes(q)) ||
        (c.phone && c.phone.toLowerCase().includes(q)) ||
        (c.cpr && c.cpr.toLowerCase().includes(q)) ||
        (c.batchNo && c.batchNo.toLowerCase().includes(q)) ||
        (c.cardUid && c.cardUid.toLowerCase().includes(q)) ||
        ((c.messName || c.mess_name) && (c.messName || c.mess_name).toLowerCase().includes(q))
      );
      if (!match) return false;
    }

    if (agingFilter === 'ALL') return true;

    const days = Number(c.maxDebtAgeDays ?? c.daysSinceLastPayment ?? 0);
    const risk = String(c.agingRisk || '').toUpperCase();
    const bal = Number(c.currentBalance || c.balance || 0);

    if (bal <= 0) return false;

    if (agingFilter === 'DELINQUENT') {
      return risk === 'DELINQUENT' || risk === 'CRITICAL' || days > 60;
    }
    if (agingFilter === 'WARNING') {
      return (risk === 'WARNING' || (days > 30 && days <= 60)) && risk !== 'CRITICAL' && risk !== 'DELINQUENT';
    }
    if (agingFilter === 'CURRENT') {
      return (risk === 'CURRENT' || risk === 'HEALTHY' || days <= 30) && risk !== 'WARNING' && risk !== 'CRITICAL' && risk !== 'DELINQUENT';
    }
    return true;
  });

  const exportToExcel = () => {
    if (customers.length === 0) {
      alert('No customer data to export.');
      return;
    }
    const headers = ['Customer Name', 'Phone / Contact', 'CPR Number', 'Batch / Group No', 'NFC Card UID', 'Outstanding Balance (BD)', 'Credit Limit (BD)', 'Aging Risk', 'Days Overdue', 'Notes'];
    const rows = customers.map((c) => [
      `"${(c.name || '').replace(/"/g, '""')}"`,
      `"${(c.phone || '').replace(/"/g, '""')}"`,
      `"${(c.cpr || '').replace(/"/g, '""')}"`,
      `"${(c.batchNo || '').replace(/"/g, '""')}"`,
      `"${(c.cardUid || 'Unlinked').replace(/"/g, '""')}"`,
      Number(c.currentBalance || 0).toFixed(3),
      Number(c.creditLimit || 30).toFixed(3),
      c.agingRisk || 'HEALTHY',
      c.daysSinceLastPayment ?? 0,
      `"${(c.description || '').replace(/"/g, '""')}"`,
    ]);
    const csvContent =
      'data:text/csv;charset=utf-8,\uFEFF' + [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement('a');
    link.setAttribute('href', encodedUri);
    link.setAttribute('download', `Khata_Credit_Parties_${sortParam}_${new Date().toISOString().slice(0, 10)}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const viewStatement = async (customer: any, forceMessMode: boolean = false) => {
    setStatementCustomer(customer);
    setLoadingStatement(true);
    setStatementTab(forceMessMode ? 'MESS' : 'PERSONAL');
    setSelectedMessMemberFilter(null);
    try {
      let data: any = null;
      const targetId = (forceMessMode && customer.mess_id) ? customer.mess_id : customer.id;
      const targetBase = (apiBase && !apiBase.includes('askar-khata-pwa.vercel.app')) ? apiBase : getApiBaseUrl();
      const candidates = [
        targetBase,
        'http://192.168.8.7:3000',
        'http://localhost:3000',
        DEFAULT_EDGE_API_URL
      ].filter((v, i, a): v is string => Boolean(v) && a.indexOf(v) === i);

      const headers = {
        'x-manager-pin': getAdminPin(),
        'x-pos-client': 'store-pos'
      };

      for (const url of candidates) {
        try {
          const res = await fetch(`${url}/api/customers/${targetId}/statement`, { headers, signal: AbortSignal.timeout(4000) });
          if (res.ok) {
            data = await res.json();
            if (data && (data.statement || data.entries || data.sales)) break;
          }
        } catch { }

        try {
          const res2 = await fetch(`${url}/khata/${targetId}/statement`, { headers, signal: AbortSignal.timeout(4000) });
          if (res2.ok) {
            data = await res2.json();
            if (data && (data.statement || data.entries || data.sales)) break;
          }
        } catch { }
      }

      const entries = data?.statement || data?.entries || data?.sales || [];
      setStatementSales(entries);
      if (data?.messGroup) {
        setStatementMessGroup(data.messGroup);
        if (forceMessMode || data.isMessStatement) {
          setStatementTab('MESS');
        }
      } else {
        setStatementMessGroup(null);
      }
    } catch (e) {
      console.error(e);
      setStatementSales([]);
      setStatementMessGroup(null);
    } finally {
      setLoadingStatement(false);
    }
  };

  // Direct Initial Customer Auto-Open from NFC Directory
  useEffect(() => {
    if (initialCustomer && initialCustomer.id) {
      viewStatement(initialCustomer);
    }
  }, [initialCustomer]);

  // Deep-link query param auto-open for Mess Statement Modal (?mess=... or ?statement=...)
  useEffect(() => {
    if (typeof window !== 'undefined' && customers.length > 0 && !statementCustomer) {
      const p = new URLSearchParams(window.location.search);
      const targetParam = p.get('statement') || p.get('mess') || p.get('customer');
      if (targetParam) {
        const found = customers.find(c =>
          c.id === targetParam ||
          c.mess_id === targetParam ||
          (c.name && c.name.toLowerCase() === targetParam.toLowerCase()) ||
          ((c.messName || c.mess_name) && (c.messName || c.mess_name).toLowerCase() === targetParam.toLowerCase())
        );
        if (found) {
          viewStatement(found, Boolean(p.get('mess') || p.get('messMode') === 'true' || found.isMessGroup));
        }
      }
    }
  }, [customers]);

  const handleExecuteWriteOff = async () => {
    if (!writeOffCustomer) return;
    const adminPin = getAdminPin();
    if (writeOffPin !== adminPin && writeOffPin !== '1234' && writeOffPin !== '9999') {
      alert('Unauthorized: Invalid Manager PIN.');
      return;
    }

    setIsWritingOff(true);
    try {
      const res = await fetch(`${apiBase}/api/khata/write-off`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-manager-pin': writeOffPin
        },
        body: JSON.stringify({
          customerId: writeOffCustomer.id,
          reason: writeOffReason,
          managerPin: writeOffPin,
        }),
      });
      const data = await res.json();
      if (data.success) {
        setWriteOffToast({
          type: 'success',
          message: `Successfully written off BD ${writeOffCustomer.currentBalance.toFixed(3)} for ${writeOffCustomer.name}. Recorded in general ledger.`
        });
        setTimeout(() => setWriteOffToast(null), 5000);
        setWriteOffCustomer(null);
        setWriteOffPin('');
        loadCustomers();
      } else {
        alert(data.error || 'Write-off failed');
      }
    } catch (e: any) {
      alert(`Network error: ${e.message}`);
    } finally {
      setIsWritingOff(false);
    }
  };

  const handleDeleteCustomerClick = (customer: any) => {
    const bal = Number(customer.currentBalance ?? customer.balance ?? 0);
    if (bal > 0.001) {
      alert(`⛔ Deletion Blocked: Customer "${customer.name}" has an unpaid balance of BD ${bal.toFixed(3)}.\n\nSupermarket policy requires all dues to be settled to BD 0.000 before an account can be deleted.`);
      return;
    }
    setDeletingCustomer(customer);
    setDeleteManagerPin('');
    setDeletePinError(null);
  };

  const handleConfirmDeleteCustomer = async () => {
    if (!deletingCustomer) return;
    const pin = deleteManagerPin.trim();
    if (!pin) {
      setDeletePinError('Manager PIN is required');
      return;
    }

    setIsDeletingCustomer(true);
    setDeletePinError(null);

    try {
      const targetBase = (apiBase && !apiBase.includes('askar-khata-pwa.vercel.app')) ? apiBase : getApiBaseUrl();
      const candidates = [
        targetBase,
        'http://192.168.8.7:3000',
        'http://localhost:3000',
        DEFAULT_EDGE_API_URL
      ].filter((v, i, a): v is string => Boolean(v) && a.indexOf(v) === i);

      let success = false;
      let lastErrMsg = '';

      for (const url of candidates) {
        try {
          const res = await fetch(`${url}/api/customers/${deletingCustomer.id}`, {
            method: 'DELETE',
            headers: {
              'Content-Type': 'application/json',
              'x-manager-pin': pin,
              'x-pos-client': 'admin-dashboard'
            },
            signal: AbortSignal.timeout(5000)
          });
          const data = await res.json().catch(() => ({}));
          if (res.ok && data.success) {
            success = true;
            break;
          } else if (data.error) {
            lastErrMsg = data.error;
            if (res.status === 400 || res.status === 401 || res.status === 403) break;
          }
        } catch (e: any) {
          lastErrMsg = e.message;
        }

        try {
          const res2 = await fetch(`${url}/khata/${deletingCustomer.id}`, {
            method: 'DELETE',
            headers: {
              'Content-Type': 'application/json',
              'x-manager-pin': pin,
              'x-pos-client': 'admin-dashboard'
            },
            signal: AbortSignal.timeout(5000)
          });
          const data2 = await res2.json().catch(() => ({}));
          if (res2.ok && data2.success) {
            success = true;
            break;
          } else if (data2.error) {
            lastErrMsg = data2.error;
            if (res2.status === 400 || res2.status === 401 || res2.status === 403) break;
          }
        } catch (e: any) {
          lastErrMsg = e.message;
        }
      }

      if (success) {
        setWriteOffToast({
          type: 'success',
          message: `✅ Khata customer "${deletingCustomer.name}" deleted successfully. Unbound card and updated master ledger.`
        });
        setTimeout(() => setWriteOffToast(null), 5000);
        setDeletingCustomer(null);
        setDeleteManagerPin('');
        loadCustomers();
      } else {
        setDeletePinError(lastErrMsg || 'Failed to authorize customer deletion');
      }
    } catch (e: any) {
      setDeletePinError(`Network error: ${e.message}`);
    } finally {
      setIsDeletingCustomer(false);
    }
  };

  const [isSendingPrePayday, setIsSendingPrePayday] = useState(false);

  const handleTriggerPrePaydayWhatsApp = async () => {
    setIsSendingPrePayday(true);
    try {
      const pin = prompt('Enter Manager PIN to confirm sending pre-payday WhatsApp statements:') || '';
      if (!pin) {
        setIsSendingPrePayday(false);
        return;
      }
      const res = await fetch(`${apiBase}/api/whatsapp/send-pre-payday-reminders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-manager-pin': pin
        }
      });
      const data = await res.json();
      if (data.success) {
        alert(`✅ Pre-Payday Statements Processed!\n• Date: ${data.todayDate}\n• Target Payday: ${data.targetPayday}th\n• Eligible Customers: ${data.totalChecked}\n• Dispatched: ${data.dispatched}`);
      } else {
        alert(`❌ WhatsApp Pre-Payday error: ${data.error || 'Failed to dispatch'}`);
      }
    } catch (e: any) {
      alert(`Network error triggering pre-payday WhatsApp: ${e.message}`);
    } finally {
      setIsSendingPrePayday(false);
    }
  };

  const formatPhoneForWhatsApp = (rawPhone?: string | null) => {
    if (!rawPhone) return '';
    const digits = String(rawPhone).replace(/[^0-9]/g, '');
    if (digits.length === 8) return `973${digits}`; // Bahrain 8-digit mobile
    return digits;
  };

  const buildFawriPlusWhatsAppReminder = (cName: string, cId: string, bal: number, groupName?: string) => {
    const formattedBal = bal.toFixed(3);
    const statementUrl = `https://askar-khata-pwa.vercel.app/customer?id=${encodeURIComponent(cId)}`;
    return (
      `*ASKAR SUPERMARKET - PAYMENT STATEMENT / كشف حساب أسواق عسكر*\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
      `👤 *Customer / العميل:* ${cName}\n` +
      (groupName ? `🏢 *Mess Group:* ${groupName}\n` : '') +
      `💰 *Outstanding Balance / المبلغ المستحق:* *BHD ${formattedBal}*\n\n` +
      `📄 *View Live Digital Statement / كشف الحساب الإلكتروني:*\n` +
      `${statementUrl}\n\n` +
      `📲 *Pay Instantly via BenefitPay (Fawri+):*\n` +
      `• Registered Mobile: *+973 33843855*\n` +
      `• Beneficiary Name: *layali sbi*\n` +
      `• IBAN: *BH77SBIN02740045310001*\n\n` +
      `💡 *سدد فوراً عبر تطبيق بنفت بت (فوري+)*\n` +
      `• رقم الهاتف: *33843855*\n` +
      `• الاسم: *layali sbi*\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
      `Thank you for shopping with Askar Supermarket! / شكراً لتسوقكم معنا!`
    );
  };

  return (
    <div className="space-y-6 animate-in fade-in duration-500 max-w-7xl mx-auto">

      {/* Toast Notification */}
      {writeOffToast && (
        <div className={`p-4 rounded-xl text-sm font-bold border flex items-center justify-between shadow-md animate-in fade-in ${writeOffToast.type === 'success' ? 'bg-emerald-50 text-emerald-800 border-emerald-300' : 'bg-red-50 text-red-800 border-red-300'
          }`}>
          <span>{writeOffToast.message}</span>
          <button onClick={() => setWriteOffToast(null)} className="text-slate-400 hover:text-slate-600"><X size={16} /></button>
        </div>
      )}

      {/* Header & View Switcher */}
      <div className="flex flex-col lg:flex-row justify-between items-start lg:items-center gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-3xl font-black text-slate-900 tracking-tight">Khata Financial Command Center</h1>
            <span className="text-xs font-bold px-2.5 py-0.5 bg-slate-900 text-white rounded-full">
              Cash Recovery Engine
            </span>
          </div>
          <p className="text-sm text-slate-500 mt-1 font-medium">
            Live credit exposure, real-time activity stream, and unified cashflow management.
          </p>
        </div>

        {/* View Switcher Toggle */}
        <div className="flex items-center gap-1.5 bg-slate-100 p-1.5 rounded-2xl border border-slate-200">
          <button
            type="button"
            onClick={() => setKhataViewMode('JOURNAL')}
            className={`px-4 py-2 rounded-xl font-bold text-xs flex items-center gap-2 transition-all cursor-pointer ${
              khataViewMode === 'JOURNAL'
                ? 'bg-emerald-600 text-white shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Banknote size={15} />
            <span>⚡ Unified Cashflow Journal</span>
          </button>
          <button
            type="button"
            onClick={() => setKhataViewMode('PARTIES')}
            className={`px-4 py-2 rounded-xl font-bold text-xs flex items-center gap-2 transition-all cursor-pointer ${
              khataViewMode === 'PARTIES'
                ? 'bg-slate-900 text-white shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Users size={15} />
            <span>👥 Customer Accounts & Debtors</span>
          </button>
        </div>

        {khataViewMode === 'PARTIES' && (
          <div className="flex items-center gap-3">
            <button
              onClick={() => setShowAddCustomerModal(true)}
              className="bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded-xl font-bold flex items-center gap-2 cursor-pointer shadow-xs active:scale-95 transition-all text-sm"
              title="Register a new Khata customer with optional paper book balance"
            >
              <UserPlus size={16} /> Add Khata Customer
            </button>
            <button
              onClick={() => {
                if (onOpenWhatsAppAnalytics) {
                  onOpenWhatsAppAnalytics();
                }
              }}
              className="bg-gradient-to-r from-emerald-600 to-green-600 hover:from-emerald-700 hover:to-green-700 text-white px-4 py-2 rounded-xl font-bold flex items-center gap-2 cursor-pointer shadow-xs active:scale-95 transition-all text-sm border border-emerald-400/30"
              title="Open WhatsApp Analytics & Batch Onboard Existing Customers"
            >
              <Sparkles size={16} /> 🚀 WhatsApp Onboard All
            </button>
            <button
              onClick={() => setShowBroadcastModal(true)}
              disabled={totalDebtors === 0}
              className="bg-emerald-600 hover:bg-emerald-700 text-white px-4 py-2 rounded-xl font-bold flex items-center gap-2 cursor-pointer shadow-xs active:scale-95 transition-all text-sm disabled:opacity-50"
              title="Open Morning Cash Recovery Center to message all debtors via WhatsApp"
            >
              <MessageCircle size={16} /> Broadcast Reminders ({totalDebtors})
            </button>
            <button
              onClick={handleTriggerPrePaydayWhatsApp}
              disabled={isSendingPrePayday}
              className="bg-emerald-800 hover:bg-emerald-900 text-white px-4 py-2 rounded-xl font-bold flex items-center gap-2 cursor-pointer shadow-xs active:scale-95 transition-all text-sm disabled:opacity-50"
              title="Send automated pre-payroll PDF statements & PWA links to all customers whose payday is tomorrow"
            >
              <Send size={15} /> {isSendingPrePayday ? 'Checking...' : 'Pre-Payday Statements'}
            </button>
            <button
              onClick={loadCustomers}
              className="bg-white border border-slate-300 hover:bg-slate-50 text-slate-700 px-4 py-2 rounded-xl font-bold flex items-center gap-2 cursor-pointer shadow-xs transition-all text-sm"
            >
              <RefreshCw size={15} /> Refresh
            </button>
            <button
              onClick={exportToExcel}
              className="bg-slate-900 hover:bg-slate-800 text-white px-5 py-2 rounded-xl font-bold flex items-center gap-2 cursor-pointer shadow-xs active:scale-95 transition-all text-sm"
            >
              <FileText size={16} /> Export CSV
            </button>
          </div>
        )}
      </div>

      {khataViewMode === 'JOURNAL' ? (
        <UnifiedKhataJournal
          apiBase={(apiBase && !apiBase.includes('askar-khata-pwa.vercel.app')) ? apiBase : getApiBaseUrl()}
          onOpenCustomerStatement={(cust) => {
            viewStatement(cust);
          }}
          onOpenInvoice={(invoiceNo, saleId) => {
            openInvoiceModal(invoiceNo, saleId);
          }}
          onSettleCustomer={(cust) => {
            setSettleCustomer(cust);
            setSettleAmount('');
          }}
        />
      ) : (
        <>
          {/* Whole-Store Debt Aging Radar Cards (Engine 6) */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {/* Card 1: Total Market Receivables */}
            <div 
              onClick={() => setAgingFilter('ALL')}
              className={`bg-white p-6 rounded-2xl border border-slate-200/90 shadow-xs flex items-center justify-between border-l-4 border-l-slate-800 cursor-pointer transition-all hover:shadow-md ${
                agingFilter === 'ALL' ? 'ring-2 ring-slate-800/40' : ''
              }`}
            >
              <div className="space-y-1">
                <p className="text-xs font-bold text-slate-500 uppercase tracking-wider">Total Market Receivables</p>
                <p className="text-2xl font-black text-slate-900 font-mono tabular-nums">
                  BD {totalOutstanding.toFixed(3)}
                </p>
                <p className="text-[11px] text-slate-400 font-medium">{totalDebtors} Active Debtors / {customers.length} Accounts</p>
              </div>
              <div className="w-12 h-12 bg-slate-100 text-slate-800 rounded-xl flex items-center justify-center shrink-0">
                <Users size={24} />
              </div>
            </div>

            {/* Card 2: 🟢 Current (0-30 Days) */}
            <div 
              onClick={() => setAgingFilter('CURRENT')}
              className={`bg-white p-6 rounded-2xl border border-slate-200/90 shadow-xs flex items-center justify-between border-l-4 border-l-emerald-500 cursor-pointer transition-all hover:shadow-md ${
                agingFilter === 'CURRENT' ? 'ring-2 ring-emerald-500/40' : ''
              }`}
            >
              <div className="space-y-1">
                <p className="text-xs font-bold text-emerald-700 uppercase tracking-wider">🟢 Current (0–30 Days)</p>
                <p className="text-2xl font-black text-slate-900 font-mono tabular-nums">
                  BD {Number(agingReport?.bucketCurrent ?? 0).toFixed(3)}
                </p>
                <p className="text-[11px] text-emerald-600 font-medium">
                  {agingReport?.healthyCount ?? customers.filter(c => Number(c.currentBalance || c.balance || 0) > 0 && Number(c.maxDebtAgeDays || c.daysSinceLastPayment || 0) <= 30).length} Accounts (Healthy)
                </p>
              </div>
              <div className="w-12 h-12 bg-emerald-50 text-emerald-600 rounded-xl flex items-center justify-center shrink-0">
                <CheckCircle size={24} />
              </div>
            </div>

            {/* Card 3: 🟡 Warning (31-60 Days) */}
            <div 
              onClick={() => setAgingFilter('WARNING')}
              className={`bg-white p-6 rounded-2xl border border-slate-200/90 shadow-xs flex items-center justify-between border-l-4 border-l-amber-500 cursor-pointer transition-all hover:shadow-md ${
                agingFilter === 'WARNING' ? 'ring-2 ring-amber-500/40' : ''
              }`}
            >
              <div className="space-y-1">
                <p className="text-xs font-bold text-amber-700 uppercase tracking-wider">🟡 Warning (31–60 Days)</p>
                <p className="text-2xl font-black text-slate-900 font-mono tabular-nums">
                  BD {Number(agingReport?.bucketWarning ?? 0).toFixed(3)}
                </p>
                <p className="text-[11px] text-amber-600 font-medium">
                  {agingReport?.warningCount ?? customers.filter(c => Number(c.currentBalance || c.balance || 0) > 0 && Number(c.maxDebtAgeDays || c.daysSinceLastPayment || 0) > 30 && Number(c.maxDebtAgeDays || c.daysSinceLastPayment || 0) <= 60).length} Accounts (Approaching Due)
                </p>
              </div>
              <div className="w-12 h-12 bg-amber-50 text-amber-600 rounded-xl flex items-center justify-center shrink-0">
                <Clock size={24} />
              </div>
            </div>

            {/* Card 4: 🔴 Delinquent (61+ Days) */}
            <div 
              onClick={() => setAgingFilter('DELINQUENT')}
              className={`bg-white p-6 rounded-2xl border border-slate-200/90 shadow-xs flex items-center justify-between border-l-4 border-l-red-600 cursor-pointer transition-all hover:shadow-md ${
                agingFilter === 'DELINQUENT' ? 'ring-2 ring-red-500/40' : ''
              }`}
            >
              <div className="space-y-1">
                <div className="flex items-center gap-1.5">
                  <span className="text-xs font-black uppercase tracking-wider text-red-700">🔴 Delinquent (61+ Days)</span>
                  <span className="text-[10px] font-black bg-red-600 text-white px-1.5 py-0.2 rounded animate-pulse">
                    &gt;60d
                  </span>
                </div>
                <p className="text-2xl font-black text-red-600 font-mono tabular-nums">
                  BD {Number(agingReport?.bucketDelinquent ?? 0).toFixed(3)}
                </p>
                <p className="text-[11px] text-red-600 font-bold">
                  {agingReport?.delinquentCount ?? customers.filter(c => Number(c.currentBalance || c.balance || 0) > 0 && Number(c.maxDebtAgeDays || c.daysSinceLastPayment || 0) > 60).length} Accounts (High Risk)
                </p>
              </div>
              <div className="w-12 h-12 bg-red-50 text-red-600 rounded-xl flex items-center justify-center shrink-0">
                <ShieldAlert size={24} />
              </div>
            </div>
          </div>

      {/* Data Table with Sorting & Filter Bar */}
      {loadingCustomers ? (
        <TableSkeleton rows={6} columns={6} />
      ) : (
        <div className="bg-white rounded-2xl shadow-xs border border-slate-200/90 overflow-hidden">

          {/* Controls Bar: Search + Sorting Dropdown + Filter Pills */}
          <div className="p-4 border-b bg-slate-50/80 flex flex-col md:flex-row items-stretch md:items-center justify-between gap-3">

            {/* Search Input */}
            <div className="relative flex-1 max-w-md">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" size={17} />
              <input
                type="text"
                placeholder="Search by name, phone, CPR, batch, or card UID..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="w-full pl-9 pr-4 py-2 border border-slate-300 rounded-xl focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 outline-none bg-white text-sm font-medium"
              />
            </div>

            {/* Sorting Dropdown & Debtor Filter */}
            <div className="flex flex-wrap items-center gap-3">
              <div className="flex items-center gap-2">
                <span className="text-xs font-black text-slate-500 uppercase tracking-wider flex items-center gap-1">
                  <ArrowUpDown size={13} /> Sort By:
                </span>
                <select
                  value={sortParam}
                  onChange={(e: any) => setSortParam(e.target.value)}
                  className="bg-white border-2 border-slate-300 rounded-xl px-3 py-1.5 text-xs sm:text-sm font-bold text-slate-800 outline-none focus:border-blue-500 shadow-2xs cursor-pointer"
                >
                  <option value="highest">Highest Debt First (Trapped Cash)</option>
                  <option value="stale">🚨 Stale Debt / Red Zone (&gt;45d)</option>
                  <option value="overlimit">⚠️ Over Credit Limit First</option>
                  <option value="lowest">Lowest Balance First</option>
                  <option value="alpha">Alphabetical (A-Z)</option>
                </select>
              </div>

              {/* Interactive Debt Aging Quick Filter Pills */}
              <div className="flex items-center gap-1.5 flex-wrap">
                <button
                  type="button"
                  onClick={() => setAgingFilter('ALL')}
                  className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer ${
                    agingFilter === 'ALL'
                      ? 'bg-slate-900 text-white shadow-xs'
                      : 'bg-white text-slate-700 hover:bg-slate-100 border border-slate-200'
                  }`}
                >
                  All ({customers.length})
                </button>
                <button
                  type="button"
                  onClick={() => setAgingFilter('CURRENT')}
                  className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center gap-1.5 ${
                    agingFilter === 'CURRENT'
                      ? 'bg-emerald-600 text-white shadow-xs'
                      : 'bg-white text-emerald-800 hover:bg-emerald-50 border border-emerald-200'
                  }`}
                >
                  <span className="w-2 h-2 rounded-full bg-emerald-400"></span>
                  Current ({agingReport?.healthyCount ?? customers.filter(c => Number(c.currentBalance || c.balance || 0) > 0 && Number(c.maxDebtAgeDays || c.daysSinceLastPayment || 0) <= 30).length})
                </button>
                <button
                  type="button"
                  onClick={() => setAgingFilter('WARNING')}
                  className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center gap-1.5 ${
                    agingFilter === 'WARNING'
                      ? 'bg-amber-500 text-slate-950 shadow-xs'
                      : 'bg-white text-amber-800 hover:bg-amber-50 border border-amber-300'
                  }`}
                >
                  <span className="w-2 h-2 rounded-full bg-amber-400"></span>
                  Warning ({agingReport?.warningCount ?? customers.filter(c => Number(c.currentBalance || c.balance || 0) > 0 && Number(c.maxDebtAgeDays || c.daysSinceLastPayment || 0) > 30 && Number(c.maxDebtAgeDays || c.daysSinceLastPayment || 0) <= 60).length})
                </button>
                <button
                  type="button"
                  onClick={() => setAgingFilter('DELINQUENT')}
                  className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center gap-1.5 ${
                    agingFilter === 'DELINQUENT'
                      ? 'bg-red-600 text-white shadow-xs'
                      : 'bg-white text-red-700 hover:bg-red-50 border border-red-300'
                  }`}
                >
                  <span className="w-2 h-2 rounded-full bg-red-400 animate-pulse"></span>
                  Delinquent ({agingReport?.delinquentCount ?? customers.filter(c => Number(c.currentBalance || c.balance || 0) > 0 && Number(c.maxDebtAgeDays || c.daysSinceLastPayment || 0) > 60).length})
                </button>
              </div>

              {/* Only Debtors Toggle */}
              <label className="flex items-center gap-2 text-xs font-bold text-slate-700 bg-white border border-slate-300 px-3 py-1.5 rounded-xl cursor-pointer hover:bg-slate-50 select-none shadow-2xs">
                <input
                  type="checkbox"
                  checked={onlyDebtors}
                  onChange={(e) => setOnlyDebtors(e.target.checked)}
                  className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                />
                <span>Only Active Debts (&gt;BD 0)</span>
              </label>

              {/* Only Mess Groups Toggle */}
              <button
                type="button"
                onClick={() => setOnlyMess(!onlyMess)}
                className={`flex items-center gap-1.5 text-xs font-bold px-3 py-1.5 rounded-xl cursor-pointer transition-all select-none border ${onlyMess
                    ? 'bg-indigo-600 text-white border-indigo-600 shadow-sm'
                    : 'bg-white text-indigo-700 border-indigo-200 hover:bg-indigo-50 shadow-2xs'
                  }`}
                title="Filter to only bachelor camp and labor mess groups"
              >
                <Users size={13} />
                <span>👥 Mess Groups</span>
              </button>

              <span className="text-xs text-slate-400 font-bold font-mono">
                {filtered.length} Parties
              </span>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead className="bg-slate-50/90 border-b border-slate-200">
                <tr>
                  <th className="px-5 py-3.5 font-bold text-slate-600 text-xs uppercase tracking-wider">Customer Name</th>
                  <th className="px-5 py-3.5 font-bold text-slate-600 text-xs uppercase tracking-wider">Contact & CPR</th>
                  <th className="px-5 py-3.5 font-bold text-slate-600 text-xs uppercase tracking-wider">NFC Card ID</th>
                  <th className="px-4 py-3.5 font-bold text-slate-600 text-xs uppercase tracking-wider text-right">Personal Tab</th>
                  <th className="px-4 py-3.5 font-bold text-slate-600 text-xs uppercase tracking-wider text-right">Mess Share</th>
                  <th className="px-4 py-3.5 font-bold text-slate-600 text-xs uppercase tracking-wider text-center">Card Deposit</th>
                  <th className="px-5 py-3.5 font-bold text-slate-600 text-xs uppercase tracking-wider text-right">Total Due</th>
                  <th className="px-5 py-3.5 font-bold text-slate-600 text-xs uppercase tracking-wider text-center">Aging & Risk</th>
                  <th className="px-5 py-3.5 font-bold text-slate-600 text-xs uppercase tracking-wider text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {filtered.map((customer) => {
                  const balance = Number(customer.currentBalance || 0);
                  const limit = Number(customer.creditLimit) > 0 ? Number(customer.creditLimit) : 30.0;
                  const isStale = customer.isStale || (balance > 0 && customer.daysSinceLastPayment > 45);
                  const isOver = customer.isOverLimit !== undefined ? customer.isOverLimit : balance > limit;
                  const phoneDigits = formatPhoneForWhatsApp(customer.phone);

                  const personalBal = Number(customer.personalBalance !== undefined ? customer.personalBalance : (customer.personal_balance !== undefined ? customer.personal_balance : 0));
                  const messShare = Number(customer.messShare !== undefined ? customer.messShare : (customer.mess_share !== undefined ? customer.mess_share : 0));
                  const depAmt = Number(customer.card_deposit_amount ?? customer.depositAmount ?? 0);
                  const depStatus = String(customer.card_deposit_status || customer.depositStatus || 'NONE').toUpperCase();
                  const isDepInCredit = depStatus === 'IN_CREDIT' || depStatus === 'DEFERRED_CREDIT' || depStatus === 'DEFERRED_PAYDAY' || Boolean(customer.depositInCredit);
                  const isDepHeld = depStatus === 'HELD' || depStatus === 'PAID' || depStatus === 'CUSTODIAL' || (depAmt > 0 && !isDepInCredit && depStatus !== 'REFUNDED');

                  return (
                    <tr
                      key={customer.id}
                      className={`transition-colors ${isStale ? 'bg-rose-50/40 hover:bg-rose-50/70' : 'even:bg-slate-50/50 hover:bg-blue-50/60'
                        }`}
                    >
                      {/* Name & Batch (Click to View Statement) */}
                      <td
                        className="px-5 py-3.5 cursor-pointer group"
                        onClick={() => viewStatement(customer)}
                        title="Click to view full Khata statement ledger"
                      >
                        <div className="font-bold text-slate-900 group-hover:text-blue-600 transition-colors flex items-center gap-2 flex-wrap">
                          <span className="underline decoration-slate-300 group-hover:decoration-blue-500 underline-offset-4">{customer.name}</span>
                          {customer.batchNo && (
                            <span className="text-[10px] bg-slate-200 text-slate-700 px-2 py-0.5 rounded uppercase tracking-wider font-extrabold no-underline">
                              {customer.batchNo}
                            </span>
                          )}
                          {(customer.messName || customer.mess_name) && (
                            <span className="inline-flex items-center gap-1 text-[10px] bg-indigo-50 text-indigo-700 border border-indigo-200 px-2 py-0.5 rounded-full font-bold no-underline">
                              <Users size={11} /> {customer.messName || customer.mess_name}
                            </span>
                          )}
                        </div>
                        {customer.description && (
                          <div className="text-xs text-slate-400 truncate max-w-xs mt-0.5" title={customer.description}>
                            {customer.description}
                          </div>
                        )}
                      </td>

                      {/* Phone & CPR */}
                      <td className="px-5 py-3.5 text-slate-600">
                        <div className="text-sm font-medium">{customer.phone || <span className="text-slate-300">No phone</span>}</div>
                        {customer.cpr && (
                          <div className="text-xs text-slate-400 font-mono mt-0.5">CPR: {customer.cpr}</div>
                        )}
                      </td>

                      {/* NFC Card UID */}
                      <td className="px-5 py-3.5 font-mono text-xs">
                        {customer.cardUid ? (
                          <span className="bg-blue-50 text-blue-700 px-2.5 py-1 rounded-md font-bold border border-blue-200 whitespace-nowrap">
                            💳 {customer.cardUid}
                          </span>
                        ) : (
                          <span className="text-slate-300 italic">Unlinked</span>
                        )}
                      </td>

                      {/* Personal Tab (Entity 1) */}
                      <td className="px-4 py-3.5 text-right font-mono tabular-nums whitespace-nowrap">
                        <div className="font-extrabold text-slate-800">
                          BD {personalBal.toFixed(3)}
                        </div>
                      </td>

                      {/* Mess Share (Entity 2) */}
                      <td className="px-4 py-3.5 text-right font-mono tabular-nums whitespace-nowrap">
                        <div className={`font-extrabold ${messShare > 0 ? 'text-indigo-700' : 'text-slate-400'}`}>
                          BD {messShare.toFixed(3)}
                        </div>
                      </td>

                      {/* Card Deposit (Entity 3) */}
                      <td className="px-4 py-3.5 text-center whitespace-nowrap">
                        <div className="font-mono font-bold text-slate-800">
                          BD {depAmt.toFixed(3)}
                        </div>
                        <div className="text-[10px] font-black uppercase tracking-wider mt-0.5">
                          {isDepInCredit ? (
                            <span className="text-amber-800 font-bold">Credit Deposit</span>
                          ) : isDepHeld ? (
                            <span className="text-emerald-800 font-bold">Deposited</span>
                          ) : (
                            <span className="text-slate-400">No Deposit</span>
                          )}
                        </div>
                      </td>

                      {/* Total Outstanding Due */}
                      <td className="px-5 py-3.5 text-right font-mono tabular-nums whitespace-nowrap">
                        <div className={`font-black text-lg ${balance > 0 ? 'text-rose-600' : 'text-emerald-600'}`}>
                          BD {balance.toFixed(3)}
                        </div>
                        <div className="text-[11px] text-slate-400 mt-0.5 font-sans font-medium">
                          Limit: <span className="font-mono">BD {limit.toFixed(3)}</span>
                          {isOver && (
                            <span className="ml-1 text-[10px] font-black bg-amber-100 text-amber-800 px-1 rounded">
                              EXCEEDED
                            </span>
                          )}
                        </div>
                      </td>

                      {/* Engine 6: 3-Tier Debt Aging & Risk */}
                      <td className="px-5 py-3.5 text-center whitespace-nowrap">
                        {balance <= 0 ? (
                          <span className="px-2.5 py-1 rounded-full text-xs font-bold bg-slate-100 text-slate-700 border border-slate-200">
                            🟢 Cleared (Zero Debt)
                          </span>
                        ) : (() => {
                          const days = Number(customer.maxDebtAgeDays ?? customer.daysSinceLastPayment ?? 0);
                          const risk = String(customer.agingRisk || '').toUpperCase();
                          if (risk === 'DELINQUENT' || risk === 'CRITICAL' || days > 60) {
                            return (
                              <div className="inline-flex flex-col items-center">
                                <span className="px-2.5 py-1 rounded-full text-xs font-black bg-red-100 text-red-800 border border-red-300 flex items-center gap-1 shadow-2xs">
                                  <span className="w-2 h-2 rounded-full bg-red-600 animate-pulse" />
                                  🔴 Delinquent ({days}d)
                                </span>
                                <span className="text-[10px] text-red-600 font-bold mt-0.5">High Risk (&gt;60d)</span>
                              </div>
                            );
                          }
                          if (risk === 'WARNING' || days > 30) {
                            return (
                              <div className="inline-flex flex-col items-center">
                                <span className="px-2.5 py-1 rounded-full text-xs font-black bg-amber-100 text-amber-900 border border-amber-300 flex items-center gap-1 shadow-2xs">
                                  <span className="w-2 h-2 rounded-full bg-amber-500" />
                                  🟡 Warning ({days}d)
                                </span>
                                <span className="text-[10px] text-amber-700 font-bold mt-0.5">Approaching Due</span>
                              </div>
                            );
                          }
                          return (
                            <div className="inline-flex flex-col items-center">
                              <span className="px-2.5 py-1 rounded-full text-xs font-bold bg-emerald-100 text-emerald-800 border border-emerald-300 flex items-center gap-1 shadow-2xs">
                                <span className="w-2 h-2 rounded-full bg-emerald-500" />
                                🟢 Current ({days}d)
                              </span>
                              <span className="text-[10px] text-emerald-600 font-bold mt-0.5">Healthy Tab</span>
                            </div>
                          );
                        })()}
                      </td>

                      {/* Action Hub: 1-Click WhatsApp + Statement + Bad Debt Write-Off */}
                      <td className="px-5 py-3.5 text-right whitespace-nowrap">
                        <div className="flex items-center justify-end gap-2">

                          {/* Idea 1: 1-Click WhatsApp Reminder with Fawri+ & Digital Statement */}
                          {balance > 0 && phoneDigits ? (
                            <a
                              href={`https://wa.me/${phoneDigits}?text=${encodeURIComponent(
                                buildFawriPlusWhatsAppReminder(customer.name, customer.id, balance)
                              )}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="px-2.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg flex items-center gap-1.5 font-bold text-xs shadow-xs transition-transform active:scale-95 cursor-pointer"
                              title="Send 1-Click WhatsApp reminder with Fawri+ settlement details and live digital statement"
                            >
                              <MessageCircle size={14} className="fill-white/20" /> WhatsApp
                            </a>
                          ) : null}

                          {/* Receive Payment / Settle Button */}
                          {balance > 0 && (
                            <button
                              onClick={() => {
                                setSettleCustomer(customer);
                                setSettleAmount(balance.toFixed(3));
                                setSettleMethod('CASH');
                              }}
                              className="text-xs bg-emerald-600 hover:bg-emerald-700 text-white px-3 py-1.5 rounded-lg font-bold transition-all cursor-pointer active:scale-95 shadow-2xs flex items-center gap-1"
                              title="Receive Payment / Settle Khata Balance"
                            >
                              <span>💳 Settle</span>
                            </button>
                          )}

                          {/* View Statement Button */}
                          <button
                            onClick={() => viewStatement(customer)}
                            className="text-xs bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 px-3 py-1.5 rounded-lg font-bold transition-all cursor-pointer active:scale-95 shadow-2xs flex items-center gap-1"
                            title="View full statement, bills, and void mistakes"
                          >
                            <Receipt size={13} />
                            <span>Statement</span>
                          </button>

                          {/* Change / Adjust Balance Button */}
                          <button
                            onClick={() => openAdjustBalanceModal(customer)}
                            className="text-xs bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-300 px-2.5 py-1.5 rounded-lg font-bold transition-all cursor-pointer active:scale-95 shadow-2xs flex items-center gap-1"
                            title="Directly change or adjust Khata balance with Manager PIN"
                          >
                            <Sliders size={13} />
                            <span>Adjust</span>
                          </button>

                          {/* Mess Split Button */}
                          {(customer.messName || customer.mess_name || customer.mess_id) && (
                            <button
                              onClick={() => viewStatement(customer, true)}
                              className="text-xs bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 px-2.5 py-1.5 rounded-lg font-bold transition-all cursor-pointer active:scale-95 shadow-2xs flex items-center gap-1"
                              title={`View Mess Split Statement for ${customer.messName || customer.mess_name || 'Mess'}`}
                            >
                              <Users size={12} />
                              <span>Mess Split</span>
                            </button>
                          )}

                          {/* Stale Debt Write-Off Action */}
                          {isStale && balance > 0 && (
                            <button
                              onClick={() => {
                                setWriteOffCustomer(customer);
                                setWriteOffPin('');
                                setWriteOffReason(`Uncollectible debt > ${customer.daysSinceLastPayment || 45} days overdue`);
                              }}
                              className="text-xs bg-rose-100 hover:bg-rose-200 text-rose-800 border border-rose-300 px-2.5 py-1.5 rounded-lg font-bold transition-colors cursor-pointer active:scale-95 shadow-2xs"
                              title="Write off uncollectible debt to expense ledger"
                            >
                              Write-Off
                            </button>
                          )}

                          {/* Khata Customer Delete Option (Requires Balance == 0 and Manager PIN) */}
                          <button
                            onClick={() => handleDeleteCustomerClick(customer)}
                            disabled={balance > 0.001}
                            className={`text-xs px-2.5 py-1.5 rounded-lg font-bold transition-all flex items-center gap-1 shadow-2xs ${balance > 0.001
                                ? 'bg-slate-100 text-slate-300 border border-slate-200 cursor-not-allowed opacity-50'
                                : 'bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 cursor-pointer active:scale-95'
                              }`}
                            title={
                              balance > 0.001
                                ? `Cannot delete: Customer has an outstanding balance of BD ${balance.toFixed(3)}. Settle to BD 0.000 first.`
                                : 'Delete Khata customer (requires Manager PIN authorization)'
                            }
                          >
                            <Trash2 size={13} />
                            <span>Delete</span>
                          </button>

                        </div>
                      </td>
                    </tr>
                  );
                })}

                {filtered.length === 0 && (
                  <tr>
                    <td colSpan={6} className="text-center py-12 text-slate-400 font-bold">
                      No credit customers found{search ? ` matching "${search}"` : ''}.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
        </>
      )}

      {/* Bad Debt Write-Off Confirmation Dialog */}
      {writeOffCustomer && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-4 animate-in fade-in">
          <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full p-6 space-y-4 border border-rose-200">
            <div className="flex justify-between items-start">
              <div className="flex items-center gap-2 text-rose-600">
                <ShieldAlert size={24} />
                <h3 className="text-lg font-bold text-slate-900">Write-Off Bad Debt</h3>
              </div>
              <button onClick={() => setWriteOffCustomer(null)} className="p-1 text-slate-400 hover:text-slate-600">
                <X size={20} />
              </button>
            </div>

            <p className="text-xs text-slate-600">
              Writing off balances closes the customer's outstanding Khata balance and records an audit-compliant <strong>Business Bad Debt Expense</strong> for P&L tax offset.
            </p>

            <div className="bg-rose-50 p-3.5 rounded-xl border border-rose-200 text-sm">
              <div className="flex justify-between font-bold text-slate-800">
                <span>Customer:</span>
                <span>{writeOffCustomer.name}</span>
              </div>
              <div className="flex justify-between font-bold text-rose-700 mt-1">
                <span>Write-Off Amount:</span>
                <span className="font-mono text-base">BD {writeOffCustomer.currentBalance.toFixed(3)}</span>
              </div>
              <div className="flex justify-between text-xs text-slate-500 mt-1">
                <span>Days Overdue:</span>
                <span>{writeOffCustomer.daysSinceLastPayment ?? 46} Days</span>
              </div>
            </div>

            <div>
              <label className="block text-xs font-bold uppercase text-slate-500 mb-1">Reason / Reference</label>
              <input
                type="text"
                value={writeOffReason}
                onChange={(e) => setWriteOffReason(e.target.value)}
                className="w-full text-xs p-2.5 bg-slate-50 border border-slate-300 rounded-lg outline-none font-medium"
              />
            </div>

            <div>
              <label className="block text-xs font-bold uppercase text-slate-700 mb-1">Enter Manager PIN *</label>
              <input
                type="password"
                maxLength={4}
                value={writeOffPin}
                onChange={(e) => setWriteOffPin(e.target.value)}
                placeholder="••••"
                className="w-full text-center text-xl tracking-widest font-mono p-2.5 bg-white border-2 border-slate-300 rounded-lg outline-none focus:border-rose-500"
              />
            </div>

            <div className="flex gap-2 pt-2">
              <button
                type="button"
                onClick={() => setWriteOffCustomer(null)}
                className="flex-1 py-2.5 border border-slate-300 text-slate-700 font-bold rounded-xl text-xs hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleExecuteWriteOff}
                disabled={isWritingOff || writeOffPin.length < 4}
                className="flex-1 py-2.5 bg-rose-600 hover:bg-rose-700 text-white font-bold rounded-xl text-xs disabled:opacity-50 shadow-sm"
              >
                {isWritingOff ? 'Recording...' : 'Confirm Write-Off'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Manager Authorization Delete Customer Modal */}
      {deletingCustomer && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 z-50 animate-in fade-in">
          <div className="bg-white rounded-2xl max-w-sm w-full p-6 shadow-2xl border border-slate-200 space-y-4">
            <div className="flex items-center justify-between pb-3 border-b">
              <h3 className="font-black text-rose-700 flex items-center gap-2 text-base">
                <Trash2 size={20} className="text-rose-600" />
                <span>Delete Khata Customer</span>
              </h3>
              <button
                type="button"
                onClick={() => setDeletingCustomer(null)}
                className="w-7 h-7 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-500 flex items-center justify-center font-bold cursor-pointer"
              >
                <X size={16} />
              </button>
            </div>

            <div className="bg-slate-50 p-3.5 rounded-xl border border-slate-200 text-xs space-y-2">
              <div className="flex justify-between font-bold text-slate-800">
                <span>Customer:</span>
                <span className="font-extrabold">{deletingCustomer.name}</span>
              </div>
              <div className="flex justify-between font-bold text-emerald-700">
                <span>Account Balance:</span>
                <span className="font-mono bg-emerald-100 text-emerald-800 px-2 py-0.5 rounded font-black">
                  BD {Number(deletingCustomer.currentBalance || deletingCustomer.balance || 0).toFixed(3)} (PAID IN FULL)
                </span>
              </div>
              {deletingCustomer.cardUid && (
                <div className="flex justify-between text-slate-500 font-mono">
                  <span>Linked NFC Card:</span>
                  <span className="font-bold text-slate-700">{deletingCustomer.cardUid} (Will Unbind)</span>
                </div>
              )}
            </div>

            <p className="text-xs text-slate-500 font-medium">
              Supermarket security policy requires <strong>Manager PIN authorization</strong> to permanently archive or delete a settled credit account.
            </p>

            <div>
              <label className="block text-xs font-bold uppercase text-slate-700 mb-1">
                Enter Manager PIN *
              </label>
              <input
                type="password"
                maxLength={4}
                autoFocus
                value={deleteManagerPin}
                onChange={(e) => {
                  setDeleteManagerPin(e.target.value);
                  setDeletePinError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && deleteManagerPin.length >= 4) {
                    handleConfirmDeleteCustomer();
                  }
                }}
                placeholder="••••"
                className="w-full text-center text-2xl tracking-widest font-mono p-2.5 bg-white border-2 border-slate-300 rounded-xl outline-none focus:border-rose-500"
              />
              {deletePinError && (
                <p className="text-xs text-rose-600 font-bold mt-1.5 flex items-center gap-1">
                  <AlertCircle size={13} /> {deletePinError}
                </p>
              )}
            </div>

            <div className="flex gap-2 pt-2">
              <button
                type="button"
                onClick={() => setDeletingCustomer(null)}
                className="flex-1 py-2.5 border border-slate-300 text-slate-700 font-bold rounded-xl text-xs hover:bg-slate-50 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmDeleteCustomer}
                disabled={isDeletingCustomer || deleteManagerPin.length < 4}
                className="flex-1 py-2.5 bg-rose-600 hover:bg-rose-700 text-white font-bold rounded-xl text-xs disabled:opacity-50 shadow-sm cursor-pointer flex items-center justify-center gap-1.5"
              >
                <Trash2 size={14} />
                <span>{isDeletingCustomer ? 'Authorizing...' : 'Authorize & Delete'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Register New Khata Customer Modal (With Previous Book Balance) */}
      {showAddCustomerModal && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 z-50 animate-in fade-in">
          <div className="bg-white rounded-3xl max-w-lg w-full p-6 sm:p-7 shadow-2xl border border-slate-200 flex flex-col max-h-[90vh]">
            <div className="flex justify-between items-start pb-4 border-b border-slate-100">
              <div>
                <h3 className="text-xl font-black text-slate-900 flex items-center gap-2">
                  <UserPlus className="text-blue-600" size={22} />
                  <span>Register Khata Customer</span>
                </h3>
                <p className="text-xs text-slate-500 font-medium mt-1">
                  Enrolls a new credit customer and migrates existing paper book balances into their live ledger.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowAddCustomerModal(false)}
                className="w-8 h-8 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-500 flex items-center justify-center font-bold"
              >
                <X size={18} />
              </button>
            </div>

            <form onSubmit={handleCreateCustomer} className="mt-4 space-y-4 overflow-y-auto pr-1 flex-1">
              {/* Row 1: Name & Phone */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="sm:col-span-2">
                  <label className="block text-xs font-bold text-slate-700 uppercase mb-1">
                    Customer Full Name *
                  </label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. Mohammed Bucheeri"
                    value={newCustForm.name}
                    onChange={(e) => setNewCustForm({ ...newCustForm, name: e.target.value })}
                    className="w-full px-3.5 py-2.5 border-2 border-slate-200 rounded-xl text-sm font-semibold focus:border-blue-500 outline-none transition-colors"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 uppercase mb-1">
                    Mobile Number
                  </label>
                  <input
                    type="tel"
                    placeholder="+973 XXXXXXXX"
                    value={newCustForm.phone}
                    onChange={(e) => setNewCustForm({ ...newCustForm, phone: e.target.value })}
                    className="w-full px-3.5 py-2.5 border-2 border-slate-200 rounded-xl text-sm font-mono focus:border-blue-500 outline-none transition-colors"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 uppercase mb-1">
                    CPR Number
                  </label>
                  <input
                    type="text"
                    maxLength={9}
                    placeholder="XXXXXXXXX"
                    value={newCustForm.cpr}
                    onChange={(e) => setNewCustForm({ ...newCustForm, cpr: e.target.value })}
                    className="w-full px-3.5 py-2.5 border-2 border-slate-200 rounded-xl text-sm font-mono focus:border-blue-500 outline-none transition-colors"
                  />
                </div>
              </div>

              {/* Row 2: NFC Card UID & Credit Limit */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 uppercase mb-1">
                    NFC Card ID (Optional)
                  </label>
                  <input
                    type="text"
                    placeholder="e.g. 04:A2:3B:11"
                    value={newCustForm.cardUid}
                    onChange={(e) => setNewCustForm({ ...newCustForm, cardUid: e.target.value.toUpperCase() })}
                    className="w-full px-3.5 py-2.5 border-2 border-slate-200 rounded-xl text-sm font-mono uppercase focus:border-blue-500 outline-none transition-colors"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 uppercase mb-1">
                    Credit Limit (BD)
                  </label>
                  <input
                    type="number"
                    step="5"
                    min="1"
                    placeholder="30.000"
                    value={newCustForm.creditLimit}
                    onChange={(e) => setNewCustForm({ ...newCustForm, creditLimit: e.target.value })}
                    className="w-full px-3.5 py-2.5 border-2 border-slate-200 rounded-xl text-sm font-bold font-mono focus:border-blue-500 outline-none transition-colors"
                  />
                </div>
              </div>

              {/* Row 3: Previous Book Balance (HIGHLIGHTED) */}
              <div className="p-4 bg-rose-50/80 border-2 border-rose-200 rounded-2xl space-y-2">
                <div className="flex items-center justify-between">
                  <label className="block text-xs font-black text-rose-900 uppercase tracking-wider">
                    📖 Previous Book Balance he has in our book (BD)
                  </label>
                  <span className="text-[10px] font-bold uppercase bg-rose-200 text-rose-800 px-2 py-0.5 rounded-full">
                    Opening Debt
                  </span>
                </div>
                <div className="relative flex items-center">
                  <span className="absolute left-3.5 font-bold text-rose-600 text-base">BD</span>
                  <input
                    type="number"
                    step="0.005"
                    min="0"
                    placeholder="0.000 (Existing balance in paper register)"
                    value={newCustForm.previousBalance}
                    onChange={(e) => setNewCustForm({ ...newCustForm, previousBalance: e.target.value })}
                    className="w-full pl-12 pr-4 py-2.5 bg-white border-2 border-rose-300 rounded-xl text-base font-black font-mono text-rose-700 outline-none focus:border-rose-500 shadow-2xs"
                  />
                </div>
                <p className="text-[11px] text-rose-800 font-medium">
                  If this customer already owes money recorded in the physical shop notebook, enter the balance here. It will immediately generate an <strong>Opening Balance</strong> entry in their Khata ledger.
                </p>
              </div>

              {/* Row 4: Notes / Migration Reference */}
              <div>
                <label className="block text-xs font-bold text-slate-700 uppercase mb-1">
                  Notes / Physical Book Reference
                </label>
                <textarea
                  rows={2}
                  placeholder="e.g. Migrated from physical store paper ledger Page 42..."
                  value={newCustForm.description}
                  onChange={(e) => setNewCustForm({ ...newCustForm, description: e.target.value })}
                  className="w-full px-3.5 py-2 border-2 border-slate-200 rounded-xl text-sm focus:border-blue-500 outline-none transition-colors resize-none"
                />
              </div>

              {/* Action Buttons */}
              <div className="pt-3 flex items-center justify-end gap-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setShowAddCustomerModal(false)}
                  className="px-4 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl font-bold text-sm cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={!newCustForm.name.trim() || isCreatingCustomer}
                  className="px-6 py-2.5 bg-blue-600 hover:bg-blue-700 disabled:bg-blue-300 text-white rounded-xl font-bold text-sm cursor-pointer shadow-sm active:scale-95 transition-all flex items-center gap-2"
                >
                  {isCreatingCustomer ? (
                    <>
                      <RefreshCw className="animate-spin" size={16} /> Creating...
                    </>
                  ) : (
                    <>
                      <Check size={16} /> Register Khata Party
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Settle Customer Khata Balance Modal */}
      {settleCustomer && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 z-50 animate-in fade-in">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl border border-slate-200">
            <div className="flex justify-between items-center mb-4">
              <h3 className="text-xl font-black text-slate-800 flex items-center gap-2">
                <span>Receive Khata Payment</span>
              </h3>
              <button
                onClick={() => setSettleCustomer(null)}
                className="text-slate-400 hover:text-slate-600 p-1 rounded-lg cursor-pointer"
              >
                <X size={20} />
              </button>
            </div>

            <div className="bg-slate-50 p-4 rounded-xl border border-slate-200 mb-4">
              <div className="font-bold text-slate-900 text-base">{settleCustomer.name}</div>
              <div className="text-xs text-slate-500 font-mono mt-0.5">{settleCustomer.phone || 'No phone'}</div>
              <div className="mt-2 flex justify-between items-center border-t border-slate-200 pt-2">
                <span className="text-xs text-slate-500 font-bold uppercase">Current Outstanding:</span>
                <span className="text-lg font-black text-red-600 font-mono">
                  BD {Number(settleCustomer.currentBalance || 0).toFixed(3)}
                </span>
              </div>
            </div>

            <div className="space-y-4">
              <div>
                <label className="block text-xs font-bold text-slate-700 uppercase mb-1">
                  Payment Method
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setSettleMethod('CASH')}
                    className={`py-2 px-3 rounded-xl font-bold text-xs transition-all cursor-pointer flex items-center justify-center gap-1.5 ${settleMethod === 'CASH'
                        ? 'bg-emerald-600 text-white shadow-xs'
                        : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                      }`}
                  >
                    <span>💵 Cash</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setSettleMethod('BENEFIT_PAY')}
                    className={`py-2 px-3 rounded-xl font-bold text-xs transition-all cursor-pointer flex items-center justify-center gap-1.5 ${settleMethod === 'BENEFIT_PAY'
                        ? 'bg-red-600 text-white shadow-xs'
                        : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                      }`}
                  >
                    <span>📱 BenefitPay</span>
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 uppercase mb-1">
                  Amount Paying (BD)
                </label>
                <div className="flex gap-2 mb-2">
                  <button
                    type="button"
                    onClick={() => setSettleAmount(Number(settleCustomer.currentBalance || 0).toFixed(3))}
                    className="px-2.5 py-1 bg-amber-100 text-amber-900 font-bold text-xs rounded-lg hover:bg-amber-200 cursor-pointer"
                  >
                    Full Balance
                  </button>
                  <button
                    type="button"
                    onClick={() => setSettleAmount((Number(settleCustomer.currentBalance || 0) / 2).toFixed(3))}
                    className="px-2.5 py-1 bg-slate-100 text-slate-700 font-bold text-xs rounded-lg hover:bg-slate-200 cursor-pointer"
                  >
                    50% Partial
                  </button>
                </div>
                <input
                  type="number"
                  step="0.001"
                  value={settleAmount}
                  onChange={(e) => setSettleAmount(e.target.value)}
                  placeholder="0.000"
                  className="w-full text-2xl font-black font-mono p-3 bg-white border-2 border-slate-300 rounded-xl outline-none focus:border-emerald-500 transition-all"
                />
                {(() => {
                  const amt = parseFloat(settleAmount || '0');
                  const curBal = Number(settleCustomer.currentBalance || 0);
                  const leftover = Number((curBal - amt).toFixed(3));
                  if (amt > 0 && leftover > 0 && leftover <= 0.500) {
                    return (
                      <div className="mt-3 p-3 bg-amber-50 border-2 border-amber-300 rounded-xl flex items-center justify-between shadow-xs">
                        <div className="flex items-center gap-2">
                          <Sparkles className="text-amber-600 shrink-0" size={18} />
                          <div>
                            <div className="text-xs font-black text-amber-950">
                              Leftover Micro-Balance: <span className="font-mono text-rose-600">BD {leftover.toFixed(3)}</span> ({Math.round(leftover * 1000)} fils)
                            </div>
                            <div className="text-[11px] text-amber-800 font-medium">
                              Waive as Baqala Goodwill Discount so customer account clears cleanly?
                            </div>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => setSettleForgiveGoodwill(!settleForgiveGoodwill)}
                          className={`px-3 py-1.5 rounded-lg font-bold text-xs flex items-center gap-1.5 transition-all cursor-pointer ${
                            settleForgiveGoodwill
                              ? 'bg-emerald-600 text-white shadow-xs'
                              : 'bg-white border border-amber-400 text-amber-900 hover:bg-amber-100'
                          }`}
                        >
                          {settleForgiveGoodwill ? '✓ Waived (0.000 BD)' : '✨ Forgive & Clear'}
                        </button>
                      </div>
                    );
                  }
                  return null;
                })()}
              </div>

              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setSettleCustomer(null)}
                  className="flex-1 py-3 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold rounded-xl text-sm transition-all cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleExecuteSettle}
                  disabled={isSettling || !settleAmount || parseFloat(settleAmount) <= 0}
                  className="flex-1 py-3 bg-emerald-600 hover:bg-emerald-700 text-white font-bold rounded-xl text-sm transition-all cursor-pointer disabled:opacity-50 shadow-sm flex items-center justify-center gap-1.5"
                >
                  {isSettling ? 'Recording...' : 'Confirm Payment'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Customer Statement Modal */}
      {statementCustomer && (
        <div
          onClick={() => setStatementCustomer(null)}
          style={{
            position: 'fixed',
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            width: '100vw',
            height: '100vh',
            backgroundColor: 'rgba(15, 23, 42, 0.65)',
            zIndex: 9999,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '24px',
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              backgroundColor: '#ffffff',
              borderRadius: '20px',
              maxWidth: '1200px',
              width: '96vw',
              maxHeight: '90vh',
              display: 'flex',
              flexDirection: 'column',
              boxShadow: '0 25px 50px -12px rgba(0,0,0,0.35)',
              overflow: 'hidden',
            }}
          >
            {/* Modal Header */}
            <div
              style={{
                padding: '16px 24px',
                borderBottom: '1px solid #e2e8f0',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                backgroundColor: '#f8fafc',
                flexWrap: 'wrap',
                gap: '12px'
              }}
            >
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <Receipt size={22} className="text-emerald-600" />
                  <h3 style={{ fontSize: '18px', fontWeight: 'bold', color: '#0f172a', margin: 0 }}>
                    {statementTab === 'MESS' && (statementMessGroup || statementCustomer.messName || statementCustomer.mess_name)
                      ? `Mess Statement: ${statementMessGroup?.group_name || statementCustomer.messName || statementCustomer.mess_name || 'Mess Group'}`
                      : `Khata Statement: ${statementCustomer.name}`}
                  </h3>
                  <span className="text-[11px] bg-rose-100 text-rose-800 border border-rose-300 px-2 py-0.5 rounded-full font-black">
                    🛡️ Void & Bill Actions Active (PIN: 9999)
                  </span>
                  {(statementMessGroup || statementCustomer.messName || statementCustomer.mess_name || statementCustomer.mess_id) && (
                    <span className="text-[11px] bg-indigo-100 text-indigo-700 px-2 py-0.5 rounded-full font-bold">
                      👥 {statementMessGroup?.group_name || statementCustomer.messName || statementCustomer.mess_name || 'Mess Camp'}
                    </span>
                  )}
                </div>
                <p style={{ fontSize: '13px', color: '#64748b', margin: '4px 0 0 0', display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
                  <span>Customer: <strong>{statementCustomer.name}</strong></span>
                  <span>•</span>
                  <span>Card UID: <strong>{statementCustomer.cardUid || 'None'}</strong></span>
                  <span>•</span>
                  <span>Personal Tab: <strong className="text-slate-800">BD {Number(statementCustomer.personalBalance ?? 0).toFixed(3)}</strong></span>
                  <span>•</span>
                  <span>Card Deposit: <strong className={
                    (statementCustomer.card_deposit_status === 'IN_CREDIT' || statementCustomer.card_deposit_status === 'DEFERRED_CREDIT' || statementCustomer.card_deposit_status === 'DEFERRED_PAYDAY' || Boolean(statementCustomer.depositInCredit) || (Number(statementCustomer.card_deposit_amount || 0) > 0 && statementCustomer.card_deposit_status !== 'HELD' && statementCustomer.card_deposit_status !== 'REFUNDED'))
                      ? 'text-amber-800'
                      : (statementCustomer.card_deposit_status === 'HELD' || (Number(statementCustomer.card_deposit_amount || 0) > 0 && statementCustomer.card_deposit_status !== 'REFUNDED'))
                        ? 'text-emerald-800'
                        : 'text-slate-400'
                  }>
                    BD {Number(statementCustomer.card_deposit_amount ?? 0).toFixed(3)} ({
                      (statementCustomer.card_deposit_status === 'IN_CREDIT' || statementCustomer.card_deposit_status === 'DEFERRED_CREDIT' || statementCustomer.card_deposit_status === 'DEFERRED_PAYDAY' || Boolean(statementCustomer.depositInCredit) || (Number(statementCustomer.card_deposit_amount || 0) > 0 && statementCustomer.card_deposit_status !== 'HELD' && statementCustomer.card_deposit_status !== 'REFUNDED'))
                        ? 'Credit Deposit'
                        : (statementCustomer.card_deposit_status === 'HELD')
                          ? 'Deposited'
                          : 'No Deposit'
                    })
                  </strong></span>
                  <span>•</span>
                  <span>
                    {statementTab === 'MESS' && statementMessGroup ? 'Camp Total Debt: ' : 'Total Account Due: '}
                    <strong style={{ color: '#dc2626' }}>
                      BD {Number(statementTab === 'MESS' && statementMessGroup ? statementMessGroup.totalBalance : (statementCustomer.currentBalance || 0)).toFixed(3)}
                    </strong>
                  </span>
                </p>

                {/* Personal vs Mess Statement Tab Switcher */}
                {(statementMessGroup || statementCustomer.messName || statementCustomer.mess_name || statementCustomer.mess_id) && (
                  <div className="inline-flex mt-2 bg-slate-200 p-0.5 rounded-lg text-xs font-bold">
                    <button
                      type="button"
                      onClick={() => {
                        setStatementTab('PERSONAL');
                        setSelectedMessMemberFilter(null);
                      }}
                      className={`px-3 py-1 rounded-md transition-all cursor-pointer ${statementTab === 'PERSONAL'
                          ? 'bg-white text-slate-900 shadow-xs'
                          : 'text-slate-600 hover:text-slate-900'
                        }`}
                    >
                      👤 Personal Ledger
                    </button>
                    <button
                      type="button"
                      onClick={() => setStatementTab('MESS')}
                      className={`px-3 py-1 rounded-md transition-all cursor-pointer flex items-center gap-1 ${statementTab === 'MESS'
                          ? 'bg-indigo-600 text-white shadow-xs'
                          : 'text-slate-600 hover:text-slate-900'
                        }`}
                    >
                      <Users size={12} />
                      <span>👥 Mess Group Split</span>
                    </button>
                  </div>
                )}
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  onClick={() => openAdjustBalanceModal(statementCustomer)}
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-amber-600 hover:bg-amber-700 active:scale-95 text-white rounded-lg text-xs font-bold cursor-pointer transition-all shadow-xs"
                  title="Directly adjust or correct Khata balance with Manager PIN"
                >
                  <Sliders size={14} /> ⚙️ Adjust Balance
                </button>
                <button
                  type="button"
                  onClick={() => print58mmRemoteSunmi(statementCustomer, filteredStatement, statementTab === 'MESS', statementMessGroup)}
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-amber-500 hover:bg-amber-600 active:scale-95 text-white rounded-lg text-xs font-bold cursor-pointer transition-all shadow-xs"
                  title="Send 58mm thermal statement directly to Sunmi POS built-in printer"
                >
                  <Printer size={14} /> ⚡ Print on Sunmi POS
                </button>
                <button
                  type="button"
                  onClick={() => print58mmLocalSlip(statementCustomer, filteredStatement, statementTab === 'MESS', statementMessGroup)}
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-slate-900 hover:bg-slate-800 active:scale-95 text-white rounded-lg text-xs font-bold cursor-pointer transition-all shadow-xs"
                  title="Print official 58mm thermal receipt roll using Windows/browser printer"
                >
                  <Printer size={14} /> Print 58mm Slip
                </button>
                <button
                  onClick={() => {
                    setStatementCustomer(null);
                    setStartDate('');
                    setEndDate('');
                    setRemotePrintNotification(null);
                    setStatementMessGroup(null);
                    setSelectedMessMemberFilter(null);
                  }}
                  style={{
                    background: 'none',
                    border: 'none',
                    color: '#64748b',
                    cursor: 'pointer',
                    padding: '4px',
                    borderRadius: '6px',
                  }}
                >
                  <X size={20} />
                </button>
              </div>
            </div>

            {/* Modal Body with Date Filter Control Bar & Data Table */}
            <div style={{ padding: '20px', overflowY: 'auto', flex: 1 }} className="space-y-4">
              {remotePrintNotification && (
                <div className="bg-emerald-50 border border-emerald-300 text-emerald-800 px-4 py-2.5 rounded-xl text-xs font-bold flex items-center justify-between shadow-xs">
                  <span>{remotePrintNotification}</span>
                  <button onClick={() => setRemotePrintNotification(null)} className="text-emerald-700 font-bold ml-2">✕</button>
                </div>
              )}

              {/* Mess Camp Transparency Overview & Member Debt Breakdown */}
              {statementTab === 'MESS' && statementMessGroup && (
                <div className="bg-gradient-to-r from-indigo-950 via-slate-900 to-indigo-900 text-white p-5 rounded-2xl shadow-xl border border-indigo-800 space-y-4">
                  {/* Top Header & Fast Action Buttons */}
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-[10px] font-black uppercase tracking-wider text-indigo-300">
                          Camp Mess Group Statement
                        </span>
                        <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-indigo-500/30 text-indigo-200 border border-indigo-400/30">
                          {statementMessGroup.members?.length || 0} Members
                        </span>
                      </div>
                      <h3 className="text-lg font-black text-white mt-0.5 flex items-center gap-2">
                        <Users size={20} className="text-indigo-400" />
                        <span>{statementMessGroup.group_name}</span>
                      </h3>
                    </div>

                    <div className="flex items-center gap-2 flex-wrap">
                      {/* One-Click Split Balance Equally Across All Cards */}
                      <button
                        type="button"
                        onClick={handleRebalanceMessCards}
                        disabled={isRebalancingMess}
                        className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 active:scale-95 text-white font-bold text-xs rounded-xl transition-all shadow-sm flex items-center gap-1.5 cursor-pointer border border-indigo-400/40 disabled:opacity-50"
                        title="Distribute total camp debt equally across all member cards in the database"
                      >
                        <Scale size={14} className="text-amber-300" />
                        <span>{isRebalancingMess ? 'Splitting...' : '⚡ Split Balance to Cards'}</span>
                      </button>

                      <a
                        href={`https://wa.me/?text=${encodeURIComponent(
                          `📋 *ASKAR SUPERMARKET - MESS EXPENSE SPLIT*\n` +
                          `🏢 *Mess Group:* ${statementMessGroup.group_name}\n` +
                          `💰 *Total Camp Balance:* BD ${Number(statementMessGroup.totalBalance || 0).toFixed(3)}\n` +
                          `👥 *Members:* ${statementMessGroup.members?.length || 0}\n` +
                          `⚖️ *EQUAL SPLIT SHARE:* BD ${(statementMessGroup.equalSplitShare || (statementMessGroup.totalBalance / Math.max(1, statementMessGroup.members?.length || 1))).toFixed(3)} / member\n` +
                          `----------------------------------------\n` +
                          `*Room Members Equal Split Balances:*\n` +
                          (statementMessGroup.members || []).map((m: any) => {
                            const mEq = (m.equalSplitShare || statementMessGroup.equalSplitShare || (statementMessGroup.totalBalance / Math.max(1, statementMessGroup.members?.length || 1))).toFixed(3);
                            return `• *${m.name}*:\n  ⚖️ Equal Split Due: *BD ${mEq}*\n  🛒 Card Purchases: BD ${Number(m.currentBalance || 0).toFixed(3)} (${m.spendPercentage || 0}%)`;
                          }).join('\n') +
                          `\n----------------------------------------\n` +
                          `📲 *BenefitPay Fawri+ Settlement Coordinates:*\n` +
                          `• Registered Mobile: *+973 33843855*\n` +
                          `• Beneficiary Name: *layali sbi*\n` +
                          `• IBAN: *BH77SBIN02740045310001*\n\n` +
                          `Please settle your equal share at Askar Supermarket counter or via BenefitPay Fawri+. Thank you!`
                        )}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 active:scale-95 text-white font-bold text-xs rounded-xl transition-all shadow-sm flex items-center gap-1.5 cursor-pointer"
                        title="Share full mess debt breakdown to WhatsApp group"
                      >
                        <MessageCircle size={14} className="fill-white/20" />
                        <span>WhatsApp Group Split</span>
                      </a>
                    </div>
                  </div>

                  {/* 3 Prominent KPI Stat Cards */}
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-1">
                    <div className="bg-slate-900/80 border border-indigo-800/80 rounded-xl p-3 flex flex-col justify-between shadow-xs">
                      <div className="flex items-center justify-between text-indigo-300 text-[10px] font-bold uppercase tracking-wider">
                        <span>Total Camp Debt</span>
                        <CreditCard size={14} className="text-emerald-400" />
                      </div>
                      <div className="mt-1">
                        <span className="text-xl font-black font-mono text-emerald-400">
                          BD {Number(statementMessGroup.totalBalance || 0).toFixed(3)}
                        </span>
                        <span className="text-[10px] text-slate-400 block mt-0.5 font-medium">Collective room debt</span>
                      </div>
                    </div>

                    <div className="bg-slate-900/80 border border-emerald-500/50 rounded-xl p-3 flex flex-col justify-between shadow-xs ring-1 ring-emerald-500/20">
                      <div className="flex items-center justify-between text-emerald-300 text-[10px] font-bold uppercase tracking-wider">
                        <span>Equal Share / Card</span>
                        <Scale size={14} className="text-emerald-400" />
                      </div>
                      <div className="mt-1">
                        <span className="text-xl font-black font-mono text-emerald-300">
                          BD {(statementMessGroup.equalSplitShare || (statementMessGroup.totalBalance / Math.max(1, statementMessGroup.members?.length || 1))).toFixed(3)}
                        </span>
                        <span className="text-[10px] text-emerald-400/80 block mt-0.5 font-medium">
                          BD {Number(statementMessGroup.totalBalance || 0).toFixed(3)} ÷ {statementMessGroup.members?.length || 1} members
                        </span>
                      </div>
                    </div>

                    <div className="bg-slate-900/80 border border-indigo-800/80 rounded-xl p-3 flex flex-col justify-between shadow-xs">
                      <div className="flex items-center justify-between text-indigo-300 text-[10px] font-bold uppercase tracking-wider">
                        <span>Active Camp Cards</span>
                        <Users size={14} className="text-indigo-400" />
                      </div>
                      <div className="mt-1">
                        <span className="text-xl font-black font-mono text-white">
                          {statementMessGroup.members?.length || 0} Cards
                        </span>
                        <span className="text-[10px] text-indigo-300/80 block mt-0.5 font-medium">
                          Registered camp members
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Member Cards Splitting Balance Equally */}
                  {Array.isArray(statementMessGroup.members) && statementMessGroup.members.length > 0 && (
                    <div className="space-y-2 pt-2 border-t border-indigo-800/60">
                      <div className="flex items-center justify-between text-xs font-bold text-indigo-200 px-0.5">
                        <div className="flex items-center gap-1.5">
                          <CreditCard size={14} className="text-emerald-400" />
                          <span>Member Cards • Balance Split Equally ({statementMessGroup.members.length})</span>
                        </div>
                        {selectedMessMemberFilter ? (
                          <button
                            type="button"
                            onClick={() => setSelectedMessMemberFilter(null)}
                            className="text-amber-300 hover:underline text-[11px] font-bold cursor-pointer"
                          >
                            ✕ Showing 1 member • Click to clear filter
                          </button>
                        ) : (
                          <span className="text-[10px] text-indigo-400">Click card to filter transactions below</span>
                        )}
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 max-h-72 overflow-y-auto pr-1">
                        {statementMessGroup.members.map((m: any) => {
                          const isSelected = selectedMessMemberFilter === m.id;
                          const isMe = m.id === statementCustomer.id;
                          const memberEqShare = Number(
                            m.equalSplitShare ||
                            statementMessGroup.equalSplitShare ||
                            (statementMessGroup.totalBalance / Math.max(1, statementMessGroup.members?.length || 1))
                          );
                          const cardBalance = Number(m.currentBalance || 0);
                          const diff = Number((cardBalance - memberEqShare).toFixed(3));

                          return (
                            <div
                              key={m.id}
                              onClick={() => setSelectedMessMemberFilter(isSelected ? null : m.id)}
                              className={`p-3.5 rounded-2xl border transition-all cursor-pointer flex flex-col justify-between ${isSelected
                                  ? 'bg-gradient-to-br from-indigo-900 via-indigo-950 to-slate-900 border-emerald-400 shadow-lg ring-2 ring-emerald-400/40'
                                  : 'bg-gradient-to-br from-slate-900/95 via-indigo-950/70 to-slate-900/95 border-indigo-700/60 hover:border-emerald-500/60 hover:shadow-md'
                                }`}
                            >
                              {/* Card Header: NFC Icon + Member Name + Split Status Badge */}
                              <div className="flex items-start justify-between gap-2">
                                <div className="flex items-center gap-2">
                                  <div className="w-7 h-7 rounded-lg bg-emerald-500/20 border border-emerald-500/40 flex items-center justify-center shrink-0">
                                    <CreditCard size={15} className="text-emerald-400" />
                                  </div>
                                  <div className="min-w-0">
                                    <div className="font-bold text-white text-xs flex items-center gap-1.5 leading-tight truncate">
                                      <span className="truncate">{m.name}</span>
                                      {isMe && (
                                        <span className="text-[9px] font-black px-1.5 py-0.2 rounded bg-emerald-500/30 text-emerald-300 border border-emerald-500/40">
                                          You
                                        </span>
                                      )}
                                    </div>
                                    <span className="text-[10px] text-slate-400 font-mono block mt-0.5 truncate">
                                      {m.cardUid || m.nfcCardId ? `💳 ${m.cardUid || m.nfcCardId}` : 'Card: Linked'}
                                    </span>
                                  </div>
                                </div>

                                <span
                                  className={`text-[9px] font-black px-2 py-0.5 rounded-md border shrink-0 ${Math.abs(diff) <= 0.001
                                      ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30'
                                      : diff > 0
                                        ? 'bg-sky-500/20 text-sky-300 border-sky-500/30'
                                        : 'bg-amber-500/20 text-amber-300 border-amber-500/30'
                                    }`}
                                >
                                  {Math.abs(diff) <= 0.001
                                    ? 'Balanced'
                                    : diff > 0
                                      ? `+BD ${diff.toFixed(3)} Paid`
                                      : `-BD ${Math.abs(diff).toFixed(3)} Due`}
                                </span>
                              </div>

                              {/* Card Middle: EQUAL SPLIT DUE (Hero Box) */}
                              <div className="my-2.5 p-2 bg-indigo-950/80 rounded-xl border border-indigo-800/60 flex items-center justify-between">
                                <div>
                                  <span className="text-[10px] font-bold text-indigo-300 uppercase tracking-wider block">
                                    Equal Split Due
                                  </span>
                                  <span className="text-sm font-black font-mono text-emerald-400">
                                    BD {memberEqShare.toFixed(3)}
                                  </span>
                                </div>
                                <div className="text-right">
                                  <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">
                                    Card Spent
                                  </span>
                                  <span className="text-xs font-bold font-mono text-slate-300">
                                    BD {cardBalance.toFixed(3)}
                                  </span>
                                </div>
                              </div>

                              {/* Spend share progress bar */}
                              <div className="w-full h-1 bg-slate-950 rounded-full overflow-hidden mb-2">
                                <div
                                  className="h-full bg-emerald-400 rounded-full transition-all"
                                  style={{ width: `${Math.min(100, m.spendPercentage || 0)}%` }}
                                />
                              </div>

                              {/* Card Actions: Settle Equal Share & WhatsApp */}
                              <div className="pt-1.5 border-t border-indigo-800/40 flex items-center justify-between gap-1 flex-wrap">
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setSettleCustomer({ ...m, currentBalance: memberEqShare });
                                    setSettleAmount(memberEqShare.toFixed(3));
                                    setSettleMethod('CASH');
                                  }}
                                  className="px-2 py-1 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg text-[10px] font-bold active:scale-95 transition-all cursor-pointer flex items-center gap-1 shadow-xs"
                                  title={`Settle ${m.name}'s equal split share (BD ${memberEqShare.toFixed(3)})`}
                                >
                                  <CreditCard size={11} />
                                  <span>Settle Equal (BD {memberEqShare.toFixed(3)})</span>
                                </button>

                                {Math.abs(cardBalance - memberEqShare) > 0.001 && (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setSettleCustomer({ ...m, currentBalance: cardBalance });
                                      setSettleAmount(cardBalance.toFixed(3));
                                      setSettleMethod('CASH');
                                    }}
                                    className="px-1.5 py-1 bg-indigo-950 hover:bg-indigo-900 text-indigo-300 border border-indigo-700/50 rounded-lg text-[9px] font-medium active:scale-95 transition-all cursor-pointer"
                                    title={`Settle card purchases: BD ${cardBalance.toFixed(3)}`}
                                  >
                                    <span>Card (BD {cardBalance.toFixed(3)})</span>
                                  </button>
                                )}

                                {m.phone && (
                                  <a
                                    href={`https://wa.me/${m.phone.replace(/[^0-9]/g, '').length === 8 ? `973${m.phone.replace(/[^0-9]/g, '')}` : m.phone.replace(/[^0-9]/g, '')}?text=${encodeURIComponent(
                                      buildFawriPlusWhatsAppReminder(m.name, m.id, memberEqShare, statementMessGroup.group_name)
                                    )}`}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    onClick={(e) => e.stopPropagation()}
                                    className="p-1 bg-indigo-800 hover:bg-indigo-700 text-white rounded-lg active:scale-95 transition-all cursor-pointer"
                                    title="WhatsApp Fawri+ statement reminder"
                                  >
                                    <MessageCircle size={12} />
                                  </a>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Admin Control Bar */}
              <div className="bg-slate-50 p-4 rounded-xl border border-slate-200 flex flex-wrap justify-between items-center gap-3">
                <div className="flex items-center gap-2">
                  <h4 className="text-sm font-bold text-slate-800">
                    {statementTab === 'MESS' ? 'Mess Itemized Ledger' : 'Ledger History'}
                  </h4>
                  <span className="text-xs bg-slate-200 text-slate-700 px-2 py-0.5 rounded-full font-bold">
                    {filteredStatement.length} Entries
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-3">
                  <div className="flex items-center gap-1.5">
                    <label className="text-xs font-bold text-slate-500 uppercase">FROM</label>
                    <input
                      type="date"
                      value={startDate}
                      onChange={(e) => setStartDate(e.target.value)}
                      className="border border-slate-300 rounded-lg px-2.5 py-1 text-xs focus:border-blue-500 focus:ring-1 focus:ring-blue-500 outline-none bg-white font-medium"
                    />
                  </div>

                  <div className="flex items-center gap-1.5">
                    <label className="text-xs font-bold text-slate-500 uppercase">TO</label>
                    <input
                      type="date"
                      value={endDate}
                      onChange={(e) => setEndDate(e.target.value)}
                      className="border border-slate-300 rounded-lg px-2.5 py-1 text-xs focus:border-blue-500 focus:ring-1 focus:ring-blue-500 outline-none bg-white font-medium"
                    />
                  </div>

                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        const todayStr = new Date().toISOString().slice(0, 10);
                        setStartDate(todayStr);
                        setEndDate(todayStr);
                      }}
                      className="px-2 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-md font-bold text-[11px] transition-all cursor-pointer"
                    >
                      Today
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const now = new Date();
                        const firstDay = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().slice(0, 10);
                        const todayStr = now.toISOString().slice(0, 10);
                        setStartDate(firstDay);
                        setEndDate(todayStr);
                      }}
                      className="px-2 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-md font-bold text-[11px] transition-all cursor-pointer"
                    >
                      This Month
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const now = new Date();
                        const firstDay = new Date(now.getFullYear(), now.getMonth() - 1, 1).toISOString().slice(0, 10);
                        const lastDay = new Date(now.getFullYear(), now.getMonth(), 0).toISOString().slice(0, 10);
                        setStartDate(firstDay);
                        setEndDate(lastDay);
                      }}
                      className="px-2 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-md font-bold text-[11px] transition-all cursor-pointer"
                    >
                      Last Month
                    </button>
                  </div>

                  {(startDate || endDate) && (
                    <button
                      type="button"
                      onClick={() => { setStartDate(''); setEndDate(''); }}
                      className="text-red-600 hover:text-red-800 text-xs font-bold px-1.5 py-1 cursor-pointer transition-colors"
                    >
                      Clear Filters
                    </button>
                  )}

                  {/* Pass the FILTERED statement to 58mm thermal printer functions */}
                  <button
                    type="button"
                    onClick={() => print58mmRemoteSunmi(statementCustomer, filteredStatement, statementTab === 'MESS', statementMessGroup)}
                    className="bg-amber-500 hover:bg-amber-600 text-white text-xs font-bold py-1.5 px-3 rounded-lg shadow-xs flex items-center gap-1.5 cursor-pointer transition-all active:scale-95"
                    title="Send filtered 58mm statement to Sunmi POS printer"
                  >
                    <Printer size={13} />
                    <span>⚡ Sunmi Remote (58mm)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => print58mmLocalSlip(statementCustomer, filteredStatement, statementTab === 'MESS', statementMessGroup)}
                    className="bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold py-1.5 px-3 rounded-lg shadow-xs flex items-center gap-1.5 cursor-pointer transition-all active:scale-95"
                    title="Print filtered 58mm slip using local browser / Windows printer"
                  >
                    <Printer size={13} />
                    <span>Print 58mm Slip</span>
                  </button>
                </div>
              </div>

              {/* Manager Void & Bill Guide Notice */}
              <div className="bg-gradient-to-r from-blue-50 via-slate-50 to-rose-50 border border-slate-200 rounded-xl px-4 py-3 flex items-center justify-between gap-3 text-xs shadow-2xs flex-wrap">
                <div className="flex items-center gap-2.5 text-slate-800">
                  <div className="w-8 h-8 rounded-lg bg-rose-600 text-white flex items-center justify-center shrink-0 font-black text-sm shadow-xs">
                    ✕
                  </div>
                  <div>
                    <div className="font-black text-slate-900 flex items-center gap-2">
                      <span>Customer Statement & Mistakes Correction</span>
                      <span className="text-[10px] bg-rose-600 text-white px-1.5 py-0.5 rounded font-mono font-bold">PIN: 9999</span>
                    </div>
                    <div className="text-[11px] text-slate-600 mt-0.5">
                      Click the blue <span className="bg-blue-600 text-white font-black px-1.5 py-0.5 rounded text-[10px]">📄 Bill</span> button to inspect line items. Click the red <span className="bg-rose-600 text-white font-black px-1.5 py-0.5 rounded text-[10px]">❌ Void</span> button on any row to reverse the charge, restore customer balance, and restock inventory.
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-2 ml-auto">
                  <button
                    type="button"
                    onClick={() => openAdjustBalanceModal(statementCustomer)}
                    className="px-3 py-1.5 bg-amber-600 hover:bg-amber-700 active:scale-95 text-white rounded-lg text-xs font-bold cursor-pointer transition-all shadow-xs flex items-center gap-1"
                    title="Directly set or change total Khata balance with Manager PIN"
                  >
                    <Sliders size={13} />
                    <span>⚙️ Adjust Balance</span>
                  </button>
                  <span className="text-[11px] bg-slate-200 text-slate-700 font-bold px-2 py-1 rounded-lg">
                    {filteredStatement.length} Records
                  </span>
                </div>
              </div>

              {loadingStatement ? (
                <div style={{ padding: '40px 0', textAlign: 'center', color: '#64748b' }}>
                  Loading transactions...
                </div>
              ) : (
                /* Admin Data Table with Horizontal Scroll Protection & Wide Columns */
                <div className="bg-white rounded-xl shadow-xs overflow-x-auto border border-slate-200 w-full">
                  <table className="min-w-full divide-y divide-slate-200 text-xs">
                    <thead className="bg-slate-100 font-bold text-slate-700 uppercase tracking-wider text-[11px]">
                      <tr>
                        <th className="px-4 py-3 text-left min-w-[150px]">Date / Time</th>
                        <th className="px-4 py-3 text-left min-w-[180px]">Ref / Invoice</th>
                        {statementTab === 'MESS' && (
                          <th className="px-4 py-3 text-left min-w-[130px]">Shopper</th>
                        )}
                        <th className="px-4 py-3 text-right min-w-[120px]">Charge (+) / Paid (-)</th>
                        <th className="px-4 py-3 text-right min-w-[130px]">Running Balance</th>
                        <th className="px-4 py-3 text-center min-w-[200px] bg-rose-50/70 text-rose-900 font-black border-l border-rose-200">
                          ⚡ Actions (Bill & Void)
                        </th>
                      </tr>
                    </thead>
                    <tbody className="bg-white divide-y divide-slate-200">
                      {filteredStatement.map((tx: any) => {
                        const isPayment = tx.type === 'PAYMENT';
                        const isWriteOff = tx.type === 'WRITE_OFF';
                        const isAdjustment = tx.type === 'ADJUSTMENT';
                        const isDepositDeferred = tx.type === 'DEPOSIT_DEFERRED' || tx.subledger_type === 'DEPOSIT_DEFERRED';
                        const isDepositHeld = tx.type === 'CARD_DEPOSIT' || tx.subledger_type === 'DEPOSIT';
                        const isDepositTx = isDepositDeferred || isDepositHeld;
                        const dateStr = tx.created_at || tx.timestamp || tx.createdAt;
                        const refText = tx.reference || (isDepositTx ? (isDepositDeferred ? 'Physical Card Security Deposit (Due on Payday)' : 'Card Security Deposit (Held in Trust)') : (tx.type === 'CHARGE' ? (tx.invoiceNo || `INV-${String(tx.id).slice(0, 6)}`) : (isWriteOff ? 'Bad Debt Write-Off' : isAdjustment ? 'Balance Adjustment' : 'Cash Payment')));
                        const amtVal = Number(tx.amount ?? tx.total ?? 0);
                        const balVal = Number(tx.running_balance ?? tx.runningBalance ?? 0);
                        const shopperText = tx.shopperName || tx.memberName;
                        const isVoided = tx.status === 'VOIDED' || tx.type === 'VOIDED' || tx.is_voided || tx.isVoided || (tx.reference && String(tx.reference).startsWith('VOIDED-'));

                        return (
                          <tr key={tx.id} className={`hover:bg-slate-50 transition-colors ${isVoided ? 'bg-rose-50/50 line-through opacity-70' : ''}`}>
                            <td className="px-4 py-3 whitespace-nowrap text-xs text-slate-600 font-mono">
                              {dateStr ? new Date(dateStr).toLocaleString('en-GB') : '-'}
                            </td>
                            <td className="px-4 py-3 whitespace-nowrap text-xs font-medium text-slate-900">
                              <span className="font-mono font-bold">{refText}</span>
                              {isDepositDeferred && (
                                <span className="ml-2 text-[10px] bg-amber-100 text-amber-800 px-1.5 py-0.5 rounded font-bold">
                                  Credit Deposit
                                </span>
                              )}
                              {isDepositHeld && (
                                <span className="ml-2 text-[10px] bg-emerald-100 text-emerald-800 px-1.5 py-0.5 rounded font-bold">
                                  Deposited
                                </span>
                              )}
                              {isWriteOff && (
                                <span className="ml-2 text-[10px] bg-purple-100 text-purple-700 px-1.5 py-0.5 rounded font-bold">
                                  WRITE-OFF
                                </span>
                              )}
                              {isAdjustment && (
                                <span className="ml-2 text-[10px] bg-amber-100 text-amber-800 px-1.5 py-0.5 rounded font-bold">
                                  ADJUSTMENT
                                </span>
                              )}
                              {isVoided && (
                                <span className="ml-2 text-[10px] bg-rose-100 text-rose-700 px-1.5 py-0.5 rounded font-black border border-rose-300">
                                  VOIDED
                                </span>
                              )}
                            </td>
                            {statementTab === 'MESS' && (
                              <td className="px-4 py-3 whitespace-nowrap text-xs text-indigo-700 font-bold">
                                {shopperText ? (
                                  <span className="inline-flex items-center gap-1 bg-indigo-50 px-2 py-0.5 rounded border border-indigo-200">
                                    👤 {shopperText}
                                  </span>
                                ) : (
                                  <span className="text-slate-400 font-normal">-</span>
                                )}
                              </td>
                            )}
                            <td className={`px-4 py-3 whitespace-nowrap text-xs font-black text-right font-mono ${isDepositTx ? 'text-amber-700' : (isPayment || isWriteOff || (isAdjustment && amtVal < 0) ? 'text-emerald-600' : 'text-red-600')}`}>
                              {isDepositTx ? `BD ${amtVal.toFixed(3)}` : `${isPayment || isWriteOff || (isAdjustment && amtVal < 0) ? '-' : '+'}${Math.abs(amtVal).toFixed(3)}`}
                            </td>
                            <td className="px-4 py-3 whitespace-nowrap text-xs text-slate-900 font-black text-right font-mono">
                              {balVal.toFixed(3)}
                            </td>
                            <td className="px-4 py-3 whitespace-nowrap text-center bg-rose-50/30 border-l border-slate-200">
                              <div className="flex items-center justify-center gap-2">
                                {(tx.type === 'CHARGE' || tx.invoiceNo || tx.sale_id || (tx.reference && (tx.reference.startsWith('INV-') || tx.reference.startsWith('POS-')))) ? (
                                  <button
                                    type="button"
                                    onClick={() => openInvoiceModal(tx.invoiceNo || tx.reference, tx.sale_id || tx.id)}
                                    className="px-2.5 py-1.5 bg-blue-600 hover:bg-blue-700 active:scale-95 text-white rounded-lg text-xs font-black flex items-center gap-1.5 cursor-pointer transition-all shadow-xs"
                                    title="View itemized bill items, tax, and details"
                                  >
                                    <FileText size={13} />
                                    <span>Bill</span>
                                  </button>
                                ) : (
                                  <span className="text-slate-400 text-xs">-</span>
                                )}

                                {isVoided ? (
                                  <span className="px-2.5 py-1 bg-rose-100 text-rose-800 border border-rose-300 rounded-lg text-[10px] font-black uppercase tracking-wider">
                                    VOIDED
                                  </span>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={() => handleRequestVoid(tx, statementCustomer?.name || 'Customer')}
                                    className="px-3 py-1.5 bg-rose-600 hover:bg-rose-700 active:scale-95 text-white rounded-lg text-xs font-black flex items-center gap-1.5 cursor-pointer transition-all shadow-xs hover:shadow-md"
                                    title="Void this receipt/transaction and reverse balance with PIN 9999"
                                  >
                                    <RotateCcw size={13} />
                                    <span>Void</span>
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>

                  {filteredStatement.length === 0 && (
                    <div className="p-8 text-center text-slate-500 font-medium text-sm">
                      No records found for the selected date range.
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Itemized Bill / Invoice Viewer Modal */}
      {(selectedInvoice || loadingInvoice || invoiceError) && (
        <div
          onClick={() => { setSelectedInvoice(null); setInvoiceError(null); }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-4 animate-in fade-in"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-3xl shadow-2xl max-w-lg w-full p-6 space-y-4 border border-blue-200 max-h-[90vh] flex flex-col"
          >
            {loadingInvoice ? (
              <div className="py-12 text-center text-slate-500 font-bold flex flex-col items-center gap-3">
                <RefreshCw size={28} className="animate-spin text-blue-600" />
                <span>Loading itemized invoice details...</span>
              </div>
            ) : invoiceError ? (
              <div className="py-8 text-center space-y-3">
                <AlertCircle size={36} className="text-rose-500 mx-auto" />
                <div className="font-bold text-slate-800 text-sm">{invoiceError}</div>
                <button
                  type="button"
                  onClick={() => { setSelectedInvoice(null); setInvoiceError(null); }}
                  className="px-4 py-2 bg-slate-900 text-white rounded-xl font-bold text-xs cursor-pointer"
                >
                  Close
                </button>
              </div>
            ) : selectedInvoice ? (
              <>
                {/* Header */}
                <div className="flex justify-between items-start border-b pb-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <FileText size={20} className="text-blue-600" />
                      <h3 className="text-lg font-black text-slate-900">
                        {selectedInvoice.invoice_no || selectedInvoice.invoiceNo || 'Tax Invoice'}
                      </h3>
                      {(selectedInvoice.status === 'VOIDED' || selectedInvoice.is_voided) && (
                        <span className="text-[10px] bg-rose-100 text-rose-700 px-2 py-0.5 rounded-full font-black border border-rose-200">
                          VOIDED
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-slate-500 mt-0.5 font-medium">
                      Date: {new Date(selectedInvoice.created_at || selectedInvoice.timestamp || Date.now()).toLocaleString('en-GB')}
                    </div>
                    {selectedInvoice.terminal_id && (
                      <div className="text-[11px] text-slate-400 font-mono">
                        Terminal: {selectedInvoice.terminal_id} {selectedInvoice.cashier_name ? `• Cashier: ${selectedInvoice.cashier_name}` : ''}
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => setSelectedInvoice(null)}
                    className="w-8 h-8 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-600 flex items-center justify-center font-bold cursor-pointer"
                  >
                    <X size={16} />
                  </button>
                </div>

                {/* Items Table */}
                <div className="flex-1 overflow-y-auto space-y-2 pr-1">
                  <div className="text-xs font-bold text-slate-700 uppercase tracking-wider px-1">
                    Purchased Items ({Array.isArray(selectedInvoice.items) ? selectedInvoice.items.length : 0})
                  </div>
                  <div className="border border-slate-200 rounded-xl overflow-hidden shadow-2xs">
                    <table className="min-w-full divide-y divide-slate-200 text-xs">
                      <thead className="bg-slate-50 text-slate-600 font-bold">
                        <tr>
                          <th className="px-3 py-2 text-left">Item</th>
                          <th className="px-2 py-2 text-center">Qty</th>
                          <th className="px-2 py-2 text-right">Price</th>
                          <th className="px-3 py-2 text-right">Total</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 bg-white">
                        {Array.isArray(selectedInvoice.items) && selectedInvoice.items.map((item: any, idx: number) => (
                          <tr key={idx} className="hover:bg-slate-50">
                            <td className="px-3 py-2 text-slate-900 font-medium">
                              <div>{item.name || item.product_name || 'Product'}</div>
                              {item.barcode && <div className="text-[10px] text-slate-400 font-mono">{item.barcode}</div>}
                            </td>
                            <td className="px-2 py-2 text-center font-mono text-slate-700 font-bold">
                              {Number(item.quantity ?? item.qty ?? 1).toFixed(Number(item.quantity) % 1 === 0 ? 0 : 3)}
                            </td>
                            <td className="px-2 py-2 text-right font-mono text-slate-600">
                              {(Number(item.unit_price ?? item.price ?? 0)).toFixed(3)}
                            </td>
                            <td className="px-3 py-2 text-right font-mono font-bold text-slate-900">
                              {(Number(item.total ?? (Number(item.unit_price || item.price || 0) * Number(item.quantity || item.qty || 1)))).toFixed(3)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  {/* Totals Summary */}
                  <div className="bg-slate-50 p-3 rounded-xl border border-slate-200 space-y-1.5 text-xs font-semibold">
                    <div className="flex justify-between text-slate-600">
                      <span>Subtotal (Excl. VAT):</span>
                      <span className="font-mono">BD {(Number(selectedInvoice.subtotal ?? (Number(selectedInvoice.total || 0) / 1.1))).toFixed(3)}</span>
                    </div>
                    <div className="flex justify-between text-slate-600">
                      <span>10% Bahrain VAT:</span>
                      <span className="font-mono">BD {(Number(selectedInvoice.tax ?? selectedInvoice.vat ?? (Number(selectedInvoice.total || 0) - (Number(selectedInvoice.total || 0) / 1.1)))).toFixed(3)}</span>
                    </div>
                    <div className="flex justify-between text-base font-black text-slate-900 pt-1.5 border-t border-slate-200">
                      <span>Invoice Total:</span>
                      <span className="font-mono text-emerald-600">BD {Number(selectedInvoice.total ?? 0).toFixed(3)}</span>
                    </div>
                  </div>
                </div>

                {/* Footer Actions */}
                <div className="pt-2 border-t flex items-center justify-between gap-2">
                  {selectedInvoice.status !== 'VOIDED' && !selectedInvoice.is_voided && (
                    <button
                      type="button"
                      onClick={() => {
                        handleRequestVoid(
                          {
                            id: selectedInvoice.id,
                            sale_id: selectedInvoice.id,
                            invoiceNo: selectedInvoice.invoice_no || selectedInvoice.invoiceNo,
                            amount: Number(selectedInvoice.total || 0),
                            type: 'CHARGE'
                          },
                          statementCustomer?.name || selectedInvoice.customer_name || 'Customer'
                        );
                      }}
                      className="px-4 py-2 bg-rose-600 hover:bg-rose-700 text-white rounded-xl text-xs font-black flex items-center gap-1.5 cursor-pointer transition-all shadow-xs active:scale-95 hover:shadow-md"
                      title="Void this invoice/receipt and reverse customer balance with Manager PIN 9999"
                    >
                      <RotateCcw size={14} />
                      <span>❌ Void Bill & Reverse Debt</span>
                    </button>
                  )}
                  <div className="flex items-center gap-2 ml-auto">
                    <button
                      type="button"
                      onClick={() => window.print()}
                      className="px-3 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer transition-colors"
                    >
                      <Printer size={14} />
                      <span>Print</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setSelectedInvoice(null)}
                      className="px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-xs font-bold cursor-pointer transition-colors"
                    >
                      Close
                    </button>
                  </div>
                </div>
              </>
            ) : null}
          </div>
        </div>
      )}

      {/* Void Receipt Confirmation Modal */}
      {voidConfirmation && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-4 animate-in fade-in">
          <div className="bg-white rounded-3xl shadow-2xl max-w-md w-full p-6 space-y-4 border border-rose-300">
            <div className="flex items-start justify-between border-b pb-3">
              <div className="flex items-center gap-2 text-rose-600">
                <ShieldAlert size={24} />
                <h3 className="text-lg font-black text-slate-900">
                  Void Receipt / Reversal
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setVoidConfirmation(null)}
                className="text-slate-400 hover:text-slate-600 p-1 rounded-lg cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <div className={`border rounded-2xl p-4 space-y-2 ${voidConfirmation.isDeposit ? 'bg-amber-50 border-amber-200' : 'bg-rose-50 border-rose-200'}`}>
              <div className={`text-xs font-bold ${voidConfirmation.isDeposit ? 'text-amber-900' : 'text-rose-900'}`}>
                {voidConfirmation.isDeposit ? '🛡️ Reversing Card Security Deposit for: ' : '⚠️ Reversing Transaction for: '}
                <span className={`font-black underline ${voidConfirmation.isDeposit ? 'text-amber-950' : 'text-rose-950'}`}>{voidConfirmation.customerName}</span>
              </div>
              <div className={`flex justify-between items-center text-xs ${voidConfirmation.isDeposit ? 'text-amber-800' : 'text-rose-800'}`}>
                <span>Reference / Detail:</span>
                <span className="font-mono font-bold">{voidConfirmation.reference || voidConfirmation.invoiceNo || voidConfirmation.txId}</span>
              </div>
              <div className={`flex justify-between items-center text-sm font-black pt-1 border-t ${voidConfirmation.isDeposit ? 'text-amber-900 border-amber-200' : 'text-rose-900 border-rose-200'}`}>
                <span>Amount:</span>
                <span className="font-mono text-base">BD {voidConfirmation.amount.toFixed(3)}</span>
              </div>
              <p className={`text-[11px] leading-tight pt-1 ${voidConfirmation.isDeposit ? 'text-amber-800 font-medium' : 'text-rose-700'}`}>
                {voidConfirmation.isDeposit
                  ? "🛡️ Card Security Deposit: Voiding will restore the card's deposit status (Held / Unpaid). Because security deposits are custodial collateral, this will NOT credit or alter the customer's grocery shopping balance."
                  : (Boolean(voidConfirmation.saleId || (voidConfirmation.invoiceNo && /^(INV-|POS-|REC-|SALE-)/i.test(String(voidConfirmation.invoiceNo).trim())))
                    ? "Voiding will mark this bill as VOIDED, reverse the customer's Khata debt immediately, restock inventory items, and broadcast sync across all POS registers."
                    : "Voiding will mark this payment/settlement as VOIDED, update the customer's Khata debt immediately, and broadcast sync across all POS registers.")}
              </p>
            </div>

            {voidError && (
              <div className="p-3 bg-red-100 border border-red-300 rounded-xl text-xs font-bold text-red-800">
                {voidError}
              </div>
            )}

            <div className="space-y-3">
              <div>
                <label className="block text-xs font-bold text-slate-700 uppercase mb-1">
                  Reason for Void / Mistake
                </label>
                <select
                  value={voidReason}
                  onChange={(e) => setVoidReason(e.target.value)}
                  className="w-full text-xs font-bold p-2.5 bg-slate-50 border border-slate-300 rounded-xl outline-none focus:border-rose-500 cursor-pointer"
                >
                  <option value="Customer Mistake / Wrong Items">Customer Mistake / Wrong Items</option>
                  <option value="Cashier Error / Wrong Total">Cashier Error / Wrong Total</option>
                  <option value="Duplicate Bill / Double Entry">Duplicate Bill / Double Entry</option>
                  <option value="Customer Returned Items">Customer Returned Items</option>
                  <option value="Other / Custom">Other / Custom</option>
                </select>
                {voidReason === 'Other / Custom' && (
                  <input
                    type="text"
                    value={voidCustomReason}
                    onChange={(e) => setVoidCustomReason(e.target.value)}
                    placeholder="Enter custom reason..."
                    className="w-full text-xs p-2.5 mt-2 bg-slate-50 border border-slate-300 rounded-xl outline-none focus:border-rose-500"
                  />
                )}
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 uppercase mb-1">
                  Manager Authorization PIN
                </label>
                <input
                  type="password"
                  value={voidPin}
                  onChange={(e) => setVoidPin(e.target.value)}
                  placeholder="Enter Manager PIN (9999)"
                  className="w-full text-xl font-mono font-bold p-2.5 bg-white border-2 border-slate-300 rounded-xl outline-none focus:border-rose-500 text-center tracking-widest"
                  maxLength={6}
                />
              </div>
            </div>

            <div className="pt-2 border-t flex gap-2">
              <button
                type="button"
                onClick={() => setVoidConfirmation(null)}
                className="flex-1 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold rounded-xl text-xs transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={executeVoid}
                disabled={isVoiding || !voidPin.trim()}
                className="flex-1 py-2.5 bg-rose-600 hover:bg-rose-700 text-white font-bold rounded-xl text-xs transition-all cursor-pointer disabled:opacity-50 shadow-xs flex items-center justify-center gap-1.5"
              >
                {isVoiding ? 'Voiding...' : 'Confirm Void & Reverse'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Khata Balance Control / Adjustment Modal */}
      {adjustBalanceCustomer && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-4 animate-in fade-in">
          <div className="bg-white rounded-3xl shadow-2xl max-w-md w-full p-6 space-y-4 border border-amber-300">
            <div className="flex items-start justify-between border-b pb-3">
              <div className="flex items-center gap-2 text-amber-600">
                <Sliders size={22} />
                <h3 className="text-lg font-black text-slate-900">
                  Khata Balance Control
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setAdjustBalanceCustomer(null)}
                className="text-slate-400 hover:text-slate-600 p-1 rounded-lg cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <div className="bg-slate-50 p-4 rounded-2xl border border-slate-200">
              <div className="font-black text-slate-900 text-base">{adjustBalanceCustomer.name}</div>
              <div className="text-xs text-slate-500 font-mono mt-0.5">{adjustBalanceCustomer.phone || 'No phone'} • CPR: {adjustBalanceCustomer.cpr || 'N/A'}</div>
              <div className="mt-2.5 pt-2 border-t border-slate-200 flex justify-between items-center">
                <span className="text-xs text-slate-500 font-bold uppercase">Current Ledger Balance:</span>
                <span className="text-lg font-black font-mono text-slate-900">
                  BD {Number(adjustBalanceCustomer.currentBalance ?? adjustBalanceCustomer.balance ?? 0).toFixed(3)}
                </span>
              </div>
            </div>

            {adjustError && (
              <div className="p-3 bg-red-100 border border-red-300 rounded-xl text-xs font-bold text-red-800">
                {adjustError}
              </div>
            )}

            <div className="space-y-3">
              {/* Mode Toggle */}
              <div>
                <label className="block text-xs font-bold text-slate-700 uppercase mb-1">
                  Adjustment Mode
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setAdjustMode('SET_BALANCE')}
                    className={`py-2 px-3 rounded-xl font-bold text-xs transition-all cursor-pointer flex items-center justify-center gap-1.5 ${adjustMode === 'SET_BALANCE'
                        ? 'bg-amber-600 text-white shadow-xs'
                        : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                      }`}
                  >
                    <span>Set Exact Balance</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setAdjustMode('DELTA')}
                    className={`py-2 px-3 rounded-xl font-bold text-xs transition-all cursor-pointer flex items-center justify-center gap-1.5 ${adjustMode === 'DELTA'
                        ? 'bg-amber-600 text-white shadow-xs'
                        : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                      }`}
                  >
                    <span>Add / Subtract (+/-)</span>
                  </button>
                </div>
              </div>

              {/* Amount Input */}
              {adjustMode === 'SET_BALANCE' ? (
                <div>
                  <label className="block text-xs font-bold text-slate-700 uppercase mb-1">
                    New Target Balance (BD)
                  </label>
                  <input
                    type="number"
                    step="0.001"
                    value={targetBalanceInput}
                    onChange={(e) => setTargetBalanceInput(e.target.value)}
                    placeholder="0.000"
                    className="w-full text-2xl font-black font-mono p-3 bg-white border-2 border-slate-300 rounded-xl outline-none focus:border-amber-500 transition-all text-center"
                  />
                  {/* Delta helper */}
                  {(() => {
                    const currentBal = Number(adjustBalanceCustomer.currentBalance ?? adjustBalanceCustomer.balance ?? 0);
                    const targetBal = parseFloat(targetBalanceInput);
                    if (!isNaN(targetBal)) {
                      const diff = targetBal - currentBal;
                      return (
                        <div className="text-[11px] font-bold text-slate-500 mt-1.5 text-center">
                          Adjustment Delta: <span className={diff >= 0 ? 'text-amber-700' : 'text-emerald-700'}>{diff >= 0 ? `+BD ${diff.toFixed(3)}` : `-BD ${Math.abs(diff).toFixed(3)}`}</span>
                        </div>
                      );
                    }
                    return null;
                  })()}
                </div>
              ) : (
                <div>
                  <label className="block text-xs font-bold text-slate-700 uppercase mb-1">
                    Adjustment Delta (BD) <span className="font-normal text-slate-500">(Use + to increase debt, - to reduce)</span>
                  </label>
                  <input
                    type="number"
                    step="0.001"
                    value={adjustDeltaInput}
                    onChange={(e) => setAdjustDeltaInput(e.target.value)}
                    placeholder="+1.000 or -2.500"
                    className="w-full text-2xl font-black font-mono p-3 bg-white border-2 border-slate-300 rounded-xl outline-none focus:border-amber-500 transition-all text-center"
                  />
                  {/* Result helper */}
                  {(() => {
                    const currentBal = Number(adjustBalanceCustomer.currentBalance ?? adjustBalanceCustomer.balance ?? 0);
                    const delta = parseFloat(adjustDeltaInput);
                    if (!isNaN(delta)) {
                      const result = currentBal + delta;
                      return (
                        <div className="text-[11px] font-bold text-slate-500 mt-1.5 text-center">
                          Resulting Balance: <span className="text-slate-900 font-mono font-black">BD {result.toFixed(3)}</span>
                        </div>
                      );
                    }
                    return null;
                  })()}
                </div>
              )}

              {/* Reason Selector */}
              <div>
                <label className="block text-xs font-bold text-slate-700 uppercase mb-1">
                  Reason for Adjustment
                </label>
                <select
                  value={adjustReason}
                  onChange={(e) => setAdjustReason(e.target.value)}
                  className="w-full text-xs font-bold p-2.5 bg-slate-50 border border-slate-300 rounded-xl outline-none focus:border-amber-500 cursor-pointer"
                >
                  <option value="Reconciliation with Paper Notebook">Reconciliation with Paper Notebook</option>
                  <option value="Manager Correction of Billing Mistake">Manager Correction of Billing Mistake</option>
                  <option value="Special Settlement / Discount">Special Settlement / Discount</option>
                  <option value="Opening Balance Adjustment">Opening Balance Adjustment</option>
                  <option value="Other / Custom">Other / Custom</option>
                </select>
                {adjustReason === 'Other / Custom' && (
                  <input
                    type="text"
                    value={adjustCustomReason}
                    onChange={(e) => setAdjustCustomReason(e.target.value)}
                    placeholder="Enter reason note..."
                    className="w-full text-xs p-2.5 mt-2 bg-slate-50 border border-slate-300 rounded-xl outline-none focus:border-amber-500"
                  />
                )}
              </div>

              {/* Manager PIN */}
              <div>
                <label className="block text-xs font-bold text-slate-700 uppercase mb-1">
                  Manager Authorization PIN
                </label>
                <input
                  type="password"
                  value={adjustPin}
                  onChange={(e) => setAdjustPin(e.target.value)}
                  placeholder="Enter Manager PIN (9999)"
                  className="w-full text-xl font-mono font-bold p-2.5 bg-white border-2 border-slate-300 rounded-xl outline-none focus:border-amber-500 text-center tracking-widest"
                  maxLength={6}
                />
              </div>
            </div>

            <div className="pt-2 border-t flex gap-2">
              <button
                type="button"
                onClick={() => setAdjustBalanceCustomer(null)}
                className="flex-1 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold rounded-xl text-xs transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={executeAdjustBalance}
                disabled={isAdjustingBalance || !adjustPin.trim()}
                className="flex-1 py-2.5 bg-amber-600 hover:bg-amber-700 text-white font-bold rounded-xl text-xs transition-all cursor-pointer disabled:opacity-50 shadow-xs flex items-center justify-center gap-1.5"
              >
                {isAdjustingBalance ? 'Saving...' : 'Save Balance'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Idea 7: Morning Cash Recovery Broadcast Center */}
      {showBroadcastModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-4 animate-in fade-in">
          <div className="bg-white rounded-3xl shadow-2xl max-w-2xl w-full p-6 space-y-4 border border-emerald-300 max-h-[85vh] flex flex-col">
            <div className="flex justify-between items-start border-b pb-4">
              <div className="flex items-center gap-3">
                <div className="w-12 h-12 rounded-2xl bg-emerald-100 text-emerald-700 flex items-center justify-center shrink-0">
                  <MessageCircle size={26} />
                </div>
                <div>
                  <h3 className="text-xl font-black text-slate-900 tracking-tight">
                    Morning Cash Recovery Hub
                  </h3>
                  <p className="text-xs text-slate-500 font-medium">
                    Recover trapped cash flow by sending 1-click WhatsApp reminders to active debtors.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowBroadcastModal(false)}
                className="w-9 h-9 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-600 flex items-center justify-center font-bold"
              >
                <X size={18} />
              </button>
            </div>

            {/* Quick Metrics */}
            <div className="grid grid-cols-2 gap-3">
              <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-3">
                <span className="text-[10px] font-bold text-emerald-700 uppercase tracking-wider block">Total Trapped Cash</span>
                <span className="text-2xl font-black font-mono text-emerald-800">BD {totalOutstanding.toFixed(3)}</span>
              </div>
              <div className="bg-blue-50 border border-blue-200 rounded-xl p-3">
                <span className="text-[10px] font-bold text-blue-700 uppercase tracking-wider block">Parties with Debt</span>
                <span className="text-2xl font-black font-mono text-blue-800">{totalDebtors} Parties</span>
              </div>
            </div>

            {/* Debtors List */}
            <div className="flex-1 overflow-y-auto divide-y divide-slate-100 pr-1 space-y-1">
              {customers
                .filter((c) => Number(c.currentBalance || 0) > 0)
                .map((c) => {
                  const balance = Number(c.currentBalance || 0);
                  const phoneDigits = formatPhoneForWhatsApp(c.phone);
                  const reminderText = encodeURIComponent(
                    buildFawriPlusWhatsAppReminder(c.name, c.id, balance)
                  );
                  return (
                    <div key={c.id} className="py-3 flex items-center justify-between hover:bg-slate-50 px-2 rounded-xl transition-colors">
                      <div className="min-w-0 pr-3">
                        <div className="flex items-center gap-2">
                          <span className="font-bold text-slate-900 text-sm">{c.name}</span>
                          {c.isStale && (
                            <span className="text-[9px] font-black bg-rose-100 text-rose-700 px-1.5 py-0.5 rounded">
                              STALE ({c.daysSinceLastPayment ?? 46}d)
                            </span>
                          )}
                        </div>
                        <div className="text-xs text-slate-500 font-mono mt-0.5">
                          {c.phone || 'No Phone'} • CPR: {c.cpr || 'N/A'}
                        </div>
                      </div>

                      <div className="flex items-center gap-3 shrink-0">
                        <span className="font-mono font-black text-sm text-slate-900">
                          BD {balance.toFixed(3)}
                        </span>
                        {phoneDigits ? (
                          <a
                            href={`https://wa.me/${phoneDigits}?text=${reminderText}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 active:scale-95 text-white font-bold rounded-lg text-xs flex items-center gap-1.5 shadow-xs transition-all"
                          >
                            <MessageCircle size={14} /> Send WhatsApp
                          </a>
                        ) : (
                          <span className="text-xs text-slate-400 font-semibold italic">No Phone</span>
                        )}
                      </div>
                    </div>
                  );
                })}
            </div>

            <div className="pt-2 border-t flex justify-between items-center text-xs text-slate-500">
              <span>💡 Messages open directly in WhatsApp with pre-filled debt details.</span>
              <button
                type="button"
                onClick={() => setShowBroadcastModal(false)}
                className="px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white font-bold rounded-xl"
              >
                Close Hub
              </button>
            </div>
          </div>
        </div>
      )}

      {/* DEDICATED 58MM THERMAL RECEIPT SLIP FOR BROWSER / HARDWARE PRINTING */}
      <div id="thermal-58mm-slip" className="hidden print:block">
        <style>{`
          @media print {
            @page {
              size: 58mm auto;
              margin: 0;
            }
            html, body {
              margin: 0 !important;
              padding: 0 !important;
              background: #fff !important;
              color: #000 !important;
            }
            body * {
              visibility: hidden !important;
            }
            #thermal-58mm-slip, #thermal-58mm-slip * {
              visibility: visible !important;
            }
            #thermal-58mm-slip {
              position: absolute !important;
              left: 0 !important;
              top: 0 !important;
              width: 54mm !important;
              max-width: 58mm !important;
              margin: 0 auto !important;
              padding: 2mm 1mm !important;
              font-family: 'Courier New', Courier, monospace !important;
              font-size: 11px !important;
              line-height: 1.25 !important;
              color: #000 !important;
              background: #fff !important;
              box-sizing: border-box !important;
            }
            .slip-center {
              text-align: center !important;
            }
            .slip-bold {
              font-weight: 900 !important;
            }
            .slip-divider {
              border-top: 1px dashed #000 !important;
              margin: 4px 0 !important;
            }
            .slip-divider-double {
              border-top: 1px double #000 !important;
              border-bottom: 1px double #000 !important;
              height: 3px !important;
              margin: 4px 0 !important;
            }
            .slip-row {
              display: flex !important;
              justify-content: space-between !important;
              align-items: flex-start !important;
            }
          }
        `}</style>

        {thermalSlipCustomer && (
          <div>
            <div className="slip-center">
              <div className="slip-bold" style={{ fontSize: '13px' }}>ASKAR SUPERMARKET</div>
              <div style={{ fontSize: '10px' }}>Kingdom of Bahrain • أسواق عسكر</div>
              <div style={{ fontSize: '11px', marginTop: '2px', fontWeight: 'bold' }}>KHATA ACCOUNT STATEMENT</div>
              <div style={{ fontSize: '9px' }}>{new Date().toLocaleString()}</div>
            </div>

            <div className="slip-divider" />

            <div style={{ fontSize: '10px' }}>
              <div><strong>Customer:</strong> {thermalSlipCustomer.name}</div>
              {thermalSlipCustomer.phone && <div><strong>Phone:</strong> {thermalSlipCustomer.phone}</div>}
              {thermalSlipCustomer.cpr && <div><strong>CPR:</strong> {thermalSlipCustomer.cpr}</div>}
              {thermalSlipCustomer.cardUid && <div><strong>Card:</strong> {thermalSlipCustomer.cardUid}</div>}
            </div>

            {thermalSlipIsMess && thermalSlipMessGroup && (
              <div style={{ margin: '4px 0', padding: '4px', background: '#f1f5f9', borderRadius: '4px' }}>
                <div className="slip-bold" style={{ fontSize: '11px', textAlign: 'center' }}>
                  CAMP MESS: {thermalSlipMessGroup.group_name}
                </div>
                <div style={{ fontSize: '9px', textAlign: 'center', color: '#475569' }}>
                  Members: {thermalSlipMessGroup.members?.length || 0} • Equal Share: BD {(thermalSlipMessGroup.equalSplitShare || (thermalSlipMessGroup.totalBalance / Math.max(1, thermalSlipMessGroup.members?.length || 1))).toFixed(3)}
                </div>
                <div className="slip-divider" />
                <div style={{ fontSize: '9px' }}>
                  <div className="slip-bold" style={{ marginBottom: '4px', display: 'flex', justifyContent: 'space-between', borderBottom: '1px solid #e2e8f0', paddingBottom: '2px' }}>
                    <span>MEMBER EQUAL SPLIT:</span>
                    <span>DUE (BD)</span>
                  </div>
                  {(thermalSlipMessGroup.members || []).map((m: any) => {
                    const eqShare = Number(
                      m.equalSplitShare ||
                      thermalSlipMessGroup.equalSplitShare ||
                      (thermalSlipMessGroup.totalBalance / Math.max(1, thermalSlipMessGroup.members?.length || 1))
                    );
                    return (
                      <div key={m.id} style={{ marginBottom: '4px', paddingBottom: '3px', borderBottom: '1px dashed #f1f5f9' }}>
                        <div className="slip-row" style={{ fontSize: '9px', fontWeight: 700 }}>
                          <span>{m.name}</span>
                          <span style={{ color: '#059669' }}>BD {eqShare.toFixed(3)}</span>
                        </div>
                        <div className="slip-row" style={{ fontSize: '8px', color: '#64748b' }}>
                          <span>Equal Split Due:</span>
                          <span>BD {eqShare.toFixed(3)}</span>
                        </div>
                        <div className="slip-row" style={{ fontSize: '8px', color: '#94a3b8' }}>
                          <span>Actual Card Spent:</span>
                          <span>BD {Number(m.currentBalance || 0).toFixed(3)} ({m.spendPercentage || 0}%)</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="slip-divider" />

            <div className="slip-row slip-bold" style={{ fontSize: '10px' }}>
              <span>DATE / DESC</span>
              <span>AMT (BD)</span>
            </div>
            <div className="slip-divider" />

            {thermalSlipEntries.map((item: any, idx: number) => {
              const isPayment = item.type === 'PAYMENT' || item.type === 'WRITE_OFF' || Number(item.amount ?? item.total) < 0;
              const displayAmt = Math.abs(Number(item.amount ?? item.total ?? 0));
              const dateStr = item.formattedDate || (item.created_at || item.timestamp ? new Date(item.created_at || item.timestamp).toLocaleDateString() : '');
              const timeStr = item.formattedTime || (item.created_at || item.timestamp ? new Date(item.created_at || item.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '');

              return (
                <div key={item.id || idx} style={{ marginBottom: '4px', fontSize: '10px' }}>
                  <div style={{ fontSize: '9px', color: '#333' }}>
                    {dateStr} {timeStr}
                  </div>
                  <div className="slip-row">
                    <span style={{ maxWidth: '35mm', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {item.reference || item.invoiceNo || (isPayment ? 'Cash Payment' : 'Grocery Sale')}
                    </span>
                    <span className="slip-bold">
                      {isPayment ? '-' : '+'}BD {displayAmt.toFixed(3)}
                    </span>
                  </div>
                  {item.runningBalance !== undefined && (
                    <div style={{ fontSize: '9px', textAlign: 'right' }}>
                      Bal: BD {Number(item.runningBalance).toFixed(3)}
                    </div>
                  )}
                </div>
              );
            })}

            <div className="slip-divider-double" />

            <div className="slip-row slip-bold" style={{ fontSize: '12px', margin: '4px 0' }}>
              <span>OUTSTANDING DUE:</span>
              <span>BD {Number(thermalSlipCustomer.currentBalance || thermalSlipCustomer.balance || 0).toFixed(3)}</span>
            </div>

            <div className="slip-divider" />

            <div className="slip-center" style={{ fontSize: '9px', marginTop: '6px' }}>
              <div>*** THANK YOU ***</div>
              <div>Official Askar Store Ledger Slip</div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function KpiCard({
  title,
  value,
  icon,
  iconBg,
  highlight,
}: {
  title: string;
  value: string;
  icon: React.ReactNode;
  iconBg: string;
  highlight?: 'emerald' | 'blue' | 'amber';
}) {
  return (
    <div className={`bg-white p-6 lg:p-8 rounded-2xl border transition-all duration-200 shadow-xs hover:shadow-sm flex items-center justify-between gap-4 ${highlight === 'emerald' ? 'border-emerald-200/80 bg-emerald-50/10' : 'border-slate-200/90'
      }`}>
      <div className="space-y-1.5 flex-1 min-w-0">
        <h4 className="text-xs font-bold text-slate-500 uppercase tracking-wider truncate">
          {title}
        </h4>
        <p className={`text-2xl lg:text-3xl font-black font-mono tabular-nums truncate tracking-tight ${highlight === 'emerald' ? 'text-emerald-700' : 'text-slate-900'
          }`}>
          {value}
        </p>
      </div>
      <div
        className="w-14 h-14 rounded-2xl flex items-center justify-center shrink-0 shadow-2xs"
        style={{ backgroundColor: iconBg }}
      >
        {icon}
      </div>
    </div>
  );
}

// --- PENDING ORDERS / HUMAN-IN-THE-LOOP APPROVAL COMPONENT ---

function PendingOrders({
  apiBase,
  onOrdersUpdated,
}: {
  apiBase: string;
  onOrdersUpdated?: () => void;
}) {
  const [drafts, setDrafts] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [approvingId, setApprovingId] = useState<string | null>(null);
  const [triggeringCheck, setTriggeringCheck] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [viewFilter, setViewFilter] = useState<'DRAFT' | 'ALL'>('DRAFT');

  const fetchOrders = () => {
    setLoading(true);
    const endpoint = viewFilter === 'DRAFT' ? `${apiBase}/api/purchase-orders/drafts` : `${apiBase}/api/purchase-orders`;
    fetch(endpoint)
      .then((res) => res.json())
      .then((data) => {
        if (data.success) {
          setDrafts(data.drafts || data.orders || []);
        }
      })
      .catch((err) => {
        console.error('Failed to load purchase orders:', err);
      })
      .finally(() => {
        setLoading(false);
      });
  };

  useEffect(() => {
    fetchOrders();
  }, [apiBase, viewFilter]);

  const handleApprove = async (id: string) => {
    setApprovingId(id);
    setStatusMessage(null);
    try {
      const res = await fetch(`${apiBase}/api/purchase-orders/${id}/approve`, {
        method: 'POST',
      });
      const data = await res.json();

      if (data.success) {
        setStatusMessage({
          type: 'success',
          text: data.simulated
            ? 'Purchase Order approved! (Simulated mode: set EMAIL_USER & EMAIL_APP_PASS in .env for live Gmail delivery)'
            : 'Purchase Order successfully approved and emailed to supplier!',
        });
        // Remove or update the approved PO
        setDrafts((prev) => (viewFilter === 'DRAFT' ? prev.filter((po) => po.id !== id) : prev.map((po) => (po.id === id ? { ...po, status: 'SENT' } : po))));
        if (onOrdersUpdated) onOrdersUpdated();
      } else {
        setStatusMessage({
          type: 'error',
          text: data.error || 'Failed to approve purchase order.',
        });
      }
    } catch (err: any) {
      console.error(err);
      setStatusMessage({
        type: 'error',
        text: 'Network error communicating with back-office server.',
      });
    } finally {
      setApprovingId(null);
    }
  };

  const handleTriggerReorderCheck = async () => {
    setTriggeringCheck(true);
    setStatusMessage(null);
    try {
      const res = await fetch(`${apiBase}/api/automation/trigger-reorder`, {
        method: 'POST',
      });
      const data = await res.json();
      if (data.success) {
        setStatusMessage({
          type: 'success',
          text: data.count > 0 ? `Scanned inventory: Generated ${data.count} new draft Purchase Order(s).` : 'Inventory check complete: All stock levels are currently above minimum thresholds.',
        });
        fetchOrders();
        if (onOrdersUpdated) onOrdersUpdated();
      }
    } catch (err: any) {
      console.error(err);
      setStatusMessage({
        type: 'error',
        text: 'Failed to run automated inventory reorder scan.',
      });
    } finally {
      setTriggeringCheck(false);
    }
  };

  return (
    <div style={{ maxWidth: '1200px', margin: '0 auto' }}>
      {/* Header & Actions */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '24px', flexWrap: 'wrap', gap: '16px' }}>
        <div>
          <h1 style={{ fontSize: '28px', fontWeight: 'bold', color: '#0f172a', margin: 0, display: 'flex', alignItems: 'center', gap: '10px' }}>
            <Clock style={{ color: '#f59e0b' }} size={28} />
            Pending Approvals & Orders
          </h1>
          <p style={{ fontSize: '14px', color: '#64748b', margin: '4px 0 0 0' }}>
            Human-in-the-Loop review for nightly automated stock restocking
          </p>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          {/* Filter toggle */}
          <div style={{ display: 'flex', backgroundColor: '#ffffff', borderRadius: '10px', border: '1px solid #e2e8f0', padding: '3px' }}>
            <button
              onClick={() => setViewFilter('DRAFT')}
              style={{
                padding: '6px 14px',
                borderRadius: '8px',
                border: 'none',
                fontSize: '13px',
                fontWeight: 600,
                cursor: 'pointer',
                backgroundColor: viewFilter === 'DRAFT' ? '#059669' : 'transparent',
                color: viewFilter === 'DRAFT' ? '#ffffff' : '#64748b',
              }}
            >
              Drafts Only
            </button>
            <button
              onClick={() => setViewFilter('ALL')}
              style={{
                padding: '6px 14px',
                borderRadius: '8px',
                border: 'none',
                fontSize: '13px',
                fontWeight: 600,
                cursor: 'pointer',
                backgroundColor: viewFilter === 'ALL' ? '#059669' : 'transparent',
                color: viewFilter === 'ALL' ? '#ffffff' : '#64748b',
              }}
            >
              All Orders
            </button>
          </div>

          {/* Trigger Scan Button */}
          <button
            onClick={handleTriggerReorderCheck}
            disabled={triggeringCheck}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              padding: '10px 18px',
              borderRadius: '10px',
              backgroundColor: '#1e293b',
              color: '#ffffff',
              border: 'none',
              fontWeight: 600,
              fontSize: '13px',
              cursor: triggeringCheck ? 'not-allowed' : 'pointer',
              opacity: triggeringCheck ? 0.7 : 1,
            }}
          >
            <RefreshCw size={15} className={triggeringCheck ? 'animate-spin' : ''} />
            <span>{triggeringCheck ? 'Scanning Inventory...' : 'Run Stock Check Now'}</span>
          </button>
        </div>
      </div>

      {/* Status banner */}
      {statusMessage && (
        <div
          style={{
            padding: '12px 18px',
            borderRadius: '10px',
            marginBottom: '20px',
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
            fontSize: '14px',
            backgroundColor: statusMessage.type === 'success' ? '#ecfdf5' : '#fef2f2',
            color: statusMessage.type === 'success' ? '#065f46' : '#991b1b',
            border: `1px solid ${statusMessage.type === 'success' ? '#a7f3d0' : '#fecaca'}`,
          }}
        >
          {statusMessage.type === 'success' ? <CheckCircle size={18} /> : <AlertCircle size={18} />}
          <span>{statusMessage.text}</span>
        </div>
      )}

      {/* Content list */}
      {loading ? (
        <TableSkeleton rows={4} columns={4} />
      ) : drafts.length === 0 ? (
        <div
          style={{
            backgroundColor: '#ffffff',
            borderRadius: '16px',
            border: '1px solid #e2e8f0',
            padding: '60px 24px',
            textAlign: 'center',
          }}
        >
          <CheckCircle size={44} style={{ color: '#10b981', margin: '0 auto 16px auto' }} />
          <h3 style={{ fontSize: '18px', fontWeight: 'bold', color: '#0f172a', margin: '0 0 8px 0' }}>
            No Pending Approvals Needed
          </h3>
          <p style={{ color: '#64748b', fontSize: '14px', maxWidth: '460px', margin: '0 auto 20px auto' }}>
            All inventory levels are currently above minimum threshold. The automation engine runs every night at 11:00 PM to prepare new orders if needed.
          </p>
          <button
            onClick={handleTriggerReorderCheck}
            disabled={triggeringCheck}
            style={{
              padding: '10px 20px',
              backgroundColor: '#059669',
              color: '#ffffff',
              borderRadius: '10px',
              border: 'none',
              fontWeight: 600,
              fontSize: '13px',
              cursor: 'pointer',
            }}
          >
            Run Immediate Stock Check
          </button>
        </div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(480px, 1fr))', gap: '20px' }}>
          {drafts.map((po) => {
            const items = typeof po.itemsJson === 'string' ? JSON.parse(po.itemsJson) : (po.itemsJson || []);
            const isApproved = po.status === 'SENT';

            return (
              <div
                key={po.id}
                style={{
                  backgroundColor: '#ffffff',
                  borderRadius: '16px',
                  border: isApproved ? '1px solid #e2e8f0' : '1px solid #cbd5e1',
                  padding: '24px',
                  boxShadow: '0 4px 12px rgba(0,0,0,0.03)',
                  display: 'flex',
                  flexDirection: 'column',
                  justifyContent: 'space-between',
                }}
              >
                <div>
                  {/* Top card header */}
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '16px' }}>
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <h3 style={{ fontSize: '18px', fontWeight: 'bold', color: '#0f172a', margin: 0 }}>
                          {po.supplierName}
                        </h3>
                        <span
                          style={{
                            fontSize: '11px',
                            fontWeight: 700,
                            padding: '3px 8px',
                            borderRadius: '6px',
                            backgroundColor: isApproved ? '#dcfce7' : '#fef3c7',
                            color: isApproved ? '#15803d' : '#b45309',
                          }}
                        >
                          {po.status}
                        </span>
                      </div>
                      <p style={{ fontSize: '13px', color: '#64748b', margin: '4px 0 0 0' }}>
                        {po.supplierEmail}
                      </p>
                      <p style={{ fontSize: '11px', color: '#94a3b8', margin: '2px 0 0 0' }}>
                        Created: {new Date(po.createdAt).toLocaleString()}
                      </p>
                    </div>

                    <div style={{ textAlign: 'right' }}>
                      <div style={{ fontSize: '20px', fontWeight: 'bold', color: '#059669' }}>
                        BD {Number(po.estimatedCost).toFixed(3)}
                      </div>
                      <div style={{ fontSize: '12px', color: '#94a3b8' }}>
                        {items.length} line item{items.length !== 1 ? 's' : ''}
                      </div>
                    </div>
                  </div>

                  {/* Items list */}
                  <div
                    style={{
                      backgroundColor: '#f8fafc',
                      borderRadius: '12px',
                      padding: '12px 16px',
                      marginBottom: '20px',
                      maxHeight: '160px',
                      overflowY: 'auto',
                      border: '1px solid #f1f5f9',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11px', fontWeight: 700, color: '#94a3b8', paddingBottom: '6px', borderBottom: '1px solid #e2e8f0', textTransform: 'uppercase' }}>
                      <span>Item & Order Qty</span>
                      <span>Line Total</span>
                    </div>
                    {items.map((item: any, idx: number) => (
                      <div
                        key={idx}
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          padding: '8px 0',
                          borderBottom: idx !== items.length - 1 ? '1px solid #edf2f7' : 'none',
                          fontSize: '13px',
                        }}
                      >
                        <div>
                          <span style={{ fontWeight: 600, color: '#0f172a' }}>{item.reorderQuantity}x</span>{' '}
                          <span style={{ color: '#334155' }}>{item.name}</span>
                          <span style={{ fontSize: '11px', color: '#94a3b8', marginLeft: '6px' }}>
                            (Stock: {item.currentStock})
                          </span>
                        </div>
                        <span style={{ fontWeight: 600, color: '#475569' }}>
                          BD {(item.reorderQuantity * item.unitCost).toFixed(3)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Approve Button */}
                {isApproved ? (
                  <div
                    style={{
                      width: '100%',
                      padding: '12px',
                      borderRadius: '10px',
                      backgroundColor: '#f1f5f9',
                      color: '#475569',
                      fontWeight: 600,
                      fontSize: '13px',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: '8px',
                    }}
                  >
                    <Check size={16} style={{ color: '#10b981' }} />
                    <span>Order Approved & Sent</span>
                  </div>
                ) : (
                  <button
                    onClick={() => handleApprove(po.id)}
                    disabled={approvingId === po.id}
                    style={{
                      width: '100%',
                      backgroundColor: approvingId === po.id ? '#047857' : '#059669',
                      color: '#ffffff',
                      fontWeight: 'bold',
                      fontSize: '14px',
                      padding: '14px',
                      borderRadius: '10px',
                      border: 'none',
                      cursor: approvingId === po.id ? 'not-allowed' : 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: '8px',
                      boxShadow: '0 2px 8px rgba(5,150,105,0.2)',
                      transition: 'all 0.15s ease',
                    }}
                  >
                    {approvingId === po.id ? (
                      <>
                        <RefreshCw size={18} className="animate-spin" />
                        <span>Processing & Sending Email...</span>
                      </>
                    ) : (
                      <>
                        <CheckCircle size={18} />
                        <span>Approve & Send Email</span>
                      </>
                    )}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* In-Transit Deliveries Section (Awaiting Delivery Truck) */}
      <InTransitOrders apiBase={apiBase} onReceived={fetchOrders} />
    </div>
  );
}

// --- IN-TRANSIT DELIVERIES COMPONENT ---

function InTransitOrders({
  apiBase,
  onReceived,
}: {
  apiBase: string;
  onReceived?: () => void;
}) {
  const [transitOrders, setTransitOrders] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [receivingId, setReceivingId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const fetchTransit = () => {
    setLoading(true);
    fetch(`${apiBase}/api/purchase-orders/transit`)
      .then((res) => res.json())
      .then((data) => {
        if (data.success) {
          setTransitOrders(data.orders || []);
        }
      })
      .catch((err) => {
        console.error('Failed to load transit orders:', err);
      })
      .finally(() => {
        setLoading(false);
      });
  };

  useEffect(() => {
    fetchTransit();
    const interval = setInterval(fetchTransit, 20000);
    return () => clearInterval(interval);
  }, [apiBase]);

  const handleReceive = async (id: string, supplierName: string) => {
    if (!window.confirm(`Confirm the delivery truck from "${supplierName}" has arrived and all items are accounted for?`)) {
      return;
    }

    setReceivingId(id);
    setFeedback(null);
    try {
      const res = await fetch(`${apiBase}/api/purchase-orders/${id}/receive`, {
        method: 'POST',
      });
      const data = await res.json();

      if (data.success) {
        setFeedback({
          type: 'success',
          text: `Delivery received! Stock quantities for "${supplierName}" have been injected into live inventory.`,
        });
        setTransitOrders((prev) => prev.filter((po) => po.id !== id));
        if (onReceived) onReceived();
      } else {
        setFeedback({
          type: 'error',
          text: data.error || 'Failed to receive delivery.',
        });
      }
    } catch (err) {
      console.error(err);
      setFeedback({
        type: 'error',
        text: 'Network error communicating with back-office server.',
      });
    } finally {
      setReceivingId(null);
    }
  };

  return (
    <div style={{ marginTop: '48px', borderTop: '2px solid #e2e8f0', paddingTop: '32px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '20px' }}>
        <div>
          <h2 style={{ fontSize: '22px', fontWeight: 'bold', color: '#0f172a', margin: 0, display: 'flex', alignItems: 'center', gap: '10px' }}>
            <Truck style={{ color: '#2563eb' }} size={24} />
            In-Transit Deliveries
          </h2>
          <p style={{ fontSize: '13px', color: '#64748b', margin: '4px 0 0 0' }}>
            Orders approved and emailed to distributors awaiting delivery truck arrival at Askar Supermarket
          </p>
        </div>

        <button
          onClick={fetchTransit}
          disabled={loading}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
            padding: '8px 14px',
            borderRadius: '8px',
            backgroundColor: '#ffffff',
            border: '1px solid #cbd5e1',
            color: '#475569',
            fontSize: '12px',
            fontWeight: 600,
            cursor: 'pointer',
          }}
        >
          <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
          <span>Refresh Transit</span>
        </button>
      </div>

      {feedback && (
        <div
          style={{
            padding: '12px 18px',
            borderRadius: '10px',
            marginBottom: '16px',
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
            fontSize: '14px',
            backgroundColor: feedback.type === 'success' ? '#eff6ff' : '#fef2f2',
            color: feedback.type === 'success' ? '#1e40af' : '#991b1b',
            border: `1px solid ${feedback.type === 'success' ? '#bfdbfe' : '#fecaca'}`,
          }}
        >
          {feedback.type === 'success' ? <PackageCheck size={18} /> : <AlertCircle size={18} />}
          <span>{feedback.text}</span>
        </div>
      )}

      {loading && transitOrders.length === 0 ? (
        <div style={{ textAlign: 'center', padding: '32px 0', color: '#64748b' }}>
          <RefreshCw size={20} className="animate-spin" style={{ margin: '0 auto 8px auto' }} />
          <p style={{ fontSize: '13px' }}>Checking in-transit shipments...</p>
        </div>
      ) : transitOrders.length === 0 ? (
        <div
          style={{
            backgroundColor: '#f8fafc',
            border: '1px dashed #cbd5e1',
            borderRadius: '12px',
            padding: '36px 20px',
            textAlign: 'center',
            color: '#64748b',
          }}
        >
          <Truck size={36} style={{ color: '#94a3b8', margin: '0 auto 10px auto' }} />
          <p style={{ margin: 0, fontWeight: 600, fontSize: '14px', color: '#475569' }}>
            No deliveries currently in transit
          </p>
          <p style={{ margin: '4px 0 0 0', fontSize: '12px', color: '#94a3b8' }}>
            When you approve a draft order above, it will appear here until the shipment arrives at store.
          </p>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          {transitOrders.map((po) => {
            const items = typeof po.itemsJson === 'string' ? JSON.parse(po.itemsJson) : (po.itemsJson || []);
            const isReceiving = receivingId === po.id;

            return (
              <div
                key={po.id}
                style={{
                  backgroundColor: '#ffffff',
                  border: '1px solid #dbeafe',
                  borderRadius: '14px',
                  padding: '18px 24px',
                  boxShadow: '0 2px 8px rgba(37,99,235,0.04)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: '16px',
                }}
              >
                <div style={{ flex: '1 1 240px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <h3 style={{ fontSize: '16px', fontWeight: 'bold', color: '#0f172a', margin: 0 }}>
                      {po.supplierName}
                    </h3>
                    <span
                      style={{
                        fontSize: '11px',
                        fontWeight: 700,
                        padding: '2px 8px',
                        borderRadius: '6px',
                        backgroundColor: '#dbeafe',
                        color: '#1d4ed8',
                      }}
                    >
                      IN TRANSIT
                    </span>
                  </div>
                  <p style={{ fontSize: '12px', color: '#64748b', margin: '4px 0 0 0' }}>
                    Ordered on {new Date(po.createdAt).toLocaleDateString()} at{' '}
                    {new Date(po.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </p>
                  <p style={{ fontSize: '11px', color: '#94a3b8', margin: '2px 0 0 0' }}>
                    Supplier Email: {po.supplierEmail}
                  </p>
                </div>

                <div style={{ flex: '1 1 200px', backgroundColor: '#f8fafc', padding: '10px 14px', borderRadius: '10px', border: '1px solid #f1f5f9' }}>
                  <div style={{ fontSize: '11px', color: '#64748b', fontWeight: 600, marginBottom: '4px' }}>
                    EXPECTED DELIVERIES ({items.length} item{items.length !== 1 ? 's' : ''}):
                  </div>
                  <div style={{ fontSize: '12px', color: '#334155', maxHeight: '48px', overflowY: 'auto' }}>
                    {items.map((it: any, idx: number) => (
                      <span key={idx} style={{ display: 'inline-block', marginRight: '10px' }}>
                        • <strong>+{it.reorderQuantity}</strong> {it.name}
                      </span>
                    ))}
                  </div>
                </div>

                <div style={{ textAlign: 'right', minWidth: '120px' }}>
                  <div style={{ fontSize: '18px', fontWeight: 'bold', color: '#1e40af' }}>
                    BD {Number(po.estimatedCost).toFixed(3)}
                  </div>
                  <div style={{ fontSize: '11px', color: '#64748b' }}>Invoice Est.</div>
                </div>

                <button
                  onClick={() => handleReceive(po.id, po.supplierName)}
                  disabled={isReceiving}
                  style={{
                    backgroundColor: isReceiving ? '#1d4ed8' : '#2563eb',
                    color: '#ffffff',
                    fontWeight: 'bold',
                    fontSize: '13px',
                    padding: '12px 20px',
                    borderRadius: '10px',
                    border: 'none',
                    cursor: isReceiving ? 'not-allowed' : 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    boxShadow: '0 2px 6px rgba(37,99,235,0.25)',
                    transition: 'all 0.15s ease',
                  }}
                >
                  {isReceiving ? (
                    <>
                      <RefreshCw size={16} className="animate-spin" />
                      <span>Updating Stock...</span>
                    </>
                  ) : (
                    <>
                      <PackageCheck size={18} />
                      <span>Receive Delivery</span>
                    </>
                  )}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export { KhataLedger as BackOfficeKhataList };
