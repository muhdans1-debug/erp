import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Camera, RefreshCw, SkipForward, Sparkles, Square, X, CheckCircle2 } from 'lucide-react';

interface PhotoBlitzModalProps {
  base: string;
  authHeaders: () => Record<string, string>;
  onNeedPin: () => void;
  onToast: (msg: string, type?: 'success' | 'error' | 'info') => void;
  onUpdated: () => void;
  onClose: () => void;
}

/**
 * Compresses any photo File/dataUrl into dual lightweight assets:
 * - masterBase64: max 640px JPEG (~30-45 KB) for mobile / Khata PWA
 * - thumbBase64:  80x80 WebP (~3-5 KB) for ultra-fast Sunmi D2 Mini checkout
 */
export const compressDualProductPhoto = (
  input: File | string
): Promise<{ masterBase64: string; thumbBase64: string }> =>
  new Promise((resolve, reject) => {
    const loadImg = (src: string) => {
      const img = new Image();
      img.onload = () => {
        try {
          const maxDim = 640;
          const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
          const w = Math.max(1, Math.round(img.width * scale));
          const h = Math.max(1, Math.round(img.height * scale));
          const masterCanvas = document.createElement('canvas');
          masterCanvas.width = w;
          masterCanvas.height = h;
          const mCtx = masterCanvas.getContext('2d');
          if (!mCtx) throw new Error('Canvas unavailable');
          mCtx.drawImage(img, 0, 0, w, h);
          const masterBase64 = masterCanvas.toDataURL('image/jpeg', 0.78);

          const thumbCanvas = document.createElement('canvas');
          thumbCanvas.width = 80;
          thumbCanvas.height = 80;
          const tCtx = thumbCanvas.getContext('2d');
          if (!tCtx) throw new Error('Thumb canvas unavailable');
          const side = Math.min(img.width, img.height);
          const sx = Math.max(0, Math.round((img.width - side) / 2));
          const sy = Math.max(0, Math.round((img.height - side) / 2));
          tCtx.drawImage(img, sx, sy, side, side, 0, 0, 80, 80);
          let thumbBase64 = thumbCanvas.toDataURL('image/webp', 0.72);
          if (!thumbBase64.startsWith('data:image/webp')) {
            thumbBase64 = thumbCanvas.toDataURL('image/jpeg', 0.72);
          }
          resolve({ masterBase64, thumbBase64 });
        } catch (err) {
          reject(err);
        }
      };
      img.onerror = () => reject(new Error('Image decode failed'));
      img.src = src;
    };

    if (typeof input === 'string') {
      loadImg(input);
    } else {
      const reader = new FileReader();
      reader.onload = () => loadImg(String(reader.result || ''));
      reader.onerror = () => reject(new Error('File read failed'));
      reader.readAsDataURL(input);
    }
  });

export const PhotoBlitzModal: React.FC<PhotoBlitzModalProps> = ({
  base,
  authHeaders,
  onNeedPin,
  onToast,
  onUpdated,
  onClose
}) => {
  const [loading, setLoading] = useState(true);
  const [counts, setCounts] = useState<any>({});
  const [items, setItems] = useState<any[]>([]);
  const [includeUnsplash, setIncludeUnsplash] = useState(false);
  const [skippedIds, setSkippedIds] = useState<Set<string>>(() => new Set());
  const [uploading, setUploading] = useState(false);
  const [snappedCount, setSnappedCount] = useState(0);

  // Auto-fetch batch runner state
  const [autoRunning, setAutoRunning] = useState(false);
  const autoStopRef = useRef(false);
  const [autoStats, setAutoStats] = useState({ checked: 0, filled: 0, missed: 0, remaining: 0 });
  const fileRef = useRef<HTMLInputElement | null>(null);
  const onToastRef = useRef(onToast);
  useEffect(() => { onToastRef.current = onToast; }, [onToast]);

  const loadQueue = useCallback(async () => {
    setLoading(true);
    try {
      const r = await fetch(`${base}/api/products/photo-queue?includeUnsplash=${includeUnsplash ? '1' : '0'}`);
      const d = await r.json();
      if (d?.success) {
        setCounts(d.counts || {});
        setItems(Array.isArray(d.items) ? d.items : []);
      }
    } catch {
      onToastRef.current('Failed to load photo queue', 'error');
    } finally {
      setLoading(false);
    }
  }, [base, includeUnsplash]);

  useEffect(() => {
    void loadQueue();
  }, [loadQueue]);

  useEffect(() => () => { autoStopRef.current = true; }, []);

  const visible = items.filter((x) => !skippedIds.has(String(x.id)));
  const current = visible[0] || null;
  const pct = counts.total > 0 ? Math.round(((counts.withPhoto || 0) / counts.total) * 100) : 0;

  const startAutoFetch = async (retryMissed = false) => {
    autoStopRef.current = false;
    setAutoRunning(true);
    let totalChecked = 0;
    let totalFilled = 0;
    let totalMissed = 0;
    try {
      for (let round = 0; round < 30; round++) {
        if (autoStopRef.current) break;
        const r = await fetch(`${base}/api/products/auto-fetch-photos`, {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({ batchSize: 25, retryMissed: round === 0 && retryMissed })
        });
        if (r.status === 401 || r.status === 403) {
          onNeedPin();
          onToast('Unlock Manager PIN first', 'error');
          break;
        }
        const d = await r.json();
        if (!r.ok || !d?.success) {
          onToast(d?.error || 'Auto-fetch stopped', 'error');
          break;
        }
        totalChecked += Number(d.checked || 0);
        totalFilled += Number(d.filled || 0);
        totalMissed += Number(d.missed || 0);
        const rem = Number(d.remaining || 0);
        setAutoStats({ checked: totalChecked, filled: totalFilled, missed: totalMissed, remaining: rem });
        if (rem <= 0 || Number(d.checked || 0) === 0) break;
      }
      onToast(`Auto-fetched ${totalFilled} product photos!`, totalFilled > 0 ? 'success' : 'info');
      void loadQueue();
      onUpdated();
    } catch {
      onToast('Auto-fetch network error', 'error');
    } finally {
      setAutoRunning(false);
    }
  };

  const handleSnapFile = async (file: File | null) => {
    if (!file || !current) return;
    setUploading(true);
    const target = current;
    try {
      const { masterBase64, thumbBase64 } = await compressDualProductPhoto(file);
      const r = await fetch(`${base}/api/products/upload-dual-photo`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          id: target.id,
          barcode: target.barcode || target.id,
          source: 'PHOTO_BLITZ',
          masterBase64,
          thumbBase64
        })
      });
      if (r.status === 401 || r.status === 403) {
        onNeedPin();
        onToast('Unlock Manager PIN to save photos', 'error');
        return;
      }
      const d = await r.json();
      if (!r.ok || !d?.success) throw new Error(d?.error || 'Upload failed');
      setSnappedCount((n) => n + 1);
      setItems((prev) => prev.filter((x) => String(x.id) !== String(target.id)));
      setCounts((c: any) => ({
        ...c,
        withPhoto: Number(c.withPhoto || 0) + 1,
        missing: Math.max(0, Number(c.missing || 0) - 1)
      }));
      onToast(`Saved photo: ${target.name}`, 'success');
      onUpdated();
    } catch (err: any) {
      onToast(err?.message || 'Failed to save photo', 'error');
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  return (
    <div className="fixed inset-0 z-[85] bg-black/90 flex items-end sm:items-center justify-center p-0 sm:p-4">
      <div className="bg-[#121012] border border-[#2b272a] rounded-t-2xl sm:rounded-2xl w-full max-w-md max-h-[92dvh] flex flex-col">
        {/* HEADER */}
        <div className="px-4 py-3 border-b border-[#2b272a] flex items-center justify-between gap-2 shrink-0">
          <div>
            <div className="text-sm font-black flex items-center gap-1.5 text-sky-200">
              <Camera size={16} /> SKU Photo Studio
            </div>
            <div className="text-[10px] text-[#adb5bd] mt-0.5">
              {counts.withPhoto || 0}/{counts.total || 0} SKUs have photos ({pct}%) · {counts.missing || 0} missing
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <button type="button" onClick={() => void loadQueue()} className="p-1.5 rounded-lg bg-[#1a1719] border border-[#2b272a] cursor-pointer">
              <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            </button>
            <button type="button" onClick={onClose} className="p-1.5 rounded-lg bg-[#1a1719] border border-[#2b272a] cursor-pointer">
              <X size={14} />
            </button>
          </div>
        </div>

        {/* PROGRESS BAR */}
        <div className="h-1.5 bg-[#1a1719] shrink-0">
          <div className="h-full bg-sky-500 transition-all" style={{ width: `${pct}%` }} />
        </div>

        {/* AUTO-FETCH BAR */}
        <div className="px-4 py-3 border-b border-[#221f21] bg-[#0e0c0d] space-y-2 shrink-0">
          <div className="flex flex-wrap gap-1.5 text-[9.5px] font-black">
            <span className="px-2 py-0.5 rounded-full bg-sky-500/20 text-sky-300 border border-sky-500/40">
              EAN/UPC {counts.missingBarcode || 0} ({counts.untriedBarcode || 0} new)
            </span>
            <span className="px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/40">
              Camera Only {counts.missingLocal || 0}
            </span>
            <span className="px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">
              Auto-API {counts.autoFilled || 0}
            </span>
            {counts.unsplash > 0 && (
              <label className="ml-auto flex items-center gap-1 text-[#ced4da] font-bold cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeUnsplash}
                  onChange={(e) => setIncludeUnsplash(e.target.checked)}
                />
                +Unsplash ({counts.unsplash})
              </label>
            )}
          </div>
          <div className="flex gap-2">
            {autoRunning ? (
              <button
                type="button"
                onClick={() => { autoStopRef.current = true; }}
                className="flex-1 py-2 rounded-xl bg-rose-500/25 border border-rose-500/50 text-rose-200 text-xs font-black flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Square size={12} /> Stop ({autoStats.filled} filled · {autoStats.remaining} left)
              </button>
            ) : (
              <button
                type="button"
                disabled={Number(counts.untriedBarcode || 0) === 0}
                onClick={() => void startAutoFetch(false)}
                className="flex-1 py-2 rounded-xl bg-violet-500/25 border border-violet-500/50 text-violet-200 text-xs font-black flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-45"
              >
                <Sparkles size={13} /> Auto-Fetch Free Photos ({counts.untriedBarcode || 0})
              </button>
            )}
          </div>
          {autoStats.checked > 0 && (
            <div className="text-[10px] font-mono text-[#adb5bd] text-center">
              Checked {autoStats.checked} · Saved {autoStats.filled} · Missed {autoStats.missed} · Left {autoStats.remaining}
            </div>
          )}
        </div>

        {/* PHOTO BLITZ CONTINUOUS SHUTTER CARD */}
        <div className="flex-1 overflow-y-auto p-4 flex flex-col justify-between gap-4">
          {loading ? (
            <div className="py-12 text-center text-xs text-[#adb5bd]">Loading top-selling missing-photo queue...</div>
          ) : !current ? (
            <div className="py-10 text-center space-y-2">
              <CheckCircle2 size={32} className="mx-auto text-emerald-400" />
              <div className="text-sm font-black text-emerald-300">All visible SKUs have photos!</div>
              {snappedCount > 0 && <div className="text-xs text-[#adb5bd]">Snapped {snappedCount} this session.</div>}
            </div>
          ) : (
            <>
              <div className="bg-[#161416] border border-[#2b272a] rounded-2xl p-4 space-y-2.5">
                <div className="flex items-center justify-between gap-2 text-[10px] font-black">
                  <span className="text-sky-300 uppercase tracking-wider">Photo Blitz · Top Sellers First</span>
                  <span className="text-[#adb5bd]">
                    {visible.length} left{snappedCount > 0 ? ` · ${snappedCount} done` : ''}
                  </span>
                </div>
                <div className="text-lg font-black leading-snug text-white">{current.name}</div>
                <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-mono">
                  <span className="px-2 py-0.5 rounded bg-[#0b090a] border border-[#2b272a] text-[#ced4da]">
                    {current.barcode || 'No barcode'}
                  </span>
                  {current.category && (
                    <span className="px-2 py-0.5 rounded bg-[#221f21] text-[#ced4da] font-sans font-bold">
                      {current.category}
                    </span>
                  )}
                  {Number(current.rev30d || 0) > 0 && (
                    <span className="px-2 py-0.5 rounded bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 font-sans font-black">
                      30d: BD {Number(current.rev30d).toFixed(3)}
                    </span>
                  )}
                  {current.stockCountStatus === 'UNCOUNTED' && Number(current.stockQuantity || 0) <= 0 ? (
                    <span className="px-2 py-0.5 rounded bg-amber-500/20 border border-amber-500/40 text-amber-300 font-sans font-black">
                      ? Uncounted
                    </span>
                  ) : (
                    <span className="text-[#adb5bd]">Qty {Number(current.stockQuantity || 0)}</span>
                  )}
                </div>
                {current.isUnsplash && current.image_url && (
                  <img src={current.image_url} alt={current.name} className="w-20 h-20 rounded-xl object-cover border border-amber-500/40" />
                )}
              </div>

              <div className="space-y-2">
                <input
                  ref={fileRef}
                  type="file"
                  accept="image/*"
                  capture="environment"
                  className="hidden"
                  onChange={(e) => void handleSnapFile(e.target.files?.[0] || null)}
                />
                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => fileRef.current?.click()}
                  className="w-full py-4 rounded-2xl bg-sky-500 text-[#082f49] text-base font-black flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 active:scale-[0.99] transition"
                >
                  <Camera size={20} /> {uploading ? 'Compressing & Saving...' : 'Snap Photo & Next →'}
                </button>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      setSkippedIds((prev) => {
                        const next = new Set(prev);
                        next.add(String(current.id));
                        return next;
                      })
                    }
                    className="flex-1 py-2.5 rounded-xl bg-[#1a1719] border border-[#2b272a] text-xs font-bold flex items-center justify-center gap-1 cursor-pointer"
                  >
                    <SkipForward size={14} /> Skip
                  </button>
                </div>
                <div className="text-[9.5px] text-center text-[#adb5bd]">
                  Auto-saves 640px JPEG + 80×80 WebP thumb (fast on Sunmi D2 Mini)
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
