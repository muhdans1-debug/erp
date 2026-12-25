import { useEffect, useState } from 'react';
import { Crosshair, X } from 'lucide-react';
import { getApiBaseUrl, isLocalPosBackendOrigin } from '../utils/apiConfig';

interface CoachOverlayState {
  xPct: number;
  yPct: number;
  label: string;
  fromFounder?: string;
  expiresAt: number;
}

/**
 * Cashier-Side Remote Coach Laser Pointer Overlay (Phase 5.4)
 * Shows non-invasive glowing target callouts sent from Control Plane during live cashier support.
 */
export default function CoachLaserOverlay() {
  const [overlay, setOverlay] = useState<CoachOverlayState | null>(null);

  useEffect(() => {
    const onWsCoach = (e: any) => {
      const d = e?.detail || {};
      if (typeof d.xPct !== 'number' || typeof d.yPct !== 'number') return;
      const ttlMs = Math.min(45000, Math.max(3000, Number(d.ttlMs || 15000)));
      setOverlay({
        xPct: Math.min(95, Math.max(5, d.xPct)),
        yPct: Math.min(95, Math.max(5, d.yPct)),
        label: String(d.label || 'Tap here'),
        fromFounder: d.fromFounder,
        expiresAt: Date.now() + ttlMs
      });
    };

    window.addEventListener('askar-mdm-coach-overlay', onWsCoach);

    // Poll local Windows POS backend every 3s if running against a LAN/local server
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    if (isLocalPosBackendOrigin()) {
      const base = getApiBaseUrl().replace(/\/$/, '');
      pollTimer = setInterval(async () => {
        try {
          const res = await fetch(`${base}/api/mdm/coach-overlay`, { signal: AbortSignal.timeout(1500) });
          const data = await res.json().catch(() => null);
          if (data?.overlay && typeof data.overlay.xPct === 'number') {
            setOverlay({
              xPct: Math.min(95, Math.max(5, data.overlay.xPct)),
              yPct: Math.min(95, Math.max(5, data.overlay.yPct)),
              label: String(data.overlay.label || 'Tap here'),
              fromFounder: data.overlay.fromFounder,
              expiresAt: Number(data.overlay.expiresAt || Date.now() + 12000)
            });
          }
        } catch {}
      }, 3000);
    }

    const expireTimer = setInterval(() => {
      setOverlay((prev) => {
        if (!prev) return prev;
        return prev.expiresAt <= Date.now() ? null : prev;
      });
    }, 2000);

    return () => {
      window.removeEventListener('askar-mdm-coach-overlay', onWsCoach);
      if (pollTimer) clearInterval(pollTimer);
      clearInterval(expireTimer);
    };
  }, []);

  if (!overlay) return null;

  return (
    <div className="fixed inset-0 pointer-events-none z-[9999999]">
      <div
        style={{ left: `${overlay.xPct}%`, top: `${overlay.yPct}%` }}
        className="absolute -translate-x-1/2 -translate-y-1/2 flex flex-col items-center gap-2 pointer-events-auto"
      >
        <div className="relative flex items-center justify-center">
          <span className="w-16 h-16 rounded-full bg-emerald-400/25 border-2 border-emerald-400 animate-ping absolute" />
          <div className="w-12 h-12 rounded-full bg-emerald-500/30 border-2 border-emerald-300 shadow-2xl flex items-center justify-center">
            <Crosshair className="w-6 h-6 text-emerald-200" />
          </div>
        </div>
        <div className="flex items-center gap-2 rounded-xl bg-slate-950/95 border border-emerald-400/70 px-3 py-1.5 shadow-2xl text-xs font-bold text-emerald-200 whitespace-nowrap">
          <span>{overlay.label}</span>
          <button
            type="button"
            onClick={() => setOverlay(null)}
            className="text-slate-400 hover:text-white cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
}
