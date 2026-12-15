/**
 * GS1 / EAN-13 Supermarket Scale & Deli Barcode Utilities
 *
 * Supermarket weighing scales (Bizerba, Mettler Toledo, Avery Berkel, Digi, Teraoka)
 * generate in-store price-embedded or weight-embedded 13-digit EAN-13 barcodes.
 *
 * EAN-13 In-Store Variable Measure Format:
 * - Digits 1-2 (Index 0-1): In-store prefix:
 *     - '20': In-store variable measure (price-embedded)
 *     - '21': Price-embedded barcode
 *     - '22': Weight-embedded barcode (grams)
 * - Digits 3-7 (Index 2-6): 5-digit PLU (Item Code), e.g. "00101"
 * - Digits 8-12 (Index 7-11): 5-digit Value (Price in fils or Weight in grams)
 * - Digit 13 (Index 12): Modulo-10 checksum digit
 */

/**
 * Standard GS1 / EAN-13 Modulo-10 Checksum Calculation
 */
export function computeEan13Checksum(digits12) {
  const str = String(digits12 || '');
  if (str.length !== 12) return 0;
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    const digit = parseInt(str[i], 10);
    // In EAN-13: Odd indices (0, 2, 4...) have weight 1; Even indices (1, 3, 5...) have weight 3
    sum += (i % 2 === 0) ? digit : digit * 3;
  }
  const mod = sum % 10;
  return mod === 0 ? 0 : 10 - mod;
}

/**
 * Generates an in-store EAN-13 Variable Measure Barcode
 * @param {'20' | '22'} prefix '20' for price (fils) or '22' for weight (grams)
 * @param {string | number} plu 5-digit PLU
 * @param {number} val Weight in kg or Price in BHD
 * @param {number} decimals Currency/weight decimals (default 3 for BHD & KG)
 */
export function generateScaleEan13(prefix, plu, val, decimals = 3) {
  const pfx = prefix === '20' ? '20' : '22';
  const numericPlu = parseInt(String(plu).replace(/\D/g, '') || '1', 10);
  const pluStr = String(numericPlu).padStart(5, '0').slice(-5);
  const multiplier = Math.pow(10, decimals);
  const intVal = Math.max(0, Math.round(val * multiplier));
  const valStr = String(intVal).padStart(5, '0').slice(-5);
  const first12 = `${pfx}${pluStr}${valStr}`;
  const checksum = computeEan13Checksum(first12);
  const barcode = `${first12}${checksum}`;
  return {
    barcode,
    formattedVal: Number(val).toFixed(decimals),
    numericPlu
  };
}

/**
 * Detects and parses standard 13-digit price-embedded or weight-embedded scale barcodes
 * @param {string} barcode Raw scanned barcode string
 * @param {number} currencyDecimals Number of decimal places (default: 3 for Bahrain BHD)
 */
export function parseScaleBarcode(barcode, currencyDecimals = 3) {
  const clean = String(barcode || '').trim();

  // Must be exactly 13 digits
  if (!/^\d{13}$/.test(clean)) {
    return { isScaleBarcode: false, rawBarcode: clean };
  }

  // Detect in-store variable measure prefix (20, 21, 22)
  const prefix = clean.slice(0, 2);
  if (!['20', '21', '22'].includes(prefix)) {
    return { isScaleBarcode: false, rawBarcode: clean };
  }

  // Extract 5-digit PLU (Characters at index 2 to 6 inclusive)
  const plu = clean.slice(2, 7);
  const numericPlu = parseInt(plu, 10);

  // Extract remaining 5 characters before final checksum (Characters at index 7 to 11 inclusive)
  const rawDigits = clean.slice(7, 12);
  const rawValue = parseInt(rawDigits, 10);

  // Extract final checksum digit (Index 12)
  const checksum = clean.charAt(12);

  // Prefix 22 is typically weight-embedded (grams); 21 and 20 are price-embedded
  const type = prefix === '22' ? 'WEIGHT' : 'PRICE';

  const divisor = Math.pow(10, currencyDecimals);
  const extractedValue = Number((rawValue / divisor).toFixed(currencyDecimals));

  return {
    isScaleBarcode: true,
    rawBarcode: clean,
    prefix,
    plu,
    numericPlu,
    type,
    rawDigits,
    extractedValue,
    formattedValue: extractedValue.toFixed(currencyDecimals),
    checksum,
  };
}
