import { useEffect, useRef, useState } from 'react';
import { DEFAULT_EDGE_API_URL, getResilientApiCandidates } from '../utils/apiConfig';
import { getManagerPin } from '../utils/authUtils';
import { showToast } from '../utils/printer';
import { playNfcChime } from '../utils/sound';

interface PendingBindRequest {
  id: string;
  shortCode: string;
  customerId: string;
  customerName?: string;
  phone?: string;
  deviceLabel?: string;
  expiresAt?: string;
  createdAt?: string;
}

export default function CounterBindApprovalBanner({ apiBase }: { apiBase?: string }) {
  const [requests, setRequests] = useState<PendingBindRequest[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const seenIdsRef = useRef<Set<string>>(new Set());

  const buildCandidates = () => {
    const list = [DEFAULT_EDGE_API_URL, apiBase, ...getResilientApiCandidates()];
    return list.filter((v, i, a): v is string => Boolean(v) && a.indexOf(v) === i);
  };

  useEffect(() => {
    let active = true;

    const pollPendingBinds = async () => {
      if (!active || (typeof document !== 'undefined' && document.hidden)) return;
      const pin = getManagerPin();
      const headers: Record<string, string> = { 'x-pos-client': 'store-pos' };
      if (pin) headers['x-manager-pin'] = pin;

      for (const base of buildCandidates()) {
        try {
          const res = await fetch(`${base}/api/khata/bind-requests/pending?t=${Date.now()}`, {
            headers,
            signal: AbortSignal.timeout(3000)
          });
          if (res.ok) {
            const data = await res.json().catch(() => ({}));
            if (active && Array.isArray(data?.requests)) {
              let hasNew = false;
              for (const reqItem of data.requests) {
                if (reqItem?.id && !seenIdsRef.current.has(reqItem.id)) {
                  seenIdsRef.current.add(reqItem.id);
                  hasNew = true;
                }
              }
              if (hasNew) {
                try { playNfcChime(true); } catch { }
              }
              setRequests(data.requests);
            }
            break;
          }
        } catch { }
      }
    };

    pollPendingBinds();
    const timer = setInterval(pollPendingBinds, 4000);
    const onExternalUpdate = () => pollPendingBinds();
    window.addEventListener('khata:bind-updated', onExternalUpdate);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener('khata:bind-updated', onExternalUpdate);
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

    setRequests((prev) => prev.filter((r) => r.id !== reqItem.id));

    for (const base of buildCandidates()) {
      try {
        const res = await fetch(`${base}/api/khata/bind-requests/${encodeURIComponent(reqItem.id)}/${action}`, {
          method: 'POST',
          headers,
          signal: AbortSignal.timeout(4000)
        });
        if (res.ok) {
          showToast(
            action === 'approve'
              ? `✅ Approved phone pairing (#${reqItem.shortCode}) for ${reqItem.customerName || 'Customer'}`
              : `🛡️ Denied phone pairing for ${reqItem.customerName || 'Customer'}`,
            action === 'approve' ? 'success' : 'info'
          );
          window.dispatchEvent(new CustomEvent('khata:bind-updated', { detail: { customerId: reqItem.customerId, action } }));
          break;
        }
      } catch { }
    }
    setBusyId(null);
  };

  if (requests.length === 0) return null;

  return (
    <div className="fixed bottom-24 right-4 z-[999998] flex flex-col gap-2 max-w-sm w-[calc(100vw-2rem)]">
      {requests.slice(0, 3).map((reqItem) => (
        <div
          key={reqItem.id}
          className="bg-slate-900 border-2 border-emerald-400 text-white px-4 py-3.5 rounded-2xl shadow-[0_12px_35px_rgba(16,185,129,0.4)] flex flex-col gap-2.5 animate-in slide-in-from-right duration-200"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="px-2 py-0.5 rounded-lg bg-emerald-500/20 text-emerald-300 font-mono text-xs font-black border border-emerald-500/30 shrink-0">
                #{reqItem.shortCode}
              </span>
              <div className="min-w-0">
                <div className="text-xs font-black text-white truncate">
                  📱 {reqItem.customerName || 'Customer'} at counter
                </div>
                <div className="text-[11px] font-mono text-slate-400 truncate">
                  {reqItem.phone || 'Counter pairing request'} • {reqItem.deviceLabel || 'Mobile'}
                </div>
              </div>
            </div>
          </div>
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
      ))}
    </div>
  );
}
