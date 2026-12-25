import { useEffect, useRef, useState } from 'react';
import { DEFAULT_EDGE_API_URL, getResilientApiCandidates, filterIsolatedApiCandidates } from '../utils/apiConfig';
import { getManagerPin } from '../utils/authUtils';
import { showToast } from '../utils/printer';
import { playNfcChime } from '../utils/sound';

interface BindCandidate {
  id: string;
  name: string;
  phone?: string;
  balance?: number;
}

interface PendingBindRequest {
  id: string;
  shortCode: string;
  customerId: string;
  customerName?: string;
  phone?: string;
  maskedPhone?: string;
  deviceLabel?: string;
  requestedMode?: string;
  balance?: number;
  messName?: string | null;
  activeDeviceCount?: number;
  maxDevices?: number;
  willReplaceOldest?: boolean;
  nfcStatus?: string;
  matchedAccountCount?: number;
  candidates?: BindCandidate[];
  expiresAt?: string;
  createdAt?: string;
}

export default function CounterBindApprovalBanner({ apiBase }: { apiBase?: string }) {
  const [requests, setRequests] = useState<PendingBindRequest[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [selectedOverrideMap, setSelectedOverrideMap] = useState<Record<string, string>>({});
  const seenIdsRef = useRef<Set<string>>(new Set());
  const lastSignatureRef = useRef<string>('');

  const buildCandidates = () => {
    // Local-first ordering: query LAN Master (<2ms) before hitting Cloudflare Edge over WAN.
    return filterIsolatedApiCandidates([apiBase, ...getResilientApiCandidates(), DEFAULT_EDGE_API_URL]);
  };

  useEffect(() => {
    let active = true;

    const applyRequests = (list: PendingBindRequest[]) => {
      let hasNew = false;
      for (const reqItem of list) {
        if (reqItem?.id && !seenIdsRef.current.has(reqItem.id)) {
          seenIdsRef.current.add(reqItem.id);
          hasNew = true;
        }
      }
      if (hasNew) {
        try { playNfcChime(true); } catch { }
      }
      const sig = list.map((r) => `${r.id}:${r.activeDeviceCount ?? 0}`).join('|');
      if (sig !== lastSignatureRef.current) {
        lastSignatureRef.current = sig;
        setRequests(list);
      }
    };

    const pollPendingBinds = async (allowEdgeFallback = false) => {
      if (!active || (typeof document !== 'undefined' && document.hidden)) return;
      const pin = getManagerPin();
      const headers: Record<string, string> = { 'x-pos-client': 'store-pos' };
      if (pin) headers['x-manager-pin'] = pin;

      let mergedRequests: PendingBindRequest[] | null = null;
      const candidates = buildCandidates();
      for (const base of candidates) {
        const isEdge = base.includes('.workers.dev') || base === DEFAULT_EDGE_API_URL;
        if (isEdge && mergedRequests !== null && !allowEdgeFallback) break;
        try {
          const res = await fetch(`${base}/api/khata/bind-requests/pending?t=${Date.now()}`, {
            headers,
            signal: AbortSignal.timeout(3000)
          });
          if (res.ok) {
            const data = await res.json().catch(() => ({}));
            if (Array.isArray(data?.requests)) {
              mergedRequests = data.requests;
              break; // Local Master succeeded (<2ms) — don't hammer secondary/WAN endpoints
            }
          }
        } catch { }
      }
      if (active && mergedRequests !== null) {
        applyRequests(mergedRequests);
      }
    };

    pollPendingBinds();
    // Thin Counter Mode: WebSocket BIND_REQUESTS_SYNC delivers instant real-time pushes;
    // only run the 12s HTTP safety poll when WS is NOT open (drops 300 req/hr -> 0!).
    const timer = setInterval(() => {
      const ws = (typeof window !== 'undefined' ? (window as any).__posWebSocket : null) as WebSocket | null;
      if (ws && ws.readyState === WebSocket.OPEN) return;
      void pollPendingBinds(false);
    }, 12000);
    const onExternalUpdate = () => { void pollPendingBinds(true); };
    const onWsBindSync = (e: Event) => {
      const list = (e as CustomEvent)?.detail?.requests;
      if (!active || !Array.isArray(list)) return;
      applyRequests(list);
    };
    window.addEventListener('khata:bind-updated', onExternalUpdate);
    window.addEventListener('bind-requests-sync', onWsBindSync);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener('khata:bind-updated', onExternalUpdate);
      window.removeEventListener('bind-requests-sync', onWsBindSync);
    };
  }, [apiBase]);

  const handleDecision = async (reqItem: PendingBindRequest, action: 'approve' | 'deny') => {
    if (busyId) return;
    setBusyId(reqItem.id);
    const pin = getManagerPin();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'x-pos-client': 'store-pos'
    };
    if (pin) headers['x-manager-pin'] = pin;

    const overrideCustomerId = selectedOverrideMap[reqItem.id] || '';
    const chosenName = (reqItem.candidates || []).find((c) => c.id === overrideCustomerId)?.name || reqItem.customerName || 'Customer';

    setRequests((prev) => prev.filter((r) => r.id !== reqItem.id));

    let anySuccess = false;
    const bodyStr = action === 'approve' && overrideCustomerId
      ? JSON.stringify({ overrideCustomerId })
      : '{}';

    await Promise.allSettled(
      buildCandidates().map(async (base) => {
        try {
          const res = await fetch(`${base}/api/khata/bind-requests/${encodeURIComponent(reqItem.id)}/${action}`, {
            method: 'POST',
            headers,
            body: bodyStr,
            signal: AbortSignal.timeout(4000)
          });
          if (res.ok) anySuccess = true;
        } catch { }
      })
    );

    if (anySuccess) {
      showToast(
        action === 'approve'
          ? `✅ Approved APK login (#${reqItem.shortCode}) for ${chosenName}${reqItem.willReplaceOldest ? ' (oldest phone replaced)' : ''}`
          : `🛡️ Denied phone pairing for ${chosenName}`,
        action === 'approve' ? 'success' : 'info'
      );
      window.dispatchEvent(new CustomEvent('khata:bind-updated', { detail: { customerId: overrideCustomerId || reqItem.customerId, action } }));
    }
    setBusyId(null);
  };

  if (requests.length === 0) return null;

  return (
    <div className="fixed bottom-24 right-4 z-[999998] flex flex-col gap-2 max-w-sm w-[calc(100vw-2rem)]">
      {requests.slice(0, 3).map((reqItem) => {
        const candidates = Array.isArray(reqItem.candidates) ? reqItem.candidates : [];
        const activeDevCount = Number(reqItem.activeDeviceCount || 0);
        const maxDev = Number(reqItem.maxDevices || 3);
        const selectedCustId = selectedOverrideMap[reqItem.id] || reqItem.customerId;
        return (
        <div
          key={reqItem.id}
          className="bg-slate-900 border-2 border-emerald-400 text-white px-4 py-3.5 rounded-2xl shadow-[0_12px_35px_rgba(16,185,129,0.4)] flex flex-col gap-2.5 animate-in slide-in-from-right duration-200"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-start gap-2 min-w-0">
              <span className="px-2.5 py-1 rounded-lg bg-emerald-500/20 text-emerald-300 font-mono text-sm font-black border border-emerald-500/40 shrink-0">
                #{reqItem.shortCode}
              </span>
              <div className="min-w-0">
                <div className="text-xs font-black text-white truncate">
                  📱 {reqItem.customerName || 'Customer'} • APK Login
                </div>
                <div className="text-[11px] font-mono text-slate-400 truncate">
                  {reqItem.maskedPhone || reqItem.phone || 'Counter request'} • {reqItem.deviceLabel || 'Mobile'}
                </div>
                <div className="flex flex-wrap items-center gap-1.5 mt-1">
                  {typeof reqItem.balance === 'number' && (
                    <span className="px-1.5 py-0.5 rounded bg-slate-800 border border-slate-700 text-[10px] font-mono font-bold text-amber-300">
                      Bal: BD {Number(reqItem.balance).toFixed(3)}
                    </span>
                  )}
                  {reqItem.messName && (
                    <span className="px-1.5 py-0.5 rounded bg-blue-500/15 border border-blue-500/30 text-[10px] font-bold text-blue-300 truncate max-w-[130px]">
                      {reqItem.messName}
                    </span>
                  )}
                  <span className={`px-1.5 py-0.5 rounded border text-[10px] font-mono font-bold ${
                    reqItem.willReplaceOldest
                      ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                      : 'bg-slate-800 border-slate-700 text-slate-300'
                  }`}>
                    {activeDevCount}/{maxDev} phones{reqItem.willReplaceOldest ? ' (replaces oldest)' : ''}
                  </span>
                </div>
              </div>
            </div>
          </div>
          {candidates.length > 1 && (
            <div className="bg-amber-500/10 border border-amber-500/30 rounded-xl p-2 space-y-1">
              <div className="text-[10px] font-bold text-amber-300">
                ⚠️ {candidates.length} accounts matched — verify customer:
              </div>
              <select
                value={selectedCustId}
                onChange={(e) => setSelectedOverrideMap((prev) => ({ ...prev, [reqItem.id]: e.target.value }))}
                className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2 py-1 text-[11px] text-white font-semibold"
              >
                {candidates.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} ({c.phone || c.id}) — BD {Number(c.balance || 0).toFixed(3)}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled={busyId === reqItem.id}
              onClick={() => handleDecision(reqItem, 'approve')}
              className="py-2 px-3 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-black rounded-xl text-xs cursor-pointer transition active:scale-95 disabled:opacity-50"
            >
              ✅ Approve Phone
            </button>
            <button
              type="button"
              disabled={busyId === reqItem.id}
              onClick={() => handleDecision(reqItem, 'deny')}
              className="py-2 px-3 bg-rose-600/80 hover:bg-rose-500 text-white font-bold rounded-xl text-xs cursor-pointer transition active:scale-95 disabled:opacity-50"
            >
              ✕ Deny
            </button>
          </div>
        </div>
        );
      })}
    </div>
  );
}
