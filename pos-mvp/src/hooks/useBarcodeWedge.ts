import { useEffect, useRef } from 'react';
import { useCartStore } from '../store/cartStore';
import { fetchProductByBarcode, lookupProductFast } from '../services/localDb';
import { classifyExplicitScanToken } from '../../shared/scanClassifier.js';

/**
 * Ultra-Speed POS Scanner Wedge Hook
 * Pillar 1: Intercepts native Android Sunmi Broadcast intents directly (< 0.1ms arrival)
 * Pillar 2: Strict Namespace Classification -> Explicit Customer/Receipt badges NEVER hit cart,
 *           and Product SKU lookup ALWAYS runs BEFORE customer phone/legacy fallback.
 */
export function useBarcodeWedge() {
  const buffer = useRef<string>('');
  const timeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastProcessedCode = useRef<string>('');
  const lastProcessedTime = useRef<number>(0);

  useEffect(() => {
    const processBarcode = async (scannedCode: string, source: 'broadcast' | 'keyboard') => {
      const cleanCode = scannedCode.trim();
      if (!cleanCode) return;

      // Deduplication guard: ignore duplicate scan of same barcode within 400ms (avoids dual trigger from broadcast + wedge)
      const now = Date.now();
      if (cleanCode === lastProcessedCode.current && (now - lastProcessedTime.current) < 400) {
        return;
      }
      lastProcessedCode.current = cleanCode;
      lastProcessedTime.current = now;

      console.log(`⚡ [UltraScan ${source}] Intercepted: ${cleanCode}`);

      // Broadcast raw hardware scan event for modals/drawers (receiving, barcode binding); stop if claimed via preventDefault()
      const notClaimed = window.dispatchEvent(
        new CustomEvent('hardware-barcode-scan', { detail: cleanCode, cancelable: true })
      );
      if (!notClaimed) {
        return;
      }

      // 1. Strict Namespace Classification (Receipts & Explicit Customer Tokens: AKC-, AKP:, /tab/, KHATA:, CUST-, UUID, NFC)
      const explicit = classifyExplicitScanToken(cleanCode);
      if (explicit.kind === 'RECEIPT_INVOICE') {
        window.dispatchEvent(new CustomEvent('receipt-barcode-scanned', { detail: cleanCode }));
        return;
      }

      if (explicit.kind === 'CUSTOMER_BADGE') {
        console.log('💳 [Customer Pass/Badge Intercepted]:', {
          reason: explicit.reason,
          extractedId: explicit.normalizedToken,
          rawCode: cleanCode
        });
        window.dispatchEvent(
          new CustomEvent('customer-barcode-scanned', {
            detail: { customerId: explicit.normalizedToken, rawCode: cleanCode }
          })
        );
        return;
      }

      // 2. Variable-weight / price Scale Barcodes (20/21/22 EAN-13) route straight to Checkout scale parser
      if (explicit.isScaleCandidate) {
        window.dispatchEvent(new CustomEvent('barcode-scan-miss', { detail: { scannedCode: cleanCode } }));
        return;
      }

      // 3. Product Lookup FIRST (RAM O(1) -> SQLite/Server) so EAN-8 / UPC-A / EAN-13 (even 29...) NEVER confuse with customers
      const fastProduct = lookupProductFast(cleanCode);
      if (fastProduct) {
        useCartStore.getState().addItem(fastProduct);
        window.dispatchEvent(new CustomEvent('barcode-scan-success', { detail: { product: fastProduct, scannedCode: cleanCode } }));
        return;
      }

      try {
        const product = await fetchProductByBarcode(cleanCode);
        if (product) {
          useCartStore.getState().addItem(product);
          window.dispatchEvent(new CustomEvent('barcode-scan-success', { detail: { product, scannedCode: cleanCode } }));
          return;
        }
      } catch (err) {
        console.error('Barcode lookup fallback failed', err);
      }

      // 4. Only on confirmed Product miss: forward to miss handler (checks existing customer phone/29-pass before Quick Add)
      window.dispatchEvent(new CustomEvent('barcode-scan-miss', { detail: { scannedCode: cleanCode } }));
    };

    // 1. Native Sunmi Android Broadcast Receiver Listener (0.1ms arrival)
    const handleSunmiBroadcast = (e: Event) => {
      const customEvent = e as CustomEvent;
      const barcode = customEvent.detail?.barcode || customEvent.detail;
      if (typeof barcode === 'string') {
        const clean = barcode.trim();
        // Ignore NFC UID scans (handled separately by useNfcReader)
        // ONLY ignore if it looks like a hex NFC UID (e.g. "04:75:58:34:D7:2A:81"), NEVER URLs or KHATA codes!
        if (clean.includes(':') && !clean.startsWith('http://') && !clean.startsWith('https://') && !clean.toUpperCase().startsWith('KHATA:')) {
          if (/^([0-9a-f]{2}:){3,9}[0-9a-f]{2}$/i.test(clean)) {
            return;
          }
        }
        processBarcode(clean, 'broadcast');
      }
    };
    window.addEventListener('sunmiBarcodeScan', handleSunmiBroadcast);

    // 2. High-speed USB / Laser Keyboard Wedge Listener
    const handleKeyDown = (e: KeyboardEvent) => {
      // 1. Password and security PIN fields must never capture keystrokes
      if (
        (e.target instanceof HTMLInputElement && e.target.type === 'password') ||
        (e.target instanceof HTMLElement && e.target.getAttribute('data-prevent-scanner') === 'true')
      ) {
        return;
      }

      const isInput = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;

      // 2. Intercept hardware terminator (Enter or Tab key)
      const isTerminator =
        e.key === 'Enter' ||
        e.keyCode === 13 ||
        e.code === 'Enter' ||
        e.code === 'NumpadEnter' ||
        e.key === 'Tab' ||
        e.keyCode === 9;

      if (isTerminator) {
        if (timeout.current) clearTimeout(timeout.current);
        const scannedCode = buffer.current.trim();
        buffer.current = '';

        if (scannedCode.length >= 2) {
          e.preventDefault();
          e.stopPropagation();
          if (isInput && e.target instanceof HTMLInputElement) {
            // Strip the scanned barcode from input if it was typed into an active search/form field
            if (e.target.value.endsWith(scannedCode) || e.target.value === scannedCode) {
              e.target.value = e.target.value.replace(scannedCode, '').trim();
            }
          }
          processBarcode(scannedCode, 'keyboard');
          return;
        }
        return;
      }

      // 3. Accumulate hardware keystrokes (ignoring Shift/Ctrl/Alt modifiers)
      if (e.key && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        buffer.current += e.key;
      }

      // 4. Sliding window timeout (500ms):
      // On Android POS terminals, WebView event dispatching inter-character delays can reach 70-120ms.
      // 500ms allows fast scanner bursts without premature buffer truncation.
      // If no terminator is configured on the physical scanner, flush after 500ms if buffer >= 4 digits!
      if (timeout.current) clearTimeout(timeout.current);
      timeout.current = setTimeout(() => {
        const potentialCode = buffer.current.trim();
        buffer.current = '';
        if (potentialCode.length >= 2 && !isInput) {
          processBarcode(potentialCode, 'keyboard');
        }
      }, 500);
    };

    window.addEventListener('keydown', handleKeyDown);

    return () => {
      window.removeEventListener('sunmiBarcodeScan', handleSunmiBroadcast);
      window.removeEventListener('keydown', handleKeyDown);
      if (timeout.current) clearTimeout(timeout.current);
    };
  }, []);
}

