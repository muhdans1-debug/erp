import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import {
  ScanBarcode,
  PackagePlus,
  ClipboardCheck,
  Activity,
  Camera,
  CameraOff,
  Search,
  Lock,
  Unlock,
  Sparkles,
  CheckCircle2,
  AlertTriangle,
  Link2,
  RefreshCw,
  X,
  Plus,
  Minus,
  ChevronRight,
  Upload,
  Smartphone,
  ShieldCheck,
  Globe,
  Boxes,
  Receipt
} from 'lucide-react';
import { Html5Qrcode, Html5QrcodeSupportedFormats } from 'html5-qrcode';
import { getManagerPin, setManagerSessionPin, clearManagerSessionPin } from '../utils/authUtils';
import { MobileGrnWorkbenchSheet } from '../components/MobileGrnWorkbenchSheet';
import { OwnerPriceDesk } from '../components/OwnerPriceDesk';
import { PhotoBlitzModal, compressDualProductPhoto } from '../components/PhotoBlitzModal';
import {
  startAdaptiveVideoScanner,
  tryNativeMlkitScan,
  isNativeCapacitor,
  type ActiveScannerHandle
} from '../utils/adaptiveBarcodeScanner';

interface MobileStockAppProps {
  apiBase?: string;
}

type TabKey = 'scan' | 'catalog' | 'stockin' | 'audit' | 'pulse';
type CatalogFilterKey = 'all' | 'newest' | 'lowStock' | 'noCost' | 'noPhoto' | 'noSupplier' | 'lowMargin';
type CatalogSortKey = 'newest' | 'name' | 'stockAsc' | 'priceDesc';

const CATEGORIES = ['Dry Grocery', 'Dairy', 'Bakery', 'Beverages', 'Chilled', 'Produce'];
const r3 = (n: number) => Number((Number(n) || 0).toFixed(3));
const bd = (n: number) => `BD ${r3(n).toFixed(3)}`;

function playBeep(freq = 1040, durationMs = 70) {
  try {
    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    gain.gain.value = 0.08;
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + durationMs / 1000);
    setTimeout(() => ctx.close().catch(() => {}), durationMs + 50);
  } catch {}
}

function vibrate(ms = 55) {
  try {
    navigator.vibrate?.(ms);
  } catch {}
}

function fileToCompressedDataUrl(file: File, maxDim = 1280, quality = 0.82): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Failed to read image'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => resolve(String(reader.result || ''));
      img.onload = () => {
        const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        const ctx = canvas.getContext('2d');
        if (!ctx) return resolve(String(reader.result || ''));
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.src = String(reader.result || '');
    };
    reader.readAsDataURL(file);
  });
}

export const MobileStockApp: React.FC<MobileStockAppProps> = ({ apiBase = '' }) => {
  const base = useMemo(() => {
    const raw = String(apiBase || '').trim().replace(/\/$/, '');
    if (raw) return raw;
    if (typeof window !== 'undefined') return window.location.origin.replace(/\/$/, '');
    return '';
  }, [apiBase]);

  const isSecure = typeof window !== 'undefined' ? window.isSecureContext : true;

  // Navigation & Toast
  const [tab, setTab] = useState<TabKey>('scan');
  const [toast, setToast] = useState<{ msg: string; type: 'success' | 'error' | 'info' } | null>(null);
  const toastTimer = useRef<any>(null);
  const showToast = useCallback((msg: string, type: 'success' | 'error' | 'info' = 'info') => {
    setToast({ msg, type });
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 3200);
  }, []);

  // Manager PIN session
  const [managerPin, setManagerPinState] = useState<string>(() => getManagerPin());
  const [showPinModal, setShowPinModal] = useState(false);
  const [pinInput, setPinInput] = useState('');
  const [pinBusy, setPinBusy] = useState(false);
  const [pinError, setPinError] = useState('');
  const [managerName, setManagerName] = useState<string>('');

  const authHeaders = useCallback((): Record<string, string> => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const pin = managerPin || getManagerPin();
    if (pin) headers['x-manager-pin'] = pin;
    return headers;
  }, [managerPin]);

  const handleUnlockPin = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const clean = pinInput.trim();
    if (clean.length < 3) {
      setPinError('Enter your Manager PIN');
      return;
    }
    setPinBusy(true);
    setPinError('');
    try {
      const r = await fetch(`${base}/api/employees/verify-pin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: clean })
      });
      const d = await r.json();
      const role = String(d?.employee?.role || d?.role || '').toUpperCase();
      if (!r.ok || !d?.success) {
        setPinError(d?.error || 'Invalid PIN');
        return;
      }
      if (role && !['MANAGER', 'ADMIN', 'OWNER'].includes(role)) {
        setPinError('Manager / Owner PIN required');
        return;
      }
      try {
        localStorage.setItem('askar_role', 'MANAGER');
      } catch {}
      setManagerSessionPin(clean);
      setManagerPinState(clean);
      setManagerName(String(d?.employee?.name || d?.name || 'Manager'));
      setShowPinModal(false);
      setPinInput('');
      vibrate(40);
      showToast('Manager PIN unlocked for this session', 'success');
    } catch {
      setPinError('Server unreachable');
    } finally {
      setPinBusy(false);
    }
  };

  const handleLockPin = () => {
    clearManagerSessionPin();
    setManagerPinState('');
    setManagerName('');
    showToast('Session locked (read-only mode)', 'info');
  };

  // Dynamic PWA manifest + title for standalone phone install
  useEffect(() => {
    document.title = 'Askar Stock';
    const manifestLink = document.querySelector('link[rel="manifest"]');
    const prevManifest = manifestLink?.getAttribute('href') || '/manifest.json';
    manifestLink?.setAttribute('href', '/stock-manifest.json');
    const themeMeta = document.querySelector('meta[name="theme-color"]');
    const prevTheme = themeMeta?.getAttribute('content') || '#2563eb';
    themeMeta?.setAttribute('content', '#10b981');
    return () => {
      manifestLink?.setAttribute('href', prevManifest);
      themeMeta?.setAttribute('content', prevTheme);
    };
  }, []);

  // Online check
  const [online, setOnline] = useState(typeof navigator !== 'undefined' ? navigator.onLine : true);
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  }, []);

  // ── SCANNER STATE ───────────────────────────────────────────────────────────
  const scannerRef = useRef<Html5Qrcode | null>(null);
  const adaptiveHandleRef = useRef<ActiveScannerHandle | null>(null);
  const nativeVideoRef = useRef<HTMLVideoElement | null>(null);
  const lastScanRef = useRef<{ code: string; at: number }>({ code: '', at: 0 });
  const [cameraActive, setCameraActive] = useState(false);
  const [nativeMode, setNativeMode] = useState(false);
  const [scannerBadge, setScannerBadge] = useState('⚡ TURBO');
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [zoomLevel, setZoomLevel] = useState(1);
  const [cameraError, setCameraError] = useState('');
  const [manualCode, setManualCode] = useState('');
  const [searchResults, setSearchResults] = useState<any[]>([]);
  const [lookupBusy, setLookupBusy] = useState(false);

  // Suppliers list for assigning/changing product supplier
  const [distributors, setDistributors] = useState<Array<{ id: string; name: string }>>([]);
  useEffect(() => {
    let active = true;
    fetch(`${base}/api/distributors`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!active) return;
        const list = Array.isArray(d?.distributors) ? d.distributors : Array.isArray(d) ? d : [];
        setDistributors(list.map((x: any) => ({ id: String(x.id), name: String(x.name || x.id) })));
      })
      .catch(() => {});
    return () => { active = false; };
  }, [base]);

  const supplierNameById = useMemo(() => {
    const m = new Map<string, string>();
    for (const d of distributors) m.set(d.id, d.name);
    return m;
  }, [distributors]);

  // Inspected existing product state
  const [inspected, setInspected] = useState<{ product: any; barcodeMeta?: any; multiplier?: number } | null>(null);
  const [editMode, setEditMode] = useState(false);
  const [editName, setEditName] = useState('');
  const [editCategory, setEditCategory] = useState('Dry Grocery');
  const [editDistributorId, setEditDistributorId] = useState('');
  const [editCost, setEditCost] = useState('');
  const [editPrice, setEditPrice] = useState('');
  const [editStock, setEditStock] = useState('');
  const [editVat, setEditVat] = useState('0');
  const [savingEdit, setSavingEdit] = useState(false);

  // Bind extra alias directly to inspected product
  const [showAddAlias, setShowAddAlias] = useState(false);
  const [newAliasCode, setNewAliasCode] = useState('');
  const [newAliasMult, setNewAliasMult] = useState('12');

  // Unknown barcode auto-fill state
  const [unknown, setUnknown] = useState<{ code: string; meta: any } | null>(null);
  const [unkTab, setUnkTab] = useState<'CREATE' | 'ALIAS'>('CREATE');
  const [unkLookup, setUnkLookup] = useState<'LOADING' | 'FOUND' | 'MISS'>('LOADING');
  const [unkImg, setUnkImg] = useState<string | null>(null);
  const [unkName, setUnkName] = useState('');
  const [unkCategory, setUnkCategory] = useState('Dry Grocery');
  const [unkDistributorId, setUnkDistributorId] = useState('');
  const [selectedBillLine, setSelectedBillLine] = useState<any | null>(null);
  const [unkBillQuery, setUnkBillQuery] = useState('');
  const [unkBillScope, setUnkBillScope] = useState<'BILL' | 'CATALOG'>('BILL');
  const [unkPackDiv, setUnkPackDiv] = useState<number>(1);
  const [unkBillRawCost, setUnkBillRawCost] = useState<number>(0);
  const [unkBillRawQty, setUnkBillRawQty] = useState<number>(0);
  const [billBlitz, setBillBlitz] = useState<boolean>(false);
  const [showPriceDesk, setShowPriceDesk] = useState<boolean>(false);
  const [showPhotoBlitz, setShowPhotoBlitz] = useState<boolean>(false);
  const [captureMode, setCaptureMode] = useState<boolean>(false);
  const [unkShelfZone, setUnkShelfZone] = useState<string>('');
  const [unkPriceHint, setUnkPriceHint] = useState<string>('');
  const [unkCost, setUnkCost] = useState('');
  const [unkPrice, setUnkPrice] = useState('');
  const [unkVat, setUnkVat] = useState('0');
  const [unkStock, setUnkStock] = useState('0');
  const [unkAiBusy, setUnkAiBusy] = useState(false);
  const [unkSaving, setUnkSaving] = useState(false);
  const [unkAliasSearch, setUnkAliasSearch] = useState('');
  const [unkAliasResults, setUnkAliasResults] = useState<any[]>([]);
  const [unkAliasTargetId, setUnkAliasTargetId] = useState('');
  const [unkAliasMult, setUnkAliasMult] = useState('12');
  const packPhotoRef = useRef<HTMLInputElement | null>(null);

  // Recent scan history (session)
  const [recentScans, setRecentScans] = useState<Array<{ code: string; name: string; found: boolean; at: number }>>([]);

  const stopCamera = useCallback(async () => {
    if (adaptiveHandleRef.current) {
      adaptiveHandleRef.current.stop();
      adaptiveHandleRef.current = null;
    }
    const inst = scannerRef.current;
    if (inst) {
      try {
        if (inst.isScanning) {
          await inst.stop();
        }
        inst.clear();
      } catch {}
      scannerRef.current = null;
    }
    setNativeMode(false);
    setTorchOn(false);
    setTorchSupported(false);
    setZoomLevel(1);
    setCameraActive(false);
  }, []);

  const toggleTorch = useCallback(async () => {
    const handle = adaptiveHandleRef.current;
    if (!handle) return;
    const next = await handle.setTorch(!torchOn);
    setTorchOn(next);
  }, [torchOn]);

  const toggleZoom = useCallback(async () => {
    const handle = adaptiveHandleRef.current;
    const target = zoomLevel < 1.5 ? 2 : 1;
    if (handle) {
      const applied = await handle.setZoom(target);
      setZoomLevel(applied);
    } else {
      setZoomLevel(target);
    }
  }, [zoomLevel]);

  const populateEditFields = useCallback((p: any) => {
    setEditName(String(p?.name || ''));
    setEditCategory(String(p?.category || 'Dry Grocery'));
    setEditDistributorId(String(p?.distributorId || ''));
    setEditCost(String(Number(p?.purchasePrice ?? p?.unitCost ?? 0) || ''));
    setEditPrice(String(Number(p?.sellingPrice ?? p?.price ?? 0) || ''));
    setEditStock(String(Number(p?.stockQuantity ?? 0)));
    setEditVat(String(Number(p?.vatRate ?? 0)));
  }, []);

  const lookupBarcode = useCallback(async (rawCode: string, fromCamera = false) => {
    const code = String(rawCode || '').trim();
    if (!code) return;
    if (fromCamera) {
      const now = Date.now();
      if (lastScanRef.current.code === code && now - lastScanRef.current.at < 2000) return;
      lastScanRef.current = { code, at: now };
    }
    setLookupBusy(true);
    setSearchResults([]);
    setShowAddAlias(false);
    setEditMode(false);
    try {
      const r = await fetch(`${base}/api/stock-in/barcode/${encodeURIComponent(code)}`);
      const d = await r.json();
      if (d?.success && d.product) {
        playBeep(1120, 65);
        vibrate(50);
        setUnknown(null);
        setInspected({ product: d.product, barcodeMeta: d.barcodeMeta, multiplier: d.multiplier });
        populateEditFields(d.product);
        setRecentScans((prev) => [
          { code, name: String(d.product.name || code), found: true, at: Date.now() },
          ...prev.filter((x) => x.code !== code)
        ].slice(0, 8));
        if (fromCamera) void stopCamera();
      } else {
        playBeep(440, 140);
        vibrate(120);
        const meta = d?.barcodeMeta || null;
        setInspected(null);
        setUnknown({ code, meta });
        setUnkTab('CREATE');
        setUnkLookup('LOADING');
        setUnkImg(null);
        setUnkName('');
        setSelectedBillLine(null);
        setUnkBillQuery('');
        setUnkBillScope('BILL');
        setUnkPackDiv(1);
        setUnkBillRawCost(0);
        setUnkBillRawQty(0);
        setUnkCategory('Dry Grocery');
        setUnkDistributorId('');
        setUnkCost('');
        setUnkPrice('');
        setUnkVat('0');
        setUnkStock('0');
        setUnkAliasSearch('');
        setUnkAliasResults([]);
        setUnkAliasTargetId('');
        setUnkAliasMult(String(meta?.cartonCount || 12));
        setRecentScans((prev) => [
          { code, name: 'Unknown Barcode', found: false, at: Date.now() },
          ...prev.filter((x) => x.code !== code)
        ].slice(0, 8));
        if (fromCamera) void stopCamera();

        // Auto-enrich from OpenFoodFacts
        const eanKey = meta?.ean13 || (/^\d{8,14}$/.test(code) ? code : '');
        if (eanKey) {
          fetch(`${base}/api/stock-in/barcode-enrich/${encodeURIComponent(eanKey)}`)
            .then((res) => (res.ok ? res.json() : null))
            .then((info) => {
              if (info?.barcodeMeta) setUnknown((prev) => (prev ? { ...prev, meta: info.barcodeMeta } : prev));
              if (info?.found && info.name) {
                setUnkName((prev) => prev || String(info.name));
                if (info.category && CATEGORIES.includes(info.category)) setUnkCategory(info.category);
                if (info.imageUrl) setUnkImg(String(info.imageUrl));
                setUnkLookup('FOUND');
                showToast(`Auto-filled "${info.name}"`, 'success');
              } else {
                setUnkLookup('MISS');
              }
            })
            .catch(() => setUnkLookup('MISS'));
        } else {
          setUnkLookup('MISS');
        }
      }
    } catch {
      showToast('Lookup failed — check connection', 'error');
    } finally {
      setLookupBusy(false);
    }
  }, [base, populateEditFields, showToast, stopCamera]);

  const startCamera = useCallback(async () => {
    setCameraError('');

    // Tier 1: Native Capacitor MLKit / OS scanner (instant hardware Vision/MLKit)
    if (isNativeCapacitor()) {
      const scanned = await tryNativeMlkitScan();
      if (scanned) {
        void lookupBarcode(scanned, false);
        return;
      }
    }

    if (!isSecure) {
      setCameraError('Live camera requires HTTPS. Open https://askar-master.tail8d0b17.ts.net/stock on your phone.');
      return;
    }
    try {
      await stopCamera();
      setCameraActive(true);
      setNativeMode(true);
      await new Promise((res) => setTimeout(res, 40));

      // Tier 1b (Native BarcodeDetector) -> Tier 2 (Local C++ zxing-wasm + ImageData ROI crop for iPhone 16 Pro Safari!)
      const video = nativeVideoRef.current;
      if (video) {
        const startCompatFallback = async () => {
          setNativeMode(false);
          await new Promise((res) => setTimeout(res, 60));
          const el = document.getElementById('askar-mobile-scanner');
          if (!el) {
            setCameraActive(false);
            return;
          }
          const qr = new Html5Qrcode('askar-mobile-scanner', {
            verbose: false,
            experimentalFeatures: { useBarCodeDetectorIfSupported: true },
            formatsToSupport: [
              Html5QrcodeSupportedFormats.EAN_13,
              Html5QrcodeSupportedFormats.EAN_8,
              Html5QrcodeSupportedFormats.UPC_A,
              Html5QrcodeSupportedFormats.UPC_E,
              Html5QrcodeSupportedFormats.CODE_128,
              Html5QrcodeSupportedFormats.CODE_39,
              Html5QrcodeSupportedFormats.ITF,
              Html5QrcodeSupportedFormats.QR_CODE
            ]
          });
          scannerRef.current = qr;
          setScannerBadge('COMPAT');
          await qr.start(
            { facingMode: 'environment' },
            {
              fps: 25,
              disableFlip: true,
              qrbox: (viewW: number, viewH: number) => ({
                width: Math.max(220, Math.round(viewW * 0.88)),
                height: Math.max(120, Math.round(viewH * 0.55))
              }),
              videoConstraints: {
                facingMode: 'environment',
                width: { ideal: 1280 },
                height: { ideal: 720 }
              }
            },
            (decodedText) => {
              void lookupBarcode(decodedText, true);
            },
            () => {}
          );
        };

        const handle = await startAdaptiveVideoScanner({
          videoEl: video,
          onDetected: (code) => {
            void lookupBarcode(code, true);
          },
          onStatus: (txt) => setScannerBadge(txt),
          onFatalError: (errMsg) => {
            adaptiveHandleRef.current = null;
            setCameraError(`Switched to compat mode (${errMsg})`);
            void startCompatFallback();
          }
        });
        if (handle) {
          adaptiveHandleRef.current = handle;
          setScannerBadge(handle.tierLabel);
          setTorchSupported(handle.torchSupported);
          return;
        }
        await startCompatFallback();
        return;
      }

      // Tier 4: Tuned html5-qrcode compatibility fallback
      setNativeMode(false);
      await new Promise((res) => setTimeout(res, 60));
      const el = document.getElementById('askar-mobile-scanner');
      if (!el) {
        setCameraActive(false);
        return;
      }
      const qr = new Html5Qrcode('askar-mobile-scanner', {
        verbose: false,
        experimentalFeatures: { useBarCodeDetectorIfSupported: true },
        formatsToSupport: [
          Html5QrcodeSupportedFormats.EAN_13,
          Html5QrcodeSupportedFormats.EAN_8,
          Html5QrcodeSupportedFormats.UPC_A,
          Html5QrcodeSupportedFormats.UPC_E,
          Html5QrcodeSupportedFormats.CODE_128,
          Html5QrcodeSupportedFormats.CODE_39,
          Html5QrcodeSupportedFormats.ITF,
          Html5QrcodeSupportedFormats.QR_CODE
        ]
      });
      scannerRef.current = qr;
      setScannerBadge('COMPAT');
      await qr.start(
        { facingMode: 'environment' },
        {
          fps: 25,
          disableFlip: true,
          qrbox: (viewW: number, viewH: number) => ({
            width: Math.max(220, Math.round(viewW * 0.88)),
            height: Math.max(120, Math.round(viewH * 0.55))
          }),
          videoConstraints: {
            facingMode: 'environment',
            width: { ideal: 1280 },
            height: { ideal: 720 }
          }
        },
        (decodedText) => {
          void lookupBarcode(decodedText, true);
        },
        () => {}
      );
    } catch (err: any) {
      setCameraActive(false);
      setNativeMode(false);
      setCameraError(String(err?.message || 'Camera permission denied. Use manual input or photo AI below.'));
    }
  }, [isSecure, lookupBarcode, stopCamera]);

  // Tier 3: iPhone 16 Pro Action Button / Apple Shortcut deep-link (?scan=<barcode>)
  useEffect(() => {
    try {
      const sp = new URLSearchParams(window.location.search);
      const qScan = sp.get('scan');
      if (qScan && qScan.trim()) {
        setManualCode(qScan.trim());
        void lookupBarcode(qScan.trim(), false);
        sp.delete('scan');
        const nextUrl = `${window.location.pathname}${sp.toString() ? `?${sp.toString()}` : ''}`;
        window.history.replaceState({}, '', nextUrl);
      }
    } catch {}
  }, [lookupBarcode]);

  useEffect(() => {
    return () => {
      void stopCamera();
    };
  }, [stopCamera]);

  useEffect(() => {
    if (tab !== 'scan' && cameraActive) {
      void stopCamera();
    }
  }, [tab, cameraActive, stopCamera]);

  // Live text search
  const handleSearchChange = async (val: string) => {
    setManualCode(val);
    const trimmed = val.trim();
    if (trimmed.length < 2 || /^\d{6,}$/.test(trimmed)) {
      setSearchResults([]);
      return;
    }
    try {
      const r = await fetch(`${base}/api/products/search?q=${encodeURIComponent(trimmed)}`);
      const d = await r.json();
      const list = Array.isArray(d?.products) ? d.products : Array.isArray(d) ? d : [];
      setSearchResults(list.slice(0, 6));
    } catch {
      setSearchResults([]);
    }
  };

  // Require Manager PIN helper
  const ensurePin = (): boolean => {
    if (managerPin || getManagerPin()) return true;
    setShowPinModal(true);
    showToast('Unlock Manager PIN first to save changes', 'info');
    return false;
  };

  // Save edits on existing inspected product
  const handleSaveInspectEdit = async () => {
    if (!inspected?.product?.id) return;
    if (!ensurePin()) return;
    setSavingEdit(true);
    try {
      const pId = String(inspected.product.id);
      const body = {
        name: editName.trim() || inspected.product.name,
        category: editCategory,
        distributorId: editDistributorId || null,
        purchasePrice: r3(Number(editCost || 0)),
        unitCost: r3(Number(editCost || 0)),
        sellingPrice: r3(Number(editPrice || 0)),
        stockQuantity: Number(editStock || 0),
        vatRate: Number(editVat || 0),
        reason: 'Mobile Inspector Edit'
      };
      const r = await fetch(`${base}/api/products/${encodeURIComponent(pId)}`, {
        method: 'PUT',
        headers: authHeaders(),
        body: JSON.stringify(body)
      });
      const d = await r.json();
      if (!r.ok || d?.success === false) {
        showToast(d?.error || d?.reason || 'Update rejected', 'error');
        return;
      }
      const nextProd = { ...inspected.product, ...(d?.product || body) };
      setInspected({ ...inspected, product: nextProd });
      setCatalog((prev) => prev.map((item) => (String(item.id) === pId ? { ...item, ...nextProd } : item)));
      populateEditFields(nextProd);
      setEditMode(false);
      vibrate(45);
      showToast('Saved & synced to POS (shelf tag queued if price changed)', 'success');
    } catch {
      showToast('Save failed — check connection', 'error');
    } finally {
      setSavingEdit(false);
    }
  };

  const handleBindAliasToInspected = async () => {
    if (!inspected?.product?.id || !newAliasCode.trim()) return;
    if (!ensurePin()) return;
    const mult = Number(newAliasMult || 1);
    if (!Number.isFinite(mult) || mult <= 0) {
      showToast('Multiplier must be positive', 'error');
      return;
    }
    try {
      const r = await fetch(`${base}/api/stock-in/products/${encodeURIComponent(String(inspected.product.id))}/aliases`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ barcode: newAliasCode.trim(), multiplier: mult, label: mult > 1 ? 'CARTON' : 'UNIT' })
      });
      const d = await r.json();
      if (!r.ok || !d?.success) {
        showToast(d?.error || 'Failed to bind alias', 'error');
        return;
      }
      setShowAddAlias(false);
      setNewAliasCode('');
      vibrate(45);
      showToast(`Bound barcode ×${mult} to ${inspected.product.name}`, 'success');
    } catch {
      showToast('Failed to bind alias', 'error');
    }
  };

  // Gemini Vision Pack Photo AI for unknown barcode
  const handlePackPhotoAi = async (file: File | null) => {
    if (!file || !unknown) return;
    setUnkAiBusy(true);
    try {
      const dataUrl = await fileToCompressedDataUrl(file);
      setUnkImg(dataUrl);
      const r = await fetch(`${base}/api/stock-in/barcode-enrich/ai-photo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dataUrl })
      });
      const d = await r.json();
      if (d?.success && d.product) {
        if (d.product.name) setUnkName(String(d.product.name));
        if (d.product.category && CATEGORIES.includes(d.product.category)) setUnkCategory(d.product.category);
        setUnkLookup('FOUND');
        playBeep(1240, 60);
        showToast(`AI read "${d.product.name || 'product'}"!`, 'success');
      } else {
        showToast(d?.error || 'AI could not read packaging clearly', 'error');
      }
    } catch {
      showToast('Photo AI failed', 'error');
    } finally {
      setUnkAiBusy(false);
      if (packPhotoRef.current) packPhotoRef.current.value = '';
    }
  };

  const handleUnkAliasSearch = async (q: string) => {
    setUnkAliasSearch(q);
    if (q.trim().length < 2) {
      setUnkAliasResults([]);
      return;
    }
    try {
      const r = await fetch(`${base}/api/products/search?q=${encodeURIComponent(q.trim())}`);
      const d = await r.json();
      const list = Array.isArray(d?.products) ? d.products : Array.isArray(d) ? d : [];
      setUnkAliasResults(list.slice(0, 6));
      if (list.length > 0 && !unkAliasTargetId) setUnkAliasTargetId(String(list[0].id));
    } catch {}
  };

  const handleSubmitUnknown = async () => {
    if (!unknown) return;
    if (!ensurePin()) return;
    setUnkSaving(true);
    try {
      if (selectedBillLine) {
        const billCost = unkBillRawCost > 0 ? unkBillRawCost : Number(selectedBillLine.effectiveUnitCost || selectedBillLine.unitCost || 0);
        const pieceCost = unkPackDiv > 0 ? r3(billCost / unkPackDiv) : r3(billCost);
        const sell = r3(Number(unkPrice || 0)) > 0 ? r3(Number(unkPrice)) : r3(pieceCost * 1.25);
        const createBarcode = unknown.meta?.ean13 || unknown.code;
        const r = await fetch(`${base}/api/stock-in/bill-lines/${encodeURIComponent(selectedBillLine.id)}/link`, {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({
            barcode: createBarcode,
            productName: unkName.trim() || selectedBillLine.productName,
            sellingPrice: sell,
            category: unkCategory,
            packMultiplier: unkPackDiv,
            createIfMissing: true
          })
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok || !d?.success) {
          showToast(d?.error || 'Failed to link bill item', 'error');
          return;
        }
        vibrate(60);
        const remaining = pendingBillLines.filter((x) => x.id !== selectedBillLine.id);
        setPendingBillLines(remaining);
        if (d.product) {
          setCatalog((prev) => [d.product, ...prev.filter((item) => String(item.id) !== String(d.product.id))]);
          setRecentlyAddedIds((prev) => {
            const next = new Set(prev);
            next.add(String(d.product.id));
            return next;
          });
        }
        const linkedLabel = unkName.trim() || selectedBillLine.productName;
        setSelectedBillLine(null);
        setUnkBillRawCost(0);
        setUnkBillRawQty(0);
        setUnkPackDiv(1);
        setUnknown(null);
        if (billBlitz) {
          const nextName = remaining[0]?.productName;
          showToast(
            nextName
              ? `Linked "${linkedLabel}"! Next: ${nextName} (${remaining.length} left)`
              : `Linked "${linkedLabel}"! All bill items done!`,
            'success'
          );
          if (remaining.length === 0) setBillBlitz(false);
          setTimeout(() => { void startCamera(); }, 250);
        } else {
          showToast(`Linked "${linkedLabel}" & saved alias forever!`, 'success');
          if (d.product) {
            setInspected({ product: d.product, barcodeMeta: unknown.meta });
            populateEditFields(d.product);
          }
        }
        void loadCatalog();
        return;
      }
      if (unkTab === 'ALIAS') {
        const mult = Number(unkAliasMult || 1);
        if (!unkAliasTargetId || !Number.isFinite(mult) || mult <= 0) {
          showToast('Pick a product & positive multiplier', 'error');
          return;
        }
        const r = await fetch(`${base}/api/stock-in/products/${encodeURIComponent(unkAliasTargetId)}/aliases`, {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({ barcode: unknown.code, multiplier: mult, label: mult > 1 ? 'CARTON' : 'UNIT' })
        });
        const d = await r.json();
        if (!r.ok || !d?.success) {
          showToast(d?.error || 'Failed to bind carton alias', 'error');
          return;
        }
        const target = unkAliasResults.find((x) => String(x.id) === unkAliasTargetId);
        vibrate(60);
        showToast(`Bound ×${mult} alias to "${target?.name || 'SKU'}"!`, 'success');
        setUnknown(null);
        if (target) {
          setInspected({ product: target, barcodeMeta: unknown.meta, multiplier: mult });
          populateEditFields(target);
        }
      } else {
        if (!unkName.trim()) {
          showToast('Enter a product name', 'error');
          return;
        }
        const cost = captureMode ? 0 : r3(Number(unkCost || 0));
        const price = captureMode ? 0 : r3(Number(unkPrice || 0));
        const createBarcode = unknown.meta?.ean13 || unknown.code;
        const r = await fetch(`${base}/api/products`, {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({
            name: unkName.trim(),
            barcode: createBarcode,
            category: unkCategory,
            distributorId: unkDistributorId || null,
            purchasePrice: cost,
            unitCost: cost,
            sellingPrice: captureMode ? 0 : (price > 0 ? price : r3(cost * 1.25)),
            vatRate: Number(unkVat || 0),
            stockQuantity: Number(unkStock || 0),
            image_url: unkImg && unkImg.startsWith('http') ? unkImg : undefined,
            priceStatus: captureMode ? 'PRICE_PENDING' : 'LIVE',
            holdReason: captureMode ? 'LEGACY_CAPTURE' : undefined,
            entrySource: captureMode ? 'LEGACY_COUNT' : 'MANUAL',
            shelfZone: unkShelfZone || undefined,
            priceHintBhd: unkPriceHint ? r3(Number(unkPriceHint)) : undefined
          })
        });
        const d = await r.json();
        const created = d?.product || d;
        if (!r.ok || !created?.id) {
          showToast(d?.error || 'Failed to create product', 'error');
          return;
        }
        // Step 2: Auto-save captured AI Pack Snap photo (640px JPEG + 80x80 WebP thumb)
        if (unkImg && unkImg.startsWith('data:image/')) {
          const capturedSrc = unkImg;
          const targetId = String(created.id);
          const targetBc = String(created.barcode || createBarcode || created.id);
          void compressDualProductPhoto(capturedSrc)
            .then(({ masterBase64, thumbBase64 }) =>
              fetch(`${base}/api/products/upload-dual-photo`, {
                method: 'POST',
                headers: authHeaders(),
                body: JSON.stringify({
                  id: targetId,
                  barcode: targetBc,
                  source: 'AI_SNAP',
                  masterBase64,
                  thumbBase64
                })
              })
            )
            .catch(() => {});
        }
        vibrate(60);
        if (captureMode) {
          showToast(`Captured "${unkName.trim()}" → sent to Owner Price Desk!`, 'success');
          setUnkName('');
          setUnkPriceHint('');
          setUnkStock('1');
          setUnknown(null);
          setTimeout(() => { void startCamera(); }, 220);
        } else {
          showToast(`Created "${unkName.trim()}" & synced to POS!`, 'success');
          setUnknown(null);
          setInspected({ product: created, barcodeMeta: unknown.meta });
          populateEditFields(created);
        }
        setRecentlyAddedIds((prev) => {
          const next = new Set(prev);
          next.add(String(created.id));
          return next;
        });
        setCatalog((prev) => [created, ...prev.filter((item) => String(item.id) !== String(created.id))]);
        void loadCatalog();
      }
    } catch {
      showToast('Save failed — check connection', 'error');
    } finally {
      setUnkSaving(false);
    }
  };

  // ── ALL STOCK / CATALOG INSPECTION TAB STATE ────────────────────────────────
  const [catalog, setCatalog] = useState<any[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogQuery, setCatalogQuery] = useState('');
  const [catalogFilter, setCatalogFilter] = useState<CatalogFilterKey>('all');
  const [catalogSort, setCatalogSort] = useState<CatalogSortKey>('newest');
  const [catalogLimit, setCatalogLimit] = useState(60);
  const [recentlyAddedIds, setRecentlyAddedIds] = useState<Set<string>>(() => new Set());

  const loadCatalog = useCallback(async () => {
    setCatalogLoading(true);
    try {
      const r = await fetch(`${base}/api/products`);
      const d = await r.json();
      const list = Array.isArray(d) ? d : Array.isArray(d?.products) ? d.products : [];
      setCatalog(list);
    } catch {
      showToast('Failed to load catalog', 'error');
    } finally {
      setCatalogLoading(false);
    }
  }, [base, showToast]);

  // ── TAB 2/3/4 LIVE DATA (Pending Bills, Catalog Health, Expiry Radar, Pulse) ──
  const [pendingBills, setPendingBills] = useState<any[]>([]);
  const [pendingBillLines, setPendingBillLines] = useState<any[]>([]);
  const [linkingLine, setLinkingLine] = useState<any | null>(null);
  const [linkBarcode, setLinkBarcode] = useState('');
  const [linkPack, setLinkPack] = useState('1');
  const [linkSellPrice, setLinkSellPrice] = useState('');
  const [linkBusy, setLinkBusy] = useState(false);
  const [workbenchBill, setWorkbenchBill] = useState<any | null>(null);
  const [workbenchPages, setWorkbenchPages] = useState<any[]>([]);
  const [editingGrn, setEditingGrn] = useState<any | null>(null);
  const [recentGrns, setRecentGrns] = useState<any[]>([]);
  const [billUploading, setBillUploading] = useState(false);
  const billInputRef = useRef<HTMLInputElement | null>(null);
  const billMultiInputRef = useRef<HTMLInputElement | null>(null);
  const [health, setHealth] = useState<any>(null);
  const [expiryCount, setExpiryCount] = useState<number>(0);
  const [expiryItems, setExpiryItems] = useState<any[]>([]);
  const [pulse, setPulse] = useState<any>(null);
  const [dataLoading, setDataLoading] = useState(false);
  const [auditFilter, setAuditFilter] = useState<string>('missingCost');

  const refreshSecondaryData = useCallback(async () => {
    setDataLoading(true);
    try {
      const [billsRes, linesRes, healthRes, expRes, pulseRes, grnsRes] = await Promise.all([
        fetch(`${base}/api/stock-in/bills/pending`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch(`${base}/api/stock-in/bill-lines/pending?limit=40`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch(`${base}/api/stock-handling/catalog/health`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch(`${base}/api/stock-handling/expiry-radar?days=30`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch(`${base}/api/stock-handling/owner-pulse`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch(`${base}/api/stock-in/grn`).then((r) => (r.ok ? r.json() : null)).catch(() => null)
      ]);
      if (billsRes?.bills) setPendingBills(billsRes.bills);
      if (linesRes?.lines) setPendingBillLines(linesRes.lines);
      if (grnsRes?.grns) setRecentGrns(grnsRes.grns.slice(0, 15));
      if (healthRes?.success) setHealth(healthRes);
      if (expRes?.batches) {
        setExpiryItems(expRes.batches.slice(0, 20));
        setExpiryCount(expRes.batches.length);
      }
      if (pulseRes?.success) setPulse(pulseRes);
    } finally {
      setDataLoading(false);
    }
  }, [base]);

  useEffect(() => {
    void refreshSecondaryData();
    void loadCatalog();
  }, [refreshSecondaryData, loadCatalog]);

  const catalogStats = useMemo(() => {
    let totalUnits = 0;
    let totalCostValue = 0;
    let totalSellValue = 0;
    let lowStockCount = 0;
    let noCostCount = 0;
    let noPhotoCount = 0;
    let noSupplierCount = 0;
    let lowMarginCount = 0;
    for (const p of catalog) {
      const qty = Number(p.stockQuantity ?? 0);
      const cost = Number(p.purchasePrice ?? p.unitCost ?? 0);
      const sell = Number(p.sellingPrice ?? p.price ?? 0);
      if (qty > 0) {
        totalUnits += qty;
        totalCostValue += qty * cost;
        totalSellValue += qty * sell;
      }
      if (qty <= 0) lowStockCount++;
      if (cost <= 0) noCostCount++;
      if (!String(p.image_url || '').trim()) noPhotoCount++;
      if (!String(p.distributorId || '').trim()) noSupplierCount++;
      if (cost > 0 && sell > 0 && ((sell - cost) / sell) * 100 < 10) lowMarginCount++;
    }
    return { totalUnits, totalCostValue, totalSellValue, lowStockCount, noCostCount, noPhotoCount, noSupplierCount, lowMarginCount };
  }, [catalog]);

  const scoreBillLine = useCallback((line: any, queryText: string) => {
    const q = String(queryText || '').trim().toLowerCase();
    if (!q) return 0;
    const hay = `${line.productName || ''} ${line.supplierName || ''} ${line.supplierInvoiceNo || ''}`.toLowerCase();
    if (hay.includes(q)) return 100;
    const toks = q.split(/[^a-z0-9]+/).filter((t) => t.length >= 2);
    if (toks.length === 0) return 0;
    let hits = 0;
    for (const t of toks) {
      if (hay.includes(t)) hits++;
    }
    return Math.round((hits / toks.length) * 90);
  }, []);

  const unkSuggestedBills = useMemo(() => {
    const activeQuery = unkBillQuery.trim();
    const autoHint = !activeQuery ? unkName.trim() : '';
    const scored = pendingBillLines.map((ln) => ({
      ln,
      score: Math.max(scoreBillLine(ln, activeQuery), autoHint ? scoreBillLine(ln, autoHint) : 0)
    }));
    if (activeQuery) {
      return scored.filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 12);
    }
    return scored.sort((a, b) => b.score - a.score).slice(0, 8);
  }, [pendingBillLines, unkBillQuery, unkName, scoreBillLine]);

  const unkNoBarcodeCatalog = useMemo(() => {
    const q = unkBillQuery.trim().toLowerCase();
    return catalog
      .filter((p) => {
        const bc = String(p.barcode || '').trim();
        if (bc) return false;
        if (!q) return true;
        return `${p.name || ''} ${p.category || ''}`.toLowerCase().includes(q);
      })
      .slice(0, 12);
  }, [catalog, unkBillQuery]);

  const applyPendingBillLine = useCallback((ln: any) => {
    const rawCost = Number(ln.effectiveUnitCost || ln.unitCost || 0);
    const rawQty = Math.max(0, Number(ln.qty || 0) + Number(ln.focQty || 0) - Number(ln.rtvQty || 0));
    const initMult = Math.max(1, Number(ln.multiplier || 1));
    const pieceCost = initMult > 0 ? r3(rawCost / initMult) : r3(rawCost);
    setSelectedBillLine(ln);
    setUnkTab('CREATE');
    setUnkName(String(ln.productName || ''));
    setUnkDistributorId(ln.distributorId ? String(ln.distributorId) : '');
    setUnkBillRawCost(rawCost);
    setUnkBillRawQty(rawQty);
    setUnkPackDiv(initMult);
    setUnkCost(pieceCost > 0 ? pieceCost.toFixed(3) : '');
    setUnkPrice(pieceCost > 0 ? r3(pieceCost * 1.25).toFixed(3) : '');
    setUnkStock(String(r3(rawQty * initMult)));
    setUnkVat('0');
    vibrate(30);
    showToast(`Picked "${ln.productName}" from bill`, 'info');
  }, [showToast]);

  const applyPackDivider = useCallback((div: number) => {
    setUnkPackDiv(div);
    if (unkBillRawCost > 0) {
      const pieceCost = r3(unkBillRawCost / div);
      setUnkCost(pieceCost.toFixed(3));
      setUnkPrice(r3(pieceCost * 1.25).toFixed(3));
    }
    if (unkBillRawQty > 0) {
      setUnkStock(String(r3(unkBillRawQty * div)));
    }
  }, [unkBillRawCost, unkBillRawQty]);

  const filteredCatalog = useMemo(() => {
    const q = catalogQuery.trim().toLowerCase();
    const list = catalog.filter((p) => {
      if (q) {
        const supName = p.distributorId ? (supplierNameById.get(String(p.distributorId)) || '') : '';
        const hay = `${p.name || ''} ${p.barcode || ''} ${p.category || ''} ${supName}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      const qty = Number(p.stockQuantity ?? 0);
      const cost = Number(p.purchasePrice ?? p.unitCost ?? 0);
      const sell = Number(p.sellingPrice ?? p.price ?? 0);
      if (catalogFilter === 'newest') {
        if (recentlyAddedIds.has(String(p.id))) return true;
        const ts = new Date(p.createdAt || p.updatedAt || 0).getTime();
        return ts > 0 && Date.now() - ts < 7 * 24 * 3600 * 1000;
      }
      if (catalogFilter === 'lowStock') return qty <= 0;
      if (catalogFilter === 'noCost') return cost <= 0;
      if (catalogFilter === 'noPhoto') return !String(p.image_url || '').trim();
      if (catalogFilter === 'noSupplier') return !String(p.distributorId || '').trim();
      if (catalogFilter === 'lowMargin') return cost > 0 && sell > 0 && ((sell - cost) / sell) * 100 < 10;
      return true;
    });
    const sorted = [...list];
    sorted.sort((a, b) => {
      if (catalogSort === 'newest') {
        const aNew = recentlyAddedIds.has(String(a.id)) ? 1 : 0;
        const bNew = recentlyAddedIds.has(String(b.id)) ? 1 : 0;
        if (aNew !== bNew) return bNew - aNew;
        const ta = new Date(a.createdAt || a.updatedAt || 0).getTime() || 0;
        const tb = new Date(b.createdAt || b.updatedAt || 0).getTime() || 0;
        return tb - ta;
      }
      if (catalogSort === 'name') return String(a.name || '').localeCompare(String(b.name || ''));
      if (catalogSort === 'stockAsc') return Number(a.stockQuantity ?? 0) - Number(b.stockQuantity ?? 0);
      if (catalogSort === 'priceDesc') return Number(b.sellingPrice ?? b.price ?? 0) - Number(a.sellingPrice ?? a.price ?? 0);
      return 0;
    });
    return sorted;
  }, [catalog, catalogQuery, catalogFilter, catalogSort, recentlyAddedIds]);

  const handleBillUpload = async (fileOrList: File | FileList | null) => {
    if (!fileOrList) return;
    const files: File[] = fileOrList instanceof File ? [fileOrList] : Array.from(fileOrList);
    if (files.length === 0) return;
    const limited = files.slice(0, 6);
    setBillUploading(true);
    try {
      const uploaded: any[] = [];
      for (let i = 0; i < limited.length; i++) {
        const file = limited[i];
        const dataUrl = await fileToCompressedDataUrl(file, 1600, 0.85);
        const r = await fetch(`${base}/api/stock-in/bills/upload`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dataUrl, fileName: file.name || `phone-bill-p${i + 1}-${Date.now()}.jpg`, source: 'PHONE_PWA' })
        });
        const d = await r.json();
        if (d?.success && d.attachment) {
          uploaded.push(d.attachment);
        } else {
          showToast(d?.error || `Page ${i + 1} upload failed`, 'error');
        }
      }
      if (uploaded.length > 0) {
        vibrate(50);
        showToast(
          uploaded.length > 1
            ? `Uploaded ${uploaded.length} bill pages! Opening GRN Workbench...`
            : 'Bill photo uploaded! Opening GRN Workbench...',
          'success'
        );
        setWorkbenchPages(uploaded);
        setWorkbenchBill(uploaded[0]);
        void refreshSecondaryData();
      }
    } catch {
      showToast('Bill upload failed', 'error');
    } finally {
      setBillUploading(false);
      if (billInputRef.current) billInputRef.current.value = '';
      if (billMultiInputRef.current) billMultiInputRef.current.value = '';
    }
  };

  // Margin helpers
  const editMarginPct = useMemo(() => {
    const c = Number(editCost || 0);
    const s = Number(editPrice || 0);
    if (s <= 0 || c <= 0) return null;
    return (((s - c) / s) * 100).toFixed(1);
  }, [editCost, editPrice]);

  const unkMarginPct = useMemo(() => {
    const c = Number(unkCost || 0);
    const s = Number(unkPrice || 0);
    if (s <= 0 || c <= 0) return null;
    return (((s - c) / s) * 100).toFixed(1);
  }, [unkCost, unkPrice]);

  const auditList = useMemo(() => {
    if (!health) return [];
    const items = health.samples?.[auditFilter] || health.issues?.[auditFilter] || [];
    return Array.isArray(items) ? items : [];
  }, [health, auditFilter]);

  return (
    <div className="h-[100dvh] max-h-[100dvh] overflow-hidden bg-[#0b090a] text-[#f8f9fa] flex flex-col max-w-lg mx-auto relative">
      {/* TOP BAR */}
      <header className="shrink-0 z-30 bg-[#121012]/95 backdrop-blur border-b border-[#2b272a] px-4 pb-3 pt-[max(0.75rem,env(safe-area-inset-top))] flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-xl bg-emerald-500/20 border border-emerald-500/40 flex items-center justify-center text-emerald-300">
            <ScanBarcode size={18} />
          </div>
          <div>
            <div className="text-sm font-black tracking-tight leading-none flex items-center gap-1.5">
              Askar Stock
              <span className={`w-2 h-2 rounded-full ${online ? 'bg-emerald-400' : 'bg-rose-500'}`} />
            </div>
            <div className="text-[10px] text-[#adb5bd] mt-0.5">
              {isSecure ? 'HTTPS Live Camera Ready' : 'HTTP Photo Fallback'}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setShowPhotoBlitz(true)}
            className="px-2.5 py-1.5 rounded-xl text-[11px] font-black bg-sky-500/20 border border-sky-500/50 text-sky-200 cursor-pointer flex items-center gap-1"
          >
            <Camera size={12} /> Photos
          </button>
          <button
            type="button"
            onClick={() => setShowPriceDesk(true)}
            className="px-2.5 py-1.5 rounded-xl text-[11px] font-black bg-amber-500/20 border border-amber-500/50 text-amber-200 cursor-pointer"
          >
            Prices
          </button>
          <button
            type="button"
            onClick={() => (managerPin ? handleLockPin() : setShowPinModal(true))}
            className={`px-2.5 py-1.5 rounded-xl text-[11px] font-bold flex items-center gap-1 border cursor-pointer ${
              managerPin
                ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                : 'bg-[#1a1719] border-[#383336] text-[#ced4da]'
            }`}
          >
            {managerPin ? <Unlock size={13} /> : <Lock size={13} />}
            {managerPin ? (managerName || 'Unlocked') : 'PIN'}
          </button>
        </div>
      </header>

      {/* TOAST */}
      {toast && (
        <div className="fixed top-16 left-1/2 -translate-x-1/2 z-50 w-[92vw] max-w-md pointer-events-none">
          <div
            className={`px-3.5 py-2.5 rounded-xl text-xs font-bold shadow-2xl border flex items-center gap-2 ${
              toast.type === 'success'
                ? 'bg-emerald-950/95 border-emerald-500/50 text-emerald-200'
                : toast.type === 'error'
                  ? 'bg-rose-950/95 border-rose-500/50 text-rose-200'
                  : 'bg-[#1e1b1d]/95 border-[#383336] text-[#f8f9fa]'
            }`}
          >
            {toast.type === 'success' ? <CheckCircle2 size={14} /> : toast.type === 'error' ? <AlertTriangle size={14} /> : <Sparkles size={14} />}
            <span className="truncate">{toast.msg}</span>
          </div>
        </div>
      )}

      {/* MAIN CONTENT */}
      <main
        style={{ WebkitOverflowScrolling: 'touch' }}
        className="flex-1 min-h-0 overflow-y-auto overscroll-y-contain px-3.5 pt-3 pb-[calc(6rem+env(safe-area-inset-bottom))] space-y-3"
      >
        {/* ══ TAB 1: SCAN & INSPECT ═══════════════════════════════════════════ */}
        {tab === 'scan' && (
          <>
            {/* CAMERA VIEWFINDER */}
            <div className="bg-[#161416] border border-[#2b272a] rounded-2xl overflow-hidden">
              {cameraActive ? (
                <div className="relative bg-black overflow-hidden">
                  {nativeMode ? (
                    <div className="relative w-full h-[220px] bg-black">
                      <video
                        ref={nativeVideoRef}
                        playsInline
                        muted
                        autoPlay
                        className="w-full h-full object-cover"
                      />
                      {/* Clean horizontal scan guide */}
                      <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                        <div className="w-[82%] h-[105px] rounded-xl border-2 border-emerald-400/75 shadow-[0_0_0_9999px_rgba(0,0,0,0.28)] relative flex items-center justify-center">
                          <div className="w-[92%] h-[2px] bg-emerald-400/90 shadow-[0_0_8px_#10b981]" />
                        </div>
                      </div>
                      <div className="absolute bottom-2 left-2 px-2 py-0.5 rounded-full bg-black/65 border border-emerald-500/40 text-[9px] font-black text-emerald-300">
                        {scannerBadge}
                      </div>
                    </div>
                  ) : (
                    <div id="askar-mobile-scanner" className="w-full min-h-[220px] bg-black" />
                  )}
                  <div className="absolute top-2 right-2 flex items-center gap-1.5">
                    {nativeMode && (
                      <button
                        type="button"
                        onClick={() => void toggleZoom()}
                        className={`px-2.5 py-1.5 rounded-xl border text-[11px] font-mono font-bold cursor-pointer ${
                          zoomLevel > 1.2 ? 'bg-sky-500 border-sky-400 text-black' : 'bg-black/75 border-white/20 text-white'
                        }`}
                      >
                        {zoomLevel > 1.2 ? '2×' : '1×'}
                      </button>
                    )}
                    {torchSupported && (
                      <button
                        type="button"
                        onClick={() => void toggleTorch()}
                        className={`px-2.5 py-1.5 rounded-xl border text-[11px] font-bold cursor-pointer ${
                          torchOn ? 'bg-amber-400 border-amber-300 text-black' : 'bg-black/75 border-white/20 text-white'
                        }`}
                      >
                        {torchOn ? 'Flash ON' : 'Flash'}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void stopCamera()}
                      className="px-2.5 py-1.5 rounded-xl bg-black/75 border border-white/20 text-white text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                    >
                      <CameraOff size={13} /> Stop
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => void startCamera()}
                  className="w-full py-5 px-4 flex flex-col items-center justify-center gap-2 bg-gradient-to-b from-emerald-500/10 to-transparent hover:from-emerald-500/15 active:scale-[0.99] transition cursor-pointer"
                >
                  <div className="w-12 h-12 rounded-2xl bg-emerald-500/20 border border-emerald-500/40 flex items-center justify-center text-emerald-300">
                    <Camera size={24} />
                  </div>
                  <div className="text-sm font-black text-white">Tap to Scan Barcode</div>
                  <div className="text-[11px] text-[#adb5bd]">EAN-13 GCC · UPC · GS1-128 · QR · Carton Alias</div>
                </button>
              )}
              {cameraError && (
                <div className="px-3 py-2 bg-amber-500/10 border-t border-amber-500/30 text-[11px] text-amber-200 flex items-start gap-2">
                  <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                  <span>{cameraError}</span>
                </div>
              )}
            </div>

            {/* BILL BLITZ STRIP (RAPID LINKING FOR UNLINKED BILL ITEMS) */}
            {pendingBillLines.length > 0 && (
              <div className={`rounded-2xl border px-3 py-2 flex items-center justify-between gap-2 ${
                billBlitz ? 'bg-purple-500/15 border-purple-400/60' : 'bg-[#161416] border-amber-500/35'
              }`}>
                <div className="min-w-0">
                  <div className="text-[10px] font-black uppercase flex items-center gap-1.5 text-amber-300">
                    <Receipt size={12} /> {pendingBillLines.length} unlinked bill item{pendingBillLines.length === 1 ? '' : 's'}
                    {billBlitz && <span className="px-1.5 py-0.5 rounded bg-purple-500 text-white text-[8px]">BLITZ ON</span>}
                  </div>
                  <div className="text-[10px] text-[#ced4da] truncate">
                    Next: <span className="font-bold text-white">{pendingBillLines[0]?.productName}</span>
                    {pendingBillLines[0]?.supplierName ? ` · ${pendingBillLines[0].supplierName}` : ''}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    const next = !billBlitz;
                    setBillBlitz(next);
                    if (next) {
                      showToast('Bill Blitz ON — scan item, tap bill line, repeat!', 'info');
                      void startCamera();
                    }
                  }}
                  className={`shrink-0 px-2.5 py-1.5 rounded-xl text-[10px] font-black cursor-pointer ${
                    billBlitz ? 'bg-purple-500 text-white' : 'bg-amber-500 text-[#1a1200]'
                  }`}
                >
                  {billBlitz ? 'Stop' : 'Blitz'}
                </button>
              </div>
            )}

            {/* SEARCH / MANUAL BARCODE INPUT */}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void lookupBarcode(manualCode, false);
              }}
              className="relative flex gap-2"
            >
              <div className="relative flex-1">
                <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-[#adb5bd]" />
                <input
                  value={manualCode}
                  onChange={(e) => void handleSearchChange(e.target.value)}
                  placeholder="Scan, paste barcode, or search EN/AR..."
                  inputMode="search"
                  className="w-full bg-[#161416] border border-[#2b272a] focus:border-emerald-500/60 outline-none rounded-xl pl-9 pr-8 py-3 text-sm"
                />
                {manualCode && (
                  <button
                    type="button"
                    onClick={() => {
                      setManualCode('');
                      setSearchResults([]);
                    }}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#adb5bd] cursor-pointer"
                  >
                    <X size={15} />
                  </button>
                )}
              </div>
              <button
                type="submit"
                disabled={lookupBusy || !manualCode.trim()}
                className="px-4 rounded-xl bg-emerald-500 text-[#052e16] text-xs font-black disabled:opacity-40 cursor-pointer"
              >
                {lookupBusy ? '...' : 'Go'}
              </button>
            </form>

            {/* LIVE SEARCH RESULTS */}
            {searchResults.length > 0 && (
              <div className="bg-[#161416] border border-[#2b272a] rounded-2xl divide-y divide-[#232022] overflow-hidden">
                {searchResults.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => {
                      setSearchResults([]);
                      setManualCode('');
                      setUnknown(null);
                      setInspected({ product: p });
                      populateEditFields(p);
                      setEditMode(false);
                    }}
                    className="w-full px-3.5 py-2.5 text-left flex items-center justify-between hover:bg-[#221f21] cursor-pointer"
                  >
                    <div className="min-w-0 pr-2">
                      <div className="text-xs font-bold truncate">{p.name}</div>
                      <div className="text-[10px] text-[#adb5bd] font-mono">
                        {p.barcode || 'No barcode'} · {p.stockCountStatus === 'UNCOUNTED' && Number(p.stockQuantity ?? 0) <= 0 ? '? Uncounted' : `Qty ${Number(p.stockQuantity ?? 0)}`}
                      </div>
                    </div>
                    <div className="text-right shrink-0">
                      <div className="text-xs font-mono font-black text-emerald-300">
                        {bd(Number(p.sellingPrice ?? p.price ?? 0))}
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            )}

            {/* KNOWN PRODUCT INSPECTOR CARD */}
            {inspected && (() => {
              const p = inspected.product;
              const cost = Number(p.purchasePrice ?? p.unitCost ?? 0);
              const price = Number(p.sellingPrice ?? p.price ?? 0);
              const qty = Number(p.stockQuantity ?? 0);
              const margin = price > 0 && cost > 0 ? ((price - cost) / price) * 100 : null;
              const meta = inspected.barcodeMeta;
              const imgUrl = p.image_url || p.imageUrl;

              return (
                <div className="bg-[#161416] border border-emerald-500/35 rounded-2xl p-4 space-y-3">
                  <div className="flex items-start gap-3">
                    {imgUrl ? (
                      <img src={imgUrl} alt={p.name} className="w-16 h-16 rounded-xl object-cover bg-white shrink-0 border border-[#383336]" />
                    ) : (
                      <div className="w-16 h-16 rounded-xl bg-[#221f21] border border-[#383336] flex items-center justify-center text-[#adb5bd] shrink-0">
                        <ScanBarcode size={24} />
                      </div>
                    )}
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-black leading-snug">{p.name}</div>
                      <div className="text-[10px] font-mono text-[#adb5bd] mt-0.5 break-all">{p.barcode || p.id}</div>
                    </div>
                    <button type="button" onClick={() => setInspected(null)} className="text-[#adb5bd] p-1 cursor-pointer">
                      <X size={16} />
                    </button>
                  </div>

                  {/* DECODED BADGES */}
                  <div className="flex flex-wrap gap-1.5 text-[10px] font-bold">
                    <span className="px-2 py-0.5 rounded-full bg-[#221f21] border border-[#383336] text-[#ced4da]">
                      {p.category || 'Uncategorized'}
                    </span>
                    <span className={`px-2 py-0.5 rounded-full border ${
                      p.distributorId && supplierNameById.has(String(p.distributorId))
                        ? 'bg-sky-500/15 border-sky-500/40 text-sky-300'
                        : 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                    }`}>
                      {p.distributorId && supplierNameById.has(String(p.distributorId))
                        ? supplierNameById.get(String(p.distributorId))
                        : 'No Supplier'}
                    </span>
                    {meta?.origin?.country && (
                      <span className={`px-2 py-0.5 rounded-full border ${meta.origin.isGcc ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300' : 'bg-blue-500/15 border-blue-500/40 text-blue-300'}`}>
                        {meta.origin.isGcc ? 'GCC: ' : ''}{meta.origin.country}
                      </span>
                    )}
                    {inspected.multiplier && inspected.multiplier > 1 && (
                      <span className="px-2 py-0.5 rounded-full bg-purple-500/15 border border-purple-500/40 text-purple-300">
                        Carton ×{inspected.multiplier}
                      </span>
                    )}
                    {margin !== null && (
                      <span className={`px-2 py-0.5 rounded-full border ${margin >= 20 ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300' : margin >= 10 ? 'bg-amber-500/15 border-amber-500/40 text-amber-300' : 'bg-rose-500/15 border-rose-500/40 text-rose-300'}`}>
                        Margin {margin.toFixed(1)}%
                      </span>
                    )}
                    {cost <= 0 && <span className="px-2 py-0.5 rounded-full bg-rose-500/15 border border-rose-500/40 text-rose-300">No Cost</span>}
                    {qty <= 0 && <span className="px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-500/40 text-amber-300">Stock ≤ 0</span>}
                  </div>

                  {/* 3 KPI TILES */}
                  {!editMode ? (
                    <>
                      <div className="grid grid-cols-3 gap-2">
                        <div className="bg-[#0b090a] border border-[#2b272a] rounded-xl p-2.5 text-center">
                          <div className="text-[10px] text-[#adb5bd] font-bold">STOCK</div>
                          <div className={`text-base font-mono font-black ${qty <= 0 ? 'text-rose-400' : 'text-white'}`}>{qty}</div>
                        </div>
                        <div className="bg-[#0b090a] border border-[#2b272a] rounded-xl p-2.5 text-center">
                          <div className="text-[10px] text-[#adb5bd] font-bold">COST</div>
                          <div className="text-sm font-mono font-black text-amber-300">{cost > 0 ? cost.toFixed(3) : '—'}</div>
                        </div>
                        <div className="bg-[#0b090a] border border-[#2b272a] rounded-xl p-2.5 text-center">
                          <div className="text-[10px] text-[#adb5bd] font-bold">SELL</div>
                          <div className="text-sm font-mono font-black text-emerald-300">{price.toFixed(3)}</div>
                        </div>
                      </div>

                      <div className="grid grid-cols-2 gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            populateEditFields(p);
                            setEditMode(true);
                          }}
                          className="py-2.5 rounded-xl bg-emerald-500 text-[#052e16] text-xs font-black cursor-pointer"
                        >
                          Quick Edit Price / Stock
                        </button>
                        <button
                          type="button"
                          onClick={() => setShowAddAlias((v) => !v)}
                          className="py-2.5 rounded-xl bg-[#221f21] border border-[#383336] text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer"
                        >
                          <Link2 size={14} /> Bind Carton
                        </button>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setCatalogFilter('newest');
                          setCatalogSort('newest');
                          setCatalogQuery('');
                          setTab('catalog');
                        }}
                        className="w-full py-2 rounded-xl bg-[#0b090a] border border-[#2b272a] text-[11px] font-bold text-emerald-300 flex items-center justify-center gap-1 cursor-pointer"
                      >
                        <Boxes size={13} /> View in All Stock Catalog →
                      </button>

                      {showAddAlias && (
                        <div className="bg-[#0b090a] border border-[#2b272a] rounded-xl p-3 space-y-2">
                          <div className="text-[11px] font-bold text-amber-300">Link Outer Carton / Alt Barcode</div>
                          <input
                            value={newAliasCode}
                            onChange={(e) => setNewAliasCode(e.target.value)}
                            placeholder="Scan or enter carton barcode..."
                            className="w-full bg-[#161416] border border-[#2b272a] rounded-lg px-2.5 py-2 text-xs font-mono"
                          />
                          <div className="flex items-center gap-1.5">
                            {[6, 12, 24].map((m) => (
                              <button
                                key={m}
                                type="button"
                                onClick={() => setNewAliasMult(String(m))}
                                className={`px-2.5 py-1.5 rounded-lg text-[11px] font-mono font-bold border cursor-pointer ${newAliasMult === String(m) ? 'bg-amber-500/20 border-amber-500/50 text-amber-300' : 'bg-[#161416] border-[#2b272a]'}`}
                              >
                                ×{m}
                              </button>
                            ))}
                            <input
                              type="number"
                              value={newAliasMult}
                              onChange={(e) => setNewAliasMult(e.target.value)}
                              className="w-16 bg-[#161416] border border-[#2b272a] rounded-lg px-2 py-1.5 text-xs font-mono"
                            />
                            <button
                              type="button"
                              onClick={() => void handleBindAliasToInspected()}
                              className="ml-auto px-3 py-1.5 rounded-lg bg-amber-500 text-black text-xs font-black cursor-pointer"
                            >
                              Bind
                            </button>
                          </div>
                        </div>
                      )}
                    </>
                  ) : (
                    /* QUICK EDIT FORM */
                    <div className="space-y-2.5 border-t border-[#2b272a] pt-3">
                      <div className="grid grid-cols-1 gap-2">
                        <input value={editName} onChange={(e) => setEditName(e.target.value)} placeholder="Product Name" className="bg-[#0b090a] border border-[#2b272a] rounded-xl px-3 py-2 text-xs" />
                      </div>
                      <div>
                        <label className="text-[10px] text-[#adb5bd] font-bold">SUPPLIER</label>
                        <select value={editDistributorId} onChange={(e) => setEditDistributorId(e.target.value)} className="w-full mt-0.5 bg-[#0b090a] border border-[#2b272a] rounded-xl px-2.5 py-2 text-xs">
                          <option value="">-- No Supplier --</option>
                          {distributors.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                        </select>
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <div>
                          <label className="text-[10px] text-[#adb5bd] font-bold">CATEGORY</label>
                          <select value={editCategory} onChange={(e) => setEditCategory(e.target.value)} className="w-full mt-0.5 bg-[#0b090a] border border-[#2b272a] rounded-xl px-2.5 py-2 text-xs">
                            {CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
                          </select>
                        </div>
                        <div>
                          <label className="text-[10px] text-[#adb5bd] font-bold">VAT %</label>
                          <select value={editVat} onChange={(e) => setEditVat(e.target.value)} className="w-full mt-0.5 bg-[#0b090a] border border-[#2b272a] rounded-xl px-2.5 py-2 text-xs font-mono">
                            <option value="0">0%</option>
                            <option value="5">5%</option>
                            <option value="10">10%</option>
                          </select>
                        </div>
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <div>
                          <label className="text-[10px] text-[#adb5bd] font-bold">COST (BD)</label>
                          <input type="number" step="0.001" inputMode="decimal" value={editCost} onChange={(e) => setEditCost(e.target.value)} className="w-full mt-0.5 bg-[#0b090a] border border-[#2b272a] rounded-xl px-3 py-2 text-sm font-mono" />
                        </div>
                        <div>
                          <label className="text-[10px] text-[#adb5bd] font-bold flex justify-between">
                            <span>SELL (BD)</span>
                            {editMarginPct && <span className="text-emerald-300">{editMarginPct}%</span>}
                          </label>
                          <input type="number" step="0.001" inputMode="decimal" value={editPrice} onChange={(e) => setEditPrice(e.target.value)} className="w-full mt-0.5 bg-[#0b090a] border border-[#2b272a] rounded-xl px-3 py-2 text-sm font-mono" />
                        </div>
                      </div>
                      <div className="flex gap-1.5">
                        {[20, 25, 30].map((pct) => (
                          <button
                            key={pct}
                            type="button"
                            onClick={() => {
                              const c = Number(editCost || 0);
                              if (c > 0) setEditPrice(r3(c * (1 + pct / 100)).toFixed(3));
                            }}
                            className="flex-1 py-1.5 rounded-lg bg-[#221f21] border border-[#383336] text-[10px] font-bold text-emerald-300 cursor-pointer"
                          >
                            +{pct}%
                          </button>
                        ))}
                      </div>
                      <div>
                        <label className="text-[10px] text-[#adb5bd] font-bold">STOCK QTY</label>
                        <div className="flex items-center gap-2 mt-0.5">
                          <button type="button" onClick={() => setEditStock(String(Math.max(0, Number(editStock || 0) - 1)))} className="p-2 rounded-xl bg-[#221f21] border border-[#383336] cursor-pointer"><Minus size={14} /></button>
                          <input type="number" inputMode="decimal" value={editStock} onChange={(e) => setEditStock(e.target.value)} className="flex-1 text-center bg-[#0b090a] border border-[#2b272a] rounded-xl py-2 text-sm font-mono font-black" />
                          <button type="button" onClick={() => setEditStock(String(Number(editStock || 0) + 1))} className="p-2 rounded-xl bg-[#221f21] border border-[#383336] cursor-pointer"><Plus size={14} /></button>
                          <button type="button" onClick={() => setEditStock(String(Number(editStock || 0) + 12))} className="px-2.5 py-2 rounded-xl bg-[#221f21] border border-[#383336] text-[11px] font-mono font-bold cursor-pointer">+12</button>
                        </div>
                      </div>
                      <div className="flex gap-2 pt-1">
                        <button type="button" onClick={() => setEditMode(false)} className="px-4 py-2.5 rounded-xl bg-[#221f21] border border-[#383336] text-xs font-bold cursor-pointer">
                          Cancel
                        </button>
                        <button type="button" disabled={savingEdit} onClick={() => void handleSaveInspectEdit()} className="flex-1 py-2.5 rounded-xl bg-emerald-500 text-[#052e16] text-xs font-black cursor-pointer disabled:opacity-50">
                          {savingEdit ? 'Saving...' : 'Save Changes'}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })()}

            {/* UNKNOWN BARCODE AUTO-FILL SHEET */}
            {unknown && (
              <div className="bg-[#161416] border border-amber-500/40 rounded-2xl p-4 space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="text-xs font-black text-amber-300 flex items-center gap-1.5">
                      <PackagePlus size={14} /> New Barcode Detected
                    </div>
                    <div className="text-xs font-mono text-white break-all mt-0.5">{unknown.code}</div>
                  </div>
                  <button type="button" onClick={() => setUnknown(null)} className="text-[#adb5bd] cursor-pointer"><X size={16} /></button>
                </div>

                {/* GS1/GCC PILLS */}
                {unknown.meta && (
                  <div className="flex flex-wrap gap-1.5 text-[10px] font-bold">
                    <span className="px-2 py-0.5 rounded-full bg-blue-500/15 border border-blue-500/40 text-blue-300">{unknown.meta.standard}</span>
                    {unknown.meta.origin?.country && (
                      <span className="px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300">
                        {unknown.meta.origin.isGcc ? 'GCC: ' : ''}{unknown.meta.origin.country}
                      </span>
                    )}
                    {unknown.meta.expiryDate && (
                      <span className="px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-500/40 text-amber-300">EXP {unknown.meta.expiryDate}</span>
                    )}
                    {unknown.meta.cartonCount && (
                      <span className="px-2 py-0.5 rounded-full bg-purple-500/15 border border-purple-500/40 text-purple-300">×{unknown.meta.cartonCount}</span>
                    )}
                  </div>
                )}

                {/* PACK PHOTO + PIPELINE STATUS */}
                <div className="flex items-center gap-3 bg-[#0b090a] border border-[#2b272a] rounded-xl p-2.5">
                  {unkImg ? (
                    <img src={unkImg} alt="Pack" className="w-14 h-14 rounded-lg object-cover bg-white shrink-0" />
                  ) : (
                    <div className="w-14 h-14 rounded-lg bg-[#161416] border border-dashed border-[#383336] flex items-center justify-center text-[#6c757d] shrink-0">
                      <Camera size={20} />
                    </div>
                  )}
                  <div className="flex-1 min-w-0 space-y-1">
                    <div className="text-[10px] font-bold flex items-center gap-1.5 text-[#ced4da]">
                      <Globe size={11} className="text-blue-400" />
                      {unkLookup === 'LOADING' ? 'Checking OpenFoodFacts...' : unkLookup === 'FOUND' ? 'Auto-filled!' : 'Not in global DB — use AI photo'}
                    </div>
                    <input
                      ref={packPhotoRef}
                      type="file"
                      accept="image/*"
                      capture="environment"
                      className="hidden"
                      onChange={(e) => void handlePackPhotoAi(e.target.files?.[0] || null)}
                    />
                    <button
                      type="button"
                      disabled={unkAiBusy}
                      onClick={() => packPhotoRef.current?.click()}
                      className="w-full py-1.5 rounded-lg bg-indigo-500/20 border border-indigo-500/40 text-indigo-200 text-[11px] font-black flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      <Sparkles size={12} /> {unkAiBusy ? 'Reading Pack...' : 'Snap Pack Photo → AI Fill'}
                    </button>
                  </div>
                </div>

                {/* INLINE FROM-YOUR-BILLS & NO-BARCODE CATALOG MATCHER */}
                <div className="bg-[#0b090a] border border-amber-500/40 rounded-xl p-2.5 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="text-[10px] font-black text-amber-300 uppercase flex items-center gap-1">
                      <Receipt size={11} /> Link from Bill / No-Barcode
                    </div>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => setUnkBillScope('BILL')}
                        className={`px-2 py-0.5 rounded-md text-[9px] font-black cursor-pointer ${unkBillScope === 'BILL' ? 'bg-amber-500 text-[#1a1200]' : 'bg-[#161416] text-[#adb5bd]'}`}
                      >
                        Bills ({pendingBillLines.length})
                      </button>
                      <button
                        type="button"
                        onClick={() => setUnkBillScope('CATALOG')}
                        className={`px-2 py-0.5 rounded-md text-[9px] font-black cursor-pointer ${unkBillScope === 'CATALOG' ? 'bg-sky-500 text-[#042333]' : 'bg-[#161416] text-[#adb5bd]'}`}
                      >
                        No-BC
                      </button>
                    </div>
                  </div>
                  <div className="relative">
                    <Search size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[#adb5bd]" />
                    <input
                      value={unkBillQuery}
                      onChange={(e) => setUnkBillQuery(e.target.value)}
                      placeholder={unkBillScope === 'BILL' ? 'Search bill item or supplier...' : 'Search no-barcode catalog SKU...'}
                      className="w-full bg-[#161416] border border-[#2b272a] rounded-lg pl-7 pr-7 py-1.5 text-[11px] outline-none"
                    />
                    {unkBillQuery && (
                      <button type="button" onClick={() => setUnkBillQuery('')} className="absolute right-2 top-1/2 -translate-y-1/2 text-[#adb5bd] cursor-pointer">
                        <X size={12} />
                      </button>
                    )}
                  </div>
                  {selectedBillLine && (
                    <div className="bg-emerald-500/15 border border-emerald-500/45 rounded-lg px-2.5 py-1.5 flex items-center justify-between gap-2 text-[10px]">
                      <div className="min-w-0">
                        <div className="font-black text-emerald-200 truncate">✓ Linked: {selectedBillLine.productName}</div>
                        <div className="text-[9px] text-emerald-300/80 truncate">
                          {selectedBillLine.supplierName || 'Supplier'} · Inv #{selectedBillLine.supplierInvoiceNo || '-'}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => { setSelectedBillLine(null); setUnkPackDiv(1); setUnkBillRawCost(0); setUnkBillRawQty(0); }}
                        className="text-[9px] font-bold text-rose-300 shrink-0 cursor-pointer"
                      >
                        Clear
                      </button>
                    </div>
                  )}
                  {unkBillScope === 'BILL' ? (
                    unkSuggestedBills.length === 0 ? (
                      <div className="text-[10px] text-[#6c757d] text-center py-1.5">
                        {pendingBillLines.length === 0 ? 'No unlinked bill items waiting.' : 'No bill item matches your search.'}
                      </div>
                    ) : (
                      <div className="space-y-1 max-h-36 overflow-y-auto">
                        {unkSuggestedBills.map(({ ln, score }) => {
                          const isPicked = selectedBillLine?.id === ln.id;
                          return (
                            <button
                              key={ln.id}
                              type="button"
                              onClick={() => applyPendingBillLine(ln)}
                              className={`w-full px-2.5 py-1.5 rounded-lg border text-left flex items-center justify-between gap-2 cursor-pointer ${
                                isPicked ? 'bg-emerald-500/20 border-emerald-400' : score >= 50 ? 'bg-amber-500/10 border-amber-500/40' : 'bg-[#161416] border-[#2b272a]'
                              }`}
                            >
                              <div className="min-w-0">
                                <div className="text-[10.5px] font-bold text-white truncate flex items-center gap-1">
                                  {score >= 50 && <span className="text-[8px] px-1 rounded bg-amber-500 text-[#1a1200] font-black">MATCH</span>}
                                  <span className="truncate">{ln.productName}</span>
                                </div>
                                <div className="text-[9px] text-[#adb5bd] truncate">
                                  {ln.supplierName || 'No Supplier'} · Qty {ln.qty}{ln.supplierInvoiceNo ? ` · #${ln.supplierInvoiceNo}` : ''}
                                </div>
                              </div>
                              <div className="text-right shrink-0 font-mono text-[10px] font-black text-amber-300">
                                {bd(Number(ln.effectiveUnitCost || ln.unitCost || 0))}
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    )
                  ) : (
                    unkNoBarcodeCatalog.length === 0 ? (
                      <div className="text-[10px] text-[#6c757d] text-center py-1.5">No unbarcoded catalog SKUs found.</div>
                    ) : (
                      <div className="space-y-1 max-h-36 overflow-y-auto">
                        {unkNoBarcodeCatalog.map((p) => (
                          <button
                            key={p.id}
                            type="button"
                            onClick={() => {
                              setSelectedBillLine(null);
                              setUnkTab('ALIAS');
                              setUnkAliasResults([p]);
                              setUnkAliasTargetId(String(p.id));
                              setUnkAliasMult('1');
                              showToast(`Selected "${p.name}" — tap Bind Carton Alias`, 'info');
                            }}
                            className="w-full px-2.5 py-1.5 rounded-lg border bg-[#161416] border-[#2b272a] text-left flex items-center justify-between gap-2 cursor-pointer"
                          >
                            <div className="min-w-0">
                              <div className="text-[10.5px] font-bold text-white truncate">{p.name}</div>
                              <div className="text-[9px] text-[#adb5bd]">Qty {Number(p.stockQuantity ?? 0)} · {p.category || 'Item'}</div>
                            </div>
                            <span className="text-[9px] font-black text-sky-300 shrink-0">Attach BC</span>
                          </button>
                        ))}
                      </div>
                    )
                  )}
                </div>

                {/* CREATE / ALIAS TOGGLE */}
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setUnkTab('CREATE')}
                    className={`py-2 rounded-xl text-xs font-black border cursor-pointer ${unkTab === 'CREATE' ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300' : 'bg-[#0b090a] border-[#2b272a] text-[#adb5bd]'}`}
                  >
                    New SKU
                  </button>
                  <button
                    type="button"
                    onClick={() => setUnkTab('ALIAS')}
                    className={`py-2 rounded-xl text-xs font-black border cursor-pointer ${unkTab === 'ALIAS' ? 'bg-amber-500/20 border-amber-500/50 text-amber-300' : 'bg-[#0b090a] border-[#2b272a] text-[#adb5bd]'}`}
                  >
                    Carton Alias
                  </button>
                </div>

                {unkTab === 'CREATE' ? (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between bg-[#0b090a] border border-sky-500/35 rounded-xl px-2.5 py-1.5">
                      <div className="text-[10px] font-black text-sky-200">
                        {captureMode ? 'Worker Capture Mode (No Cost/Price)' : 'Full Entry Mode'}
                      </div>
                      <button
                        type="button"
                        onClick={() => setCaptureMode((v) => !v)}
                        className={`px-2 py-0.5 rounded-md text-[9.5px] font-black cursor-pointer ${
                          captureMode ? 'bg-sky-500 text-[#042333]' : 'bg-[#1a1719] text-[#adb5bd]'
                        }`}
                      >
                        {captureMode ? 'ON' : 'Worker Mode'}
                      </button>
                    </div>
                    <input value={unkName} onChange={(e) => setUnkName(e.target.value)} placeholder="Product Name" className="w-full bg-[#0b090a] border border-[#2b272a] rounded-xl px-3 py-2.5 text-sm" />
                    {captureMode ? (
                      <>
                        <div className="grid grid-cols-2 gap-2">
                          <select value={unkCategory} onChange={(e) => setUnkCategory(e.target.value)} className="bg-[#0b090a] border border-[#2b272a] rounded-xl px-2.5 py-2.5 text-xs">
                            {CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
                          </select>
                          <input type="number" inputMode="decimal" value={unkStock} onChange={(e) => setUnkStock(e.target.value)} placeholder="Shelf Qty" className="bg-[#0b090a] border border-[#2b272a] rounded-xl px-2.5 py-2.5 text-xs font-mono" />
                        </div>
                        <div className="flex flex-wrap gap-1">
                          {['Chiller', 'Freezer', 'Drinks', 'Snacks', 'Rack A', 'Counter'].map((z) => (
                            <button
                              key={z}
                              type="button"
                              onClick={() => setUnkShelfZone(unkShelfZone === z ? '' : z)}
                              className={`px-2 py-1 rounded-lg border text-[10px] font-black cursor-pointer ${
                                unkShelfZone === z ? 'bg-sky-500 border-sky-400 text-[#042333]' : 'bg-[#0b090a] border-[#2b272a] text-[#ced4da]'
                              }`}
                            >
                              {z}
                            </button>
                          ))}
                        </div>
                        <input type="number" step="0.001" inputMode="decimal" value={unkPriceHint} onChange={(e) => setUnkPriceHint(e.target.value)} placeholder="Optional Sticker Hint (BD)" className="w-full bg-[#0b090a] border border-amber-500/35 rounded-xl px-3 py-2 text-xs font-mono" />
                      </>
                    ) : (
                    <>
                    <select value={unkDistributorId} onChange={(e) => setUnkDistributorId(e.target.value)} className="w-full bg-[#0b090a] border border-[#2b272a] rounded-xl px-2.5 py-2.5 text-xs">
                      <option value="">-- No Supplier (Choose Optional) --</option>
                      {distributors.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                    </select>
                    <div className="grid grid-cols-2 gap-2">
                      <select value={unkCategory} onChange={(e) => setUnkCategory(e.target.value)} className="bg-[#0b090a] border border-[#2b272a] rounded-xl px-2.5 py-2.5 text-xs">
                        {CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
                      </select>
                      <select value={unkVat} onChange={(e) => setUnkVat(e.target.value)} className="bg-[#0b090a] border border-[#2b272a] rounded-xl px-2.5 py-2.5 text-xs font-mono">
                        <option value="0">VAT 0%</option>
                        <option value="5">VAT 5%</option>
                        <option value="10">VAT 10%</option>
                      </select>
                    </div>
                    <div className="grid grid-cols-3 gap-2">
                      <input type="number" step="0.001" inputMode="decimal" value={unkCost} onChange={(e) => setUnkCost(e.target.value)} placeholder="Cost" className="bg-[#0b090a] border border-[#2b272a] rounded-xl px-2.5 py-2.5 text-xs font-mono" />
                      <input type="number" step="0.001" inputMode="decimal" value={unkPrice} onChange={(e) => setUnkPrice(e.target.value)} placeholder="Sell" className="bg-[#0b090a] border border-[#2b272a] rounded-xl px-2.5 py-2.5 text-xs font-mono" />
                      <input type="number" inputMode="decimal" value={unkStock} onChange={(e) => setUnkStock(e.target.value)} placeholder="Qty" className="bg-[#0b090a] border border-[#2b272a] rounded-xl px-2.5 py-2.5 text-xs font-mono" />
                    </div>
                    </>
                    )}
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {selectedBillLine && (
                        <>
                          {[1, 6, 12, 24].map((div) => (
                            <button
                              key={`div-${div}`}
                              type="button"
                              onClick={() => applyPackDivider(div)}
                              className={`px-2 py-1 rounded-lg border text-[10px] font-black cursor-pointer ${
                                unkPackDiv === div
                                  ? 'bg-purple-500 border-purple-400 text-white'
                                  : 'bg-[#0b090a] border-purple-500/35 text-purple-200'
                              }`}
                            >
                              {div === 1 ? '1pc' : `÷${div}`}
                            </button>
                          ))}
                        </>
                      )}
                      {[20, 25, 30].map((pct) => (
                        <button
                          key={pct}
                          type="button"
                          onClick={() => {
                            const c = Number(unkCost || 0);
                            if (c > 0) setUnkPrice(r3(c * (1 + pct / 100)).toFixed(3));
                          }}
                          className="px-2.5 py-1 rounded-lg bg-[#221f21] border border-[#383336] text-[10px] font-bold text-emerald-300 cursor-pointer"
                        >
                          +{pct}%
                        </button>
                      ))}
                      {unkMarginPct && <span className="ml-auto text-[11px] font-mono font-bold text-emerald-300">Margin {unkMarginPct}%</span>}
                    </div>
                  </div>
                ) : (
                  <div className="space-y-2">
                    <input value={unkAliasSearch} onChange={(e) => void handleUnkAliasSearch(e.target.value)} placeholder="Search existing single-piece SKU..." className="w-full bg-[#0b090a] border border-[#2b272a] rounded-xl px-3 py-2.5 text-xs" />
                    {unkAliasResults.length > 0 && (
                      <select value={unkAliasTargetId} onChange={(e) => setUnkAliasTargetId(e.target.value)} className="w-full bg-[#0b090a] border border-[#2b272a] rounded-xl px-2.5 py-2.5 text-xs">
                        {unkAliasResults.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.barcode})</option>)}
                      </select>
                    )}
                    <div className="flex items-center gap-1.5">
                      {[1, 6, 12, 24].map((m) => (
                        <button key={m} type="button" onClick={() => setUnkAliasMult(String(m))} className={`px-2.5 py-1.5 rounded-lg text-[11px] font-mono border cursor-pointer ${unkAliasMult === String(m) ? 'bg-amber-500/20 border-amber-500/50 text-amber-300' : 'bg-[#0b090a] border-[#2b272a]'}`}>
                          ×{m}
                        </button>
                      ))}
                      <input type="number" value={unkAliasMult} onChange={(e) => setUnkAliasMult(e.target.value)} className="w-16 bg-[#0b090a] border border-[#2b272a] rounded-lg px-2 py-1.5 text-xs font-mono" />
                    </div>
                  </div>
                )}

                <button
                  type="button"
                  disabled={unkSaving}
                  onClick={() => void handleSubmitUnknown()}
                  className="w-full py-3 rounded-xl bg-emerald-500 text-[#052e16] text-sm font-black cursor-pointer disabled:opacity-50"
                >
                  {unkSaving ? 'Saving...' : selectedBillLine ? `Save & Link Bill Item${unkPackDiv > 1 ? ` (÷${unkPackDiv})` : ''}` : unkTab === 'ALIAS' ? 'Bind Carton Alias' : captureMode ? 'Save & Next (No Price) →' : 'Save New Product to POS'}
                </button>
              </div>
            )}

            {/* RECENT SCANS */}
            {!inspected && !unknown && recentScans.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-[10px] font-bold text-[#adb5bd] uppercase tracking-wider px-1">Recent Scans</div>
                <div className="bg-[#161416] border border-[#2b272a] rounded-2xl divide-y divide-[#232022] overflow-hidden">
                  {recentScans.map((s) => (
                    <button
                      key={s.code}
                      type="button"
                      onClick={() => void lookupBarcode(s.code, false)}
                      className="w-full px-3.5 py-2.5 flex items-center justify-between text-left hover:bg-[#221f21] cursor-pointer"
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-bold truncate">{s.name}</div>
                        <div className="text-[10px] font-mono text-[#adb5bd]">{s.code}</div>
                      </div>
                      <ChevronRight size={14} className="text-[#6c757d]" />
                    </button>
                  ))}
                </div>
              </div>
            )}
          </>
        )}

        {/* ══ TAB 2: ALL STOCK INSPECTION (FULL LIVE CATALOG) ════════════════ */}
        {tab === 'catalog' && (
          <div className="space-y-3">
            {/* SUMMARY CARD */}
            <div className="bg-[#161416] border border-[#2b272a] rounded-2xl p-3.5 space-y-2.5">
              <div className="flex items-center justify-between">
                <div>
                  <div className="text-sm font-black">All Stock Inspection</div>
                  <div className="text-[11px] text-[#adb5bd]">
                    {catalogLoading ? 'Refreshing catalog...' : `${catalog.length} SKUs · ${catalogStats.totalUnits} units on hand`}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void loadCatalog()}
                  className="p-2 rounded-xl bg-[#221f21] border border-[#383336] cursor-pointer"
                >
                  <RefreshCw size={14} className={catalogLoading ? 'animate-spin' : ''} />
                </button>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div className="bg-[#0b090a] border border-[#2b272a] rounded-xl px-3 py-2">
                  <div className="text-[10px] font-bold text-[#adb5bd]">STOCK COST VALUE</div>
                  <div className="text-sm font-mono font-black text-amber-300">{bd(catalogStats.totalCostValue)}</div>
                </div>
                <div className="bg-[#0b090a] border border-[#2b272a] rounded-xl px-3 py-2">
                  <div className="text-[10px] font-bold text-[#adb5bd]">RETAIL VALUE</div>
                  <div className="text-sm font-mono font-black text-emerald-300">{bd(catalogStats.totalSellValue)}</div>
                </div>
              </div>
            </div>

            {/* SEARCH BAR */}
            <div className="relative">
              <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-[#adb5bd]" />
              <input
                value={catalogQuery}
                onChange={(e) => {
                  setCatalogQuery(e.target.value);
                  setCatalogLimit(60);
                }}
                placeholder="Search name, barcode, category, supplier..."
                className="w-full bg-[#161416] border border-[#2b272a] focus:border-emerald-500/60 outline-none rounded-xl pl-9 pr-8 py-2.5 text-sm"
              />
              {catalogQuery && (
                <button
                  type="button"
                  onClick={() => setCatalogQuery('')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#adb5bd] cursor-pointer"
                >
                  <X size={15} />
                </button>
              )}
            </div>

            {/* FILTER CHIPS */}
            <div className="flex gap-1.5 overflow-x-auto pb-1 no-scrollbar">
              {([
                { key: 'all', label: `All (${catalog.length})` },
                { key: 'newest', label: `New` },
                { key: 'lowStock', label: `Zero/Neg (${catalogStats.lowStockCount})` },
                { key: 'noCost', label: `No Cost (${catalogStats.noCostCount})` },
                { key: 'noPhoto', label: `No Photo (${catalogStats.noPhotoCount})` },
                { key: 'noSupplier', label: `No Supplier (${catalogStats.noSupplierCount})` },
                { key: 'lowMargin', label: `Low Margin (${catalogStats.lowMarginCount})` }
              ] as Array<{ key: CatalogFilterKey; label: string }>).map((chip) => (
                <button
                  key={chip.key}
                  type="button"
                  onClick={() => {
                    setCatalogFilter(chip.key);
                    setCatalogLimit(60);
                  }}
                  className={`px-3 py-1.5 rounded-full text-[11px] font-bold whitespace-nowrap border cursor-pointer shrink-0 ${
                    catalogFilter === chip.key
                      ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300'
                      : 'bg-[#161416] border-[#2b272a] text-[#ced4da]'
                  }`}
                >
                  {chip.label}
                </button>
              ))}
            </div>

            {/* SORT CHIPS */}
            <div className="flex items-center justify-between gap-2 text-[10px]">
              <span className="text-[#adb5bd] font-bold">{filteredCatalog.length} shown</span>
              <div className="flex gap-1">
                {([
                  { key: 'newest', label: 'Newest' },
                  { key: 'name', label: 'A–Z' },
                  { key: 'stockAsc', label: 'Stock ↑' },
                  { key: 'priceDesc', label: 'Price ↓' }
                ] as Array<{ key: CatalogSortKey; label: string }>).map((s) => (
                  <button
                    key={s.key}
                    type="button"
                    onClick={() => setCatalogSort(s.key)}
                    className={`px-2 py-1 rounded-lg font-bold border cursor-pointer ${
                      catalogSort === s.key
                        ? 'bg-[#2b272a] border-emerald-500/40 text-emerald-300'
                        : 'bg-[#161416] border-[#2b272a] text-[#adb5bd]'
                    }`}
                  >
                    {s.label}
                  </button>
                ))}
              </div>
            </div>

            {/* PRODUCT LIST */}
            <div className="space-y-2">
              {catalogLoading && catalog.length === 0 ? (
                <div className="text-center text-xs text-[#adb5bd] py-8">Loading all store products...</div>
              ) : filteredCatalog.length === 0 ? (
                <div className="text-center text-xs text-[#adb5bd] py-8 bg-[#161416] border border-[#2b272a] rounded-2xl">
                  No products match this filter.
                </div>
              ) : (
                filteredCatalog.slice(0, catalogLimit).map((p) => {
                  const qty = Number(p.stockQuantity ?? 0);
                  const cost = Number(p.purchasePrice ?? p.unitCost ?? 0);
                  const sell = Number(p.sellingPrice ?? p.price ?? 0);
                  const margin = cost > 0 && sell > 0 ? ((sell - cost) / sell) * 100 : null;
                  const isJustAdded = recentlyAddedIds.has(String(p.id));
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => {
                        setUnknown(null);
                        setInspected({ product: p });
                        populateEditFields(p);
                        setEditMode(false);
                        setShowAddAlias(false);
                        setTab('scan');
                      }}
                      className={`w-full text-left bg-[#161416] border rounded-2xl p-3 flex items-center gap-3 active:scale-[0.99] transition cursor-pointer ${
                        isJustAdded ? 'border-emerald-500/70' : 'border-[#2b272a]'
                      }`}
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex items-center gap-1.5">
                          <span className="text-xs font-black truncate">{p.name}</span>
                          {isJustAdded && (
                            <span className="px-1.5 py-0.5 rounded bg-emerald-500 text-[#052e16] text-[9px] font-black shrink-0">
                              NEW
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-mono text-[#adb5bd]">
                          <span>{p.barcode || p.id}</span>
                          <span>·</span>
                          <span>{p.category || 'General'}</span>
                          <span>·</span>
                          <span className={p.distributorId && supplierNameById.has(String(p.distributorId)) ? 'text-sky-300 font-sans' : 'text-amber-300/90 font-sans font-bold'}>
                            {p.distributorId && supplierNameById.has(String(p.distributorId))
                              ? supplierNameById.get(String(p.distributorId))
                              : 'No Supplier'}
                          </span>
                          {margin !== null && (
                            <span className={margin >= 20 ? 'text-emerald-300' : margin >= 10 ? 'text-amber-300' : 'text-rose-400'}>
                              {margin.toFixed(0)}%
                            </span>
                          )}
                          {cost <= 0 && <span className="text-rose-400 font-sans font-bold">No Cost</span>}
                        </div>
                      </div>
                      <div className="text-right shrink-0 space-y-0.5">
                        <div className="text-xs font-mono font-black text-emerald-300">{sell.toFixed(3)}</div>
                        <div className={`text-[10px] font-mono font-bold ${
                          p.stockCountStatus === 'UNCOUNTED' && qty <= 0
                            ? 'text-amber-300'
                            : qty <= 0
                              ? 'text-rose-400'
                              : 'text-[#ced4da]'
                        }`}>
                          {p.stockCountStatus === 'UNCOUNTED' && qty <= 0 ? '? Uncounted' : `Qty ${qty}`}
                        </div>
                        <div className="text-[10px] font-mono text-amber-300/90">
                          {cost > 0 ? cost.toFixed(3) : '—'}
                        </div>
                      </div>
                    </button>
                  );
                })
              )}
              {filteredCatalog.length > catalogLimit && (
                <button
                  type="button"
                  onClick={() => setCatalogLimit((n) => n + 60)}
                  className="w-full py-2.5 rounded-xl bg-[#161416] border border-[#2b272a] text-xs font-bold text-emerald-300 cursor-pointer"
                >
                  Show more ({filteredCatalog.length - catalogLimit} remaining)
                </button>
              )}
            </div>
          </div>
        )}

        {/* ══ TAB 2: STOCK IN (Bill Photo Upload + Pending Inbox — Phase 2 builds rapid GRN) ══ */}
        {tab === 'stockin' && (
          <div className="space-y-3">
            <div className="bg-[#161416] border border-[#2b272a] rounded-2xl p-4 space-y-3">
              <div className="flex items-center justify-between">
                <div>
                  <div className="text-sm font-black">Snap Supplier Bill</div>
                  <div className="text-[11px] text-[#adb5bd]">Uploads to Lenovo + R2 cloud mirror for OCR</div>
                </div>
                <button type="button" onClick={() => void refreshSecondaryData()} className="p-2 rounded-xl bg-[#221f21] cursor-pointer">
                  <RefreshCw size={14} className={dataLoading ? 'animate-spin' : ''} />
                </button>
              </div>
              <input
                ref={billInputRef}
                type="file"
                accept="image/*"
                capture="environment"
                className="hidden"
                onChange={(e) => void handleBillUpload(e.target.files?.[0] || null)}
              />
              <input
                ref={billMultiInputRef}
                type="file"
                accept="image/*"
                multiple
                className="hidden"
                onChange={(e) => void handleBillUpload(e.target.files)}
              />
              <div className="grid grid-cols-3 gap-2">
                <button
                  type="button"
                  disabled={billUploading}
                  onClick={() => billInputRef.current?.click()}
                  className="col-span-2 py-3.5 rounded-xl bg-emerald-500 text-[#052e16] text-sm font-black flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                >
                  <Upload size={16} /> {billUploading ? 'Uploading...' : 'Snap Bill Photo'}
                </button>
                <button
                  type="button"
                  disabled={billUploading}
                  onClick={() => billMultiInputRef.current?.click()}
                  className="py-3.5 rounded-xl bg-[#221f21] border border-[#383336] text-xs font-black text-emerald-300 flex items-center justify-center gap-1 cursor-pointer disabled:opacity-50"
                >
                  + Multi
                </button>
              </div>
              <div className="text-[10px] text-emerald-300 bg-emerald-500/10 border border-emerald-500/30 rounded-xl px-3 py-2">
                Snap Page 1 (or tap <b>+ Multi</b> for 2–6 pages). Inside the workbench tap <b>+ Snap</b> or <b>+ Files</b> to add more pages and <b>Scan All</b>.
              </div>
            </div>

            <div className="bg-[#161416] border border-[#2b272a] rounded-2xl p-3.5 space-y-2">
              <div className="text-xs font-black">Pending Bills Inbox ({pendingBills.length})</div>
              {pendingBills.length === 0 ? (
                <div className="text-xs text-[#adb5bd] py-4 text-center">No pending bills waiting.</div>
              ) : (
                pendingBills.slice(0, 20).map((b: any) => {
                  const thumb = b.imageUrl
                    ? (String(b.imageUrl).startsWith('http') ? b.imageUrl : `${base}${b.imageUrl}`)
                    : `${base}/api/stock-in/bills/${encodeURIComponent(b.id)}/image`;
                  return (
                    <button
                      key={b.id}
                      type="button"
                      onClick={() => { setWorkbenchPages([b]); setWorkbenchBill(b); }}
                      className="w-full text-left bg-[#0b090a] border border-[#2b272a] hover:border-emerald-500/50 rounded-xl p-2 flex items-center gap-2.5 cursor-pointer"
                    >
                      <img
                        src={thumb}
                        alt=""
                        className="w-11 h-11 rounded-lg object-cover bg-black border border-[#2b272a] shrink-0"
                        onError={(e) => { (e.currentTarget as HTMLImageElement).style.opacity = '0.2'; }}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-bold truncate">{b.fileName || b.id}</div>
                        <div className="text-[10px] text-[#adb5bd]">{b.sourceDevice || b.source || 'UPLOAD'} · {b.ocrStatus || 'PENDING'}</div>
                      </div>
                      <span className="px-2 py-1 rounded-lg bg-emerald-500/15 border border-emerald-500/40 text-[9px] font-black text-emerald-300 shrink-0">
                        Open GRN
                      </span>
                    </button>
                  );
                })
              )}
            </div>

            {/* RECENT GRN BILLS (EDIT MISTAKES ANYTIME) */}
            <div className="bg-[#161416] border border-sky-500/35 rounded-2xl p-3.5 space-y-2">
              <div className="flex items-center justify-between">
                <div className="text-xs font-black text-sky-200">Recent GRN Bills ({recentGrns.length})</div>
                <div className="text-[9px] text-[#adb5bd]">Tap Edit to fix mistakes</div>
              </div>
              {recentGrns.length === 0 ? (
                <div className="text-xs text-[#adb5bd] py-3 text-center">No GRN bills yet.</div>
              ) : (
                recentGrns.slice(0, 10).map((g: any) => (
                  <div key={g.id} className="bg-[#0b090a] border border-[#2b272a] rounded-xl px-2.5 py-2 flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-xs font-bold truncate">
                        {g.supplierName || 'Supplier'} · #{g.supplierInvoiceNo || String(g.id).slice(-6)}
                      </div>
                      <div className="text-[10px] text-[#adb5bd]">
                        {g.invoiceDate || String(g.createdAt || '').slice(0, 10)} · BD {Number(g.declaredInvoiceTotal || 0).toFixed(3)} · <span className={g.status === 'POSTED' ? 'text-emerald-300 font-bold' : 'text-amber-300 font-bold'}>{g.status}</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        void (async () => {
                          const res = await fetch(`${base}/api/stock-in/grn/${encodeURIComponent(g.id)}`);
                          const d = await res.json().catch(() => ({}));
                          if (!res.ok || !d?.grn) {
                            showToast(d?.error || 'Could not load bill', 'error');
                            return;
                          }
                          setEditingGrn(d.grn);
                          setWorkbenchPages(Array.isArray(d.grn.attachments) ? d.grn.attachments : []);
                          setWorkbenchBill((Array.isArray(d.grn.attachments) && d.grn.attachments[0]) || { id: d.grn.id, fileName: d.grn.supplierInvoiceNo || d.grn.id });
                        })();
                      }}
                      className="px-2.5 py-1.5 rounded-lg bg-sky-500/20 border border-sky-500/40 text-sky-200 text-[10px] font-black shrink-0 cursor-pointer"
                    >
                      Edit
                    </button>
                  </div>
                ))
              )}
            </div>

            {/* NEEDS BARCODE (STAGED BILL LINES → 1-TAP SELF-LEARNING LINK) */}
            <div className="bg-[#161416] border border-amber-500/35 rounded-2xl p-3.5 space-y-2">
              <div className="flex items-center justify-between">
                <div className="text-xs font-black text-amber-200">Needs Barcode ({pendingBillLines.length})</div>
                <div className="text-[9px] text-[#adb5bd]">Link once → auto-matches forever</div>
              </div>
              {pendingBillLines.length === 0 ? (
                <div className="text-xs text-[#adb5bd] py-3 text-center">All bill items are linked to barcodes!</div>
              ) : (
                pendingBillLines.slice(0, 25).map((ln: any) => (
                  <button
                    key={ln.id}
                    type="button"
                    onClick={() => {
                      setLinkingLine(ln);
                      setLinkBarcode(ln.barcode || '');
                      setLinkPack(String(ln.multiplier || 1));
                      setLinkSellPrice('');
                    }}
                    className="w-full text-left bg-[#0b090a] border border-[#2b272a] hover:border-amber-500/50 rounded-xl p-2.5 flex items-center justify-between gap-2 cursor-pointer"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-bold truncate">{ln.productName}</div>
                      <div className="text-[10px] text-[#adb5bd] truncate">
                        {ln.supplierName || 'Supplier'} {ln.supplierInvoiceNo ? `#${ln.supplierInvoiceNo}` : ''} · Qty {ln.qty} · {bd(Number(ln.effectiveUnitCost || ln.unitCost || 0))}
                      </div>
                    </div>
                    <span className="px-2 py-1 rounded-lg bg-amber-500/15 border border-amber-500/40 text-[9px] font-black text-amber-300 shrink-0">
                      Link Barcode
                    </span>
                  </button>
                ))
              )}
            </div>
          </div>
        )}

        {/* ══ TAB 3: AUDIT (Live Catalog Health & Expiry Radar) ═══════════════ */}
        {tab === 'audit' && (
          <div className="space-y-3">
            <div className="bg-[#161416] border border-[#2b272a] rounded-2xl p-4">
              <div className="flex items-center justify-between mb-3">
                <div>
                  <div className="text-sm font-black">Catalog Health</div>
                  <div className="text-[11px] text-[#adb5bd]">{health ? `${health.totalProducts} SKUs live` : 'Loading...'}</div>
                </div>
                <div className="text-2xl font-mono font-black text-emerald-300">
                  {health ? `${health.score}%` : '—'}
                </div>
              </div>
              <div className="grid grid-cols-3 gap-2">
                {[
                  { key: 'missingCost', label: 'No Cost', val: health?.counts?.missingCost ?? 0, tone: 'rose' },
                  { key: 'lowMargin', label: 'Low Margin', val: health?.counts?.lowMargin ?? 0, tone: 'orange' },
                  { key: 'negativeOrZeroStock', label: 'Zero/Neg Stock', val: health?.counts?.negativeOrZeroStock ?? 0, tone: 'blue' }
                ].map((c) => (
                  <button
                    key={c.key}
                    type="button"
                    onClick={() => setAuditFilter(c.key)}
                    className={`p-2.5 rounded-xl border text-left cursor-pointer ${
                      auditFilter === c.key ? 'bg-emerald-500/15 border-emerald-500/50' : 'bg-[#0b090a] border-[#2b272a]'
                    }`}
                  >
                    <div className="text-[10px] text-[#adb5bd] font-bold">{c.label}</div>
                    <div className="text-lg font-mono font-black">{c.val}</div>
                  </button>
                ))}
              </div>
            </div>

            {/* EXPIRY RADAR PREVIEW */}
            <div className="bg-[#161416] border border-[#2b272a] rounded-2xl p-3.5 space-y-2">
              <div className="text-xs font-black flex items-center justify-between">
                <span>Expiry Radar (≤ 30d)</span>
                <span className="text-amber-300 font-mono">{expiryCount}</span>
              </div>
              {expiryItems.length === 0 ? (
                <div className="text-xs text-[#adb5bd] py-2">No batches expiring within 30 days.</div>
              ) : (
                expiryItems.slice(0, 6).map((b: any) => (
                  <button
                    key={b.id || b.batchId}
                    type="button"
                    onClick={() => {
                      setTab('scan');
                      void lookupBarcode(b.barcode || b.productId, false);
                    }}
                    className="w-full bg-[#0b090a] border border-[#2b272a] rounded-xl p-2.5 flex items-center justify-between text-left cursor-pointer"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-bold truncate">{b.productName || b.name}</div>
                      <div className="text-[10px] font-mono text-amber-300">EXP {b.expiryDate} · Qty {b.remainingQty ?? b.qty}</div>
                    </div>
                    <ChevronRight size={14} className="text-[#6c757d]" />
                  </button>
                ))
              )}
            </div>

            {auditList.length > 0 && (
              <div className="bg-[#161416] border border-[#2b272a] rounded-2xl p-3.5 space-y-1.5">
                <div className="text-xs font-black">Tap Item to Fix ({auditFilter})</div>
                {auditList.slice(0, 10).map((item: any) => (
                  <button
                    key={item.id || item.barcode}
                    type="button"
                    onClick={() => {
                      setTab('scan');
                      void lookupBarcode(item.barcode || item.id, false);
                    }}
                    className="w-full bg-[#0b090a] border border-[#2b272a] rounded-xl p-2.5 flex items-center justify-between text-left cursor-pointer"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-bold truncate">{item.name}</div>
                      <div className="text-[10px] font-mono text-[#adb5bd]">{item.barcode}</div>
                    </div>
                    <ChevronRight size={14} className="text-[#6c757d]" />
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* ══ TAB 4: OWNER PULSE & PHONE INSTALL GUIDE ════════════════════════ */}
        {tab === 'pulse' && (
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-2.5">
              {[
                { label: 'AP Owed', val: pulse?.supplierApOwed ?? '—' },
                { label: 'PDC Due 7d', val: pulse?.pdcDue7dCount ?? '—' },
                { label: 'Expiry Risk 7d', val: pulse?.expiryRisk7dCount ?? '—' },
                { label: 'RTV Pending', val: pulse ? bd(Number(pulse.rtvPendingValue || 0)) : '—' },
                { label: 'Tags Pending', val: pulse?.pendingTagsCount ?? '—' },
                { label: 'Open Counts', val: pulse?.openCountsCount ?? '—' }
              ].map((k) => (
                <div key={k.label} className="bg-[#161416] border border-[#2b272a] rounded-2xl p-3.5">
                  <div className="text-[10px] font-bold text-[#adb5bd]">{k.label}</div>
                  <div className="text-lg font-mono font-black text-emerald-300 mt-1">{k.val}</div>
                </div>
              ))}
            </div>

            <div className="bg-[#161416] border border-[#2b272a] rounded-2xl p-4 space-y-2 text-xs">
              <div className="font-black flex items-center gap-1.5 text-emerald-300">
                <Smartphone size={15} /> Install on iPhone & Android
              </div>
              <div className="text-[#ced4da] space-y-1 text-[11px] leading-relaxed">
                <div><strong>HTTPS URL:</strong> <span className="font-mono text-white break-all">https://askar-master.tail8d0b17.ts.net/stock</span></div>
                <div><strong>iPhone:</strong> Open in Safari → Share → <em>Add to Home Screen</em>.</div>
                <div><strong>Android:</strong> Open in Chrome → Menu (⋮) → <em>Install App</em>.</div>
              </div>
              <div className="pt-1 flex items-center gap-1.5 text-[10px] text-[#adb5bd]">
                <ShieldCheck size={13} className="text-emerald-400" />
                Tailscale VPN keeps your store data private end-to-end.
              </div>
            </div>
          </div>
        )}
      </main>

      {/* BOTTOM NAVIGATION BAR */}
      <nav className="fixed bottom-0 left-1/2 -translate-x-1/2 w-full max-w-lg z-30 bg-[#121012]/95 backdrop-blur border-t border-[#2b272a] px-1.5 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] grid grid-cols-5 gap-0.5">
        {([
          { id: 'scan', label: 'Scan', icon: ScanBarcode },
          { id: 'catalog', label: 'All Stock', icon: Boxes },
          { id: 'stockin', label: 'Stock In', icon: PackagePlus },
          { id: 'audit', label: 'Audit', icon: ClipboardCheck },
          { id: 'pulse', label: 'Pulse', icon: Activity }
        ] as Array<{ id: TabKey; label: string; icon: any }>).map((item) => {
          const Icon = item.icon;
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              className={`flex flex-col items-center justify-center py-1.5 rounded-xl transition cursor-pointer ${
                active ? 'bg-emerald-500/15 text-emerald-300' : 'text-[#adb5bd]'
              }`}
            >
              <Icon size={20} />
              <span className="text-[10px] font-bold mt-0.5">{item.label}</span>
            </button>
          );
        })}
      </nav>

      {/* LINK BILL LINE TO BARCODE SHEET (SELF-LEARNING ALIAS) */}
      {linkingLine && (
        <div className="fixed inset-0 z-[72] bg-black/85 flex flex-col justify-end">
          <div className="w-full max-w-lg mx-auto bg-[#161416] border-t border-[#2b272a] rounded-t-3xl p-4 pb-[max(1.25rem,env(safe-area-inset-bottom))] space-y-3">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="text-sm font-black truncate">{linkingLine.productName}</div>
                <div className="text-[10px] text-[#adb5bd]">
                  {linkingLine.supplierName || 'Supplier'} {linkingLine.supplierInvoiceNo ? `#${linkingLine.supplierInvoiceNo}` : ''} · Qty {linkingLine.qty} · Cost {bd(Number(linkingLine.effectiveUnitCost || linkingLine.unitCost || 0))}
                </div>
              </div>
              <button type="button" onClick={() => setLinkingLine(null)} className="p-1.5 rounded-full bg-[#221f21] cursor-pointer"><X size={15} /></button>
            </div>
            <input
              autoFocus
              value={linkBarcode}
              onChange={(e) => setLinkBarcode(e.target.value)}
              placeholder="Scan or type barcode (EAN/UPC)"
              className="w-full bg-[#0b090a] border border-[#2b272a] rounded-xl px-3 py-2.5 text-sm font-mono outline-none"
            />
            <div className="space-y-1">
              <div className="text-[10px] font-bold text-[#adb5bd]">Pack Size (divides carton cost → piece cost)</div>
              <div className="grid grid-cols-5 gap-1.5">
                {['1', '6', '12', '24', '48'].map((pk) => (
                  <button
                    key={pk}
                    type="button"
                    onClick={() => setLinkPack(pk)}
                    className={`py-2 rounded-xl text-xs font-black border cursor-pointer ${
                      linkPack === pk ? 'bg-amber-500/25 border-amber-500/60 text-amber-200' : 'bg-[#0b090a] border-[#2b272a] text-[#adb5bd]'
                    }`}
                  >
                    {pk === '1' ? '1 pc' : `×${pk}`}
                  </button>
                ))}
              </div>
            </div>
            <input
              type="number"
              step="0.001"
              value={linkSellPrice}
              onChange={(e) => setLinkSellPrice(e.target.value)}
              placeholder="Selling Price (BD, optional for new SKU)"
              className="w-full bg-[#0b090a] border border-[#2b272a] rounded-xl px-3 py-2 text-xs font-mono outline-none"
            />
            <div className="text-[10px] text-emerald-300 bg-emerald-500/10 border border-emerald-500/30 rounded-xl px-3 py-1.5">
              Piece cost: <b>{bd(Number(linkingLine.effectiveUnitCost || linkingLine.unitCost || 0) / Math.max(1, Number(linkPack || 1)))}</b> · Adds <b>{Number(linkingLine.qty || 0) * Math.max(1, Number(linkPack || 1))}</b> pc(s) &amp; saves alias forever.
            </div>
            <div className="flex gap-2">
              <button type="button" onClick={() => setLinkingLine(null)} className="px-4 py-2.5 rounded-xl bg-[#221f21] text-xs font-bold cursor-pointer">Cancel</button>
              <button
                type="button"
                disabled={linkBusy || !linkBarcode.trim()}
                onClick={async () => {
                  setLinkBusy(true);
                  try {
                    const r = await fetch(`${base}/api/stock-in/bill-lines/${encodeURIComponent(linkingLine.id)}/link`, {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({
                        barcode: linkBarcode.trim(),
                        packMultiplier: Math.max(1, Number(linkPack || 1)),
                        sellingPrice: linkSellPrice ? Number(linkSellPrice) : undefined,
                        createIfMissing: true
                      })
                    });
                    const d = await r.json();
                    if (!r.ok || !d?.success) {
                      showToast(d?.error || 'Link failed', 'error');
                      return;
                    }
                    vibrate(50);
                    showToast(
                      d.createdNew
                        ? `Created SKU & linked (+${d.addedQty} pcs)! Alias saved.`
                        : `Linked & added +${d.addedQty} pcs! Alias saved.`,
                      'success'
                    );
                    setLinkingLine(null);
                    void refreshSecondaryData();
                  } catch {
                    showToast('Server error linking barcode', 'error');
                  } finally {
                    setLinkBusy(false);
                  }
                }}
                className="flex-1 py-2.5 rounded-xl bg-emerald-500 text-[#052e16] text-xs font-black cursor-pointer disabled:opacity-50"
              >
                {linkBusy ? 'Linking...' : 'Link & Stock In'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* GRN & BILL WORKBENCH SHEET */}
      {workbenchBill && (
        <MobileGrnWorkbenchSheet
          apiBase={base}
          bill={workbenchBill}
          initialPages={workbenchPages.length > 0 ? workbenchPages : (editingGrn?.attachments?.length ? editingGrn.attachments : [workbenchBill])}
          existingGrn={editingGrn}
          pendingBills={pendingBills}
          onClose={() => { setWorkbenchBill(null); setWorkbenchPages([]); setEditingGrn(null); }}
          onPagesChanged={() => { void refreshSecondaryData(); }}
          onSaved={(msg) => {
            showToast(msg, 'success');
            setWorkbenchBill(null);
            setWorkbenchPages([]);
            setEditingGrn(null);
            void refreshSecondaryData();
          }}
          onToast={(msg, type = 'info') => showToast(msg, type)}
          onNeedManagerPin={() => {
            setShowPinModal(true);
            showToast('Unlock Manager PIN, then tap Post GRN again.', 'info');
          }}
        />
      )}

      {/* SKU PHOTO STUDIO (AUTO-FETCH + PHOTO BLITZ) */}
      {showPhotoBlitz && (
        <PhotoBlitzModal
          base={base}
          authHeaders={authHeaders}
          onNeedPin={() => setShowPinModal(true)}
          onToast={(msg, type = 'info') => showToast(msg, type)}
          onUpdated={() => void loadCatalog()}
          onClose={() => setShowPhotoBlitz(false)}
        />
      )}

      {/* OWNER ARMCHAIR PRICE DESK OVERLAY */}
      {showPriceDesk && (
        <div className="fixed inset-0 z-[80] bg-[#0b090a] flex flex-col">
          <OwnerPriceDesk
            apiBase={base}
            standalone
            onClose={() => setShowPriceDesk(false)}
            onToast={(msg, type = 'info') => showToast(msg, type)}
            onNeedManagerPin={() => {
              setShowPinModal(true);
            }}
          />
        </div>
      )}

      {/* MANAGER PIN MODAL */}
      {showPinModal && (
        <div className="fixed inset-0 z-[95] bg-black/80 flex items-center justify-center p-4">
          <form onSubmit={(e) => void handleUnlockPin(e)} className="bg-[#161416] border border-[#2b272a] rounded-2xl p-5 w-full max-w-xs space-y-3">
            <div className="flex items-center justify-between">
              <div className="text-sm font-black flex items-center gap-1.5">
                <Lock size={15} className="text-emerald-300" /> Manager PIN
              </div>
              <button type="button" onClick={() => setShowPinModal(false)} className="text-[#adb5bd] cursor-pointer"><X size={16} /></button>
            </div>
            <p className="text-[11px] text-[#adb5bd]">Unlock once for this phone session to edit prices, stock, and add SKUs.</p>
            <input
              type="password"
              inputMode="numeric"
              autoFocus
              value={pinInput}
              onChange={(e) => setPinInput(e.target.value)}
              placeholder="Enter PIN"
              className="w-full text-center tracking-[0.4em] text-lg font-mono bg-[#0b090a] border border-[#2b272a] rounded-xl py-3"
            />
            {pinError && <div className="text-[11px] text-rose-400 font-bold text-center">{pinError}</div>}
            <button
              type="submit"
              disabled={pinBusy}
              className="w-full py-2.5 rounded-xl bg-emerald-500 text-[#052e16] text-xs font-black cursor-pointer disabled:opacity-50"
            >
              {pinBusy ? 'Verifying...' : 'Unlock'}
            </button>
          </form>
        </div>
      )}
    </div>
  );
};

export default MobileStockApp;
