import React, { useEffect, useState } from 'react';
import {
  KeyRound,
  Store,
  Wifi,
  CheckCircle2,
  Sparkles,
  Loader2,
  X,
  ArrowRight,
  PackageCheck,
  ShieldCheck,
  MessageCircle,
  ExternalLink
} from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { DEFAULT_EDGE_API_URL, setActiveStoreBinding } from '../utils/apiConfig';

const CONTROL_API_URL = 'https://askar-control-api.layali-askar-pos.workers.dev';
const DEVICE_ID_STORAGE_KEY = 'askar_pos_device_id';

function getOrCreateDeviceId(): string {
  try {
    const existing = localStorage.getItem(DEVICE_ID_STORAGE_KEY);
    if (existing && existing.length >= 6) return existing;
    const generated = `dev_${crypto.randomUUID ? crypto.randomUUID().slice(0, 12) : Math.random().toString(36).slice(2, 14)}`;
    localStorage.setItem(DEVICE_ID_STORAGE_KEY, generated);
    return generated;
  } catch {
    return `dev_${Date.now().toString(36)}`;
  }
}

function getDeviceNameLabel(): string {
  return typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent)
    ? 'Sunmi-POS-APK'
    : 'Web-POS-Terminal';
}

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
type OnboardingStep = 'identity' | 'otp' | 'plan';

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

  // Tab 2: Gemini-Style Verified Self-Serve Onboarding
  const [onboardingStep, setOnboardingStep] = useState<OnboardingStep>('identity');
  const [storeName, setStoreName] = useState('');
  const [ownerPin, setOwnerPin] = useState('0000');
  const [phone, setPhone] = useState('');
  const [vatTrn, setVatTrn] = useState('');
  const [otpId, setOtpId] = useState('');
  const [waSessionId, setWaSessionId] = useState('');
  const [waVerifyUrl, setWaVerifyUrl] = useState('');
  const [waVerifyText, setWaVerifyText] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [otpDeliveryHint, setOtpDeliveryHint] = useState('');
  const [onboardingToken, setOnboardingToken] = useState('');
  const [trialEligible, setTrialEligible] = useState(true);
  const [existingTrialStoreId, setExistingTrialStoreId] = useState<string | null>(null);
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
        const deviceName = getDeviceNameLabel();
        const deviceId = getOrCreateDeviceId();
        res = await fetch(`${CONTROL_API_URL}/public/activate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code, deviceName, deviceId })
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

  const handleStartOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    setSuccessMsg('');
    setBusy(true);
    try {
      const res = await fetch(`${CONTROL_API_URL}/public/onboarding/start-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          storeName: storeName.trim(),
          phone: phone.trim()
        })
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || `Could not send verification code (HTTP ${res.status})`);
      }
      setOtpId(data.otpId);
      setWaSessionId(data.waSessionId || '');
      setWaVerifyUrl(data.waVerifyUrl || '');
      setWaVerifyText(data.waVerifyText || '');
      setOtpCode('');
      setOtpDeliveryHint(data.deliveryHint || 'Tap WhatsApp Verify or enter the 6-digit code.');
      setOnboardingStep('otp');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to send verification code.');
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (tab !== 'quick' || onboardingStep !== 'otp' || !waSessionId) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const res = await fetch(
          `${CONTROL_API_URL}/public/onboarding/wa-status?sessionId=${encodeURIComponent(waSessionId)}`,
          { cache: 'no-store' }
        );
        const data = await res.json().catch(() => null);
        if (cancelled) return;
        if (res.ok && data?.verified && data?.onboardingToken) {
          setOnboardingToken(data.onboardingToken);
          setTrialEligible(data.trialEligible !== false);
          setExistingTrialStoreId(data.existingStoreId || null);
          setSuccessMsg(`WhatsApp ${data.phone} verified automatically!`);
          setErrorMsg('');
          setOnboardingStep('plan');
        }
      } catch {
        // Ignore transient poll errors; next tick retries
      }
    };
    const timer = setInterval(poll, 2000);
    poll();
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [tab, onboardingStep, waSessionId]);

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    setSuccessMsg('');
    setBusy(true);
    try {
      const res = await fetch(`${CONTROL_API_URL}/public/onboarding/verify-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          otpId,
          code: otpCode.trim()
        })
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || `Invalid verification code (HTTP ${res.status})`);
      }
      setOnboardingToken(data.onboardingToken);
      setTrialEligible(data.trialEligible !== false);
      setExistingTrialStoreId(data.existingStoreId || null);
      setSuccessMsg(`WhatsApp ${data.phone} verified!`);
      setOnboardingStep('plan');
    } catch (err: any) {
      setErrorMsg(err?.message || 'OTP verification failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleProvisionSelfServe = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    setSuccessMsg('');
    setBusy(true);
    try {
      const deviceId = getOrCreateDeviceId();
      const deviceName = getDeviceNameLabel();
      const res = await fetch(`${CONTROL_API_URL}/public/onboarding/provision`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${onboardingToken}`
        },
        body: JSON.stringify({
          storeName: storeName.trim(),
          ownerPin: ownerPin.trim(),
          vatTrn: vatTrn.trim(),
          planTier,
          seedCatalog: seedGccCatalog,
          deviceId,
          deviceName
        })
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || `Provisioning failed (HTTP ${res.status})`);
      }
      const seeded = data.seedSummary?.insertedCount ? ` · ${data.seedSummary.insertedCount} Starter SKUs loaded` : '';
      setSuccessMsg(`"${data.storeName}" (${data.planTier}) provisioned${seeded}!`);
      finishActivation(data.storeId, data.storeName, data.planTier, {
        serverUrl: DEFAULT_EDGE_API_URL,
        featureFlags: data.featureFlags || null
      });
    } catch (err: any) {
      setErrorMsg(err?.message || 'Self-serve provisioning failed.');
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
              <span>2. Create New Store</span>
            </div>
            <p className="text-[11px] opacity-75 mt-1">Verify WhatsApp + Pick Plan (14d Trial)</p>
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
            <div className="space-y-4">
              {/* 3-Step Indicator */}
              <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-[#121012] border border-[#2b272a] text-[11px] font-bold">
                <span className={onboardingStep === 'identity' ? 'text-indigo-300' : 'text-emerald-400'}>
                  1. Owner Identity
                </span>
                <span className="text-[#555]">→</span>
                <span className={onboardingStep === 'otp' ? 'text-indigo-300' : onboardingStep === 'plan' ? 'text-emerald-400' : 'text-[#777]'}>
                  2. WhatsApp Verify
                </span>
                <span className="text-[#555]">→</span>
                <span className={onboardingStep === 'plan' ? 'text-indigo-300' : 'text-[#777]'}>
                  3. Choose Plan & Launch
                </span>
              </div>

              {onboardingStep === 'identity' && (
                <form onSubmit={handleStartOtp} className="space-y-4">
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
                        Owner WhatsApp (+973...) *
                      </label>
                      <input
                        type="tel"
                        value={phone}
                        onChange={(e) => setPhone(e.target.value)}
                        placeholder="+973 3XXX XXXX"
                        required
                        className="w-full h-11 px-3.5 rounded-xl bg-[#0b090a] border border-[#383336] focus:border-indigo-500 text-white text-sm font-mono outline-none"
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
                        VAT TRN (Optional)
                      </label>
                      <input
                        type="text"
                        value={vatTrn}
                        onChange={(e) => setVatTrn(e.target.value)}
                        placeholder="NBR 10% VAT Number"
                        className="w-full h-11 px-3.5 rounded-xl bg-[#0b090a] border border-[#383336] focus:border-indigo-500 text-white text-sm font-mono outline-none"
                      />
                    </div>
                  </div>
                  <button
                    type="submit"
                    disabled={busy || !storeName.trim() || phone.replace(/\D/g, '').length < 8 || ownerPin.length < 4}
                    className="w-full h-13 rounded-2xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white font-black text-sm flex items-center justify-center gap-2 cursor-pointer transition"
                  >
                    {busy ? <Loader2 size={18} className="animate-spin" /> : <ShieldCheck size={18} />}
                    <span>{busy ? 'Sending WhatsApp Code...' : 'Verify WhatsApp & Continue'}</span>
                  </button>
                </form>
              )}

              {onboardingStep === 'otp' && (
                <div className="space-y-4">
                  <div className="p-3.5 rounded-2xl bg-indigo-500/10 border border-indigo-500/30 text-xs text-indigo-200">
                    {otpDeliveryHint}
                  </div>

                  {waVerifyUrl && (
                    <div className="p-4 rounded-2xl bg-emerald-500/10 border border-emerald-500/35 flex flex-col sm:flex-row items-center gap-4">
                      <div className="bg-white p-2 rounded-xl shrink-0">
                        <QRCodeSVG value={waVerifyUrl} size={96} level="M" />
                      </div>
                      <div className="flex-1 space-y-2 text-center sm:text-left">
                        <div className="text-xs font-black text-emerald-300 flex items-center justify-center sm:justify-start gap-1.5">
                          <MessageCircle size={15} />
                          <span>1-Tap WhatsApp Instant Verification (Recommended)</span>
                        </div>
                        <p className="text-[11px] text-[#cfd5db] leading-snug">
                          Scan with your phone camera or tap below, then press <b>Send</b> in WhatsApp (<code>{waVerifyText}</code>). This screen unlocks automatically in 2 seconds.
                        </p>
                        <div className="flex flex-wrap items-center justify-center sm:justify-start gap-2 pt-0.5">
                          <a
                            href={waVerifyUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-black transition"
                          >
                            <span>Open WhatsApp &amp; Send</span>
                            <ExternalLink size={13} />
                          </a>
                          <span className="inline-flex items-center gap-1.5 text-[11px] font-mono text-emerald-300/90">
                            <Loader2 size={12} className="animate-spin" /> Waiting for WhatsApp send...
                          </span>
                        </div>
                      </div>
                    </div>
                  )}

                  <form onSubmit={handleVerifyOtp} className="space-y-3 pt-1 border-t border-[#2b272a]">
                    <div>
                      <label className="block text-[11px] font-bold uppercase text-[#adb5bd] mb-1.5">
                        Or Enter 6-Digit Support / OTP Code
                      </label>
                      <input
                        type="text"
                        inputMode="numeric"
                        value={otpCode}
                        onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                        placeholder="123456"
                        className="w-full h-12 px-4 rounded-2xl bg-[#0b090a] border border-[#383336] focus:border-indigo-500 text-white font-mono text-xl font-black tracking-[0.25em] text-center outline-none"
                      />
                    </div>
                    <div className="flex gap-2.5">
                      <button
                        type="button"
                        onClick={() => { setOnboardingStep('identity'); setWaSessionId(''); setErrorMsg(''); }}
                        className="h-12 px-4 rounded-2xl bg-[#221f21] hover:bg-[#2b272a] text-xs font-bold text-[#adb5bd] cursor-pointer"
                      >
                        Back
                      </button>
                      <button
                        type="submit"
                        disabled={busy || otpCode.length !== 6}
                        className="flex-1 h-12 rounded-2xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white font-black text-sm flex items-center justify-center gap-2 cursor-pointer transition"
                      >
                        {busy ? <Loader2 size={18} className="animate-spin" /> : <CheckCircle2 size={18} />}
                        <span>{busy ? 'Verifying...' : 'Confirm Code & Pick Plan'}</span>
                      </button>
                    </div>
                  </form>
                </div>
              )}

              {onboardingStep === 'plan' && (
                <form onSubmit={handleProvisionSelfServe} className="space-y-4">
                  {!trialEligible ? (
                    <div className="p-4 rounded-2xl bg-amber-500/15 border border-amber-500/40 text-xs text-amber-200 space-y-1">
                      <div className="font-black">Free Trial Already Claimed</div>
                      <div>
                        WhatsApp {phone} already registered store <code>{existingTrialStoreId || 'existing'}</code>. Use Tab 1 with an Activation Code from Askar Support (+973 33419252) to add another branch.
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="grid sm:grid-cols-3 gap-2.5">
                        {[
                          {
                            id: 'PLAN1_STARTER' as const,
                            name: 'Starter',
                            price: 'BD 15/mo',
                            counters: '1 Counter Serverless',
                            desc: 'POS, Khata, Produce Scale & Daily Reports'
                          },
                          {
                            id: 'PLAN2_LIVE_EYE' as const,
                            name: 'Live Eye',
                            price: 'BD 29/mo',
                            counters: 'Up to 3 Counters',
                            desc: 'Register Spy, Shift Audit & Owner WhatsApp'
                          },
                          {
                            id: 'PLAN3_AUTOPILOT' as const,
                            name: 'Auto-Pilot',
                            price: 'BD 69/mo',
                            counters: 'Up to 5 Counters',
                            desc: 'NBR 10% VAT, Direct PWA & Auto Recovery'
                          }
                        ].map((p) => {
                          const selected = planTier === p.id;
                          return (
                            <button
                              key={p.id}
                              type="button"
                              onClick={() => setPlanTier(p.id)}
                              className={`p-3.5 rounded-2xl border text-left transition cursor-pointer ${
                                selected
                                  ? 'bg-indigo-500/20 border-indigo-400 text-white shadow-lg'
                                  : 'bg-[#121012] border-[#2b272a] text-[#adb5bd] hover:bg-[#1a1719]'
                              }`}
                            >
                              <div className="flex items-center justify-between gap-1">
                                <span className="font-black text-xs text-white">{p.name}</span>
                                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300">
                                  14d Free
                                </span>
                              </div>
                              <div className="text-base font-black text-indigo-300 mt-1">{p.price}</div>
                              <div className="text-[10px] font-mono text-sky-300 mt-0.5">{p.counters}</div>
                              <div className="text-[11px] opacity-80 mt-1.5 leading-snug">{p.desc}</div>
                            </button>
                          );
                        })}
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
                            Creates your isolated Cloud DB with drinks, dairy, snacks & weighed produce ready to scan.
                          </div>
                        </div>
                      </label>

                      <button
                        type="submit"
                        disabled={busy}
                        className="w-full h-13 rounded-2xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white font-black text-sm flex items-center justify-center gap-2 cursor-pointer transition"
                      >
                        {busy ? <Loader2 size={18} className="animate-spin" /> : <Sparkles size={18} />}
                        <span>{busy ? 'Creating Isolated Cloud DB...' : 'Provision Store & Start 14-Day Trial'}</span>
                      </button>
                    </>
                  )}
                </form>
              )}
            </div>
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
