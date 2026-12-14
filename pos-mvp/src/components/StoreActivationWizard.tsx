import React, { useState } from 'react';
import {
  KeyRound,
  Store,
  Wifi,
  CheckCircle2,
  Sparkles,
  Loader2,
  X,
  ArrowRight,
  PackageCheck
} from 'lucide-react';
import { DEFAULT_EDGE_API_URL, setActiveStoreBinding } from '../utils/apiConfig';

const CONTROL_API_URL = 'https://askar-control-api.layali-askar-pos.workers.dev';

interface StoreActivationWizardProps {
  apiBase: string;
  canClose?: boolean;
  onClose?: () => void;
  onActivated: (info: {
    storeId: string;
    storeName: string;
    planTier: string;
  }) => void;
}

type SetupTab = 'code' | 'quick' | 'pair';

export default function StoreActivationWizard({
  apiBase,
  canClose = false,
  onClose,
  onActivated
}: StoreActivationWizardProps) {
  const base = (apiBase || '').replace(/\/$/, '');
  const [tab, setTab] = useState<SetupTab>('code');
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [successMsg, setSuccessMsg] = useState('');

  // Tab 1: 8-char Activation Code
  const [activationCode, setActivationCode] = useState('');
  const [seedCatalogOnActivate, setSeedCatalogOnActivate] = useState(true);

  // Tab 2: Quick Offline Coldstore Start
  const [storeName, setStoreName] = useState('');
  const [ownerPin, setOwnerPin] = useState('0000');
  const [phone, setPhone] = useState('');
  const [vatTrn, setVatTrn] = useState('');
  const [planTier, setPlanTier] = useState<'PLAN1_STARTER' | 'PLAN2_LIVE_EYE' | 'PLAN3_AUTOPILOT'>('PLAN1_STARTER');
  const [seedGccCatalog, setSeedGccCatalog] = useState(true);

  // Tab 3: Pair Counter 2 on LAN
  const [masterUrl, setMasterUrl] = useState('http://192.168.1.50:3000');

  const finishActivation = (
    storeId: string,
    name: string,
    tier: string,
    options?: { serverUrl?: string; featureFlags?: Record<string, any> | null }
  ) => {
    if (options?.featureFlags && typeof options.featureFlags === 'object') {
      try {
        localStorage.setItem(
          'askar_pos_tier_entitlements_v1',
          JSON.stringify({
            storeId,
            planTier: tier,
            flags: options.featureFlags
          })
        );
      } catch {
        // Ignore storage quota errors in restricted webviews
      }
    }
    setActiveStoreBinding({
      storeId,
      storeName: name,
      planTier: tier,
      serverUrl: options?.serverUrl
    });
    setTimeout(() => {
      onActivated({ storeId, storeName: name, planTier: tier });
    }, 650);
  };

  const handleActivateCode = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    setSuccessMsg('');
    setBusy(true);
    try {
      const code = activationCode.trim();
      const isServerlessEdge =
        !base || base.includes('.workers.dev') || base.includes('layali-askar-pos');

      let res: Response | null = null;
      let data: any = null;
      let usedServerlessDirect = isServerlessEdge;

      if (!isServerlessEdge) {
        res = await fetch(`${base}/api/setup/activate-code`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            code,
            seedCatalog: seedCatalogOnActivate
          })
        });
        if (res.status === 404) {
          usedServerlessDirect = true;
        } else {
          data = await res.json().catch(() => null);
        }
      }

      if (usedServerlessDirect) {
        const deviceName =
          typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent)
            ? 'Sunmi-POS-APK'
            : 'Web-POS-Terminal';
        res = await fetch(`${CONTROL_API_URL}/public/activate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code, deviceName })
        });
        data = await res.json().catch(() => null);
      }

      if (!res || !res.ok || !data?.success) {
        throw new Error(data?.error || `Activation failed (HTTP ${res?.status ?? 'network'})`);
      }

      setSuccessMsg(`Store "${data.storeName}" (${data.planTier}) activated!`);
      finishActivation(data.storeId, data.storeName, data.planTier, {
        serverUrl: usedServerlessDirect ? DEFAULT_EDGE_API_URL : undefined,
        featureFlags: data.featureFlags || null
      });
    } catch (err: any) {
      setErrorMsg(err?.message || 'Could not activate store code.');
    } finally {
      setBusy(false);
    }
  };

  const handleQuickStart = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    setSuccessMsg('');
    setBusy(true);
    try {
      const res = await fetch(`${base}/api/setup/quick-start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          storeName: storeName.trim(),
          ownerPin: ownerPin.trim(),
          phone: phone.trim(),
          vatTrn: vatTrn.trim(),
          planTier,
          seedGccCatalog
        })
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || `Quick-start failed (HTTP ${res.status})`);
      }
      const seeded = data.seedSummary?.inserted ? ` · ${data.seedSummary.inserted} Starter SKUs loaded` : '';
      setSuccessMsg(`"${data.storeName}" ready${seeded}!`);
      finishActivation(data.storeId, data.storeName, data.planTier);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Quick-start setup failed.');
    } finally {
      setBusy(false);
    }
  };

  const handlePairLan = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    setSuccessMsg('');
    setBusy(true);
    try {
      const res = await fetch(`${base}/api/setup/pair-lan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ masterUrl: masterUrl.trim() })
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || `Pairing failed (HTTP ${res.status})`);
      }
      setSuccessMsg(`Paired with Master Box "${data.storeName}"!`);
      finishActivation(data.storeId, data.storeName, 'PLAN2_LIVE_EYE');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to connect to Master Box.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[100000] bg-[#0b090a] text-[#f8f9fa] flex items-center justify-center p-4 select-none overflow-y-auto">
      <div className="w-full max-w-[780px] bg-[#161416] border border-[#2b272a] rounded-3xl shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="px-6 py-5 bg-[#121012] border-b border-[#2b272a] flex items-center justify-between gap-4">
          <div className="flex items-center gap-3.5">
            <div className="w-11 h-11 rounded-2xl bg-emerald-500/15 border border-emerald-500/40 text-emerald-400 flex items-center justify-center font-black text-lg">
              A1
            </div>
            <div>
              <h1 className="text-xl font-black tracking-tight text-white flex items-center gap-2">
                Askar One — Store Setup
                <span className="text-[10px] font-mono font-bold uppercase px-2 py-0.5 rounded-full bg-indigo-500/15 text-indigo-300 border border-indigo-500/30">
                  Enterprise All-in-One
                </span>
              </h1>
              <p className="text-xs text-[#adb5bd] mt-0.5">
                Activate your store in under 60 seconds. No `.env` files or command line needed.
              </p>
            </div>
          </div>
          {canClose && onClose && (
            <button
              type="button"
              onClick={onClose}
              className="w-9 h-9 rounded-xl bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] text-[#adb5bd] hover:text-white flex items-center justify-center cursor-pointer"
              title="Close Setup"
            >
              <X size={16} />
            </button>
          )}
        </div>

        {/* Mode Switcher Tabs */}
        <div className="grid grid-cols-3 gap-2 p-4 bg-[#121012]/60 border-b border-[#2b272a]">
          <button
            type="button"
            onClick={() => { setTab('code'); setErrorMsg(''); }}
            className={`p-3 rounded-2xl border text-left transition cursor-pointer ${
              tab === 'code'
                ? 'bg-emerald-500/15 border-emerald-500/50 text-white'
                : 'bg-[#1a1719] border-[#2b272a] text-[#adb5bd] hover:bg-[#221f21]'
            }`}
          >
            <div className="flex items-center gap-2 text-xs font-black">
              <KeyRound size={15} className="text-emerald-400" />
              <span>1. Store Code</span>
            </div>
            <p className="text-[11px] opacity-75 mt-1">Enter 8-char code from Control Plane</p>
          </button>

          <button
            type="button"
            onClick={() => { setTab('quick'); setErrorMsg(''); }}
            className={`p-3 rounded-2xl border text-left transition cursor-pointer ${
              tab === 'quick'
                ? 'bg-indigo-500/15 border-indigo-500/50 text-white'
                : 'bg-[#1a1719] border-[#2b272a] text-[#adb5bd] hover:bg-[#221f21]'
            }`}
          >
            <div className="flex items-center gap-2 text-xs font-black">
              <Store size={15} className="text-indigo-400" />
              <span>2. Offline Quick-Start</span>
            </div>
            <p className="text-[11px] opacity-75 mt-1">Local shop setup + GCC starter SKUs</p>
          </button>

          <button
            type="button"
            onClick={() => { setTab('pair'); setErrorMsg(''); }}
            className={`p-3 rounded-2xl border text-left transition cursor-pointer ${
              tab === 'pair'
                ? 'bg-amber-500/15 border-amber-500/50 text-white'
                : 'bg-[#1a1719] border-[#2b272a] text-[#adb5bd] hover:bg-[#221f21]'
            }`}
          >
            <div className="flex items-center gap-2 text-xs font-black">
              <Wifi size={15} className="text-amber-400" />
              <span>3. Pair Counter 2</span>
            </div>
            <p className="text-[11px] opacity-75 mt-1">Connect to Master Store Box on Wi-Fi</p>
          </button>
        </div>

        {/* Body */}
        <div className="p-6">
          {errorMsg && (
            <div className="mb-4 px-4 py-3 rounded-xl bg-rose-500/15 border border-rose-500/40 text-rose-200 text-xs font-semibold">
              {errorMsg}
            </div>
          )}
          {successMsg && (
            <div className="mb-4 px-4 py-3 rounded-xl bg-emerald-500/15 border border-emerald-500/40 text-emerald-200 text-xs font-bold flex items-center gap-2">
              <CheckCircle2 size={16} />
              <span>{successMsg}</span>
            </div>
          )}

          {tab === 'code' && (
            <form onSubmit={handleActivateCode} className="space-y-4">
              <div>
                <label className="block text-xs font-bold uppercase tracking-wider text-[#adb5bd] mb-2">
                  8-Character Activation Code
                </label>
                <input
                  type="text"
                  value={activationCode}
                  onChange={(e) => setActivationCode(e.target.value.toUpperCase())}
                  placeholder="ASK-XXXX-XX"
                  autoFocus
                  className="w-full h-14 px-4 rounded-2xl bg-[#0b090a] border border-[#383336] focus:border-emerald-500 text-white font-mono text-2xl font-black tracking-[0.2em] text-center outline-none"
                />
                <p className="text-[11px] text-[#adb5bd] mt-2">
                  This links your store's Cloud DB, Plan Tier features, VAT/Brand profile, and Telemetry automatically.
                </p>
              </div>

              <label className="flex items-center gap-3 p-3.5 rounded-2xl bg-[#121012] border border-[#2b272a] cursor-pointer">
                <input
                  type="checkbox"
                  checked={seedCatalogOnActivate}
                  onChange={(e) => setSeedCatalogOnActivate(e.target.checked)}
                  className="w-4 h-4 accent-emerald-500"
                />
                <div className="text-xs">
                  <div className="font-bold text-white flex items-center gap-1.5">
                    <PackageCheck size={14} className="text-emerald-400" />
                    Auto-load Bahrain/GCC Coldstore SKUs if catalog is empty
                  </div>
                  <div className="text-[#adb5bd] text-[11px]">
                    Instant bottled water, dairy, drinks, snacks, staples & weighed produce items.
                  </div>
                </div>
              </label>

              <button
                type="submit"
                disabled={busy || activationCode.replace(/[^A-Za-z0-9]/g, '').length < 6}
                className="w-full h-13 rounded-2xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white font-black text-sm flex items-center justify-center gap-2 cursor-pointer transition"
              >
                {busy ? <Loader2 size={18} className="animate-spin" /> : <Sparkles size={18} />}
                <span>{busy ? 'Activating Store...' : 'Activate & Launch Store'}</span>
                {!busy && <ArrowRight size={16} />}
              </button>
            </form>
          )}

          {tab === 'quick' && (
            <form onSubmit={handleQuickStart} className="space-y-4">
              <div className="grid sm:grid-cols-2 gap-3.5">
                <div>
                  <label className="block text-[11px] font-bold uppercase text-[#adb5bd] mb-1.5">
                    Shop / Coldstore Name *
                  </label>
                  <input
                    type="text"
                    value={storeName}
                    onChange={(e) => setStoreName(e.target.value)}
                    placeholder="e.g. Al Noor Coldstore"
                    required
                    className="w-full h-11 px-3.5 rounded-xl bg-[#0b090a] border border-[#383336] focus:border-indigo-500 text-white text-sm font-bold outline-none"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold uppercase text-[#adb5bd] mb-1.5">
                    Owner Manager PIN (4-6 digits) *
                  </label>
                  <input
                    type="password"
                    inputMode="numeric"
                    value={ownerPin}
                    onChange={(e) => setOwnerPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    placeholder="0000"
                    required
                    className="w-full h-11 px-3.5 rounded-xl bg-[#0b090a] border border-[#383336] focus:border-indigo-500 text-white text-sm font-mono font-bold outline-none"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold uppercase text-[#adb5bd] mb-1.5">
                    WhatsApp / Store Phone
                  </label>
                  <input
                    type="text"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    placeholder="+973 3XXX XXXX"
                    className="w-full h-11 px-3.5 rounded-xl bg-[#0b090a] border border-[#383336] focus:border-indigo-500 text-white text-sm outline-none"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold uppercase text-[#adb5bd] mb-1.5">
                    Plan Mode
                  </label>
                  <select
                    value={planTier}
                    onChange={(e) => setPlanTier(e.target.value as any)}
                    className="w-full h-11 px-3.5 rounded-xl bg-[#0b090a] border border-[#383336] focus:border-indigo-500 text-white text-xs font-bold outline-none"
                  >
                    <option value="PLAN1_STARTER">Plan 1 — Starter (All-in-One POS)</option>
                    <option value="PLAN2_LIVE_EYE">Plan 2 — Live Eye (POS + Owner Hub)</option>
                    <option value="PLAN3_AUTOPILOT">Plan 3 — Auto-Pilot (Full ERP)</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-bold uppercase text-[#adb5bd] mb-1.5">
                  VAT TRN (Optional)
                </label>
                <input
                  type="text"
                  value={vatTrn}
                  onChange={(e) => setVatTrn(e.target.value)}
                  placeholder="NBR 10% VAT Registration Number"
                  className="w-full h-11 px-3.5 rounded-xl bg-[#0b090a] border border-[#383336] focus:border-indigo-500 text-white text-sm font-mono outline-none"
                />
              </div>

              <label className="flex items-center gap-3 p-3.5 rounded-2xl bg-[#121012] border border-[#2b272a] cursor-pointer">
                <input
                  type="checkbox"
                  checked={seedGccCatalog}
                  onChange={(e) => setSeedGccCatalog(e.target.checked)}
                  className="w-4 h-4 accent-indigo-500"
                />
                <div className="text-xs">
                  <div className="font-bold text-white">Pre-load Bahrain / GCC Coldstore Starter SKUs</div>
                  <div className="text-[#adb5bd] text-[11px]">
                    Start scanning popular drinks, dairy, bread, snacks & produce immediately.
                  </div>
                </div>
              </label>

              <button
                type="submit"
                disabled={busy || !storeName.trim() || ownerPin.length < 4}
                className="w-full h-13 rounded-2xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white font-black text-sm flex items-center justify-center gap-2 cursor-pointer transition"
              >
                {busy ? <Loader2 size={18} className="animate-spin" /> : <Store size={18} />}
                <span>{busy ? 'Preparing Local Store...' : 'Create Store & Open POS'}</span>
              </button>
            </form>
          )}

          {tab === 'pair' && (
            <form onSubmit={handlePairLan} className="space-y-4">
              <div>
                <label className="block text-xs font-bold uppercase tracking-wider text-[#adb5bd] mb-2">
                  Master Store Box LAN Address
                </label>
                <input
                  type="url"
                  value={masterUrl}
                  onChange={(e) => setMasterUrl(e.target.value)}
                  placeholder="http://192.168.1.50:3000"
                  required
                  className="w-full h-12 px-4 rounded-2xl bg-[#0b090a] border border-[#383336] focus:border-amber-500 text-white font-mono text-base font-bold outline-none"
                />
                <p className="text-[11px] text-[#adb5bd] mt-2">
                  For Plan 2+ multi-counter setups. This counter shares live stock, sales, and Khata cards with the Master PC over local Wi-Fi (&lt;2ms).
                </p>
              </div>
              <button
                type="submit"
                disabled={busy || !masterUrl.trim()}
                className="w-full h-13 rounded-2xl bg-amber-600 hover:bg-amber-500 disabled:opacity-40 text-white font-black text-sm flex items-center justify-center gap-2 cursor-pointer transition"
              >
                {busy ? <Loader2 size={18} className="animate-spin" /> : <Wifi size={18} />}
                <span>{busy ? 'Testing LAN Connection...' : 'Pair Counter to Master Box'}</span>
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
