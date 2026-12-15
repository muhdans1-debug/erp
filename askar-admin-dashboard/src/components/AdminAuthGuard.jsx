import React, { useState, useEffect } from 'react';
import { Shield, ArrowRight, AlertCircle, RefreshCw, Store } from 'lucide-react';
import {
  getApiBaseUrl,
  getActiveStoreId,
  getActiveStoreName,
  DEFAULT_STORE_ID,
  verifyAndConnectStore,
  clearActiveStoreBinding
} from '../utils/apiConfig';
import { setAdminPin, clearAdminPin } from '../utils/auth';

const INACTIVITY_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_SESSION_LIFETIME_MS = 12 * 60 * 60 * 1000;

export default function AdminAuthGuard({ children }) {
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [checkingInitial, setCheckingInitial] = useState(true);
  const [showStoreSetup, setShowStoreSetup] = useState(false);
  const [storeSlugInput, setStoreSlugInput] = useState(() => {
    const id = getActiveStoreId();
    return id === DEFAULT_STORE_ID ? '' : id;
  });
  const [storeSetupMode, setStoreSetupMode] = useState(() =>
    typeof window !== 'undefined' && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
      ? 'local'
      : 'serverless'
  );
  const [storeBannerName, setStoreBannerName] = useState(() => getActiveStoreName());
  const [connectingStore, setConnectingStore] = useState(false);

  const verifyPinOnServer = async (testPin) => {
    if (!testPin || typeof testPin !== 'string' || testPin.trim().length < 4) {
      return false;
    }

    const clean = testPin.trim();
    const apiBase = getApiBaseUrl();
    let serverResponded = false;

    try {
      const res = await fetch(`${apiBase}/api/employees/verify-pin`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-pos-client': 'admin-dashboard'
        },
        body: JSON.stringify({ pin: clean, requireManager: true }),
        signal: AbortSignal.timeout(3000)
      });
      serverResponded = true;
      if (res.ok) {
        const data = await res.json();
        if (data.success && (data.employee?.role === 'MANAGER' || data.employee?.role === 'ADMIN')) {
          return true;
        }
      }

      if (serverResponded) {
        return false;
      }
    } catch {
      // Offline / unreachable server fallback for local store emergency access
    }

    // Offline emergency fallback ONLY if already unlocked in this active browser session
    const activePin = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('askar_admin_pin') : null;
    return !serverResponded && Boolean(activePin && activePin.trim() === clean);
  };

  useEffect(() => {
    const urlParams = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
    const queryPin = urlParams?.get('pin') || urlParams?.get('auth');
    const savedPin = (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('askar_admin_pin') : null) || queryPin;
    const loginAt = typeof sessionStorage !== 'undefined' ? Number(sessionStorage.getItem('askar_admin_login_at') || '0') : 0;
    const lastActivity = typeof sessionStorage !== 'undefined' ? Number(sessionStorage.getItem('askar_admin_last_activity') || '0') : 0;
    const now = Date.now();

    if (savedPin) {
      if (loginAt && (now - loginAt > MAX_SESSION_LIFETIME_MS)) {
        clearAdminPin();
        setError('Session expired (12h maximum lifetime). Please re-enter PIN.');
        setCheckingInitial(false);
        return;
      }
      if (lastActivity && (now - lastActivity > INACTIVITY_TIMEOUT_MS)) {
        clearAdminPin();
        setError('Session expired due to 30 minutes of inactivity. Please re-enter PIN.');
        setCheckingInitial(false);
        return;
      }

      verifyPinOnServer(savedPin).then((valid) => {
        if (valid) {
          setAdminPin(savedPin);
          sessionStorage.setItem('askar_admin_login_at', String(loginAt || now));
          sessionStorage.setItem('askar_admin_last_activity', String(now));
          setIsAuthenticated(true);
        } else {
          clearAdminPin();
        }
        setCheckingInitial(false);
      });
    } else {
      setCheckingInitial(false);
    }
  }, []);

  useEffect(() => {
    if (!isAuthenticated) return;
    const updateActivity = () => {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem('askar_admin_last_activity', String(Date.now()));
      }
    };
    window.addEventListener('mousemove', updateActivity, { passive: true });
    window.addEventListener('keydown', updateActivity, { passive: true });
    window.addEventListener('click', updateActivity, { passive: true });

    const interval = setInterval(() => {
      const lastActivity = typeof sessionStorage !== 'undefined' ? Number(sessionStorage.getItem('askar_admin_last_activity') || '0') : 0;
      if (lastActivity && Date.now() - lastActivity > INACTIVITY_TIMEOUT_MS) {
        clearAdminPin();
        setIsAuthenticated(false);
        setError('Session locked due to 30 minutes of inactivity.');
      }
    }, 60000);

    return () => {
      window.removeEventListener('mousemove', updateActivity);
      window.removeEventListener('keydown', updateActivity);
      window.removeEventListener('click', updateActivity);
      clearInterval(interval);
    };
  }, [isAuthenticated]);

  const handleSubmit = async (pinToTest = pin) => {
    if (!pinToTest || pinToTest.length < 4) {
      setError('Please enter a 4-to-6 digit manager PIN.');
      return;
    }

    setVerifying(true);
    setError('');

    const isValid = await verifyPinOnServer(pinToTest);
    if (isValid) {
      setAdminPin(pinToTest);
      const now = String(Date.now());
      sessionStorage.setItem('askar_admin_login_at', now);
      sessionStorage.setItem('askar_admin_last_activity', now);
      setIsAuthenticated(true);
    } else {
      setError('Invalid Manager PIN. Access Denied.');
      setPin('');
    }
    setVerifying(false);
  };

  const handleKeyPress = (num) => {
    if (pin.length < 6) {
      const nextPin = pin + num;
      setPin(nextPin);
      setError('');
      if (nextPin.length >= 4) {
        handleSubmit(nextPin);
      }
    }
  };

  const handleDelete = () => {
    setPin(pin.slice(0, -1));
    setError('');
  };

  if (checkingInitial) {
    return (
      <div className="min-h-screen bg-black flex items-center justify-center text-[#F5EFE6]">
        <div className="flex items-center gap-3">
          <RefreshCw className="animate-spin text-[#E5D3B3]" size={22} />
          <span className="text-sm font-semibold tracking-wide text-[#C6BDB0]">Verifying Administrator Session...</span>
        </div>
      </div>
    );
  }

  if (!isAuthenticated) {
    return (
      <div
        className="min-h-screen bg-black flex flex-col items-center justify-center p-6 text-[#F5EFE6]"
        style={{
          backgroundImage: 'radial-gradient(circle at 50% 0%, rgba(229, 211, 179, 0.10) 0%, #000000 65%)'
        }}
      >
        <div className="noir-card noir-glow-dome max-w-[400px] w-full p-8 flex flex-col items-center">
          <div className="w-16 h-16 rounded-2xl bg-[#0F0E0D] border border-[rgba(245,239,230,0.16)] flex items-center justify-center mb-4 shadow-[inset_0_1px_0_rgba(245,239,230,0.14)]">
            <Shield size={30} className="text-[#E5D3B3]" />
          </div>

          <h2 className="text-xl font-extrabold tracking-tight text-[#F5EFE6] m-0">
            {storeBannerName === 'Askar Command' ? (
              <>Askar <span className="text-[#E5D3B3]">Command</span></>
            ) : (
              <>{storeBannerName} <span className="text-[#E5D3B3]">Back-Office</span></>
            )}
          </h2>
          <p className="text-xs text-[#7C7367] mt-1 mb-3 text-center">
            Authorized Back-Office Manager Access
          </p>
          <button
            type="button"
            onClick={() => setShowStoreSetup((v) => !v)}
            className="mb-4 px-3 py-1 rounded-full bg-[#0F0E0D] border border-[rgba(245,239,230,0.14)] text-[11px] font-semibold text-[#C6BDB0] hover:text-[#F5EFE6] inline-flex items-center gap-1.5 cursor-pointer"
          >
            <Store size={12} className="text-[#E5D3B3]" />
            <span>
              {getActiveStoreId() === DEFAULT_STORE_ID
                ? 'Connect Starter Store ID'
                : `Store: ${getActiveStoreId()} (Switch)`}
            </span>
          </button>

          {showStoreSetup && (
            <div className="w-full mb-4 p-3 rounded-2xl bg-[#0F0E0D] border border-[rgba(245,239,230,0.16)] space-y-2 text-xs">
              <div className="flex gap-1.5">
                <button
                  type="button"
                  onClick={() => setStoreSetupMode('serverless')}
                  className={`flex-1 py-1.5 rounded-lg font-semibold cursor-pointer ${
                    storeSetupMode === 'serverless' ? 'bg-[#E5D3B3] text-black' : 'bg-black/40 text-[#C6BDB0]'
                  }`}
                >
                  Cloud / Android
                </button>
                <button
                  type="button"
                  onClick={() => setStoreSetupMode('local')}
                  className={`flex-1 py-1.5 rounded-lg font-semibold cursor-pointer ${
                    storeSetupMode === 'local' ? 'bg-[#E5D3B3] text-black' : 'bg-black/40 text-[#C6BDB0]'
                  }`}
                >
                  Windows PC (:3000)
                </button>
              </div>
              <input
                type="text"
                value={storeSlugInput}
                onChange={(e) => setStoreSlugInput(e.target.value)}
                placeholder="Store slug (e.g. alnoor-riffa)"
                className="w-full px-3 py-2 rounded-lg bg-black/60 border border-white/10 font-mono text-xs text-white"
              />
              <div className="flex gap-1.5">
                <button
                  type="button"
                  disabled={connectingStore || !storeSlugInput.trim()}
                  onClick={async () => {
                    setConnectingStore(true);
                    setError('');
                    try {
                      const r = await verifyAndConnectStore(storeSlugInput, storeSetupMode);
                      setStoreBannerName(r.storeName);
                      setShowStoreSetup(false);
                    } catch (err) {
                      setError(err?.message || 'Store lookup failed');
                    } finally {
                      setConnectingStore(false);
                    }
                  }}
                  className="flex-1 py-2 rounded-lg bg-emerald-600 text-white font-bold cursor-pointer disabled:opacity-50"
                >
                  {connectingStore ? 'Connecting...' : 'Bind Store (PIN 0000)'}
                </button>
                {getActiveStoreId() !== DEFAULT_STORE_ID && (
                  <button
                    type="button"
                    onClick={() => {
                      clearActiveStoreBinding();
                      setStoreSlugInput('');
                      setStoreBannerName('Askar Command');
                      setShowStoreSetup(false);
                    }}
                    className="px-3 py-2 rounded-lg bg-rose-950/70 text-rose-300 font-bold cursor-pointer"
                  >
                    Reset
                  </button>
                )}
              </div>
            </div>
          )}

          <div className="flex gap-3 mb-5">
            {[0, 1, 2, 3].map((idx) => (
              <div
                key={idx}
                className={`w-3.5 h-3.5 rounded-full border transition-all duration-150 ${
                  pin.length > idx
                    ? 'bg-[#E5D3B3] border-[#F5EFE6] shadow-[0_0_12px_rgba(229,211,179,0.55)]'
                    : 'bg-transparent border-[rgba(245,239,230,0.22)]'
                }`}
              />
            ))}
          </div>

          {error && (
            <div className="flex items-center gap-2 bg-[#F87171]/10 border border-[#F87171]/30 text-[#F87171] px-3.5 py-2 rounded-xl text-xs mb-4 w-full">
              <AlertCircle size={15} className="shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <div className="grid grid-cols-3 gap-3 w-full mb-4">
            {['1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', '0', '⌫'].map((btn) => (
              <button
                key={btn}
                type="button"
                disabled={verifying}
                onClick={() => {
                  if (btn === 'C') setPin('');
                  else if (btn === '⌫') handleDelete();
                  else handleKeyPress(btn);
                }}
                className="noir-tile h-14 text-lg font-bold text-[#F5EFE6] flex items-center justify-center cursor-pointer active:scale-95 transition select-none hover:bg-[#161513]"
              >
                {btn}
              </button>
            ))}
          </div>

          <button
            type="button"
            disabled={verifying || pin.length < 4}
            onClick={() => handleSubmit()}
            className={`w-full h-12 rounded-full text-sm font-extrabold flex items-center justify-center gap-2 transition ${
              pin.length >= 4
                ? 'noir-cta-cream cursor-pointer'
                : 'bg-[#0F0E0D] border border-[rgba(245,239,230,0.08)] text-[#7C7367] cursor-not-allowed'
            }`}
          >
            {verifying ? (
              <RefreshCw className="animate-spin" size={18} />
            ) : (
              <>
                <span>Unlock Console</span>
                <ArrowRight size={17} />
              </>
            )}
          </button>
        </div>
      </div>
    );
  }

  return children;
}
