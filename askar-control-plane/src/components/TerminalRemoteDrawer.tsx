import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  X,
  Terminal,
  RefreshCw,
  Lock,
  Unlock,
  Camera,
  Download,
  Printer,
  Power,
  Activity,
  Globe,
  MonitorSmartphone,
  Crosshair,
  ShieldAlert
} from 'lucide-react';
import { controlFetch, getControlApiBase, getFounderToken } from '../api';

interface TerminalRemoteDrawerProps {
  terminal: any;
  isLiveWss: boolean;
  logs: string[];
  screenFrame?: { imageBase64: string; mimeType?: string; receivedAt: string } | null;
  receipts: any[];
  releases: any[];
  onClearLogs: () => void;
  onRefresh: () => Promise<void>;
  onSendCoachOverlay: (
    storeId: string,
    terminalId: string,
    xPct: number,
    yPct: number,
    label: string
  ) => Promise<{ ok?: boolean; sent?: number; error?: string } | void>;
  onClose: () => void;
}

export function TerminalRemoteDrawer({
  terminal,
  isLiveWss,
  logs,
  screenFrame,
  receipts,
  releases,
  onClearLogs,
  onRefresh,
  onSendCoachOverlay,
  onClose
}: TerminalRemoteDrawerProps) {
  const [subTab, setSubTab] = useState<'actions' | 'logs' | 'forensic' | 'screen'>('actions');
  const [forensicItems, setForensicItems] = useState<any[]>([]);
  const [forensicQuery, setForensicQuery] = useState('');
  const [forensicLoading, setForensicLoading] = useState(false);
  const [executionPolicy, setExecutionPolicy] = useState<'IF_IDLE' | 'IMMEDIATE_FORCE'>('IF_IDLE');
  const [confirmFlagship, setConfirmFlagship] = useState(false);
  const [busyCmd, setBusyCmd] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ ok: boolean; msg: string } | null>(null);

  // Update Push state
  const isAndroid = String(terminal?.osType || '').toLowerCase() === 'android';
  const [updateMode, setUpdateMode] = useState<'PUSH_SERVER_UPDATE' | 'TRIGGER_CAPGO_OTA' | 'INSTALL_NATIVE_APK'>(
    isAndroid ? 'TRIGGER_CAPGO_OTA' : 'PUSH_SERVER_UPDATE'
  );
  const [selectedReleaseIdx, setSelectedReleaseIdx] = useState<string>('0');
  const [customVersion, setCustomVersion] = useState('');
  const [customUrl, setCustomUrl] = useState('');
  const [customSha256, setCustomSha256] = useState('');

  // Remote Proxy / RustDesk state
  const [proxyResult, setProxyResult] = useState<string>('');
  const [coachLabel, setCoachLabel] = useState('Tap here');
  const [trackedCmdId, setTrackedCmdId] = useState<string | null>(null);
  const pollTimerRef = useRef<any>(null);

  const storeId = String(terminal?.storeId || 'store_askar_01');
  const terminalId = String(terminal?.terminalId || '');
  const isFlagship = storeId === 'store_askar_01';

  const installedBundleVer = String(terminal?.capgoBundleVersion || terminal?.appVersion || '').trim() || 'unknown';

  const termReceipts = useMemo(
    () =>
      receipts
        .filter((r) => r.storeId === storeId && (r.terminalId === terminalId || r.terminalId === '*'))
        .slice(0, 10),
    [receipts, storeId, terminalId]
  );

  const trackedReceipt = useMemo(() => {
    if (!trackedCmdId) return null;
    return termReceipts.find((r) => String(r.commandId || '') === trackedCmdId) || null;
  }, [termReceipts, trackedCmdId]);

  useEffect(() => {
    return () => {
      if (pollTimerRef.current) clearInterval(pollTimerRef.current);
    };
  }, []);

  // Auto-poll live ACK receipts every 3s while an update command is settling
  useEffect(() => {
    if (!trackedCmdId) return;
    const st = String(trackedReceipt?.status || '').toUpperCase();
    if (st === 'EXECUTED' || st === 'FAILED' || st === 'ROLLED_BACK' || st === 'CANCELLED') {
      if (pollTimerRef.current) {
        clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
      return;
    }
    let ticks = 0;
    if (pollTimerRef.current) clearInterval(pollTimerRef.current);
    pollTimerRef.current = setInterval(() => {
      ticks++;
      if (ticks > 30) {
        clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
        return;
      }
      void onRefresh();
    }, 3000);
    return () => {
      if (pollTimerRef.current) {
        clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [trackedCmdId, trackedReceipt?.status, onRefresh]);

  const dispatchCommand = async (commandType: string, payload: Record<string, any> = {}) => {
    setBusyCmd(commandType);
    setFeedback(null);
    try {
      const fullPayload = {
        ...payload,
        confirmFlagshipOverride: isFlagship ? confirmFlagship : undefined
      };
      const res = await controlFetch('/control/commands', {
        method: 'POST',
        body: JSON.stringify({
          storeId,
          targetTerminalId: terminalId,
          executionPolicy,
          commandType,
          payload: fullPayload
        })
      });
      const cid = String(res?.commandId || res?.command?.id || '').trim();
      if (cid) setTrackedCmdId(cid);
      setFeedback({
        ok: true,
        msg: `${commandType} dispatched (${res.pushedViaWs ? 'live WSS <50ms' : 'queued / FCM wake'}) — tracking live ACK...`
      });
      await onRefresh();
    } catch (err: any) {
      setFeedback({ ok: false, msg: err?.message || `Failed to dispatch ${commandType}` });
    } finally {
      setBusyCmd(null);
    }
  };

  const handlePushUpdate = async (e: React.FormEvent) => {
    e.preventDefault();
    const rel = releases[Number(selectedReleaseIdx)] || null;
    const version = customVersion.trim() || String(rel?.canaryVersion || rel?.stableVersion || '');
    const artifactUrl = customUrl.trim() || String(rel?.artifactUrl || rel?.bundleUrl || '');
    const sha256 = customSha256.trim() || String(rel?.sha256 || '');

    if (!version || !artifactUrl) {
      setFeedback({ ok: false, msg: 'Explicit version and HTTPS Artifact URL are required (no silent fallback).' });
      return;
    }
    if (!/^https:\/\//i.test(artifactUrl)) {
      setFeedback({ ok: false, msg: 'Artifact URL must use HTTPS (e.g. Tailscale mirror, R2, or GitHub Releases).' });
      return;
    }
    if (
      (updateMode === 'PUSH_SERVER_UPDATE' || updateMode === 'INSTALL_NATIVE_APK') &&
      !/^[a-f0-9]{64}$/i.test(sha256)
    ) {
      setFeedback({ ok: false, msg: `${updateMode} requires a valid 64-char hex SHA-256 digest.` });
      return;
    }
    if (sha256 && !/^[a-f0-9]{64}$/i.test(sha256)) {
      setFeedback({ ok: false, msg: `SHA-256 must be 64 hex chars (got ${sha256.length}).` });
      return;
    }
    if (version === installedBundleVer) {
      const okSame = window.confirm(`Terminal already reports "${installedBundleVer}". Push "${version}" again anyway?`);
      if (!okSame) return;
    }
    await dispatchCommand(updateMode, {
      version,
      artifactUrl,
      bundleUrl: artifactUrl,
      sha256: sha256 || undefined
    });
  };

  const loadForensicTimeline = async () => {
    setForensicLoading(true);
    try {
      const qs = new URLSearchParams({ limit: '120' });
      if (forensicQuery.trim()) qs.set('q', forensicQuery.trim());
      const res = await controlFetch(
        `/control/stores/${encodeURIComponent(storeId)}/forensic-timeline?${qs.toString()}`
      );
      if (res?.success && Array.isArray(res.timeline)) {
        setForensicItems(res.timeline);
      }
    } catch (e: any) {
      setFeedback({ ok: false, msg: e?.message || 'Failed to load cloud forensic timeline' });
    } finally {
      setForensicLoading(false);
    }
  };

  const handleTestWssProxy = async () => {
    setBusyCmd('WSS_PROXY');
    setProxyResult('');
    try {
      const token = getFounderToken();
      const url = `${getControlApiBase()}/control/proxy/${encodeURIComponent(storeId)}/${encodeURIComponent(terminalId)}/api/health`;
      const res = await fetch(url, {
        headers: token ? { Authorization: `Bearer ${token}` } : {}
      });
      const text = await res.text();
      setProxyResult(`HTTP ${res.status}\n${text.slice(0, 1200)}`);
    } catch (err: any) {
      setProxyResult(`Proxy Error: ${err?.message || 'failed'}`);
    } finally {
      setBusyCmd(null);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/70 backdrop-blur-xs">
      <div className="w-full max-w-2xl h-full bg-slate-950 border-l border-slate-800 flex flex-col shadow-2xl">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between gap-3 bg-slate-900/60">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <MonitorSmartphone className="w-4 h-4 text-sky-400" />
              <span className="font-mono font-bold text-white text-sm">{terminalId}</span>
              <span className="rounded bg-slate-800 px-2 py-0.5 text-[10px] font-mono uppercase text-slate-300">
                {terminal?.osType || (isAndroid ? 'android' : 'windows')}
              </span>
              {isLiveWss ? (
                <span className="rounded-full bg-emerald-500/20 border border-emerald-500/40 px-2 py-0.5 text-[10px] font-mono text-emerald-300">
                  LIVE WSS
                </span>
              ) : (
                <span className="rounded-full bg-amber-500/15 border border-amber-500/30 px-2 py-0.5 text-[10px] font-mono text-amber-300">
                  {terminal?.status || 'POLLING'}
                </span>
              )}
              {Number(terminal?.deviceOwnerActive) === 1 && (
                <span className="rounded-full bg-indigo-500/20 border border-indigo-500/40 px-2 py-0.5 text-[10px] font-mono text-indigo-300">
                  DEVICE OWNER
                </span>
              )}
              {Number(terminal?.kioskLocked) === 1 && (
                <span className="rounded-full bg-rose-500/20 border border-rose-500/40 px-2 py-0.5 text-[10px] font-mono text-rose-300">
                  KIOSK LOCKED
                </span>
              )}
            </div>
            <div className="text-[11px] font-mono text-slate-400 mt-1">
              Store: {storeId} · Model: {terminal?.deviceModel || '-'} · Ver: {terminal?.appVersion || '-'}
            </div>
          </div>
          <button
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Policy & Guardrail Bar */}
        <div className="px-5 py-2.5 border-b border-slate-800/80 bg-slate-900/30 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2">
            <span className="text-slate-400">Policy:</span>
            <select
              value={executionPolicy}
              onChange={(e) => setExecutionPolicy(e.target.value as any)}
              className="rounded-lg border border-slate-700 bg-slate-900 px-2 py-1 text-[11px] text-white"
            >
              <option value="IF_IDLE">IF_IDLE (Safe: waits if cart active)</option>
              <option value="IMMEDIATE_FORCE">IMMEDIATE_FORCE (Override frozen box)</option>
            </select>
          </div>
          {isFlagship && (
            <label className="flex items-center gap-1.5 text-[11px] text-amber-300 cursor-pointer">
              <input
                type="checkbox"
                checked={confirmFlagship}
                onChange={(e) => setConfirmFlagship(e.target.checked)}
              />
              <ShieldAlert className="w-3.5 h-3.5" />
              Confirm Flagship Override
            </label>
          )}
        </div>

        {/* Subtabs */}
        <div className="px-5 pt-3 border-b border-slate-800 flex gap-2 text-xs">
          {[
            { id: 'actions', label: 'Runbooks & Push Updates' },
            { id: 'logs', label: `Live Logs (${logs.length})` },
            { id: 'forensic', label: 'Forensic Timeline' },
            { id: 'screen', label: 'Screen, Proxy & Coach' }
          ].map((t) => (
            <button
              key={t.id}
              onClick={() => {
                setSubTab(t.id as any);
                if (t.id === 'forensic' && forensicItems.length === 0) {
                  void loadForensicTimeline();
                }
              }}
              className={`px-3 py-2 border-b-2 font-medium cursor-pointer ${
                subTab === t.id
                  ? 'border-sky-400 text-sky-300'
                  : 'border-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {feedback && (
          <div
            className={`mx-5 mt-3 rounded-xl px-3 py-2 text-xs border ${
              feedback.ok
                ? 'bg-emerald-950/40 border-emerald-500/40 text-emerald-300'
                : 'bg-rose-950/40 border-rose-500/40 text-rose-300'
            }`}
          >
            {feedback.msg}
          </div>
        )}

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-5">
          {subTab === 'actions' && (
            <>
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400 mb-2.5">
                  Instant Ed25519 Signed Runbooks
                </h3>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs">
                  <button
                    disabled={Boolean(busyCmd)}
                    onClick={() => dispatchCommand('PING_DIAGNOSTICS')}
                    className="flex items-center gap-1.5 rounded-xl border border-slate-800 bg-slate-900/70 hover:bg-slate-800 px-3 py-2 text-slate-200 cursor-pointer"
                  >
                    <Activity className="w-3.5 h-3.5 text-sky-400" />
                    Ping Diagnostics
                  </button>
                  <button
                    disabled={Boolean(busyCmd)}
                    onClick={() => dispatchCommand('CAPTURE_POS_SNAPSHOT')}
                    className="flex items-center gap-1.5 rounded-xl border border-slate-800 bg-slate-900/70 hover:bg-slate-800 px-3 py-2 text-slate-200 cursor-pointer"
                  >
                    <Camera className="w-3.5 h-3.5 text-emerald-400" />
                    Capture Screen
                  </button>
                  <button
                    disabled={Boolean(busyCmd)}
                    onClick={() => dispatchCommand('RELOAD_POS_UI')}
                    className="flex items-center gap-1.5 rounded-xl border border-slate-800 bg-slate-900/70 hover:bg-slate-800 px-3 py-2 text-slate-200 cursor-pointer"
                  >
                    <RefreshCw className="w-3.5 h-3.5 text-indigo-400" />
                    Reload POS UI
                  </button>
                  {isAndroid ? (
                    <button
                      disabled={Boolean(busyCmd)}
                      onClick={() => dispatchCommand('TEST_SUNMI_PRINTER')}
                      className="flex items-center gap-1.5 rounded-xl border border-slate-800 bg-slate-900/70 hover:bg-slate-800 px-3 py-2 text-slate-200 cursor-pointer"
                    >
                      <Printer className="w-3.5 h-3.5 text-amber-300" />
                      Test Sunmi Print
                    </button>
                  ) : (
                    <button
                      disabled={Boolean(busyCmd)}
                      onClick={() => dispatchCommand('EXEC_SAFE_RUNBOOK', { action: 'vacuum_wal_checkpoint' })}
                      className="flex items-center gap-1.5 rounded-xl border border-slate-800 bg-slate-900/70 hover:bg-slate-800 px-3 py-2 text-slate-200 cursor-pointer"
                    >
                      <Terminal className="w-3.5 h-3.5 text-amber-300" />
                      WAL Checkpoint
                    </button>
                  )}
                  <button
                    disabled={Boolean(busyCmd)}
                    onClick={() =>
                      dispatchCommand(isAndroid ? 'FLUSH_LOCAL_OUTBOX' : 'EXEC_SAFE_RUNBOOK', {
                        action: 'flush_outbox'
                      })
                    }
                    className="flex items-center gap-1.5 rounded-xl border border-slate-800 bg-slate-900/70 hover:bg-slate-800 px-3 py-2 text-slate-200 cursor-pointer"
                  >
                    <RefreshCw className="w-3.5 h-3.5 text-emerald-300" />
                    Flush Outbox
                  </button>
                  <button
                    disabled={Boolean(busyCmd)}
                    onClick={() =>
                      dispatchCommand('SET_KIOSK_LOCK', {
                        locked: Number(terminal?.kioskLocked) !== 1
                      })
                    }
                    className="flex items-center gap-1.5 rounded-xl border border-slate-800 bg-slate-900/70 hover:bg-slate-800 px-3 py-2 text-slate-200 cursor-pointer"
                  >
                    {Number(terminal?.kioskLocked) === 1 ? (
                      <>
                        <Unlock className="w-3.5 h-3.5 text-emerald-400" /> Unlock Kiosk
                      </>
                    ) : (
                      <>
                        <Lock className="w-3.5 h-3.5 text-rose-400" /> Lock Kiosk
                      </>
                    )}
                  </button>
                  {!isAndroid && (
                    <button
                      disabled={Boolean(busyCmd)}
                      onClick={() => dispatchCommand('EXEC_SAFE_RUNBOOK', { action: 'restart_engine' })}
                      className="flex items-center gap-1.5 rounded-xl border border-amber-500/30 bg-amber-950/30 hover:bg-amber-900/40 px-3 py-2 text-amber-200 cursor-pointer"
                    >
                      <Power className="w-3.5 h-3.5" />
                      Restart Engine
                    </button>
                  )}
                  {isAndroid && (
                    <button
                      disabled={Boolean(busyCmd)}
                      onClick={() => dispatchCommand('REBOOT_DEVICE')}
                      className="flex items-center gap-1.5 rounded-xl border border-rose-500/30 bg-rose-950/30 hover:bg-rose-900/40 px-3 py-2 text-rose-200 cursor-pointer"
                    >
                      <Power className="w-3.5 h-3.5" />
                      Reboot Android
                    </button>
                  )}
                </div>
              </div>

              {/* Anywhere Update Push */}
              <form
                onSubmit={handlePushUpdate}
                className="rounded-2xl border border-slate-800 bg-slate-900/40 p-4 space-y-3 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-semibold text-white">
                    <Download className="w-4 h-4 text-sky-400" />
                    Push Update From Anywhere (SHA-256 Verified)
                  </div>
                  <div className="text-[10px] font-mono px-2 py-0.5 rounded bg-slate-800 text-slate-300">
                    Running: <span className="text-sky-300">{installedBundleVer}</span>
                  </div>
                </div>

                {/* Quick 1-Tap Cloudflare R2 CDN helper (works on Android 8.1 / anywhere) */}
                <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                  <button
                    type="button"
                    onClick={() => {
                      setUpdateMode('TRIGGER_CAPGO_OTA');
                      setCustomVersion('2026.12.24-0734');
                      setCustomUrl('https://pub-24c53ea7dd5a4b51a335b03593aed2a9.r2.dev/askar-capgo-web-latest.zip');
                      setCustomSha256('727b5a7202b08f45f9a84b6f4d4efcb2444442e46540e5a22d09b08d18e9c9cd');
                    }}
                    className="rounded-lg border border-emerald-500/40 bg-emerald-950/40 hover:bg-emerald-900/40 px-2.5 py-1 text-emerald-300 font-semibold cursor-pointer"
                  >
                    Use Cloudflare R2 (Capgo ZIP)
                  </button>
                  {isAndroid && (
                    <button
                      type="button"
                      onClick={() => {
                        setUpdateMode('INSTALL_NATIVE_APK');
                        setCustomVersion('2026.12.23-r2');
                        setCustomUrl('https://pub-24c53ea7dd5a4b51a335b03593aed2a9.r2.dev/askar-pos-latest.apk');
                        setCustomSha256('cba894c498b1cf25de01f2004c66720923a904e9e5641dcf9e3468e2be8dc504');
                      }}
                      className="rounded-lg border border-sky-500/40 bg-sky-950/40 hover:bg-sky-900/40 px-2.5 py-1 text-sky-300 font-semibold cursor-pointer"
                    >
                      Use Cloudflare R2 (APK)
                    </button>
                  )}
                </div>

                {(() => {
                  const rel = releases[Number(selectedReleaseIdx)] || null;
                  const effVer = customVersion.trim() || String(rel?.canaryVersion || rel?.stableVersion || '');
                  if (!effVer) return null;
                  const isSame = effVer === installedBundleVer;
                  return (
                    <div className={`text-[10.5px] font-mono rounded-lg px-2.5 py-1.5 border ${
                      isSame ? 'bg-amber-950/40 border-amber-500/40 text-amber-200' : 'bg-slate-950/60 border-slate-800 text-slate-300'
                    }`}>
                      {isSame
                        ? `⚠ Target "${effVer}" matches already-installed version! Enter a newer version to avoid a no-op.`
                        : `Upgrade path: ${installedBundleVer}  →  ${effVer}`}
                    </div>
                  );
                })()}

                <div className="grid sm:grid-cols-2 gap-2">
                  <select
                    value={updateMode}
                    onChange={(e) => setUpdateMode(e.target.value as any)}
                    className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-white"
                  >
                    {!isAndroid && <option value="PUSH_SERVER_UPDATE">Windows Staged ZIP Update</option>}
                    <option value="TRIGGER_CAPGO_OTA">Android Capgo Web OTA (Zero-Tap)</option>
                    {isAndroid && <option value="INSTALL_NATIVE_APK">Android Native APK Install</option>}
                  </select>
                  <select
                    value={selectedReleaseIdx}
                    onChange={(e) => setSelectedReleaseIdx(e.target.value)}
                    className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-white"
                  >
                    {releases.map((r, i) => (
                      <option key={r.id || i} value={String(i)}>
                        {r.appTarget} · {r.stableVersion}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="grid sm:grid-cols-3 gap-2">
                  <input
                    type="text"
                    placeholder="Version (e.g. 2026.12.23-live)"
                    value={customVersion}
                    onChange={(e) => setCustomVersion(e.target.value)}
                    className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-white font-mono"
                  />
                  <input
                    type="text"
                    placeholder="HTTPS Artifact URL (Mirror / R2 / GitHub)"
                    value={customUrl}
                    onChange={(e) => setCustomUrl(e.target.value)}
                    className="sm:col-span-2 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-white font-mono"
                  />
                </div>
                <div className="flex gap-2">
                  <input
                    type="text"
                    placeholder={
                      updateMode === 'TRIGGER_CAPGO_OTA'
                        ? '64-char SHA-256 Digest (optional for Capgo ZIP)'
                        : '64-char SHA-256 Digest (required for APK / ZIP)'
                    }
                    value={customSha256}
                    onChange={(e) => setCustomSha256(e.target.value)}
                    className="flex-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-white font-mono text-[11px]"
                  />
                  <button
                    type="submit"
                    disabled={Boolean(busyCmd)}
                    className="rounded-lg bg-sky-600 hover:bg-sky-500 px-3 py-1.5 font-medium text-white cursor-pointer"
                  >
                    Push Update
                  </button>
                </div>

                {/* 6-Stage Live Delivery Receipt Tracker */}
                {trackedCmdId && (() => {
                  const st = String(trackedReceipt?.status || 'QUEUED').toUpperCase();
                  const rawResult = String(trackedReceipt?.resultJson || '');
                  const skippedNoop = st === 'EXECUTED' && /"skipped"\s*:\s*true/i.test(rawResult);
                  const failed = st === 'FAILED' || st === 'ROLLED_BACK' || st === 'CANCELLED';
                  const stageIdx =
                    st === 'EXECUTED' ? (skippedNoop ? 4 : 5)
                      : st === 'STAGED' || st === 'APPLYING' ? 4
                        : st === 'VERIFYING' ? 3
                          : st === 'DOWNLOADING' || st === 'IN_PROGRESS' ? 2
                            : st === 'DELIVERED' || st === 'DISPATCHED' || st === 'ACKED' ? 1
                              : 0;
                  const stages = ['Queued', 'Sent', 'Download', 'SHA-256', 'Staged', 'Live OK'];
                  return (
                    <div className={`rounded-xl border p-2.5 space-y-2 ${failed ? 'bg-rose-950/40 border-rose-500/50' : skippedNoop ? 'bg-amber-950/40 border-amber-500/50' : st === 'EXECUTED' ? 'bg-emerald-950/40 border-emerald-500/50' : 'bg-slate-950/80 border-sky-500/40'}`}>
                      <div className="flex items-center justify-between text-[10px] font-mono">
                        <span className="text-slate-300">Tracking: <span className="text-white">{trackedCmdId}</span></span>
                        <span className={failed ? 'text-rose-300 font-bold' : skippedNoop ? 'text-amber-300 font-bold' : st === 'EXECUTED' ? 'text-emerald-300 font-bold' : 'text-sky-300 font-bold'}>
                          {skippedNoop ? 'SKIPPED (NOT INSTALLED)' : st}
                        </span>
                      </div>
                      <div className="grid grid-cols-6 gap-1">
                        {stages.map((lbl, idx) => {
                          const done = !failed && !skippedNoop && idx <= stageIdx;
                          const warn = skippedNoop && idx === stageIdx;
                          return (
                            <div key={lbl} className="space-y-1 text-center">
                              <div className={`h-1.5 rounded-full ${failed && idx === stageIdx ? 'bg-rose-500' : warn ? 'bg-amber-400' : done ? 'bg-emerald-400' : skippedNoop && idx < stageIdx ? 'bg-emerald-500/50' : 'bg-slate-800'}`} />
                              <div className={`text-[9px] font-bold ${failed && idx === stageIdx ? 'text-rose-300' : warn ? 'text-amber-300' : done ? 'text-emerald-300' : 'text-slate-500'}`}>{lbl}</div>
                            </div>
                          );
                        })}
                      </div>
                      {(trackedReceipt?.error || trackedReceipt?.resultJson) && (
                        <div className="text-[10px] font-mono text-slate-300 break-all">
                          {trackedReceipt?.error || String(trackedReceipt?.resultJson || '').slice(0, 180)}
                        </div>
                      )}
                    </div>
                  );
                })()}
              </form>

              {/* Per-Terminal Receipt History */}
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400 mb-2">
                  Command Delivery Receipts ({termReceipts.length})
                </h3>
                <div className="space-y-1.5 text-[11px] font-mono">
                  {termReceipts.length === 0 ? (
                    <div className="text-slate-500">No per-terminal receipts recorded yet.</div>
                  ) : (
                    termReceipts.map((r: any, idx: number) => (
                      <div
                        key={`${r.commandId}-${idx}`}
                        className="rounded-lg border border-slate-800 bg-slate-900/50 px-3 py-2 flex items-center justify-between gap-2"
                      >
                        <div className="truncate">
                          <span className="text-white">{r.commandId}</span>{' '}
                          <span className="text-slate-400">{r.resultJson ? String(r.resultJson).slice(0, 70) : ''}</span>
                        </div>
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] ${
                            r.status === 'EXECUTED'
                              ? 'bg-emerald-500/20 text-emerald-300'
                              : r.status === 'FAILED' || r.status === 'ROLLED_BACK'
                              ? 'bg-rose-500/20 text-rose-300'
                              : 'bg-amber-500/20 text-amber-300'
                          }`}
                        >
                          {r.status}
                        </span>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </>
          )}

          {subTab === 'logs' && (
            <div className="space-y-3">
              <div className="flex flex-wrap gap-2 text-xs">
                <button
                  disabled={Boolean(busyCmd)}
                  onClick={() => dispatchCommand('START_LOG_TAIL', { ttlSeconds: 300 })}
                  className="rounded-lg bg-emerald-600 hover:bg-emerald-500 px-3 py-1.5 font-medium text-white cursor-pointer"
                >
                  Start 5m Live Log Tail
                </button>
                <button
                  disabled={Boolean(busyCmd)}
                  onClick={() => dispatchCommand('STOP_LOG_TAIL')}
                  className="rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 px-3 py-1.5 text-slate-200 cursor-pointer"
                >
                  Stop Tail
                </button>
                <button
                  onClick={onClearLogs}
                  className="rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 px-3 py-1.5 text-slate-400 cursor-pointer"
                >
                  Clear
                </button>
              </div>
              <pre className="h-[440px] overflow-auto rounded-xl border border-slate-800 bg-black/80 p-3 text-[11px] font-mono text-emerald-300 whitespace-pre-wrap">
                {logs.length ? logs.join('') : 'Start Live Log Tail to stream logs over outbound WSS (0 Turso writes)...'}
              </pre>
            </div>
          )}

          {subTab === 'forensic' && (
            <div className="space-y-3 text-xs">
              <div className="flex flex-wrap gap-2">
                <input
                  type="text"
                  value={forensicQuery}
                  onChange={(e) => setForensicQuery(e.target.value)}
                  placeholder="Filter NFC UID, customer, invoice, traceId, or event..."
                  className="flex-1 min-w-[180px] rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-white font-mono"
                />
                <button
                  type="button"
                  disabled={forensicLoading}
                  onClick={() => void loadForensicTimeline()}
                  className="flex items-center gap-1 rounded-lg bg-sky-600 hover:bg-sky-500 px-3 py-1.5 font-medium text-white cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${forensicLoading ? 'animate-spin' : ''}`} />
                  Refresh
                </button>
              </div>
              <div className="flex flex-wrap gap-1.5 text-[11px]">
                {['', 'NFC_', 'CHECKOUT_', 'FIN_', 'MDM_COMMAND', 'CLOUD_SIEM'].map((chip) => (
                  <button
                    key={chip || 'ALL'}
                    type="button"
                    onClick={() => setForensicQuery(chip)}
                    className="rounded-full border border-slate-700 bg-slate-900 hover:bg-slate-800 px-2.5 py-0.5 text-slate-300 cursor-pointer"
                  >
                    {chip || 'All'}
                  </button>
                ))}
              </div>
              <div className="space-y-1.5 max-h-[430px] overflow-y-auto font-mono text-[11px]">
                {forensicItems.length === 0 ? (
                  <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-4 text-center text-slate-500">
                    {forensicLoading ? 'Querying Cloud + Store forensic logs...' : 'No matching forensic events loaded yet.'}
                  </div>
                ) : (
                  forensicItems
                    .filter((it) => !forensicQuery.trim() || JSON.stringify(it).toLowerCase().includes(forensicQuery.trim().toLowerCase()))
                    .map((it: any, i: number) => (
                      <div key={`${it.id}-${i}`} className="rounded-lg border border-slate-800 bg-slate-900/60 px-3 py-2 space-y-0.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-sky-300 font-bold">
                            [{it.source}] {it.eventType}
                          </span>
                          <span className="text-[10px] text-slate-500">{it.timestamp}</span>
                        </div>
                        <div className="text-slate-100 break-words">{it.label}</div>
                        <div className="flex flex-wrap gap-2 text-[10px] text-slate-400">
                          {it.terminalId && <span>Term: {it.terminalId}</span>}
                          {it.customerName && <span>Cust: {it.customerName}</span>}
                          {it.traceId && <span>Trace: {it.traceId}</span>}
                          {it.rowHash && <span>Hash: {String(it.rowHash).slice(0, 12)}…</span>}
                        </div>
                      </div>
                    ))
                )}
              </div>
            </div>
          )}

          {subTab === 'screen' && (
            <div className="space-y-4 text-xs">
              <div className="flex flex-wrap gap-2">
                <button
                  disabled={Boolean(busyCmd)}
                  onClick={() => dispatchCommand('CAPTURE_POS_SNAPSHOT')}
                  className="flex items-center gap-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 px-3 py-1.5 font-medium text-white cursor-pointer"
                >
                  <Camera className="w-3.5 h-3.5" />
                  Refresh Screen Snapshot
                </button>
                {!isAndroid && (
                  <button
                    disabled={Boolean(busyCmd)}
                    onClick={handleTestWssProxy}
                    className="flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-950/40 hover:bg-emerald-900/40 px-3 py-1.5 font-medium text-emerald-300 cursor-pointer"
                  >
                    <Globe className="w-3.5 h-3.5" />
                    Test MFA WSS Proxy (/api/health)
                  </button>
                )}
                <button
                  disabled={Boolean(busyCmd)}
                  onClick={() => dispatchCommand('OPEN_REMOTE_TUNNEL', { mode: 'rustdesk', ttlMinutes: 30 })}
                  className="flex items-center gap-1.5 rounded-lg border border-indigo-500/40 bg-indigo-950/40 hover:bg-indigo-900/40 px-3 py-1.5 font-medium text-indigo-200 cursor-pointer"
                >
                  <MonitorSmartphone className="w-3.5 h-3.5" />
                  Open RustDesk Session (30m)
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-800 bg-slate-900/50 p-2.5">
                <Crosshair className="w-4 h-4 text-rose-400" />
                <input
                  type="text"
                  value={coachLabel}
                  onChange={(e) => setCoachLabel(e.target.value)}
                  placeholder="Coach pointer label..."
                  className="flex-1 min-w-[160px] rounded border border-slate-700 bg-slate-900 px-2 py-1 text-white"
                />
                <button
                  type="button"
                  disabled={Boolean(busyCmd)}
                  onClick={async () => {
                    setBusyCmd('COACH_OVERLAY');
                    try {
                      const res = await onSendCoachOverlay(storeId, terminalId, 50, 50, coachLabel);
                      const sent = Number(res && 'sent' in res ? res.sent ?? 0 : res?.ok ? 1 : 0);
                      setFeedback(
                        sent > 0
                          ? { ok: true, msg: `Coach Laser delivered to live screen (50%, 50% · ${sent} socket)` }
                          : { ok: false, msg: res?.error || 'Terminal WSS offline (0 sockets). Tap Refresh Snapshot or wake device.' }
                      );
                    } finally {
                      setBusyCmd(null);
                    }
                  }}
                  className="rounded-lg bg-emerald-600 hover:bg-emerald-500 px-2.5 py-1 font-medium text-white cursor-pointer"
                >
                  Send Center (50%)
                </button>
                <span className="text-[11px] text-slate-400">or click anywhere on screenshot below</span>
              </div>

              {screenFrame?.imageBase64 ? (
                <div className="space-y-1">
                  <div className="text-[11px] text-slate-400 font-mono">
                    Snapshot captured at {screenFrame.receivedAt} (click anywhere on image to aim Coach Laser)
                  </div>
                  <img
                    src={`data:${screenFrame.mimeType || 'image/jpeg'};base64,${screenFrame.imageBase64}`}
                    alt="Terminal screen snapshot"
                    onClick={async (e) => {
                      const rect = e.currentTarget.getBoundingClientRect();
                      const xPct = Math.round(((e.clientX - rect.left) / rect.width) * 100);
                      const yPct = Math.round(((e.clientY - rect.top) / rect.height) * 100);
                      const res = await onSendCoachOverlay(storeId, terminalId, xPct, yPct, coachLabel);
                      const sent = Number(res && 'sent' in res ? res.sent ?? 0 : res?.ok ? 1 : 0);
                      setFeedback(
                        sent > 0
                          ? { ok: true, msg: `Coach Laser delivered (${xPct}%, ${yPct}% · ${sent} live socket)` }
                          : { ok: false, msg: res?.error || `Terminal WSS asleep (${xPct}%, ${yPct}% · 0 sockets)` }
                      );
                    }}
                    className="w-full rounded-xl border border-slate-700 cursor-crosshair"
                  />
                </div>
              ) : (
                <div className="rounded-xl border border-dashed border-slate-800 p-8 text-center text-slate-500">
                  No screen snapshot received yet. Click Refresh Screen Snapshot above.
                </div>
              )}

              {proxyResult && (
                <pre className="rounded-xl border border-slate-800 bg-slate-900 p-3 text-[11px] font-mono text-sky-300 overflow-auto max-h-48">
                  {proxyResult}
                </pre>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
