import { useState, useEffect, useMemo, lazy, Suspense } from 'react';
import {
  X,
  Smartphone,
  Banknote,
  CreditCard,
  CheckCircle2,
  Printer,
  Copy,
  Check,
  RefreshCw,
  Settings,
  Coins
} from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { printFullReceipt, formatSaleReceiptText } from '../utils/printer';
import { getPrinterStyleConfig } from '../utils/printerConfig';
import {
  getNetworkPrinterConfig,
  setNetworkPrinterConfig,
  testSunmiNetworkPrint,
  isNativeSunmiHardware
} from '../utils/networkPrinter';
import { generateNbrTlvBase64 } from '../utils/nbrQr';
import { openCashDrawer } from '../services/cashDrawerService';
import { playThankYouVoice } from '../utils/sound';
import { saveSaleOffline } from '../utils/nativeDb';
import {
  BenefitPayConfig,
  getStoredBenefitPayConfig,
  fetchBenefitPayConfig,
  generateBenefitPayPayload,
} from '../utils/benefitPay';
const BenefitPayConfigModal = lazy(() => import('./BenefitPayConfigModal'));
import { DEFAULT_EDGE_API_URL } from '../utils/apiConfig';
import { getRegionalIsoString, getSynchronizedDate } from '../utils/time';
import { saveRecentSale } from '../services/recentSalesService';
import { safeUUID } from '../utils/idUtils';
import { calcChangeDue } from '../utils/posMath';

export interface PaymentItem {
  id: string;
  name: string;
  price?: number;
  qty?: number;
  unitCost?: number;
  sellingPrice?: number;
  purchasePrice?: number;
  quantity?: number;
  vatRate?: number;
  taxRate?: number;
}

export interface PaymentModalProps {
  isOpen: boolean;
  onClose: () => void;
  totalAmount?: number;
  total?: number;
  subtotal?: number;
  vat?: number;
  cart?: PaymentItem[];
  customer?: { id: string; name: string; currentBalance?: number; cardUid?: string | null } | null;
  apiBase?: string;
  initialMethod?: 'CASH' | 'BENEFIT_PAY' | 'CARD';
  invoiceNo?: string;
  autoPrintReceipt?: boolean;
  onToggleAutoPrint?: (enabled: boolean) => void;
  onSuccess?: (receiptData: any) => void;
  onComplete?: () => void;
  initialBenefitPayment?: any;
  receiptFormat?: '58mm' | '80mm';
  onReceiptFormatChange?: (format: '58mm' | '80mm') => void;
}

export default function PaymentModal({
  isOpen,
  onClose,
  totalAmount: propTotalAmount,
  total: propTotal,
  subtotal: propSubtotal = 0,
  vat: propVat = 0,
  cart = [],
  customer,
  apiBase = 'http://localhost:3000',
  initialMethod = 'BENEFIT_PAY',
  invoiceNo: propInvoiceNo,
  autoPrintReceipt,
  onToggleAutoPrint,
  onSuccess,
  onComplete,
  initialBenefitPayment,
  receiptFormat: propReceiptFormat,
  onReceiptFormatChange,
}: PaymentModalProps) {
  const totalAmount = propTotalAmount !== undefined ? propTotalAmount : (propTotal !== undefined ? propTotal : 0);
  const subtotal = propSubtotal;
  const vat = propVat;
  const [selectedMethod, setSelectedMethod] = useState<'CASH' | 'BENEFIT_PAY' | 'CARD'>(initialMethod);

  // Thermal paper roll width (58mm Compact vs 80mm Standard)
  const [receiptFormat, setReceiptFormat] = useState<'58mm' | '80mm'>(() => {
    if (propReceiptFormat) return propReceiptFormat;
    try {
      const saved = localStorage.getItem('pos_receipt_format');
      if (saved === '80mm') return '80mm';
    } catch { }
    return '58mm';
  });

  useEffect(() => {
    if (propReceiptFormat && propReceiptFormat !== receiptFormat) {
      setReceiptFormat(propReceiptFormat);
    }
  }, [propReceiptFormat]);

  const handleFormatSelect = (format: '58mm' | '80mm') => {
    setReceiptFormat(format);
    try {
      localStorage.setItem('pos_receipt_format', format);
    } catch { }
    if (onReceiptFormatChange) onReceiptFormatChange(format);
  };

  // Selective Auto-Print Preference
  const [autoPrint, setAutoPrint] = useState<boolean>(() => {
    if (autoPrintReceipt !== undefined) return autoPrintReceipt;
    try {
      const saved = localStorage.getItem('pos_auto_print_receipt');
      if (saved !== null) return JSON.parse(saved);
    } catch { }
    return false;
  });

  useEffect(() => {
    if (autoPrintReceipt !== undefined) {
      setAutoPrint(autoPrintReceipt);
    }
  }, [autoPrintReceipt]);

  // BenefitPay Owner Account Configuration
  const [benefitConfig, setBenefitConfig] = useState<BenefitPayConfig>(getStoredBenefitPayConfig);
  const [showBenefitConfigModal, setShowBenefitConfigModal] = useState(false);

  // Network Sunmi Printer State (Billing on Laptop -> Printing on Sunmi)
  const [printerConfig, setPrinterConfigState] = useState(getNetworkPrinterConfig);
  const [testingSunmi, setTestingSunmi] = useState(false);
  const isNative = isNativeSunmiHardware();

  useEffect(() => {
    const handlePrinterCfg = () => {
      setPrinterConfigState(getNetworkPrinterConfig());
      const pCfg = getPrinterStyleConfig();
      if (pCfg.paperWidth) {
        setReceiptFormat(pCfg.paperWidth);
      }
    };
    window.addEventListener('pos-printer-config-changed', handlePrinterCfg);
    return () => window.removeEventListener('pos-printer-config-changed', handlePrinterCfg);
  }, []);

  const [copiedIban, setCopiedIban] = useState(false);

  useEffect(() => {
    const handleConfigUpdate = (e: any) => {
      setBenefitConfig(e.detail || getStoredBenefitPayConfig());
    };
    window.addEventListener('benefitpay_config_updated', handleConfigUpdate);
    return () => window.removeEventListener('benefitpay_config_updated', handleConfigUpdate);
  }, []);

  // Dynamically refresh BenefitPay owner settings from backend server when modal opens
  useEffect(() => {
    if (isOpen) {
      fetchBenefitPayConfig(apiBase).then((remote) => {
        if (remote) setBenefitConfig(remote);
      }).catch(() => { });
    }
  }, [isOpen, apiBase]);

  // Stable session invoice number (persisted for the duration of this payment modal)
  const activeInvoiceNo = useMemo(() => {
    return propInvoiceNo || `INV-${Date.now().toString().slice(-6)}`;
  }, [propInvoiceNo, isOpen]);

  // Generate unique transaction reference for this payment session
  const transactionRef = useMemo(() => {
    const timestamp = Date.now().toString().slice(-6);
    const rand = Math.floor(1000 + Math.random() * 9000);
    return `BP-TXN-${timestamp}-${rand}`;
  }, [totalAmount, isOpen]);

  // QR Code format toggle for Fawri+ (BenefitPay App JSON vs Raw IBAN vs EMVCo Merchant)
  const [qrFormat, setQrFormat] = useState<'BENEFIT_JSON' | 'RAW_IBAN' | 'EMV_MERCHANT'>('BENEFIT_JSON');

  // Fawri+ Dynamic QR Code Payload (generated via benefitPay utility)
  const qrPayload = useMemo(() => {
    return generateBenefitPayPayload(totalAmount, activeInvoiceNo, benefitConfig, qrFormat);
  }, [totalAmount, activeInvoiceNo, benefitConfig, qrFormat]);

  // Bahrain NBR Simplified Tax Invoice QR (Article 53 TLV Base64)
  const nbrPayload = useMemo(() => {
    return generateNbrTlvBase64({
      sellerName: 'LAYALI SUPERMARKET',
      vatNumber: '200012345678901',
      timestamp: new Date(),
      total: totalAmount,
      vatAmount: vat,
    });
  }, [totalAmount, vat]);

  // Processing & Confirmation state
  const [processing, setProcessing] = useState(false);
  const [webhookAutoSettled, setWebhookAutoSettled] = useState(false);
  const [completedSale, setCompletedSale] = useState<{
    invoiceNo: string;
    paidAmount: number;
    paymentMethod: string;
    transactionRef?: string;
    cashTendered?: number;
    changeDue?: number;
    createdAt: string;
  } | null>(null);

  const [copiedRef, setCopiedRef] = useState(false);
  const [cashTendered, setCashTendered] = useState<string>('');
  const [tenderedAmount, setTenderedAmount] = useState<number>(totalAmount);

  useEffect(() => {
    if (isOpen && !completedSale) {
      setSelectedMethod(initialMethod);
      setCompletedSale(null);
      setProcessing(false);
      setCashTendered('');
      setTenderedAmount(totalAmount);
    }
  }, [isOpen, initialMethod]);

  // Cash Tendered & Change Calculations using Unified posMath Engine
  const parsedTender = parseFloat(cashTendered);
  const tenderInput = selectedMethod === 'CASH'
    ? (cashTendered.trim() !== '' && !isNaN(parsedTender) ? parsedTender : tenderedAmount)
    : totalAmount;
  const tenderCalc = calcChangeDue(tenderInput, totalAmount);
  const activeTendered = tenderCalc.tenderedAmount;
  const changeDue = tenderCalc.changeDue;
  const isShort = selectedMethod === 'CASH' && tenderCalc.isShort && cashTendered.trim() !== '';

  if (!isOpen) return null;

  // Copy reference code to clipboard
  const handleCopyRef = () => {
    try {
      if (typeof navigator !== 'undefined' && navigator?.clipboard?.writeText) {
        navigator.clipboard.writeText(transactionRef);
      }
    } catch (_) {}
    setCopiedRef(true);
    setTimeout(() => setCopiedRef(false), 2000);
  };

  // Complete checkout process (supports manual cashier click or automated BenefitPay webhook)
  const executePayment = async (overrideMethod?: 'CASH' | 'BENEFIT_PAY' | 'CARD', overrideRef?: string) => {
    if (processing) return;
    const finalMethod = overrideMethod || selectedMethod;
    const finalRef = overrideRef || (finalMethod === 'BENEFIT_PAY' ? transactionRef : undefined);
    setProcessing(true);

    try {
      const configuredTerminalId = typeof window !== 'undefined'
        ? (localStorage.getItem('terminal_id') || localStorage.getItem('active_terminal_id') || 'T1')
        : 'T1';

      const salePayload = {
        id: safeUUID(),
        tenantId: 'tenant_askar_01',
        terminalId: configuredTerminalId,
        storeId: 'store_askar_01',
        invoiceNo: activeInvoiceNo,
        cart,
        subtotal,
        vat,
        vatTotal: vat,
        total: totalAmount,
        paymentType: finalMethod,
        customerId: customer ? customer.id : null,
        transactionRef: finalRef,
        cashTendered: finalMethod === 'CASH' ? activeTendered : undefined,
        changeDue: finalMethod === 'CASH' ? changeDue : undefined,
        items: cart.map((item) => {
          const qty = item.quantity ?? (item as any).qty ?? 1;
          const unitPrice = item.sellingPrice ?? (item as any).price ?? 0;
          const lineTotal = Number((unitPrice * qty).toFixed(3));
          const prodName = item.name || (item as any).productName || 'Item';
          return {
            id: item.id || `si_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
            productId: item.id || (item as any).productId,
            name: prodName,
            productName: prodName,
            barcode: (item as any).barcode || item.id,
            quantity: qty,
            qty,
            price: unitPrice,
            sellingPrice: unitPrice,
            priceAtSale: unitPrice,
            unitPrice: unitPrice,
            total_price: lineTotal,
            total: lineTotal,
            costAtSale: item.purchasePrice || (item as any).unitCost || 0,
            unitCost: item.purchasePrice || (item as any).unitCost || 0,
          };
        }),
      };

      // Authorised POS terminal handshake header (required by requirePosOrManagerAuth middleware)
      const posAuthHeaders = {
        'Content-Type': 'application/json',
        'x-pos-client': 'sunmi-d2mini',
      };

      let data: any = null;
      try {
        const timeoutSignal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(4000)
          : undefined;

        const res = await fetch(`${apiBase || ''}/checkout`, {
          method: 'POST',
          headers: posAuthHeaders,
          body: JSON.stringify(salePayload),
          signal: timeoutSignal
        });
        if (res.ok) {
          data = await res.json();
        } else {
          try { data = await res.json(); } catch { }
        }
      } catch (netErr) {
        console.warn('Payment checkout network notice (initiating instant local zero-block fallback):', netErr);
      }

      // Try failover alternative server if primary failed
      if (!data || !data.success) {
        const altCandidates = [DEFAULT_EDGE_API_URL].filter(u => !apiBase.startsWith(u));
        for (const altBase of altCandidates) {
          try {
            const altSignal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
              ? AbortSignal.timeout(3000)
              : undefined;

            const altRes = await fetch(`${altBase}/checkout`, {
              method: 'POST',
              headers: posAuthHeaders,
              body: JSON.stringify(salePayload),
              signal: altSignal
            });
            if (altRes.ok) {
              const altData = await altRes.json();
              if (altData && altData.success) {
                data = altData;
                localStorage.setItem('master_server_url', altBase);
                break;
              }
            }
          } catch { }
        }
      }

      // Zero-block safeguard: Even if master server is unavailable, complete sale locally and print
      const isOnlineSuccess = Boolean(data && data.success);
      const verifiedInvoiceNo = isOnlineSuccess
        ? (data.formattedInvoice || data.invoice || data.invoiceNo || activeInvoiceNo)
        : activeInvoiceNo;

      if (!isOnlineSuccess) {
        saveSaleOffline({
          ...salePayload,
          id: salePayload.id || verifiedInvoiceNo,
          invoiceNo: verifiedInvoiceNo,
          offlineTimestamp: getRegionalIsoString()
        }).catch((err) => console.warn('Offline save error:', err));
      }

      const finalReceiptData = {
        invoiceNo: verifiedInvoiceNo,
        paidAmount: totalAmount,
        paymentMethod: finalMethod,
        transactionRef: finalRef,
        cashTendered: finalMethod === 'CASH' ? activeTendered : undefined,
        changeDue: finalMethod === 'CASH' ? changeDue : undefined,
        createdAt: getRegionalIsoString(),
      };

      // 💾 Persist to durable recent sales history for instant cashier reprint
      try {
        saveRecentSale({
          invoiceNo: finalReceiptData.invoiceNo,
          total: totalAmount,
          subtotal,
          vat,
          items: (cart || []).map((c: any) => ({
            name: c.name,
            nameAr: c.nameAr || c.name_ar,
            qty: c.qty ?? c.quantity ?? 1,
            price: c.price ?? c.sellingPrice ?? 0,
            vatRate: c.vatRate,
            is_weighed_item: c.is_weighed_item || c.isScaleItem,
            scaleWeight: c.scaleWeight
          })),
          paymentMode: finalMethod,
          timestamp: finalReceiptData.createdAt,
          customerName: customer?.name,
          customerPhone: (customer as any)?.phone || undefined,
          customerCardUid: customer?.cardUid || undefined,
          customerId: customer?.id || undefined,
          cashTendered: finalMethod === 'CASH' ? activeTendered : undefined,
          changeDue: finalMethod === 'CASH' ? changeDue : undefined,
          cashierName: localStorage.getItem('active_shift_cashier') || 'Register 01',
          transactionRef: finalRef,
        });
      } catch (saveRecentErr) {
        console.warn('Failed saving recent sale:', saveRecentErr);
      }

      // Strict hardware rule: Only trigger RJ11 solenoid kick on CASH payment!
      // BenefitPay Fawri+ keeps drawer physically locked.
      if (finalMethod === 'CASH') {
        openCashDrawer(changeDue).catch(() => { });
      }

      setCompletedSale(finalReceiptData);
      onSuccess?.(finalReceiptData);
      onComplete?.();
      playThankYouVoice('SALE');

      // Print full NBR VAT receipt via printer utility / Web Worker (if auto-print enabled)
      if (autoPrint) {
        const hasMess = Boolean((customer as any)?.hasMessGroup || ((customer as any)?.messes && (customer as any)?.messes.length > 0));
        let custPrevBal = 0;
        if ((customer as any)?.personalBalance !== undefined && (customer as any)?.personalBalance !== null) {
          custPrevBal = Number((customer as any).personalBalance);
        } else if (hasMess && Array.isArray((customer as any)?.messes)) {
          const mDebt = (customer as any).messes.reduce((s: number, m: any) => s + Number(m.memberShare ?? m.myShare ?? 0), 0);
          custPrevBal = Math.max(0, Number((Number((customer as any).balance || 0) - mDebt).toFixed(3)));
        } else {
          custPrevBal = Number((customer as any)?.balance ?? (customer as any)?.currentBalance ?? 0);
        }
        const isKhataSale = (finalMethod as string) === 'KHATA' || (finalMethod as string) === 'CREDIT' || (finalMethod as string) === 'CREDIT_PERSONAL';
        const finalBal = Number((custPrevBal + totalAmount).toFixed(3));

        printFullReceipt({
          invoiceNo: finalReceiptData.invoiceNo,
          items: (cart || []) as any,
          subtotal,
          vat,
          total: totalAmount,
          paymentMode: finalMethod,
          cashTendered: finalMethod === 'CASH' ? activeTendered : undefined,
          changeDue: finalMethod === 'CASH' ? changeDue : undefined,
          customerName: customer?.name,
          customerCardUid: customer?.cardUid || undefined,
          customerId: customer?.id || undefined,
          customerUuid: customer?.id || undefined,
          previousBalance: isKhataSale ? custPrevBal : undefined,
          newBalance: isKhataSale ? finalBal : undefined,
          personalBalance: isKhataSale ? finalBal : undefined,
          messBalance: (customer as any)?.messShare !== undefined ? Number((customer as any).messShare) : undefined,
          hasMessGroup: hasMess,
          cashierName: 'Register 01',
          transactionRef: finalRef,
        }).catch(() => { });
      }
    } catch (err) {
      console.error('Payment checkout error:', err);
    } finally {
      setProcessing(false);
    }
  };

  const handleConfirmPayment = () => executePayment();

  // ⚡ BenefitPay Fawri+ Automated Webhook & Remote Polling Engine
  // Listens via:
  // 1. window event 'sunmi-remote-benefit-success' (dispatched by App.tsx from Cloudflare Edge heartbeat)
  // 2. High-speed 1.5-second active polling of /api/register/command?terminalId=... while modal is open
  // 3. Fastify WebSocket /ws bus fallback (for local network POS)
  useEffect(() => {
    if (!isOpen || completedSale) return;

    let isSubscribed = true;

    const handleBenefitPaymentEvent = async (detail: any) => {
      if (!isSubscribed || completedSale || processing) return;

      const receivedAmt = detail?.amount !== undefined && detail?.amount !== null ? Number(detail.amount) : null;
      const refNumber = detail?.referenceNumber || detail?.ref || transactionRef;

      // Validate amount match (within 0.005 BD tolerance for currency rounding)
      const matchesAmount = receivedAmt === null || Math.abs(receivedAmt - totalAmount) < 0.005;
      const matchesInvoice = Boolean(detail?.invoiceNo && activeInvoiceNo && detail.invoiceNo === activeInvoiceNo);
      const matchesRef = Boolean(detail?.referenceNumber && transactionRef && (
        detail.referenceNumber === transactionRef ||
        detail.referenceNumber.includes(transactionRef) ||
        transactionRef.includes(detail.referenceNumber)
      ));

      if (matchesAmount || matchesInvoice || matchesRef) {
        console.log(`⚡ [BenefitPay Webhook] Instant Fawri+ payment verified (BHD ${(receivedAmt ?? totalAmount).toFixed(3)}, Ref: ${refNumber})! Auto-settling sale...`);
        if (isSubscribed) {
          setWebhookAutoSettled(true);
          setSelectedMethod('BENEFIT_PAY');
          await executePayment('BENEFIT_PAY', refNumber);
        }
      } else {
        console.warn(`[BenefitPay Webhook] Amount mismatch: received BHD ${receivedAmt}, expected BHD ${totalAmount}`);
      }
    };

    // If initial payment was already delivered when modal opened
    if (initialBenefitPayment) {
      handleBenefitPaymentEvent(initialBenefitPayment);
    }

    // 1. CustomEvent listener
    const onRemoteBenefitSuccess = (e: any) => {
      handleBenefitPaymentEvent(e?.detail);
    };
    window.addEventListener('sunmi-remote-benefit-success', onRemoteBenefitSuccess);

    // 2. High-speed active command polling (every 1.5 seconds) while modal is active
    let resolvedTerminalId = 'T1';
    try {
      resolvedTerminalId = localStorage.getItem('terminal_id') || 'T1';
      if (resolvedTerminalId === 'SUNMI-D2-REG01' || resolvedTerminalId === '1') resolvedTerminalId = 'T1';
      if (resolvedTerminalId === 'F100' || resolvedTerminalId === '2') resolvedTerminalId = 'T2';
      if (resolvedTerminalId === 'LAPTOP-01' || resolvedTerminalId === 'WEB-POS' || resolvedTerminalId === '3') resolvedTerminalId = 'T3';
    } catch {}

    const candidateBases = [apiBase, DEFAULT_EDGE_API_URL].filter(
      (v, i, a): v is string => Boolean(v) && a.indexOf(v) === i
    );

    const pollInterval = setInterval(async () => {
      if (!isSubscribed || completedSale) return;
      for (const base of candidateBases) {
        try {
          const res = await fetch(`${base}/api/register/command?terminalId=${resolvedTerminalId}`, {
            headers: { 'x-pos-client': 'store-pos' },
            signal: AbortSignal.timeout(2000)
          });
          if (res.ok) {
            const data = await res.json();
            if (data && Array.isArray(data.commands) && data.commands.length > 0) {
              for (const cmd of data.commands) {
                if (typeof cmd === 'object' && (cmd.command === 'BENEFIT_PAY_SUCCESS' || cmd.type === 'BENEFIT_PAY_SUCCESS')) {
                  handleBenefitPaymentEvent(cmd.payload || cmd);
                } else if (typeof cmd === 'string' && cmd.includes('BENEFIT_PAY_SUCCESS')) {
                  handleBenefitPaymentEvent({ amount: totalAmount });
                }
              }
            }
          }
        } catch {}
      }
    }, 1500);

    // 3. WebSocket listener
    let ws: WebSocket | null = null;
    try {
      const wsUrl = (apiBase || (typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000'))
        .replace(/^http:/, 'ws:')
        .replace(/^https:/, 'wss:')
        .replace(/\/+$/, '') + '/ws';

      ws = new WebSocket(wsUrl);
      ws.onmessage = async (event: MessageEvent) => {
        try {
          const data = JSON.parse(event.data);
          if (data.type === 'BENEFIT_PAY_CONFIG_UPDATED' && data.config) {
            setBenefitConfig(data.config);
            return;
          }
          if (data.type === 'BENEFIT_PAY_SUCCESS') {
            handleBenefitPaymentEvent(data.payload || data);
          }
        } catch (err) {
          console.error('WebSocket parsing error:', err);
        }
      };
    } catch (wsErr) {
      console.warn('BenefitPay WS listener notice:', wsErr);
    }

    return () => {
      isSubscribed = false;
      clearInterval(pollInterval);
      window.removeEventListener('sunmi-remote-benefit-success', onRemoteBenefitSuccess);
      if (ws) {
        try { ws.close(); } catch {}
      }
    };
  }, [isOpen, completedSale, activeInvoiceNo, transactionRef, totalAmount, selectedMethod, apiBase, processing]);

  // Trigger thermal receipt print via hardware printer on Sunmi or isolated iframe on browser
  const handlePrintReceipt = async () => {
    try {
      const hasMess = Boolean((customer as any)?.hasMessGroup || ((customer as any)?.messes && (customer as any)?.messes.length > 0));
      let custPrevBal = 0;
      if ((customer as any)?.personalBalance !== undefined && (customer as any)?.personalBalance !== null) {
        custPrevBal = Number((customer as any).personalBalance);
      } else if (hasMess && Array.isArray((customer as any)?.messes)) {
        const mDebt = (customer as any).messes.reduce((s: number, m: any) => s + Number(m.memberShare ?? m.myShare ?? 0), 0);
        custPrevBal = Math.max(0, Number((Number((customer as any).balance || 0) - mDebt).toFixed(3)));
      } else {
        custPrevBal = Number((customer as any)?.balance ?? (customer as any)?.currentBalance ?? 0);
      }
      const payMethodStr = String(completedSale?.paymentMethod || selectedMethod);
      const isKhataSale = payMethodStr === 'KHATA' || payMethodStr === 'CREDIT' || payMethodStr === 'CREDIT_PERSONAL';
      const finalBal = Number((custPrevBal + totalAmount).toFixed(3));

      await printFullReceipt({
        invoiceNo: completedSale?.invoiceNo || activeInvoiceNo,
        items: cart.map((i) => ({
          ...i,
          price: Number(i.price ?? i.sellingPrice ?? 0),
          qty: Number(i.qty ?? i.quantity ?? 1),
        })),
        total: totalAmount,
        subtotal,
        vat,
        paymentMode: completedSale?.paymentMethod || selectedMethod,
        transactionRef: completedSale?.transactionRef || transactionRef,
        cashTendered: completedSale?.cashTendered !== undefined ? completedSale.cashTendered : (cashTendered ? parseFloat(cashTendered) : undefined),
        changeDue: completedSale?.changeDue !== undefined ? completedSale.changeDue : changeDue,
        customerName: customer?.name,
        customerCardUid: customer?.cardUid || undefined,
        customerId: customer?.id || undefined,
        customerUuid: customer?.id || undefined,
        previousBalance: isKhataSale ? custPrevBal : undefined,
        newBalance: isKhataSale ? finalBal : undefined,
        personalBalance: isKhataSale ? finalBal : undefined,
        messBalance: (customer as any)?.messShare !== undefined ? Number((customer as any).messShare) : undefined,
        hasMessGroup: hasMess,
      });
    } catch (e) {
      console.warn('Direct printer dispatch notice:', e);
    }
  };

  // Exact authentic Sunmi monospaced receipt text
  const receiptText = useMemo(() => {
    const pCfg = getPrinterStyleConfig();
    return formatSaleReceiptText({
      shopName: pCfg.shopNameEn,
      shopNameAr: pCfg.shopNameAr,
      shopAddress: pCfg.shopAddressEn,
      shopPhone: pCfg.shopPhone,
      crNumber: pCfg.crNumber,
      vatNumber: pCfg.vatNumber,
      invoiceNo: completedSale?.invoiceNo || activeInvoiceNo || 'INV-005000',
      items: (cart || []) as any,
      subtotal,
      vat,
      total: totalAmount,
      paymentMode: completedSale?.paymentMethod || selectedMethod,
      cashTendered: completedSale?.cashTendered !== undefined ? completedSale.cashTendered : (cashTendered ? parseFloat(cashTendered) : undefined),
      changeDue: completedSale?.changeDue !== undefined ? completedSale.changeDue : changeDue,
      customerName: customer?.name,
      customerCardUid: customer?.cardUid || undefined,
      cashierName: "Register 01",
      transactionRef: completedSale?.transactionRef || transactionRef,
      isMess: (selectedMethod as string) === 'MESS_KHATA',
      saleDate: getSynchronizedDate(),
      styleConfig: { ...pCfg, paperWidth: receiptFormat },
    });
  }, [completedSale, activeInvoiceNo, cart, subtotal, vat, totalAmount, selectedMethod, cashTendered, changeDue, customer, transactionRef, receiptFormat]);

  return (
    <div
      className="select-none modal-overlay-print"
      style={{
        position: 'fixed',
        inset: 0,
        backgroundColor: 'rgba(0, 0, 0, 0.78)',
        backdropFilter: 'blur(4px)',
        zIndex: 99999,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '14px',
        fontFamily: 'Inter, system-ui, -apple-system, sans-serif',
      }}
    >
      {/* THERMAL RECEIPT PRINT STYLES - ISOLATED 58mm / 80mm FORMAT */}
      <style>{`
        @media screen {
          #pos-thermal-receipt {
            display: none !important;
          }
        }
        @media print {
          @page {
            size: auto;
            margin: 0mm;
          }
          html, body {
            margin: 0 !important;
            padding: 0 !important;
            background: #ffffff !important;
          }
          .no-print, header, nav, aside {
            display: none !important;
          }
          .modal-overlay-print {
            position: static !important;
            background: transparent !important;
            backdrop-filter: none !important;
            padding: 0 !important;
            margin: 0 !important;
            display: block !important;
          }
          #pos-thermal-receipt {
            display: block !important;
            position: static !important;
            left: auto !important;
            top: auto !important;
            margin: 0 auto !important;
            background: #ffffff !important;
            color: #000000 !important;
            box-shadow: none !important;
            border: none !important;
            box-sizing: border-box !important;
            font-family: 'Roboto Mono', Consolas, 'Courier New', monospace !important;
            font-weight: 600 !important;
            letter-spacing: -0.15px !important;
            line-height: 1.25 !important;
            -webkit-print-color-adjust: exact !important;
            print-color-adjust: exact !important;
          }
          #pos-thermal-receipt.format-58mm {
            width: 48mm !important;
            max-width: 48mm !important;
            padding: 1.5mm 1mm !important;
            border: none !important;
            font-size: 9.5px !important;
          }
          #pos-thermal-receipt.format-80mm {
            width: 70mm !important;
            max-width: 70mm !important;
            padding: 2mm 1.5mm !important;
            border: none !important;
            font-size: 11px !important;
          }
        }
      `}</style>

      {/* MODAL CONTAINER */}
      <div
        className="no-print"
        style={{
          backgroundColor: '#0b090a',
          color: '#f8f9fa',
          borderRadius: '22px',
          width: '100%',
          maxWidth: completedSale ? '500px' : '780px',
          border: '1px solid #2b272a',
          boxShadow: '0 28px 64px rgba(0, 0, 0, 0.88), 0 0 0 1px rgba(255, 255, 255, 0.06)',
          overflow: 'hidden',
          display: 'flex',
          flexDirection: 'column',
          maxHeight: '95vh',
          transition: 'all 0.2s ease',
        }}
      >
        {/* MODAL HEADER */}
        <div
          style={{
            padding: '13px 22px',
            backgroundColor: '#161416',
            borderBottom: '1px solid #2b272a',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            transition: 'background-color 0.2s ease',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
            <div
              style={{
                width: '44px',
                height: '44px',
                borderRadius: '13px',
                backgroundColor:
                  selectedMethod === 'BENEFIT_PAY'
                    ? 'rgba(253, 29, 29, 0.16)'
                    : selectedMethod === 'CARD'
                      ? '#27272a'
                      : '#221f21',
                border: `1px solid ${selectedMethod === 'BENEFIT_PAY' ? 'rgba(253, 29, 29, 0.45)' : selectedMethod === 'CARD' ? '#52525b' : '#383336'}`,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              {selectedMethod === 'BENEFIT_PAY' && <Smartphone size={23} color="#FD1D1D" />}
              {selectedMethod === 'CASH' && <Banknote size={23} color="#10b981" />}
              {selectedMethod === 'CARD' && <CreditCard size={23} color="#d4d4d8" />}
            </div>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <h2 style={{ fontSize: '19px', fontWeight: 900, margin: 0, color: '#f8f9fa', letterSpacing: '-0.01em' }}>
                  {completedSale ? 'Payment Receipt' : 'Checkout & Payment'}
                </h2>
                {selectedMethod === 'BENEFIT_PAY' && !completedSale && (
                  <span
                    style={{
                      backgroundColor: '#FD1D1D',
                      color: '#ffffff',
                      fontSize: '10px',
                      fontWeight: 900,
                      padding: '2px 7px',
                      borderRadius: '5px',
                      letterSpacing: '0.06em',
                    }}
                  >
                    FAWRI+
                  </span>
                )}
              </div>
              <p style={{ fontSize: '12.5px', margin: '2px 0 0 0', color: '#adb5bd' }}>
                {completedSale
                  ? `Invoice ${completedSale.invoiceNo} successfully finalized`
                  : 'Select payment method and present details to customer'}
              </p>
            </div>
          </div>

          <button
            onClick={onClose}
            style={{
              backgroundColor: '#221f21',
              border: '1px solid #383336',
              color: '#adb5bd',
              cursor: 'pointer',
              width: '38px',
              height: '38px',
              borderRadius: '10px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <X size={19} />
          </button>
        </div>

        {/* MODAL BODY */}
        <div style={{ padding: '14px 22px 16px', overflowY: 'auto', flex: 1, backgroundColor: '#0b090a' }}>
          {completedSale ? (
            /* VIEW 1: SUCCESS CONFIRMATION & PRINT ACTION */
            <div>
              <div
                style={{
                  backgroundColor: '#064e3b',
                  border: '1px solid #059669',
                  borderRadius: '12px',
                  padding: '14px 16px',
                  marginBottom: '16px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '12px',
                }}
              >
                <CheckCircle2 size={28} color="#34d399" />
                <div>
                  <div style={{ fontWeight: 'bold', color: '#6ee7b7', fontSize: '15px' }}>
                    Payment Finalized Successfully!
                  </div>
                  <div style={{ color: '#a7f3d0', fontSize: '12px' }}>
                    {completedSale.paymentMethod === 'BENEFIT_PAY'
                      ? 'Paid via BenefitPay (Fawri+). Transaction logged and verified.'
                      : 'Sale recorded. Drawer and inventory updated.'}
                  </div>
                </div>
              </div>

              {/* RECEIPT WIDTH TOGGLE & HEADER */}
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
                <span style={{ fontSize: '12px', color: '#94a3b8', fontWeight: 600 }}>Thermal Receipt Preview</span>
                <div style={{ display: 'flex', gap: '4px', background: '#1e293b', padding: '3px', borderRadius: '8px', border: '1px solid #334155' }}>
                  <button
                    type="button"
                    onClick={() => handleFormatSelect('58mm')}
                    style={{
                      padding: '3px 8px',
                      fontSize: '11px',
                      fontWeight: 700,
                      borderRadius: '6px',
                      border: 'none',
                      cursor: 'pointer',
                      background: receiptFormat === '58mm' ? '#0284c7' : 'transparent',
                      color: receiptFormat === '58mm' ? '#ffffff' : '#94a3b8',
                      transition: 'all 0.15s ease',
                    }}
                  >
                    58mm Compact
                  </button>
                  <button
                    type="button"
                    onClick={() => handleFormatSelect('80mm')}
                    style={{
                      padding: '3px 8px',
                      fontSize: '11px',
                      fontWeight: 700,
                      borderRadius: '6px',
                      border: 'none',
                      cursor: 'pointer',
                      background: receiptFormat === '80mm' ? '#0284c7' : 'transparent',
                      color: receiptFormat === '80mm' ? '#ffffff' : '#94a3b8',
                      transition: 'all 0.15s ease',
                    }}
                  >
                    80mm Desktop
                  </button>
                </div>
              </div>

              {/* SCREEN PREVIEW OF RECEIPT (Compact Authentic Supermarket Style) */}
              <div
                style={{
                  backgroundColor: '#ffffff',
                  color: '#000000',
                  borderRadius: '10px',
                  padding: '12px 14px',
                  fontFamily: "'Roboto Mono', Consolas, 'Courier New', monospace",
                  fontWeight: 600,
                  fontSize: receiptFormat === '80mm' ? '11px' : '9.5px',
                  lineHeight: 1.25,
                  border: '1px dashed #000000',
                  marginBottom: '14px',
                  maxHeight: '44vh',
                  overflowY: 'auto',
                  maxWidth: receiptFormat === '80mm' ? '340px' : '270px',
                  margin: '0 auto 14px auto',
                  boxShadow: '0 4px 12px rgba(0,0,0,0.15)',
                }}
              >
                <div style={{ textAlign: 'center', borderBottom: '1px dashed #000000', paddingBottom: '6px' }}>
                  <div style={{ fontWeight: '700', fontSize: receiptFormat === '80mm' ? '14px' : '12.5px' }}>LAYALI SUPERMARKET</div>
                  <div style={{ fontWeight: '700', fontSize: receiptFormat === '80mm' ? '13px' : '11.5px' }}>أسواق ليالي المركزية</div>
                  <div style={{ fontSize: '9px' }}>Simplified Tax Invoice</div>
                  <div style={{ fontSize: '9px' }}>VAT No: 200012345678901</div>
                  <div style={{ fontSize: '9px' }}>Tel: +973 1700 0000</div>
                </div>

                <div style={{ padding: '6px 0', borderBottom: '1px dashed #000000', fontSize: '9.5px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span>Inv:</span>
                    <strong style={{ fontWeight: 700 }}>{completedSale.invoiceNo}</strong>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '1px' }}>
                    <span>Date:</span>
                    <span>{new Date().toLocaleDateString('en-GB')} {new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true })}</span>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '1px' }}>
                    <span>Staff:</span>
                    <span>Register 01</span>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '1px' }}>
                    <span>Mode:</span>
                    <span>{completedSale.paymentMethod}</span>
                  </div>
                  {completedSale.transactionRef && (
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '1px' }}>
                      <span>Ref No:</span>
                      <strong style={{ fontWeight: 700 }}>{completedSale.transactionRef}</strong>
                    </div>
                  )}
                </div>

                {/* ITEM BREAKDOWN (Strict Alignment) */}
                <div style={{ padding: '5px 0', borderBottom: '1px dashed #000000' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 700, fontSize: '9.5px', marginBottom: '3px' }}>
                    <div style={{ width: '52%', textAlign: 'left' }}>Item</div>
                    <div style={{ width: '18%', textAlign: 'center' }}>Qty</div>
                    <div style={{ width: '30%', textAlign: 'right' }}>Amt(BD)</div>
                  </div>
                  {cart.map((item, idx) => {
                    const qty = item.qty || item.quantity || 1;
                    const unitPrice = item.price ?? item.sellingPrice ?? 0;
                    const lineTotal = unitPrice * qty;
                    const isVat10 = item.vatRate === 10 || (item.vatRate === undefined && item.taxRate !== 0);
                    return (
                      <div key={idx} style={{ display: 'flex', justifyContent: 'space-between', fontSize: '9.5px', marginTop: '1.5px' }}>
                        <div style={{ width: '52%', textAlign: 'left', wordBreak: 'break-word' }}>
                          {item.name} {isVat10 ? '*' : ''}
                        </div>
                        <div style={{ width: '18%', textAlign: 'center' }}>{qty}</div>
                        <div style={{ width: '30%', textAlign: 'right', fontWeight: 700 }}>{lineTotal.toFixed(3)}</div>
                      </div>
                    );
                  })}
                </div>

                <div style={{ padding: '6px 0', borderBottom: '1px dashed #000000', fontSize: '9.5px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span>Subtotal:</span>
                    <span>BD {subtotal.toFixed(3)}</span>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '1px' }}>
                    <span>VAT (10%):</span>
                    <span>BD {vat.toFixed(3)}</span>
                  </div>
                  <div style={{ borderTop: '1px dashed #000000', margin: '4px 0' }} />
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 700, fontSize: receiptFormat === '80mm' ? '14px' : '12.5px' }}>
                    <span>TOTAL:</span>
                    <span>BD {totalAmount.toFixed(3)}</span>
                  </div>
                  <div style={{ borderTop: '1px dashed #000000', margin: '4px 0' }} />
                </div>

                {completedSale.paymentMethod === 'CASH' && (
                  <div style={{ padding: '4px 0', borderBottom: '1px dashed #000000', fontSize: '9.5px' }}>
                    <div style={{ textAlign: 'center', fontWeight: 700, marginBottom: '2px' }}>
                      *** PAID VIA CASH ***
                    </div>
                    {completedSale.cashTendered !== undefined && (
                      <>
                        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                          <span>Cash Tendered:</span>
                          <span>BD {Number(completedSale.cashTendered).toFixed(3)}</span>
                        </div>
                        <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '1px' }}>
                          <span>Change:</span>
                          <span>BD {Number(completedSale.changeDue || 0).toFixed(3)}</span>
                        </div>
                      </>
                    )}
                  </div>
                )}

                {completedSale.paymentMethod === 'BENEFIT_PAY' && (
                  <div style={{ padding: '4px 0', borderBottom: '1px dashed #000000', textAlign: 'center', fontSize: '9.5px' }}>
                    <div style={{ fontWeight: 700 }}>*** PAID VIA BENEFITPAY ***</div>
                    <div style={{ marginTop: '1px' }}>Fawri+ Instant QR</div>
                  </div>
                )}

                {/* NBR ARTICLE 53 SIMPLIFIED TAX INVOICE QR CODE */}
                <div style={{ textAlign: 'center', marginTop: '8px', marginBottom: '6px' }}>
                  <div style={{ display: 'inline-block', padding: '2px', background: '#ffffff', border: '1px solid #000000' }}>
                    <QRCodeSVG
                      value={nbrPayload}
                      size={receiptFormat === '80mm' ? 82 : 68}
                      level="M"
                      includeMargin={false}
                      fgColor="#000000"
                      bgColor="#ffffff"
                    />
                  </div>
                  <div style={{ fontSize: '8px', fontWeight: 700, marginTop: '2px', letterSpacing: '0.3px' }}>
                    NBR SIMPLIFIED TAX INVOICE
                  </div>
                </div>

                {/* CODE 128 BARCODE SIMULATION */}
                <div style={{ textAlign: 'center', marginTop: '6px' }}>
                  <div style={{ letterSpacing: '2px', fontWeight: 700, fontSize: '11px', lineHeight: 1 }}>
                    |||| | ||||| |||| || |||||||
                  </div>
                  <div style={{ fontSize: '9px', marginTop: '2px', fontWeight: 700 }}>
                    {completedSale.invoiceNo}
                  </div>
                </div>

                <div style={{ textAlign: 'center', paddingTop: '6px', fontSize: '8.5px', color: '#000000' }}>
                  <div style={{ marginBottom: '1px' }}>* Item includes 10% VAT</div>
                  <div style={{ fontWeight: 700 }}>Thank You For Shopping!</div>
                  <div>Please retain invoice for returns.</div>
                </div>
              </div>

              {/* ACTION BUTTONS */}
              <div style={{ display: 'flex', gap: '10px' }}>
                <button
                  onClick={handlePrintReceipt}
                  style={{
                    flex: 1,
                    backgroundColor: (!isNative && printerConfig.mode === 'SUNMI_NETWORK') ? '#059669' : '#0284c7',
                    color: '#ffffff',
                    border: 'none',
                    borderRadius: '10px',
                    padding: '12px',
                    fontWeight: 'bold',
                    fontSize: '14px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '8px',
                    cursor: 'pointer',
                    boxShadow: (!isNative && printerConfig.mode === 'SUNMI_NETWORK')
                      ? '0 4px 12px rgba(5, 150, 105, 0.3)'
                      : '0 4px 12px rgba(2, 132, 199, 0.3)',
                  }}
                >
                  <Printer size={18} />
                  {!isNative && printerConfig.mode === 'SUNMI_NETWORK'
                    ? `Print on Sunmi (${printerConfig.targetTerminal || 'T1'})`
                    : 'Print Thermal Receipt'}
                </button>
                <button
                  onClick={onClose}
                  style={{
                    backgroundColor: '#334155',
                    color: '#ffffff',
                    border: 'none',
                    borderRadius: '10px',
                    padding: '12px 20px',
                    fontWeight: 'bold',
                    fontSize: '14px',
                    cursor: 'pointer',
                  }}
                >
                  Done / Next Order
                </button>
              </div>
            </div>
          ) : (
            /* VIEW 2: METHOD SELECTION & DYNAMIC FAWRI+ BENEFITPAY QR */
            <div>
              {/* PAYMENT METHOD SELECTOR TABS */}
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(3, 1fr)',
                  gap: '8px',
                  backgroundColor: '#161416',
                  border: '1px solid #2b272a',
                  padding: '5px',
                  borderRadius: '14px',
                  marginBottom: '12px',
                }}
              >
                <button
                  type="button"
                  onClick={() => setSelectedMethod('BENEFIT_PAY')}
                  style={{
                    height: '48px',
                    backgroundColor: selectedMethod === 'BENEFIT_PAY' ? '#FD1D1D' : 'transparent',
                    color: selectedMethod === 'BENEFIT_PAY' ? '#ffffff' : '#adb5bd',
                    border: 'none',
                    borderRadius: '10px',
                    fontWeight: 900,
                    fontSize: '14px',
                    letterSpacing: '0.02em',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '8px',
                    cursor: 'pointer',
                    boxShadow: selectedMethod === 'BENEFIT_PAY' ? '0 4px 16px rgba(253, 29, 29, 0.36)' : 'none',
                    transition: 'all 0.15s ease',
                  }}
                >
                  <Smartphone size={17} />
                  <span>BENEFIT PAY</span>
                </button>

                <button
                  type="button"
                  onClick={() => setSelectedMethod('CASH')}
                  style={{
                    height: '48px',
                    backgroundColor: selectedMethod === 'CASH' ? '#10b981' : 'transparent',
                    color: selectedMethod === 'CASH' ? '#ffffff' : '#adb5bd',
                    border: 'none',
                    borderRadius: '10px',
                    fontWeight: 900,
                    fontSize: '14px',
                    letterSpacing: '0.02em',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '8px',
                    cursor: 'pointer',
                    boxShadow: selectedMethod === 'CASH' ? '0 4px 14px rgba(16, 185, 129, 0.3)' : 'none',
                    transition: 'all 0.15s ease',
                  }}
                >
                  <Banknote size={17} />
                  <span>CASH</span>
                </button>

                <button
                  type="button"
                  onClick={() => setSelectedMethod('CARD')}
                  style={{
                    height: '48px',
                    backgroundColor: selectedMethod === 'CARD' ? '#52525b' : 'transparent',
                    color: selectedMethod === 'CARD' ? '#f8f9fa' : '#adb5bd',
                    border: selectedMethod === 'CARD' ? '1px solid #71717a' : '1px solid transparent',
                    borderRadius: '10px',
                    fontWeight: 900,
                    fontSize: '14px',
                    letterSpacing: '0.02em',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '8px',
                    cursor: 'pointer',
                    boxShadow: selectedMethod === 'CARD' ? '0 4px 14px rgba(82, 82, 91, 0.35)' : 'none',
                    transition: 'all 0.15s ease',
                  }}
                >
                  <CreditCard size={17} />
                  <span>CARD</span>
                </button>
              </div>

              {/* METHOD TAB A: BENEFIT PAY (FAWRI+ DYNAMIC QR — 2-COL NON-SCROLLING) */}
              {selectedMethod === 'BENEFIT_PAY' && (
                <div
                  style={{
                    backgroundColor: '#161416',
                    borderRadius: '18px',
                    padding: '18px',
                    border: '1px solid #2b272a',
                    display: 'grid',
                    gridTemplateColumns: '275px 1fr',
                    gap: '18px',
                    alignItems: 'center',
                  }}
                >
                  {/* LEFT: QR PANEL */}
                  <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '10px' }}>
                    <div
                      style={{
                        backgroundColor: '#ffffff',
                        padding: '12px',
                        borderRadius: '16px',
                        boxShadow: '0 10px 28px rgba(0, 0, 0, 0.48)',
                      }}
                    >
                      <QRCodeSVG
                        value={qrPayload}
                        size={215}
                        level="M"
                        includeMargin={true}
                        fgColor="#000000"
                        bgColor="#ffffff"
                      />
                    </div>
                    <div style={{ fontSize: '12px', color: '#adb5bd', textAlign: 'center', lineHeight: 1.35 }}>
                      امسح رمز الاستجابة السريعة للدفع عبر تطبيق بنفت بي
                    </div>
                  </div>

                  {/* RIGHT: FAWRI+ ACCOUNT & AMOUNT */}
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '11px' }}>
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        padding: '10px 12px',
                        backgroundColor: '#0b090a',
                        borderRadius: '10px',
                        border: '1px solid #2b272a',
                      }}
                    >
                      <div>
                        <div style={{ fontSize: '10px', color: '#adb5bd', fontWeight: 800, textTransform: 'uppercase' }}>
                          {benefitConfig.accountType === 'MOBILE_FAWRI' ? 'Owner Fawri+ Mobile' : 'Fawri+ Merchant ID'}
                        </div>
                        <div style={{ fontSize: '13.5px', fontWeight: 900, color: '#f8f9fa', fontFamily: 'monospace', marginTop: '2px' }}>
                          {benefitConfig.accountType === 'MOBILE_FAWRI'
                            ? (benefitConfig.mobileNumber || 'Not Set')
                            : (benefitConfig.merchantId || 'Not Set')}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => setShowBenefitConfigModal(true)}
                        style={{
                          backgroundColor: '#221f21',
                          border: '1px solid #383336',
                          color: '#f8f9fa',
                          fontSize: '11.5px',
                          fontWeight: 800,
                          display: 'flex',
                          alignItems: 'center',
                          gap: '5px',
                          padding: '6px 10px',
                          borderRadius: '8px',
                          cursor: 'pointer',
                        }}
                      >
                        <Settings size={12} />
                        <span>Settings</span>
                      </button>
                    </div>

                    <div
                      style={{
                        backgroundColor: '#0b090a',
                        border: '1px solid #2b272a',
                        borderRadius: '12px',
                        padding: '12px 14px',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                      }}
                    >
                      <span style={{ fontSize: '11px', fontWeight: 800, color: '#adb5bd', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                        Scan &amp; Pay Total
                      </span>
                      <span style={{ fontSize: '30px', fontWeight: 900, color: '#FD1D1D', fontFamily: 'monospace' }}>
                        BD {totalAmount.toFixed(3)}
                      </span>
                    </div>

                    {/* QR FORMAT SELECTOR PILLS */}
                    <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        onClick={() => setQrFormat('BENEFIT_JSON')}
                        style={{
                          backgroundColor: qrFormat === 'BENEFIT_JSON' ? '#FD1D1D' : '#221f21',
                          color: '#ffffff',
                          border: qrFormat === 'BENEFIT_JSON' ? '1px solid #ff5252' : '1px solid #383336',
                          borderRadius: '8px',
                          padding: '5px 10px',
                          fontSize: '11px',
                          fontWeight: 800,
                          cursor: 'pointer',
                        }}
                      >
                        ⚡ BenefitPay App (IBAN)
                      </button>

                      <button
                        type="button"
                        onClick={() => setQrFormat('RAW_IBAN')}
                        style={{
                          backgroundColor: qrFormat === 'RAW_IBAN' ? '#FD1D1D' : '#221f21',
                          color: '#ffffff',
                          border: qrFormat === 'RAW_IBAN' ? '1px solid #ff5252' : '1px solid #383336',
                          borderRadius: '8px',
                          padding: '5px 10px',
                          fontSize: '11px',
                          fontWeight: 800,
                          cursor: 'pointer',
                        }}
                      >
                        Raw IBAN
                      </button>

                      <button
                        type="button"
                        onClick={() => setQrFormat('EMV_MERCHANT')}
                        style={{
                          backgroundColor: qrFormat === 'EMV_MERCHANT' ? '#FD1D1D' : '#221f21',
                          color: '#ffffff',
                          border: qrFormat === 'EMV_MERCHANT' ? '1px solid #ff5252' : '1px solid #383336',
                          borderRadius: '8px',
                          padding: '5px 10px',
                          fontSize: '11px',
                          fontWeight: 800,
                          cursor: 'pointer',
                        }}
                      >
                        EMVCo QRCPS
                      </button>
                    </div>

                    {/* BENEFICIARY DETAILS */}
                    <div style={{ fontSize: '12px', color: '#adb5bd', display: 'flex', flexDirection: 'column', gap: '3px' }}>
                      <div style={{ fontSize: '13.5px', fontWeight: 900, color: '#f8f9fa' }}>
                        {benefitConfig.merchantName || 'layali sbi'}
                      </div>
                      {benefitConfig.iban && (
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontFamily: 'monospace', fontSize: '11px' }}>
                          <span>IBAN: {benefitConfig.iban}</span>
                          <button
                            type="button"
                            onClick={() => {
                              navigator.clipboard.writeText(benefitConfig.iban || '');
                              setCopiedIban(true);
                              setTimeout(() => setCopiedIban(false), 2000);
                            }}
                            style={{ background: 'none', border: 'none', color: copiedIban ? '#34d399' : '#adb5bd', cursor: 'pointer', padding: '1px' }}
                            title="Copy IBAN"
                          >
                            {copiedIban ? <Check size={12} /> : <Copy size={12} />}
                          </button>
                        </div>
                      )}
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontFamily: 'monospace', fontSize: '11px' }}>
                        <span>Ref: <strong style={{ color: '#f8f9fa' }}>{transactionRef}</strong></span>
                        <button
                          type="button"
                          onClick={handleCopyRef}
                          style={{ background: 'none', border: 'none', color: copiedRef ? '#34d399' : '#adb5bd', cursor: 'pointer', padding: '1px' }}
                          title="Copy Reference"
                        >
                          {copiedRef ? <Check size={12} /> : <Copy size={12} />}
                        </button>
                      </div>
                    </div>

                    {webhookAutoSettled ? (
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12.5px', fontWeight: 800, color: '#34d399' }}>
                        <CheckCircle2 size={15} />
                        <span>BenefitPay Fawri+ Confirmed! Printing receipt...</span>
                      </div>
                    ) : (
                      <div
                        style={{
                          padding: '8px 10px',
                          backgroundColor: 'rgba(253, 29, 29, 0.08)',
                          border: '1px solid rgba(253, 29, 29, 0.28)',
                          borderRadius: '9px',
                          fontSize: '11px',
                          color: '#ced4da',
                        }}
                      >
                        Once customer approves transfer in BenefitPay, tap <strong style={{ color: '#f8f9fa' }}>Confirm BenefitPay</strong> below.
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* METHOD TAB B: CASH */}
              {selectedMethod === 'CASH' && (
                <div className="bg-[#161416] rounded-2xl p-4 border border-[#2b272a] text-center space-y-3">
                  <div className="flex items-center justify-between border-b border-[#2b272a] pb-2.5">
                    <div className="flex items-center gap-2.5 text-[#10b981]">
                      <Banknote size={26} />
                      <span className="text-xs font-extrabold uppercase tracking-wider text-[#adb5bd]">
                        Total Amount Due
                      </span>
                    </div>
                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        onClick={() => openCashDrawer({ reason: 'PAYMENT_MODAL_QUICK_POP' })}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-400/45 text-xs font-black transition active:scale-95 cursor-pointer"
                        title="Open Sunmi Cash Drawer [F9]"
                      >
                        <Coins size={14} className="text-amber-300" />
                        <span>Pop Drawer (F9)</span>
                      </button>
                      <div className="font-mono text-3xl font-black text-[#10b981]">
                        BD {totalAmount.toFixed(3)}
                      </div>
                    </div>
                  </div>

                  {/* Fitts's Law Quick Tender Buttons */}
                  <div>
                    <div className="text-xs font-bold text-[#adb5bd] uppercase tracking-wider mb-2.5 text-left">
                      Quick Denomination Tender
                    </div>
                    <div className="grid grid-cols-3 sm:grid-cols-6 gap-2.5">
                      <button
                        type="button"
                        onClick={() => {
                          setCashTendered(totalAmount.toFixed(3));
                          setTenderedAmount(totalAmount);
                        }}
                        className={`h-[62px] rounded-xl font-mono font-black text-xs flex flex-col items-center justify-center active:opacity-85 cursor-pointer border transition-all ${Math.abs(activeTendered - totalAmount) < 0.001 && cashTendered === totalAmount.toFixed(3)
                          ? 'bg-[#10b981] text-white border-emerald-300 shadow-[0_6px_16px_rgba(16,185,129,0.25)] ring-2 ring-[#10b981]/35'
                          : 'bg-[#221f21] hover:bg-[#2c282b] text-[#f8f9fa] border-[#383336]'
                          }`}
                      >
                        <span className="text-[10px] font-sans font-extrabold opacity-90">EXACT</span>
                        <span>BD {totalAmount.toFixed(3)}</span>
                      </button>

                      {[0.5, 1, 5, 10, 20].map((val) => {
                        const isSelected = Math.abs(activeTendered - val) < 0.001 && cashTendered === val.toFixed(3);
                        return (
                          <button
                            key={val}
                            type="button"
                            onClick={() => {
                              setCashTendered(val.toFixed(3));
                              setTenderedAmount(val);
                            }}
                            className={`h-[62px] rounded-xl font-mono font-black text-xs flex flex-col items-center justify-center active:opacity-85 cursor-pointer border transition-all ${isSelected
                              ? 'bg-[#10b981] text-white border-emerald-300 shadow-[0_6px_16px_rgba(16,185,129,0.25)] ring-2 ring-[#10b981]/35'
                              : 'bg-[#221f21] hover:bg-[#2c282b] text-[#f8f9fa] border-[#383336]'
                              }`}
                          >
                            <span className="text-[10px] font-sans font-bold text-[#adb5bd]">NOTE</span>
                            <span>BD {val.toFixed(3)}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Cash Tendered Input & Change Calculator */}
                  <div className="bg-[#0b090a] p-3 rounded-xl border border-[#2b272a] space-y-2.5">
                    <label className="block text-[#adb5bd] font-bold text-xs uppercase tracking-wider text-left">
                      Amount Customer Handed You:
                    </label>
                    <div className="flex items-center gap-3">
                      <span className="text-xl font-black text-[#10b981] font-mono">BHD</span>
                      <input
                        type="number"
                        step="0.050"
                        className="w-full text-2xl font-mono font-black p-2.5 bg-[#161416] border-2 border-[#383336] rounded-xl text-[#f8f9fa] focus:border-[#10b981] focus:outline-hidden"
                        value={cashTendered}
                        onChange={(e) => {
                          setCashTendered(e.target.value);
                          const num = parseFloat(e.target.value);
                          if (!isNaN(num)) setTenderedAmount(num);
                        }}
                        placeholder={`e.g. ${totalAmount.toFixed(3)}`}
                      />
                      {cashTendered && (
                        <button
                          type="button"
                          onClick={() => {
                            setCashTendered('');
                            setTenderedAmount(totalAmount);
                          }}
                          className="px-3.5 py-2.5 text-[#f8f9fa] hover:bg-[#2d292c] bg-[#221f21] border border-[#383336] rounded-lg text-xs font-bold cursor-pointer"
                        >
                          Clear
                        </button>
                      )}
                    </div>

                    {/* Change Due Display */}
                    <div className="mt-1.5 flex justify-between items-center p-2.5 bg-[#161416] rounded-xl border border-[#2b272a]">
                      <span className="text-sm text-[#f8f9fa] font-bold">Change to Return:</span>
                      <span className={`text-2xl font-mono font-black ${changeDue > 0 ? 'text-[#10b981]' : 'text-[#adb5bd]'}`}>
                        BHD {changeDue.toFixed(3)}
                      </span>
                    </div>

                    {isShort && (
                      <p className="text-rose-400 font-bold text-xs mt-1 text-left flex items-center gap-1.5">
                        <span>⚠️ Customer is short BHD {(totalAmount - activeTendered).toFixed(3)}</span>
                      </p>
                    )}
                  </div>
                </div>
              )}

              {/* METHOD TAB C: CARD (GRAY) */}
              {selectedMethod === 'CARD' && (
                <div
                  style={{
                    backgroundColor: '#161416',
                    borderRadius: '18px',
                    padding: '28px 24px',
                    border: '1px solid #2b272a',
                    textAlign: 'center',
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    gap: '10px',
                  }}
                >
                  <div
                    style={{
                      width: '68px',
                      height: '68px',
                      borderRadius: '18px',
                      backgroundColor: '#27272a',
                      border: '1px solid #52525b',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      color: '#e4e4e7',
                      marginBottom: '4px',
                    }}
                  >
                    <CreditCard size={34} />
                  </div>
                  <div style={{ fontSize: '12px', fontWeight: 800, color: '#a1a1aa', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                    Card Terminal Charge
                  </div>
                  <div style={{ fontSize: '38px', fontWeight: 900, color: '#d4d4d8' }} className="font-mono">
                    BD {totalAmount.toFixed(3)}
                  </div>
                  <div style={{ fontSize: '12.5px', color: '#adb5bd', maxWidth: '400px' }}>
                    Tap, insert, or swipe debit / credit card on the external bank POS terminal, then tap <strong style={{ color: '#f8f9fa' }}>Confirm Card Sale</strong> below.
                  </div>
                </div>
              )}

              {/* PRINT TOGGLE & NETWORK SUNMI SELECTOR BAR */}
              <div className="flex flex-col gap-2 p-3 bg-[#161416] rounded-2xl border border-[#2b272a] mt-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2.5">
                    <Printer size={18} className="text-[#adb5bd]" />
                    <span className="text-xs font-bold text-[#f8f9fa]">
                      Auto-Print 58mm Thermal Receipt
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      const next = !autoPrint;
                      setAutoPrint(next);
                      localStorage.setItem('pos_auto_print_receipt', JSON.stringify(next));
                      onToggleAutoPrint?.(next);
                    }}
                    className="px-4 py-2 rounded-xl text-xs font-black transition-all flex items-center gap-1.5 cursor-pointer bg-[#f8f9fa] hover:bg-white text-[#0b090a] border-2 border-white shadow-xs"
                  >
                    <span>{autoPrint ? 'PRINT: ON' : 'PRINT: OFF'}</span>
                  </button>
                </div>

                {/* Network Sunmi Printer Controls (Visible on Laptop / Desktop Web POS) */}
                {!isNative && (
                  <div className="flex items-center justify-between pt-2 border-t border-[#2b272a]">
                    <div className="flex items-center gap-2">
                      <span className={`w-2 h-2 rounded-full ${printerConfig.mode === 'SUNMI_NETWORK' ? 'bg-emerald-400 animate-pulse' : 'bg-[#6c757d]'}`} />
                      <span className="text-[11px] font-semibold text-[#adb5bd]">
                        Printer: <strong className={printerConfig.mode === 'SUNMI_NETWORK' ? 'text-emerald-400' : 'text-[#f8f9fa]'}>
                          {printerConfig.mode === 'SUNMI_NETWORK' ? `Sunmi Handheld (${printerConfig.targetTerminal || 'T1'})` : 'This Laptop (Browser)'}
                        </strong>
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={async () => {
                          setTestingSunmi(true);
                          try {
                            await testSunmiNetworkPrint(printerConfig.targetTerminal);
                          } finally {
                            setTestingSunmi(false);
                          }
                        }}
                        disabled={testingSunmi}
                        className="px-2.5 py-1 rounded-md text-[10px] font-bold bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] text-[#f8f9fa] transition-colors flex items-center gap-1 cursor-pointer disabled:opacity-50"
                        title="Send a quick test receipt to Sunmi printer"
                      >
                        {testingSunmi ? 'Testing...' : 'Test Sunmi'}
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          const nextMode = printerConfig.mode === 'SUNMI_NETWORK' ? 'LOCAL_BROWSER' : 'SUNMI_NETWORK';
                          const updated = setNetworkPrinterConfig({ mode: nextMode });
                          setPrinterConfigState(updated);
                        }}
                        className="px-2.5 py-1 rounded-md text-[10px] font-bold bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] text-[#ced4da] transition-colors cursor-pointer"
                      >
                        {printerConfig.mode === 'SUNMI_NETWORK' ? 'Use Laptop' : 'Use Sunmi'}
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* FOOTER ACTION BUTTONS */}
              <div className="flex items-center gap-3.5 mt-3">
                <button
                  type="button"
                  onClick={onClose}
                  className="h-14 px-7 bg-[#221f21] hover:bg-[#2d292c] text-[#f8f9fa] font-extrabold text-base rounded-2xl active:opacity-85 border border-[#383336] cursor-pointer"
                >
                  Cancel
                </button>

                <button
                  type="button"
                  disabled={processing || (selectedMethod === 'CASH' && isShort)}
                  onClick={handleConfirmPayment}
                  style={{
                    backgroundColor:
                      selectedMethod === 'BENEFIT_PAY'
                        ? '#FD1D1D'
                        : selectedMethod === 'CASH'
                          ? isShort
                            ? '#221f21'
                            : '#10b981'
                          : '#52525b',
                    borderColor:
                      selectedMethod === 'CARD' ? '#71717a' : 'transparent',
                  }}
                  className={`h-14 flex-1 rounded-2xl border font-black text-lg text-white flex items-center justify-center gap-2 active:opacity-90 cursor-pointer shadow-lg disabled:opacity-50 disabled:cursor-not-allowed`}
                >
                  {processing ? (
                    <>
                      <RefreshCw size={20} className="animate-spin" />
                      <span>Finalizing Sale...</span>
                    </>
                  ) : (
                    <>
                      <CheckCircle2 size={22} />
                      <span className="font-mono">
                        {selectedMethod === 'BENEFIT_PAY'
                          ? `Confirm BenefitPay (BD ${totalAmount.toFixed(3)})`
                          : selectedMethod === 'CASH'
                            ? changeDue > 0
                              ? `Complete Sale (Return BD ${changeDue.toFixed(3)} Change)`
                              : `Complete Exact Cash (BD ${totalAmount.toFixed(3)})`
                            : `Confirm Card Sale (BD ${totalAmount.toFixed(3)})`}
                      </span>
                    </>
                  )}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* DEDICATED THERMAL RECEIPT CONTAINER FOR @media print (Exact Authentic Sunmi Hardware Format) */}
      <div
        id="pos-thermal-receipt"
        className={`print-receipt format-${receiptFormat}`}
        style={{
          fontFamily: "'Roboto Mono', Consolas, 'Courier New', monospace",
          fontWeight: 600,
          color: '#000000',
          width: receiptFormat === '80mm' ? '70mm' : '48mm',
          maxWidth: receiptFormat === '80mm' ? '70mm' : '48mm',
          margin: '0 auto',
          padding: '1.5mm 1mm',
          border: 'none',
          boxSizing: 'border-box',
          fontSize: receiptFormat === '80mm' ? '11px' : '9.5px',
          lineHeight: 1.25,
          letterSpacing: '-0.15px',
        }}
      >
        <pre
          style={{
            fontFamily: "'Roboto Mono', Consolas, 'Courier New', monospace",
            fontWeight: 600,
            fontSize: receiptFormat === '80mm' ? '11px' : '9.5px',
            lineHeight: 1.25,
            letterSpacing: '-0.15px',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            margin: 0,
            padding: 0,
            border: 'none',
            color: '#000000'
          }}
        >
          {receiptText.replace(/<<\/?JUMBO_[A-Z]+>>/g, '')}
        </pre>

        {/* NBR ARTICLE 53 SIMPLIFIED TAX INVOICE QR CODE */}
        <div style={{ textAlign: 'center', marginTop: '6px', marginBottom: '4px' }}>
          <div style={{ display: 'inline-block', padding: '2px', background: '#ffffff' }}>
            <QRCodeSVG
              value={nbrPayload}
              size={receiptFormat === '80mm' ? 82 : 68}
              level="M"
              includeMargin={false}
              fgColor="#000000"
              bgColor="#ffffff"
            />
          </div>
          <div style={{ fontSize: '8px', fontWeight: 700, marginTop: '2px', letterSpacing: '0.3px' }}>
            NBR SIMPLIFIED TAX INVOICE QR
          </div>
        </div>

        {/* RETURN BARCODE SECTION */}
        <div style={{ textAlign: 'center', marginTop: '4px' }}>
          <div style={{ fontSize: '9px', fontWeight: 600, marginBottom: '2px' }}>
            --------------------------------<br />
            SCAN TO RETURN ITEMS
          </div>
          <div style={{ letterSpacing: '2px', fontWeight: 700, fontSize: '11px', lineHeight: 1 }}>
            |||| | ||||| |||| || |||||||
          </div>
          <div style={{ fontSize: '9px', marginTop: '2px', fontWeight: 700 }}>
            {completedSale?.invoiceNo || activeInvoiceNo || 'INV-005000'}
          </div>
          <div style={{ fontSize: '9px', fontWeight: 600, marginTop: '2px' }}>
            ================================
          </div>
        </div>
      </div>

      {/* BENEFITPAY OWNER ACCOUNT CONFIG MODAL */}
      <Suspense fallback={null}>
        <BenefitPayConfigModal
          isOpen={showBenefitConfigModal}
          onClose={() => setShowBenefitConfigModal(false)}
          apiBase={apiBase}
          onConfigSaved={(updated) => setBenefitConfig(updated)}
        />
      </Suspense>
    </div>
  );
}
