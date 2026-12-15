import { Component, Suspense, useState, useEffect } from 'react';
import { BrowserRouter, Routes, Route, Navigate, useNavigate } from 'react-router-dom';
import HomeLookup from './pages/HomeLookup';
import { lazyWithRetry } from './utils/lazyWithRetry';
import { resolveCustomerSession } from './utils/persistentVault';
import { reportClientTelemetry } from './utils/telemetryBeacon';

const CustomerTab = lazyWithRetry(() => import('./pages/CustomerTab'), 'CustomerTab');
const CustomerTabPreview = lazyWithRetry(() => import('./pages/CustomerTabPreview'), 'CustomerTabPreview');
const KhataStatement = lazyWithRetry(
  () => import('./KhataStatement').then((m) => ({ default: m.KhataStatement || m.default })),
  'KhataStatement'
);
const InstallHub = lazyWithRetry(() => import('./pages/InstallHub'), 'InstallHub');
const PrivacyPolicy = lazyWithRetry(() => import('./pages/PrivacyPolicy'), 'PrivacyPolicy');

/**
 * DeepLinkHandler: Intercepts native Android App Links and Custom Schemes
 * Routes incoming /tab/*, /statement/*, /khata/* deep links directly to React Router
 */
function DeepLinkHandler() {
  const navigate = useNavigate();

  useEffect(() => {
    const handleUrl = (urlStr) => {
      if (!urlStr) return;
      try {
        let path = '';
        if (urlStr.startsWith('http://') || urlStr.startsWith('https://')) {
          const parsed = new URL(urlStr);
          path = parsed.pathname + parsed.search;
        } else if (urlStr.startsWith('khata://')) {
          path = urlStr.replace(/^khata:\/\//, '/');
          if (!path.startsWith('/')) path = '/' + path;
        }
        if (path) {
          window.__PENDING_DEEP_LINK__ = null;
          navigate(path, { replace: true });
        }
      } catch (err) {
        console.warn('Deep link parse notice:', err);
      }
    };

    const onDeepLink = (e) => {
      if (e?.detail?.url) {
        handleUrl(e.detail.url);
      }
    };

    window.addEventListener('deepLinkOpen', onDeepLink);
    if (typeof window !== 'undefined' && window.__PENDING_DEEP_LINK__) {
      handleUrl(window.__PENDING_DEEP_LINK__);
    }

    return () => {
      window.removeEventListener('deepLinkOpen', onDeepLink);
    };
  }, [navigate]);

  return null;
}

class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null, updating: false };
  }
  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }
  componentDidCatch(error, errorInfo) {
    console.error('PWA Application Crash Prevented:', error, errorInfo);
    reportClientTelemetry({
      errorType: 'REACT_CRASH',
      message: error?.message || String(error || 'React ErrorBoundary crash'),
      stackTop: error?.stack || errorInfo?.componentStack || ''
    });
  }

  handleRefresh = async () => {
    this.setState({ updating: true });
    try {
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(keys.map(k => caches.delete(k)));
      }
      if ('serviceWorker' in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map(r => r.unregister()));
      }
      sessionStorage.clear();
    } catch (e) {
      console.warn('Cache purge error:', e);
    }
    const cleanUrl = new URL(window.location.href);
    cleanUrl.searchParams.set('t', Date.now().toString());
    window.location.replace(cleanUrl.toString());
  };

  render() {
    if (this.state.hasError) {
      const errMsg = String(this.state.error?.message || this.state.error || '');
      return (
        <div className="min-h-screen bg-slate-950 text-white flex flex-col items-center justify-center p-6 text-center font-sans">
          <div className="max-w-sm w-full p-6 bg-slate-900 border border-slate-800 rounded-3xl shadow-2xl">
            <h2 className="text-lg font-bold text-emerald-400 mb-2">Layali Supermarket • Khata Tab</h2>
            <p className="text-slate-400 text-xs mb-3">
              Application reset is ready. Tap below to launch fresh.
            </p>
            {errMsg && (
              <div className="mb-4 text-[11px] text-rose-400/80 bg-rose-950/30 p-2 rounded-lg border border-rose-900/30 font-mono break-all text-left max-h-24 overflow-y-auto">
                {errMsg}
              </div>
            )}
            <button
              type="button"
              disabled={this.state.updating}
              onClick={this.handleRefresh}
              className="w-full py-3 px-4 bg-emerald-600 hover:bg-emerald-500 rounded-xl font-bold text-sm text-white shadow-lg transition disabled:opacity-50"
            >
              {this.state.updating ? 'Launching...' : 'Reset & Launch Now'}
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

/**
 * RootDispatcher: Direct-to-Balance Gateway for Laborers & Camp Patrons
 * Employs Triple-Lock Session Synchronization (LocalStorage + 10-Yr Cookie + Durable IndexedDB Vault)
 * Guarantees zero auto-logouts across mobile browsers, WhatsApp webviews, and Play Store app.
 */
function RootDispatcher() {
  const [resolvedId, setResolvedId] = useState(() => {
    try {
      // 1. Check persistent localStorage device binding
      let savedId = localStorage.getItem('my_khata_customer_id');

      // 2. Check 10-year cookie fallback (shared across PWA standalone & Safari/Chrome webviews)
      if (!savedId) {
        const match = document.cookie.match(/(?:^|;\s*)khata_customer_id=([^;]+)/);
        if (match) savedId = decodeURIComponent(match[1]);
      }

      // 3. Fallback to legacy single previously viewed account cache
      if (!savedId) {
        const legacyId = localStorage.getItem('my_khata_id') || localStorage.getItem('khata_last_customer_id');
        if (legacyId) savedId = legacyId;
      }

      if (savedId === 'CUST-8492' || savedId === 'demo' || (typeof savedId === 'string' && savedId.startsWith('demo_'))) {
        savedId = null;
      }

      return savedId || null;
    } catch {
      return null;
    }
  });

  const [checkingVault, setCheckingVault] = useState(!resolvedId);

  useEffect(() => {
    if (!resolvedId) {
      resolveCustomerSession().then((id) => {
        if (id) {
          setResolvedId(id);
        }
        setCheckingVault(false);
      }).catch(() => {
        setCheckingVault(false);
      });
    }
  }, [resolvedId]);

  if (resolvedId) {
    return <Navigate to={`/tab/${encodeURIComponent(resolvedId)}`} replace />;
  }

  if (checkingVault) {
    return (
      <div className="min-h-screen bg-slate-950 flex items-center justify-center text-emerald-400 font-bold text-sm tracking-wide">
        Connecting to Khata...
      </div>
    );
  }

  return <HomeLookup />;
}

export default function App() {
  return (
    <ErrorBoundary>
      <BrowserRouter>
        <DeepLinkHandler />
        <Suspense fallback={<div className="min-h-screen bg-slate-950 flex items-center justify-center text-emerald-400 font-bold text-sm tracking-wide">Loading Khata...</div>}>
          <Routes>
            <Route path="/" element={<RootDispatcher />} />
            {/* Founder/Dev operations live exclusively in isolated Askar Control Plane */}

            {/* Public Privacy Policy for Play Store & Users */}
            <Route path="/privacy" element={<PrivacyPolicy />} />

            {/* Trusted Website APK & Cross-Device Install Hub */}
            <Route path="/install" element={<InstallHub />} />
            <Route path="/download" element={<InstallHub />} />

            {/* Isolated Customer Tab Redesign Preview (Approved Plan Preview Sandbox) */}
            <Route path="/preview" element={<CustomerTabPreview />} />
            <Route path="/tab-preview" element={<CustomerTabPreview />} />

            {/* Canonical Customer Tab */}
            <Route path="/tab/:customerId" element={<CustomerTab />} />
            {/* Canonical Private Statement */}
            <Route path="/statement/:uuid" element={<KhataStatement />} />
            {/* Route Aliases for Legacy POS Receipts & Deep-Links (Resolved PWA-R4-11) */}
            <Route path="/khata/:uuid" element={<KhataStatement />} />
            <Route path="/receipt/:uuid" element={<KhataStatement />} />
            <Route path="/bill/:uuid" element={<CustomerTab />} />
            <Route path="/customer/:customerId" element={<CustomerTab />} />
            <Route path="/pay/:customerId" element={<CustomerTab />} />
            {/* Wildcard Fallback */}
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </Suspense>
      </BrowserRouter>
    </ErrorBoundary>
  );
}
