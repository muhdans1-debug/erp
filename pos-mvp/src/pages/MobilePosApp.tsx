import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import {
  Zap,
  Bell,
  BellOff,
  Receipt,
  Search,
  ScanBarcode,
  X,
  Plus,
  Minus,
  Trash2,
  Printer,
  MessageCircle,
  FileText,
  CreditCard,
  Banknote,
  BookOpen,
  Calendar,
  Boxes,
  CheckCircle2,
  AlertTriangle,
  Wallet,
  Paperclip,
  ArrowRight,
  PauseCircle,
  RefreshCw,
  Smartphone,
  Pencil,
  Lock
} from 'lucide-react';
import { Html5Qrcode, Html5QrcodeSupportedFormats } from 'html5-qrcode';
import {
  startAdaptiveVideoScanner,
  tryNativeMlkitScan,
  isNativeCapacitor,
  type ActiveScannerHandle
} from '../utils/adaptiveBarcodeScanner';
import { getManagerPin, setManagerSessionPin } from '../utils/authUtils';
import MobileKhataEditSheet from '../components/MobileKhataEditSheet';

interface MobilePosAppProps {
  apiBase?: string;
}

type PosTab = 'bill' | 'khata' | 'day';
type PayMode = 'CASH' | 'BENEFITPAY' | 'CARD' | 'KHATA';

interface CartLine {
  productId: string;
  name: string;
  barcode: string;
  unitPrice: number;
  vatRate: number;
  qty: number;
  imageUrl?: string;
}

interface PunchedCustomer {
  tagId?: string;
  id: string;
  name: string;
  phone?: string;
  isMess?: boolean;
  cardType?: string;
  memberCount?: number;
  members?: Array<{ id: string; name: string; balance?: number }>;
  equalSplitShare?: number;
  personalDue: number;
  messDue: number;
  salfahDue: number;
  totalDue: number;
  creditLimit: number;
  punchedAt: number;
  triggerSource?: 'SUNMI' | 'AT_COUNTER';
  beaconId?: string;
  lastTxns?: Array<{ label: string; amount: number; date: string }>;
  raw?: any;
}

const r3 = (n: number) => Number((Number(n) || 0).toFixed(3));
const bd = (n: number) => `BD ${r3(n).toFixed(3)}`;

function playTone(freq = 1040, durationMs = 70) {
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

function vibrate(ms = 60) {
  try {
    navigator.vibrate?.(ms);
  } catch {}
}

function normalizeCustomer(raw: any, tagId?: string): PunchedCustomer {
  const personal = r3(Number(raw?.personalBalance ?? raw?.personal_due ?? raw?.personalDue ?? raw?.balance ?? 0));
  const mess = r3(Number(raw?.messBalance ?? raw?.mess_due ?? raw?.messDue ?? raw?.messShareBalance ?? 0));
  const salfah = r3(Number(raw?.salfahBalance ?? raw?.salfah_due ?? raw?.salfahDue ?? 0));
  const totalRaw = raw?.totalBalance ?? raw?.totalDue ?? raw?.currentBalance;
  const total = totalRaw !== undefined ? r3(Number(totalRaw)) : r3(personal + mess + salfah);
  const limit = r3(Number(raw?.creditLimit ?? raw?.credit_limit ?? 50));
  const isMess = Boolean(raw?.isMess || raw?.card_type === 'MESS' || raw?.group_name || (raw?.mess_id && !raw?.name));
  const membersArr = Array.isArray(raw?.members) ? raw.members : [];
  const memberCount = Number(raw?.memberCount ?? membersArr.length ?? 0);
  return {
    tagId,
    id: String(raw?.id || raw?.customerId || raw?.mess_id || ''),
    name: String(raw?.name || raw?.group_name || raw?.customerName || 'Unknown Card'),
    phone: raw?.phone || raw?.mobile || raw?.whatsappNumber || '',
    isMess,
    cardType: raw?.card_type || (isMess ? 'MESS' : mess > 0 ? 'PERSONAL + MESS' : 'PERSONAL'),
    memberCount: isMess ? memberCount : undefined,
    members: isMess ? membersArr : undefined,
    equalSplitShare: isMess ? r3(Number(raw?.equalSplitShare ?? (memberCount > 0 ? total / memberCount : 0))) : undefined,
    personalDue: personal,
    messDue: mess,
    salfahDue: salfah,
    totalDue: total,
    creditLimit: limit > 0 ? limit : 50,
    punchedAt: Date.now(),
    raw
  };
}

function buildWsUrl(baseUrl: string): string {
  const clean = baseUrl.replace(/\/$/, '');
  return clean.replace(/^http:\/\//i, 'ws://').replace(/^https:\/\//i, 'wss://') + '/ws';
}

export const MobilePosApp: React.FC<MobilePosAppProps> = ({ apiBase = '' }) => {
  const base = useMemo(() => {
    const raw = String(apiBase || '').trim().replace(/\/$/, '');
    if (raw) return raw;
    if (typeof window !== 'undefined') return window.location.origin.replace(/\/$/, '');
    return '';
  }, [apiBase]);

  // Swap manifest + title for standalone install as "Askar POS"
  useEffect(() => {
    document.title = 'Askar POS';
    const manifestLink = document.querySelector('link[rel="manifest"]');
    const prevManifest = manifestLink?.getAttribute('href') || '/manifest.json';
    manifestLink?.setAttribute('href', '/mpos-manifest.json');
    const themeMeta = document.querySelector('meta[name="theme-color"]');
    const prevTheme = themeMeta?.getAttribute('content') || '#2563eb';
    themeMeta?.setAttribute('content', '#10b981');
    return () => {
      manifestLink?.setAttribute('href', prevManifest);
      themeMeta?.setAttribute('content', prevTheme);
    };
  }, []);

  // Toast
  const [toast, setToast] = useState<{ msg: string; type: 'success' | 'error' | 'info' } | null>(null);
  const toastTimer = useRef<any>(null);
  const showToast = useCallback((msg: string, type: 'success' | 'error' | 'info' = 'info') => {
    setToast({ msg, type });
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 3000);
  }, []);

  // Tabs & Header State
  const [tab, setTab] = useState<PosTab>('bill');
  const [wsLive, setWsLive] = useState(false);
  const [muted, setMuted] = useState(false);
  const mutedRef = useRef(false);
  useEffect(() => {
    mutedRef.current = muted;
  }, [muted]);

  // Catalog & Quick Tiles
  const [products, setProducts] = useState<any[]>([]);
  const [loadingProducts, setLoadingProducts] = useState(false);
  const [query, setQuery] = useState('');
  const [activeCat, setActiveCat] = useState<string>('FAST');

  // Cart & Held Bills
  const [cart, setCart] = useState<CartLine[]>([]);
  const [attachedCustomer, setAttachedCustomer] = useState<PunchedCustomer | null>(null);
  const [heldBills, setHeldBills] = useState<Array<{ id: string; label: string; lines: CartLine[]; customer: PunchedCustomer | null; at: number }>>(() => {
    try {
      const saved = localStorage.getItem('askar_mpos_held');
      return saved ? JSON.parse(saved) : [];
    } catch {
      return [];
    }
  });
  const [showHeldSheet, setShowHeldSheet] = useState(false);

  useEffect(() => {
    try {
      localStorage.setItem('askar_mpos_held', JSON.stringify(heldBills));
    } catch {}
  }, [heldBills]);

  // Camera Scanner
  const [showScanner, setShowScanner] = useState(false);
  const [mposBadge, setMposBadge] = useState('⚡ TURBO');
  const [mposNativeMode, setMposNativeMode] = useState(false);
  const mposAdaptiveRef = useRef<ActiveScannerHandle | null>(null);
  const mposVideoRef = useRef<HTMLVideoElement | null>(null);
  const scannerRef = useRef<Html5Qrcode | null>(null);
  const lastScanRef = useRef<{ code: string; at: number }>({ code: '', at: 0 });

  // Charge / Receipt Sheets
  const [showCharge, setShowCharge] = useState(false);
  const [payMode, setPayMode] = useState<PayMode>('CASH');
  const [tendered, setTendered] = useState('');
  const [discountBhd, setDiscountBhd] = useState('');
  const [checkingOut, setCheckingOut] = useState(false);
  const [receipt, setReceipt] = useState<any>(null);

  // Realtime NFC Credit User Card Popup & Punch Feed
  const [popupCustomer, setPopupCustomer] = useState<PunchedCustomer | null>(null);
  const [punchFeed, setPunchFeed] = useState<PunchedCustomer[]>([]);
  const [customers, setCustomers] = useState<any[]>([]);
  const [messGroups, setMessGroups] = useState<any[]>([]);
  const [khataFilter, setKhataFilter] = useState<'all' | 'personal' | 'mess'>('all');
  const [khataQuery, setKhataQuery] = useState('');
  const [showCollectSheet, setShowCollectSheet] = useState(false);
  const [collectAmount, setCollectAmount] = useState('');
  const [collectMode, setCollectMode] = useState<'CASH' | 'BENEFITPAY' | 'TRANSFER'>('CASH');
  const [collecting, setCollecting] = useState(false);
  const cartIdemKeyRef = useRef<string>(`mpos_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);

  // Day Book Data
  const [daySummary, setDaySummary] = useState<any>(null);
  const [creditPickerMode, setCreditPickerMode] = useState<'personal' | 'mess'>('personal');
  const [creditPickerQuery, setCreditPickerQuery] = useState('');
  const [editTarget, setEditTarget] = useState<{ mode: 'personal' | 'mess'; target: any } | null>(null);
  // Pending "I'm at the Counter" requests queue
  const [counterQueue, setCounterQueue] = useState<Array<{ id: string; customer: any; timestamp: number; terminalId?: string; status?: string }>>([]);
  // Manager PIN Override modal (for CREDIT_LIMIT_EXCEEDED / DUE_DATE_FREEZE)
  const [limitOverride, setLimitOverride] = useState<{
    code?: string;
    error: string;
    customer?: { id?: string; name?: string; currentDebt?: number; billAmount?: number; projectedDebt?: number; creditLimit?: number; excessAmount?: number };
  } | null>(null);
  const [overridePin, setOverridePin] = useState('');
  const [overrideErr, setOverrideErr] = useState('');
  const [overrideBusy, setOverrideBusy] = useState(false);

  // Find a Mess group linked to a personal customer (via mess_id or active membership)
  const getLinkedMessGroup = useCallback((cust: PunchedCustomer | null) => {
    if (!cust || cust.isMess) return null;
    const rawMessId = String(cust.raw?.mess_id || '').trim();
    if (rawMessId) {
      const byId = messGroups.find((g) => String(g.id) === rawMessId);
      if (byId) return byId;
    }
    if (cust.id) {
      const byMember = messGroups.find((g) => Array.isArray(g.members) && g.members.some((m: any) => String(m.id) === String(cust.id)));
      if (byMember) return byMember;
    }
    return null;
  }, [messGroups]);

  // Helper: attach customer (Personal or Mess) and close popup cleanly (always acks live counter beacon)
  const attachForBilling = (target: PunchedCustomer) => {
    const activeBeaconId = target?.beaconId || popupCustomer?.beaconId;
    if (activeBeaconId) ackCounterBeacon(activeBeaconId);
    setAttachedCustomer(target);
    setPayMode('KHATA');
    setCreditPickerMode(target.isMess ? 'mess' : 'personal');
    setPopupCustomer(null);
    setShowCollectSheet(false);
    setTab('bill');
    showToast(
      target.isMess
        ? `Billing to MESS: ${target.name}`
        : `Billing to Personal: ${target.name}`,
      'success'
    );
  };

  // Load products + customers
  const loadCatalog = useCallback(async () => {
    setLoadingProducts(true);
    try {
      const r = await fetch(`${base}/api/products`);
      const d = await r.json();
      const list = Array.isArray(d) ? d : Array.isArray(d?.products) ? d.products : [];
      setProducts(list);
    } catch {
      showToast('Could not load products', 'error');
    } finally {
      setLoadingProducts(false);
    }
  }, [base, showToast]);

  const loadCustomers = useCallback(async () => {
    try {
      const [custRes, messRes] = await Promise.all([
        fetch(`${base}/api/khata/customers`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch(`${base}/api/nfc/mess-groups?lite=1`).then((r) => (r.ok ? r.json() : null)).catch(() => null)
      ]);
      const list = Array.isArray(custRes?.customers) ? custRes.customers : Array.isArray(custRes) ? custRes : [];
      setCustomers(list);
      const mList = Array.isArray(messRes?.messGroups) ? messRes.messGroups : Array.isArray(messRes?.groups) ? messRes.groups : [];
      setMessGroups(mList);
    } catch {}
  }, [base]);

  const loadDaySummary = useCallback(async () => {
    try {
      const [pulseRes, shiftRes] = await Promise.all([
        fetch(`${base}/api/stock-handling/owner-pulse`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch(`${base}/api/shifts/current`).then((r) => (r.ok ? r.json() : null)).catch(() => null)
      ]);
      setDaySummary({ pulse: pulseRes, shift: shiftRes?.shift || shiftRes });
    } catch {}
  }, [base]);

  useEffect(() => {
    void loadCatalog();
    void loadCustomers();
    void loadDaySummary();
  }, [loadCatalog, loadCustomers, loadDaySummary]);

  // Fetch exact Personal / Mess Share / Salfah breakdown + last 3 transactions from /api/khata/statement/:id
  const enrichCustomerPopup = useCallback(async (cust: PunchedCustomer) => {
    if (!cust.id || cust.isMess) return;
    try {
      const r = await fetch(`${base}/api/khata/statement/${encodeURIComponent(cust.id)}`);
      if (!r.ok) return;
      const d = await r.json();
      const cObj = d?.customer || {};
      const personalDue = r3(Number(cObj.personalBalance ?? cust.personalDue));
      const messDue = r3(Number(cObj.messShare ?? d?.wallets?.messShare ?? cust.messDue));
      const salfahDue = r3(Number(cObj.cash_advance_balance ?? d?.wallets?.salfah ?? cust.salfahDue));
      const totalDue = r3(Number(d?.currentBalance ?? cObj.currentBalance ?? personalDue + messDue + salfahDue));
      const creditLimit = r3(Number(cObj.baseCreditLimit ?? cObj.credit_limit ?? cObj.creditLimit ?? cust.creditLimit));
      const ledgerRaw = Array.isArray(d?.statement)
        ? d.statement
        : Array.isArray(cObj.ledger)
          ? cObj.ledger
          : [];
      const lastTxns = [...ledgerRaw]
        .slice(-3)
        .reverse()
        .map((t: any) => ({
          label: String(t.reference || t.description || t.notes || t.type || 'Transaction'),
          amount: r3(Number(t.displayAmount ?? t.amount ?? 0)),
          date: String(t.timestamp || t.created_at || t.createdAt || '').slice(0, 16).replace('T', ' ')
        }));
      setPopupCustomer((prev) =>
        prev && prev.id === cust.id
          ? {
              ...prev,
              personalDue,
              messDue,
              salfahDue,
              totalDue,
              creditLimit: creditLimit > 0 ? creditLimit : prev.creditLimit,
              lastTxns
            }
          : prev
      );
    } catch {}
  }, [base]);

  const ackCounterBeacon = useCallback((beaconId?: string) => {
    if (!beaconId) return;
    setCounterQueue((prev) => prev.filter((q) => q.id !== beaconId));
    fetch(`${base}/api/khata/present-at-counter/ack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: beaconId, terminalId: 'M1' })
    }).catch(() => {});
  }, [base]);

  const handleIncomingNfc = useCallback((payload: any, triggerSource: 'SUNMI' | 'AT_COUNTER' = 'SUNMI', beaconId?: string) => {
    const rawCust = payload?.customer;
    const tagId = String(payload?.tag_id || payload?.id || '');
    if (!rawCust && !tagId) return;
    const normalized: PunchedCustomer = rawCust
      ? { ...normalizeCustomer(rawCust, tagId), triggerSource, beaconId }
      : {
          tagId,
          id: '',
          name: `Unregistered Card`,
          cardType: 'UNREGISTERED',
          personalDue: 0,
          messDue: 0,
          salfahDue: 0,
          totalDue: 0,
          creditLimit: 0,
          punchedAt: Date.now(),
          triggerSource,
          beaconId
        };
    setPunchFeed((prev) => [normalized, ...prev.filter((p) => (p.id || p.tagId) !== (normalized.id || normalized.tagId))].slice(0, 10));
    if (!mutedRef.current) {
      if (triggerSource === 'AT_COUNTER') {
        playTone(988, 100);
        setTimeout(() => playTone(1318, 130), 110);
      } else {
        playTone(880, 90);
        setTimeout(() => playTone(1174, 110), 95);
      }
      vibrate(80);
      setPopupCustomer(normalized);
      void enrichCustomerPopup(normalized);
    }
  }, [enrichCustomerPopup]);

  // Hydrate any pending "I'm at the Counter" requests on initial load
  useEffect(() => {
    fetch(`${base}/api/khata/counter-queue/pending`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (Array.isArray(d?.queue)) {
          setCounterQueue(d.queue.filter((q: any) => q.status === 'PENDING' && q.customer));
        }
      })
      .catch(() => {});
  }, [base]);

  // Dedicated resilient WebSocket listener for realtime Sunmi NFC/QR/Barcode reads & "I'm at the Counter" requests
  useEffect(() => {
    let closed = false;
    let ws: WebSocket | null = null;
    let retryTimer: any = null;

    const connect = () => {
      if (closed || !base) return;
      try {
        ws = new WebSocket(buildWsUrl(base));
        ws.onopen = () => setWsLive(true);
        ws.onclose = () => {
          setWsLive(false);
          if (!closed) retryTimer = setTimeout(connect, 2500);
        };
        ws.onerror = () => {
          setWsLive(false);
        };
        ws.onmessage = (evt) => {
          try {
            const msg = JSON.parse(String(evt.data || '{}'));
            if (msg?.type === 'NFC_SCANNED' || msg?.type === 'CARD_SCANNED') {
              handleIncomingNfc(msg.payload || msg, 'SUNMI');
            } else if (msg?.type === 'CUSTOMER_AT_COUNTER') {
              const p = msg.payload || msg;
              handleIncomingNfc({ customer: p.customer, tag_id: p.customer?.cardUid || p.customer?.id }, 'AT_COUNTER', String(p.id || msg.id || ''));
            } else if (msg?.type === 'COUNTER_QUEUE_SYNC' && Array.isArray(msg.queue)) {
              setCounterQueue(msg.queue.filter((q: any) => q.status === 'PENDING' && q.customer));
            } else if (msg?.type === 'CATALOG_UPDATED') {
              void loadCatalog();
            } else if (msg?.type === 'PRODUCT_PRICE_READY' && msg?.product) {
              const up = msg.product;
              setProducts((prev) => [up, ...prev.filter((x) => String(x.id) !== String(up.id))]);
              showToast(`Price Ready: ${up.name} → ${bd(Number(up.sellingPrice ?? up.price ?? 0))}`, 'success');
            }
          } catch {}
        };
      } catch {
        setWsLive(false);
        if (!closed) retryTimer = setTimeout(connect, 4000);
      }
    };

    connect();
    return () => {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      try {
        ws?.close();
      } catch {}
    };
  }, [base, handleIncomingNfc, loadCatalog]);

  // Categories derived from live catalog
  const categories = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of products) {
      const c = String(p.category || 'GROCERY').toUpperCase();
      counts.set(c, (counts.get(c) || 0) + 1);
    }
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([c]) => c);
    return ['FAST', ...top];
  }, [products]);

  const displayedProducts = useMemo(() => {
    const q = query.trim().toLowerCase();
    let list = products;
    if (q) {
      list = list.filter((p) => `${p.name || ''} ${p.name_ar || ''} ${p.barcode || ''}`.toLowerCase().includes(q));
    } else if (activeCat !== 'FAST') {
      list = list.filter((p) => String(p.category || '').toUpperCase() === activeCat);
    } else {
      list = [...products].sort((a, b) => Number(Number(b.stockQuantity ?? 0) > 0) - Number(Number(a.stockQuantity ?? 0) > 0));
    }
    return list.slice(0, 48);
  }, [products, query, activeCat]);

  // Cart helpers
  const cartQtyMap = useMemo(() => {
    const m = new Map<string, number>();
    for (const l of cart) m.set(l.productId, l.qty);
    return m;
  }, [cart]);

  const addToCart = useCallback((p: any, qtyToAdd = 1) => {
    const id = String(p.id);
    const price = r3(Number(p.sellingPrice ?? p.price ?? 0));
    const isPending = String(p.priceStatus || '').toUpperCase() === 'PRICE_PENDING';
    if (isPending || price <= 0) {
      playTone(320, 120);
      vibrate(80);
      showToast(`"${p.name || id}" has no price — held for Owner Price Desk!`, 'error');
      fetch(`${base}/api/products/${encodeURIComponent(id)}/hold-for-pricing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ terminalId: 'MPOS' })
      }).catch(() => {});
      return;
    }
    playTone(1120, 45);
    vibrate(25);
    setCart((prev) => {
      const idx = prev.findIndex((l) => l.productId === id);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = { ...next[idx], qty: r3(next[idx].qty + qtyToAdd) };
        return next;
      }
      return [...prev, {
        productId: id,
        name: String(p.name || 'Item'),
        barcode: String(p.barcode || id),
        unitPrice: price,
        vatRate: Number(p.vatRate ?? 0),
        qty: qtyToAdd,
        imageUrl: p.image_url || p.imageUrl
      }];
    });
  }, []);

  const updateLineQty = (productId: string, delta: number) => {
    setCart((prev) =>
      prev
        .map((l) => (l.productId === productId ? { ...l, qty: r3(l.qty + delta) } : l))
        .filter((l) => l.qty > 0)
    );
  };

  const subtotal = useMemo(() => r3(cart.reduce((s, l) => s + l.unitPrice * l.qty, 0)), [cart]);
  const discount = useMemo(() => Math.min(subtotal, Math.max(0, r3(Number(discountBhd || 0)))), [subtotal, discountBhd]);
  const total = useMemo(() => r3(subtotal - discount), [subtotal, discount]);
  const totalItems = useMemo(() => cart.reduce((s, l) => s + l.qty, 0), [cart]);
  const changeDue = useMemo(() => {
    const t = Number(tendered || 0);
    return t > total ? r3(t - total) : 0;
  }, [tendered, total]);

  // Camera Scanner
  const stopScanner = useCallback(async () => {
    if (mposAdaptiveRef.current) {
      mposAdaptiveRef.current.stop();
      mposAdaptiveRef.current = null;
    }
    const inst = scannerRef.current;
    if (inst) {
      try {
        if (inst.isScanning) await inst.stop();
        inst.clear();
      } catch {}
      scannerRef.current = null;
    }
    setMposNativeMode(false);
    setShowScanner(false);
  }, []);

  const lookupAndAddBarcode = useCallback(async (raw: string) => {
    const code = raw.trim();
    if (!code) return;
    const now = Date.now();
    if (lastScanRef.current.code === code && now - lastScanRef.current.at < 1500) return;
    lastScanRef.current = { code, at: now };

    const localHit = products.find((p) => String(p.barcode || '') === code || String(p.id) === code);
    if (localHit) {
      addToCart(localHit, 1);
      showToast(`Added ${localHit.name}`, 'success');
      return;
    }
    try {
      const r = await fetch(`${base}/api/stock-in/barcode/${encodeURIComponent(code)}`);
      const d = await r.json();
      if (d?.success && d.product) {
        const mult = Number(d.multiplier || 1);
        addToCart(d.product, mult);
        showToast(`Added ${d.product.name}${mult > 1 ? ` ×${mult}` : ''}`, 'success');
      } else {
        playTone(380, 140);
        showToast(`Unknown barcode "${code}" — add in Stock tab`, 'error');
      }
    } catch {
      showToast('Scan lookup failed', 'error');
    }
  }, [products, addToCart, base, showToast]);

  const startScanner = async () => {
    if (isNativeCapacitor()) {
      const code = await tryNativeMlkitScan();
      if (code) {
        void lookupAndAddBarcode(code);
        return;
      }
    }
    setShowScanner(true);
    setMposNativeMode(true);
    await new Promise((r) => setTimeout(r, 40));
    try {
      const video = mposVideoRef.current;
      if (video) {
        const handle = await startAdaptiveVideoScanner({
          videoEl: video,
          onDetected: (decoded) => {
            void lookupAndAddBarcode(decoded);
          },
          onStatus: (txt) => setMposBadge(txt),
          onFatalError: () => {
            mposAdaptiveRef.current = null;
            setMposNativeMode(false);
            setShowScanner(false);
            showToast('Scanner switched — tap Scan again', 'info');
          }
        });
        if (handle) {
          mposAdaptiveRef.current = handle;
          setMposBadge(handle.tierLabel);
          return;
        }
      }
      setMposNativeMode(false);
      await new Promise((r) => setTimeout(r, 60));
      const el = document.getElementById('askar-mpos-scanner');
      if (!el) return;
      const qr = new Html5Qrcode('askar-mpos-scanner', {
        verbose: false,
        experimentalFeatures: { useBarCodeDetectorIfSupported: true },
        formatsToSupport: [
          Html5QrcodeSupportedFormats.EAN_13,
          Html5QrcodeSupportedFormats.EAN_8,
          Html5QrcodeSupportedFormats.UPC_A,
          Html5QrcodeSupportedFormats.CODE_128,
          Html5QrcodeSupportedFormats.QR_CODE
        ]
      });
      scannerRef.current = qr;
      setMposBadge('COMPAT');
      await qr.start(
        { facingMode: 'environment' },
        {
          fps: 25,
          disableFlip: true,
          qrbox: (vw: number, vh: number) => ({
            width: Math.max(220, Math.round(vw * 0.88)),
            height: Math.max(120, Math.round(vh * 0.55))
          })
        },
        (decoded) => {
          void lookupAndAddBarcode(decoded);
        },
        () => {}
      );
    } catch {
      setShowScanner(false);
      setMposNativeMode(false);
      showToast('Camera unavailable (HTTPS required)', 'error');
    }
  };

  useEffect(() => () => void stopScanner(), [stopScanner]);

  // Hold / Park Bill
  const handleHoldBill = () => {
    if (cart.length === 0) return;
    setHeldBills((prev) => [{
      id: `hold_${Date.now()}`,
      label: attachedCustomer?.name || `Bill #${prev.length + 1}`,
      lines: cart,
      customer: attachedCustomer,
      at: Date.now()
    }, ...prev].slice(0, 8));
    setCart([]);
    setAttachedCustomer(null);
    setDiscountBhd('');
    setShowCharge(false);
    showToast('Bill parked', 'info');
  };

  // Checkout -> POST /api/sales (personal/cash/card/benefit) OR /api/sales/mess-checkout (mess group split)
  // Collision-proof: sends stable per-cart idempotency key + server-side Engine 7 / customer mutex
  const handleCompleteSale = async (overrideManagerPin?: string) => {
    if (cart.length === 0 || checkingOut) return;
    if (payMode === 'KHATA' && !attachedCustomer?.id) {
      showToast('Attach a customer or Mess card for Credit', 'error');
      return;
    }
    setCheckingOut(true);
    try {
      const idemKey = cartIdemKeyRef.current;
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'x-terminal-id': 'M1',
        'x-idempotency-key': idemKey
      };
      const pin = overrideManagerPin || getManagerPin();
      if (pin) headers['x-manager-pin'] = pin;

      const isMessSale = Boolean(payMode === 'KHATA' && attachedCustomer?.isMess && attachedCustomer?.id);
      const mappedPaymentType =
        payMode === 'BENEFITPAY' ? 'BENEFIT_PAY'
          : payMode === 'KHATA' ? (isMessSale ? 'MESS_KHATA' : 'CREDIT')
            : payMode;

      const itemsPayload = cart.map((l) => ({
        id: l.productId,
        productId: l.productId,
        name: l.name,
        barcode: l.barcode,
        quantity: l.qty,
        qty: l.qty,
        price: l.unitPrice,
        unitPrice: l.unitPrice,
        vatRate: l.vatRate
      }));

      let r: Response;
      if (isMessSale && attachedCustomer) {
        r = await fetch(`${base}/api/sales/mess-checkout`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            messId: attachedCustomer.id,
            cardUid: attachedCustomer.tagId || undefined,
            items: itemsPayload,
            subtotal,
            total: total,
            totalAmount: total,
            cashierName: 'Mobile POS (M1)',
            terminalId: 'M1',
            source: 'MOBILE_POS',
            idempotencyKey: idemKey
          })
        });
      } else {
        r = await fetch(`${base}/api/sales`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            id: idemKey,
            idempotencyKey: idemKey,
            items: itemsPayload,
            paymentType: mappedPaymentType,
            paymentMethod: mappedPaymentType,
            customerId: attachedCustomer && !attachedCustomer.isMess ? attachedCustomer.id : null,
            customerName: attachedCustomer?.name || null,
            subtotal,
            discount,
            totalAmount: total,
            total,
            amountTendered: payMode === 'CASH' ? Number(tendered || total) : total,
            changeDue: payMode === 'CASH' ? changeDue : 0,
            terminalId: 'M1',
            source: 'MOBILE_POS'
          })
        });
      }

      const d = await r.json();
      if (r.status === 409) {
        showToast('Checkout in progress on Sunmi — wait 1 sec & retry', 'error');
        return;
      }
      if (!r.ok && (d?.requiresManagerPin || d?.code === 'CREDIT_LIMIT_EXCEEDED' || d?.code === 'DUE_DATE_FREEZE' || d?.code === 'DUE_DATE_OVERDUE')) {
        setOverridePin('');
        setOverrideErr('');
        setLimitOverride({
          code: d.code,
          error: String(d.error || 'Manager PIN authorization required to complete this credit sale.'),
          customer: d.customer
        });
        return;
      }
      if (!r.ok || d?.success === false) {
        showToast(d?.error || 'Checkout failed', 'error');
        return;
      }
      setLimitOverride(null);
      playTone(1240, 80);
      vibrate(80);
      const savedReceipt = {
        invoiceNo: d?.invoiceNo || d?.sale?.invoiceNo || `MPOS-${Date.now().toString().slice(-5)}`,
        total,
        subtotal,
        discount,
        payMode: mappedPaymentType,
        isMess: isMessSale,
        splitAmount: d?.splitAmount ?? null,
        memberCount: d?.memberCount ?? attachedCustomer?.memberCount ?? null,
        customer: attachedCustomer,
        lines: cart,
        at: new Date().toLocaleString()
      };
      // Rotate idempotency key ONLY after a successful sale
      cartIdemKeyRef.current = `mpos_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      setReceipt(savedReceipt);
      setCart([]);
      setAttachedCustomer(null);
      setDiscountBhd('');
      setTendered('');
      setShowCharge(false);
      void loadCatalog();
      void loadCustomers();
      void loadDaySummary();
    } catch {
      showToast('Checkout failed — check Wi-Fi', 'error');
    } finally {
      setCheckingOut(false);
    }
  };

  // Print receipt on Sunmi thermal printer
  const handlePrintOnSunmi = async () => {
    if (!receipt) return;
    try {
      const r = await fetch(`${base}/api/hardware/print`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          terminalId: 'ALL',
          payload: {
            invoiceNo: receipt.invoiceNo,
            items: receipt.lines.map((l: CartLine) => ({ name: l.name, qty: l.qty, price: l.unitPrice, total: r3(l.qty * l.unitPrice) })),
            total: receipt.total,
            subtotal: receipt.subtotal,
            discount: receipt.discount,
            paymentMethod: receipt.payMode,
            customerName: receipt.customer?.name || null
          }
        })
      });
      if (r.ok) showToast('Sent receipt to Sunmi printer!', 'success');
      else showToast('Could not reach print queue', 'error');
    } catch {
      showToast('Print relay failed', 'error');
    }
  };

  // Share receipt via WhatsApp
  const handleShareWhatsAppReceipt = (r: any) => {
    const lines = (r.lines || []).map((l: CartLine) => `• ${l.name} ×${l.qty} — ${bd(l.unitPrice * l.qty)}`).join('\n');
    const msg = [
      `*Askar Supermarket — Receipt*`,
      `Inv: ${r.invoiceNo}`,
      r.customer?.name ? `Customer: ${r.customer.name}` : '',
      lines,
      r.discount > 0 ? `Discount: -${bd(r.discount)}` : '',
      `*TOTAL: ${bd(r.total)}* (${r.payMode})`
    ].filter(Boolean).join('\n');
    const phone = String(r.customer?.phone || '').replace(/[^\d]/g, '');
    const url = phone ? `https://wa.me/${phone}?text=${encodeURIComponent(msg)}` : `https://wa.me/?text=${encodeURIComponent(msg)}`;
    window.open(url, '_blank');
  };

  // Collect Khata payment from popup customer
  const handleCollectPayment = async () => {
    if (!popupCustomer?.id) return;
    const amt = r3(Number(collectAmount || 0));
    if (amt <= 0) {
      showToast('Enter payment amount', 'error');
      return;
    }
    setCollecting(true);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      const pin = getManagerPin();
      if (pin) headers['x-manager-pin'] = pin;
      const r = await fetch(`${base}/api/khata/pay`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          customerId: popupCustomer.id,
          amount: amt,
          paymentMethod: collectMode,
          notes: 'Collected via Walk-Around Mobile POS'
        })
      });
      const d = await r.json();
      if (!r.ok || d?.success === false) {
        showToast(d?.error || 'Payment failed', 'error');
        return;
      }
      playTone(1240, 80);
      vibrate(70);
      showToast(`Collected ${bd(amt)} from ${popupCustomer.name}!`, 'success');
      setShowCollectSheet(false);
      setCollectAmount('');
      const newTotal = r3(Math.max(0, popupCustomer.totalDue - amt));
      setPopupCustomer({ ...popupCustomer, totalDue: newTotal });
      void loadCustomers();
      void loadDaySummary();
    } catch {
      showToast('Payment failed', 'error');
    } finally {
      setCollecting(false);
    }
  };

  const filteredCustomers = useMemo(() => {
    const q = khataQuery.trim().toLowerCase();
    const list = q
      ? customers.filter((c) => `${c.name || ''} ${c.phone || ''}`.toLowerCase().includes(q))
      : [...customers].sort((a, b) => Number(b.totalBalance ?? b.balance ?? 0) - Number(a.totalBalance ?? a.balance ?? 0));
    return list.slice(0, 30);
  }, [customers, khataQuery]);

  return (
    <div className="h-[100dvh] max-h-[100dvh] overflow-hidden bg-[#0b090a] text-[#f8f9fa] flex flex-col max-w-lg mx-auto relative">
      {/* HEADER */}
      <header className="shrink-0 z-30 bg-[#121012]/95 backdrop-blur border-b border-[#2b272a] px-3.5 pb-2.5 pt-[max(0.65rem,env(safe-area-inset-top))] flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-8 h-8 rounded-xl bg-emerald-500 flex items-center justify-center text-[#052e16] shrink-0">
            <Zap size={17} strokeWidth={2.6} />
          </div>
          <span className="text-sm font-black tracking-tight truncate">Askar POS</span>
          <span className={`px-2 py-0.5 rounded-full text-[9px] font-black flex items-center gap-1 border shrink-0 ${
            wsLive ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300' : 'bg-amber-500/15 border-amber-500/40 text-amber-300'
          }`}>
            <span className={`w-1.5 h-1.5 rounded-full ${wsLive ? 'bg-emerald-400 animate-pulse' : 'bg-amber-400'}`} />
            {wsLive ? 'SUNMI LIVE' : 'CONNECTING'}
          </span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => setMuted((m) => !m)}
            title={muted ? 'Unmute Sunmi card popups' : 'Mute Sunmi card popups'}
            className={`p-2 rounded-xl border cursor-pointer ${muted ? 'bg-amber-500/15 border-amber-500/40 text-amber-300' : 'bg-[#1a1719] border-[#2b272a] text-[#ced4da]'}`}
          >
            {muted ? <BellOff size={15} /> : <Bell size={15} />}
          </button>
          <button
            type="button"
            onClick={() => setShowHeldSheet(true)}
            className="relative p-2 rounded-xl bg-[#1a1719] border border-[#2b272a] text-[#ced4da] cursor-pointer"
          >
            <Receipt size={15} />
            {heldBills.length > 0 && (
              <span className="absolute -top-1 -right-1 w-4 h-4 rounded-full bg-emerald-500 text-[#052e16] text-[9px] font-black flex items-center justify-center">
                {heldBills.length}
              </span>
            )}
          </button>
        </div>
      </header>

      {/* TOAST */}
      {toast && (
        <div className="fixed top-16 left-1/2 -translate-x-1/2 z-[70] w-[92vw] max-w-md pointer-events-none">
          <div className={`px-3.5 py-2 rounded-xl text-xs font-bold shadow-2xl border flex items-center gap-2 ${
            toast.type === 'success' ? 'bg-emerald-950/95 border-emerald-500/50 text-emerald-200'
              : toast.type === 'error' ? 'bg-rose-950/95 border-rose-500/50 text-rose-200'
                : 'bg-[#1e1b1d]/95 border-[#383336] text-[#f8f9fa]'
          }`}>
            {toast.type === 'success' ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
            <span className="truncate">{toast.msg}</span>
          </div>
        </div>
      )}

      {/* ══ BILL TAB: PENDING "I'M AT THE COUNTER" QUEUE ════════════════════ */}
      {tab === 'bill' && counterQueue.length > 0 && (
        <div className="shrink-0 bg-amber-500/10 border-b border-amber-500/30 px-3 py-1.5 flex gap-1.5 overflow-x-auto no-scrollbar">
          {counterQueue.map((q) => (
            <button
              key={q.id}
              type="button"
              onClick={() => {
                const nc: PunchedCustomer = {
                  ...normalizeCustomer(q.customer, q.customer?.cardUid),
                  triggerSource: 'AT_COUNTER',
                  beaconId: q.id
                };
                setPopupCustomer(nc);
                void enrichCustomerPopup(nc);
              }}
              className="px-2.5 py-1 rounded-full bg-amber-500/20 border border-amber-500/50 text-amber-200 text-[10px] font-black flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse" />
              At Counter: {q.customer?.name || 'Customer'}
            </button>
          ))}
        </div>
      )}

      {/* SCROLLABLE MAIN */}
      <main
        style={{ WebkitOverflowScrolling: 'touch' }}
        className="flex-1 min-h-0 overflow-y-auto overscroll-y-contain px-3 pt-2.5 pb-[calc(8.8rem+env(safe-area-inset-bottom))] space-y-2.5"
      >
        {/* ══ TAB 1: KHAZANA-STYLE BILL ══════════════════════════════════════ */}
        {tab === 'bill' && (
          <>
            {/* ATTACHED CUSTOMER PILL */}
            {attachedCustomer && (
              <div className="bg-emerald-500/15 border border-emerald-500/40 rounded-xl px-3 py-2 flex items-center justify-between text-xs">
                <div className="flex items-center gap-2 min-w-0">
                  <Paperclip size={13} className="text-emerald-300 shrink-0" />
                  <span className="font-black truncate">{attachedCustomer.name}</span>
                  <span className="text-[10px] font-mono text-emerald-300 shrink-0">Due {bd(attachedCustomer.totalDue)}</span>
                </div>
                <button type="button" onClick={() => setAttachedCustomer(null)} className="text-[#ced4da] cursor-pointer"><X size={14} /></button>
              </div>
            )}

            {/* SEARCH + CAMERA SCAN */}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (/^\d{5,}$/.test(query.trim())) {
                  void lookupAndAddBarcode(query);
                  setQuery('');
                }
              }}
              className="flex gap-2"
            >
              <div className="relative flex-1">
                <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-[#adb5bd]" />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search EN/AR or scan barcode..."
                  className="w-full bg-[#161416] border border-[#2b272a] focus:border-emerald-500/60 outline-none rounded-xl pl-9 pr-8 py-2.5 text-sm"
                />
                {query && (
                  <button type="button" onClick={() => setQuery('')} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#adb5bd] cursor-pointer">
                    <X size={14} />
                  </button>
                )}
              </div>
              <button
                type="button"
                onClick={() => (showScanner ? void stopScanner() : void startScanner())}
                className="w-11 h-11 rounded-xl bg-emerald-500 text-[#052e16] flex items-center justify-center shrink-0 cursor-pointer active:scale-95 transition"
              >
                <ScanBarcode size={20} />
              </button>
            </form>

            {/* INLINE CAMERA VIEWFINDER */}
            {showScanner && (
              <div className="relative bg-black rounded-2xl overflow-hidden border border-emerald-500/40">
                {mposNativeMode ? (
                  <div className="relative w-full h-[190px] bg-black">
                    <video ref={mposVideoRef} playsInline muted autoPlay className="w-full h-full object-cover" />
                    <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                      <div className="w-[84%] h-[96px] rounded-xl border-2 border-emerald-400/75 flex items-center justify-center">
                        <div className="w-[92%] h-[2px] bg-emerald-400/90 shadow-[0_0_8px_#10b981]" />
                      </div>
                    </div>
                    <div className="absolute bottom-2 left-2 px-2 py-0.5 rounded-full bg-black/65 border border-emerald-500/40 text-[9px] font-black text-emerald-300">
                      {mposBadge}
                    </div>
                  </div>
                ) : (
                  <div id="askar-mpos-scanner" className="w-full min-h-[190px]" />
                )}
                <button
                  type="button"
                  onClick={() => void stopScanner()}
                  className="absolute top-2 right-2 px-2.5 py-1 rounded-lg bg-black/80 text-white text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                >
                  <X size={13} /> Close
                </button>
              </div>
            )}

            {/* CATEGORY PILLS */}
            <div className="flex gap-1.5 overflow-x-auto pb-0.5 no-scrollbar">
              {categories.map((cat) => (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setActiveCat(cat)}
                  className={`px-3 py-1.5 rounded-full text-[11px] font-bold whitespace-nowrap border shrink-0 cursor-pointer ${
                    activeCat === cat
                      ? 'bg-emerald-500 border-emerald-400 text-[#052e16] font-black'
                      : 'bg-[#161416] border-[#2b272a] text-[#ced4da]'
                  }`}
                >
                  {cat === 'FAST' ? 'Fast Movers' : cat}
                </button>
              ))}
            </div>

            {/* 2-COLUMN QUICK-TAP PRODUCT GRID */}
            {loadingProducts && products.length === 0 ? (
              <div className="text-center text-xs text-[#adb5bd] py-12">Loading store items...</div>
            ) : (
              <div className="grid grid-cols-2 gap-2.5">
                {displayedProducts.map((p) => {
                  const qty = cartQtyMap.get(String(p.id)) || 0;
                  const price = r3(Number(p.sellingPrice ?? p.price ?? 0));
                  const imgUrl = p.image_url || p.imageUrl;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => addToCart(p, 1)}
                      className={`relative text-left bg-[#161416] border rounded-2xl p-3 flex flex-col justify-between min-h-[116px] active:scale-[0.97] transition cursor-pointer ${
                        qty > 0 ? 'border-emerald-500/80 ring-1 ring-emerald-500/30' : 'border-[#2b272a]'
                      }`}
                    >
                      {qty > 0 && (
                        <span className="absolute top-2 right-2 min-w-[22px] h-[22px] px-1.5 rounded-full bg-emerald-500 text-[#052e16] text-[11px] font-black flex items-center justify-center">
                          {qty}
                        </span>
                      )}
                      {imgUrl ? (
                        <img src={imgUrl} alt={p.name} className="w-11 h-11 rounded-lg object-cover bg-white mb-2" />
                      ) : (
                        <div className="w-10 h-10 rounded-xl bg-[#221f21] flex items-center justify-center text-[#adb5bd] mb-2 text-xs font-black">
                          {String(p.name || '?').slice(0, 2).toUpperCase()}
                        </div>
                      )}
                      <div className="space-y-0.5">
                        <div className="text-xs font-bold leading-snug line-clamp-2 pr-4">{p.name}</div>
                        <div className="text-xs font-mono font-black text-emerald-300">{bd(price)}</div>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </>
        )}

        {/* ══ TAB 2: KHATA & LIVE SUNMI PUNCH FEED ═══════════════════════════ */}
        {tab === 'khata' && (
          <div className="space-y-3">
            {punchFeed.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-[10px] font-black text-emerald-300 uppercase tracking-wider px-1 flex items-center gap-1.5">
                  <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
                  Recent Sunmi Card Punches
                </div>
                {punchFeed.map((c) => (
                  <button
                    key={`${c.id}-${c.punchedAt}`}
                    type="button"
                    onClick={() => {
                      setPopupCustomer(c);
                      void enrichCustomerPopup(c);
                    }}
                    className="w-full text-left bg-emerald-500/10 border border-emerald-500/35 rounded-2xl p-3 flex items-center justify-between cursor-pointer"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-black truncate">{c.name}</div>
                      <div className="text-[10px] text-emerald-300 font-bold">{c.cardType} · {new Date(c.punchedAt).toLocaleTimeString()}</div>
                    </div>
                    <div className="text-xs font-mono font-black text-white shrink-0">{bd(c.totalDue)}</div>
                  </button>
                ))}
              </div>
            )}

            <div className="relative">
              <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-[#adb5bd]" />
              <input
                value={khataQuery}
                onChange={(e) => setKhataQuery(e.target.value)}
                placeholder="Search customer, mess group, or phone..."
                className="w-full bg-[#161416] border border-[#2b272a] rounded-xl pl-9 pr-3 py-2.5 text-sm"
              />
            </div>

            <div className="flex gap-1.5">
              {([
                { key: 'all', label: `All (${customers.length + messGroups.length})` },
                { key: 'personal', label: `Personal (${customers.length})` },
                { key: 'mess', label: `Mess (${messGroups.length})` }
              ] as const).map((f) => (
                <button
                  key={f.key}
                  type="button"
                  onClick={() => setKhataFilter(f.key)}
                  className={`px-3 py-1.5 rounded-full text-[11px] font-bold border cursor-pointer ${
                    khataFilter === f.key
                      ? f.key === 'mess'
                        ? 'bg-purple-500/20 border-purple-500/50 text-purple-300'
                        : 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300'
                      : 'bg-[#161416] border-[#2b272a] text-[#adb5bd]'
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>

            <div className="space-y-1.5">
              {khataFilter !== 'personal' && messGroups
                .filter((g) => !khataQuery.trim() || String(g.group_name || '').toLowerCase().includes(khataQuery.trim().toLowerCase()))
                .map((g) => {
                  const mc = normalizeCustomer({ ...g, isMess: true, card_type: 'MESS' });
                  return (
                    <div
                      key={`mess_${g.id}`}
                      className="w-full bg-[#161416] border border-purple-500/35 rounded-2xl p-2.5 flex items-center gap-2"
                    >
                      <button
                        type="button"
                        onClick={() => {
                          setPopupCustomer(mc);
                        }}
                        className="flex-1 min-w-0 text-left flex items-center justify-between gap-2 cursor-pointer"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="text-xs font-black truncate">{mc.name}</span>
                            <span className="px-1.5 py-0.5 rounded bg-purple-500/20 text-purple-300 text-[9px] font-black shrink-0">MESS</span>
                          </div>
                          <div className="text-[10px] text-[#adb5bd]">
                            {mc.memberCount || 0} members · Share {bd(mc.equalSplitShare || 0)}
                          </div>
                        </div>
                        <div className="text-xs font-mono font-black text-purple-300 shrink-0">{bd(mc.totalDue)}</div>
                      </button>
                      <button
                        type="button"
                        aria-label={`Edit ${mc.name}`}
                        onClick={() => setEditTarget({ mode: 'mess', target: mc })}
                        className="p-2 rounded-xl bg-purple-500/15 border border-purple-500/35 text-purple-200 shrink-0 cursor-pointer"
                      >
                        <Pencil size={13} />
                      </button>
                    </div>
                  );
                })}
              {khataFilter !== 'mess' && filteredCustomers.map((raw) => {
                const c = normalizeCustomer(raw);
                return (
                  <div
                    key={c.id}
                    className="w-full bg-[#161416] border border-[#2b272a] rounded-2xl p-2.5 flex items-center gap-2"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setPopupCustomer(c);
                        void enrichCustomerPopup(c);
                      }}
                      className="flex-1 min-w-0 text-left flex items-center justify-between gap-2 cursor-pointer"
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-bold truncate">{c.name}</div>
                        <div className="text-[10px] text-[#adb5bd]">{c.phone || c.cardType}</div>
                      </div>
                      <div className={`text-xs font-mono font-black shrink-0 ${c.totalDue > 0 ? 'text-amber-300' : 'text-emerald-300'}`}>
                        {bd(c.totalDue)}
                      </div>
                    </button>
                    <button
                      type="button"
                      aria-label={`Edit ${c.name}`}
                      onClick={() => setEditTarget({ mode: 'personal', target: c })}
                      className="p-2 rounded-xl bg-[#221f21] border border-[#383336] text-[#ced4da] shrink-0 cursor-pointer"
                    >
                      <Pencil size={13} />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* ══ TAB 3: DAY BOOK ════════════════════════════════════════════════ */}
        {tab === 'day' && (
          <div className="space-y-3">
            <div className="bg-[#161416] border border-[#2b272a] rounded-2xl p-4 flex items-center justify-between">
              <div>
                <div className="text-sm font-black">Day Book & Pulse</div>
                <div className="text-[11px] text-[#adb5bd]">{new Date().toDateString()}</div>
              </div>
              <button type="button" onClick={() => void loadDaySummary()} className="p-2 rounded-xl bg-[#221f21] cursor-pointer">
                <RefreshCw size={14} />
              </button>
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              {[
                { label: 'AP Owed', val: daySummary?.pulse?.supplierApOwed ?? '—' },
                { label: 'PDC Due 7d', val: daySummary?.pulse?.pdcDue7dCount ?? '—' },
                { label: 'Expiry Risk 7d', val: daySummary?.pulse?.expiryRisk7dCount ?? '—' },
                { label: 'Tags Pending', val: daySummary?.pulse?.pendingTagsCount ?? '—' },
                { label: 'Open Counts', val: daySummary?.pulse?.openCountsCount ?? '—' },
                { label: 'Active Shift', val: daySummary?.shift?.id ? 'OPEN' : '—' }
              ].map((k) => (
                <div key={k.label} className="bg-[#161416] border border-[#2b272a] rounded-2xl p-3.5">
                  <div className="text-[10px] font-bold text-[#adb5bd]">{k.label}</div>
                  <div className="text-lg font-mono font-black text-emerald-300 mt-1">{k.val}</div>
                </div>
              ))}
            </div>
            <div className="bg-[#161416] border border-[#2b272a] rounded-2xl p-4 text-[11px] text-[#ced4da] space-y-1">
              <div className="font-black text-emerald-300 flex items-center gap-1.5"><Smartphone size={14} /> Install as Separate Icon</div>
              <div>Open <strong>https://askar-master.tail8d0b17.ts.net/mpos</strong> on iPhone Safari → Share → <em>Add to Home Screen</em>.</div>
            </div>
          </div>
        )}
      </main>

      {/* STICKY EMERALD CART BAR (WHEN CART HAS ITEMS ON BILL TAB) */}
      {tab === 'bill' && cart.length > 0 && (
        <div className="fixed bottom-[calc(4.1rem+env(safe-area-inset-bottom))] left-1/2 -translate-x-1/2 w-[calc(100%-1.5rem)] max-w-[calc(32rem-1.5rem)] z-30">
          <button
            type="button"
            onClick={() => setShowCharge(true)}
            className="w-full py-3.5 px-4 rounded-2xl bg-emerald-500 hover:bg-emerald-400 text-[#052e16] shadow-2xl shadow-emerald-950/60 flex items-center justify-between cursor-pointer active:scale-[0.99] transition"
          >
            <span className="text-sm font-black font-mono">
              {totalItems} {totalItems === 1 ? 'item' : 'items'} · {bd(total)}
            </span>
            <span className="text-sm font-black flex items-center gap-1">
              Charge <ArrowRight size={16} />
            </span>
          </button>
        </div>
      )}

      {/* BOTTOM 4-TAB BAR */}
      <nav className="fixed bottom-0 left-1/2 -translate-x-1/2 w-full max-w-lg z-30 bg-[#121012]/95 backdrop-blur border-t border-[#2b272a] px-2 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] grid grid-cols-4 gap-1">
        {([
          { id: 'bill', label: 'Bill', icon: Receipt },
          { id: 'khata', label: 'Khata', icon: BookOpen },
          { id: 'day', label: 'Day', icon: Calendar }
        ] as Array<{ id: PosTab; label: string; icon: any }>).map((item) => {
          const Icon = item.icon;
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              className={`flex flex-col items-center justify-center py-1.5 rounded-xl cursor-pointer ${
                active ? 'text-emerald-300 bg-emerald-500/10' : 'text-[#adb5bd]'
              }`}
            >
              <Icon size={20} />
              <span className="text-[10px] font-bold mt-0.5">{item.label}</span>
            </button>
          );
        })}
        <button
          type="button"
          onClick={() => {
            window.location.href = '/stock';
          }}
          className="flex flex-col items-center justify-center py-1.5 rounded-xl text-[#adb5bd] cursor-pointer"
        >
          <Boxes size={20} />
          <span className="text-[10px] font-bold mt-0.5">Stock</span>
        </button>
      </nav>

      {/* ══ REALTIME SUNMI NFC CREDIT USER CARD POPUP ═════════════════════════ */}
      {popupCustomer && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex flex-col justify-end">
          <div className="w-full max-w-lg mx-auto bg-[#161416] border-t border-[#2b272a] rounded-t-3xl p-4 pb-[max(1.25rem,env(safe-area-inset-bottom))] space-y-3.5 max-h-[86dvh] overflow-y-auto">
            <div className="w-10 h-1 bg-[#383336] rounded-full mx-auto" />
            <div className="flex items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                {popupCustomer.triggerSource === 'AT_COUNTER' ? (
                  <span className="px-2.5 py-0.5 rounded-full bg-amber-500/20 border border-amber-500/50 text-amber-200 text-[9px] font-black flex items-center gap-1">
                    <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse" />
                    AT COUNTER · JUST NOW
                  </span>
                ) : (
                  <span className="px-2.5 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[9px] font-black flex items-center gap-1">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                    SCANNED ON SUNMI · JUST NOW
                  </span>
                )}
                <span className="px-2 py-0.5 rounded-full bg-blue-500/15 border border-blue-500/40 text-blue-300 text-[9px] font-black">
                  {popupCustomer.cardType || 'PERSONAL'}
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  if (popupCustomer.beaconId) ackCounterBeacon(popupCustomer.beaconId);
                  setPopupCustomer(null);
                  setShowCollectSheet(false);
                }}
                className="p-1.5 rounded-full bg-[#221f21] text-[#ced4da] cursor-pointer"
              >
                <X size={15} />
              </button>
            </div>

            <div className="flex items-center gap-3">
              <div className="w-11 h-11 rounded-full bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 font-black flex items-center justify-center shrink-0">
                {popupCustomer.name.slice(0, 2).toUpperCase()}
              </div>
              <div className="min-w-0">
                <div className="text-base font-black truncate">{popupCustomer.name}</div>
                <div className="text-xs text-[#adb5bd]">{popupCustomer.phone || popupCustomer.tagId || 'No phone on file'}</div>
              </div>
            </div>

            {/* HERO BALANCE CARD */}
            <div className="bg-[#0b090a] border border-[#2b272a] rounded-2xl p-3.5 space-y-3">
              <div>
                <div className="text-[10px] font-bold text-[#adb5bd] tracking-wider">
                  {popupCustomer.isMess ? 'TOTAL MESS GROUP DUE' : 'TOTAL CREDIT DUE'}
                </div>
                <div className={`text-3xl font-mono font-black mt-0.5 ${popupCustomer.isMess ? 'text-purple-300' : 'text-white'}`}>
                  {bd(popupCustomer.totalDue)}
                </div>
              </div>
              {popupCustomer.isMess ? (
                <div className="space-y-2">
                  <div className="grid grid-cols-2 gap-2">
                    <div className="bg-[#161416] border border-[#2b272a] rounded-xl p-2">
                      <div className="text-[9px] text-[#adb5bd] font-bold">Active Members</div>
                      <div className="text-xs font-mono font-black mt-0.5">{popupCustomer.memberCount || 0}</div>
                    </div>
                    <div className="bg-[#161416] border border-[#2b272a] rounded-xl p-2">
                      <div className="text-[9px] text-[#adb5bd] font-bold">Equal Share / ea</div>
                      <div className="text-xs font-mono font-black mt-0.5 text-purple-300">{bd(popupCustomer.equalSplitShare || 0)}</div>
                    </div>
                  </div>
                  {popupCustomer.members && popupCustomer.members.length > 0 && (
                    <div className="bg-[#161416] border border-[#2b272a] rounded-xl divide-y divide-[#232022] max-h-32 overflow-y-auto">
                      {popupCustomer.members.map((m) => (
                        <div key={m.id} className="px-2.5 py-1.5 flex items-center justify-between text-[11px]">
                          <span className="font-bold truncate">{m.name}</span>
                          <span className="font-mono text-[#ced4da] shrink-0">{bd(Number(m.balance ?? 0))}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <div className="grid grid-cols-3 gap-2">
                  <div className="bg-[#161416] border border-[#2b272a] rounded-xl p-2">
                    <div className="text-[9px] text-[#adb5bd] font-bold">Personal</div>
                    <div className="text-xs font-mono font-black mt-0.5">{bd(popupCustomer.personalDue)}</div>
                  </div>
                  <div className="bg-[#161416] border border-[#2b272a] rounded-xl p-2">
                    <div className="text-[9px] text-[#adb5bd] font-bold">Mess Share</div>
                    <div className="text-xs font-mono font-black mt-0.5">{bd(popupCustomer.messDue)}</div>
                  </div>
                  <div className="bg-[#161416] border border-[#2b272a] rounded-xl p-2">
                    <div className="text-[9px] text-[#adb5bd] font-bold">Salfah</div>
                    <div className="text-xs font-mono font-black mt-0.5">{bd(popupCustomer.salfahDue)}</div>
                  </div>
                </div>
              )}
            </div>

            {/* LIMIT PROGRESS BAR (PERSONAL ONLY) */}
            {!popupCustomer.isMess && popupCustomer.creditLimit > 0 && (() => {
              const pct = Math.min(100, Math.max(0, (popupCustomer.totalDue / popupCustomer.creditLimit) * 100));
              const avail = r3(Math.max(0, popupCustomer.creditLimit - popupCustomer.totalDue));
              return (
                <div className="space-y-1.5">
                  <div className="flex justify-between text-[11px] text-[#ced4da] font-mono">
                    <span>Limit {bd(popupCustomer.creditLimit)}</span>
                    <span>Available {bd(avail)}</span>
                  </div>
                  <div className="h-2 rounded-full bg-[#221f21] overflow-hidden">
                    <div
                      className="h-full rounded-full bg-gradient-to-r from-emerald-400 via-amber-400 to-rose-500 transition-all"
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </div>
              );
            })()}

            {/* LAST 3 TRANSACTIONS */}
            {popupCustomer.lastTxns && popupCustomer.lastTxns.length > 0 && (
              <div className="space-y-1">
                <div className="text-[10px] font-bold text-[#adb5bd] uppercase tracking-wider">Last 3 Transactions</div>
                <div className="bg-[#0b090a] border border-[#2b272a] rounded-xl divide-y divide-[#1f1c1e]">
                  {popupCustomer.lastTxns.map((t, i) => (
                    <div key={i} className="px-3 py-2 flex items-center justify-between text-[11px] gap-2">
                      <span className="text-[#ced4da] truncate">{t.date ? `${t.date} · ` : ''}{t.label}</span>
                      <span className="font-mono font-bold text-white shrink-0">{bd(t.amount)}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* INLINE COLLECT PAYMENT FORM */}
            {showCollectSheet && (
              <div className="bg-[#0b090a] border border-amber-500/40 rounded-2xl p-3 space-y-2">
                <div className="text-xs font-black text-amber-300">Collect Khata Payment</div>
                <input
                  type="number"
                  step="0.001"
                  inputMode="decimal"
                  value={collectAmount}
                  onChange={(e) => setCollectAmount(e.target.value)}
                  placeholder="Amount (BD)"
                  className="w-full bg-[#161416] border border-[#2b272a] rounded-xl px-3 py-2.5 text-sm font-mono"
                />
                <div className="grid grid-cols-3 gap-1.5">
                  {(['CASH', 'BENEFITPAY', 'TRANSFER'] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setCollectMode(m)}
                      className={`py-1.5 rounded-lg text-[10px] font-black border cursor-pointer ${
                        collectMode === m ? 'bg-amber-500/20 border-amber-500/50 text-amber-300' : 'bg-[#161416] border-[#2b272a] text-[#adb5bd]'
                      }`}
                    >
                      {m}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  disabled={collecting}
                  onClick={() => void handleCollectPayment()}
                  className="w-full py-2.5 rounded-xl bg-amber-400 text-black text-xs font-black cursor-pointer disabled:opacity-50"
                >
                  {collecting ? 'Saving...' : 'Confirm Payment'}
                </button>
              </div>
            )}

            {/* BILL TO: PERSONAL vs MESS CHOOSER */}
            {(() => {
              const linkedMessRaw = getLinkedMessGroup(popupCustomer);
              const linkedMess = linkedMessRaw ? normalizeCustomer({ ...linkedMessRaw, isMess: true, card_type: 'MESS' }, popupCustomer.tagId) : null;
              if (popupCustomer.isMess) {
                return (
                  <button
                    type="button"
                    disabled={!popupCustomer.id}
                    onClick={() => attachForBilling(popupCustomer)}
                    className="w-full py-3 rounded-xl bg-purple-500 text-white text-xs font-black flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-40"
                  >
                    <Paperclip size={14} /> Bill to Mess: {popupCustomer.name} (÷ {popupCustomer.memberCount || 1})
                  </button>
                );
              }
              if (linkedMess) {
                return (
                  <div className="space-y-1.5">
                    <div className="text-[10px] font-bold text-[#adb5bd] uppercase tracking-wider">Bill This Customer To:</div>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => attachForBilling(popupCustomer)}
                        className="py-3 px-2 rounded-xl bg-emerald-500 text-[#052e16] text-xs font-black flex flex-col items-center justify-center gap-0.5 cursor-pointer"
                      >
                        <span>Personal</span>
                        <span className="text-[10px] font-mono opacity-80">Due {bd(popupCustomer.personalDue)}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => attachForBilling(linkedMess)}
                        className="py-3 px-2 rounded-xl bg-purple-500 text-white text-xs font-black flex flex-col items-center justify-center gap-0.5 cursor-pointer"
                      >
                        <span className="truncate max-w-full">Mess: {linkedMess.name}</span>
                        <span className="text-[10px] font-mono opacity-85">÷ {linkedMess.memberCount || 1} · {bd(linkedMess.totalDue)}</span>
                      </button>
                    </div>
                  </div>
                );
              }
              return (
                <button
                  type="button"
                  disabled={!popupCustomer.id}
                  onClick={() => attachForBilling(popupCustomer)}
                  className="w-full py-3 rounded-xl bg-emerald-500 text-[#052e16] text-xs font-black flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-40"
                >
                  <Paperclip size={14} /> Attach to Bill (Personal)
                </button>
              );
            })()}

            {/* SECONDARY ACTION BUTTONS */}
            <div className={`grid gap-2 ${popupCustomer.isMess ? 'grid-cols-3' : 'grid-cols-4'}`}>
              {!popupCustomer.isMess && (
                <button
                  type="button"
                  disabled={!popupCustomer.id}
                  onClick={() => setShowCollectSheet((v) => !v)}
                  className="py-2.5 rounded-xl bg-amber-400 text-black text-[10px] font-black flex items-center justify-center gap-1 cursor-pointer disabled:opacity-40"
                >
                  <Wallet size={12} /> Collect
                </button>
              )}
              <button
                type="button"
                disabled={!popupCustomer.id}
                onClick={() => setEditTarget({ mode: popupCustomer.isMess ? 'mess' : 'personal', target: popupCustomer })}
                className="py-2.5 rounded-xl bg-[#221f21] border border-[#383336] text-white text-[10px] font-bold flex items-center justify-center gap-1 cursor-pointer disabled:opacity-40"
              >
                <Pencil size={12} /> Edit
              </button>
              <button
                type="button"
                onClick={() => {
                  const phone = String(popupCustomer.phone || '').replace(/[^\d]/g, '');
                  const msg = popupCustomer.isMess
                    ? `Salam,\nMess Group *${popupCustomer.name}* balance:\nTotal Due: ${bd(popupCustomer.totalDue)}\nMembers: ${popupCustomer.memberCount || 0}\nEqual Share: ${bd(popupCustomer.equalSplitShare || 0)}`
                    : `Salam ${popupCustomer.name},\nYour Askar Supermarket balance summary:\nPersonal: ${bd(popupCustomer.personalDue)}\nMess Share: ${bd(popupCustomer.messDue)}\nSalfah: ${bd(popupCustomer.salfahDue)}\nTotal Due: ${bd(popupCustomer.totalDue)}`;
                  window.open(phone ? `https://wa.me/${phone}?text=${encodeURIComponent(msg)}` : `https://wa.me/?text=${encodeURIComponent(msg)}`, '_blank');
                }}
                className="py-2.5 rounded-xl bg-[#0b090a] border border-emerald-500/40 text-emerald-300 text-[11px] font-bold flex items-center justify-center gap-1 cursor-pointer"
              >
                <MessageCircle size={13} /> WhatsApp
              </button>
              <button
                type="button"
                disabled={!popupCustomer.id}
                onClick={() => {
                  window.open(`/tab/${encodeURIComponent(popupCustomer.id)}?auth=true`, '_blank');
                }}
                className="py-2.5 rounded-xl bg-[#221f21] border border-[#383336] text-white text-[11px] font-bold flex items-center justify-center gap-1 cursor-pointer disabled:opacity-40"
              >
                <FileText size={13} /> Statement
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ══ CHARGE / CHECKOUT SHEET ════════════════════════════════════════════ */}
      {showCharge && (
        <div className="fixed inset-0 z-50 bg-black/80 flex flex-col justify-end">
          <div className="w-full max-w-lg mx-auto bg-[#161416] border-t border-[#2b272a] rounded-t-3xl p-4 pb-[max(1.25rem,env(safe-area-inset-bottom))] space-y-3 max-h-[88dvh] overflow-y-auto">
            <div className="flex items-center justify-between">
              <div className="text-base font-black">Checkout ({totalItems})</div>
              <div className="flex items-center gap-2">
                <button type="button" onClick={handleHoldBill} className="px-2.5 py-1 rounded-lg bg-[#221f21] text-[11px] font-bold flex items-center gap-1 cursor-pointer">
                  <PauseCircle size={13} /> Hold
                </button>
                <button type="button" onClick={() => setShowCharge(false)} className="p-1.5 rounded-full bg-[#221f21] cursor-pointer"><X size={15} /></button>
              </div>
            </div>

            <div className="bg-[#0b090a] border border-[#2b272a] rounded-2xl divide-y divide-[#1f1c1e] max-h-44 overflow-y-auto">
              {cart.map((l) => (
                <div key={l.productId} className="p-2.5 flex items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-bold truncate">{l.name}</div>
                    <div className="text-[10px] font-mono text-[#adb5bd]">{bd(l.unitPrice)} each</div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button type="button" onClick={() => updateLineQty(l.productId, -1)} className="p-1.5 rounded-lg bg-[#221f21] cursor-pointer"><Minus size={12} /></button>
                    <span className="w-7 text-center text-xs font-mono font-black">{l.qty}</span>
                    <button type="button" onClick={() => updateLineQty(l.productId, 1)} className="p-1.5 rounded-lg bg-[#221f21] cursor-pointer"><Plus size={12} /></button>
                    <button type="button" onClick={() => setCart((prev) => prev.filter((x) => x.productId !== l.productId))} className="p-1.5 text-rose-400 cursor-pointer"><Trash2 size={13} /></button>
                  </div>
                </div>
              ))}
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div className="bg-[#0b090a] border border-[#2b272a] rounded-xl px-3 py-2">
                <label className="text-[9px] font-bold text-[#adb5bd]">DISCOUNT (BD)</label>
                <input type="number" step="0.001" inputMode="decimal" value={discountBhd} onChange={(e) => setDiscountBhd(e.target.value)} placeholder="0.000" className="w-full bg-transparent text-sm font-mono font-bold outline-none" />
              </div>
              <div className="bg-[#0b090a] border border-emerald-500/40 rounded-xl px-3 py-2 text-right">
                <div className="text-[9px] font-bold text-[#adb5bd]">TOTAL DUE</div>
                <div className="text-lg font-mono font-black text-emerald-300">{bd(total)}</div>
              </div>
            </div>

            <div className="grid grid-cols-4 gap-1.5">
              {([
                { id: 'CASH', label: 'Cash', icon: Banknote },
                { id: 'BENEFITPAY', label: 'Benefit', icon: Smartphone },
                { id: 'CARD', label: 'Card', icon: CreditCard },
                { id: 'KHATA', label: 'Credit', icon: BookOpen }
              ] as Array<{ id: PayMode; label: string; icon: any }>).map((m) => {
                const Icon = m.icon;
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => setPayMode(m.id)}
                    className={`py-2.5 rounded-xl border flex flex-col items-center gap-1 text-[10px] font-black cursor-pointer ${
                      payMode === m.id ? 'bg-emerald-500/20 border-emerald-500/60 text-emerald-300' : 'bg-[#0b090a] border-[#2b272a] text-[#adb5bd]'
                    }`}
                  >
                    <Icon size={16} />
                    {m.label}
                  </button>
                );
              })}
            </div>

            {payMode === 'CASH' && (
              <div className="space-y-2">
                <div className="flex gap-1.5">
                  {[0.5, 1, 5, 10, 20].map((v) => (
                    <button key={v} type="button" onClick={() => setTendered(v.toFixed(3))} className="flex-1 py-1.5 rounded-lg bg-[#221f21] text-[10px] font-mono font-bold cursor-pointer">
                      {v}
                    </button>
                  ))}
                </div>
                <div className="flex items-center justify-between bg-[#0b090a] border border-[#2b272a] rounded-xl px-3 py-2 text-xs">
                  <input type="number" step="0.001" inputMode="decimal" value={tendered} onChange={(e) => setTendered(e.target.value)} placeholder={`Received (${total.toFixed(3)})`} className="bg-transparent font-mono font-bold outline-none w-36" />
                  <span className="font-mono font-black text-emerald-300">Change: {bd(changeDue)}</span>
                </div>
              </div>
            )}

            {payMode === 'KHATA' && (() => {
              const linkedMessRaw = attachedCustomer ? getLinkedMessGroup(attachedCustomer) : null;
              const q = creditPickerQuery.trim().toLowerCase();
              const pickerPersonal = customers
                .filter((c) => !q || `${c.name || ''} ${c.phone || ''}`.toLowerCase().includes(q))
                .slice(0, 6);
              const pickerMess = messGroups
                .filter((g) => !q || String(g.group_name || '').toLowerCase().includes(q))
                .slice(0, 6);

              return (
                <div className="bg-[#0b090a] border border-[#2b272a] rounded-xl p-2.5 text-xs space-y-2">
                  {/* Personal vs Mess toggle */}
                  <div className="grid grid-cols-2 gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setCreditPickerMode('personal');
                        if (attachedCustomer?.isMess) setAttachedCustomer(null);
                      }}
                      className={`py-1.5 rounded-lg text-[11px] font-black border cursor-pointer ${
                        creditPickerMode === 'personal' && !attachedCustomer?.isMess
                          ? 'bg-emerald-500/20 border-emerald-500/60 text-emerald-300'
                          : 'bg-[#161416] border-[#2b272a] text-[#adb5bd]'
                      }`}
                    >
                      Personal
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setCreditPickerMode('mess');
                        if (linkedMessRaw) {
                          setAttachedCustomer(normalizeCustomer({ ...linkedMessRaw, isMess: true, card_type: 'MESS' }, attachedCustomer?.tagId));
                        } else if (attachedCustomer && !attachedCustomer.isMess) {
                          setAttachedCustomer(null);
                        }
                      }}
                      className={`py-1.5 rounded-lg text-[11px] font-black border cursor-pointer ${
                        creditPickerMode === 'mess' || attachedCustomer?.isMess
                          ? 'bg-purple-500/20 border-purple-500/60 text-purple-300'
                          : 'bg-[#161416] border-[#2b272a] text-[#adb5bd]'
                      }`}
                    >
                      Mess Group
                    </button>
                  </div>

                  {attachedCustomer ? (
                    <div className="flex items-center justify-between gap-2 px-1">
                      <div className="min-w-0">
                        <span className="font-black truncate">{attachedCustomer.name}</span>
                        {attachedCustomer.isMess ? (
                          <span className="ml-1.5 px-1.5 py-0.5 rounded bg-purple-500/20 text-purple-300 text-[9px] font-black">
                            MESS ÷ {attachedCustomer.memberCount || 1}
                          </span>
                        ) : (
                          <span className="ml-1.5 px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 text-[9px] font-black">
                            PERSONAL
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <span className="font-mono text-amber-300">
                          {attachedCustomer.isMess && attachedCustomer.memberCount
                            ? `${bd(total / attachedCustomer.memberCount)} / ea`
                            : `New Due: ${bd(attachedCustomer.totalDue + total)}`}
                        </span>
                        <button type="button" onClick={() => setAttachedCustomer(null)} className="text-[#adb5bd] cursor-pointer"><X size={13} /></button>
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      <input
                        value={creditPickerQuery}
                        onChange={(e) => setCreditPickerQuery(e.target.value)}
                        placeholder={creditPickerMode === 'mess' ? 'Search mess group...' : 'Search personal customer...'}
                        className="w-full bg-[#161416] border border-[#2b272a] rounded-lg px-2.5 py-1.5 text-xs outline-none"
                      />
                      <div className="max-h-28 overflow-y-auto divide-y divide-[#1f1c1e]">
                        {creditPickerMode === 'mess' ? (
                          pickerMess.map((g) => {
                            const mc = normalizeCustomer({ ...g, isMess: true, card_type: 'MESS' });
                            return (
                              <button
                                key={`pm_${g.id}`}
                                type="button"
                                onClick={() => {
                                  setAttachedCustomer(mc);
                                  setCreditPickerQuery('');
                                }}
                                className="w-full py-1.5 px-1 flex items-center justify-between text-left hover:bg-[#161416] cursor-pointer"
                              >
                                <span className="font-bold truncate">{mc.name} ({mc.memberCount || 0})</span>
                                <span className="font-mono text-purple-300 shrink-0">{bd(mc.totalDue)}</span>
                              </button>
                            );
                          })
                        ) : (
                          pickerPersonal.map((raw) => {
                            const pc = normalizeCustomer(raw);
                            return (
                              <button
                                key={`pp_${pc.id}`}
                                type="button"
                                onClick={() => {
                                  setAttachedCustomer(pc);
                                  setCreditPickerQuery('');
                                }}
                                className="w-full py-1.5 px-1 flex items-center justify-between text-left hover:bg-[#161416] cursor-pointer"
                              >
                                <span className="font-bold truncate">{pc.name}</span>
                                <span className="font-mono text-emerald-300 shrink-0">{bd(pc.totalDue)}</span>
                              </button>
                            );
                          })
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })()}

            <button
              type="button"
              disabled={checkingOut}
              onClick={() => void handleCompleteSale()}
              className="w-full py-3.5 rounded-2xl bg-emerald-500 text-[#052e16] text-sm font-black cursor-pointer disabled:opacity-50"
            >
              {checkingOut ? 'Completing Sale...' : `Complete Sale · ${bd(total)}`}
            </button>
          </div>
        </div>
      )}

      {/* ══ RECEIPT SUCCESS SHEET ══════════════════════════════════════════════ */}
      {receipt && (
        <div className="fixed inset-0 z-50 bg-black/85 flex items-center justify-center p-4">
          <div className="bg-[#161416] border border-emerald-500/40 rounded-3xl p-5 w-full max-w-sm space-y-4 text-center">
            <div className="w-12 h-12 rounded-2xl bg-emerald-500/20 text-emerald-300 flex items-center justify-center mx-auto">
              <CheckCircle2 size={28} />
            </div>
            <div>
              <div className="text-lg font-black">Sale Completed</div>
              <div className="text-xs font-mono text-[#adb5bd]">{receipt.invoiceNo} · {receipt.payMode}</div>
              <div className="text-2xl font-mono font-black text-emerald-300 mt-1">{bd(receipt.total)}</div>
              {receipt.isMess && receipt.splitAmount !== null && (
                <div className="text-[11px] font-mono text-purple-300 mt-1">
                  Mess Split: {bd(receipt.splitAmount)} × {receipt.memberCount} members
                </div>
              )}
              <div className="inline-flex items-center gap-1 mt-2 px-2.5 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/35 text-[10px] font-bold text-emerald-300">
                🙏 Thank You sent to Sunmi screen
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <button type="button" onClick={() => void handlePrintOnSunmi()} className="py-3 rounded-xl bg-[#221f21] border border-[#383336] text-xs font-black flex items-center justify-center gap-1.5 cursor-pointer">
                <Printer size={15} /> Print on Sunmi
              </button>
              <button type="button" onClick={() => handleShareWhatsAppReceipt(receipt)} className="py-3 rounded-xl bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 text-xs font-black flex items-center justify-center gap-1.5 cursor-pointer">
                <MessageCircle size={15} /> WhatsApp
              </button>
            </div>
            <button type="button" onClick={() => setReceipt(null)} className="w-full py-3 rounded-xl bg-emerald-500 text-[#052e16] text-sm font-black cursor-pointer">
              New Bill
            </button>
          </div>
        </div>
      )}

      {/* ══ HELD BILLS SHEET ═══════════════════════════════════════════════════ */}
      {showHeldSheet && (
        <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4">
          <div className="bg-[#161416] border border-[#2b272a] rounded-2xl p-4 w-full max-w-sm space-y-2.5">
            <div className="flex items-center justify-between">
              <div className="text-sm font-black">Held Bills ({heldBills.length})</div>
              <button type="button" onClick={() => setShowHeldSheet(false)} className="cursor-pointer"><X size={16} /></button>
            </div>
            {heldBills.length === 0 ? (
              <div className="text-xs text-[#adb5bd] py-4 text-center">No parked bills.</div>
            ) : (
              heldBills.map((h) => (
                <div key={h.id} className="bg-[#0b090a] border border-[#2b272a] rounded-xl p-2.5 flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-xs font-bold truncate">{h.label}</div>
                    <div className="text-[10px] text-[#adb5bd]">{h.lines.length} items</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setCart(h.lines);
                      setAttachedCustomer(h.customer);
                      setHeldBills((prev) => prev.filter((x) => x.id !== h.id));
                      setShowHeldSheet(false);
                      setTab('bill');
                    }}
                    className="px-3 py-1.5 rounded-lg bg-emerald-500 text-[#052e16] text-xs font-black cursor-pointer"
                  >
                    Resume
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      )}
      {/* ══ EDIT CUSTOMER / MESS SHEET (FULL SUNMI PARITY) ═══════════════════ */}
      {editTarget && (
        <MobileKhataEditSheet
          apiBase={base}
          mode={editTarget.mode}
          target={editTarget.target}
          allCustomers={customers}
          allMessGroups={messGroups}
          onClose={() => setEditTarget(null)}
          showToast={showToast}
          onSaved={(msg, updated) => {
            showToast(msg, 'success');
            setEditTarget(null);
            void loadCustomers();
            if (popupCustomer && updated && String(popupCustomer.id) === String(updated.id)) {
              const next = { ...popupCustomer, name: updated.name || popupCustomer.name, phone: updated.phone ?? popupCustomer.phone };
              setPopupCustomer(next);
              if (!next.isMess) void enrichCustomerPopup(next);
            }
          }}
        />
      )}
      {/* ══ MANAGER PIN OVERRIDE MODAL (CREDIT LIMIT EXCEEDED / FREEZE) ══════ */}
      {limitOverride && (
        <div className="fixed inset-0 z-[75] bg-black/85 backdrop-blur-sm flex items-center justify-center p-4">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const clean = overridePin.trim();
              if (clean.length < 3) {
                setOverrideErr('Enter Manager PIN');
                return;
              }
              setOverrideBusy(true);
              setOverrideErr('');
              try {
                const vr = await fetch(`${base}/api/employees/verify-pin`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ pin: clean })
                });
                const vd = await vr.json();
                const role = String(vd?.employee?.role || vd?.role || '').toUpperCase();
                if (!vr.ok || !vd?.success) {
                  setOverrideErr(vd?.error || 'Invalid PIN');
                  return;
                }
                if (role && !['MANAGER', 'ADMIN', 'OWNER'].includes(role)) {
                  setOverrideErr('Manager / Owner PIN required');
                  return;
                }
                try { localStorage.setItem('askar_role', 'MANAGER'); } catch {}
                setManagerSessionPin(clean);
                setLimitOverride(null);
                setOverridePin('');
                showToast('Manager override authorized — completing sale...', 'success');
                void handleCompleteSale(clean);
              } catch {
                setOverrideErr('Server unreachable');
              } finally {
                setOverrideBusy(false);
              }
            }}
            className="bg-[#161416] border border-amber-500/50 rounded-3xl p-5 w-full max-w-xs space-y-3"
          >
            <div className="flex items-center justify-between">
              <div className="text-sm font-black text-amber-300 flex items-center gap-1.5">
                <Lock size={15} /> Manager Authorization
              </div>
              <button type="button" onClick={() => setLimitOverride(null)} className="text-[#adb5bd] cursor-pointer"><X size={16} /></button>
            </div>
            <p className="text-[11px] text-[#ced4da] leading-snug">{limitOverride.error}</p>
            {limitOverride.customer && (
              <div className="bg-[#0b090a] border border-[#2b272a] rounded-xl p-2.5 text-[11px] font-mono space-y-1">
                <div className="flex justify-between"><span className="text-[#adb5bd]">Current Debt:</span><span>{bd(Number(limitOverride.customer.currentDebt || 0))}</span></div>
                <div className="flex justify-between"><span className="text-[#adb5bd]">This Bill:</span><span>{bd(Number(limitOverride.customer.billAmount || 0))}</span></div>
                <div className="flex justify-between font-black text-amber-300 border-t border-[#232022] pt-1"><span>Projected:</span><span>{bd(Number(limitOverride.customer.projectedDebt || 0))}</span></div>
                <div className="flex justify-between text-rose-400"><span>Limit / Over:</span><span>{bd(Number(limitOverride.customer.creditLimit || 0))} (+{bd(Number(limitOverride.customer.excessAmount || 0))})</span></div>
              </div>
            )}
            <input
              type="password"
              inputMode="numeric"
              autoFocus
              value={overridePin}
              onChange={(e) => setOverridePin(e.target.value)}
              placeholder="Manager PIN"
              className="w-full text-center tracking-[0.4em] text-lg font-mono bg-[#0b090a] border border-[#2b272a] focus:border-amber-500/60 outline-none rounded-xl py-3"
            />
            {overrideErr && <div className="text-[11px] text-rose-400 font-bold text-center">{overrideErr}</div>}
            <div className="flex gap-2">
              <button type="button" onClick={() => setLimitOverride(null)} className="px-3.5 py-2.5 rounded-xl bg-[#221f21] text-xs font-bold cursor-pointer">
                Cancel
              </button>
              <button type="submit" disabled={overrideBusy} className="flex-1 py-2.5 rounded-xl bg-amber-400 text-black text-xs font-black cursor-pointer disabled:opacity-50">
                {overrideBusy ? 'Verifying...' : 'Authorize & Sell'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};

export default MobilePosApp;
