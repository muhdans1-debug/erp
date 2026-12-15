import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  ShieldAlert,
  Activity,
  Server,
  Bug,
  KeyRound,
  RefreshCw,
  CheckCircle2,
  Globe,
  Store,
  Lock,
  LogOut,
  Zap,
  Terminal,
  Database,
  Play,
  ShieldCheck,
  Radio,
  Layers,
  Fingerprint,
  Ban,
  Trash2,
  Clock,
  Landmark,
  HardDriveDownload,
  BarChart3,
  Rocket,
  Wifi,
  WifiOff,
  DollarSign,
  Users
} from 'lucide-react';
import { controlFetch, getFounderToken, setFounderToken, getControlApiBase } from './api';
import { enrollFounderPasskey, loginWithFounderPasskey, isWebAuthnSupported } from './webauthn';
import {
  ControlStreamClient,
  type HotStoreMetrics,
  type StreamConnectionMode,
  type StreamEventFrame
} from './realtime';
import { AnalyticsWorkspace } from './components/AnalyticsWorkspace';
import { LifecycleWorkspace } from './components/LifecycleWorkspace';
import { CustomerInspectorWorkspace } from './components/CustomerInspectorWorkspace';
import { AccountantDeskWorkspace } from './components/AccountantDeskWorkspace';

type TabId = 'bridge' | 'customers' | 'analytics' | 'accountant' | 'vault' | 'anomalies' | 'probes' | 'soc' | 'lifecycle';

export default function App() {
  const [token, setToken] = useState<string>(getFounderToken());
  const [email, setEmail] = useState('muhdans1@gmail.com');
  const [passphrase, setPassphrase] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [requiresTotp, setRequiresTotp] = useState(false);
  const [authError, setAuthError] = useState('');
  const [loggingIn, setLoggingIn] = useState(false);

  const [scope, setScope] = useState<string>('global');
  const [activeTab, setActiveTab] = useState<TabId>('bridge');
  const [loading, setLoading] = useState(false);
  const [probing, setProbing] = useState(false);
  const [statusBanner, setStatusBanner] = useState<string>('');
  const [newRotatedKey, setNewRotatedKey] = useState<{ storeId: string; key: string } | null>(null);

  const [overview, setOverview] = useState<any>(null);
  const [errorsData, setErrorsData] = useState<{ issues: any[]; recentEvents: any[] }>({
    issues: [],
    recentEvents: []
  });
  const [probesData, setProbesData] = useState<any[]>([]);
  const [siemData, setSiemData] = useState<{
    siemEvents: any[];
    founderAuditTrail: any[];
    ingestKeys: any[];
  }>({ siemEvents: [], founderAuditTrail: [], ingestKeys: [] });

  // Phase 2 SOC states
  const [mfaStatus, setMfaStatus] = useState<{ totpEnabled: boolean; passkeys: any[] }>({
    totpEnabled: false,
    passkeys: []
  });
  const [totpSetup, setTotpSetup] = useState<{ secretBase32: string; otpauthUri: string } | null>(null);
  const [totpVerifyInput, setTotpVerifyInput] = useState('');
  const [passkeyLabel, setPasskeyLabel] = useState('Founder Windows Hello');
  const [quarantineList, setQuarantineList] = useState<any[]>([]);
  const [manualBlockIp, setManualBlockIp] = useState('');
  const [manualBlockReason, setManualBlockReason] = useState('Suspicious activity blocked by SOC');
  const [secretsList, setSecretsList] = useState<any[]>([]);
  // Phase 3 Bank Proofs & 6 Google SRE SLO states
  const [vaultData, setVaultData] = useState<{
    latestCheckpoint: any;
    checkpoints: any[];
    discrepancies: any[];
    backupDrills: any[];
  }>({ latestCheckpoint: null, checkpoints: [], discrepancies: [], backupDrills: [] });
  const [slosData, setSlosData] = useState<any[]>([]);
  // Phase 4 SaaS Analytics, Multi-Store Lifecycle, Ed25519 Commands & Digest states
  const [analyticsData, setAnalyticsData] = useState<any>(null);
  const [commandsData, setCommandsData] = useState<{ commands: any[]; featureFlags: any[] }>({
    commands: [],
    featureFlags: []
  });
  const [releasesData, setReleasesData] = useState<{ releases: any[]; storeRings: any[] }>({
    releases: [],
    storeRings: []
  });
  const [digestAlerts, setDigestAlerts] = useState<any[]>([]);
  const [dlqEvents, setDlqEvents] = useState<any[]>([]);
  const [dlqStatusFilter, setDlqStatusFilter] = useState<string>('ALL');
  // Real-time WebSocket / SSE telemetry stream state (<50ms ControlStreamHub)
  const [streamMode, setStreamMode] = useState<StreamConnectionMode>('DISCONNECTED');
  const [hotStores, setHotStores] = useState<Record<string, HotStoreMetrics>>({});
  const [connectedStores, setConnectedStores] = useState<number>(0);
  const [liveFeed, setLiveFeed] = useState<StreamEventFrame[]>([]);
  const streamClientRef = useRef<ControlStreamClient | null>(null);

  useEffect(() => {
    const onExpired = () => setToken('');
    window.addEventListener('founder-session-expired', onExpired);
    return () => window.removeEventListener('founder-session-expired', onExpired);
  }, []);

  const refreshAll = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    try {
      const q = `scope=${encodeURIComponent(scope)}`;
      const [ov, errRes, prRes, smRes, mfaRes, qRes, secRes, vRes, sloRes, anRes, cmdRes, relRes, digRes, dlqRes] =
        await Promise.all([
          controlFetch(`/control/overview?${q}`),
          controlFetch(`/control/errors?${q}`),
          controlFetch(`/control/probes?${q}`),
          controlFetch(`/control/siem?${q}`),
          controlFetch(`/auth/mfa-status`),
          controlFetch(`/control/quarantine`),
          controlFetch(`/control/secrets?${q}`),
          controlFetch(`/control/financial-proofs?${q}`),
          controlFetch(`/control/slos?${q}`),
          controlFetch(`/control/analytics?${q}`),
          controlFetch(`/control/commands?${q}`),
          controlFetch(`/control/releases`),
          controlFetch(`/control/digest`),
          controlFetch(`/control/dlq?${q}`)
        ]);
      setOverview(ov);
      if (ov?.hotStores && typeof ov.hotStores === 'object') {
        setHotStores((prev) => ({ ...ov.hotStores, ...prev }));
      }
      if (typeof ov?.connectedStores === 'number') {
        setConnectedStores(ov.connectedStores);
      }
      setErrorsData({ issues: errRes.issues || [], recentEvents: errRes.recentEvents || [] });
      setProbesData(prRes.probes || []);
      setSiemData({
        siemEvents: smRes.siemEvents || [],
        founderAuditTrail: smRes.founderAuditTrail || [],
        ingestKeys: smRes.ingestKeys || []
      });
      setMfaStatus({
        totpEnabled: Boolean(mfaRes.totpEnabled),
        passkeys: mfaRes.passkeys || []
      });
      setQuarantineList(qRes.quarantinedIps || []);
      setSecretsList(secRes.secrets || []);
      setVaultData({
        latestCheckpoint: vRes.latestCheckpoint || null,
        checkpoints: vRes.checkpoints || [],
        discrepancies: vRes.discrepancies || [],
        backupDrills: vRes.backupDrills || []
      });
      setSlosData(sloRes.slos || []);
      setAnalyticsData(anRes);
      setCommandsData({ commands: cmdRes.commands || [], featureFlags: cmdRes.featureFlags || [] });
      setReleasesData({ releases: relRes.releases || [], storeRings: relRes.storeRings || [] });
      setDigestAlerts(digRes.alerts || []);
      setDlqEvents(dlqRes.events || []);
    } catch (err: any) {
      setStatusBanner(`Refresh error: ${err.message}`);
    } finally {
      setLoading(false);
    }
  }, [token, scope]);

  useEffect(() => {
    if (!token) return;
    refreshAll();
    const intervalMs = streamMode === 'LIVE_WS' || streamMode === 'LIVE_SSE' ? 120000 : 30000;
    const t = setInterval(refreshAll, intervalMs);
    return () => clearInterval(t);
  }, [token, refreshAll, streamMode]);

  useEffect(() => {
    if (!token) {
      streamClientRef.current?.dispose();
      streamClientRef.current = null;
      setStreamMode('DISCONNECTED');
      return;
    }

    const client = new ControlStreamClient(token, scope, {
      onStatusChange: (mode) => setStreamMode(mode),
      onSnapshot: (snap) => {
        setHotStores(snap.hotStores || {});
        setConnectedStores(snap.connectedStores || 0);
        setLiveFeed((snap.recentFeed || []).slice(0, 45));
      },
      onBatchEvents: (frames) => {
        if (!frames.length) return;
        const tickerAdditions: StreamEventFrame[] = [];
        const siemAdditions: any[] = [];
        const rumAdditions: any[] = [];
        const probeAdditions: any[] = [];
        let latestProof: any = null;
        const proofAdditions: any[] = [];
        const drillAdditions: any[] = [];
        const cmdUpdates: Record<string, any> = {};
        const storeHotPatches: Record<string, Partial<HotStoreMetrics>> = {};
        let storeOnlineBump = 0;

        for (const frame of frames) {
          if (frame.type !== 'HARDWARE_DELTA') {
            tickerAdditions.unshift(frame);
          }
          const d = frame.data || {};
          if (frame.type === 'STORE_ONLINE') {
            storeOnlineBump += 1;
            if (frame.storeId && frame.storeId !== 'GLOBAL') {
              storeHotPatches[frame.storeId] = {
                ...(storeHotPatches[frame.storeId] || {}),
                terminalId: d.terminalId || 'POS-LENOVO-MASTER',
                online: true
              };
            }
          } else if (frame.type === 'SALE_TICK' && frame.storeId) {
            storeHotPatches[frame.storeId] = {
              ...(storeHotPatches[frame.storeId] || {}),
              todayBillsCount: d.todayBillsCount,
              todaySalesBhd: d.todaySalesBhd,
              todayDateKey: d.todayDateKey,
              lastInvoiceNo: d.invoiceNo,
              lastSaleAt: frame.timestamp,
              online: true
            };
          } else if (frame.type === 'HARDWARE_DELTA' && frame.storeId) {
            storeHotPatches[frame.storeId] = {
              ...(storeHotPatches[frame.storeId] || {}),
              ...d,
              lastHeartbeatAt: frame.timestamp,
              online: true
            };
          } else if (frame.type === 'SIEM_EVENT' || frame.type === 'DRAWER_POP') {
            siemAdditions.unshift({
              id: `live_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              storeId: frame.storeId,
              eventType: frame.type === 'DRAWER_POP' ? 'NO_SALE_DRAWER_POP' : frame.title || 'SIEM_EVENT',
              severity: frame.severity || 'MEDIUM',
              actor: d.actor || d.cashierName || frame.storeId,
              summary: frame.summary || frame.title || '',
              createdAt: frame.timestamp
            });
          } else if (frame.type === 'RUM_CRASH') {
            rumAdditions.unshift({
              id: d.id || `rum_${Date.now()}`,
              storeId: frame.storeId,
              source: d.source || 'CUSTOMER_APP',
              title: frame.title || 'Runtime Error',
              message: frame.summary || '',
              createdAt: frame.timestamp
            });
          } else if (frame.type === 'CANARY_RESULT') {
            probeAdditions.unshift({
              id: d.id || `canary_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              target: d.target || d.targetName || frame.title?.replace(/^Canary:\s*/, '') || 'Canary',
              storeId: frame.storeId,
              url: d.url || d.targetUrl || '',
              statusCode: d.statusCode ?? d.httpStatus ?? (d.ok ? 200 : 500),
              latencyMs: d.latencyMs ?? 0,
              ok: Boolean(d.ok),
              checkedAt: frame.timestamp
            });
          } else if (frame.type === 'FINANCIAL_PROOF') {
            const item = {
              id: d.id || `proof_${Date.now()}`,
              storeId: frame.storeId,
              localLedgerCount: d.localLedgerCount ?? 0,
              cloudLedgerCount: d.cloudLedgerCount ?? 0,
              maxChainSeq: d.maxChainSeq ?? d.localLedgerCount ?? 0,
              merkleParityMatch: d.merkleParityMatch ? 1 : 0,
              brokenHashLinks: d.brokenHashLinks ?? 0,
              driftCustomerCount: d.driftCustomerCount ?? 0,
              maxCustomerDriftBhd: d.maxCustomerDriftBhd ?? 0,
              messSplitMismatchCount: d.messSplitMismatchCount ?? 0,
              dueCycleMismatchCount: d.dueCycleMismatchCount ?? 0,
              unbalancedJournalCount: d.unbalancedJournalCount ?? 0,
              openShiftVarianceBhd: d.openShiftVarianceBhd ?? 0,
              pingPongJson: JSON.stringify(d.pingPongEvents || []),
              allInvariantsPass: d.allInvariantsPass ? 1 : 0,
              localRootHash: d.localRootHash || '',
              cloudRootHash: d.cloudRootHash || '',
              checkedAt: frame.timestamp
            };
            latestProof = item;
            proofAdditions.unshift(item);
          } else if (frame.type === 'BACKUP_DRILL') {
            drillAdditions.unshift({
              id: d.id || `drill_${Date.now()}`,
              storeId: frame.storeId,
              backupFilename: d.backupFilename || 'snapshot.db',
              backupSizeMb: d.backupSizeMb ?? 0,
              integrityOk: d.integrityOk ? 1 : 0,
              brokenHashLinks: d.brokenHashLinks ?? 0,
              unbalancedJournals: d.unbalancedJournals ?? 0,
              summary: frame.summary || '',
              drilledAt: frame.timestamp
            });
          } else if (frame.type === 'COMMAND_DISPATCHED' && d.commandId) {
            cmdUpdates[d.commandId] = {
              status: Number(d.pushedCount || 0) > 0 ? 'DELIVERED' : 'PENDING'
            };
          } else if (frame.type === 'COMMAND_ACK' && d.commandId) {
            cmdUpdates[d.commandId] = {
              status: d.status || 'EXECUTED',
              resultJson: JSON.stringify(d.result || {}),
              ackedAt: frame.timestamp
            };
          }
        }

        if (tickerAdditions.length > 0) {
          setLiveFeed((prev) => [...tickerAdditions, ...prev].slice(0, 45));
        }
        if (storeOnlineBump > 0) {
          setConnectedStores((prev) => Math.max(prev, 1));
        }
        if (Object.keys(storeHotPatches).length > 0) {
          setHotStores((prev) => {
            const next = { ...prev };
            for (const [sid, patch] of Object.entries(storeHotPatches)) {
              const cur = next[sid] || {
                storeId: sid,
                todayBillsCount: 0,
                todaySalesBhd: 0,
                todayDateKey: new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10),
                dbSizeKb: 0,
                walSizeKb: 0,
                eventLoopLagMs: 0,
                memoryRssMb: 0,
                outboxPending: 0,
                voidCount24h: 0,
                noSaleDrawerPops24h: 0,
                online: true
              };
              next[sid] = {
                ...cur,
                ...patch,
                todayBillsCount:
                  typeof patch.todayBillsCount === 'number' ? patch.todayBillsCount : cur.todayBillsCount,
                todaySalesBhd:
                  typeof patch.todaySalesBhd === 'number' ? patch.todaySalesBhd : cur.todaySalesBhd
              };
            }
            return next;
          });
          setOverview((prev: any) => {
            if (!prev) return prev;
            const prevTerminals = Array.isArray(prev.terminals) ? prev.terminals : [];
            const nextTerminals = prevTerminals.map((t: any) => {
              const patch = storeHotPatches[t.storeId];
              if (!patch) return t;
              return {
                ...t,
                dbSizeKb: patch.dbSizeKb ?? t.dbSizeKb,
                walSizeKb: patch.walSizeKb ?? t.walSizeKb,
                walSizeMb: patch.walSizeMb ?? t.walSizeMb,
                diskFreeGb: patch.diskFreeGb !== undefined ? patch.diskFreeGb : t.diskFreeGb,
                ramFreeMb: patch.ramFreeMb !== undefined ? patch.ramFreeMb : t.ramFreeMb,
                printerPaperOrError:
                  patch.printerPaperOrError !== undefined ? patch.printerPaperOrError : t.printerPaperOrError,
                appUptimeHours: patch.appUptimeHours !== undefined ? patch.appUptimeHours : t.appUptimeHours,
                batteryPct: patch.batteryPct !== undefined ? patch.batteryPct : t.batteryPct,
                wifiRssiDbm: patch.wifiRssiDbm !== undefined ? patch.wifiRssiDbm : t.wifiRssiDbm,
                eventLoopLagMs: patch.eventLoopLagMs ?? t.eventLoopLagMs,
                memoryRssMb: patch.memoryRssMb ?? t.memoryRssMb,
                outboxPending: patch.outboxPending ?? t.outboxPending,
                voidCount24h: patch.voidCount24h ?? t.voidCount24h,
                noSaleDrawerPops24h: patch.noSaleDrawerPops24h ?? t.noSaleDrawerPops24h,
                lastSeenAt: patch.lastHeartbeatAt || patch.lastSaleAt || t.lastSeenAt
              };
            });
            return { ...prev, terminals: nextTerminals };
          });
        }
        if (siemAdditions.length > 0) {
          setSiemData((prev) => ({
            ...prev,
            siemEvents: [...siemAdditions, ...prev.siemEvents].slice(0, 60)
          }));
          const highDelta = siemAdditions.filter((s) => ['HIGH', 'CRITICAL', 'P1'].includes(String(s.severity || '').toUpperCase())).length;
          if (highDelta > 0) {
            setOverview((prev: any) =>
              prev?.summary
                ? { ...prev, summary: { ...prev.summary, highSiemAlerts24h: Number(prev.summary.highSiemAlerts24h || 0) + highDelta } }
                : prev
            );
          }
        }
        if (rumAdditions.length > 0) {
          setErrorsData((prev) => ({
            ...prev,
            recentEvents: [...rumAdditions, ...prev.recentEvents].slice(0, 60)
          }));
          setOverview((prev: any) =>
            prev?.summary
              ? { ...prev, summary: { ...prev.summary, clientErrors24h: Number(prev.summary.clientErrors24h || 0) + rumAdditions.length } }
              : prev
          );
        }
        if (probeAdditions.length > 0) {
          setProbesData((prev) => [...probeAdditions, ...prev].slice(0, 40));
        }
        if (latestProof || drillAdditions.length > 0) {
          setVaultData((prev) => ({
            ...prev,
            latestCheckpoint: latestProof || prev.latestCheckpoint,
            checkpoints: proofAdditions.length
              ? [...proofAdditions, ...prev.checkpoints].slice(0, 30)
              : prev.checkpoints,
            backupDrills: drillAdditions.length
              ? [...drillAdditions, ...prev.backupDrills].slice(0, 20)
              : prev.backupDrills
          }));
        }
        if (Object.keys(cmdUpdates).length > 0) {
          setCommandsData((prev) => ({
            ...prev,
            commands: prev.commands.map((c: any) =>
              cmdUpdates[c.id] ? { ...c, ...cmdUpdates[c.id] } : c
            )
          }));
        }
      },
      onSessionRevoked: () => {
        setFounderToken('');
        setToken('');
        setAuthError('Session immediately terminated via Founder Panic Revoke.');
      }
    });

    streamClientRef.current = client;
    client.start();

    return () => {
      client.dispose();
      if (streamClientRef.current === client) {
        streamClientRef.current = null;
      }
    };
  }, [token]);

  useEffect(() => {
    streamClientRef.current?.setScope(scope);
  }, [scope]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    setLoggingIn(true);
    try {
      const res = await fetch(`${getControlApiBase()}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, passphrase, totpCode: totpCode.trim() || undefined })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (data?.requiresTotp) setRequiresTotp(true);
        throw new Error(data?.error || 'Authentication rejected.');
      }
      setFounderToken(data.token);
      setToken(data.token);
      setPassphrase('');
      setTotpCode('');
      setRequiresTotp(false);
    } catch (err: any) {
      setAuthError(err.message || 'Authentication rejected.');
    } finally {
      setLoggingIn(false);
    }
  };

  const handlePasskeyLogin = async () => {
    setAuthError('');
    setLoggingIn(true);
    try {
      const res = await loginWithFounderPasskey();
      setFounderToken(res.token);
      setToken(res.token);
    } catch (err: any) {
      setAuthError(err.message || 'Passkey sign-in failed.');
    } finally {
      setLoggingIn(false);
    }
  };

  const handleEnrollPasskey = async () => {
    try {
      await enrollFounderPasskey(passkeyLabel || 'Hardware Passkey');
      setStatusBanner(`Enrolled WebAuthn Passkey: ${passkeyLabel}`);
      await refreshAll();
    } catch (err: any) {
      setStatusBanner(`Passkey enrollment failed: ${err.message}`);
    }
  };

  const handleDeletePasskey = async (id: string) => {
    if (!window.confirm('Revoke this Passkey device?')) return;
    try {
      await controlFetch(`/auth/passkeys/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await refreshAll();
    } catch (err: any) {
      setStatusBanner(`Delete passkey failed: ${err.message}`);
    }
  };

  const handleSetupTotp = async () => {
    try {
      const res = await controlFetch('/auth/totp/setup', { method: 'POST' });
      setTotpSetup({ secretBase32: res.secretBase32, otpauthUri: res.otpauthUri });
    } catch (err: any) {
      setStatusBanner(`TOTP setup error: ${err.message}`);
    }
  };

  const handleEnableTotp = async () => {
    try {
      await controlFetch('/auth/totp/enable', {
        method: 'POST',
        body: JSON.stringify({ code: totpVerifyInput })
      });
      setTotpSetup(null);
      setTotpVerifyInput('');
      setStatusBanner('TOTP 2FA enabled on Founder Control Plane.');
      await refreshAll();
    } catch (err: any) {
      setStatusBanner(`TOTP verification failed: ${err.message}`);
    }
  };

  const handleDisableTotp = async () => {
    if (!window.confirm('Disable TOTP 2FA enforcement for Founder logins?')) return;
    try {
      await controlFetch('/auth/totp/disable', { method: 'POST' });
      await refreshAll();
    } catch (err: any) {
      setStatusBanner(`Disable TOTP failed: ${err.message}`);
    }
  };

  const handleBlockIp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualBlockIp.trim()) return;
    try {
      await controlFetch('/control/quarantine', {
        method: 'POST',
        body: JSON.stringify({ ip: manualBlockIp.trim(), reason: manualBlockReason, hours: 24 })
      });
      setManualBlockIp('');
      await refreshAll();
    } catch (err: any) {
      setStatusBanner(`Quarantine error: ${err.message}`);
    }
  };

  const handleUnbanIp = async (ip: string) => {
    try {
      await controlFetch(`/control/quarantine/${encodeURIComponent(ip)}`, { method: 'DELETE' });
      await refreshAll();
    } catch (err: any) {
      setStatusBanner(`Unban error: ${err.message}`);
    }
  };

  const handleMarkSecretRotated = async (id: string) => {
    try {
      await controlFetch(`/control/secrets/${encodeURIComponent(id)}/rotate-mark`, { method: 'POST' });
      await refreshAll();
    } catch (err: any) {
      setStatusBanner(`Rotate record error: ${err.message}`);
    }
  };

  const handleLogout = () => {
    setFounderToken('');
    setToken('');
    setOverview(null);
  };

  const handlePanicRevoke = async () => {
    if (!window.confirm('Revoke ALL active Founder sessions across every device immediately?')) return;
    try {
      await controlFetch('/control/panic-revoke', { method: 'POST' });
      handleLogout();
    } catch (err: any) {
      setStatusBanner(`Panic revoke failed: ${err.message}`);
    }
  };

  const handleRunProbes = async () => {
    setProbing(true);
    try {
      const res = await controlFetch('/control/probes/run', { method: 'POST' });
      setStatusBanner(`Executed ${res.results?.length || 0} live blackbox probes.`);
      await refreshAll();
    } catch (err: any) {
      setStatusBanner(`Probe trigger failed: ${err.message}`);
    } finally {
      setProbing(false);
    }
  };

  const handleUpdateIssueStatus = async (fingerprint: string, status: 'ACKED' | 'RESOLVED' | 'OPEN') => {
    try {
      await controlFetch(`/control/errors/${encodeURIComponent(fingerprint)}/status`, {
        method: 'POST',
        body: JSON.stringify({ status })
      });
      await refreshAll();
    } catch (err: any) {
      setStatusBanner(`Update failed: ${err.message}`);
    }
  };

  const handleRotateIngestKey = async (storeId: string) => {
    if (!window.confirm(`Rotate telemetry ingest key for ${storeId}? Old key stops working immediately.`)) {
      return;
    }
    try {
      const res = await controlFetch(`/control/stores/${encodeURIComponent(storeId)}/ingest-key/rotate`, {
        method: 'POST'
      });
      setNewRotatedKey({ storeId, key: res.plainKeyOnce });
      await refreshAll();
    } catch (err: any) {
      setStatusBanner(`Key rotation failed: ${err.message}`);
    }
  };

  const handleReplayDlq = async (id: string) => {
    try {
      const res = await controlFetch(`/control/dlq/${encodeURIComponent(id)}/replay`, { method: 'POST' });
      setStatusBanner(
        `DLQ event ${id.slice(0, 12)} replayed${res.commandDispatched ? ' + signed command dispatched' : ''}.`
      );
      await refreshAll();
    } catch (err: any) {
      setStatusBanner(`DLQ replay failed: ${err.message}`);
    }
  };

  const handleResolveDlq = async (id: string) => {
    try {
      await controlFetch(`/control/dlq/${encodeURIComponent(id)}/resolve`, { method: 'POST' });
      setStatusBanner(`DLQ event ${id.slice(0, 12)} marked RESOLVED.`);
      await refreshAll();
    } catch (err: any) {
      setStatusBanner(`DLQ resolve failed: ${err.message}`);
    }
  };

  if (!token) {
    return (
      <div className="min-h-screen bg-[#060911] flex items-center justify-center p-6">
        <div className="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-950/90 p-8 shadow-2xl">
          <div className="flex items-center gap-3 mb-6">
            <div className="h-11 w-11 rounded-xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400">
              <ShieldCheck className="w-6 h-6" />
            </div>
            <div>
              <h1 className="text-lg font-bold tracking-tight text-white">Askar Control Plane</h1>
              <p className="text-xs text-slate-400">Isolated Founder Enterprise NOC & SOC</p>
            </div>
          </div>

          <div className="mb-5 rounded-xl border border-amber-500/20 bg-amber-500/5 p-3 text-xs text-amber-200/90 leading-relaxed">
            Zero-Trust Plane Isolation · WebAuthn Passkey + TOTP 2FA · 15-Minute Session Expiry
          </div>

          {authError && (
            <div className="mb-4 rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-300">
              {authError}
            </div>
          )}

          {isWebAuthnSupported() && (
            <button
              type="button"
              onClick={handlePasskeyLogin}
              disabled={loggingIn}
              className="w-full mb-4 flex items-center justify-center gap-2 rounded-xl border border-emerald-500/40 bg-emerald-500/10 hover:bg-emerald-500/20 py-2.5 text-sm font-semibold text-emerald-300 transition cursor-pointer disabled:opacity-50"
            >
              <Fingerprint className="w-4 h-4" />
              Sign in with Passkey (Windows Hello / TouchID)
            </button>
          )}

          <form onSubmit={handleLogin} className="space-y-4">
            <div>
              <label className="block text-xs font-medium text-slate-400 mb-1.5">Founder Email</label>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                className="w-full rounded-xl border border-slate-800 bg-slate-900 px-3.5 py-2.5 text-sm text-white focus:border-emerald-500 focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-400 mb-1.5">Founder Passphrase</label>
              <input
                type="password"
                value={passphrase}
                onChange={(e) => setPassphrase(e.target.value)}
                placeholder="Enter founder passphrase"
                required
                className="w-full rounded-xl border border-slate-800 bg-slate-900 px-3.5 py-2.5 text-sm text-white focus:border-emerald-500 focus:outline-none font-mono"
              />
            </div>
            {requiresTotp && (
              <div>
                <label className="block text-xs font-medium text-amber-300 mb-1.5">
                  Authenticator 6-Digit TOTP Code
                </label>
                <input
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value)}
                  placeholder="000000"
                  autoFocus
                  required
                  className="w-full rounded-xl border border-amber-500/50 bg-slate-900 px-3.5 py-2.5 text-center text-base tracking-[0.4em] text-white focus:border-emerald-500 focus:outline-none font-mono"
                />
              </div>
            )}
            <button
              type="submit"
              disabled={loggingIn}
              className="w-full rounded-xl bg-emerald-600 hover:bg-emerald-500 py-2.5 text-sm font-semibold text-white transition disabled:opacity-50 cursor-pointer"
            >
              {loggingIn ? 'Verifying Zero-Trust Session...' : 'Authenticate with Passphrase'}
            </button>
          </form>

          <p className="mt-5 text-[11px] text-slate-500 font-mono truncate">
            Control API: {getControlApiBase()}
          </p>
        </div>
      </div>
    );
  }

  const summary = overview?.summary || {};
  const stores = overview?.stores || [];
  const terminals = overview?.terminals || [];
  const attentionQueue = overview?.attentionQueue || [];

  return (
    <div className="min-h-screen bg-[#060911] text-slate-100">
      <header className="sticky top-0 z-30 border-b border-slate-800/80 bg-[#060911]/95 backdrop-blur px-6 py-3">
        <div className="max-w-7xl mx-auto flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="h-9 w-9 rounded-lg bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400">
              <Layers className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-bold text-sm tracking-tight text-white">ASKAR CONTROL PLANE</span>
                <span className="rounded-full bg-emerald-500/15 border border-emerald-500/30 px-2 py-0.5 text-[10px] font-mono text-emerald-300">
                  SOC LOCKED
                </span>
                <span
                  className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-mono ${
                    streamMode === 'LIVE_WS'
                      ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                      : streamMode === 'LIVE_SSE'
                      ? 'bg-sky-500/15 border-sky-500/40 text-sky-300'
                      : streamMode === 'RECONNECTING'
                      ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                      : 'bg-slate-800 border-slate-700 text-slate-400'
                  }`}
                >
                  {streamMode === 'LIVE_WS' || streamMode === 'LIVE_SSE' ? (
                    <Wifi className="w-3 h-3" />
                  ) : (
                    <WifiOff className="w-3 h-3" />
                  )}
                  {streamMode === 'LIVE_WS'
                    ? 'LIVE <50ms'
                    : streamMode === 'LIVE_SSE'
                    ? 'SSE STREAM'
                    : streamMode === 'RECONNECTING'
                    ? 'RECONNECTING'
                    : 'OFFLINE'}
                </span>
                <span className="rounded-full bg-slate-900 border border-slate-700 px-2 py-0.5 text-[10px] font-mono text-slate-300">
                  {connectedStores} UPLINK{connectedStores === 1 ? '' : 'S'}
                </span>
              </div>
              <p className="text-[11px] text-slate-400">Multi-Store SaaS Command, SIEM & Telemetry</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <div className="flex items-center gap-1.5 rounded-xl border border-slate-800 bg-slate-900 px-2.5 py-1.5">
              {scope === 'global' ? (
                <Globe className="w-4 h-4 text-sky-400" />
              ) : (
                <Store className="w-4 h-4 text-emerald-400" />
              )}
              <select
                value={scope}
                onChange={(e) => setScope(e.target.value)}
                className="bg-transparent text-xs font-medium text-slate-100 focus:outline-none cursor-pointer"
              >
                <option value="global" className="bg-slate-900">
                  GLOBAL ALL STORES ({stores.length})
                </option>
                {stores.map((s: any) => (
                  <option key={s.id} value={s.id} className="bg-slate-900">
                    {s.storeName} ({s.id})
                  </option>
                ))}
              </select>
            </div>

            <button
              onClick={handleRunProbes}
              disabled={probing}
              className="flex items-center gap-1.5 rounded-xl border border-sky-500/30 bg-sky-500/10 hover:bg-sky-500/20 px-3 py-1.5 text-xs font-medium text-sky-300 transition cursor-pointer disabled:opacity-50"
            >
              <Play className="w-3.5 h-3.5" />
              {probing ? 'Probing...' : 'Run Canaries'}
            </button>

            <button
              onClick={refreshAll}
              disabled={loading}
              className="flex items-center gap-1.5 rounded-xl border border-slate-800 bg-slate-900 hover:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 transition cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>

            <button
              onClick={handlePanicRevoke}
              title="Panic Revoke All Founder Sessions"
              className="flex items-center gap-1.5 rounded-xl border border-rose-500/30 bg-rose-500/10 hover:bg-rose-500/20 px-3 py-1.5 text-xs font-medium text-rose-300 transition cursor-pointer"
            >
              <Lock className="w-3.5 h-3.5" />
              Panic Revoke
            </button>

            <button
              onClick={handleLogout}
              className="flex items-center gap-1.5 rounded-xl border border-slate-800 bg-slate-900 hover:bg-slate-800 px-2.5 py-1.5 text-xs text-slate-400 hover:text-white transition cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        <div className="max-w-7xl mx-auto mt-3 flex flex-wrap gap-1.5">
          {[
            { id: 'bridge', label: 'Command Bridge', icon: Activity },
            { id: 'customers', label: 'Customers & Ledger', icon: Users },
            { id: 'analytics', label: 'Analytics Center', icon: BarChart3 },
            { id: 'accountant', label: 'Accountant Pod', icon: Landmark },
            { id: 'vault', label: 'Financial Vault', icon: ShieldCheck },
            { id: 'anomalies', label: `Anomaly Radar (${summary.openAnomalies || 0})`, icon: Bug },
            { id: 'probes', label: `SLOs & 2m Canaries (${summary.syntheticUptimePct ?? 100}%)`, icon: Radio },
            { id: 'soc', label: `SOC & MFA (${quarantineList.length})`, icon: ShieldAlert },
            { id: 'lifecycle', label: 'Multi-Store & Releases', icon: Rocket }
          ].map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                onClick={() => setActiveTab(tab.id as TabId)}
                className={`flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-medium transition cursor-pointer ${
                  active
                    ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                    : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900/70 border border-transparent'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                {tab.label}
              </button>
            );
          })}
        </div>
      </header>

      <main className="max-w-7xl mx-auto p-6 space-y-6">
        {statusBanner && (
          <div className="flex items-center justify-between rounded-xl border border-sky-500/30 bg-sky-500/10 px-4 py-2.5 text-xs text-sky-200">
            <span>{statusBanner}</span>
            <button onClick={() => setStatusBanner('')} className="text-sky-400 hover:text-white cursor-pointer">
              Dismiss
            </button>
          </div>
        )}

        {newRotatedKey && (
          <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 text-xs text-amber-200">
            <div className="font-bold mb-1">
              New Write-Only Telemetry Key for {newRotatedKey.storeId} (shown once — copy to POS .env):
            </div>
            <code className="block rounded bg-slate-950 p-2 font-mono text-emerald-300 break-all">
              CONTROL_INGEST_KEY={newRotatedKey.key}
            </code>
          </div>
        )}

        <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
          <KpiCard
            label="Managed Stores"
            value={summary.totalStores ?? 0}
            sub="Isolated DB-per-Tenant"
            tone="emerald"
          />
          <KpiCard
            label="Active Terminals"
            value={`${summary.onlineTerminals ?? 0}/${summary.totalTerminals ?? 0}`}
            sub="Live TerminalHeartbeat"
            tone="sky"
          />
          <KpiCard
            label="Synthetic Uptime"
            value={`${summary.syntheticUptimePct ?? 100}%`}
            sub="2m Cron Canaries"
            tone={(summary.syntheticUptimePct ?? 100) >= 99 ? 'emerald' : 'rose'}
          />
          <KpiCard
            label="Open Anomalies"
            value={summary.openAnomalies ?? 0}
            sub={`${summary.p1Anomalies ?? 0} P1 Critical`}
            tone={(summary.p1Anomalies ?? 0) > 0 ? 'rose' : 'amber'}
          />
          <KpiCard
            label="Quarantined IPs / High SIEM"
            value={`${quarantineList.length} / ${summary.highSiemAlerts24h ?? 0}`}
            sub="Active Auto-Bans / 24h"
            tone={quarantineList.length > 0 ? 'rose' : 'slate'}
          />
        </div>

        {/* TAB 1: COMMAND BRIDGE */}
        {activeTab === 'bridge' && (
          <div className="space-y-6">
            <section className="rounded-2xl border border-slate-800/80 bg-slate-950/70 p-5">
              <h2 className="text-sm font-semibold text-white mb-4 flex items-center gap-2">
                <Store className="w-4 h-4 text-emerald-400" />
                Live Store Health Matrix
              </h2>
              <div className="grid md:grid-cols-2 gap-4">
                {stores.map((s: any) => (
                  <div
                    key={s.id}
                    className="rounded-xl border border-slate-800 bg-slate-900/60 p-4 flex flex-col gap-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-sm text-white">{s.storeName}</span>
                          <span
                            className={`rounded-full border px-2 py-0.5 text-[10px] font-mono ${
                              s.billingStatus === 'HARD_SUSPENDED'
                                ? 'border-rose-500/40 bg-rose-500/15 text-rose-300'
                                : s.billingStatus === 'SOFT_LOCKED' || s.billingStatus === 'PAST_DUE_GRACE'
                                ? 'border-amber-500/40 bg-amber-500/15 text-amber-300'
                                : s.billingStatus === 'TRIAL'
                                ? 'border-sky-500/30 bg-sky-500/15 text-sky-300'
                                : 'border-emerald-500/30 bg-emerald-500/15 text-emerald-300'
                            }`}
                          >
                            {s.billingStatus || 'ACTIVE'}
                          </span>
                          {s.rolloutRing === 'RING_3_PINNED_FLAGSHIP' && (
                            <span className="rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[10px] font-mono text-amber-300">
                              PINNED {s.pinnedVersion || 'LOCKED'}
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] font-mono text-slate-400 mt-0.5">
                          {s.id} · {s.region} · {s.rolloutRing}
                        </div>
                      </div>
                      <HealthPill status={s.healthStatus} />
                    </div>
                    <div className="grid grid-cols-2 gap-2 pt-2 border-t border-slate-800/70 text-[11px] text-slate-300">
                      <div>Turso DB: <span className="font-mono text-slate-100">{s.tursoDbName}</span></div>
                      <div>Last POS Heartbeat: <span className="font-mono text-slate-100">{hotStores[s.id]?.lastHeartbeatAt || s.lastHeartbeatAt || 'Pending'}</span></div>
                      <div>
                        Today Live Sales:{' '}
                        <span className="font-mono text-emerald-300 font-semibold">
                          BD {Number(hotStores[s.id]?.todaySalesBhd || 0).toFixed(3)} ({hotStores[s.id]?.todayBillsCount || 0} bills)
                        </span>
                      </div>
                      <div>
                        Last Bill / Loop:{' '}
                        <span className="font-mono text-sky-300">
                          {hotStores[s.id]?.lastInvoiceNo || '-'} · {Number(hotStores[s.id]?.eventLoopLagMs || 0).toFixed(1)}ms
                        </span>
                      </div>
                      <div className="col-span-2 text-[10px] font-mono text-slate-400">
                        Backup Proof:{' '}
                        <span className={s.lastBackupSha256 ? 'text-emerald-300' : 'text-amber-300'}>
                          {s.lastBackupSha256 ? `${String(s.lastBackupSha256).slice(0, 16)}…` : 'Awaiting SHA-256'}
                        </span>
                        {' · '}Drill: {s.lastRestoreDrillAt || 'Pending'}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </section>

            <section className="rounded-2xl border border-slate-800/80 bg-slate-950/70 p-5">
              <h2 className="text-sm font-semibold text-white mb-4 flex items-center gap-2">
                <Server className="w-4 h-4 text-sky-400" />
                Live Terminal Nodes (SQLite local.db, WAL, Outbox & Drawer Radar)
              </h2>
              {terminals.length === 0 ? (
                <div className="rounded-xl border border-dashed border-slate-800 p-6 text-center text-xs text-slate-400">
                  Awaiting first 60s TerminalHeartbeat from Lenovo Master / Sunmi nodes...
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-slate-800 text-[11px] uppercase text-slate-400">
                      <tr>
                        <th className="py-2 pr-4">Terminal / Store</th>
                        <th className="py-2 pr-4">Network (LAN / Tailscale / Wi-Fi)</th>
                        <th className="py-2 pr-4">local.db / WAL</th>
                        <th className="py-2 pr-4">Hardware MDM (Disk / RAM / Uptime)</th>
                        <th className="py-2 pr-4">Peripherals & Battery</th>
                        <th className="py-2 pr-4">Outbox / Voids / Pops</th>
                        <th className="py-2">Last Seen</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/60">
                      {terminals.map((t: any) => {
                        const diskLow = t.diskFreeGb !== null && t.diskFreeGb !== undefined && Number(t.diskFreeGb) < 5;
                        const walMb = t.walSizeMb !== null && t.walSizeMb !== undefined ? Number(t.walSizeMb) : Number(t.walSizeKb || 0) / 1024;
                        const walHigh = walMb > 250 || Number(t.walSizeKb || 0) > 15360;
                        const battLow = t.batteryPct !== null && t.batteryPct !== undefined && Number(t.batteryPct) < 15;
                        const printerErr =
                          Boolean(t.printerPaperOrError) &&
                          !/^(ok|ready|online|normal|unknown)$/i.test(String(t.printerPaperOrError));
                        return (
                          <tr key={t.id} className="hover:bg-slate-900/40">
                            <td className="py-3 pr-4">
                              <div className="font-medium text-white">{t.terminalId}</div>
                              <div className="text-[11px] text-slate-400">
                                {t.deviceModel} · {t.appVersion}
                              </div>
                            </td>
                            <td className="py-3 pr-4 font-mono text-[11px] text-slate-300">
                              <div>LAN: {t.lanIp || '-'}</div>
                              <div>TS: {t.tailscaleIp || '-'}</div>
                              {t.wifiRssiDbm !== null && t.wifiRssiDbm !== undefined && (
                                <div className="text-slate-400">Wi-Fi: {t.wifiRssiDbm} dBm</div>
                              )}
                            </td>
                            <td className="py-3 pr-4 font-mono text-[11px]">
                              <span className="text-emerald-300">{Number(t.dbSizeKb || 0).toFixed(0)} KB</span>
                              <span className="text-slate-500"> / </span>
                              <span className={walHigh ? 'text-rose-400 font-bold' : 'text-slate-300'}>
                                {walMb.toFixed(1)} MB
                              </span>
                            </td>
                            <td className="py-3 pr-4 font-mono text-[11px] text-slate-300">
                              <div>
                                Disk:{' '}
                                <span className={diskLow ? 'text-rose-400 font-bold' : 'text-emerald-300'}>
                                  {t.diskFreeGb !== null && t.diskFreeGb !== undefined ? `${Number(t.diskFreeGb).toFixed(1)} GB` : '-'}
                                </span>
                                {' · '}RAM: {t.ramFreeMb !== null && t.ramFreeMb !== undefined ? `${Number(t.ramFreeMb).toFixed(0)} MB` : `${Number(t.memoryRssMb || 0).toFixed(0)} MB`}
                              </div>
                              <div className="text-slate-400">
                                Loop {Number(t.eventLoopLagMs || 0).toFixed(1)}ms · Up{' '}
                                {t.appUptimeHours !== null && t.appUptimeHours !== undefined ? `${Number(t.appUptimeHours).toFixed(1)}h` : '-'}
                              </div>
                            </td>
                            <td className="py-3 pr-4 font-mono text-[11px]">
                              <div className={printerErr ? 'text-rose-400 font-bold' : 'text-slate-300'}>
                                Printer: {t.printerPaperOrError || t.printerStatus || 'UNKNOWN'}
                              </div>
                              <div className={battLow ? 'text-amber-300 font-bold' : 'text-slate-400'}>
                                NFC: {t.nfcStatus || 'UNKNOWN'}
                                {t.batteryPct !== null && t.batteryPct !== undefined ? ` · Batt ${t.batteryPct}%` : ''}
                              </div>
                            </td>
                            <td className="py-3 pr-4 font-mono text-[11px]">
                              <div>
                                Outbox:{' '}
                                <span className={Number(t.outboxPending) > 0 ? 'text-amber-300' : 'text-emerald-400'}>
                                  {t.outboxPending ?? 0}
                                </span>
                              </div>
                              <div>
                                {t.voidCount24h ?? 0} voids /{' '}
                                <span className={Number(t.noSaleDrawerPops24h) >= 3 ? 'text-rose-400 font-bold' : 'text-slate-300'}>
                                  {t.noSaleDrawerPops24h ?? 0} pops
                                </span>
                              </div>
                            </td>
                            <td className="py-3 text-[11px] text-slate-400 font-mono">{t.lastSeenAt}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            <section className="rounded-2xl border border-slate-800/80 bg-slate-950/70 p-5">
              <div className="flex items-center justify-between mb-4">
                <h2 className="text-sm font-semibold text-white flex items-center gap-2">
                  <DollarSign className="w-4 h-4 text-emerald-400" />
                  Real-Time Event Ticker (Sales, Drawer Pops, Proofs, SIEM & Commands)
                </h2>
                <span className="text-[11px] font-mono text-slate-400">
                  {liveFeed.length} recent live frames
                </span>
              </div>
              {liveFeed.length === 0 ? (
                <div className="rounded-xl border border-dashed border-slate-800 p-4 text-center text-xs text-slate-400">
                  Stream connected — new POS bills, drawer actuations, Ed25519 commands, and SIEM alerts appear here in under 50ms...
                </div>
              ) : (
                <div className="max-h-64 overflow-y-auto space-y-1.5 pr-1">
                  {liveFeed.slice(0, 25).map((ev, idx) => (
                    <div
                      key={`${ev.timestamp}-${ev.type}-${idx}`}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800/80 bg-slate-900/50 px-3 py-2 text-xs"
                    >
                      <div className="flex items-center gap-2">
                        <SeverityBadge level={ev.severity || 'INFO'} />
                        <span className="font-mono text-[11px] text-sky-300">{ev.type}</span>
                        <span className="font-medium text-white">{ev.title || ev.storeId}</span>
                        <span className="text-slate-400">{ev.summary}</span>
                      </div>
                      <span className="text-[10px] font-mono text-slate-500">
                        {ev.storeId} · {ev.timestamp}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="rounded-2xl border border-slate-800/80 bg-slate-950/70 p-5">
              <h2 className="text-sm font-semibold text-white mb-4 flex items-center gap-2">
                <Zap className="w-4 h-4 text-amber-400" />
                Exception-First Attention Queue
              </h2>
              {attentionQueue.length === 0 ? (
                <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/5 p-5 text-xs text-emerald-300 flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4" />
                  Zero open infrastructure, canary, security, or client RUM anomalies across scope.
                </div>
              ) : (
                <div className="space-y-2.5">
                  {attentionQueue.slice(0, 8).map((a: any) => (
                    <IssueRow key={a.fingerprint} issue={a} onUpdateStatus={handleUpdateIssueStatus} />
                  ))}
                </div>
              )}
            </section>
          </div>
        )}

        {/* TAB 2: FINANCIAL VAULT & BANK RECONCILIATION CORE */}
        {activeTab === 'vault' && (
          <div className="space-y-6">
            {/* Cryptographic Merkle Hash-Chain & POS <-> Turso Root Comparison */}
            <section className="rounded-2xl border border-slate-800/80 bg-slate-950/70 p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-white flex items-center gap-2">
                  <Landmark className="w-4 h-4 text-emerald-400" />
                  KhataLedger Cryptographic Merkle Proof & 6-Invariant Core
                </h2>
                {vaultData.latestCheckpoint ? (
                  <span
                    className={`rounded-full px-3 py-0.5 text-[11px] font-mono ${
                      Number(vaultData.latestCheckpoint.allInvariantsPass) === 1
                        ? 'bg-emerald-500/15 border border-emerald-500/30 text-emerald-300'
                        : 'bg-rose-500/15 border border-rose-500/30 text-rose-300'
                    }`}
                  >
                    {Number(vaultData.latestCheckpoint.allInvariantsPass) === 1
                      ? 'ALL INVARIANTS CERTIFIED'
                      : 'INVARIANT / PARITY ALERT'}
                  </span>
                ) : (
                  <span className="rounded-full bg-slate-800 px-3 py-0.5 text-[11px] font-mono text-slate-400">
                    AWAITING 15M CHECKPOINT
                  </span>
                )}
              </div>

              {vaultData.latestCheckpoint ? (
                <>
                  <div className="grid md:grid-cols-2 gap-4 text-xs">
                    <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4 space-y-1.5">
                      <div className="text-slate-400 text-[11px] uppercase">POS SQLite Merkle Root</div>
                      <div className="font-mono text-emerald-300 break-all text-[11px]">
                        {vaultData.latestCheckpoint.localRootHash || 'N/A'}
                      </div>
                      <div className="text-[11px] text-slate-400 font-mono">
                        Rows: {vaultData.latestCheckpoint.localLedgerCount} · Max ChainSeq:{' '}
                        {vaultData.latestCheckpoint.maxChainSeq} · Broken Links:{' '}
                        {vaultData.latestCheckpoint.brokenHashLinks}
                      </div>
                    </div>
                    <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4 space-y-1.5">
                      <div className="text-slate-400 text-[11px] uppercase">Turso Cloud Merkle Root</div>
                      <div className="font-mono text-sky-300 break-all text-[11px]">
                        {vaultData.latestCheckpoint.cloudRootHash || 'N/A'}
                      </div>
                      <div className="text-[11px] text-slate-400 font-mono">
                        Cloud Rows: {vaultData.latestCheckpoint.cloudLedgerCount} · Merkle Match:{' '}
                        {Number(vaultData.latestCheckpoint.merkleParityMatch) === 1 ? 'BIT-PERFECT MATCH' : 'MISMATCH'}
                      </div>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 md:grid-cols-3 gap-3 text-xs">
                    <div className="rounded-xl border border-slate-800 bg-slate-900/40 p-3">
                      <div className="text-[11px] text-slate-400">1. Customer Balance Drift</div>
                      <div className="font-mono font-bold mt-1 text-white">
                        {vaultData.latestCheckpoint.driftCustomerCount} accts (max BD{' '}
                        {Number(vaultData.latestCheckpoint.maxCustomerDriftBhd || 0).toFixed(3)})
                      </div>
                    </div>
                    <div className="rounded-xl border border-slate-800 bg-slate-900/40 p-3">
                      <div className="text-[11px] text-slate-400">2. Mess Split Conservation</div>
                      <div className="font-mono font-bold mt-1 text-emerald-300">
                        {vaultData.latestCheckpoint.messSplitMismatchCount} mismatches
                      </div>
                    </div>
                    <div className="rounded-xl border border-slate-800 bg-slate-900/40 p-3">
                      <div className="text-[11px] text-slate-400">3. Billing Cycle Equations</div>
                      <div className="font-mono font-bold mt-1 text-emerald-300">
                        {vaultData.latestCheckpoint.dueCycleMismatchCount} mismatches
                      </div>
                    </div>
                    <div className="rounded-xl border border-slate-800 bg-slate-900/40 p-3">
                      <div className="text-[11px] text-slate-400">4. Double-Entry Journals</div>
                      <div className="font-mono font-bold mt-1 text-emerald-300">
                        {vaultData.latestCheckpoint.unbalancedJournalCount} unbalanced
                      </div>
                    </div>
                    <div className="rounded-xl border border-slate-800 bg-slate-900/40 p-3">
                      <div className="text-[11px] text-slate-400">5. Latest Shift Variance</div>
                      <div className="font-mono font-bold mt-1 text-white">
                        BD {Number(vaultData.latestCheckpoint.openShiftVarianceBhd || 0).toFixed(3)}
                      </div>
                    </div>
                    <div className="rounded-xl border border-slate-800 bg-slate-900/40 p-3">
                      <div className="text-[11px] text-slate-400">6. Sync Ping-Pong Loops (10m)</div>
                      <div className="font-mono font-bold mt-1 text-emerald-300">
                        {(() => {
                          try {
                            return JSON.parse(vaultData.latestCheckpoint.pingPongJson || '[]').length;
                          } catch {
                            return 0;
                          }
                        })()}{' '}
                        loops
                      </div>
                    </div>
                  </div>
                </>
              ) : (
                <p className="text-xs text-slate-400">
                  POS Master ships its first Merkle + 6-invariant checkpoint within 15s of boot and every 15 minutes thereafter.
                </p>
              )}
            </section>

            {/* Fleet Backup Proof & Hardware MDM Alerts */}
            <section className="rounded-2xl border border-slate-800/80 bg-slate-950/70 p-5 space-y-4">
              <h2 className="text-sm font-semibold text-white flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-emerald-400" />
                Fleet Backup Proof Heartbeat & Hardware MDM Thresholds
              </h2>
              <div className="grid md:grid-cols-2 gap-3 text-xs">
                {stores.map((s: any) => (
                  <div key={s.id} className="rounded-xl border border-slate-800 bg-slate-900/50 p-3 flex items-center justify-between gap-2">
                    <div>
                      <div className="font-semibold text-white">{s.storeName} ({s.id})</div>
                      <div className="font-mono text-[11px] text-slate-400 mt-0.5">
                        SHA-256: {s.lastBackupSha256 || 'Not reported yet'}
                      </div>
                      <div className="font-mono text-[11px] text-slate-500">
                        Last Restore Drill: {s.lastRestoreDrillAt || 'Pending weekly drill'}
                      </div>
                    </div>
                    <span
                      className={`rounded-full px-2.5 py-0.5 text-[10px] font-mono ${
                        s.lastBackupSha256
                          ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                          : 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                      }`}
                    >
                      {s.lastBackupSha256 ? 'PROOF VERIFIED' : 'AWAITING PROOF'}
                    </span>
                  </div>
                ))}
              </div>
              {terminals.some(
                (t: any) =>
                  (t.diskFreeGb !== null && t.diskFreeGb !== undefined && Number(t.diskFreeGb) < 5) ||
                  Number(t.walSizeMb || 0) > 250 ||
                  (t.batteryPct !== null && t.batteryPct !== undefined && Number(t.batteryPct) < 15) ||
                  (Boolean(t.printerPaperOrError) && !/^(ok|ready|online|normal|unknown)$/i.test(String(t.printerPaperOrError)))
              ) && (
                <div className="rounded-xl border border-rose-500/30 bg-rose-950/20 p-3 text-xs space-y-1">
                  <div className="font-semibold text-rose-300">Active Hardware MDM Alerts</div>
                  {terminals.map((t: any) => {
                    const alerts: string[] = [];
                    if (t.diskFreeGb !== null && t.diskFreeGb !== undefined && Number(t.diskFreeGb) < 5) {
                      alerts.push(`Disk low (${Number(t.diskFreeGb).toFixed(1)} GB < 5 GB)`);
                    }
                    if (Number(t.walSizeMb || 0) > 250) {
                      alerts.push(`WAL bloat (${Number(t.walSizeMb).toFixed(1)} MB > 250 MB)`);
                    }
                    if (t.batteryPct !== null && t.batteryPct !== undefined && Number(t.batteryPct) < 15) {
                      alerts.push(`Battery low (${t.batteryPct}%)`);
                    }
                    if (t.printerPaperOrError && !/^(ok|ready|online|normal|unknown)$/i.test(String(t.printerPaperOrError))) {
                      alerts.push(`Printer: ${t.printerPaperOrError}`);
                    }
                    if (alerts.length === 0) return null;
                    return (
                      <div key={t.id} className="font-mono text-[11px] text-rose-200">
                        {t.storeId} / {t.terminalId}: {alerts.join(' · ')}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Dead-Letter Queue (DLQ) & 1-Click Replay */}
            <section className="rounded-2xl border border-slate-800/80 bg-slate-950/70 p-5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-white flex items-center gap-2">
                  <RefreshCw className="w-4 h-4 text-amber-400" />
                  Messaging & Webhook Dead-Letter Queue (DLQ) ({dlqEvents.length})
                </h2>
                <select
                  value={dlqStatusFilter}
                  onChange={(e) => setDlqStatusFilter(e.target.value)}
                  className="rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-1 text-xs font-mono text-slate-200"
                >
                  <option value="ALL">ALL</option>
                  <option value="FAILED">FAILED</option>
                  <option value="REPLAYED">REPLAYED</option>
                  <option value="RESOLVED">RESOLVED</option>
                </select>
              </div>
              {(() => {
                const filteredDlq = dlqEvents.filter(
                  (ev: any) => dlqStatusFilter === 'ALL' || ev.status === dlqStatusFilter
                );
                if (filteredDlq.length === 0) {
                  return (
                    <p className="text-xs text-slate-400">
                      Zero dead-letter WhatsApp, Push, or Webhook events in queue.
                    </p>
                  );
                }
                return (
                  <div className="space-y-2 max-h-72 overflow-y-auto">
                    {filteredDlq.map((ev: any) => (
                      <div
                        key={ev.id}
                        className="rounded-xl border border-slate-800 bg-slate-900/50 p-3 text-xs flex flex-wrap items-center justify-between gap-3"
                      >
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono text-[11px] rounded bg-amber-500/15 text-amber-300 border border-amber-500/30 px-2 py-0.5">
                              {ev.channel}
                            </span>
                            <span className="font-mono font-semibold text-white">{ev.topic}</span>
                            <span
                              className={`rounded px-1.5 py-0.5 text-[10px] font-mono ${
                                ev.status === 'FAILED'
                                  ? 'bg-rose-500/15 text-rose-300'
                                  : ev.status === 'REPLAYED'
                                  ? 'bg-sky-500/15 text-sky-300'
                                  : 'bg-emerald-500/15 text-emerald-300'
                              }`}
                            >
                              {ev.status} (×{ev.attempts})
                            </span>
                          </div>
                          <div className="font-mono text-[11px] text-slate-400">
                            {ev.storeId} · {ev.errorMessage || 'Delivery failed'} · {ev.createdAt}
                          </div>
                        </div>
                        <div className="flex items-center gap-2">
                          <button
                            onClick={() => handleReplayDlq(ev.id)}
                            className="rounded-lg border border-sky-500/30 bg-sky-500/10 hover:bg-sky-500/20 px-2.5 py-1 text-[11px] font-medium text-sky-300 cursor-pointer"
                          >
                            1-Click Replay
                          </button>
                          {ev.status !== 'RESOLVED' && (
                            <button
                              onClick={() => handleResolveDlq(ev.id)}
                              className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 hover:bg-emerald-500/20 px-2.5 py-1 text-[11px] font-medium text-emerald-300 cursor-pointer"
                            >
                              Resolve
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                );
              })()}
            </section>

            {/* Weekly Automated SQLite Backup & Restore Drill Certificates */}
            <section className="rounded-2xl border border-slate-800/80 bg-slate-950/70 p-5">
              <h2 className="text-sm font-semibold text-white mb-4 flex items-center gap-2">
                <HardDriveDownload className="w-4 h-4 text-sky-400" />
                Automated SQLite Backup Restore Drill Certificates ({vaultData.backupDrills.length})
              </h2>
              {vaultData.backupDrills.length === 0 ? (
                <p className="text-xs text-slate-400">No backup restore drills uploaded yet.</p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-slate-800 text-[11px] uppercase text-slate-400">
                      <tr>
                        <th className="py-2 pr-4">Snapshot File</th>
                        <th className="py-2 pr-4">Size</th>
                        <th className="py-2 pr-4">Integrity / Hash Links</th>
                        <th className="py-2 pr-4">SHA-256 Digest</th>
                        <th className="py-2">Drilled At</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/60">
                      {vaultData.backupDrills.map((d: any) => (
                        <tr key={d.id}>
                          <td className="py-2.5 pr-4 font-mono text-white">{d.backupFilename}</td>
                          <td className="py-2.5 pr-4 font-mono text-slate-300">{d.backupSizeMb} MB</td>
                          <td className="py-2.5 pr-4">
                            <span
                              className={`rounded-full px-2 py-0.5 text-[11px] font-mono ${
                                Number(d.integrityOk) === 1
                                  ? 'bg-emerald-500/15 text-emerald-300'
                                  : 'bg-rose-500/15 text-rose-300'
                              }`}
                            >
                              {Number(d.integrityOk) === 1 ? 'RESTORE PASS' : 'FAILED'} · {d.brokenHashLinks} broken
                            </span>
                          </td>
                          <td className="py-2.5 pr-4 font-mono text-[11px] text-slate-400 max-w-xs truncate">
                            {d.backupSha256}
                          </td>
                          <td className="py-2.5 font-mono text-[11px] text-slate-500">{d.drilledAt}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            {/* Parity Discrepancies */}
            {vaultData.discrepancies.length > 0 && (
              <section className="rounded-2xl border border-slate-800/80 bg-slate-950/70 p-5">
                <h2 className="text-sm font-semibold text-white mb-3">
                  POS ↔ Turso Parity Discrepancy Log ({vaultData.discrepancies.length})
                </h2>
                <div className="space-y-2">
                  {vaultData.discrepancies.map((d: any) => (
                    <div
                      key={d.id}
                      className="rounded-xl border border-slate-800 bg-slate-900/50 p-3 text-xs flex justify-between gap-2"
                    >
                      <div>
                        <span className="font-mono text-amber-300 mr-2">{d.category}</span>
                        <span className="text-white">
                          {d.entityType} ({d.entityId})
                        </span>
                        <div className="text-[11px] font-mono text-slate-400 mt-0.5">
                          Local: {d.localDigest} | Cloud: {d.cloudDigest}
                        </div>
                      </div>
                      <span className="text-[11px] font-mono text-slate-400">{d.status}</span>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>
        )}

        {/* TAB 2: CLIENT RUM & ANOMALY INBOX */}
        {activeTab === 'anomalies' && (
          <div className="space-y-6">
            <section className="rounded-2xl border border-slate-800/80 bg-slate-950/70 p-5">
              <h2 className="text-sm font-semibold text-white mb-4">
                Fingerprint-Deduplicated Anomaly Issues ({errorsData.issues.length})
              </h2>
              <div className="space-y-2.5">
                {errorsData.issues.length === 0 && (
                  <p className="text-xs text-slate-400">No anomalies recorded yet.</p>
                )}
                {errorsData.issues.map((a: any) => (
                  <IssueRow key={a.fingerprint} issue={a} onUpdateStatus={handleUpdateIssueStatus} />
                ))}
              </div>
            </section>

            <section className="rounded-2xl border border-slate-800/80 bg-slate-950/70 p-5">
              <h2 className="text-sm font-semibold text-white mb-4">
                Raw Client RUM Crash & Network Error Stream ({errorsData.recentEvents.length})
              </h2>
              <div className="space-y-2 max-h-[420px] overflow-y-auto">
                {errorsData.recentEvents.map((ev: any) => (
                  <div
                    key={ev.id}
                    className="rounded-xl border border-slate-800 bg-slate-900/50 p-3 text-xs space-y-1"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-[11px] rounded bg-rose-500/15 text-rose-300 px-2 py-0.5">
                          {ev.errorType}
                        </span>
                        <span className="font-semibold text-white">{ev.app}</span>
                        <span className="text-slate-400 font-mono">v{ev.appVersion}</span>
                        <span className="text-sky-300 font-mono">{ev.route}</span>
                      </div>
                      <span className="text-[11px] font-mono text-slate-500">{ev.createdAt}</span>
                    </div>
                    <div className="text-slate-200 font-mono text-[11px] break-all">{ev.message}</div>
                  </div>
                ))}
              </div>
            </section>
          </div>
        )}

        {/* TAB 3: 6 GOOGLE SRE SLOs & 2M SYNTHETIC CANARIES */}
        {activeTab === 'probes' && (
          <div className="space-y-6">
            <section className="rounded-2xl border border-slate-800/80 bg-slate-950/70 p-5">
              <h2 className="text-sm font-semibold text-white mb-4 flex items-center gap-2">
                <Activity className="w-4 h-4 text-emerald-400" />
                6 Google SRE Service Level Objectives & Error-Budget Burn Rate
              </h2>
              <div className="grid md:grid-cols-3 gap-4">
                {slosData.map((s: any) => (
                  <div key={s.name} className="rounded-xl border border-slate-800 bg-slate-900/60 p-4 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-xs text-white">{s.name}</span>
                      <span
                        className={`font-mono text-xs font-bold ${
                          Number(s.currentPct) >= Number(s.targetPct) ? 'text-emerald-300' : 'text-amber-300'
                        }`}
                      >
                        {s.currentPct}%
                      </span>
                    </div>
                    <div className="h-1.5 w-full rounded-full bg-slate-800 overflow-hidden">
                      <div
                        className={`h-full ${
                          Number(s.budgetRemainingPct) > 50
                            ? 'bg-emerald-500'
                            : Number(s.budgetRemainingPct) > 15
                            ? 'bg-amber-500'
                            : 'bg-rose-500'
                        }`}
                        style={{ width: `${Math.max(4, Math.min(100, Number(s.budgetRemainingPct || 0)))}%` }}
                      />
                    </div>
                    <div className="flex justify-between text-[11px] font-mono text-slate-400">
                      <span>Target: {s.targetPct}%</span>
                      <span>Budget: {s.budgetRemainingPct}%</span>
                    </div>
                    <div className="text-[11px] text-slate-500 truncate">{s.subtitle}</div>
                  </div>
                ))}
              </div>
            </section>

            <section className="rounded-2xl border border-slate-800/80 bg-slate-950/70 p-5">
              <div className="flex items-center justify-between mb-4">
                <h2 className="text-sm font-semibold text-white flex items-center gap-2">
                  <Database className="w-4 h-4 text-sky-400" />
                  2-Minute Blackbox Synthetic Probe History (Edge, Turso, PWA, Control DB)
                </h2>
                <button
                  onClick={handleRunProbes}
                  disabled={probing}
                  className="rounded-lg bg-sky-600 hover:bg-sky-500 px-3 py-1.5 text-xs font-medium text-white cursor-pointer"
                >
                  {probing ? 'Running...' : 'Trigger Immediate Probe'}
                </button>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-800 text-[11px] uppercase text-slate-400">
                    <tr>
                      <th className="py-2 pr-4">Target</th>
                      <th className="py-2 pr-4">Store</th>
                      <th className="py-2 pr-4">Status</th>
                      <th className="py-2 pr-4">Latency</th>
                      <th className="py-2 pr-4">URL / Error</th>
                      <th className="py-2">Checked At</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60">
                    {probesData.map((p: any) => (
                      <tr key={p.id}>
                        <td className="py-2.5 pr-4 font-mono font-medium text-white">{p.target}</td>
                        <td className="py-2.5 pr-4 font-mono text-slate-400">{p.storeId}</td>
                        <td className="py-2.5 pr-4">
                          {Number(p.ok) === 1 ? (
                            <span className="rounded-full bg-emerald-500/15 text-emerald-300 px-2 py-0.5 text-[11px] font-mono">
                              OK {p.statusCode}
                            </span>
                          ) : (
                            <span className="rounded-full bg-rose-500/15 text-rose-300 px-2 py-0.5 text-[11px] font-mono">
                              FAIL {p.statusCode ?? ''}
                            </span>
                          )}
                        </td>
                        <td className="py-2.5 pr-4 font-mono text-slate-300">{p.latencyMs} ms</td>
                        <td className="py-2.5 pr-4 font-mono text-[11px] text-slate-400 max-w-xs truncate">
                          {p.error || p.url}
                        </td>
                        <td className="py-2.5 font-mono text-[11px] text-slate-500">{p.checkedAt}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
        )}

        {/* TAB 4: SOC, MFA, QUARANTINE & SECRETS REGISTRY */}
        {activeTab === 'soc' && (
          <div className="space-y-6">
            {/* Founder MFA Vault: WebAuthn Passkeys + TOTP */}
            <div className="grid md:grid-cols-2 gap-6">
              <section className="rounded-2xl border border-slate-800/80 bg-slate-950/70 p-5 space-y-4">
                <h2 className="text-sm font-semibold text-white flex items-center gap-2">
                  <Fingerprint className="w-4 h-4 text-emerald-400" />
                  Hardware WebAuthn Passkeys ({mfaStatus.passkeys.length})
                </h2>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={passkeyLabel}
                    onChange={(e) => setPasskeyLabel(e.target.value)}
                    placeholder="Device label (e.g. Windows Hello)"
                    className="flex-1 rounded-lg border border-slate-800 bg-slate-900 px-3 py-1.5 text-xs text-white focus:border-emerald-500 focus:outline-none"
                  />
                  <button
                    onClick={handleEnrollPasskey}
                    className="rounded-lg bg-emerald-600 hover:bg-emerald-500 px-3 py-1.5 text-xs font-medium text-white cursor-pointer"
                  >
                    + Enroll Passkey
                  </button>
                </div>
                <div className="space-y-2">
                  {mfaStatus.passkeys.length === 0 ? (
                    <p className="text-xs text-slate-400">No passkeys enrolled yet.</p>
                  ) : (
                    mfaStatus.passkeys.map((pk: any) => (
                      <div
                        key={pk.id}
                        className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-900/50 p-3 text-xs"
                      >
                        <div>
                          <div className="font-medium text-white">{pk.label}</div>
                          <div className="text-[11px] font-mono text-slate-400">
                            Uses: {pk.signCount} · Last: {pk.lastUsedAt || 'Never'}
                          </div>
                        </div>
                        <button
                          onClick={() => handleDeletePasskey(pk.id)}
                          className="text-rose-400 hover:text-rose-300 p-1 cursor-pointer"
                          title="Revoke Passkey"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </section>

              <section className="rounded-2xl border border-slate-800/80 bg-slate-950/70 p-5 space-y-4">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-semibold text-white flex items-center gap-2">
                    <ShieldCheck className="w-4 h-4 text-sky-400" />
                    Authenticator TOTP 2FA
                  </h2>
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-[11px] font-mono ${
                      mfaStatus.totpEnabled
                        ? 'bg-emerald-500/15 text-emerald-300'
                        : 'bg-amber-500/15 text-amber-300'
                    }`}
                  >
                    {mfaStatus.totpEnabled ? 'ENFORCED' : 'NOT ENABLED'}
                  </span>
                </div>

                {!totpSetup ? (
                  <div className="flex gap-2">
                    <button
                      onClick={handleSetupTotp}
                      className="rounded-lg border border-sky-500/30 bg-sky-500/10 hover:bg-sky-500/20 px-3 py-1.5 text-xs font-medium text-sky-300 cursor-pointer"
                    >
                      {mfaStatus.totpEnabled ? 'Rotate TOTP Secret' : 'Setup Authenticator App'}
                    </button>
                    {mfaStatus.totpEnabled && (
                      <button
                        onClick={handleDisableTotp}
                        className="rounded-lg border border-rose-500/30 bg-rose-500/10 hover:bg-rose-500/20 px-3 py-1.5 text-xs font-medium text-rose-300 cursor-pointer"
                      >
                        Disable TOTP
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="space-y-3 rounded-xl border border-sky-500/30 bg-slate-900/70 p-3 text-xs">
                    <div className="text-slate-300">
                      Add this key to Google Authenticator / 1Password / Apple Passwords:
                    </div>
                    <code className="block rounded bg-slate-950 p-2 font-mono text-emerald-300 break-all">
                      {totpSetup.secretBase32}
                    </code>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        maxLength={6}
                        value={totpVerifyInput}
                        onChange={(e) => setTotpVerifyInput(e.target.value)}
                        placeholder="6-digit code"
                        className="w-32 rounded-lg border border-slate-800 bg-slate-950 px-3 py-1.5 font-mono text-xs text-white"
                      />
                      <button
                        onClick={handleEnableTotp}
                        className="rounded-lg bg-emerald-600 hover:bg-emerald-500 px-3 py-1.5 text-xs font-medium text-white cursor-pointer"
                      >
                        Verify & Enable
                      </button>
                      <button
                        onClick={() => setTotpSetup(null)}
                        className="text-xs text-slate-400 hover:text-white px-2 cursor-pointer"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </section>
            </div>

            {/* IP Auto-Quarantine Enforcement */}
            <section className="rounded-2xl border border-slate-800/80 bg-slate-950/70 p-5 space-y-4">
              <h2 className="text-sm font-semibold text-white flex items-center gap-2">
                <Ban className="w-4 h-4 text-rose-400" />
                IP Auto-Quarantine & Honeytoken Firewall ({quarantineList.length})
              </h2>
              <form onSubmit={handleBlockIp} className="flex flex-wrap gap-2">
                <input
                  type="text"
                  value={manualBlockIp}
                  onChange={(e) => setManualBlockIp(e.target.value)}
                  placeholder="IP address to block (e.g. 1.2.3.4)"
                  className="rounded-lg border border-slate-800 bg-slate-900 px-3 py-1.5 text-xs font-mono text-white"
                />
                <input
                  type="text"
                  value={manualBlockReason}
                  onChange={(e) => setManualBlockReason(e.target.value)}
                  placeholder="Reason"
                  className="flex-1 min-w-48 rounded-lg border border-slate-800 bg-slate-900 px-3 py-1.5 text-xs text-white"
                />
                <button
                  type="submit"
                  className="rounded-lg bg-rose-600 hover:bg-rose-500 px-3 py-1.5 text-xs font-medium text-white cursor-pointer"
                >
                  Block IP (24h)
                </button>
              </form>
              {quarantineList.length === 0 ? (
                <p className="text-xs text-slate-400">No IPs currently quarantined across Edge or Control Plane.</p>
              ) : (
                <div className="space-y-2">
                  {quarantineList.map((q: any) => (
                    <div
                      key={q.ip}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-500/30 bg-rose-950/15 p-3 text-xs"
                    >
                      <div>
                        <span className="font-mono font-bold text-rose-300 mr-2">{q.ip}</span>
                        <span className="text-slate-200">{q.reason}</span>
                        <div className="text-[11px] font-mono text-slate-400 mt-0.5">
                          {Number(q.autoQuarantined) === 1 ? 'AUTO-BLOCKED' : 'MANUAL SOC BLOCK'} · Expires:{' '}
                          {q.expiresAt || 'Permanent'}
                        </div>
                      </div>
                      <button
                        onClick={() => handleUnbanIp(q.ip)}
                        className="rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 px-3 py-1 text-xs text-slate-200 cursor-pointer"
                      >
                        Unban IP
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* Secret & Certificate Expiry Registry */}
            <section className="rounded-2xl border border-slate-800/80 bg-slate-950/70 p-5">
              <h2 className="text-sm font-semibold text-white mb-4 flex items-center gap-2">
                <Clock className="w-4 h-4 text-sky-400" />
                Secret, Token & APK Keystore Expiry Governance ({secretsList.length})
              </h2>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-800 text-[11px] uppercase text-slate-400">
                    <tr>
                      <th className="py-2 pr-4">Secret / Cert</th>
                      <th className="py-2 pr-4">Provider / Scope</th>
                      <th className="py-2 pr-4">Last Rotated</th>
                      <th className="py-2 pr-4">Expires / Countdown</th>
                      <th className="py-2">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60">
                    {secretsList.map((sec: any) => {
                      const daysLeft = sec.expiresAt
                        ? Math.ceil((Date.parse(sec.expiresAt) - Date.now()) / 86400000)
                        : 999;
                      return (
                        <tr key={sec.id}>
                          <td className="py-2.5 pr-4">
                            <div className="font-mono font-medium text-white">{sec.secretName}</div>
                            <div className="text-[11px] text-slate-400">{sec.notes}</div>
                          </td>
                          <td className="py-2.5 pr-4 text-slate-300">
                            <div>{sec.provider}</div>
                            <div className="text-[11px] font-mono text-slate-500">{sec.storeId}</div>
                          </td>
                          <td className="py-2.5 pr-4 font-mono text-slate-400">{sec.lastRotatedAt}</td>
                          <td className="py-2.5 pr-4 font-mono">
                            <span
                              className={`rounded-full px-2 py-0.5 text-[11px] ${
                                daysLeft <= 14
                                  ? 'bg-rose-500/20 text-rose-300'
                                  : daysLeft <= 45
                                  ? 'bg-amber-500/20 text-amber-300'
                                  : 'bg-emerald-500/15 text-emerald-300'
                              }`}
                            >
                              {sec.expiresAt} ({daysLeft}d)
                            </span>
                          </td>
                          <td className="py-2.5">
                            <button
                              onClick={() => handleMarkSecretRotated(sec.id)}
                              className="rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 px-2.5 py-1 text-[11px] text-slate-200 cursor-pointer"
                            >
                              Mark Rotated
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>

            {/* Write-Only Ingest Keys */}
            <section className="rounded-2xl border border-slate-800/80 bg-slate-950/70 p-5">
              <h2 className="text-sm font-semibold text-white mb-4 flex items-center gap-2">
                <KeyRound className="w-4 h-4 text-amber-400" />
                Write-Only Store Telemetry Ingest Keys
              </h2>
              <div className="space-y-2.5">
                {siemData.ingestKeys.map((k: any) => (
                  <div
                    key={k.id}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-900/50 p-3 text-xs"
                  >
                    <div>
                      <div className="font-mono text-white">
                        {k.storeId} · <span className="text-emerald-300">{k.keyPrefix}••••••••</span>
                      </div>
                      <div className="text-[11px] text-slate-400">
                        Scope: {k.scopes} · Active: {Number(k.isActive) === 1 ? 'YES' : 'REVOKED'} · Last Used:{' '}
                        {k.lastUsedAt || 'Never'}
                      </div>
                    </div>
                    {Number(k.isActive) === 1 && (
                      <button
                        onClick={() => handleRotateIngestKey(k.storeId)}
                        className="rounded-lg border border-amber-500/30 bg-amber-500/10 hover:bg-amber-500/20 px-3 py-1.5 text-xs font-medium text-amber-300 cursor-pointer"
                      >
                        Rotate Key
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </section>

            {/* Security SIEM Timeline */}
            <section className="rounded-2xl border border-slate-800/80 bg-slate-950/70 p-5">
              <h2 className="text-sm font-semibold text-white mb-4 flex items-center gap-2">
                <Terminal className="w-4 h-4 text-rose-400" />
                Unified Cross-Store Security SIEM Stream ({siemData.siemEvents.length})
              </h2>
              <div className="space-y-2 max-h-[360px] overflow-y-auto">
                {siemData.siemEvents.map((ev: any) => (
                  <div
                    key={ev.id}
                    className="rounded-xl border border-slate-800 bg-slate-900/50 p-3 text-xs flex flex-wrap justify-between gap-2"
                  >
                    <div>
                      <span className="font-mono text-[11px] rounded bg-slate-800 text-amber-300 px-2 py-0.5 mr-2">
                        {ev.eventType}
                      </span>
                      <span className="text-white">{ev.summary}</span>
                      <div className="text-[11px] text-slate-400 font-mono mt-1">
                        Store: {ev.storeId} · Actor: {ev.actor} · Severity: {ev.severity} · IP: {ev.sourceIp || '-'}
                      </div>
                    </div>
                    <div className="text-[11px] font-mono text-slate-500">{ev.createdAt}</div>
                  </div>
                ))}
              </div>
            </section>
          </div>
        )}

        {/* WORKSPACE: ANALYTICS CENTER */}
        {/* TAB 2: ZERO-TRUST CUSTOMER & LEDGER INSPECTOR */}
        {activeTab === 'customers' && <CustomerInspectorWorkspace scope={scope} />}

        {activeTab === 'analytics' && <AnalyticsWorkspace data={analyticsData} />}

        {activeTab === 'accountant' && (
          <AccountantDeskWorkspace scope={scope} setStatusBanner={setStatusBanner} />
        )}

        {/* WORKSPACE: MULTI-STORE LIFECYCLE, RELEASES & ED25519 REMOTE CONTROL */}
        {activeTab === 'lifecycle' && (
          <LifecycleWorkspace
            stores={stores}
            commandsData={commandsData}
            releasesData={releasesData}
            digestAlerts={digestAlerts}
            onRefresh={refreshAll}
            setStatusBanner={setStatusBanner}
          />
        )}
      </main>
    </div>
  );
}

function KpiCard({
  label,
  value,
  sub,
  tone
}: {
  label: string;
  value: string | number;
  sub: string;
  tone: 'emerald' | 'sky' | 'rose' | 'amber' | 'slate';
}) {
  const toneClass = {
    emerald: 'border-emerald-500/25 text-emerald-300',
    sky: 'border-sky-500/25 text-sky-300',
    rose: 'border-rose-500/35 text-rose-300',
    amber: 'border-amber-500/30 text-amber-300',
    slate: 'border-slate-800 text-slate-200'
  }[tone];
  return (
    <div className={`rounded-2xl border bg-slate-950/70 p-4 ${toneClass}`}>
      <div className="text-[11px] uppercase tracking-wider text-slate-400">{label}</div>
      <div className="mt-1 text-2xl font-bold font-mono">{value}</div>
      <div className="mt-1 text-[11px] text-slate-500">{sub}</div>
    </div>
  );
}

function SeverityBadge({ level }: { level: string }) {
  const s = (level || 'INFO').toUpperCase();
  const cls =
    s === 'CRITICAL' || s === 'P1'
      ? 'bg-rose-500/20 text-rose-300 border-rose-500/30'
      : s === 'HIGH' || s === 'MEDIUM' || s === 'P2'
      ? 'bg-amber-500/20 text-amber-300 border-amber-500/30'
      : 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30';
  return <span className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-bold ${cls}`}>{s}</span>;
}

function HealthPill({ status }: { status: string }) {
  const s = (status || 'UNKNOWN').toUpperCase();
  if (s === 'HEALTHY') {
    return (
      <span className="rounded-full bg-emerald-500/15 border border-emerald-500/30 px-2.5 py-0.5 text-[11px] font-mono text-emerald-300">
        HEALTHY
      </span>
    );
  }
  if (s === 'DEGRADED') {
    return (
      <span className="rounded-full bg-rose-500/15 border border-rose-500/30 px-2.5 py-0.5 text-[11px] font-mono text-rose-300">
        DEGRADED
      </span>
    );
  }
  return (
    <span className="rounded-full bg-slate-800 px-2.5 py-0.5 text-[11px] font-mono text-slate-300">
      {s}
    </span>
  );
}

function IssueRow({
  issue,
  onUpdateStatus
}: {
  issue: any;
  onUpdateStatus: (fp: string, st: 'ACKED' | 'RESOLVED' | 'OPEN') => void;
}) {
  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3.5 flex flex-wrap items-center justify-between gap-3 text-xs">
      <div className="space-y-1 min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-bold ${
              issue.severity === 'P1'
                ? 'bg-rose-500/20 text-rose-300'
                : 'bg-amber-500/20 text-amber-300'
            }`}
          >
            {issue.severity}
          </span>
          <span className="font-semibold text-white">{issue.title}</span>
          <span className="font-mono text-[11px] text-slate-400">×{issue.occurrenceCount}</span>
          <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
            {issue.status}
          </span>
        </div>
        <div className="font-mono text-[11px] text-slate-400 truncate">{issue.latestMessage}</div>
        <div className="text-[11px] text-slate-500 font-mono">
          {issue.storeId} · {issue.source} · Last seen: {issue.lastSeenAt}
        </div>
      </div>
      <div className="flex items-center gap-1.5">
        {issue.status !== 'ACKED' && (
          <button
            onClick={() => onUpdateStatus(issue.fingerprint, 'ACKED')}
            className="rounded-lg border border-sky-500/30 bg-sky-500/10 hover:bg-sky-500/20 px-2.5 py-1 text-[11px] text-sky-300 cursor-pointer"
          >
            Ack
          </button>
        )}
        {issue.status !== 'RESOLVED' && (
          <button
            onClick={() => onUpdateStatus(issue.fingerprint, 'RESOLVED')}
            className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 hover:bg-emerald-500/20 px-2.5 py-1 text-[11px] text-emerald-300 cursor-pointer"
          >
            Resolve
          </button>
        )}
      </div>
    </div>
  );
}
