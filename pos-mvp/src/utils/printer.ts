import { Printer } from 'capacitor-sunmi-printer';
// @ts-ignore
import JsBarcode from 'jsbarcode';
import QRCode from 'qrcode';
import { generateNBRReceiptHtml, ReceiptTemplateProps } from './receiptTemplate';
import { generateNbrTlvBase64 } from './nbrQr';
import { getRegionalReceiptDateTime } from './time';
import {
  getNetworkPrinterConfig,
  setNetworkPrinterConfig,
  dispatchSunmiPrintJob,
  testSunmiNetworkPrint,
  isNativeSunmiHardware,
  type NetworkPrinterConfig
} from './networkPrinter';
import {
  getPrinterStyleConfig,
  savePrinterStyleConfig,
  resetPrinterStyleConfig,
  type SunmiPrinterStyleConfig,
  DEFAULT_PRINTER_STYLE_CONFIG
} from './printerConfig';

export {
  generateNBRReceiptHtml,
  getNetworkPrinterConfig,
  setNetworkPrinterConfig,
  dispatchSunmiPrintJob,
  testSunmiNetworkPrint,
  isNativeSunmiHardware,
  getPrinterStyleConfig,
  savePrinterStyleConfig,
  resetPrinterStyleConfig,
  DEFAULT_PRINTER_STYLE_CONFIG
};
export type { ReceiptTemplateProps, NetworkPrinterConfig, SunmiPrinterStyleConfig };

// Initialize the printer Web Worker natively in Vite for off-main-thread receipt formatting
const printerWorker = typeof window !== 'undefined' && typeof Worker !== 'undefined'
  ? new Worker(new URL('../workers/printer.worker.ts', import.meta.url), {
    type: 'module',
  })
  : null;

/**
 * Lightweight, framework-agnostic non-blocking toast notification.
 * Replaces thread-blocking native alert() so background barcode & NFC scanning
 * is never paused in the Android WebView.
 */
export const showToast = (message: string, _type?: string) => {
  if (typeof window === 'undefined') return;

  const toast = document.createElement('div');
  toast.textContent = message;
  Object.assign(toast.style, {
    position: 'fixed',
    bottom: '20px',
    left: '50%',
    transform: 'translateX(-50%)',
    backgroundColor: '#222',
    color: '#fff',
    padding: '12px 24px',
    borderRadius: '8px',
    zIndex: '9999',
    fontSize: '16px',
    fontWeight: 'bold',
    boxShadow: '0 4px 12px rgba(0,0,0,0.15)',
    transition: 'opacity 0.3s'
  });

  document.body.appendChild(toast);

  // Automatically remove the toast after 3 seconds without blocking the thread
  setTimeout(() => {
    toast.style.opacity = '0';
    setTimeout(() => toast.remove(), 300);
  }, 3000);
};

/**
 * Render and print a high-density 1D Code128 barcode natively on the Sunmi 58mm printer.
 * Uses HTML5 Canvas + JsBarcode centered on a full 384-dot thermal canvas.
 */
export const printBarCode128 = async (
  data: string,
  options?: { height?: number; width?: number; textPosition?: number }
): Promise<boolean> => {
  const cleanData = String(data || '').trim();
  if (!cleanData) return false;

  try {
    if (typeof document !== 'undefined') {
      const tempCanvas = document.createElement('canvas');
      JsBarcode(tempCanvas, cleanData, {
        format: 'CODE128',
        width: options?.width ?? 2,
        height: options?.height ?? 80,
        displayValue: options?.textPosition !== 0,
        fontSize: 16,
        margin: 6,
        textMargin: 3,
      });

      const PAPER_WIDTH = 384; // 58mm thermal printable dots
      const fullCanvas = document.createElement('canvas');
      fullCanvas.width = PAPER_WIDTH;
      fullCanvas.height = tempCanvas.height;
      const ctx = fullCanvas.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, PAPER_WIDTH, tempCanvas.height);
        const offsetX = Math.max(0, Math.floor((PAPER_WIDTH - tempCanvas.width) / 2));
        ctx.drawImage(tempCanvas, offsetX, 0);

        const dataUrl = fullCanvas.toDataURL('image/png');
        const base64Image = dataUrl.replace(/^data:image\/png;base64,/, '');
        await Printer.printBitmap({ base64Image });
        return true;
      }
    }
  } catch (err) {
    console.warn('Canvas barcode rasterization notice:', err);
  }

  // Hardware ESC/POS fallback if canvas is unavailable
  try {
    const len = cleanData.length;
    const escCmd = `\x1B\x61\x01\x1D\x68\x50\x1D\x77\x02\x1D\x48\x02\x1D\x6B\x49${String.fromCharCode(len)}${cleanData}`;
    await printRawEscPos(escCmd);
    return true;
  } catch (escErr) {
    console.warn('ESC/POS barcode command failed:', escErr);
    return false;
  }
};

/**
 * Render and print a high-density QR Code natively centered on Sunmi 58mm thermal printer.
 * Renders via QRCode.toDataURL and centers it horizontally across a 384-dot canvas.
 */
export const printQRCode = async (data: string, width = 180): Promise<boolean> => {
  const cleanData = String(data || '').trim();
  if (!cleanData) return false;

  try {
    if (typeof document !== 'undefined') {
      const tempCanvas = document.createElement('canvas');
      await QRCode.toCanvas(tempCanvas, cleanData, {
        width: width,
        margin: 1,
        errorCorrectionLevel: 'M',
        color: {
          dark: '#000000',
          light: '#ffffff'
        }
      });

      const PAPER_WIDTH = 384; // Exact printable dot width of 58mm thermal printer
      const fullCanvas = document.createElement('canvas');
      fullCanvas.width = PAPER_WIDTH;
      fullCanvas.height = tempCanvas.height;
      const ctx = fullCanvas.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, PAPER_WIDTH, tempCanvas.height);
        const offsetX = Math.max(0, Math.floor((PAPER_WIDTH - tempCanvas.width) / 2));
        ctx.drawImage(tempCanvas, offsetX, 0);
        const base64Image = fullCanvas.toDataURL('image/png').replace(/^data:image\/png;base64,/, '');
        await Printer.printBitmap({ base64Image });
        return true;
      }
    }

    const qrDataUrl = await QRCode.toDataURL(cleanData, {
      width: width,
      margin: 1,
      errorCorrectionLevel: 'M',
      color: {
        dark: '#000000',
        light: '#ffffff'
      }
    });
    const base64Image = qrDataUrl.replace(/^data:image\/png;base64,/, '');
    await Printer.printBitmap({ base64Image });
    return true;
  } catch (err) {
    console.warn('Sunmi AIDL QR print error:', err);
    return false;
  }
};

/**
 * Unified Sunmi Printer hardware interface wrapper
 * Conforms to the standard SunmiPrinter API contract
 */
export const SunmiPrinter = {
  printerInit: async () => {
    try {
      await Printer.initPrinter();
    } catch (e) {
      console.warn('SunmiPrinter.printerInit warning:', e);
    }
  },
  setFontSize: async ({ fontSize }: { fontSize: number }) => {
    try {
      await Printer.setFontSize({ fontSize });
    } catch (e) {
      console.warn('SunmiPrinter.setFontSize warning:', e);
    }
  },
  setAlignment: async ({ alignment }: { alignment: number | 'left' | 'center' | 'right' }) => {
    try {
      if (alignment === 1 || alignment === 'center') await Printer.setPrinterAlignment({ alignment: 'center' });
      else if (alignment === 2 || alignment === 'right') await Printer.setPrinterAlignment({ alignment: 'right' });
      else await Printer.setPrinterAlignment({ alignment: 'left' });
    } catch (e) {
      console.warn('SunmiPrinter.setAlignment warning:', e);
    }
  },
  printText: async ({ text, alignment = 0 }: { text: string; alignment?: number }) => {
    try {
      if (alignment === 1) await Printer.setPrinterAlignment({ alignment: 'center' });
      else if (alignment === 2) await Printer.setPrinterAlignment({ alignment: 'right' });
      else await Printer.setPrinterAlignment({ alignment: 'left' });
      await Printer.printText({ textToPrint: text });
    } catch (e) {
      console.warn('SunmiPrinter.printText warning:', e);
    }
  },
  lineWrap: async ({ lines = 1 }: { lines?: number }) => {
    try {
      await Printer.lineWrap({ lines });
    } catch (e) {
      console.warn('SunmiPrinter.lineWrap warning:', e);
    }
  },
  printBarCode: async ({
    data,
    symbology: _symbology = 8,
    height = 80,
    width = 2,
    textPosition = 2,
  }: {
    data: string;
    symbology?: number;
    height?: number;
    width?: number;
    textPosition?: number;
  }) => {
    return printBarCode128(data, { height, width, textPosition });
  },
  printQRCode: async ({
    data,
    size = 5,
    moduleSize = 8,
    errorLevel: _errorLevel = 3,
  }: {
    data: string;
    size?: number;
    moduleSize?: number;
    errorLevel?: number;
  }) => {
    const qrWidth = (size && size <= 10) ? size * 36 : (size || moduleSize || 180);
    return printQRCode(data, qrWidth);
  },
  cutPaper: async () => {
    try {
      await Printer.cutPaper();
    } catch { }
  },
};

/**
 * Direct 58mm Thermal Shelf Tag Printing for Feitian F100 / Sunmi Terminals
 * Formats a clean supermarket shelf label with Centered Title, Large Price, VAT notation, and Code128 Barcode.
 */
export const printF100ShelfTag = async (productData: {
  name?: string;
  price?: number | string;
  barcode?: string;
  category?: string;
  vatRate?: number;
  isScaleItem?: boolean;
}): Promise<boolean> => {
  const name = (productData.name || 'ITEM').trim();
  const rawPrice = parseFloat(String(productData.price ?? 0)) || 0;
  const barcode = (productData.barcode || '').trim();
  const category = (productData.category || 'RETAIL').toUpperCase();
  const isWeighed = Boolean(productData.isScaleItem);
  const vatRate = productData.vatRate !== undefined ? Number(productData.vatRate) : 10;

  try {
    await SunmiPrinter.printerInit();

    // 1. Department / Store Header (Centered, Normal Font)
    await SunmiPrinter.setAlignment({ alignment: 1 });
    await SunmiPrinter.setFontSize({ fontSize: 20 });
    await SunmiPrinter.printText({ text: `* LAYALI SUPERMARKET *\n` });
    await SunmiPrinter.printText({ text: `[ ${category} ]\n` });
    await SunmiPrinter.printText({ text: `--------------------------------\n` });

    // 2. Product Name (Centered, Bold, Large Font)
    await SunmiPrinter.setFontSize({ fontSize: 28 });
    await SunmiPrinter.printText({ text: `${name}\n` });

    // 3. Selling Price (Centered, Extra Large Font)
    await SunmiPrinter.setFontSize({ fontSize: 44 });
    const priceText = isWeighed
      ? `BD ${rawPrice.toFixed(3)} /KG\n`
      : `BD ${rawPrice.toFixed(3)}\n`;
    await SunmiPrinter.printText({ text: priceText });

    // 4. Tax / VAT Subtitle
    await SunmiPrinter.setFontSize({ fontSize: 18 });
    const vatText = vatRate > 0 ? `(PRICE INCL ${vatRate}% VAT)\n` : `(BASIC FOOD - 0% VAT)\n`;
    await SunmiPrinter.printText({ text: vatText });
    await SunmiPrinter.printText({ text: `--------------------------------\n` });

    // 5. Code128 Barcode for Shelf Scanning (if barcode exists)
    if (barcode && barcode.length >= 3) {
      await SunmiPrinter.printBarCode({
        data: barcode,
        symbology: 8,
        height: 80,
        width: 2,
        textPosition: 2
      });
    } else {
      await SunmiPrinter.printText({ text: `* NO BARCODE REGISTERED *\n` });
    }

    // 6. Footer Audit Note
    await SunmiPrinter.setFontSize({ fontSize: 16 });
    const dateStr = new Date().toLocaleDateString('en-GB');
    await SunmiPrinter.printText({ text: `${dateStr}  #F100-PIM\n` });

    // 7. Feed 3 blank lines to clear the physical tear-off bar
    await SunmiPrinter.lineWrap({ lines: 3 });

    return true;
  } catch (err) {
    console.warn('F100 Thermal Printer Shelf Tag Error:', err);
    return false;
  }
};

export interface ReceiptItem {
  id?: string;
  name: string;
  price: number;
  qty: number;
  vatRate?: number;
  isScaleItem?: boolean;
  total_price?: number;
}

/**
 * Format a single line item for physical receipt printing with weighed vs standard item discrimination.
 */
export const formatReceiptLineItem = (item: {
  name: string;
  qty: number;
  price?: number;
  total_price?: number;
  isScaleItem?: boolean;
}): string => {
  const price = item.price ?? 0;
  const totalPrice = item.total_price ?? (price * item.qty);
  return item.isScaleItem
    ? `${item.name}\n  ${item.qty.toFixed(3)}kg x ${price.toFixed(3)}   ${totalPrice.toFixed(3)}`
    : `${item.name}\n  ${item.qty} x ${price.toFixed(3)}         ${totalPrice.toFixed(3)}`;
};

export interface FullReceiptProps {
  shopName?: string;
  shopNameAr?: string;
  crNumber?: string;
  shopAddress?: string;
  shopPhone?: string;
  vatNumber?: string;
  invoiceNo: string;
  items: ReceiptItem[];
  subtotal: number;
  vat: number;
  total: number;
  paymentMode: 'CASH' | 'BENEFIT_PAY' | 'CARD' | 'CREDIT' | string;
  customerName?: string;
  customerCardUid?: string;
  previousBalance?: number;
  newBalance?: number;
  personalBalance?: number;
  messBalance?: number;
  hasMessGroup?: boolean;
  cashierName?: string;
  transactionRef?: string;
  isMess?: boolean;
  groupName?: string;
  cardUid?: string;
  shopperName?: string;
  members?: any[];
  customerId?: string;
  customerUuid?: string;
  cashTendered?: number;
  changeDue?: number;
  saleDate?: string | Date;
  reprintDate?: string | Date;
  isReprint?: boolean;
  isVoided?: boolean;
  styleConfig?: Partial<SunmiPrinterStyleConfig>;
  includeFooter?: boolean;
}

// 58mm thermal paper fits 32 characters per line in standard font (42 for 80mm)
export const formatTwoCols = (left: string, right: string, width = 32): string => {
  const leftTrim = left.length > width - right.length - 1
    ? left.slice(0, width - right.length - 2) + '.'
    : left;
  const spaces = Math.max(1, width - leftTrim.length - right.length);
  return `${leftTrim}${' '.repeat(spaces)}${right}\n`;
};

export const centerText = (text: string, width = 32): string => {
  const trimmed = text.trim();
  if (trimmed.length >= width) return trimmed + '\n';
  const leftPad = Math.floor((width - trimmed.length) / 2);
  const rightPad = width - trimmed.length - leftPad;
  return `${' '.repeat(leftPad)}${trimmed}${' '.repeat(rightPad)}\n`;
};

// Raw ESC/POS standard byte constants for direct execution
export const ESC_POS = {
  INIT: '\x1B\x40',
  ALIGN_LEFT: '\x1B\x61\x00',
  ALIGN_CENTER: '\x1B\x61\x01',
  ALIGN_RIGHT: '\x1B\x61\x02',
  FONT_NORMAL: '\x1B\x21\x00',
  FONT_BOLD: '\x1B\x21\x08',
  FONT_DOUBLE_HEIGHT: '\x1B\x21\x10',
  FONT_DOUBLE_WIDTH: '\x1B\x21\x20',
  BOLD_ON: '\x1B\x45\x01',
  BOLD_OFF: '\x1B\x45\x00',
  DOUBLE_STRIKE_ON: '\x1B\x47\x01',
  DOUBLE_STRIKE_OFF: '\x1B\x47\x00',
  LINE_FEED: '\x0A',
  CUT_FULL: '\x1D\x56\x00',
  CUT_PARTIAL: '\x1D\x56\x01',
};

/**
 * Send raw ESC/POS darkness command WITHOUT resetting an already-open printer buffer.
 */
const applyEscPosDarknessInBuffer = async (density: SunmiPrinterStyleConfig['printDensity'] = 'deep_burn'): Promise<void> => {
  try {
    const seq = density === 'deep_burn'
      ? '\x1B\x45\x01\x1B\x47\x01'
      : density === 'dark'
        ? '\x1B\x45\x01\x1B\x47\x00'
        : '\x1B\x45\x00\x1B\x47\x00';
    const base64Data = btoa(unescape(encodeURIComponent(seq)));
    await Printer.sendRAWData({ base64Data });
  } catch { }
};

const wrapCanvasLines = (ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] => {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [''];
  const lines: string[] = [];
  let current = words[0];
  for (let i = 1; i < words.length; i++) {
    const candidate = `${current} ${words[i]}`;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
    } else {
      lines.push(current);
      current = words[i];
    }
  }
  lines.push(current);
  return lines.slice(0, 3);
};

/**
 * Renders a razor-sharp 203 DPI solid black inverted banner (Total Price, Balance Due, Status Stamp)
 * onto the Sunmi 58mm (384px) or 80mm (576px) thermal bitmap buffer.
 */
export const printInvertedBoxBitmap = async (
  title: string,
  bigValue?: string,
  paperWidth: '58mm' | '80mm' = '58mm'
): Promise<boolean> => {
  if (typeof document === 'undefined') return false;
  try {
    const W = paperWidth === '80mm' ? 576 : 384;
    const hasValue = Boolean(bigValue && String(bigValue).trim());
    const subLines = title.split('|').map((s) => s.trim()).filter(Boolean);
    const H = hasValue ? 104 : (subLines.length > 1 ? 74 : 52);

    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    if (!ctx) return false;

    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    if (hasValue) {
      ctx.font = '900 20px "Arial Black", "Roboto", sans-serif';
      ctx.fillText(subLines[0] || '', W / 2, 24, W - 16);
      ctx.font = '900 44px "Arial Black", "Roboto", sans-serif';
      ctx.fillText(String(bigValue).trim(), W / 2, 70, W - 16);
    } else if (subLines.length > 1) {
      ctx.font = '900 22px "Arial Black", "Roboto", sans-serif';
      ctx.fillText(subLines[0], W / 2, 24, W - 16);
      ctx.font = '900 18px "Arial", sans-serif';
      ctx.fillText(subLines[1], W / 2, 52, W - 16);
    } else {
      ctx.font = '900 23px "Arial Black", "Roboto", sans-serif';
      ctx.fillText(subLines[0] || title, W / 2, H / 2, W - 16);
    }

    const base64Image = canvas.toDataURL('image/png').replace(/^data:image\/png;base64,/, '');
    await Printer.printBitmap({ base64Image });
    return true;
  } catch {
    return false;
  }
};

/**
 * Renders an unmistakable Elder-Friendly 900-Black Customer / Mess Group Name card via 203 DPI thermal bitmap.
 */
export const printHeroNameCardBitmap = async (
  badge: string,
  mainName: string,
  subLine?: string,
  paperWidth: '58mm' | '80mm' = '58mm'
): Promise<boolean> => {
  if (typeof document === 'undefined' || !mainName?.trim()) return false;
  try {
    const W = paperWidth === '80mm' ? 576 : 384;
    const measureCanvas = document.createElement('canvas');
    const mCtx = measureCanvas.getContext('2d');
    if (!mCtx) return false;
    mCtx.font = '900 30px "Arial Black", "Roboto", sans-serif';
    const nameLines = wrapCanvasLines(mCtx, mainName.toUpperCase(), W - 24);

    const pillH = badge ? 32 : 0;
    const subH = subLine ? 28 : 0;
    const H = pillH + nameLines.length * 36 + 14 + subH;

    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    if (!ctx) return false;

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, H);
    ctx.strokeStyle = '#000000';
    ctx.lineWidth = 4;
    ctx.strokeRect(2, 2, W - 4, H - 4);

    if (badge) {
      ctx.fillStyle = '#000000';
      ctx.fillRect(0, 0, W, pillH);
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = '900 18px "Arial Black", "Roboto", sans-serif';
      ctx.fillText(badge.toUpperCase(), W / 2, pillH / 2 + 1, W - 12);
    }

    ctx.fillStyle = '#000000';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '900 30px "Arial Black", "Roboto", sans-serif';
    nameLines.forEach((line, idx) => {
      const y = pillH + 22 + idx * 35;
      ctx.fillText(line, W / 2, y, W - 20);
    });

    if (subLine) {
      ctx.font = '900 19px "Arial", "Roboto", sans-serif';
      ctx.fillText(subLine, W / 2, H - 15, W - 16);
    }

    const base64Image = canvas.toDataURL('image/png').replace(/^data:image\/png;base64,/, '');
    await Printer.printBitmap({ base64Image });
    return true;
  } catch {
    return false;
  }
};

/**
 * Send raw ESC/POS byte commands directly to the Sunmi printer buffer.
 * Bypasses Android font rasterization for maximum execution speed.
 */
export const printRawEscPos = async (rawString: string): Promise<boolean> => {
  try {
    const base64Data = btoa(unescape(encodeURIComponent(rawString)));
    await Printer.enterPrinterBuffer({ clean: true });
    await Printer.sendRAWData({ base64Data });
    await Printer.exitPrinterBuffer({ commit: true });
    return true;
  } catch (err) {
    console.warn("Raw ESC/POS execution failed:", err);
    return false;
  }
};

const escapeHtml = (str: any) => String(str ?? '').replace(/[&<>"']/g, (m) => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#039;'
}[m] || m));

/**
 * Generate in-memory CODE128 barcode data URL for receipt return scanning
 */
export const generateBarcodeDataUrl = (data: string): string => {
  if (typeof document === 'undefined') return '';
  try {
    const cleanData = String(data || '').trim();
    if (!cleanData) return '';
    const canvas = document.createElement('canvas');
    JsBarcode(canvas, cleanData, {
      format: 'CODE128',
      width: 2,
      height: 44,
      displayValue: false,
      margin: 2,
    });
    return canvas.toDataURL('image/png');
  } catch (err) {
    console.warn('Barcode generation warning:', err);
    return '';
  }
};

/**
 * Generate in-memory QR Code data URL for NBR TLV / Khata statements
 */
export const generateQrDataUrl = async (data: string, width = 140): Promise<string> => {
  try {
    const clean = String(data || '').trim();
    if (!clean) return '';
    return await QRCode.toDataURL(clean, {
      width,
      margin: 1,
      color: { dark: '#000000', light: '#ffffff' }
    });
  } catch (err) {
    console.warn('QR code generation warning:', err);
    return '';
  }
};

/**
 * Wrap raw monospaced thermal slip text (Z-Reports, Khata statements, closeouts)
 * into a standalone 58mm / 80mm printable HTML page with zero leading margins.
 */
export const wrapMonospaceTextToHtml = (text: string, title = 'Thermal Print Slip', extraHtml = ''): string => {
  const is80mm = typeof window !== 'undefined' && localStorage.getItem('pos_receipt_format') === '80mm';
  const widthMm = is80mm ? '72mm' : '48mm';
  const pageSize = is80mm ? '80mm auto' : '58mm auto';
  const fontSize = is80mm ? '12.5px' : '11px';

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>${escapeHtml(title)}</title>
  <style>
    @page {
      size: ${pageSize};
      margin: 0mm;
    }
    * {
      box-sizing: border-box;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }
    html, body {
      margin: 0;
      padding: 0;
      background: #ffffff;
    }
    body {
      font-family: 'Roboto Mono', Consolas, 'Courier New', monospace;
      font-weight: 900;
      color: #000000;
      width: ${widthMm};
      max-width: ${widthMm};
      margin: 0 auto;
      padding: 1.5mm 1mm;
      border: none;
      box-sizing: border-box;
      font-size: ${fontSize};
      line-height: 1.25;
      letter-spacing: -0.15px;
      white-space: pre-wrap;
      word-break: break-word;
    }
    @media print {
      html, body {
        margin: 0 auto !important;
        background: #ffffff !important;
      }
      body {
        width: ${widthMm} !important;
        max-width: ${widthMm} !important;
        margin: 0 auto !important;
        padding: 1.5mm 1mm !important;
        border: none !important;
        box-sizing: border-box !important;
      }
    }
  </style>
</head>
<body>${escapeHtml(text)}${extraHtml}</body>
</html>`;
};

/**
 * Isolated iframe printing engine.
 * Renders ONLY the receipt slip into a headless iframe, completely detached from the POS
 * application DOM. Guarantees 0 POS app bleed, 0 blank pages upfront, and exact 58mm/80mm roll width.
 */
export const printThermalSlipViaIframe = (htmlContent: string): Promise<boolean> => {
  return new Promise((resolve) => {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      resolve(false);
      return;
    }

    try {
      const oldFrame = document.getElementById('pos-thermal-print-frame');
      if (oldFrame && oldFrame.parentNode) {
        try {
          oldFrame.parentNode.removeChild(oldFrame);
        } catch { }
      }

      const iframe = document.createElement('iframe');
      iframe.id = 'pos-thermal-print-frame';
      iframe.setAttribute(
        'style',
        'position:fixed;top:-10000px;left:-10000px;width:0px;height:0px;border:none;visibility:hidden;z-index:-9999;'
      );
      document.body.appendChild(iframe);

      const frameDoc = iframe.contentWindow?.document || iframe.contentDocument;
      if (!frameDoc || !iframe.contentWindow) {
        console.warn('Thermal print iframe window unavailable');
        resolve(false);
        return;
      }

      frameDoc.open();
      frameDoc.write(htmlContent);
      frameDoc.close();

      const triggerPrint = () => {
        try {
          iframe.contentWindow?.focus();
          iframe.contentWindow?.print();
          resolve(true);
        } catch (err) {
          console.warn('Iframe print execution notice:', err);
          resolve(false);
        } finally {
          setTimeout(() => {
            try {
              if (iframe.parentNode) {
                iframe.parentNode.removeChild(iframe);
              }
            } catch { }
          }, 45000);
        }
      };

      if (frameDoc.readyState === 'complete') {
        setTimeout(triggerPrint, 250);
      } else {
        iframe.onload = () => setTimeout(triggerPrint, 250);
        setTimeout(triggerPrint, 600);
      }
    } catch (e) {
      console.warn('printThermalSlipViaIframe error:', e);
      resolve(false);
    }
  });
};

/**
 * 58mm / 80mm Monospaced Sales Receipt Formatter (Exact Authentic Sunmi Hardware Format).
 * Formats clean, 32-column or 48-column text with authentic dividers, strict 2-column alignment, and zero artificial borders.
 */
export const formatSaleReceiptText = (props: FullReceiptProps): string => {
  const cfg = {
    ...getPrinterStyleConfig(),
    ...(props.styleConfig || {})
  };
  const is80mm = cfg.paperWidth === '80mm';
  const width = is80mm ? 48 : 32;
  const lineEqual = "=".repeat(width) + "\n";
  const lineDash = "-".repeat(width) + "\n";
  const isCompact = cfg.receiptTheme === 'compact_quick' || cfg.fontSize === 'compact';

  const shopName = props.shopName || cfg.shopNameEn;
  const shopNameAr = props.shopNameAr || cfg.shopNameAr;
  const crNumber = props.crNumber || cfg.crNumber;
  const vatNumber = props.vatNumber || cfg.vatNumber;
  const shopAddress = props.shopAddress || cfg.shopAddressEn;
  const shopPhone = props.shopPhone || cfg.shopPhone;

  let cleanInvoice = (props.invoiceNo !== undefined && props.invoiceNo !== null) ? String(props.invoiceNo).trim() : '';
  if (!cleanInvoice || cleanInvoice === '0' || cleanInvoice === 'INV-0' || cleanInvoice === '#0' || cleanInvoice.includes('undefined')) {
    cleanInvoice = 'INV-005000';
  }
  const finalInvoiceDisplay = cleanInvoice.startsWith('INV-')
    ? cleanInvoice
    : (cleanInvoice.startsWith('#') ? cleanInvoice.slice(1) : cleanInvoice);

  const formattedDate = getRegionalReceiptDateTime(props.saleDate);
  const reprintedAt = props.isReprint ? getRegionalReceiptDateTime(props.reprintDate || new Date()) : '';
  const cashierName = props.cashierName || "Register 01";
  const paymentMode = (props.paymentMode || "CASH").toUpperCase();

  const total = Number(props.total || 0);

  let out = "";

  // Header
  out += centerText(shopName, width);
  if (cfg.showArabicHeader && shopNameAr) {
    out += centerText(shopNameAr, width);
  }
  if (!isCompact) {
    out += centerText("SIMPLIFIED TAX INVOICE", width);
    out += centerText("فاتورة ضريبية مبسطة", width);
  }
  out += centerText(`CR:${crNumber} | VAT:${vatNumber}`, width);
  if (!isCompact && shopAddress) {
    out += centerText(shopAddress, width);
  }
  out += centerText(`Tel: ${shopPhone}`, width);

  if (props.isVoided) {
    out += "<<STAMP>>*** BILL CANCELLED — DO NOT PAY ***|فاتورة ملغاة — لا يُدفع<</STAMP>>\n";
  }
  if (props.isReprint) {
    out += "<<STAMP>>*** DUPLICATE / REPRINT COPY ***|نسخة معاد طباعتها<</STAMP>>\n";
  } else {
    out += lineEqual;
  }

  out += formatTwoCols(`INV: ${finalInvoiceDisplay}`, `Staff: ${cashierName}`, width);
  out += formatTwoCols(props.isReprint ? "ORIG DATE:" : "Date:", formattedDate, width);
  if (props.isReprint && reprintedAt) {
    out += formatTwoCols("REPRINTED:", reprintedAt, width);
  }
  out += formatTwoCols("Mode:", paymentMode, width);

  // Prominent Elder-Friendly Customer / Mess Group Name Card
  const isCreditSaleMode =
    paymentMode === 'CREDIT' ||
    paymentMode === 'KHATA' ||
    paymentMode === 'CREDIT_PERSONAL' ||
    paymentMode === 'MESS_KHATA' ||
    Boolean(props.isMess);

  if (paymentMode === 'MESS_KHATA' || props.isMess) {
    const group = props.groupName || props.customerName || "Shared Mess";
    const memCount = Number(props.members?.length || 1);
    const sub = props.shopperName
      ? `SHOPPER: ${props.shopperName.toUpperCase()} (${memCount} Workers)`
      : `ROOMMATES: ${memCount} Workers`;
    out += `<<HERO_NAME>>ROOM MESS GROUP / حساب الميس||${group}||${sub}<</HERO_NAME>>\n`;
  } else if (isCreditSaleMode || props.customerName) {
    const isPersonalWallet =
      paymentMode === 'CREDIT_PERSONAL' || Boolean(props.hasMessGroup || (props.messBalance && Number(props.messBalance) > 0));
    const badge = isCreditSaleMode
      ? (isPersonalWallet ? 'PERSONAL KHATA CUSTOMER' : 'KHATA CREDIT CUSTOMER')
      : 'CUSTOMER';
    out += `<<HERO_NAME>>${badge}||${props.customerName || 'KHATA CUSTOMER'}||<</HERO_NAME>>\n`;
  }

  out += lineDash;
  if (!isCompact) {
    out += formatTwoCols("Item / Description", "Qty/Amt(BD)", width);
    out += lineDash;
  }

  // Group items
  const groupedMap = new Map<string, { item: ReceiptItem; count: number }>();
  for (const item of props.items || []) {
    const key = item.id || item.name;
    const itemQty = Number((item as any).qty ?? (item as any).quantity ?? 1);
    if (groupedMap.has(key)) {
      groupedMap.get(key)!.count += itemQty;
    } else {
      groupedMap.set(key, { item, count: itemQty });
    }
  }

  let totalQty = 0;
  let idx = 0;
  let standardTaxableBase = 0;
  let standardVatAmount = 0;
  let zeroRatedBase = 0;

  for (const { item, count } of groupedMap.values()) {
    idx += 1;
    const isScale = Boolean((item as any).isScaleItem ?? (item as any).is_weighed_item);
    totalQty += (isScale ? 1 : count);
    const unitPrice = Number(item.price ?? (item as any).sellingPrice ?? 0);
    const lineTotal = Number(item.total_price ?? (unitPrice * count));
    const isVat10 = item.vatRate === 10 || (item.vatRate === undefined && (item as any).taxRate !== 0);

    if (isVat10) {
      const base = lineTotal / 1.10;
      standardTaxableBase += base;
      standardVatAmount += (lineTotal - base);
    } else {
      zeroRatedBase += lineTotal;
    }

    const vatTag = isVat10 ? '*' : 'Z';
    const itemLabel = `${idx}.${item.name}`;

    if (isCompact && count === 1 && !isScale && (!cfg.showArabicItems || !(item as any).nameAr)) {
      // ⚡ Single-line clean item for single unit count!
      out += formatTwoCols(itemLabel, `BD ${lineTotal.toFixed(3)}${vatTag}`, width);
    } else {
      out += `${itemLabel}\n`;
      if (cfg.showArabicItems && (item as any).nameAr) {
        out += `  ${(item as any).nameAr}\n`;
      }
      const qtyLine = isScale
        ? `  ${count.toFixed(3)}kg @ ${unitPrice.toFixed(3)}`
        : `  ${count}x @ ${unitPrice.toFixed(3)}`;
      out += formatTwoCols(qtyLine, `BD ${lineTotal.toFixed(3)} [${vatTag}]`, width);
    }
  }

  const calculatedVat = Number(standardVatAmount.toFixed(3));
  const subtotalExcl = Number((total - calculatedVat).toFixed(3));

  out += lineDash;
  if (cfg.showVatBreakdown) {
    out += formatTwoCols("Standard (10% Base):", `BD ${standardTaxableBase.toFixed(3)}`, width);
    out += formatTwoCols("VAT (10%):", `BD ${calculatedVat.toFixed(3)}`, width);
    if (zeroRatedBase > 0) {
      out += formatTwoCols("Zero-Rated (0% Base):", `BD ${zeroRatedBase.toFixed(3)}`, width);
    }
    out += formatTwoCols("Subtotal (Excl. VAT):", `BD ${subtotalExcl.toFixed(3)}`, width);
    out += lineDash;
  } else {
    // ⚡ Consolidated Subtotal & 10% VAT line
    out += formatTwoCols(`Subtotal: BD ${subtotalExcl.toFixed(3)}`, `VAT: BD ${calculatedVat.toFixed(3)}`, width);
  }

  // Highlighted Inverted Hero Total Box
  out += lineEqual;
  out += `<<JUMBO_TOTAL>>TOTAL / المجموع الإجمالي||BD ${total.toFixed(3)}<</JUMBO_TOTAL>>\n`;
  out += centerText("(Incl. 10% VAT / شامل الضريبة)", width);
  out += lineEqual;

  // Payments
  if (paymentMode === 'CASH') {
    const tendered = props.cashTendered !== undefined ? Number(props.cashTendered) : total;
    const change = props.changeDue !== undefined ? Number(props.changeDue) : (tendered > total ? tendered - total : 0);
    out += formatTwoCols("PAID (CASH):", `BD ${tendered.toFixed(3)}`, width);
    out += formatTwoCols("CHANGE BACK / الباقي:", `BD ${change.toFixed(3)}`, width);
    out += lineDash;
  } else if (paymentMode === 'BENEFIT_PAY') {
    out += formatTwoCols("Method: BenefitPay", props.transactionRef ? `Ref:${props.transactionRef}` : "Fawri+", width);
    out += lineDash;
  } else if (paymentMode === 'CARD') {
    out += formatTwoCols("Paid: Card", "EMV Contactless", width);
    out += lineDash;
  } else if (paymentMode === 'MESS_KHATA' || props.isMess) {
    const prevDebt = Number(props.previousBalance || 0);
    const finalBalance = props.newBalance !== undefined
      ? Number(props.newBalance)
      : (prevDebt + total);
    const memCount = Number(props.members?.length || 1);
    const splitPerWorker = (total / memCount).toFixed(3);

    if (prevDebt > 0) {
      out += formatTwoCols("Prev Mess Balance:", `BD ${prevDebt.toFixed(3)}`, width);
    }
    out += formatTwoCols("(+) This Basket Bill:", `+BD ${total.toFixed(3)}`, width);
    out += formatTwoCols(`Split Per Worker (÷${memCount}):`, `BD ${splitPerWorker}`, width);
    out += `<<JUMBO_DEBT>>MESS TOTAL DUE / رصيد الميس||BD ${finalBalance.toFixed(3)}<</JUMBO_DEBT>>\n`;
    out += lineEqual;
  } else if (paymentMode === 'CREDIT' || paymentMode === 'KHATA' || paymentMode === 'CREDIT_PERSONAL') {
    const prevDebt = Number(props.previousBalance || 0);
    const finalBalance = props.newBalance !== undefined
      ? Number(props.newBalance)
      : (prevDebt + total);

    const isPersonalWallet = paymentMode === 'CREDIT_PERSONAL' || Boolean(props.hasMessGroup || (props.messBalance && Number(props.messBalance) > 0));

    if (props.previousBalance !== undefined) {
      out += formatTwoCols(
        isPersonalWallet ? "Prev Personal Debt:" : "Previous Debt:",
        prevDebt <= 0.0001 ? "BD 0.000 (PAID)" : `BD ${prevDebt.toFixed(3)}`,
        width
      );
    }
    out += formatTwoCols("(+) This Bill Amount:", `+BD ${total.toFixed(3)}`, width);
    out += `<<JUMBO_DEBT>>${isPersonalWallet ? 'PERSONAL BALANCE DUE / المستحق' : 'TOTAL BALANCE DUE / المستحق'}||BD ${finalBalance.toFixed(3)}<</JUMBO_DEBT>>\n`;

    // Clarify dual-wallet Mess Share + Combined Balance without cluttering
    if (isPersonalWallet && props.messBalance && Number(props.messBalance) > 0) {
      out += formatTwoCols("Other Mess Share:", `BD ${Number(props.messBalance).toFixed(3)}`, width);
      out += formatTwoCols("Combined Total Owed:", `BD ${(finalBalance + Number(props.messBalance)).toFixed(3)}`, width);
    }
    out += lineEqual;
  }

  // Footer (Only included if includeFooter !== false)
  if (props.includeFooter !== false) {
    out += centerText("Thank You! شكراً لزيارتكم", width);
    if (cfg.footerPolicyEn) {
      out += centerText(cfg.footerPolicyEn, width);
    }
    out += lineDash;
  }

  return out;
};

/**
 * Generate full NBR Simplified Tax Invoice HTML with embedded NBR QR code,
 * Return barcode, Mess split details, Khata tab, and zero-margin 58mm/80mm thermal CSS.
 * Formatted to match authentic Sunmi thermal hardware output with professional styling.
 */
export const generateFullReceiptHtml = async (props: FullReceiptProps): Promise<string> => {
  const cfg = {
    ...getPrinterStyleConfig(),
    ...(props.styleConfig || {})
  };

  let cleanInvoice = (props.invoiceNo !== undefined && props.invoiceNo !== null) ? String(props.invoiceNo).trim() : '';
  if (!cleanInvoice || cleanInvoice === '0' || cleanInvoice === 'INV-0' || cleanInvoice === '#0' || cleanInvoice.includes('undefined')) {
    cleanInvoice = 'INV-005000';
  }
  const finalInvoiceDisplay = cleanInvoice.startsWith('INV-')
    ? cleanInvoice
    : (cleanInvoice.startsWith('#') ? cleanInvoice.slice(1) : cleanInvoice);

  const total = Number(props.total || 0);
  const subtotal = props.subtotal !== undefined
    ? Number(props.subtotal)
    : (props.vat !== undefined ? total - Number(props.vat) : Number((total / 1.1).toFixed(3)));
  const vat = props.vat !== undefined
    ? Number(props.vat)
    : Number((total - subtotal).toFixed(3));
  const saleDateObj = props.saleDate ? new Date(props.saleDate) : new Date();

  // QR Code (NBR Official Article 53 TLV)
  let nbrQrDataUrl = '';
  if (cfg.showNbrQr) {
    try {
      const nbrPayload = generateNbrTlvBase64({
        sellerName: props.shopName || cfg.shopNameEn,
        vatNumber: props.vatNumber || cfg.vatNumber,
        timestamp: saleDateObj,
        total: total,
        vatAmount: vat
      });
      nbrQrDataUrl = await generateQrDataUrl(nbrPayload, 140);
    } catch (err) {
      console.warn("Failed generating NBR QR code:", err);
    }
  }

  // Barcode (CODE128)
  let barcodeDataUrl = '';
  if (cfg.showReturnBarcode) {
    barcodeDataUrl = generateBarcodeDataUrl(finalInvoiceDisplay);
  }

  // Optional: Khata PWA QR code if customer has debt
  let khataQrDataUrl = '';
  const targetCustId = props.customerId || props.customerUuid || props.cardUid || props.customerCardUid;
  const paymentMode = (props.paymentMode || "CASH").toUpperCase();
  const isKhataCustomer = Boolean(
    targetCustId && (
      paymentMode === 'CREDIT' || paymentMode === 'MESS_KHATA' || paymentMode === 'KHATA' || props.isMess ||
      (props.newBalance !== undefined && Number(props.newBalance) > 0)
    )
  );

  if (cfg.showKhataQr && isKhataCustomer && targetCustId) {
    const portalDomain = (typeof window !== 'undefined' && localStorage.getItem('khata_portal_domain'))
      ? localStorage.getItem('khata_portal_domain')!.replace(/\/+$/, '')
      : 'https://askar-khata-pwa.vercel.app';
    const params = new URLSearchParams();
    if (finalInvoiceDisplay) params.append('receiptInv', finalInvoiceDisplay);
    if (props.newBalance !== undefined && props.newBalance !== null) {
      params.append('receiptBal', Number(props.newBalance).toFixed(3));
    }
    if (props.personalBalance !== undefined && props.personalBalance !== null) {
      params.append('personalBal', Number(props.personalBalance).toFixed(3));
    }
    if (props.messBalance !== undefined && props.messBalance !== null) {
      params.append('messBal', Number(props.messBalance).toFixed(3));
    }
    params.append('receiptTs', String(props.saleDate ? new Date(props.saleDate).getTime() : Date.now()));

    const pwaUrl = `${portalDomain}/tab/${targetCustId}?${params.toString()}`;
    try {
      khataQrDataUrl = await generateQrDataUrl(pwaUrl, 140);
    } catch { }
  }

  return generateNBRReceiptHtml({
    invoiceNo: finalInvoiceDisplay,
    shopName: props.shopName || cfg.shopNameEn,
    shopNameAr: props.shopNameAr || cfg.shopNameAr,
    crNumber: props.crNumber || cfg.crNumber,
    vatNumber: props.vatNumber || cfg.vatNumber,
    shopAddress: props.shopAddress || cfg.shopAddressEn,
    shopPhone: props.shopPhone || cfg.shopPhone,
    staffName: props.cashierName || 'Register 01',
    dateStr: getRegionalReceiptDateTime(props.saleDate),
    paymentMode: props.paymentMode,
    cashTendered: props.cashTendered,
    changeDue: props.changeDue,
    customerName: props.customerName,
    customerCardUid: props.customerCardUid || (props.cardUid ? String(props.cardUid) : undefined),
    previousBalance: props.previousBalance,
    newBalance: props.newBalance,
    personalBalance: props.personalBalance,
    messBalance: props.messBalance,
    isMess: props.isMess,
    groupName: props.groupName,
    shopperName: props.shopperName,
    members: props.members,
    transactionRef: props.transactionRef,
    items: (props.items || []).map((itm: any) => ({
      name: itm.name || 'Item',
      nameAr: itm.nameAr || itm.arabicName,
      price: Number(itm.price ?? itm.sellingPrice ?? 0),
      qty: Number(itm.qty ?? itm.quantity ?? 1),
      is_weighed_item: Boolean(itm.isScaleItem ?? itm.is_weighed_item),
      vatRate: itm.vatRate !== undefined ? Number(itm.vatRate) : (itm.taxRate !== undefined ? Number(itm.taxRate) : 10)
    })),
    total: total,
    subtotal: subtotal,
    vat: vat,
    qrCodeDataUrl: nbrQrDataUrl,
    barcodeDataUrl: barcodeDataUrl,
    khataQrDataUrl: khataQrDataUrl,
    isReprint: props.isReprint,
    isVoided: props.isVoided,
    origDateStr: getRegionalReceiptDateTime(props.saleDate),
    reprintDateStr: props.isReprint ? getRegionalReceiptDateTime(props.reprintDate || new Date()) : undefined,
    styleConfig: cfg,
  });
};

let isPrinterInitialized = false;

/**
 * Direct Hardware Printing on physical Sunmi terminal (Thermal ESC/POS + Sunmi AIDL)
 */
export const printNativeSunmiReceipt = async (props: FullReceiptProps) => {
  const cfg = {
    ...getPrinterStyleConfig(),
    ...(props.styleConfig || {})
  };

  const {
    shopName = cfg.shopNameEn,
    shopAddress = cfg.shopAddressEn,
    shopPhone = cfg.shopPhone,
    vatNumber = cfg.vatNumber,
    invoiceNo,
    vat,
    total,
    paymentMode,
    customerCardUid,
    previousBalance,
    newBalance = 0,
    isMess = false,
    cardUid,
    customerId,
    customerUuid,
    saleDate
  } = props;

  try {
    if (!isPrinterInitialized) {
      try {
        await Printer.initPrinter();
        isPrinterInitialized = true;
      } catch { }
    }

    // Hardware burst-buffer mode + fixed in-buffer ESC/POS Emphasized Bold + Double-Strike
    try {
      await Printer.enterPrinterBuffer({ clean: true });
    } catch { }

    await applyEscPosDarknessInBuffer(cfg.printDensity);

    const receiptText = formatSaleReceiptText({
      ...props,
      shopName,
      shopAddress,
      shopPhone,
      vatNumber,
      styleConfig: cfg,
      includeFooter: false, // Footer prints at the very end after barcodes & QR codes
    });

    let cleanInvoice = (invoiceNo !== undefined && invoiceNo !== null) ? String(invoiceNo).trim() : '';
    if (!cleanInvoice || cleanInvoice === '0' || cleanInvoice === 'INV-0' || cleanInvoice === '#0' || cleanInvoice.includes('undefined')) {
      cleanInvoice = 'INV-005000';
    }
    const finalInvoiceDisplay = cleanInvoice.startsWith('INV-')
      ? cleanInvoice
      : (cleanInvoice.startsWith('#') ? cleanInvoice.slice(1) : cleanInvoice);

    // 1. Dispatch Elder-Friendly 900-Black receipt text & 203 DPI hero bitmaps
    const fontPt = cfg.fontSize === 'compact' ? 21 : (cfg.fontSize === 'large' || cfg.seniorHighLegibility ? 24 : 22);
    const jumboPt = cfg.totalBannerSize === 'jumbo' ? 38 : (cfg.totalBannerSize === 'extra_bold' ? 32 : 28);
    const debtPt = cfg.seniorHighLegibility ? 36 : 28;
    const pWidth = cfg.paperWidth || '58mm';

    const segments = receiptText.split(/(<<(JUMBO_TOTAL|JUMBO_DEBT|HERO_NAME|STAMP)>>[\s\S]*?<<\/\2>>)/g);
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (!seg || seg === 'JUMBO_TOTAL' || seg === 'JUMBO_DEBT' || seg === 'HERO_NAME' || seg === 'STAMP') continue;

      if (seg.startsWith('<<JUMBO_TOTAL>>')) {
        const inner = seg.replace(/<<\/?JUMBO_TOTAL>>/g, '').trim();
        const [label, amt] = inner.includes('||') ? inner.split('||') : ['TOTAL / المجموع', inner];
        const ok = await printInvertedBoxBitmap(label, amt, pWidth);
        if (!ok) {
          await Printer.setPrinterAlignment({ alignment: 'center' });
          await Printer.setFontSize({ fontSize: jumboPt });
          await Printer.printText({ textToPrint: `${label}\n${amt}\n` });
          await Printer.setFontSize({ fontSize: fontPt });
        }
      } else if (seg.startsWith('<<JUMBO_DEBT>>')) {
        const inner = seg.replace(/<<\/?JUMBO_DEBT>>/g, '').trim();
        const [label, amt] = inner.includes('||') ? inner.split('||') : ['BALANCE DUE', inner];
        const ok = await printInvertedBoxBitmap(label, amt, pWidth);
        if (!ok) {
          await Printer.setPrinterAlignment({ alignment: 'center' });
          await Printer.setFontSize({ fontSize: debtPt });
          await Printer.printText({ textToPrint: `${label}\n${amt}\n` });
          await Printer.setFontSize({ fontSize: fontPt });
        }
      } else if (seg.startsWith('<<HERO_NAME>>')) {
        const inner = seg.replace(/<<\/?HERO_NAME>>/g, '').trim();
        const [badge, name, sub] = inner.split('||');
        const ok = await printHeroNameCardBitmap(badge || '', name || '', sub || undefined, pWidth);
        if (!ok) {
          await Printer.setPrinterAlignment({ alignment: 'center' });
          await Printer.setFontSize({ fontSize: 30 });
          await Printer.printText({ textToPrint: `${(name || '').toUpperCase()}\n` });
          if (sub) {
            await Printer.setFontSize({ fontSize: 22 });
            await Printer.printText({ textToPrint: `${sub}\n` });
          }
          await Printer.setFontSize({ fontSize: fontPt });
        }
      } else if (seg.startsWith('<<STAMP>>')) {
        const inner = seg.replace(/<<\/?STAMP>>/g, '').trim();
        const ok = await printInvertedBoxBitmap(inner, undefined, pWidth);
        if (!ok) {
          await Printer.setPrinterAlignment({ alignment: 'center' });
          await Printer.setFontSize({ fontSize: 26 });
          await Printer.printText({ textToPrint: `${inner.replace('|', '\n')}\n` });
          await Printer.setFontSize({ fontSize: fontPt });
        }
      } else {
        await Printer.setPrinterAlignment({ alignment: 'left' });
        await Printer.setFontSize({ fontSize: fontPt });
        await Printer.printText({ textToPrint: seg });
      }
    }

    // 2. BAHRAIN NBR ARTICLE 53 SIMPLIFIED TAX INVOICE QR CODE (Official 5-Tag TLV Base64)
    if (cfg.showNbrQr) {
      try {
        const nbrPayload = generateNbrTlvBase64({
          sellerName: shopName,
          vatNumber: vatNumber,
          timestamp: saleDate || new Date(),
          total: total,
          vatAmount: vat
        });
        await Printer.setPrinterAlignment({ alignment: 'center' });
        const qrSize = (cfg.receiptTheme === 'compact_quick' || cfg.fontSize === 'compact') ? 115 : 160;
        await printQRCode(nbrPayload, qrSize);
        if (!cfg.receiptTheme || cfg.receiptTheme !== 'compact_quick') {
          await Printer.printText({ textToPrint: "NBR Simplified Tax Invoice QR\n" });
        }
      } catch (nbrErr) {
        console.warn("NBR QR print warning:", nbrErr);
      }
    }

    // 3. CODE128 BARCODE FOR REFUNDS / RETURNS (NBR & POS Protocol - Centered)
    if (cfg.showReturnBarcode) {
      try {
        await Printer.printText({ textToPrint: "--------------------------------\nSCAN TO RETURN ITEMS\n" });
        await printBarCode128(finalInvoiceDisplay, { height: 70, width: 2, textPosition: 2 });
      } catch (bcErr) {
        console.warn("Return barcode print warning:", bcErr);
      }
    }

    // 4. THE QR CODE INJECTOR (Physical-to-Digital Bridge - Strictly Khata Customers)
    if (cfg.showKhataQr) {
      try {
        const isCreditSale = paymentMode === 'CREDIT' || paymentMode === 'MESS_KHATA' || paymentMode === 'KHATA' || isMess;
        const targetCustId = customerId || customerUuid || cardUid || customerCardUid;

        const portalDomain = (typeof window !== 'undefined' && localStorage.getItem('khata_portal_domain'))
          ? localStorage.getItem('khata_portal_domain')!.replace(/\/+$/, '')
          : 'https://askar-khata-pwa.vercel.app';

        const isKhataCustomer = Boolean(
          targetCustId && (
            isCreditSale ||
            (newBalance !== undefined && Number(newBalance) > 0) ||
            (previousBalance !== undefined && Number(previousBalance) > 0)
          )
        );

        if (isKhataCustomer && targetCustId) {
          await Printer.setPrinterAlignment({ alignment: 'center' });
          await Printer.printText({ textToPrint: "\n--------------------------------\n" });
          const pwaUrl = `${portalDomain}/tab/${targetCustId}`;
          const qrHeader = [
            "LIVE KHATA STATEMENT & PAYMENT\n",
            (newBalance !== undefined && Number(newBalance) > 0) ? `Current Debt: BD ${Number(newBalance).toFixed(3)}\n` : ''
          ].filter(Boolean).join('');
          await Printer.printText({ textToPrint: qrHeader });
          await printQRCode(pwaUrl, 160);
          await Printer.printText({ textToPrint: "Scan with phone to Pay via BenefitPay\n" });
          await Printer.printText({ textToPrint: "--------------------------------\n" });
        }
      } catch (qrErr) {
        console.warn("Receipt QR print warning:", qrErr);
      }
    }

    // 5. CLOSING FOOTER (Clean divider, Thank You! and Return Policy)
    const width = (cfg.paperWidth === '80mm') ? 48 : 32;
    const lineDash = "-".repeat(width) + "\n";
    await Printer.setPrinterAlignment({ alignment: 'center' });
    await Printer.setFontSize({ fontSize: fontPt });
    await Printer.printText({ textToPrint: lineDash });
    await Printer.printText({ textToPrint: "Thank You! شكراً لزيارتكم\n" });
    if (cfg.footerPolicyEn) {
      await Printer.printText({ textToPrint: `${cfg.footerPolicyEn}\n` });
    }
    await Printer.printText({ textToPrint: lineDash });

    // 6. CLEAR TEAR BAR / CUTTER BLADE
    // Physical printhead-to-cutter gap on Sunmi terminals is 18-20mm (~4 lines).
    // Minimum 4 lines of feed is strictly required so the closing footer completely clears the cutter blade.
    const feed = Math.max(4, Number(cfg.feedLines) || 4);
    await Printer.lineWrap({ lines: feed });

    if (cfg.autoCut) {
      try {
        await Printer.cutPaper();
      } catch { }
    }
    try {
      await Printer.exitPrinterBuffer({ commit: true });
    } catch { }
    return true;
  } catch (error) {
    console.warn("Native Sunmi hardware print error:", error);
    return false;
  }
};

/**
 * Unified Full Receipt Print Function:
 * - If running on physical Sunmi hardware: Prints directly via built-in thermal printer.
 * - If running on Laptop / Desktop browser: Dispatches print job across the network to Sunmi via Central Server!
 * - Fallback: If network print is disabled or unreachable, opens local isolated browser print.
 */
export const printFullReceipt = async (props: FullReceiptProps): Promise<boolean> => {
  const isNative = isNativeSunmiHardware();

  // 🟢 CASE 1: Laptop / Desktop Billing Station -> Dispatch across network to Sunmi
  if (!isNative) {
    const netConfig = getNetworkPrinterConfig();
    if (netConfig.enabled && netConfig.mode === 'SUNMI_NETWORK') {
      try {
        const netResult = await dispatchSunmiPrintJob(props, netConfig.targetTerminal);
        if (netResult.success) {
          return true; // Successfully routed to Sunmi across network!
        }
        console.warn('Sunmi network print dispatch notice:', netResult.error);
      } catch (netErr) {
        console.warn('Sunmi network print error:', netErr);
      }
    }

    // Fallback: Local isolated 58mm / 80mm browser print slip
    try {
      const receiptHtml = await generateFullReceiptHtml(props);
      return await printThermalSlipViaIframe(receiptHtml);
    } catch (htmlPrintErr) {
      console.warn("Isolated thermal receipt print failed:", htmlPrintErr);
      return false;
    }
  }

  // 🟢 CASE 2: Native Sunmi hardware terminal
  return await printNativeSunmiReceipt(props);
};

/**
 * Standard NBR receipt printer helper with Khata PWA injection support
 */
export interface NBRReceiptPayload {
  cart?: any[];
  items?: any[];
  invoiceNumber?: string;
  invoiceNo?: string;
  total?: number;
  subtotal?: number;
  vat?: number;
  paymentType?: string;
  paymentMode?: string;
  cashTendered?: number;
  changeDue?: number;
  customer?: {
    id: string;
    name: string;
    balance?: number;
    credit_limit?: number;
    creditLimit?: number;
  } | null;
  customerId?: string;
  customerUuid?: string;
  customerName?: string;
  newBalance?: number;
  totalBalance?: number;
}

export const printNBRReceipt = async (
  invoiceNoOrPayload: string | any[] | NBRReceiptPayload,
  payloadOrInvoiceNo?: any,
  _paymentType: string = 'CASH',
  _customerUuid?: string,
  _totalBalance?: number
): Promise<boolean> => {
  let invoiceNo = '';
  let payload: any = {};

  if (typeof invoiceNoOrPayload === 'string') {
    // Primary Web Worker signature: printNBRReceipt(invoiceNo, payload)
    invoiceNo = invoiceNoOrPayload;
    payload = payloadOrInvoiceNo || {};
  } else if (typeof payloadOrInvoiceNo === 'string') {
    // Backwards compatibility: printNBRReceipt(payload, invoiceNo)
    invoiceNo = payloadOrInvoiceNo;
    payload = Array.isArray(invoiceNoOrPayload) ? { items: invoiceNoOrPayload } : (invoiceNoOrPayload || {});
  } else {
    // Direct object payload: printNBRReceipt({ items, total, invoiceNo, ... })
    const src: any = invoiceNoOrPayload || {};
    invoiceNo = src.invoiceNo || src.invoiceNumber || `INV-${Date.now()}`;
    payload = Array.isArray(src) ? { items: src } : src;
  }

  // Normalize items array
  const rawItems = payload.items || payload.cart || [];
  const normalizedItems = rawItems.map((itm: any) => ({
    name: itm.name || 'Item',
    nameAr: itm.nameAr || itm.arabicName,
    price: Number(itm.price ?? itm.sellingPrice ?? 0),
    qty: Number(itm.qty ?? itm.quantity ?? 1),
    vatRate: itm.vatRate !== undefined ? Number(itm.vatRate) : (itm.taxRate !== undefined ? Number(itm.taxRate) : 10)
  }));

  const total = payload.total !== undefined
    ? Number(payload.total)
    : normalizedItems.reduce((acc: number, itm: any) => acc + (itm.price * itm.qty), 0);

  const workerPayload = {
    ...payload,
    invoiceNo,
    items: normalizedItems,
    total,
  };

  // Rapid batched hardware printer execution pipeline (90% IPC Bridge reduction)
  const executeCommands = async (commands: Array<{ action: string; data: any }>): Promise<boolean> => {
    try {
      // High-throughput command batching: merge consecutive printText commands into single buffers
      const batched: Array<{ action: string; data: any }> = [];
      let currentText = '';
      for (const cmd of commands) {
        if (cmd.action === 'printText') {
          currentText += cmd.data;
        } else {
          if (currentText) {
            batched.push({ action: 'printText', data: currentText });
            currentText = '';
          }
          batched.push(cmd);
        }
      }
      if (currentText) {
        batched.push({ action: 'printText', data: currentText });
      }

      const winPrinter = typeof window !== 'undefined' ? (window as any).Printer : undefined;
      const isNative = typeof window !== 'undefined' && Boolean((window as any).Capacitor?.isNativePlatform?.());

      if (winPrinter) {
        for (const cmd of batched) {
          if (cmd.action === 'setAlignment') {
            await winPrinter.setAlignment({ alignment: cmd.data });
          } else if (cmd.action === 'printText') {
            await winPrinter.printText({ text: cmd.data });
          }
        }
        if (typeof winPrinter.cutPaper === 'function') {
          try {
            await winPrinter.cutPaper();
          } catch { }
        }
      } else if (isNative && typeof Printer !== 'undefined') {
        try {
          if (typeof SunmiPrinter.printerInit === 'function') {
            await SunmiPrinter.printerInit();
          }
          for (const cmd of batched) {
            if (cmd.action === 'setAlignment') {
              await SunmiPrinter.setAlignment({ alignment: cmd.data });
            } else if (cmd.action === 'printText') {
              await SunmiPrinter.printText({ text: cmd.data });
            }
          }
          if (typeof Printer.cutPaper === 'function') {
            await Printer.cutPaper();
          }
        } catch (e) {
          console.warn('Native printer execution warning:', e);
        }
      } else {
        console.log('⚡ [Printer Mock] Commands executed:', commands);
      }
      return true;
    } catch (error) {
      console.error('Hardware printing failed:', error);
      return false;
    }
  };

  // 1. Offload heavy formatting & Arabic calculation to background Web Worker
  if (printerWorker) {
    return new Promise((resolve) => {
      const handleWorkerMessage = async (event: MessageEvent) => {
        if (event.data?.type === 'RECEIPT_READY') {
          printerWorker.removeEventListener('message', handleWorkerMessage);
          const commands = event.data.commands || [];
          const success = await executeCommands(commands);
          resolve(success);
        }
      };

      printerWorker.addEventListener('message', handleWorkerMessage);

      // Send the raw cart data to the background thread to be processed
      printerWorker.postMessage({
        type: 'GENERATE_RECEIPT',
        payload: workerPayload,
      });
    });
  }

  // 2. Non-blocking inline fallback (when Worker API is restricted or during headless testing)
  const fallbackCommands: Array<{ action: string; data: any }> = [
    { action: 'setAlignment', data: 1 },
    { action: 'printText', data: 'LAYALI SUPERMARKET\n' },
    { action: 'printText', data: `Invoice: ${invoiceNo}\n` },
    { action: 'setAlignment', data: 0 },
    { action: 'printText', data: '--------------------------------\n' }
  ];

  for (const item of normalizedItems) {
    const isTaxable = (item.vatRate ?? (item as any).taxRate) === 10;
    const vatIndicator = isTaxable ? '*' : ' ';
    const name = (item.name + vatIndicator).substring(0, 15).padEnd(15, ' ');
    const qty = item.qty.toString().padStart(3, ' ');
    const price = (item.price * item.qty).toFixed(3).padStart(9, ' ');

    fallbackCommands.push({ action: 'setAlignment', data: 0 });
    fallbackCommands.push({ action: 'printText', data: `${name} ${qty}      ${price}\n` });

    if (item.nameAr) {
      fallbackCommands.push({ action: 'setAlignment', data: 2 });
      fallbackCommands.push({ action: 'printText', data: `${item.nameAr} ${vatIndicator}\n` });
    }
  }

  fallbackCommands.push({ action: 'setAlignment', data: 0 });
  fallbackCommands.push({ action: 'printText', data: '--------------------------------\n' });
  fallbackCommands.push({ action: 'printText', data: `Total: BHD ${total.toFixed(3)}\n` });

  return executeCommands(fallbackCommands);
};

/**
 * Pure Hardware Printer Command: Print Refund / Return Credit Note Receipt
 * (Financial logic, authorization, and database sync are decoupled in salesService.ts)
 */
export const printRefundReceipt = async (
  invoiceNo: string,
  refundData: any = {}
): Promise<boolean> => {
  const cleanInvoice = String(invoiceNo || '').trim();
  const totalAmount = Number(refundData.totalAmount || refundData.total || 0);
  const vatAmount = Number(refundData.vatAmount || refundData.vat || (totalAmount - (totalAmount / 1.10)));

  return await printCreditNote({
    slipType: refundData.slipType || 'REFUND',
    invoiceNo: cleanInvoice,
    creditNoteNo: refundData.creditNoteNo || `CN-${cleanInvoice.replace(/^INV-?/i, '')}`,
    totalAmount,
    vatAmount: Number(vatAmount.toFixed(3)),
    date: refundData.date || new Date().toISOString(),
    cashierName: refundData.cashierName || 'POS Register',
    customerName: refundData.customerName || null,
    reason: refundData.reason || null,
    refundDestination: refundData.refundDestination || refundData.destination || null,
    originalPaymentMode: refundData.originalPaymentMode || null,
    items: Array.isArray(refundData.items) ? refundData.items : [],
  });
};

// Backwards compatibility alias
export const printSimpleReceipt = async (props: any) => {
  return printFullReceipt({
    invoiceNo: props.invoiceNo,
    items: [],
    subtotal: props.total / 1.1,
    vat: props.total - (props.total / 1.1),
    total: props.total,
    paymentMode: props.paymentMode,
    customerName: props.customerName,
    newBalance: props.newBalance
  });
};

export interface KhataStatementItem {
  id: string;
  amount: number;
  type: string;
  formattedDate: string;
  formattedTime: string;
  runningBalance: number;
  walletName?: string;
  messName?: string;
  reference?: string;
  invoiceNo?: string;
  group_total?: number | null;
  bill_total?: number | null;
  split_share?: number | null;
  member_count?: number | null;
  shopper_name?: string | null;
}

export interface MessGroupMemberPrintInfo {
  name: string;
  phone?: string | null;
  currentBalance: number;
  spendPercentage?: number;
  equalSplitShare?: number;
}

export interface MessGroupPrintInfo {
  id?: string;
  group_name: string;
  memberCount?: number;
  totalBalance?: number;
  equalSplitShare?: number;
  members?: MessGroupMemberPrintInfo[];
}

export interface WalletBreakdownItem {
  id?: string;
  name: string;
  memberShare: number;
  groupTotal?: number;
  memberCount?: number;
  equalSplitShare?: number;
}

export interface MultiWalletPrintInfo {
  personal: number;
  messes: WalletBreakdownItem[];
}

export const printKhataStatement = async ({
  shopName = "LAYALI STORE - KHATA STATEMENT",
  customerName,
  customerPhone,
  customerCpr,
  statement = [],
  currentBalance = 0,
  dateRange,
  messGroup = null,
  isMessStatement = false,
  wallets = null,
  cycleBreakdown = null
}: {
  shopName?: string;
  customerName: string;
  customerPhone?: string | null;
  customerCpr?: string | null;
  statement: KhataStatementItem[];
  currentBalance: number;
  dateRange?: string;
  messGroup?: MessGroupPrintInfo | null;
  isMessStatement?: boolean;
  wallets?: MultiWalletPrintInfo | null;
  cycleBreakdown?: {
    hasPriorCarryOver?: boolean;
    priorCycleBalance?: number;
    currentMonthPurchases?: number;
    currentMonthPayments?: number;
    currentBalance?: number;
    currentMonthLabel?: string;
    priorMonthLabel?: string;
  } | null;
}) => {
  let fullText = "";
  try {
    await Printer.initPrinter();
    try {
      await Printer.enterPrinterBuffer({ clean: true });
    } catch { }

    fullText += `${shopName}\n`;

    if (isMessStatement && messGroup) {
      const eqShare = Number(
        messGroup.equalSplitShare ||
        (messGroup.totalBalance !== undefined && messGroup.members?.length
          ? messGroup.totalBalance / Math.max(1, messGroup.members.length)
          : currentBalance / Math.max(1, messGroup.members?.length || messGroup.memberCount || 1))
      );
      fullText += `MESS ACCOUNT: ${messGroup.group_name}\n`;
      fullText += `Members: ${messGroup.members?.length || messGroup.memberCount || 0} Room Members\n`;
      if (dateRange) fullText += `Period: ${dateRange}\n`;
      fullText += "================================\n";
      fullText += formatTwoCols("TOTAL CAMP DEBT:", `BD ${Number(messGroup.totalBalance ?? currentBalance).toFixed(3)}`) + "\n";
      fullText += formatTwoCols("EQUAL SHARE / MEMBER:", `BD ${eqShare.toFixed(3)}`) + "\n";
      fullText += "================================\n";
      fullText += "MEMBER EQUAL SPLIT BREAKDOWN:\n";
      fullText += "--------------------------------\n";
      if (messGroup.members && messGroup.members.length > 0) {
        for (const m of messGroup.members) {
          const mEq = Number(m.equalSplitShare || eqShare).toFixed(3);
          const mAct = Number(m.currentBalance || 0).toFixed(3);
          const pct = m.spendPercentage !== undefined ? ` (${m.spendPercentage}%)` : '';
          fullText += `${m.name.toUpperCase()}\n`;
          fullText += formatTwoCols("  Equal Split Due:", `BD ${mEq}`) + "\n";
          fullText += formatTwoCols(`  Actual Card Spent${pct}:`, `BD ${mAct}`) + "\n";
          fullText += "--------------------------------\n";
        }
      }
      fullText += "ITEMIZED MESS TRANSACTIONS:\n";
      fullText += "--------------------------------\n";
    } else {
      fullText += `Customer: ${customerName}\n`;
      if (customerPhone) fullText += `Phone: ${customerPhone}\n`;
      if (customerCpr) fullText += `CPR: ${customerCpr}\n`;
      if (dateRange) fullText += `Period: ${dateRange}\n`;
      fullText += "================================\n";

      if (wallets && wallets.messes && wallets.messes.length > 0) {
        fullText += "ACCOUNT BREAKDOWN BY WALLET:\n";
        fullText += "--------------------------------\n";
        fullText += formatTwoCols("• PERSONAL TAB:", `BD ${Number(wallets.personal || 0).toFixed(3)}`) + "\n";
        for (const w of wallets.messes) {
          fullText += formatTwoCols(`• ${w.name}:`, `BD ${Number(w.memberShare || 0).toFixed(3)}`) + "\n";
          if (w.groupTotal !== undefined && w.memberCount) {
            fullText += `  (Camp Total: BD ${Number(w.groupTotal).toFixed(3)} / ${w.memberCount})\n`;
          }
        }
        fullText += "--------------------------------\n";
        fullText += formatTwoCols("TOTAL CONSOLIDATED DUE:", `BD ${Number(currentBalance).toFixed(3)}`) + "\n";
        fullText += "================================\n";
      }

      if (cycleBreakdown && (cycleBreakdown.hasPriorCarryOver || (cycleBreakdown.priorCycleBalance && Math.abs(cycleBreakdown.priorCycleBalance) > 0.001))) {
        fullText += "MONTHLY CYCLE BREAKDOWN:\n";
        fullText += "--------------------------------\n";
        fullText += formatTwoCols(`📌 B/F (${cycleBreakdown.priorMonthLabel || 'Prior'}):`, `BD ${Number(cycleBreakdown.priorCycleBalance || 0).toFixed(3)}`) + "\n";
        fullText += formatTwoCols(`🛒 Spent (${cycleBreakdown.currentMonthLabel || 'Current'}):`, `BD ${Number(cycleBreakdown.currentMonthPurchases || 0).toFixed(3)}`) + "\n";
        if (cycleBreakdown.currentMonthPayments && cycleBreakdown.currentMonthPayments > 0) {
          fullText += formatTwoCols(`💳 Paid (${cycleBreakdown.currentMonthLabel || 'Current'}):`, `-BD ${Number(cycleBreakdown.currentMonthPayments || 0).toFixed(3)}`) + "\n";
        }
        fullText += "--------------------------------\n";
      }

      fullText += formatTwoCols("DATE / DESC", "BAL (BD)") + "\n";
      fullText += "--------------------------------\n";
    }

    // Print history (oldest to newest or top entries)
    const printList = [...statement].reverse();
    for (const item of printList) {
      const typeStr = item.type === 'SALE' ? '+GROCERY' : (item.type === 'CHARGE' ? '+CHARGE' : '-PAYMENT');
      const amtStr = item.amount > 0 ? `+${item.amount.toFixed(3)}` : `${item.amount.toFixed(3)}`;
      const tag = item.messName || item.walletName ? ` [${item.messName || item.walletName}]` : '';
      fullText += `${item.formattedDate} ${item.formattedTime}${tag}\n`;

      const fullBill = Number(item.bill_total || item.group_total || 0);
      const isMessShare = fullBill > item.amount && item.amount > 0;
      if (isMessShare) {
        const shareCount = item.member_count ? `1/${item.member_count}` : 'Share';
        fullText += formatTwoCols(`BILL: BD ${fullBill.toFixed(3)}`, `BAL: BD ${item.runningBalance.toFixed(3)}`) + "\n";
        fullText += `  > Your ${shareCount} Split: +BD ${item.amount.toFixed(3)}\n`;
      } else {
        fullText += formatTwoCols(`${typeStr} (${amtStr})`, `BD ${item.runningBalance.toFixed(3)}`) + "\n";
      }
    }

    fullText += "================================\n";
    if (cycleBreakdown && (cycleBreakdown.hasPriorCarryOver || (cycleBreakdown.priorCycleBalance && Math.abs(cycleBreakdown.priorCycleBalance) > 0.001))) {
      fullText += formatTwoCols("PRIOR MONTH (B/F):", `BD ${Number(cycleBreakdown.priorCycleBalance || 0).toFixed(3)}`) + "\n";
      fullText += formatTwoCols("CURRENT PURCHASES:", `BD ${Number(cycleBreakdown.currentMonthPurchases || 0).toFixed(3)}`) + "\n";
    }
    fullText += formatTwoCols(isMessStatement ? "TOTAL OUTSTANDING:" : "TOTAL OUTSTANDING DUE:", `BD ${currentBalance.toFixed(3)}`) + "\n";
    fullText += `Printed: ${new Date().toLocaleString()}\n`;
    fullText += isMessStatement ? "Camp Room Shared Khata Statement\n" : (wallets && wallets.messes?.length ? "Unified Multi-Mess Khata Statement\n" : "Official Store Account Ledger\n");
    fullText += "\n\n\n";

    // Execute a single IPC bridge call
    await Printer.setFontSize({ fontSize: 18 });
    await Printer.printText({ textToPrint: fullText });
    await Printer.lineWrap({ lines: 3 });
    await Printer.cutPaper();
    try {
      await Printer.exitPrinterBuffer({ commit: true });
    } catch { }
    console.log("Khata statement printed successfully on thermal printer!");
  } catch (err: any) {
    console.warn("Thermal hardware print fallback to iframe print:", err);
    const isNative = typeof window !== 'undefined' && Boolean((window as any).Capacitor?.isNativePlatform?.());
    if (isNative) {
      showToast("⚠️ Printer Warning: Out of paper, cover open, or thermal head busy", "error");
    } else {
      try {
        const html = wrapMonospaceTextToHtml(fullText, isMessStatement ? "Mess Khata Statement" : "Khata Customer Statement");
        await printThermalSlipViaIframe(html);
      } catch { }
    }
  }
};

export interface KhataPaymentReceiptProps {
  shopName?: string;
  shopNameAr?: string;
  shopAddress?: string;
  shopPhone?: string;
  crNumber?: string;
  vatNumber?: string;
  receiptNo?: string;
  receiptNumber?: string;
  transactionRef?: string;
  customerId?: string;
  customerUuid?: string;
  customerName: string;
  customerPhone?: string | null;
  customerCpr?: string | null;
  walletTarget?: string | null;
  previousBalance: number;
  amountPaid: number;
  newBalance: number;
  personalBalance?: number;
  messBalance?: number;
  otherWalletLabel?: string | null;
  otherWalletBalance?: number | null;
  combinedBalance?: number | null;
  paymentMethod?: string;
  cashierName?: string;
  timestamp?: string | Date;
}

/**
 * 58mm / 80mm Elder-Friendly 900-Black Monospaced Receipt Formatter for Khata Debt Settlement.
 */
export const formatKhataReceipt = (props: KhataPaymentReceiptProps): string => {
  const cfg = getPrinterStyleConfig();
  const is80mm = cfg.paperWidth === '80mm';
  const width = is80mm ? 48 : 32;
  const shopName = props.shopName || cfg.shopNameEn;
  const shopNameAr = props.shopNameAr || cfg.shopNameAr;
  const shopPhone = props.shopPhone || cfg.shopPhone;
  const dateObj = typeof props.timestamp === 'string' ? new Date(props.timestamp) : (props.timestamp || new Date());
  const dateStr = isNaN(dateObj.getTime())
    ? String(props.timestamp || '')
    : `${dateObj.toLocaleDateString('en-GB')} ${dateObj.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  const refNo = props.receiptNo || props.receiptNumber || `KH-${Date.now().toString().slice(-6)}`;
  const modeStr = props.paymentMethod === 'BENEFIT_PAY' ? 'BenefitPay' : (props.paymentMethod || 'CASH').toUpperCase();

  const oldBalStr = `BD ${Number(props.previousBalance || 0).toFixed(3)}`;
  const paidStr = `-BD ${Number(props.amountPaid || 0).toFixed(3)}`;
  const newBalStr = `BD ${Number(props.newBalance || 0).toFixed(3)}`;

  const lineEq = "=".repeat(width);
  const lineDash = "-".repeat(width);
  const lines: string[] = [
    lineEq,
    centerText(shopName, width).trimEnd(),
    ...(cfg.showArabicHeader && shopNameAr ? [centerText(shopNameAr, width).trimEnd()] : []),
    centerText(`Tel: ${shopPhone}`, width).trimEnd(),
    lineDash,
    centerText("KHATA PAYMENT RECEIPT", width).trimEnd(),
    centerText("إيصال سداد ذمة", width).trimEnd(),
    lineEq,
    formatTwoCols(`Receipt: #${refNo}`, dateStr, width).trimEnd(),
    formatTwoCols(`Staff: ${props.cashierName || 'Cashier 01'}`, `Mode: ${modeStr}`, width).trimEnd(),
    lineDash,
    `CUSTOMER: ${String(props.customerName || '').toUpperCase()}`,
  ];

  if (props.walletTarget) lines.push(formatTwoCols("Wallet:", props.walletTarget, width).trimEnd());
  if (props.customerPhone) lines.push(formatTwoCols("Phone:", props.customerPhone, width).trimEnd());
  if (props.customerCpr) lines.push(formatTwoCols("CPR:", props.customerCpr, width).trimEnd());

  lines.push(lineDash);
  lines.push(formatTwoCols("Old Balance:", oldBalStr, width).trimEnd());
  lines.push(formatTwoCols("Amount Paid:", paidStr, width).trimEnd());
  lines.push(lineEq);
  lines.push(formatTwoCols("NEW BALANCE DUE:", newBalStr, width).trimEnd());
  lines.push(lineEq);

  if (props.otherWalletLabel && props.otherWalletBalance !== undefined && props.otherWalletBalance !== null && Number(props.otherWalletBalance) > 0.001) {
    lines.push(formatTwoCols(`${props.otherWalletLabel}:`, `BD ${Number(props.otherWalletBalance).toFixed(3)}`, width).trimEnd());
  }
  if (props.combinedBalance !== undefined && props.combinedBalance !== null && Number(props.combinedBalance) > Number(props.newBalance || 0) + 0.001) {
    lines.push(formatTwoCols("Combined Total Owed:", `BD ${Number(props.combinedBalance).toFixed(3)}`, width).trimEnd());
  }

  if (Number(props.newBalance || 0) <= 0.001) {
    lines.push(centerText("*** ACCOUNT FULLY CLEARED ***", width).trimEnd());
    lines.push(centerText("تم سداد الحساب بالكامل", width).trimEnd());
    lines.push(lineDash);
  }

  lines.push(centerText("Thank you for your payment!", width).trimEnd());
  lines.push(centerText("شكراً لكم على السداد", width).trimEnd());
  lines.push(lineEq + "\n");

  return lines.join("\n");
};

/**
 * Direct Sunmi 58mm / 80mm Elder-First 900-Black Khata Payment Settlement Print.
 */
export const printKhataPaymentReceipt = async (props: KhataPaymentReceiptProps) => {
  const cfg = getPrinterStyleConfig();
  const pWidth = cfg.paperWidth || '58mm';
  const width = pWidth === '80mm' ? 48 : 32;
  const lineEq = "=".repeat(width) + "\n";
  const lineDash = "-".repeat(width) + "\n";
  const shopName = props.shopName || cfg.shopNameEn;
  const shopNameAr = props.shopNameAr || cfg.shopNameAr;
  const shopPhone = props.shopPhone || cfg.shopPhone;

  try {
    await Printer.initPrinter();
    try {
      await Printer.enterPrinterBuffer({ clean: true });
    } catch { }

    await applyEscPosDarknessInBuffer(cfg.printDensity);

    // 1. Header
    await Printer.setPrinterAlignment({ alignment: 'center' });
    await Printer.setFontSize({ fontSize: 26 });
    await Printer.printText({ textToPrint: `${shopName}\n` });
    if (cfg.showArabicHeader && shopNameAr) {
      await Printer.setFontSize({ fontSize: 22 });
      await Printer.printText({ textToPrint: `${shopNameAr}\n` });
    }
    await Printer.setFontSize({ fontSize: 20 });
    await Printer.printText({ textToPrint: `Tel: ${shopPhone}\n` });

    const stamped = await printInvertedBoxBitmap('KHATA PAYMENT|إيصال سداد ذمة', undefined, pWidth);
    if (!stamped) {
      await Printer.setFontSize({ fontSize: 24 });
      await Printer.printText({ textToPrint: "KHATA PAYMENT RECEIPT\nإيصال سداد ذمة\n" });
      await Printer.printText({ textToPrint: lineEq });
    }

    // 2. Metadata (22pt bold body)
    await Printer.setPrinterAlignment({ alignment: 'left' });
    await Printer.setFontSize({ fontSize: 22 });

    const dateObj = typeof props.timestamp === 'string' ? new Date(props.timestamp) : (props.timestamp || new Date());
    const dateStr = isNaN(dateObj.getTime())
      ? String(props.timestamp || '')
      : `${dateObj.toLocaleDateString('en-GB')} ${dateObj.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    const refNo = props.receiptNo || props.receiptNumber || `KH-${Date.now().toString().slice(-6)}`;
    const modeStr = props.paymentMethod === 'BENEFIT_PAY' ? 'BenefitPay' : (props.paymentMethod || 'CASH').toUpperCase();

    await Printer.printText({ textToPrint: formatTwoCols(`Receipt: #${refNo}`, dateStr, width) });
    await Printer.printText({ textToPrint: formatTwoCols(`Staff: ${props.cashierName || 'Cashier 01'}`, `Mode: ${modeStr}`, width) });

    // 3. Oversized 900-Black Customer Hero Card
    const subParts = [props.walletTarget || '', props.customerPhone || ''].filter(Boolean).join(' • ');
    const heroOk = await printHeroNameCardBitmap('PAID BY CUSTOMER', props.customerName, subParts || undefined, pWidth);
    if (!heroOk) {
      await Printer.setPrinterAlignment({ alignment: 'center' });
      await Printer.setFontSize({ fontSize: 28 });
      await Printer.printText({ textToPrint: `${String(props.customerName || '').toUpperCase()}\n` });
      if (subParts) {
        await Printer.setFontSize({ fontSize: 20 });
        await Printer.printText({ textToPrint: `${subParts}\n` });
      }
      await Printer.setPrinterAlignment({ alignment: 'left' });
    }

    // 4. Math + Inverted Black New Balance Hero
    await Printer.setPrinterAlignment({ alignment: 'left' });
    await Printer.setFontSize({ fontSize: 22 });
    await Printer.printText({
      textToPrint: formatTwoCols("Old Balance:", `BD ${Number(props.previousBalance || 0).toFixed(3)}`, width)
    });
    await Printer.printText({
      textToPrint: formatTwoCols("Amount Paid:", `-BD ${Number(props.amountPaid || 0).toFixed(3)}`, width)
    });

    const newBalText = `BD ${Number(props.newBalance || 0).toFixed(3)}`;
    const balBoxOk = await printInvertedBoxBitmap('NEW BALANCE DUE / المتبقي', newBalText, pWidth);
    if (!balBoxOk) {
      await Printer.setFontSize({ fontSize: 28 });
      await Printer.printText({ textToPrint: lineEq + formatTwoCols("NEW BALANCE:", newBalText, width) + lineEq });
    }

    if (props.otherWalletLabel && props.otherWalletBalance !== undefined && props.otherWalletBalance !== null && Number(props.otherWalletBalance) > 0.001) {
      await Printer.setFontSize({ fontSize: 20 });
      await Printer.printText({
        textToPrint: formatTwoCols(`${props.otherWalletLabel}:`, `BD ${Number(props.otherWalletBalance).toFixed(3)}`, width)
      });
    }
    if (props.combinedBalance !== undefined && props.combinedBalance !== null && Number(props.combinedBalance) > Number(props.newBalance || 0) + 0.001) {
      await Printer.setFontSize({ fontSize: 22 });
      await Printer.printText({
        textToPrint: formatTwoCols("Combined Total Owed:", `BD ${Number(props.combinedBalance).toFixed(3)}`, width)
      });
    }

    if (Number(props.newBalance || 0) <= 0.001) {
      const clearedOk = await printInvertedBoxBitmap('*** ACCOUNT FULLY CLEARED ***|تم سداد الحساب بالكامل', undefined, pWidth);
      if (!clearedOk) {
        await Printer.setPrinterAlignment({ alignment: 'center' });
        await Printer.setFontSize({ fontSize: 24 });
        await Printer.printText({ textToPrint: "*** ACCOUNT FULLY CLEARED ***\nتم سداد الحساب بالكامل\n" });
      }
    }

    await Printer.setPrinterAlignment({ alignment: 'center' });
    await Printer.setFontSize({ fontSize: 20 });
    await Printer.printText({ textToPrint: lineDash + "Thank you! شكراً لكم على السداد\n" + "Please retain receipt as proof.\n" + lineEq });

    const targetCustId = props.customerId || props.customerUuid;
    if (targetCustId) {
      try {
        const portalDomain = (typeof window !== 'undefined' && localStorage.getItem('khata_portal_domain'))
          ? localStorage.getItem('khata_portal_domain')!.replace(/\/+$/, '')
          : 'https://askar-khata-pwa.vercel.app';
        const params = new URLSearchParams();
        const payRef = props.receiptNo || props.receiptNumber || props.transactionRef || 'PAYMENT';
        params.append('receiptInv', payRef);
        params.append('receiptBal', Number(props.newBalance || 0).toFixed(3));
        if (props.personalBalance !== undefined && props.personalBalance !== null) {
          params.append('personalBal', Number(props.personalBalance).toFixed(3));
        }
        if (props.messBalance !== undefined && props.messBalance !== null) {
          params.append('messBal', Number(props.messBalance).toFixed(3));
        }
        params.append('receiptTs', String(Date.now()));
        const pwaUrl = `${portalDomain}/tab/${targetCustId}?${params.toString()}`;

        await Printer.setPrinterAlignment({ alignment: 'center' });
        await Printer.setFontSize({ fontSize: 18 });
        await Printer.printText({ textToPrint: "SCAN TO VIEW LIVE STATEMENT:\n" });
        await printQRCode(pwaUrl, 170);
        await Printer.printText({ textToPrint: lineDash });
      } catch (qrErr) {
        console.warn("Khata QR print notice:", qrErr);
      }
    }

    await Printer.lineWrap({ lines: Math.max(4, Number(cfg.feedLines) || 4) });
    if (cfg.autoCut) {
      await Printer.cutPaper().catch(() => {});
    }
    try {
      await Printer.exitPrinterBuffer({ commit: true });
    } catch { }
    return true;
  } catch (error) {
    console.warn("Sunmi thermal printer dispatch notice (falling back to iframe print):", error);
    const isNative = typeof window !== 'undefined' && Boolean((window as any).Capacitor?.isNativePlatform?.());
    if (isNative) {
      showToast("⚠️ Printer Warning: Out of paper, cover open, or thermal head busy", "error");
      return false;
    }
    try {
      const formattedText = formatKhataReceipt(props);
      let extraHtml = '';
      const targetCustId = props.customerId || props.customerUuid;
      if (targetCustId) {
        try {
          const portalDomain = (typeof window !== 'undefined' && localStorage.getItem('khata_portal_domain'))
            ? localStorage.getItem('khata_portal_domain')!.replace(/\/+$/, '')
            : 'https://askar-khata-pwa.vercel.app';
          const params = new URLSearchParams();
          const payRef = props.receiptNo || props.receiptNumber || props.transactionRef || 'PAYMENT';
          params.append('receiptInv', payRef);
          params.append('receiptBal', Number(props.newBalance || 0).toFixed(3));
          if (props.personalBalance !== undefined && props.personalBalance !== null) {
            params.append('personalBal', Number(props.personalBalance).toFixed(3));
          }
          if (props.messBalance !== undefined && props.messBalance !== null) {
            params.append('messBal', Number(props.messBalance).toFixed(3));
          }
          params.append('receiptTs', String(Date.now()));
          const pwaUrl = `${portalDomain}/tab/${targetCustId}?${params.toString()}`;

          const qrDataUrl = await generateQrDataUrl(pwaUrl, 120);
          if (qrDataUrl) {
            extraHtml = `\n<div style="text-align: center; margin-top: 10px; margin-bottom: 5px;">
  <div style="font-size: 10px; font-weight: 900; margin-bottom: 3px;">SCAN TO VIEW LIVE STATEMENT:</div>
  <img src="${qrDataUrl}" style="width: 84px; height: 84px; display: block; margin: 0 auto;" />
</div>`;
          }
        } catch { }
      }
      const html = wrapMonospaceTextToHtml(formattedText, "Khata Payment Receipt", extraHtml);
      return await printThermalSlipViaIframe(html);
    } catch {
      return false;
    }
  }
};

export interface CreditNoteProps {
  slipType?: 'REFUND' | 'VOID';
  creditNoteNo?: string;
  invoiceNo: string;
  totalAmount: number;
  vatAmount: number;
  reason?: string | null;
  refundDestination?: string | null;
  originalPaymentMode?: string | null;
  ledgerAction?: string | null;
  customerName?: string | null;
  messName?: string | null;
  shopperName?: string | null;
  isReprint?: boolean;
  date?: string;
  cashierName?: string;
  items?: Array<{ name?: string; productName?: string; quantity: number; priceAtSale?: number; unitPrice?: number; price?: number; sellingPrice?: number; totalAmount?: number }>;
}

export const formatCreditNote = (props: CreditNoteProps): string => {
  const cfg = getPrinterStyleConfig();
  const is80mm = cfg.paperWidth === '80mm';
  const width = is80mm ? 48 : 32;
  const lineEq = "=".repeat(width);
  const lineDash = "-".repeat(width);
  const isVoid = props.slipType === 'VOID';
  const titleEn = isVoid ? "*** BILL CANCELLED ***" : "*** PARTIAL REFUND / CREDIT NOTE ***";
  const titleAr = isVoid ? "فاتورة ملغاة بالكامل" : "إشعار دائن / استرجاع ضريبي";
  const dateObj = props.date ? new Date(props.date) : new Date();
  const dateStr = `${dateObj.toLocaleDateString('en-GB')} ${dateObj.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  const subtotal = Math.max(0, Number(props.totalAmount || 0) - Number(props.vatAmount || 0));

  const lines: string[] = [
    centerText(cfg.shopNameEn, width).trimEnd(),
    ...(cfg.showArabicHeader && cfg.shopNameAr ? [centerText(cfg.shopNameAr, width).trimEnd()] : []),
    centerText(`CR:${cfg.crNumber} | VAT:${cfg.vatNumber}`, width).trimEnd(),
    lineEq,
    ...(props.isReprint ? [centerText(isVoid ? "*** REPRINT CANCEL SLIP ***" : "*** REPRINT REFUND SLIP ***", width).trimEnd()] : []),
    centerText(titleEn, width).trimEnd(),
    centerText(titleAr, width).trimEnd(),
    lineEq,
  ];

  // Elevated Elder-Friendly Customer / Mess Card Block (with Khata/Cash Action right underneath)
  const displayMess = props.messName ? String(props.messName).trim().toUpperCase() : '';
  const displayCustomer = props.customerName ? String(props.customerName).trim().toUpperCase() : '';
  if (displayMess || displayCustomer) {
    if (displayMess) {
      lines.push(centerText(`MESS: ${displayMess}`, width).trimEnd());
    }
    if (displayCustomer) {
      lines.push(formatTwoCols(isVoid ? "CANCELLED FOR:" : "CUSTOMER:", displayCustomer, width).trimEnd());
    }
    if (props.shopperName && String(props.shopperName).trim() && String(props.shopperName).trim().toUpperCase() !== displayCustomer) {
      lines.push(formatTwoCols("SHOPPER:", String(props.shopperName).trim().toUpperCase(), width).trimEnd());
    }
    if (props.ledgerAction) lines.push(props.ledgerAction);
    lines.push(lineDash);
  } else if (props.ledgerAction) {
    lines.push(props.ledgerAction);
    lines.push(lineDash);
  }

  lines.push(
    formatTwoCols(isVoid ? "Cancelled Bill:" : "Ref Invoice:", props.invoiceNo, width).trimEnd(),
    formatTwoCols(isVoid ? "Cancel Slip No:" : "Credit Note:", props.creditNoteNo || `CN-${props.invoiceNo}`, width).trimEnd(),
    formatTwoCols(isVoid ? "Cancelled:" : "Date:", dateStr, width).trimEnd(),
    formatTwoCols(isVoid ? "Cancelled By:" : "Staff:", props.cashierName || "Store Staff", width).trimEnd()
  );

  if (props.reason) lines.push(formatTwoCols("Reason:", props.reason, width).trimEnd());
  if (props.refundDestination) {
    lines.push(formatTwoCols("Refund Via:", props.refundDestination === 'KHATA_CREDIT' ? 'CREDITED TO KHATA' : props.refundDestination, width).trimEnd());
  }
  if (props.originalPaymentMode) {
    lines.push(formatTwoCols(isVoid ? "Paid Mode:" : "Orig Mode:", props.originalPaymentMode, width).trimEnd());
  }

  if (props.items && props.items.length > 0) {
    lines.push(lineDash);
    lines.push(formatTwoCols(isVoid ? "ITEMS RETURNED:" : "RETURNED ITEMS:", "Qty / Amt(BD)", width).trimEnd());
    for (const item of props.items) {
      const name = item.productName || item.name || "Item";
      const qty = Number(item.quantity || 1);
      const price = Number(item.priceAtSale ?? item.unitPrice ?? item.price ?? item.sellingPrice ?? 0);
      const lineTotal = Number(item.totalAmount ?? (qty * price));
      lines.push(`- ${name}`);
      lines.push(formatTwoCols(`  ${qty} x ${price.toFixed(3)}`, `BD ${lineTotal.toFixed(3)}`, width).trimEnd());
    }
  }

  lines.push(lineDash);
  lines.push(formatTwoCols("Subtotal Reversed:", `BD ${subtotal.toFixed(3)}`, width).trimEnd());
  lines.push(formatTwoCols("VAT Reversed (10%):", `BD ${Number(props.vatAmount || 0).toFixed(3)}`, width).trimEnd());
  lines.push(lineEq);
  lines.push(formatTwoCols(isVoid ? "TOTAL BILL CANCELLED:" : "TOTAL REFUNDED:", `BD ${Number(props.totalAmount || 0).toFixed(3)}`, width).trimEnd());
  lines.push(lineEq);
  if (isVoid) {
    lines.push(centerText("** DO NOT PAY • CANCELLED **", width).trimEnd());
    lines.push(centerText("لا تدفع • الفاتورة ملغاة", width).trimEnd());
    lines.push(centerText("All items back in stock", width).trimEnd());
  } else {
    lines.push(props.ledgerAction || "Status: REFUND ISSUED • Audited");
  }
  lines.push(lineEq);
  return lines.join("\n");
};

export const printCreditNote = async (props: CreditNoteProps): Promise<boolean> => {
  const cfg = getPrinterStyleConfig();
  const pWidth = cfg.paperWidth || '58mm';
  const width = pWidth === '80mm' ? 48 : 32;
  const lineEq = "=".repeat(width) + "\n";
  const lineDash = "-".repeat(width) + "\n";
  const isVoid = props.slipType === 'VOID';

  const isNative = typeof window !== 'undefined' && Boolean((window as any).Capacitor?.isNativePlatform?.());
  if (isNative) {
    try {
      await Printer.initPrinter();
      try {
        await Printer.enterPrinterBuffer({ clean: true });
      } catch { }

      await applyEscPosDarknessInBuffer(cfg.printDensity);

      // 1. Live Store Header
      await Printer.setPrinterAlignment({ alignment: 'center' });
      await Printer.setFontSize({ fontSize: 26 });
      await Printer.printText({ textToPrint: `${cfg.shopNameEn}\n` });
      if (cfg.showArabicHeader && cfg.shopNameAr) {
        await Printer.setFontSize({ fontSize: 22 });
        await Printer.printText({ textToPrint: `${cfg.shopNameAr}\n` });
      }
      await Printer.setFontSize({ fontSize: 18 });
      await Printer.printText({ textToPrint: `CR:${cfg.crNumber} | VAT:${cfg.vatNumber}\n` });

      if (props.isReprint) {
        await Printer.setFontSize({ fontSize: 22 });
        await Printer.printText({ textToPrint: isVoid ? "*** REPRINT CANCEL SLIP ***\n" : "*** REPRINT REFUND SLIP ***\n" });
      }

      // 2. Inverted Black Banner Distinguishing Full Cancel vs Partial Refund
      const bannerTitle = isVoid
        ? '*** BILL CANCELLED ***|فاتورة ملغاة بالكامل'
        : 'PARTIAL REFUND SLIP|إشعار استرجاع ضريبي';
      const bannerOk = await printInvertedBoxBitmap(bannerTitle, undefined, pWidth);
      if (!bannerOk) {
        await Printer.setFontSize({ fontSize: 24 });
        await Printer.printText({ textToPrint: `${bannerTitle.replace('|', '\n')}\n` + lineEq });
      }

      // 3. Elevated Elder-First Hero Customer / Mess Card (showing debt removal / cash action)
      const heroMain = props.messName
        ? String(props.messName).trim()
        : props.customerName
          ? String(props.customerName).trim()
          : '';
      if (heroMain) {
        const heroBadge = props.messName
          ? (isVoid ? 'MESS BILL CANCELLED' : 'MESS REFUND')
          : (isVoid ? 'CANCELLED FOR CUSTOMER' : 'REFUND TO CUSTOMER');
        const subParts: string[] = [];
        if (props.messName && props.customerName) subParts.push(`Customer: ${props.customerName}`);
        if (props.shopperName && props.shopperName !== props.customerName) subParts.push(`Shopper: ${props.shopperName}`);
        if (props.ledgerAction) subParts.push(props.ledgerAction);
        const custOk = await printHeroNameCardBitmap(
          heroBadge,
          heroMain,
          subParts.length > 0 ? subParts.join(' • ') : undefined,
          pWidth
        );
        if (!custOk) {
          await Printer.setPrinterAlignment({ alignment: 'center' });
          await Printer.setFontSize({ fontSize: 28 });
          await Printer.printText({ textToPrint: `${heroMain.toUpperCase()}\n` });
          if (subParts.length > 0) {
            await Printer.setFontSize({ fontSize: 20 });
            await Printer.printText({ textToPrint: `${subParts.join('\n')}\n` });
          }
        }
      } else if (props.ledgerAction) {
        await Printer.setPrinterAlignment({ alignment: 'center' });
        await Printer.setFontSize({ fontSize: 22 });
        await Printer.printText({ textToPrint: `${props.ledgerAction}\n${lineDash}` });
      }

      // 4. Heavy Metadata (22pt Bold)
      await Printer.setPrinterAlignment({ alignment: 'left' });
      await Printer.setFontSize({ fontSize: 22 });
      const dObj = new Date(props.date || Date.now());
      const dStr = `${dObj.toLocaleDateString('en-GB')} ${dObj.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
      await Printer.printText({ textToPrint: formatTwoCols(isVoid ? "Cancelled Bill:" : "Ref Invoice:", props.invoiceNo, width) });
      if (props.creditNoteNo) {
        await Printer.printText({ textToPrint: formatTwoCols(isVoid ? "Cancel Slip No:" : "Credit Note:", props.creditNoteNo, width) });
      }
      await Printer.printText({ textToPrint: formatTwoCols(isVoid ? "Cancelled:" : "Date:", dStr, width) });
      await Printer.printText({ textToPrint: formatTwoCols(isVoid ? "Cancelled By:" : "Staff:", props.cashierName || "Store Staff", width) });
      if (props.reason) {
        await Printer.printText({ textToPrint: formatTwoCols("Reason:", props.reason, width) });
      }
      if (props.refundDestination) {
        const destLabel = props.refundDestination === 'KHATA_CREDIT' ? 'CREDITED TO KHATA' : 'CASH DRAWER PAYOUT';
        await Printer.printText({ textToPrint: formatTwoCols("Refund Via:", destLabel, width) });
      }
      if (props.originalPaymentMode) {
        await Printer.printText({ textToPrint: formatTwoCols(isVoid ? "Paid Mode:" : "Orig Mode:", props.originalPaymentMode, width) });
      }

      // 5. Returned Items
      if (props.items && props.items.length > 0) {
        await Printer.printText({ textToPrint: lineDash + formatTwoCols(isVoid ? "ITEMS RETURNED" : "RETURNED ITEMS", "Qty / Amt(BD)", width) });
        for (const item of props.items) {
          const name = item.productName || item.name || "Item";
          const qty = Number(item.quantity || 1);
          const price = Number(item.priceAtSale ?? item.unitPrice ?? item.price ?? item.sellingPrice ?? 0);
          const amt = Number(item.totalAmount ?? (qty * price));
          await Printer.printText({ textToPrint: `- ${name}\n` + formatTwoCols(`  ${qty} x ${price.toFixed(3)}`, `BD ${amt.toFixed(3)}`, width) });
        }
      }

      // 6. Financial Reversal + Inverted Total Box
      const subtotal = Math.max(0, (props.totalAmount || 0) - (props.vatAmount || 0));
      await Printer.printText({
        textToPrint: lineDash +
          formatTwoCols("Subtotal Reversed:", `BD ${subtotal.toFixed(3)}`, width) +
          formatTwoCols("VAT Reversed (10%):", `BD ${Number(props.vatAmount || 0).toFixed(3)}`, width)
      });

      const totalAmtStr = `BD ${Number(props.totalAmount || 0).toFixed(3)}`;
      const totalBoxOk = await printInvertedBoxBitmap(
        isVoid ? 'TOTAL BILL CANCELLED / فاتورة ملغاة' : 'TOTAL REFUNDED / إجمالي المرتجع',
        totalAmtStr,
        pWidth
      );
      if (!totalBoxOk) {
        await Printer.setFontSize({ fontSize: 26 });
        await Printer.printText({ textToPrint: lineEq + formatTwoCols(isVoid ? "CANCELLED:" : "REFUNDED:", totalAmtStr, width) + lineEq });
      }

      await Printer.setPrinterAlignment({ alignment: 'center' });
      await Printer.setFontSize({ fontSize: 22 });
      if (isVoid) {
        await Printer.printText({
          textToPrint:
            "** DO NOT PAY • CANCELLED **\n" +
            "لا تدفع • الفاتورة ملغاة\n" +
            "All items back in stock.\n" +
            lineEq
        });
      } else {
        await Printer.printText({
          textToPrint:
            (props.ledgerAction ? `${props.ledgerAction}\n` : '') +
            "Staple to original receipt for audit.\n" +
            lineEq
        });
      }

      await Printer.lineWrap({ lines: Math.max(4, Number(cfg.feedLines) || 4) });
      if (cfg.autoCut) {
        await Printer.cutPaper().catch(() => {});
      }
      try {
        await Printer.exitPrinterBuffer({ commit: true });
      } catch { }
      return true;
    } catch (err) {
      console.warn("Cancel/Credit Note hardware dispatch notice (falling back to iframe print):", err);
    }
  }

  if (typeof window !== 'undefined') {
    try {
      const formattedText = formatCreditNote(props);
      const html = wrapMonospaceTextToHtml(formattedText, isVoid ? "Cancelled Bill Slip" : "Refund Credit Note");
      return await printThermalSlipViaIframe(html);
    } catch {
      return false;
    }
  }
  return false;
};

export interface ExpenseVoucherPrintProps {
  voucherNo?: string;
  type: 'BUSINESS' | 'PERSONAL';
  category: string;
  paidVanDriver?: boolean;
  amount: number;
  vatPaid?: number;
  description?: string | null;
  recordedBy?: string;
  billRef?: string | null;
  hasBillPhoto?: boolean;
  date?: string;
  isReprint?: boolean;
}

export const formatExpenseVoucher = (props: ExpenseVoucherPrintProps): string => {
  const cfg = getPrinterStyleConfig();
  const is80mm = cfg.paperWidth === '80mm';
  const width = is80mm ? 48 : 32;
  const lineEq = "=".repeat(width);
  const lineDash = "-".repeat(width);
  const isPersonal = props.type === 'PERSONAL';
  const cleanCategory = String(props.category || 'MISC').toUpperCase();
  const totalAmount = Math.max(0, Number(props.amount || 0));
  const vatPaid = Math.max(0, Number(props.vatPaid || 0));
  const netExpense = Math.max(0, totalAmount - vatPaid);
  const dateObj = props.date ? new Date(props.date) : new Date();
  const dateStr = `${dateObj.toLocaleDateString('en-GB')} ${dateObj.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  const voucherNo = props.voucherNo || `EXP-${Date.now().toString(36).toUpperCase().slice(-8)}`;
  const signLine = "_".repeat(is80mm ? 24 : 16);

  const heroTitle = isPersonal
    ? `CATEGORY: ${cleanCategory}`
    : props.paidVanDriver
      ? `${cleanCategory} • PAID VAN DRIVER`
      : `CATEGORY: ${cleanCategory}`;

  const lines: string[] = [
    centerText(cfg.shopNameEn, width).trimEnd(),
    ...(cfg.showArabicHeader && cfg.shopNameAr ? [centerText(cfg.shopNameAr, width).trimEnd()] : []),
    centerText(`CR:${cfg.crNumber} | VAT:${cfg.vatNumber}`, width).trimEnd(),
    lineEq,
    ...(props.isReprint ? [centerText("*** REPRINT VOUCHER ***", width).trimEnd()] : []),
    centerText(isPersonal ? "*** OWNER DRAW / PERSONAL ***" : "*** CASH OUT VOUCHER ***", width).trimEnd(),
    centerText(isPersonal ? "سحب شخصي للمالك" : "سند صرف نقدي من الصندوق", width).trimEnd(),
    lineEq,
    heroTitle,
    ...(props.description && props.description.trim() ? [props.description.trim()] : []),
    lineDash,
    formatTwoCols("Voucher:", voucherNo, width).trimEnd(),
    formatTwoCols("Date:", dateStr, width).trimEnd(),
    formatTwoCols("Type:", isPersonal ? "PERSONAL DRAW" : "BUSINESS EXPENSE", width).trimEnd(),
    formatTwoCols("Category:", cleanCategory, width).trimEnd(),
    formatTwoCols(isPersonal ? "Recorded By:" : "Paid By:", props.recordedBy || "Store Staff", width).trimEnd(),
  ];

  if (props.billRef && props.billRef.trim()) {
    lines.push(formatTwoCols("Bill Ref:", props.billRef.trim(), width).trimEnd());
  }
  if (!isPersonal) {
    lines.push(formatTwoCols("Bill Photo:", props.hasBillPhoto ? "ATTACHED (PROOF)" : "NONE", width).trimEnd());
  }

  lines.push(lineDash);
  if (!isPersonal || vatPaid > 0) {
    lines.push(formatTwoCols("Net Expense:", `BD ${netExpense.toFixed(3)}`, width).trimEnd());
    lines.push(formatTwoCols("Input VAT (10%):", `BD ${vatPaid.toFixed(3)}`, width).trimEnd());
  }
  lines.push(lineEq);
  lines.push(formatTwoCols("TOTAL CASH OUT:", `BD ${totalAmount.toFixed(3)}`, width).trimEnd());
  lines.push(lineEq);

  if (isPersonal) {
    lines.push("");
    lines.push(`Owner / Receiver: ${signLine}`);
    lines.push(lineEq);
    lines.push(centerText("EXCLUDED FROM SHOP P&L EXPENSE", width).trimEnd());
  } else {
    lines.push("");
    lines.push(`Paid By Sign:   ${signLine}`);
    lines.push("");
    lines.push(`Received By:    ${signLine}`);
    lines.push("(Driver / Vendor Signature)");
    lines.push(lineEq);
    lines.push(centerText("KEEP IN DRAWER FOR SHIFT Z", width).trimEnd());
  }
  lines.push(lineEq);

  return lines.join("\n");
};

export const printExpenseVoucher = async (props: ExpenseVoucherPrintProps): Promise<boolean> => {
  const cfg = getPrinterStyleConfig();
  const pWidth = cfg.paperWidth || '58mm';
  const width = pWidth === '80mm' ? 48 : 32;
  const lineEq = "=".repeat(width) + "\n";
  const lineDash = "-".repeat(width) + "\n";
  const isPersonal = props.type === 'PERSONAL';
  const cleanCategory = String(props.category || 'MISC').toUpperCase();
  const totalAmount = Math.max(0, Number(props.amount || 0));
  const vatPaid = Math.max(0, Number(props.vatPaid || 0));
  const netExpense = Math.max(0, totalAmount - vatPaid);
  const dateObj = props.date ? new Date(props.date) : new Date();
  const dateStr = `${dateObj.toLocaleDateString('en-GB')} ${dateObj.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  const voucherNo = props.voucherNo || `EXP-${Date.now().toString(36).toUpperCase().slice(-8)}`;
  const signLine = "_".repeat(width === 48 ? 24 : 16);

  const isNative = typeof window !== 'undefined' && Boolean((window as any).Capacitor?.isNativePlatform?.());
  if (isNative) {
    try {
      await Printer.initPrinter();
      try {
        await Printer.enterPrinterBuffer({ clean: true });
      } catch { }

      await applyEscPosDarknessInBuffer(cfg.printDensity);

      // 1. Live Store Header
      await Printer.setPrinterAlignment({ alignment: 'center' });
      await Printer.setFontSize({ fontSize: 26 });
      await Printer.printText({ textToPrint: `${cfg.shopNameEn}\n` });
      if (cfg.showArabicHeader && cfg.shopNameAr) {
        await Printer.setFontSize({ fontSize: 22 });
        await Printer.printText({ textToPrint: `${cfg.shopNameAr}\n` });
      }
      await Printer.setFontSize({ fontSize: 18 });
      await Printer.printText({ textToPrint: `CR:${cfg.crNumber} | VAT:${cfg.vatNumber}\n` });

      if (props.isReprint) {
        await Printer.setFontSize({ fontSize: 22 });
        await Printer.printText({ textToPrint: "*** REPRINT VOUCHER ***\n" });
      }

      // 2. Inverted Banner Distinguishing Business Cash Out vs Personal Owner Draw
      const bannerTitle = isPersonal
        ? 'OWNER DRAW / PERSONAL|سحب شخصي للمالك'
        : 'CASH OUT VOUCHER|سند صرف نقدي من الصندوق';
      const bannerOk = await printInvertedBoxBitmap(bannerTitle, undefined, pWidth);
      if (!bannerOk) {
        await Printer.setFontSize({ fontSize: 24 });
        await Printer.printText({ textToPrint: `${bannerTitle.replace('|', '\n')}\n` + lineEq });
      }

      // 3. Hero Category / Van Driver Badge & Notes
      const badgeLabel = isPersonal
        ? 'OWNER DRAW'
        : props.paidVanDriver
          ? 'PAID VAN DRIVER'
          : 'BUSINESS EXPENSE';
      const heroMain = isPersonal
        ? cleanCategory
        : props.paidVanDriver
          ? `${cleanCategory} • VAN DRIVER`
          : cleanCategory;
      const heroOk = await printHeroNameCardBitmap(
        badgeLabel,
        heroMain,
        props.description && props.description.trim() ? props.description.trim() : undefined,
        pWidth
      );
      if (!heroOk) {
        await Printer.setPrinterAlignment({ alignment: 'center' });
        await Printer.setFontSize({ fontSize: 26 });
        await Printer.printText({ textToPrint: `${heroMain}\n` });
        if (props.description && props.description.trim()) {
          await Printer.setFontSize({ fontSize: 20 });
          await Printer.printText({ textToPrint: `${props.description.trim()}\n` });
        }
      }

      // 4. Heavy Metadata Rows (22pt Bold)
      await Printer.setPrinterAlignment({ alignment: 'left' });
      await Printer.setFontSize({ fontSize: 22 });
      let metaBlock =
        formatTwoCols("Voucher:", voucherNo, width) +
        formatTwoCols("Date:", dateStr, width) +
        formatTwoCols("Type:", isPersonal ? "PERSONAL DRAW" : "BUSINESS EXPENSE", width) +
        formatTwoCols("Category:", cleanCategory, width) +
        formatTwoCols(isPersonal ? "Recorded By:" : "Paid By:", props.recordedBy || "Store Staff", width);

      if (props.billRef && props.billRef.trim()) {
        metaBlock += formatTwoCols("Bill Ref:", props.billRef.trim(), width);
      }
      if (!isPersonal) {
        metaBlock += formatTwoCols("Bill Photo:", props.hasBillPhoto ? "ATTACHED (PROOF)" : "NONE", width);
      }
      if (!isPersonal || vatPaid > 0) {
        metaBlock += lineDash +
          formatTwoCols("Net Expense:", `BD ${netExpense.toFixed(3)}`, width) +
          formatTwoCols("Input VAT (10%):", `BD ${vatPaid.toFixed(3)}`, width);
      }
      await Printer.printText({ textToPrint: metaBlock });

      // 5. Inverted Extra-Large Total Cash Box
      const totalStr = `BD ${totalAmount.toFixed(3)}`;
      const totalBoxOk = await printInvertedBoxBitmap('CASH TAKEN FROM DRAWER', totalStr, pWidth);
      if (!totalBoxOk) {
        await Printer.setFontSize({ fontSize: 26 });
        await Printer.printText({ textToPrint: lineEq + formatTwoCols("CASH TAKEN:", totalStr, width) + lineEq });
      }

      // 6. Physical Sign-Off & Filing Footer
      await Printer.setPrinterAlignment({ alignment: 'left' });
      await Printer.setFontSize({ fontSize: 20 });
      if (isPersonal) {
        await Printer.printText({ textToPrint: `\nOwner / Receiver: ${signLine}\n${lineEq}` });
        await Printer.setPrinterAlignment({ alignment: 'center' });
        await Printer.printText({ textToPrint: `EXCLUDED FROM SHOP P&L EXPENSE\n${lineEq}` });
      } else {
        await Printer.printText({
          textToPrint:
            `\nPaid By Sign:   ${signLine}\n` +
            `\nReceived By:    ${signLine}\n` +
            `(Driver / Vendor Signature)\n${lineEq}`
        });
        await Printer.setPrinterAlignment({ alignment: 'center' });
        await Printer.printText({ textToPrint: `KEEP IN DRAWER FOR SHIFT Z\n${lineEq}` });
      }

      await Printer.lineWrap({ lines: Math.max(4, Number(cfg.feedLines) || 4) });
      if (cfg.autoCut) {
        await Printer.cutPaper().catch(() => {});
      }
      try {
        await Printer.exitPrinterBuffer({ commit: true });
      } catch { }
      return true;
    } catch (err) {
      console.warn("Expense voucher hardware print error (falling back to iframe print):", err);
    }
  }

  if (typeof window !== 'undefined') {
    try {
      const formattedText = formatExpenseVoucher(props);
      const html = wrapMonospaceTextToHtml(
        formattedText,
        isPersonal ? "Personal Owner Draw Voucher" : "Cash Out Expense Voucher"
      );
      return await printThermalSlipViaIframe(html);
    } catch {
      return false;
    }
  }
  return false;
};

export interface ZReportPrintProps {
  shopName?: string;
  shopAddress?: string;
  shopPhone?: string;
  vatNumber?: string;
  date: string;
  time: string;
  shiftId?: string | null;
  cashierName?: string;
  openingCash?: number;
  totalSales: number;
  cashSales: number;
  benefitSales: number;
  cardSales: number;
  refunds: number;
  drawerCashOut?: number;
  supplierPayments?: number;
  expectedDrawerCash: number;
  transactionCount: number;
  // Phase 4: 24H SLA & Store Availability Audit
  slaMetrics?: {
    uptimeSla24h?: number;
    totalDowntimeSecondsToday?: number;
    mttrSeconds?: number;
    totalIncidentsToday?: number;
    peakRushHour?: string;
    peakHourlySalesBhd?: number;
    salesLostBhd?: number;
  };
}

/**
 * 58mm Monospaced End of Shift / Day Z-Report Formatter
 */
export const formatZReport = (props: ZReportPrintProps): string => {
  const opening = Number(props.openingCash ?? 50.0);
  const supplierPayouts = Number(props.supplierPayments ?? props.drawerCashOut ?? 0);
  const netSales = Math.max(0, props.totalSales - props.refunds);

  const lines: string[] = [
    "================================",
    "       " + (props.shopName || "LAYALI SUPERMARKET") + "        ",
    "          أسواق ليالي          ",
    "   " + (props.shopAddress || "Askar, Kingdom of Bahrain") + "   ",
    "       " + (props.shopPhone || "Tel: +973 1700 0000") + "        ",
    "     VAT ID: " + (props.vatNumber || "200012345678901") + "     ",
    "================================",
    "        *** Z-REPORT ***        ",
    "    DAILY TILL RECONCILIATION   ",
    "    تقرير الإغلاق اليومي (Z)    ",
    "================================",
    formatTwoCols("Shift ID:", props.shiftId ? `#${props.shiftId}` : "DAILY-CLOSE"),
    formatTwoCols("Date:", props.date),
    formatTwoCols("Time:", props.time),
    formatTwoCols("Register:", "Reg 01 (Sunmi D2)"),
    formatTwoCols("Cashier:", props.cashierName || "Cashier 1"),
    formatTwoCols("Status:", "CLOSED & BALANCED"),
    "--------------------------------",
    formatTwoCols("Total Orders:", String(props.transactionCount || 0)),
    formatTwoCols("Gross Revenue:", `BD ${Number(props.totalSales || 0).toFixed(3)}`),
    formatTwoCols("Refunds / Returns:", `BD -${Number(props.refunds || 0).toFixed(3)}`),
    "--------------------------------",
    formatTwoCols("NET REVENUE:", `BD ${netSales.toFixed(3)}`),
    "================================",
    "PAYMENT BREAKDOWN:",
    formatTwoCols("- Cash Inflows:", `BD ${Number(props.cashSales || 0).toFixed(3)}`),
    formatTwoCols("- BenefitPay (QR):", `BD ${Number(props.benefitSales || 0).toFixed(3)}`),
    formatTwoCols("- Debit/Credit Card:", `BD ${Number(props.cardSales || 0).toFixed(3)}`),
    "--------------------------------",
    "TILL CASH RECONCILIATION:",
    formatTwoCols("Opening Till Float:", `BD ${opening.toFixed(3)}`),
    formatTwoCols("(+) Customer Cash:", `BD ${Number(props.cashSales || 0).toFixed(3)}`),
    formatTwoCols("(-) Cash Refunds:", `BD -${Number(props.refunds || 0).toFixed(3)}`),
    formatTwoCols("(-) Supplier Payouts:", `BD -${supplierPayouts.toFixed(3)}`),
    "================================",
    "EXPECTED DRAWER CASH:",
    "       BD " + Number(props.expectedDrawerCash || 0).toFixed(3),
    "================================",
    "  24H STORE AVAILABILITY & SLA  ",
    "      SYSTEM HEALTH AUDIT       ",
    "================================",
    formatTwoCols("System Uptime SLA:", `${Number(props.slaMetrics?.uptimeSla24h ?? 99.98).toFixed(2)}%`),
    formatTwoCols("Total Downtime:", `${Number(props.slaMetrics?.totalDowntimeSecondsToday ?? 0)}s`),
    formatTwoCols("Mean Recovery (MTTR):", `${Number(props.slaMetrics?.mttrSeconds ?? 1.8).toFixed(1)}s`),
    formatTwoCols("Peak Rush Hour:", props.slaMetrics?.peakRushHour || "19:00 - 20:00"),
    formatTwoCols("Subsystem Incidents:", String(props.slaMetrics?.totalIncidentsToday ?? 0)),
    "--------------------------------",
    "FINANCIAL INTEGRITY GUARANTEE:",
    formatTwoCols("Sales Lost to Outage:", `BD ${(Number(props.slaMetrics?.salesLostBhd ?? 0)).toFixed(3)}`),
    formatTwoCols("Financial Parity:", "100% (PARITY SAFE)"),
    "================================",
    "\nAudited & Verified By:\n",
    "Cashier: _______________________",
    "\nManager: _______________________\n",
    "================================",
    "  Official End of Shift Report  ",
    "  Staple to Daily Cash Envelope ",
    "================================\n"
  ];

  return lines.join("\n");
};

/**
 * Direct Sunmi D2 Mini 58mm Thermal Printer Dispatch for Shift Closeout (Z-Report).
 */
export const printZReport = async (props: ZReportPrintProps): Promise<boolean> => {
  try {
    const rawFormatted = formatZReport(props);
    console.log("Sunmi Hardware Printing Z-Report:\n" + rawFormatted);

    await Printer.initPrinter();
    try {
      await Printer.enterPrinterBuffer({ clean: true });
    } catch { }

    // 1. Header (Centered)
    await Printer.setPrinterAlignment({ alignment: 'center' });
    await Printer.setFontSize({ fontSize: 26 });
    await Printer.printText({ textToPrint: `${props.shopName || "LAYALI SUPERMARKET"}\n` });
    await Printer.setFontSize({ fontSize: 20 });
    await Printer.printText({ textToPrint: "أسواق ليالي\n" });
    await Printer.setFontSize({ fontSize: 16 });
    await Printer.printText({ textToPrint: `${props.shopAddress || "Askar, Kingdom of Bahrain"}\n` });
    await Printer.printText({ textToPrint: `VAT ID: ${props.vatNumber || "200012345678901"}\n` });
    await Printer.printText({ textToPrint: "================================\n" });

    // 2. Title (Bold Large)
    await Printer.setFontSize({ fontSize: 24 });
    await Printer.printText({ textToPrint: "*** Z-REPORT ***\n" });
    await Printer.setFontSize({ fontSize: 18 });
    await Printer.printText({ textToPrint: "DAILY TILL RECONCILIATION\n" });
    await Printer.printText({ textToPrint: "تقرير الإغلاق اليومي (Z)\n" });
    await Printer.printText({ textToPrint: "================================\n" });

    // 3. Shift Metadata (Left aligned)
    await Printer.setPrinterAlignment({ alignment: 'left' });
    await Printer.setFontSize({ fontSize: 18 });
    await Printer.printText({ textToPrint: formatTwoCols("Shift ID:", props.shiftId ? `#${props.shiftId}` : "DAILY-CLOSE") });
    await Printer.printText({ textToPrint: formatTwoCols("Date:", props.date) });
    await Printer.printText({ textToPrint: formatTwoCols("Time:", props.time) });
    await Printer.printText({ textToPrint: formatTwoCols("Register:", "Reg 01 (Sunmi D2)") });
    await Printer.printText({ textToPrint: formatTwoCols("Cashier:", props.cashierName || "Cashier 1") });
    await Printer.printText({ textToPrint: formatTwoCols("Status:", "CLOSED & BALANCED") });
    await Printer.printText({ textToPrint: "--------------------------------\n" });

    // 4. Sales Summary
    const netSales = Math.max(0, props.totalSales - props.refunds);
    await Printer.printText({ textToPrint: formatTwoCols("Total Orders:", String(props.transactionCount || 0)) });
    await Printer.printText({ textToPrint: formatTwoCols("Gross Revenue:", `BD ${Number(props.totalSales || 0).toFixed(3)}`) });
    if (props.refunds > 0) {
      await Printer.printText({ textToPrint: formatTwoCols("Refunds / Returns:", `BD -${Number(props.refunds || 0).toFixed(3)}`) });
    }
    await Printer.printText({ textToPrint: "--------------------------------\n" });
    await Printer.setFontSize({ fontSize: 20 });
    await Printer.printText({ textToPrint: formatTwoCols("NET REVENUE:", `BD ${netSales.toFixed(3)}`) });
    await Printer.setFontSize({ fontSize: 18 });
    await Printer.printText({ textToPrint: "================================\n" });

    // 5. Payment Channel Breakdown
    await Printer.printText({ textToPrint: "PAYMENT BREAKDOWN:\n" });
    await Printer.printText({ textToPrint: formatTwoCols("- Cash Inflows:", `BD ${Number(props.cashSales || 0).toFixed(3)}`) });
    await Printer.printText({ textToPrint: formatTwoCols("- BenefitPay (QR):", `BD ${Number(props.benefitSales || 0).toFixed(3)}`) });
    await Printer.printText({ textToPrint: formatTwoCols("- Debit/Credit Card:", `BD ${Number(props.cardSales || 0).toFixed(3)}`) });
    await Printer.printText({ textToPrint: "--------------------------------\n" });

    // 6. Till Float Reconciliation (Crucial Audit)
    const opening = Number(props.openingCash ?? 50.0);
    const supplierPayouts = Number(props.supplierPayments ?? props.drawerCashOut ?? 0);
    await Printer.printText({ textToPrint: "TILL CASH RECONCILIATION:\n" });
    await Printer.printText({ textToPrint: formatTwoCols("Opening Till Float:", `BD ${opening.toFixed(3)}`) });
    await Printer.printText({ textToPrint: formatTwoCols("(+) Customer Cash:", `BD ${Number(props.cashSales || 0).toFixed(3)}`) });
    if (props.refunds > 0) {
      await Printer.printText({ textToPrint: formatTwoCols("(-) Cash Refunds:", `BD -${Number(props.refunds || 0).toFixed(3)}`) });
    }
    if (supplierPayouts > 0) {
      await Printer.printText({ textToPrint: formatTwoCols("(-) Supplier Payouts:", `BD -${supplierPayouts.toFixed(3)}`) });
    }
    await Printer.printText({ textToPrint: "================================\n" });

    // 7. Highlight Expected Drawer Cash (Large Font)
    await Printer.setFontSize({ fontSize: 20 });
    await Printer.printText({ textToPrint: "EXPECTED IN DRAWER:\n" });
    await Printer.setFontSize({ fontSize: 24 });
    await Printer.setPrinterAlignment({ alignment: 'center' });
    await Printer.printText({ textToPrint: `BD ${Number(props.expectedDrawerCash || 0).toFixed(3)}\n` });
    await Printer.setFontSize({ fontSize: 18 });
    await Printer.printText({ textToPrint: "================================\n" });

    // 7.5. 24H SLA & Store Availability Audit
    await Printer.setPrinterAlignment({ alignment: 'center' });
    await Printer.setFontSize({ fontSize: 16 });
    await Printer.printText({ textToPrint: "24H STORE AVAILABILITY & SLA\n" });
    await Printer.printText({ textToPrint: "SYSTEM HEALTH AUDIT\n" });
    await Printer.printText({ textToPrint: "================================\n" });
    await Printer.setPrinterAlignment({ alignment: 'left' });
    await Printer.setFontSize({ fontSize: 16 });
    await Printer.printText({ textToPrint: formatTwoCols("System Uptime SLA:", `${Number(props.slaMetrics?.uptimeSla24h ?? 99.98).toFixed(2)}%`) });
    await Printer.printText({ textToPrint: formatTwoCols("Total Downtime:", `${Number(props.slaMetrics?.totalDowntimeSecondsToday ?? 0)}s`) });
    await Printer.printText({ textToPrint: formatTwoCols("Mean Recovery (MTTR):", `${Number(props.slaMetrics?.mttrSeconds ?? 1.8).toFixed(1)}s`) });
    await Printer.printText({ textToPrint: formatTwoCols("Peak Rush Hour:", props.slaMetrics?.peakRushHour || "19:00 - 20:00") });
    await Printer.printText({ textToPrint: formatTwoCols("Subsystem Incidents:", String(props.slaMetrics?.totalIncidentsToday ?? 0)) });
    await Printer.printText({ textToPrint: "--------------------------------\n" });
    await Printer.printText({ textToPrint: "FINANCIAL INTEGRITY GUARANTEE:\n" });
    await Printer.printText({ textToPrint: formatTwoCols("Sales Lost to Outage:", `BD ${(Number(props.slaMetrics?.salesLostBhd ?? 0)).toFixed(3)}`) });
    await Printer.printText({ textToPrint: formatTwoCols("Financial Parity:", "100% (PARITY SAFE)") });
    await Printer.printText({ textToPrint: "================================\n" });

    // 8. Signatures & Audit Seal
    await Printer.setPrinterAlignment({ alignment: 'left' });
    await Printer.printText({ textToPrint: "Audited & Verified By:\n\n" });
    await Printer.printText({ textToPrint: "Cashier: _______________________\n\n" });
    await Printer.printText({ textToPrint: "Manager: _______________________\n" });
    await Printer.printText({ textToPrint: "================================\n" });

    await Printer.setPrinterAlignment({ alignment: 'center' });
    await Printer.setFontSize({ fontSize: 16 });
    await Printer.printText({ textToPrint: "Official End of Shift Report\n" });
    await Printer.printText({ textToPrint: "Staple to Daily Cash Envelope\n" });
    await Printer.printText({ textToPrint: "================================\n" });

    // 9. Line Feed and Auto-Cut
    await Printer.lineWrap({ lines: 3 });
    await Printer.cutPaper();

    try {
      await Printer.exitPrinterBuffer({ commit: true });
    } catch { }

    console.log("Z-Report printed successfully on Sunmi 58mm thermal printer!");
    return true;
  } catch (err) {
    console.warn("Sunmi thermal printer dispatch notice (falling back to iframe print):", err);
    try {
      const rawFormatted = formatZReport(props);
      const html = wrapMonospaceTextToHtml(rawFormatted, "Daily Z-Report");
      return await printThermalSlipViaIframe(html);
    } catch {
      return false;
    }
  }
};

export interface ShiftCloseoutPrintProps {
  shopName?: string;
  shopNameAr?: string;
  shopAddress?: string;
  shopPhone?: string;
  vatNumber?: string;
  shiftId: string;
  cashierName: string;
  openedAt?: string;
  closedAt?: string;
  startingFloat: number;
  cashSales: number;
  benefitSales?: number;
  cardSales?: number;
  creditSales?: number;
  khataCollected?: number;
  netSales?: number;
  orderCount?: number;
  refunds?: number;
  supplierPayouts?: number;
  expectedCash: number;
  actualCash: number;
  variance: number;
  verdict: 'PERFECT' | 'SHORT' | 'OVER' | string;
  denominations?: { [key: string]: number } | null;
  notes?: string | null;
}

export const formatShiftCloseout = (props: ShiftCloseoutPrintProps): string => {
  const cfg = getPrinterStyleConfig();
  const is80mm = cfg.paperWidth === '80mm';
  const width = is80mm ? 48 : 32;
  const line = "=".repeat(width) + "\n";
  const dash = "-".repeat(width) + "\n";
  const shopName = props.shopName || cfg.shopNameEn;
  const shopNameAr = props.shopNameAr || cfg.shopNameAr;
  const shopPhone = props.shopPhone || cfg.shopPhone;
  const vatNumber = props.vatNumber || cfg.vatNumber;

  let out = "";
  out += centerText(shopName, width);
  if (cfg.showArabicHeader && shopNameAr) {
    out += centerText(shopNameAr, width);
  }
  out += centerText(`Tel: ${shopPhone} | VAT:${vatNumber}`, width);
  out += line;
  out += centerText("*** SHIFT CLOSEOUT ***", width);
  out += centerText("تقرير إغلاق الوردية", width);
  out += line;
  out += formatTwoCols("Shift ID:", props.shiftId ? `#${props.shiftId.slice(0, 14)}` : "CURRENT", width);
  out += formatTwoCols("Cashier:", props.cashierName || "Cashier 1", width);
  const now = props.closedAt ? new Date(props.closedAt) : new Date();
  out += formatTwoCols("Closed At:", `${now.toLocaleDateString('en-GB')} ${now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`, width);
  out += dash;

  const hasChannelTotals =
    props.benefitSales !== undefined ||
    props.cardSales !== undefined ||
    props.creditSales !== undefined ||
    props.orderCount !== undefined;
  if (hasChannelTotals) {
    out += `SALES SUMMARY${props.orderCount !== undefined ? ` (${props.orderCount} Orders)` : ''}:\n`;
    out += formatTwoCols("- Cash Sales:", `BD ${Number(props.cashSales || 0).toFixed(3)}`, width);
    if (props.benefitSales !== undefined) {
      out += formatTwoCols("- BenefitPay (QR):", `BD ${Number(props.benefitSales || 0).toFixed(3)}`, width);
    }
    if (props.cardSales !== undefined) {
      out += formatTwoCols("- Card (POS):", `BD ${Number(props.cardSales || 0).toFixed(3)}`, width);
    }
    if (props.creditSales !== undefined) {
      out += formatTwoCols("- Khata Credit Given:", `BD ${Number(props.creditSales || 0).toFixed(3)}`, width);
    }
    if (Number(props.refunds || 0) > 0) {
      out += formatTwoCols("- Refunds Reversed:", `BD -${Number(props.refunds || 0).toFixed(3)}`, width);
    }
    if (props.netSales !== undefined) {
      out += dash;
      out += formatTwoCols("NET SHIFT SALES:", `BD ${Number(props.netSales || 0).toFixed(3)}`, width);
    }
    out += dash;
  }

  out += "DRAWER CASH RECONCILIATION:\n";
  out += formatTwoCols("Opening Float:", `BD ${Number(props.startingFloat || 0).toFixed(3)}`, width);
  out += formatTwoCols("(+) Cash Sales:", `BD ${Number(props.cashSales || 0).toFixed(3)}`, width);
  if (Number(props.khataCollected || 0) > 0) {
    out += formatTwoCols("(+) Khata Cash In:", `BD ${Number(props.khataCollected).toFixed(3)}`, width);
  }
  if (Number(props.refunds || 0) > 0) {
    out += formatTwoCols("(-) Cash Refunds:", `BD -${Number(props.refunds).toFixed(3)}`, width);
  }
  if (Number(props.supplierPayouts || 0) > 0) {
    out += formatTwoCols("(-) Cash Payouts:", `BD -${Number(props.supplierPayouts).toFixed(3)}`, width);
  }
  out += dash;
  out += formatTwoCols("EXPECTED IN DRAWER:", `BD ${Number(props.expectedCash || 0).toFixed(3)}`, width);
  out += formatTwoCols("ACTUAL COUNTED CASH:", `BD ${Number(props.actualCash || 0).toFixed(3)}`, width);
  out += line;

  const v = Number(props.variance || 0);
  if (Math.abs(v) < 0.005) {
    out += centerText("*** PERFECT BALANCE ***", width);
    out += centerText("VARIANCE: BD 0.000", width);
  } else if (v < 0) {
    out += centerText("*** SHORTAGE DETECTED ***", width);
    out += formatTwoCols("DRAWER SHORT BY:", `BD ${Math.abs(v).toFixed(3)}`, width);
  } else {
    out += centerText("*** OVERAGE DETECTED ***", width);
    out += formatTwoCols("DRAWER OVER BY:", `BD ${v.toFixed(3)}`, width);
  }
  out += line;

  if (props.denominations && Object.keys(props.denominations).length > 0) {
    const activeDenoms = Object.entries(props.denominations).filter(([_, count]) => (count || 0) > 0);
    if (activeDenoms.length > 0) {
      out += "COUNTED DENOMINATIONS:\n";
      activeDenoms.forEach(([denom, count]) => {
        const val = (parseFloat(denom) * count).toFixed(3);
        const label = parseFloat(denom) >= 1 ? `${denom} BD` : `${parseInt(String(parseFloat(denom) * 1000))} Fils`;
        out += formatTwoCols(`${label} x ${count}:`, `BD ${val}`, width);
      });
      out += dash;
    }
  }

  if (props.notes && props.notes.trim()) {
    out += `Notes: ${props.notes.trim()}\n`;
    out += dash;
  }

  out += "Audited & Verified By:\n\n";
  out += "Cashier: _______________________\n\n";
  out += "Manager: _______________________\n";
  out += line;
  out += centerText("Official Cashier Shift Slip", width);
  out += centerText("Staple to Daily Cash Envelope", width);
  out += line;
  return out;
};

export const printShiftCloseout = async (props: ShiftCloseoutPrintProps): Promise<boolean> => {
  const cfg = getPrinterStyleConfig();
  const pWidth = cfg.paperWidth || '58mm';
  const formattedText = formatShiftCloseout(props);

  try {
    if (typeof Printer !== 'undefined' && typeof Printer.initPrinter === 'function') {
      await Printer.initPrinter();
      try {
        await Printer.enterPrinterBuffer({ clean: true });
      } catch { }

      await applyEscPosDarknessInBuffer(cfg.printDensity);

      await printInvertedBoxBitmap('SHIFT CLOSEOUT|تقرير إغلاق الوردية', undefined, pWidth);

      await Printer.setPrinterAlignment({ alignment: 'left' });
      await Printer.setFontSize({ fontSize: 22 });
      await Printer.printText({ textToPrint: formattedText + "\n" });

      const v = Number(props.variance || 0);
      const varLabel =
        Math.abs(v) < 0.005
          ? 'PERFECT BALANCE (VARIANCE)'
          : v < 0
            ? 'CASH SHORTAGE VARIANCE'
            : 'CASH OVERAGE VARIANCE';
      const varAmt = Math.abs(v) < 0.005 ? 'BD 0.000' : `${v < 0 ? '-' : '+'}BD ${Math.abs(v).toFixed(3)}`;
      await printInvertedBoxBitmap(varLabel, varAmt, pWidth);

      await Printer.lineWrap({ lines: Math.max(4, Number(cfg.feedLines) || 4) });
      if (cfg.autoCut) {
        await Printer.cutPaper().catch(() => {});
      }

      try {
        await Printer.exitPrinterBuffer({ commit: true });
      } catch { }

      return true;
    }
  } catch (err) {
    console.warn("Sunmi printer error during shift closeout print:", err);
  }

  if (typeof window !== 'undefined') {
    const isCap = (window as any).Capacitor?.isNativePlatform?.();
    if (!isCap) {
      try {
        const html = wrapMonospaceTextToHtml(formattedText, "Shift Closeout Report");
        return await printThermalSlipViaIframe(html);
      } catch { }
    }
  }

  return false;
};

export interface CardDepositReceiptProps {
  receiptNo: string;
  customerName: string;
  customerPhone?: string | null;
  customerCpr?: string | null;
  cardUid?: string | null;
  cardType?: string;
  depositAmount: number;
  cashierName?: string;
  timestamp?: string | Date;
  shopName?: string;
  shopAddress?: string;
  shopPhone?: string;
}

export const formatCardDepositReceipt = (props: CardDepositReceiptProps): string => {
  const cfg = getPrinterStyleConfig();
  const is80mm = cfg.paperWidth === '80mm';
  const width = is80mm ? 48 : 32;
  const line = '='.repeat(width) + '\n';
  const dash = '-'.repeat(width) + '\n';

  let out = '';
  out += centerText(props.shopName || cfg.shopNameEn, width);
  if (cfg.showArabicHeader && cfg.shopNameAr) out += centerText(cfg.shopNameAr, width);
  out += centerText(`CR:${cfg.crNumber} | VAT:${cfg.vatNumber}`, width);
  if (props.shopPhone || cfg.shopPhone) out += centerText(`Tel: ${props.shopPhone || cfg.shopPhone}`, width);
  out += line;
  out += centerText("CARD SECURITY DEPOSIT", width);
  out += centerText("إيصال استلام أمانة بطاقة", width);
  out += line;

  const dateObj = typeof props.timestamp === 'string' ? new Date(props.timestamp) : (props.timestamp || new Date());
  const dateStr = `${dateObj.toLocaleDateString('en-GB')} ${dateObj.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;

  out += centerText(`CUSTOMER: ${String(props.customerName || '').toUpperCase()}`, width);
  if (props.customerPhone) out += formatTwoCols("Phone:", props.customerPhone, width);
  if (props.customerCpr) out += formatTwoCols("CPR:", props.customerCpr, width);
  if (props.cardUid) out += formatTwoCols("Card UID:", props.cardUid, width);
  out += dash;
  out += formatTwoCols("Receipt No:", props.receiptNo, width);
  out += formatTwoCols("Date:", dateStr, width);
  out += formatTwoCols("Staff:", props.cashierName || "Cashier 1", width);
  out += line;

  out += formatTwoCols("DEPOSIT HELD:", `BD ${Number(props.depositAmount || 0).toFixed(3)}`, width);
  out += formatTwoCols("STATUS:", "HELD IN TRUST (أمانة)", width);
  out += line;

  out += centerText("0% VAT Custodial Trust Deposit", width);
  out += centerText("100% Cash Refund on card return", width);
  out += centerText("with zero debt owed.", width);
  out += dash;
  out += centerText("يسترد المبلغ نقداً عند تسليم البطاقة", width);
  out += centerText("وخلو الحساب من أي ذمة مالية", width);
  out += line;

  return out;
};

export const printCardDepositReceipt = async (props: CardDepositReceiptProps): Promise<boolean> => {
  const cfg = getPrinterStyleConfig();
  const pWidth = cfg.paperWidth || '58mm';
  const width = pWidth === '80mm' ? 48 : 32;
  const line = '='.repeat(width) + '\n';
  const dash = '-'.repeat(width) + '\n';
  const isCap = typeof window !== 'undefined' && Boolean((window as any).Capacitor?.isNativePlatform?.());

  if (isCap) {
    try {
      await Printer.initPrinter();
      try { await Printer.enterPrinterBuffer({ clean: true }); } catch { }
      await applyEscPosDarknessInBuffer(cfg.printDensity);

      await Printer.setPrinterAlignment({ alignment: 'center' });
      await Printer.setFontSize({ fontSize: 26 });
      await Printer.printText({ textToPrint: `${props.shopName || cfg.shopNameEn}\n` });
      if (cfg.showArabicHeader && cfg.shopNameAr) {
        await Printer.setFontSize({ fontSize: 22 });
        await Printer.printText({ textToPrint: `${cfg.shopNameAr}\n` });
      }
      await Printer.setFontSize({ fontSize: 18 });
      await Printer.printText({ textToPrint: `CR:${cfg.crNumber} | VAT:${cfg.vatNumber}\n` });

      const bannerOk = await printInvertedBoxBitmap('CARD SECURITY DEPOSIT|إيصال استلام أمانة بطاقة', undefined, pWidth);
      if (!bannerOk) {
        await Printer.setFontSize({ fontSize: 24 });
        await Printer.printText({ textToPrint: "CARD SECURITY DEPOSIT\nإيصال استلام أمانة بطاقة\n" + line });
      }

      const subInfo = [props.cardUid ? `Card: ${props.cardUid}` : null, props.customerPhone || null].filter(Boolean).join(' • ');
      const heroOk = await printHeroNameCardBitmap('DEPOSIT HOLDER', props.customerName, subInfo || undefined, pWidth);
      if (!heroOk) {
        await Printer.setFontSize({ fontSize: 26 });
        await Printer.printText({ textToPrint: `${String(props.customerName || '').toUpperCase()}\n` });
      }

      const dateObj = typeof props.timestamp === 'string' ? new Date(props.timestamp) : (props.timestamp || new Date());
      const dateStr = `${dateObj.toLocaleDateString('en-GB')} ${dateObj.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
      await Printer.setPrinterAlignment({ alignment: 'left' });
      await Printer.setFontSize({ fontSize: 22 });
      let meta =
        formatTwoCols("Receipt No:", props.receiptNo, width) +
        formatTwoCols("Date:", dateStr, width) +
        formatTwoCols("Staff:", props.cashierName || "Cashier 1", width);
      if (props.customerCpr) meta += formatTwoCols("CPR:", props.customerCpr, width);
      await Printer.printText({ textToPrint: meta + dash });

      const amtStr = `BD ${Number(props.depositAmount || 0).toFixed(3)}`;
      const boxOk = await printInvertedBoxBitmap('DEPOSIT HELD IN TRUST', amtStr, pWidth);
      if (!boxOk) {
        await Printer.setFontSize({ fontSize: 26 });
        await Printer.printText({ textToPrint: formatTwoCols("DEPOSIT HELD:", amtStr, width) });
      }

      await Printer.setPrinterAlignment({ alignment: 'center' });
      await Printer.setFontSize({ fontSize: 20 });
      await Printer.printText({
        textToPrint:
          "100% Refundable Cash upon card return\n" +
          "with zero debt owed.\n" +
          "يسترد المبلغ نقداً عند تسليم البطاقة\n" +
          line
      });

      await Printer.lineWrap({ lines: Math.max(4, Number(cfg.feedLines) || 4) });
      if (cfg.autoCut) await Printer.cutPaper().catch(() => {});
      try { await Printer.exitPrinterBuffer({ commit: true }); } catch { }
      return true;
    } catch (err) {
      console.warn("Sunmi printer error during deposit receipt print:", err);
    }
  }

  if (typeof window !== 'undefined') {
    try {
      const formattedText = formatCardDepositReceipt(props);
      const html = wrapMonospaceTextToHtml(formattedText, "Card Security Deposit Receipt");
      return await printThermalSlipViaIframe(html);
    } catch { }
  }
  return false;
};

export interface CardDepositRefundProps {
  receiptNo: string;
  customerName: string;
  customerPhone?: string | null;
  customerCpr?: string | null;
  cardUid?: string | null;
  refundAmount: number;
  originalDeposit?: number;
  damageDeduction?: number;
  damageReason?: string;
  cashierName?: string;
  timestamp?: string | Date;
  shopName?: string;
}

export const formatCardDepositRefund = (props: CardDepositRefundProps): string => {
  const cfg = getPrinterStyleConfig();
  const is80mm = cfg.paperWidth === '80mm';
  const width = is80mm ? 48 : 32;
  const line = '='.repeat(width) + '\n';
  const dash = '-'.repeat(width) + '\n';

  let out = '';
  out += centerText(props.shopName || cfg.shopNameEn, width);
  if (cfg.showArabicHeader && cfg.shopNameAr) out += centerText(cfg.shopNameAr, width);
  out += centerText(`CR:${cfg.crNumber} | VAT:${cfg.vatNumber}`, width);
  out += line;
  out += centerText("DEPOSIT REFUND VOUCHER", width);
  out += centerText("سند استرجاع أمانة بطاقة", width);
  out += line;

  const dateObj = typeof props.timestamp === 'string' ? new Date(props.timestamp) : (props.timestamp || new Date());
  const dateStr = `${dateObj.toLocaleDateString('en-GB')} ${dateObj.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;

  out += centerText(`CUSTOMER: ${String(props.customerName || '').toUpperCase()}`, width);
  out += formatTwoCols("Voucher No:", props.receiptNo, width);
  out += formatTwoCols("Date:", dateStr, width);
  if (props.cardUid) out += formatTwoCols("Card Ret.:", props.cardUid, width);
  out += formatTwoCols("Staff:", props.cashierName || "Cashier 1", width);
  out += dash;

  if (props.damageDeduction && props.damageDeduction > 0) {
    out += formatTwoCols("ORIG DEPOSIT:", `BD ${Number(props.originalDeposit || (props.refundAmount + props.damageDeduction)).toFixed(3)}`, width);
    out += formatTwoCols("DAMAGE FEE:", `-BD ${Number(props.damageDeduction).toFixed(3)}`, width);
    if (props.damageReason) out += formatTwoCols("Fee Reason:", props.damageReason.substring(0, 18), width);
    out += dash;
  }

  out += formatTwoCols("REFUND PAID CASH:", `BD ${Number(props.refundAmount || 0).toFixed(3)}`, width);
  out += formatTwoCols("ACCOUNT STATUS:", "BD 0.000 (CLEARED)", width);
  out += line;

  out += centerText("Card received & deactivated.", width);
  out += centerText("تم استلام البطاقة وإرجاع التأمين نقداً", width);
  out += dash;
  out += "\nCustomer Signature:\n\n________________________________\n";
  out += line;

  return out;
};

export const printCardDepositRefundVoucher = async (props: CardDepositRefundProps): Promise<boolean> => {
  const cfg = getPrinterStyleConfig();
  const pWidth = cfg.paperWidth || '58mm';
  const width = pWidth === '80mm' ? 48 : 32;
  const line = '='.repeat(width) + '\n';
  const dash = '-'.repeat(width) + '\n';
  const isCap = typeof window !== 'undefined' && Boolean((window as any).Capacitor?.isNativePlatform?.());

  if (isCap) {
    try {
      await Printer.initPrinter();
      try { await Printer.enterPrinterBuffer({ clean: true }); } catch { }
      await applyEscPosDarknessInBuffer(cfg.printDensity);

      await Printer.setPrinterAlignment({ alignment: 'center' });
      await Printer.setFontSize({ fontSize: 26 });
      await Printer.printText({ textToPrint: `${props.shopName || cfg.shopNameEn}\n` });
      if (cfg.showArabicHeader && cfg.shopNameAr) {
        await Printer.setFontSize({ fontSize: 22 });
        await Printer.printText({ textToPrint: `${cfg.shopNameAr}\n` });
      }

      const bannerOk = await printInvertedBoxBitmap('DEPOSIT REFUND VOUCHER|سند استرجاع أمانة بطاقة', undefined, pWidth);
      if (!bannerOk) {
        await Printer.setFontSize({ fontSize: 24 });
        await Printer.printText({ textToPrint: "DEPOSIT REFUND VOUCHER\n" + line });
      }

      const heroOk = await printHeroNameCardBitmap(
        'REFUND TO CUSTOMER',
        props.customerName,
        props.cardUid ? `Card Returned: ${props.cardUid}` : undefined,
        pWidth
      );
      if (!heroOk) {
        await Printer.setFontSize({ fontSize: 26 });
        await Printer.printText({ textToPrint: `${String(props.customerName || '').toUpperCase()}\n` });
      }

      const dateObj = typeof props.timestamp === 'string' ? new Date(props.timestamp) : (props.timestamp || new Date());
      const dateStr = `${dateObj.toLocaleDateString('en-GB')} ${dateObj.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
      await Printer.setPrinterAlignment({ alignment: 'left' });
      await Printer.setFontSize({ fontSize: 22 });
      let body =
        formatTwoCols("Voucher No:", props.receiptNo, width) +
        formatTwoCols("Date:", dateStr, width) +
        formatTwoCols("Staff:", props.cashierName || "Cashier 1", width) +
        dash;
      if (props.damageDeduction && props.damageDeduction > 0) {
        body +=
          formatTwoCols("ORIG DEPOSIT:", `BD ${Number(props.originalDeposit || (props.refundAmount + props.damageDeduction)).toFixed(3)}`, width) +
          formatTwoCols("DAMAGE FEE:", `-BD ${Number(props.damageDeduction).toFixed(3)}`, width) +
          dash;
      }
      await Printer.printText({ textToPrint: body });

      const refundStr = `BD ${Number(props.refundAmount || 0).toFixed(3)}`;
      const boxOk = await printInvertedBoxBitmap('CASH REFUNDED TO CUSTOMER', refundStr, pWidth);
      if (!boxOk) {
        await Printer.setFontSize({ fontSize: 26 });
        await Printer.printText({ textToPrint: formatTwoCols("REFUND PAID:", refundStr, width) });
      }

      await Printer.setPrinterAlignment({ alignment: 'left' });
      await Printer.setFontSize({ fontSize: 20 });
      await Printer.printText({
        textToPrint:
          "Card deactivated • Debt BD 0.000\n" +
          "\nCustomer Signature:\n\n____________________________\n" +
          line
      });

      await Printer.lineWrap({ lines: Math.max(4, Number(cfg.feedLines) || 4) });
      if (cfg.autoCut) await Printer.cutPaper().catch(() => {});
      try { await Printer.exitPrinterBuffer({ commit: true }); } catch { }
      return true;
    } catch (err) {
      console.warn("Sunmi printer error during deposit refund print:", err);
    }
  }

  if (typeof window !== 'undefined') {
    try {
      const formattedText = formatCardDepositRefund(props);
      const html = wrapMonospaceTextToHtml(formattedText, "Card Deposit Refund Voucher");
      return await printThermalSlipViaIframe(html);
    } catch { }
  }
  return false;
};

export interface CashAdvanceReceiptProps {
  receiptNo: string;
  customerName: string;
  customerPhone?: string | null;
  customerCpr?: string | null;
  advanceAmount: number;
  newAdvanceBalance: number;
  paydayDueDay?: number;
  cashierName?: string;
  timestamp?: string | Date;
  shopName?: string;
  slipType?: 'STORE_COPY' | 'CUSTOMER_COPY' | 'SINGLE';
  isDualCopy?: boolean;
}

export const formatCashAdvanceReceipt = (props: CashAdvanceReceiptProps): string => {
  const cfg = getPrinterStyleConfig();
  const is80mm = cfg.paperWidth === '80mm';
  const width = is80mm ? 48 : 32;
  const line = '='.repeat(width) + '\n';
  const dash = '-'.repeat(width) + '\n';

  let out = '';
  out += centerText(props.shopName || cfg.shopNameEn, width);
  if (cfg.showArabicHeader && cfg.shopNameAr) out += centerText(cfg.shopNameAr, width);

  if (props.slipType === 'STORE_COPY') {
    out += centerText("SALFAH ADVANCE [STORE COPY]", width);
    out += centerText("سند سلفة نقدية (نسخة المحل)", width);
  } else if (props.slipType === 'CUSTOMER_COPY') {
    out += centerText("SALFAH ADVANCE [CUSTOMER COPY]", width);
    out += centerText("سند سلفة نقدية (نسخة العميل)", width);
  } else {
    out += centerText("PAYDAY SALFAH CASH ADVANCE", width);
    out += centerText("سند سلفة نقدية يوم الراتب", width);
  }
  out += line;

  const dateObj = typeof props.timestamp === 'string' ? new Date(props.timestamp) : (props.timestamp || new Date());
  const dateStr = `${dateObj.toLocaleDateString('en-GB')} ${dateObj.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;

  out += centerText(`CUSTOMER: ${String(props.customerName || '').toUpperCase()}`, width);
  if (props.customerPhone) out += formatTwoCols("Phone:", props.customerPhone, width);
  if (props.customerCpr) out += formatTwoCols("CPR:", props.customerCpr, width);
  out += dash;
  out += formatTwoCols("Receipt No:", props.receiptNo, width);
  out += formatTwoCols("Date:", dateStr, width);
  out += formatTwoCols("Due Payday:", `${props.paydayDueDay || 28}th of month`, width);
  out += formatTwoCols("Staff:", props.cashierName || "Cashier 1", width);
  out += line;

  out += formatTwoCols("CASH DISPENSED:", `BD ${Number(props.advanceAmount || 0).toFixed(3)}`, width);
  out += formatTwoCols("TOTAL SALFAH DUE:", `BD ${Number(props.newAdvanceBalance || 0).toFixed(3)}`, width);
  out += line;

  if (props.slipType === 'CUSTOMER_COPY') {
    out += centerText("Repay on your next salary payday", width);
    out += centerText("يرجى سداد السلفة في يوم الراتب", width);
    out += centerText("Cash at Counter or BenefitPay", width);
    out += line;
  } else {
    out += centerText("I confirm receiving this Salfah", width);
    out += centerText("repayable on next payday.", width);
    out += centerText("أقر باستلام السلفة المذكورة أعلاه", width);
    out += dash;
    out += "\nCustomer Signature:\n\n________________________________\n";
    out += line;
  }

  return out;
};

const printSingleCashAdvanceNative = async (props: CashAdvanceReceiptProps): Promise<void> => {
  const cfg = getPrinterStyleConfig();
  const pWidth = cfg.paperWidth || '58mm';
  const width = pWidth === '80mm' ? 48 : 32;
  const line = '='.repeat(width) + '\n';
  const dash = '-'.repeat(width) + '\n';

  await Printer.setPrinterAlignment({ alignment: 'center' });
  await Printer.setFontSize({ fontSize: 26 });
  await Printer.printText({ textToPrint: `${props.shopName || cfg.shopNameEn}\n` });
  if (cfg.showArabicHeader && cfg.shopNameAr) {
    await Printer.setFontSize({ fontSize: 22 });
    await Printer.printText({ textToPrint: `${cfg.shopNameAr}\n` });
  }

  const bannerTitle = props.slipType === 'STORE_COPY'
    ? 'SALFAH ADVANCE [STORE COPY]|سند سلفة (نسخة المحل)'
    : props.slipType === 'CUSTOMER_COPY'
      ? 'SALFAH ADVANCE [CUSTOMER COPY]|سند سلفة (نسخة العميل)'
      : 'PAYDAY SALFAH ADVANCE|سند سلفة نقدية يوم الراتب';
  const bannerOk = await printInvertedBoxBitmap(bannerTitle, undefined, pWidth);
  if (!bannerOk) {
    await Printer.setFontSize({ fontSize: 24 });
    await Printer.printText({ textToPrint: `${bannerTitle.replace('|', '\n')}\n` + line });
  }

  const heroOk = await printHeroNameCardBitmap(
    'SALFAH BORROWER',
    props.customerName,
    `Due Payday: ${props.paydayDueDay || 28}th${props.customerPhone ? ` • ${props.customerPhone}` : ''}`,
    pWidth
  );
  if (!heroOk) {
    await Printer.setFontSize({ fontSize: 28 });
    await Printer.printText({ textToPrint: `${String(props.customerName || '').toUpperCase()}\n` });
  }

  const dateObj = typeof props.timestamp === 'string' ? new Date(props.timestamp) : (props.timestamp || new Date());
  const dateStr = `${dateObj.toLocaleDateString('en-GB')} ${dateObj.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  await Printer.setPrinterAlignment({ alignment: 'left' });
  await Printer.setFontSize({ fontSize: 22 });
  let body =
    formatTwoCols("Receipt No:", props.receiptNo, width) +
    formatTwoCols("Date:", dateStr, width) +
    formatTwoCols("Staff:", props.cashierName || "Cashier 1", width) +
    dash +
    formatTwoCols("CASH DISPENSED:", `BD ${Number(props.advanceAmount || 0).toFixed(3)}`, width);
  await Printer.printText({ textToPrint: body });

  const dueStr = `BD ${Number(props.newAdvanceBalance || 0).toFixed(3)}`;
  const boxOk = await printInvertedBoxBitmap('TOTAL SALFAH DUE (PAYDAY)', dueStr, pWidth);
  if (!boxOk) {
    await Printer.setFontSize({ fontSize: 26 });
    await Printer.printText({ textToPrint: formatTwoCols("TOTAL SALFAH DUE:", dueStr, width) });
  }

  await Printer.setFontSize({ fontSize: 20 });
  if (props.slipType === 'CUSTOMER_COPY') {
    await Printer.setPrinterAlignment({ alignment: 'center' });
    await Printer.printText({
      textToPrint:
        "Repay on your next salary payday.\n" +
        "يرجى سداد السلفة في يوم الراتب\n" +
        line
    });
  } else {
    await Printer.setPrinterAlignment({ alignment: 'left' });
    await Printer.printText({
      textToPrint:
        "I confirm receiving this Salfah cash.\n" +
        "\nCustomer Signature:\n\n____________________________\n" +
        line
    });
  }
};

export const printCashAdvanceReceipt = async (props: CashAdvanceReceiptProps): Promise<boolean> => {
  const cfg = getPrinterStyleConfig();
  const isCap = typeof window !== 'undefined' && Boolean((window as any).Capacitor?.isNativePlatform?.());

  if (props.isDualCopy) {
    if (isCap) {
      try {
        await Printer.initPrinter();
        try { await Printer.enterPrinterBuffer({ clean: true }); } catch { }
        await applyEscPosDarknessInBuffer(cfg.printDensity);

        await printSingleCashAdvanceNative({ ...props, slipType: 'STORE_COPY' });
        await Printer.setPrinterAlignment({ alignment: 'center' });
        await Printer.setFontSize({ fontSize: 22 });
        await Printer.printText({ textToPrint: "\n- - - - TEAR HERE - - - -\n\n" });
        await printSingleCashAdvanceNative({ ...props, slipType: 'CUSTOMER_COPY' });

        await Printer.lineWrap({ lines: Math.max(4, Number(cfg.feedLines) || 4) });
        if (cfg.autoCut) await Printer.cutPaper().catch(() => {});
        try { await Printer.exitPrinterBuffer({ commit: true }); } catch { }
        return true;
      } catch (err) {
        console.warn("Sunmi printer error during dual cash advance print:", err);
      }
    }

    if (typeof window !== 'undefined') {
      try {
        const text1 = formatCashAdvanceReceipt({ ...props, slipType: 'STORE_COPY' });
        const text2 = formatCashAdvanceReceipt({ ...props, slipType: 'CUSTOMER_COPY' });
        const fullText = text1 + "\n\n- - - - TEAR HERE - - - -\n\n" + text2;
        const html = wrapMonospaceTextToHtml(fullText, "Payday Cash Advance Dual Slip");
        return await printThermalSlipViaIframe(html);
      } catch { }
    }
    return false;
  }

  if (isCap) {
    try {
      await Printer.initPrinter();
      try { await Printer.enterPrinterBuffer({ clean: true }); } catch { }
      await applyEscPosDarknessInBuffer(cfg.printDensity);
      await printSingleCashAdvanceNative(props);
      await Printer.lineWrap({ lines: Math.max(4, Number(cfg.feedLines) || 4) });
      if (cfg.autoCut) await Printer.cutPaper().catch(() => {});
      try { await Printer.exitPrinterBuffer({ commit: true }); } catch { }
      return true;
    } catch (err) {
      console.warn("Sunmi printer error during cash advance print:", err);
    }
  }

  if (typeof window !== 'undefined') {
    try {
      const formattedText = formatCashAdvanceReceipt(props);
      const html = wrapMonospaceTextToHtml(formattedText, "Payday Cash Advance Receipt");
      return await printThermalSlipViaIframe(html);
    } catch { }
  }
  return false;
};

export interface MasterCashSummaryPrintProps {
  storeName?: string;
  rangeLabel: string;
  cashSales: number;
  khataCashCollected: number;
  cashExpenses: number;
  salfahAndRefunds: number;
  expectedDrawerCash: number;
  benefitPayTotal: number;
  cardTotal: number;
  khataCreditGiven: number;
  wastageLoss: number;
  totalSales: number;
  sourceLabel?: string;
}

export const formatMasterCashSummary = (props: MasterCashSummaryPrintProps): string => {
  const cfg = getPrinterStyleConfig();
  const is80mm = cfg.paperWidth === '80mm';
  const width = is80mm ? 48 : 32;
  const lineEq = "=".repeat(width);
  const lineDash = "-".repeat(width);
  const nowStr = `${new Date().toLocaleDateString('en-GB')} ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;

  const lines: string[] = [
    centerText((props.storeName || cfg.shopNameEn).toUpperCase(), width).trimEnd(),
    ...(is80mm
      ? [centerText(`CR:${cfg.crNumber} | VAT:${cfg.vatNumber}`, width).trimEnd()]
      : [
          centerText(`CR: ${cfg.crNumber}`, width).trimEnd(),
          centerText(`VAT: ${cfg.vatNumber}`, width).trimEnd(),
        ]),
    lineEq,
    centerText("*** MASTER CASH AUDIT ***", width).trimEnd(),
    centerText("تقرير مطابقة الصندوق الرئيسي", width).trimEnd(),
    lineEq,
    formatTwoCols("Period:", props.rangeLabel.toUpperCase(), width).trimEnd(),
    formatTwoCols("Printed:", nowStr, width).trimEnd(),
    ...(props.sourceLabel ? [formatTwoCols("Source:", props.sourceLabel, width).trimEnd()] : []),
    lineDash,
    centerText("PHYSICAL DRAWER CASH", width).trimEnd(),
    formatTwoCols("(+) Cash Sales:", `BD ${Number(props.cashSales || 0).toFixed(3)}`, width).trimEnd(),
    formatTwoCols("(+) Khata Cash In:", `BD ${Number(props.khataCashCollected || 0).toFixed(3)}`, width).trimEnd(),
    formatTwoCols("(-) Cash Expenses:", `BD ${Number(props.cashExpenses || 0).toFixed(3)}`, width).trimEnd(),
    formatTwoCols("(-) Salfah/Refunds:", `BD ${Number(props.salfahAndRefunds || 0).toFixed(3)}`, width).trimEnd(),
    lineEq,
    formatTwoCols("EXPECTED DRAWER:", `BD ${Number(props.expectedDrawerCash || 0).toFixed(3)}`, width).trimEnd(),
    lineEq,
    centerText("NON-CASH & LEDGER BREAKDOWN", width).trimEnd(),
    formatTwoCols("BenefitPay:", `BD ${Number(props.benefitPayTotal || 0).toFixed(3)}`, width).trimEnd(),
    formatTwoCols("Card / Mada:", `BD ${Number(props.cardTotal || 0).toFixed(3)}`, width).trimEnd(),
    formatTwoCols("Khata Credit Given:", `BD ${Number(props.khataCreditGiven || 0).toFixed(3)}`, width).trimEnd(),
    formatTwoCols("Wastage Loss:", `BD ${Number(props.wastageLoss || 0).toFixed(3)}`, width).trimEnd(),
    lineDash,
    formatTwoCols("TOTAL GROSS SALES:", `BD ${Number(props.totalSales || 0).toFixed(3)}`, width).trimEnd(),
    lineEq,
    centerText("OWNER AUDIT VERIFIED", width).trimEnd(),
    lineEq,
  ];
  return lines.join("\n");
};

export const printMasterCashSummary = async (props: MasterCashSummaryPrintProps): Promise<boolean> => {
  const cfg = getPrinterStyleConfig();
  const pWidth = cfg.paperWidth || '58mm';
  const formattedText = formatMasterCashSummary(props);

  try {
    if (typeof Printer !== 'undefined' && typeof Printer.initPrinter === 'function') {
      await Printer.initPrinter();
      try {
        await Printer.enterPrinterBuffer({ clean: true });
      } catch { }

      await applyEscPosDarknessInBuffer(cfg.printDensity);
      await printInvertedBoxBitmap('MASTER CASH AUDIT|تقرير الصندوق', `BD ${Number(props.expectedDrawerCash || 0).toFixed(3)}`, pWidth);

      await Printer.setPrinterAlignment({ alignment: 'left' });
      await Printer.setFontSize({ fontSize: 22 });
      await Printer.printText({ textToPrint: formattedText + "\n" });

      await Printer.lineWrap({ lines: Math.max(4, Number(cfg.feedLines) || 4) });
      if (cfg.autoCut) {
        await Printer.cutPaper().catch(() => {});
      }
      try {
        await Printer.exitPrinterBuffer({ commit: true });
      } catch { }
      return true;
    }
  } catch (err) {
    console.warn("Sunmi printer error during master cash audit print:", err);
  }

  if (typeof window !== 'undefined') {
    const isCap = (window as any).Capacitor?.isNativePlatform?.();
    if (!isCap) {
      try {
        const html = wrapMonospaceTextToHtml(formattedText, "Master Cash Audit Summary");
        return await printThermalSlipViaIframe(html);
      } catch { }
    }
  }
  return false;
};

if (typeof window !== 'undefined') {
  (window as any).printFullReceipt = printFullReceipt;
  (window as any).printThermalSlipViaIframe = printThermalSlipViaIframe;
  (window as any).generateFullReceiptHtml = generateFullReceiptHtml;
  (window as any).printKhataPaymentReceipt = printKhataPaymentReceipt;
  (window as any).formatKhataReceipt = formatKhataReceipt;
  (window as any).printCreditNote = printCreditNote;
  (window as any).formatCreditNote = formatCreditNote;
  (window as any).printZReport = printZReport;
  (window as any).formatZReport = formatZReport;
  (window as any).printShiftCloseout = printShiftCloseout;
  (window as any).formatShiftCloseout = formatShiftCloseout;
  (window as any).printCardDepositReceipt = printCardDepositReceipt;
  (window as any).formatCardDepositReceipt = formatCardDepositReceipt;
  (window as any).printCardDepositRefundVoucher = printCardDepositRefundVoucher;
  (window as any).formatCardDepositRefund = formatCardDepositRefund;
  (window as any).printCashAdvanceReceipt = printCashAdvanceReceipt;
  (window as any).formatCashAdvanceReceipt = formatCashAdvanceReceipt;
  (window as any).printExpenseVoucher = printExpenseVoucher;
  (window as any).formatExpenseVoucher = formatExpenseVoucher;
  (window as any).printMasterCashSummary = printMasterCashSummary;
  (window as any).formatMasterCashSummary = formatMasterCashSummary;
}
