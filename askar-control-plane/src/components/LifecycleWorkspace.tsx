import React, { useEffect, useState } from 'react';
import {
  PlusCircle,
  Send,
  GitBranch,
  ToggleRight,
  MessageSquare,
  Power,
  HardDrive,
  Landmark,
  RefreshCw,
  CreditCard,
  Lock,
  Database
} from 'lucide-react';
import { controlFetch } from '../api';

export function LifecycleWorkspace({
  stores,
  commandsData,
  releasesData,
  digestAlerts,
  onRefresh,
  setStatusBanner
}: {
  stores: any[];
  commandsData: { commands: any[]; featureFlags: any[] };
  releasesData: { releases: any[]; storeRings: any[] };
  digestAlerts: any[];
  onRefresh: () => Promise<void>;
  setStatusBanner: (msg: string) => void;
}) {
  const [targetStoreId, setTargetStoreId] = useState(stores[0]?.id || 'store_askar_01');
  const [dispatching, setDispatching] = useState(false);
  const [switchingTier, setSwitchingTier] = useState(false);
  const [updatingBilling, setUpdatingBilling] = useState(false);
  const [seedingCatalog, setSeedingCatalog] = useState(false);
  const [pinInputs, setPinInputs] = useState<Record<string, string>>({});

  // Provisioning form state
  const [tenantName, setTenantName] = useState('');
  const [storeName, setStoreName] = useState('');
  const [storeSlug, setStoreSlug] = useState('');
  const [region, setRegion] = useState('Bahrain');
  const [ownerPhone, setOwnerPhone] = useState('');
  const [planTier, setPlanTier] = useState('PLAN1_STARTER');
  const [startTrial, setStartTrial] = useState(false);
  const [crNumber, setCrNumber] = useState('');
  const [vatTrn, setVatTrn] = useState('');
  const [benefitPayIban, setBenefitPayIban] = useState('');
  const [provisioning, setProvisioning] = useState(false);
  const [provisionOutput, setProvisionOutput] = useState<string>('');
  const [provisionMeta, setProvisionMeta] = useState<any>(null);
  const [sendingDigest, setSendingDigest] = useState(false);
  const [togglingSelfServe, setTogglingSelfServe] = useState(false);

  const allowSelfServeOnboarding =
    (commandsData as any)?.allowSelfServeOnboarding !== undefined
      ? Boolean((commandsData as any).allowSelfServeOnboarding)
      : true;

  useEffect(() => {
    const next: Record<string, string> = {};
    for (const sr of releasesData.storeRings || []) {
      next[sr.id] = String(sr.pinnedVersion || '');
    }
    setPinInputs((prev) => ({ ...next, ...prev }));
  }, [releasesData.storeRings]);

  const tierPresets: any[] = (commandsData as any)?.tierPresets || [
    { id: 'PLAN1_STARTER', shortName: 'Starter', monthlyPriceBhd: 15, maxCounters: 1, supplierBillLimit: 0, deploymentMode: 'SERVERLESS', tagline: '1 Counter Serverless POS + Counter Reports + Catalog/Produce/Barcodes + Khata' },
    { id: 'PLAN2_LIVE_EYE', shortName: 'Live Eye', monthlyPriceBhd: 29, maxCounters: 3, supplierBillLimit: 0, deploymentMode: 'HYBRID_EDGE', tagline: 'Up to 3 Counters + Hybrid Edge Sync + Register Spy + Shift Audit + Owner WhatsApp' },
    { id: 'PLAN3_AUTOPILOT', shortName: 'Auto-Pilot', monthlyPriceBhd: 69, maxCounters: 5, supplierBillLimit: 50, deploymentMode: 'HYBRID_EDGE', tagline: 'Up to 5 Counters + NBR VAT + 2-Way WhatsApp Approvals + Auto Recovery + Direct PWA' },
    { id: 'ENTERPRISE', shortName: 'Enterprise', monthlyPriceBhd: 139, maxCounters: 99, supplierBillLimit: -1, deploymentMode: 'HYBRID_EDGE', tagline: 'Unlimited Counters & Bills + Dedicated Accountant Pod + AI/IoT + Multi-Branch Fleet' }
  ];

  const selectedStoreFlagsRow = (commandsData.featureFlags || []).find(
    (f: any) => f.storeId === targetStoreId
  );
  let parsedFlags: Record<string, boolean> = {
    corePosAndKhata: true,
    counterReportsAndDatedTx: true,
    catalogStockAndProduce: true,
    DualWalletMess: true,
    BenefitPay: true,
    ScaleBarcodeParser: true,
    MaintenanceMode: false,
    SubscriptionSuspended: false
  };
  try {
    if (selectedStoreFlagsRow?.flagsJson) {
      parsedFlags = { ...parsedFlags, ...JSON.parse(selectedStoreFlagsRow.flagsJson) };
    }
  } catch {}

  const selectedStoreObj = stores.find((s) => s.id === targetStoreId);
  const isLicensed = selectedStoreObj ? Number(selectedStoreObj.licensed) === 1 : true;
  const activeStoreTier = String(selectedStoreObj?.planTier || 'PLAN1_STARTER');
  const activeBillingStatus = String(selectedStoreObj?.billingStatus || 'ACTIVE');
  const activeTierPreset = tierPresets.find((t) => t.id === activeStoreTier) || tierPresets[0];

  const handleBillingTransition = async (nextBillingStatus: string) => {
    if (
      nextBillingStatus === 'HARD_SUSPENDED' &&
      !window.confirm(`HARD SUSPEND ${targetStoreId}? This locks new POS shifts until invoice payment clears.`)
    ) {
      return;
    }
    setUpdatingBilling(true);
    try {
      const res = await controlFetch(`/control/stores/${encodeURIComponent(targetStoreId)}/billing`, {
        method: 'POST',
        body: JSON.stringify({ billingStatus: nextBillingStatus })
      });
      setStatusBanner(
        `Billing FSM for ${targetStoreId} -> ${res.billingStatus} (licensed=${res.licensed ? 'YES' : 'NO'})`
      );
      await onRefresh();
    } catch (err: any) {
      setStatusBanner(`Billing update failed: ${err.message}`);
    } finally {
      setUpdatingBilling(false);
    }
  };

  const handleSeedGccCatalog = async (storeIdToSeed: string) => {
    if (storeIdToSeed === 'store_askar_01') {
      setStatusBanner('Safety lock: live flagship store_askar_01 cannot be bulk-seeded.');
      return;
    }
    if (!window.confirm(`Seed Bahrain/GCC Starter SKU Catalog into ${storeIdToSeed}? Existing barcodes are skipped safely.`)) {
      return;
    }
    setSeedingCatalog(true);
    try {
      const res = await controlFetch(`/control/stores/${encodeURIComponent(storeIdToSeed)}/seed-catalog`, {
        method: 'POST',
        body: JSON.stringify({})
      });
      setStatusBanner(
        `Seeded GCC Catalog into ${storeIdToSeed}: ${res.insertedCount} inserted, ${res.skippedExistingCount} skipped.`
      );
      await onRefresh();
    } catch (err: any) {
      setStatusBanner(`Catalog seed failed: ${err.message}`);
    } finally {
      setSeedingCatalog(false);
    }
  };

  const handleSwitchTier = async (nextTier: string) => {
    if (!nextTier || nextTier === activeStoreTier) return;
    if (!window.confirm(`Switch ${targetStoreId} to ${nextTier} and sync preset feature flags to the counter?`)) {
      return;
    }
    setSwitchingTier(true);
    try {
      const res = await controlFetch(`/control/stores/${encodeURIComponent(targetStoreId)}/tier`, {
        method: 'POST',
        body: JSON.stringify({ planTier: nextTier, syncFlags: true })
      });
      setStatusBanner(
        `Switched ${targetStoreId} -> ${res.shortName} (BD ${res.monthlyPriceBhd}/mo · ${res.deploymentMode}) & synced flags.`
      );
      await onRefresh();
    } catch (err: any) {
      setStatusBanner(`Tier switch failed: ${err.message}`);
    } finally {
      setSwitchingTier(false);
    }
  };

  const dispatchCommand = async (commandType: string, payload: Record<string, any> = {}) => {
    setDispatching(true);
    try {
      const res = await controlFetch('/control/commands', {
        method: 'POST',
        body: JSON.stringify({ storeId: targetStoreId, commandType, payload })
      });
      setStatusBanner(
        `Signed Ed25519 command ${commandType} queued for ${targetStoreId} (sig ${res.signaturePreview})`
      );
      await onRefresh();
    } catch (err: any) {
      setStatusBanner(`Command error: ${err.message}`);
    } finally {
      setDispatching(false);
    }
  };

  const handleToggleFlag = async (flagKey: string) => {
    const nextFlags = { ...parsedFlags, [flagKey]: !parsedFlags[flagKey] };
    await dispatchCommand('SET_FEATURE_FLAGS', { flags: nextFlags });
  };

  const handleProvisionStore = async (e: React.FormEvent) => {
    e.preventDefault();
    setProvisioning(true);
    setProvisionOutput('');
    setProvisionMeta(null);
    try {
      const res = await controlFetch('/control/stores/provision', {
        method: 'POST',
        body: JSON.stringify({
          tenantName,
          storeName,
          storeSlug,
          region,
          ownerPhone,
          planTier,
          startTrial,
          brandProfile: {
            displayName: storeName,
            phone: ownerPhone,
            whatsappSender: ownerPhone,
            crNumber,
            vatTrn,
            benefitPayIban
          }
        })
      });
      setProvisionOutput(res.bootstrapEnv || '');
      setProvisionMeta(res);
      setStatusBanner(
        `Provisioned ${res.planTier} DB ${res.tursoDbName} (${res.schemaBootstrapped ? `${res.statementsExecuted} DDL OK` : 'DDL pending'})`
      );
      setTenantName('');
      setStoreName('');
      setStoreSlug('');
      setCrNumber('');
      setVatTrn('');
      setBenefitPayIban('');
      await onRefresh();
    } catch (err: any) {
      setStatusBanner(`Provision error: ${err.message}`);
    } finally {
      setProvisioning(false);
    }
  };

  const handleStageChange = async (appTarget: string, rolloutStage: string, paused?: boolean) => {
    try {
      await controlFetch('/control/releases', {
        method: 'POST',
        body: JSON.stringify({ appTarget, rolloutStage, paused })
      });
      setStatusBanner(`Updated release ring for ${appTarget}`);
      await onRefresh();
    } catch (err: any) {
      setStatusBanner(`Release update error: ${err.message}`);
    }
  };

  const handleStoreRingChange = async (storeId: string, rolloutRing: string, pinnedVersion?: string) => {
    try {
      await controlFetch(`/control/stores/${encodeURIComponent(storeId)}/rollout-ring`, {
        method: 'POST',
        body: JSON.stringify({
          rolloutRing,
          ...(pinnedVersion !== undefined ? { pinnedVersion } : {})
        })
      });
      setStatusBanner(
        `Updated ${storeId} -> ${rolloutRing}${pinnedVersion ? ` (pinned ${pinnedVersion})` : ''}`
      );
      await onRefresh();
    } catch (err: any) {
      setStatusBanner(`Ring change failed: ${err.message}`);
    }
  };

  const handleSendDigest = async () => {
    setSendingDigest(true);
    try {
      const res = await controlFetch('/control/digest/send', { method: 'POST' });
      setStatusBanner(`Morning Brief sent via WhatsApp (${res.status})!`);
      await onRefresh();
    } catch (err: any) {
      setStatusBanner(`Digest send failed: ${err.message}`);
    } finally {
      setSendingDigest(false);
    }
  };

  const handleToggleSelfServe = async () => {
    const nextVal = !allowSelfServeOnboarding;
    if (
      !nextVal &&
      !window.confirm('Pause public self-serve merchant signups? Existing stores remain online.')
    ) {
      return;
    }
    setTogglingSelfServe(true);
    try {
      const res = await controlFetch('/control/onboarding/settings', {
        method: 'POST',
        body: JSON.stringify({ allowSelfServeOnboarding: nextVal })
      });
      setStatusBanner(
        `Self-Serve Onboarding ${res.allowSelfServeOnboarding ? 'ENABLED' : 'PAUSED'}`
      );
      await onRefresh();
    } catch (err: any) {
      setStatusBanner(`Toggle self-serve failed: ${err.message}`);
    } finally {
      setTogglingSelfServe(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Ed25519 Signed Remote Control & Runbooks */}
      <section className="rounded-2xl border border-slate-800/80 bg-slate-950/70 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-white flex items-center gap-2">
              <Send className="w-4 h-4 text-emerald-400" />
              Ed25519 Signed Remote Control & Tier Entitlements
            </h2>
            {selectedStoreObj && (
              <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] font-mono text-slate-400">
                <span className="rounded bg-emerald-500/15 border border-emerald-500/30 px-2 py-0.5 text-emerald-300">
                  {activeTierPreset?.shortName || activeStoreTier} · BD {selectedStoreObj.monthlyPriceBhd ?? activeTierPreset?.monthlyPriceBhd ?? 15}/mo
                </span>
                <span className="rounded bg-sky-500/15 border border-sky-500/30 px-2 py-0.5 text-sky-300">
                  {selectedStoreObj.deploymentMode || activeTierPreset?.deploymentMode || 'SERVERLESS'}
                </span>
                <span className="rounded bg-indigo-500/15 border border-indigo-500/30 px-2 py-0.5 text-indigo-300">
                  {selectedStoreObj.provisioningSource === 'SELF_SERVE' ? 'SELF-SERVE' : 'FOUNDER'}
                </span>
                <span>
                  Seats: {selectedStoreObj.seatCount ?? 0}/{selectedStoreObj.maxCounters ?? activeTierPreset?.maxCounters ?? 1} · Bills:{' '}
                  {Number(selectedStoreObj.supplierBillLimit ?? activeTierPreset?.supplierBillLimit ?? 0) < 0
                    ? 'Unlimited'
                    : selectedStoreObj.supplierBillLimit ?? activeTierPreset?.supplierBillLimit ?? 0}
                </span>
                {selectedStoreObj.ownerPhone && (
                  <span className="text-slate-300">Owner: {selectedStoreObj.ownerPhone}</span>
                )}
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={togglingSelfServe}
              onClick={handleToggleSelfServe}
              className={`rounded-lg border px-2.5 py-1.5 text-[11px] font-mono cursor-pointer disabled:opacity-50 ${
                allowSelfServeOnboarding
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                  : 'border-rose-500/40 bg-rose-500/15 text-rose-300'
              }`}
              title="Global kill-switch for public merchant self-serve OTP onboarding"
            >
              Self-Serve Signups: {allowSelfServeOnboarding ? 'LIVE' : 'PAUSED'}
            </button>
            <select
              value={targetStoreId}
              onChange={(e) => setTargetStoreId(e.target.value)}
              className="rounded-lg border border-slate-800 bg-slate-900 px-3 py-1.5 text-xs font-mono text-white"
            >
              {stores.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.storeName} ({s.id})
                </option>
              ))}
            </select>
            <select
              value={activeStoreTier}
              disabled={switchingTier}
              onChange={(e) => handleSwitchTier(e.target.value)}
              className="rounded-lg border border-amber-500/30 bg-slate-900 px-3 py-1.5 text-xs font-mono text-amber-300"
              title="Switch store SaaS tier and push preset feature flags"
            >
              {tierPresets.map((tp: any) => (
                <option key={tp.id} value={tp.id}>
                  Plan: {tp.shortName} (BD {tp.monthlyPriceBhd}/mo)
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="flex flex-wrap gap-2">
          <button
            disabled={dispatching}
            onClick={() => dispatchCommand('FORCE_FINANCIAL_PROOF')}
            className="flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 hover:bg-emerald-500/20 px-3 py-1.5 text-xs text-emerald-300 cursor-pointer"
          >
            <Landmark className="w-3.5 h-3.5" /> Force 6-Invariant & Merkle Proof
          </button>
          <button
            disabled={dispatching}
            onClick={() => dispatchCommand('FORCE_WAL_CHECKPOINT', { mode: 'TRUNCATE' })}
            className="flex items-center gap-1.5 rounded-lg border border-sky-500/30 bg-sky-500/10 hover:bg-sky-500/20 px-3 py-1.5 text-xs text-sky-300 cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" /> Force SQLite WAL Checkpoint
          </button>
          <button
            disabled={dispatching}
            onClick={() => dispatchCommand('FORCE_HOT_BACKUP')}
            className="flex items-center gap-1.5 rounded-lg border border-sky-500/30 bg-sky-500/10 hover:bg-sky-500/20 px-3 py-1.5 text-xs text-sky-300 cursor-pointer"
          >
            <HardDrive className="w-3.5 h-3.5" /> Trigger Off-Device Hot Backup
          </button>
          <button
            disabled={dispatching}
            onClick={() => {
              if (window.confirm(`${isLicensed ? 'SUSPEND' : 'RESTORE'} license for ${targetStoreId}?`)) {
                dispatchCommand('SET_LICENSE_STATUS', { licensed: !isLicensed });
              }
            }}
            className={`flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium cursor-pointer ${
              isLicensed
                ? 'border-rose-500/40 bg-rose-500/10 hover:bg-rose-500/20 text-rose-300'
                : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
            }`}
          >
            <Power className="w-3.5 h-3.5" />
            {isLicensed ? 'Suspend Store License (Kill-Switch)' : 'Restore Store License'}
          </button>
          <button
            disabled={seedingCatalog || targetStoreId === 'store_askar_01'}
            onClick={() => handleSeedGccCatalog(targetStoreId)}
            title={
              targetStoreId === 'store_askar_01'
                ? 'Protected: live flagship store_askar_01 cannot be bulk-seeded'
                : 'Seed Bahrain/GCC coldstore starter SKUs into store Turso DB'
            }
            className="flex items-center gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/10 hover:bg-amber-500/20 px-3 py-1.5 text-xs text-amber-300 cursor-pointer disabled:opacity-40"
          >
            <Database className="w-3.5 h-3.5" />
            {seedingCatalog ? 'Seeding...' : 'Seed GCC Starter Catalog (BH)'}
          </button>
        </div>

        {/* Subscription & Soft-to-Hard Dunning Finite State Machine */}
        <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-3.5 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-white">
              <CreditCard className="w-3.5 h-3.5 text-sky-400" />
              Subscription & Dunning Lifecycle FSM
              <span
                className={`rounded-full border px-2 py-0.5 text-[10px] font-mono ${
                  activeBillingStatus === 'ACTIVE'
                    ? 'border-emerald-500/30 bg-emerald-500/15 text-emerald-300'
                    : activeBillingStatus === 'TRIAL'
                    ? 'border-sky-500/30 bg-sky-500/15 text-sky-300'
                    : activeBillingStatus === 'PAST_DUE_GRACE' || activeBillingStatus === 'SOFT_LOCKED'
                    ? 'border-amber-500/30 bg-amber-500/15 text-amber-300'
                    : 'border-rose-500/30 bg-rose-500/15 text-rose-300'
                }`}
              >
                {activeBillingStatus}
              </span>
            </div>
            <div className="text-[11px] font-mono text-slate-400">
              {selectedStoreObj?.trialEndsAt ? `Trial Ends: ${String(selectedStoreObj.trialEndsAt).slice(0, 10)} · ` : ''}
              {selectedStoreObj?.graceEndsAt ? `Grace Ends: ${String(selectedStoreObj.graceEndsAt).slice(0, 10)} · ` : ''}
              {selectedStoreObj?.lastInvoiceAt ? `Last Paid: ${String(selectedStoreObj.lastInvoiceAt).slice(0, 10)}` : 'No invoice timestamp'}
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            {[
              { id: 'TRIAL', label: '14d Trial', cls: 'border-sky-500/30 bg-sky-500/10 text-sky-300' },
              { id: 'ACTIVE', label: 'Mark Paid (ACTIVE)', cls: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300' },
              { id: 'PAST_DUE_GRACE', label: 'Past-Due Grace (Days 1-5)', cls: 'border-amber-500/30 bg-amber-500/10 text-amber-300' },
              { id: 'SOFT_LOCKED', label: 'Soft-Lock Back-Office (POS Online)', cls: 'border-amber-500/40 bg-amber-500/15 text-amber-200' },
              { id: 'HARD_SUSPENDED', label: 'Hard Suspend (Day 15+)', cls: 'border-rose-500/40 bg-rose-500/15 text-rose-300' }
            ].map((st) => (
              <button
                key={st.id}
                type="button"
                disabled={updatingBilling || activeBillingStatus === st.id}
                onClick={() => handleBillingTransition(st.id)}
                className={`rounded-lg border px-2.5 py-1 text-[11px] font-mono cursor-pointer disabled:opacity-40 ${st.cls}`}
              >
                {st.label}
              </button>
            ))}
          </div>
        </div>

        {/* Dynamic Feature Flags */}
        <div className="grid grid-cols-2 md:grid-cols-3 gap-2.5 pt-2">
          {Object.entries(parsedFlags).map(([flag, val]) => (
            <button
              key={flag}
              disabled={dispatching}
              onClick={() => handleToggleFlag(flag)}
              className={`flex items-center justify-between rounded-xl border px-3 py-2 text-xs cursor-pointer transition ${
                val
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
                  : 'border-slate-800 bg-slate-900/60 text-slate-400'
              }`}
            >
              <span className="font-mono">{flag}</span>
              <span className="flex items-center gap-1 font-mono text-[11px]">
                <ToggleRight className="w-3.5 h-3.5" />
                {val ? 'ON' : 'OFF'}
              </span>
            </button>
          ))}
        </div>

        {/* Recent Signed Command Executions */}
        <div className="space-y-1.5 pt-2 max-h-48 overflow-y-auto">
          {(commandsData.commands || []).map((cmd: any) => (
            <div
              key={cmd.id}
              className="rounded-lg border border-slate-800 bg-slate-900/40 px-3 py-2 text-[11px] flex flex-wrap justify-between gap-2 font-mono"
            >
              <div>
                <span className="text-sky-300 mr-2">{cmd.commandType}</span>
                <span className="text-slate-400">{cmd.storeId}</span>
                {cmd.resultJson && <span className="text-slate-500 ml-2">{cmd.resultJson}</span>}
              </div>
              <span
                className={
                  cmd.status === 'EXECUTED'
                    ? 'text-emerald-300'
                    : cmd.status === 'FAILED'
                    ? 'text-rose-300'
                    : 'text-amber-300'
                }
              >
                {cmd.status}
              </span>
            </div>
          ))}
        </div>
      </section>

      {/* Ring 0 / 1 / 2 GitOps Release Controller */}
      <section className="rounded-2xl border border-slate-800/80 bg-slate-950/70 p-5 space-y-4">
        <h2 className="text-sm font-semibold text-white flex items-center gap-2">
          <GitBranch className="w-4 h-4 text-sky-400" />
          GitOps Ring 0 / Ring 1 / Ring 2 Canary Release Controller
        </h2>
        <div className="space-y-2.5">
          {(releasesData.releases || []).map((r: any) => (
            <div
              key={r.id}
              className="rounded-xl border border-slate-800 bg-slate-900/50 p-3 text-xs flex flex-wrap items-center justify-between gap-3"
            >
              <div>
                <div className="font-mono font-bold text-white">
                  {r.appTarget} · Stable {r.stableVersion} / Canary {r.canaryVersion}
                </div>
                <div className="text-[11px] text-slate-400">{r.releaseNotes}</div>
              </div>
              <div className="flex items-center gap-2">
                <select
                  value={r.rolloutStage}
                  onChange={(e) => handleStageChange(r.appTarget, e.target.value)}
                  className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs font-mono text-sky-300"
                >
                  <option value="RING_0_CANARY">RING_0_CANARY</option>
                  <option value="RING_1_PILOT">RING_1_PILOT</option>
                  <option value="RING_2_GA">RING_2_GA</option>
                </select>
                <button
                  onClick={() => handleStageChange(r.appTarget, r.rolloutStage, Number(r.paused) !== 1)}
                  className={`rounded-lg px-2.5 py-1 text-xs font-medium cursor-pointer ${
                    Number(r.paused) === 1
                      ? 'bg-emerald-600 text-white'
                      : 'border border-amber-500/40 bg-amber-500/10 text-amber-300'
                  }`}
                >
                  {Number(r.paused) === 1 ? 'Resume' : 'Pause Rollout'}
                </button>
              </div>
            </div>
          ))}
        </div>

        <div className="pt-2 border-t border-slate-800/70 space-y-2">
          <div className="text-[11px] uppercase text-slate-400">
            Per-Store Rollout Ring & Flagship Pin Assignment (Ring 3 = Auto-Updates Disabled)
          </div>
          <div className="flex flex-wrap gap-2.5">
            {(releasesData.storeRings || []).map((sr: any) => {
              const isPinned = sr.rolloutRing === 'RING_3_PINNED_FLAGSHIP';
              const pinVal = pinInputs[sr.id] ?? String(sr.pinnedVersion || '');
              return (
                <div
                  key={sr.id}
                  className={`flex flex-wrap items-center gap-2 rounded-lg border px-3 py-1.5 text-xs ${
                    isPinned
                      ? 'border-amber-500/40 bg-amber-500/10'
                      : 'border-slate-800 bg-slate-900/60'
                  }`}
                >
                  <span className="font-mono text-white flex items-center gap-1">
                    {isPinned && <Lock className="w-3 h-3 text-amber-300" />}
                    {sr.id}
                  </span>
                  <select
                    value={sr.rolloutRing}
                    onChange={(e) => handleStoreRingChange(sr.id, e.target.value)}
                    className="bg-slate-950 rounded px-2 py-0.5 text-[11px] font-mono text-emerald-300 border border-slate-700"
                  >
                    <option value="RING_0_CANARY">RING_0_CANARY</option>
                    <option value="RING_1_PILOT">RING_1_PILOT</option>
                    <option value="RING_2_GA">RING_2_GA</option>
                    <option value="RING_3_PINNED_FLAGSHIP">RING_3_PINNED_FLAGSHIP</option>
                  </select>
                  {isPinned && (
                    <div className="flex items-center gap-1">
                      <input
                        type="text"
                        value={pinVal}
                        onChange={(e) => setPinInputs((prev) => ({ ...prev, [sr.id]: e.target.value }))}
                        placeholder="pin v1.0.4"
                        className="w-24 rounded border border-amber-500/30 bg-slate-950 px-2 py-0.5 text-[11px] font-mono text-amber-200"
                      />
                      <button
                        type="button"
                        onClick={() => handleStoreRingChange(sr.id, sr.rolloutRing, pinVal)}
                        className="rounded border border-amber-500/40 bg-amber-500/20 px-2 py-0.5 text-[10px] font-mono text-amber-200 cursor-pointer"
                      >
                        Pin
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </section>

      {/* 1-Click Isolated Store + Turso DB + Tier Schema Provisioning Wizard */}
      <section className="rounded-2xl border border-slate-800/80 bg-slate-950/70 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-white flex items-center gap-2">
            <PlusCircle className="w-4 h-4 text-amber-400" />
            Provision New Store Tenant (1-Click Turso DB + Auto POS Schema + Tier Presets)
          </h2>
          <span className="text-[11px] font-mono text-slate-400">
            Select tier below to auto-configure Serverless/Edge mode & entitlements
          </span>
        </div>

        {/* 4-Tier Selector Grid */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
          {tierPresets.map((tp: any) => {
            const active = planTier === tp.id;
            return (
              <button
                key={tp.id}
                type="button"
                onClick={() => setPlanTier(tp.id)}
                className={`text-left rounded-xl border p-3 transition cursor-pointer ${
                  active
                    ? 'border-emerald-500 bg-emerald-500/10'
                    : 'border-slate-800 bg-slate-900/60 hover:border-slate-700'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-white">{tp.shortName}</span>
                  <span className="font-mono text-xs font-bold text-emerald-300">
                    BD {tp.monthlyPriceBhd}/mo
                  </span>
                </div>
                <div className="mt-1 flex items-center gap-1.5 text-[10px] font-mono text-sky-300">
                  <span>{tp.deploymentMode}</span>
                  <span>·</span>
                  <span>{tp.maxCounters >= 99 ? 'Unlimited' : `${tp.maxCounters} counter(s)`}</span>
                </div>
                <p className="mt-1.5 text-[11px] text-slate-400 leading-snug">{tp.tagline}</p>
              </button>
            );
          })}
        </div>

        <form onSubmit={handleProvisionStore} className="space-y-2.5 text-xs">
          <div className="grid md:grid-cols-5 gap-2.5">
            <input
              type="text"
              value={tenantName}
              onChange={(e) => setTenantName(e.target.value)}
              placeholder="Merchant Group (e.g. Al Noor Mart)"
              className="rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 text-white"
              required
            />
            <input
              type="text"
              value={storeName}
              onChange={(e) => setStoreName(e.target.value)}
              placeholder="Branch Name (e.g. Riffa Branch #2)"
              className="rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 text-white"
              required
            />
            <input
              type="text"
              value={storeSlug}
              onChange={(e) => setStoreSlug(e.target.value)}
              placeholder="slug (e.g. alnoor-riffa)"
              className="rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 font-mono text-white"
              required
            />
            <input
              type="text"
              value={ownerPhone}
              onChange={(e) => setOwnerPhone(e.target.value)}
              placeholder="Owner WhatsApp (+973...)"
              className="rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 font-mono text-white"
            />
            <input
              type="text"
              value={region}
              onChange={(e) => setRegion(e.target.value)}
              placeholder="Region (e.g. Bahrain)"
              className="rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 text-white"
            />
          </div>
          <div className="grid md:grid-cols-5 gap-2.5 items-center">
            <input
              type="text"
              value={crNumber}
              onChange={(e) => setCrNumber(e.target.value)}
              placeholder="Optional CR Number"
              className="rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 font-mono text-white"
            />
            <input
              type="text"
              value={vatTrn}
              onChange={(e) => setVatTrn(e.target.value)}
              placeholder="Optional NBR VAT TRN"
              className="rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 font-mono text-white"
            />
            <input
              type="text"
              value={benefitPayIban}
              onChange={(e) => setBenefitPayIban(e.target.value)}
              placeholder="Optional BenefitPay IBAN"
              className="rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 font-mono text-white"
            />
            <label className="flex items-center gap-2 rounded-lg border border-slate-800 bg-slate-900/70 px-3 py-2 text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={startTrial}
                onChange={(e) => setStartTrial(e.target.checked)}
                className="accent-emerald-500"
              />
              <span>Start 14-day Trial</span>
            </label>
            <button
              type="submit"
              disabled={provisioning}
              className="rounded-lg bg-emerald-600 hover:bg-emerald-500 px-3 py-2 font-semibold text-white cursor-pointer disabled:opacity-50"
            >
              {provisioning ? 'Creating DB & Bootstrapping Schema...' : '+ Provision & Bootstrap Store'}
            </button>
          </div>
        </form>
        {provisionOutput && (
          <div className="rounded-xl border border-emerald-500/40 bg-slate-900 p-4 text-xs space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-semibold text-emerald-300">
                Customer Onboarding Kit & Bootstrap `.env` (shown once):
              </div>
              {provisionMeta && (
                <span className="font-mono text-[11px] rounded bg-emerald-500/15 px-2 py-0.5 text-emerald-300">
                  {provisionMeta.planTier} · {provisionMeta.deploymentMode} ·{' '}
                  {provisionMeta.schemaBootstrapped
                    ? `Schema Bootstrapped (${provisionMeta.statementsExecuted} statements OK)`
                    : `Schema Warning: ${provisionMeta.schemaError || 'check logs'}`}
                </span>
              )}
            </div>

            {provisionMeta?.activationCode && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-indigo-500/40 bg-indigo-500/10 px-3.5 py-2.5">
                <div>
                  <div className="text-[11px] font-semibold text-indigo-300 uppercase tracking-wider">
                    1-Click App Activation Code (Valid 24 Hours)
                  </div>
                  <div className="text-slate-300 text-[11px]">
                    Enter this code inside the <b>Askar POS</b> desktop `.exe` or Android APK first-run screen (no `.env` pasting needed):
                  </div>
                </div>
                <div className="font-mono text-lg font-black tracking-widest text-white bg-slate-950 border border-indigo-400/50 rounded-lg px-3.5 py-1.5 select-all">
                  {provisionMeta.activationCode}
                </div>
              </div>
            )}

            {provisionMeta?.storeId && (
              <div className="grid md:grid-cols-3 gap-2.5 text-[11px]">
                <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-2.5 space-y-1">
                  <div className="font-semibold text-sky-300">1. Android / Sunmi APK</div>
                  <div className="text-slate-300">
                    Open POS APK → enter Activation Code <code className="text-white">{provisionMeta.activationCode || provisionMeta.storeId}</code> (or Store Slug: <code className="text-white">{provisionMeta.storeId}</code>):
                  </div>
                  <div className="font-mono text-emerald-300 select-all">{provisionMeta.storeId}</div>
                  <div className="text-slate-400">First Login PIN: <code className="text-white">0000</code></div>
                </div>

                <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-2.5 space-y-1">
                  <div className="font-semibold text-amber-300">2. Windows All-in-One App</div>
                  <div className="text-slate-300">
                    Run <code className="text-white">AskarPOS-Setup.exe</code> and type the 8-char Activation Code <code className="text-white">{provisionMeta.activationCode || '(see .env below)'}</code>.
                  </div>
                  <div className="text-slate-400">
                    Zero Node.js or `.env` manual setup needed.
                  </div>
                </div>

                <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-2.5 space-y-1">
                  <div className="font-semibold text-emerald-300">3. Customer Khata PWA Link</div>
                  <div className="text-slate-300">Share this white-labeled link with customers:</div>
                  <div className="font-mono text-[10px] text-sky-300 break-all select-all">
                    {`https://askar-khata-pwa.vercel.app/?store=${encodeURIComponent(provisionMeta.storeId)}`}
                  </div>
                </div>
              </div>
            )}

            {provisionMeta?.storeId && (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2">
                <span className="text-amber-200">
                  Optional: Populate <b>{provisionMeta.storeId}</b> immediately with the Bahrain/GCC Starter Coldstore SKU Pack.
                </span>
                <button
                  type="button"
                  disabled={seedingCatalog}
                  onClick={() => handleSeedGccCatalog(provisionMeta.storeId)}
                  className="rounded-lg bg-amber-600 hover:bg-amber-500 px-3 py-1 font-semibold text-white cursor-pointer disabled:opacity-50"
                >
                  {seedingCatalog ? 'Seeding...' : 'Seed GCC Starter SKUs'}
                </button>
              </div>
            )}

            <pre className="font-mono text-[11px] text-slate-200 whitespace-pre-wrap break-all bg-slate-950/80 rounded-lg p-3 border border-slate-800 select-all">
              {provisionOutput}
            </pre>
          </div>
        )}
      </section>

      {/* Solo-Founder Escalation & Daily 08:30 AST Digest */}
      <section className="rounded-2xl border border-slate-800/80 bg-slate-950/70 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-white flex items-center gap-2">
            <MessageSquare className="w-4 h-4 text-emerald-400" />
            Solo-Founder WhatsApp Escalation Router (P1 Cap & 08:30 AST Morning Brief)
          </h2>
          <button
            onClick={handleSendDigest}
            disabled={sendingDigest}
            className="rounded-lg bg-emerald-600 hover:bg-emerald-500 px-3 py-1.5 text-xs font-medium text-white cursor-pointer"
          >
            {sendingDigest ? 'Sending Digest...' : 'Send Morning Brief Now'}
          </button>
        </div>
        <div className="space-y-2 max-h-52 overflow-y-auto">
          {digestAlerts.length === 0 ? (
            <p className="text-xs text-slate-400">No founder alerts/digests sent yet (cron scheduled 08:30 AST daily).</p>
          ) : (
            digestAlerts.map((a: any) => (
              <div
                key={a.id}
                className="rounded-xl border border-slate-800 bg-slate-900/50 p-3 text-xs flex justify-between gap-2"
              >
                <div>
                  <span className="font-mono text-[11px] text-emerald-300 mr-2">{a.alertType}</span>
                  <span className="text-slate-200">{a.summary}</span>
                </div>
                <span className="font-mono text-[11px] text-slate-400">
                  {a.status} · {a.sentAt}
                </span>
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
}
