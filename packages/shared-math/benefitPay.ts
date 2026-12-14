/**
 * Shared Bahrain BenefitPay Fawri+ Dynamic QR Code Payload Generator & Configuration Engine.
 * Single source of truth for pos-mvp and askar-admin-dashboard.
 * Standardized to EMVCo Merchant-Presented Mode (MPM) QRCPS specifications (CBB / BENEFIT).
 */

export interface BenefitPayConfig {
  accountType: 'MERCHANT' | 'MOBILE_FAWRI';
  merchantId: string;
  merchantName: string;
  mobileNumber: string;
  iban: string;
  cprOrCr: string;
  branchId: string;
  notes: string;
  updatedAt?: string;
}

export const DEFAULT_BENEFIT_CONFIG: BenefitPayConfig = {
  accountType: 'MOBILE_FAWRI',
  merchantId: '97300182',
  merchantName: 'layali sbi',
  mobileNumber: '+973 33843855',
  iban: 'BH77SBIN02740045310001',
  cprOrCr: '790614189',
  branchId: 'MAIN-01',
  notes: 'Scan with BenefitPay app to pay directly via Fawri+',
  updatedAt: new Date().toISOString(),
};

export const formatEMVCoTag = (tag: string, value: string): string => {
  if (!value) return '';
  const len = String(value.length).padStart(2, '0');
  return `${tag}${len}${value}`;
};

/**
 * Calculate EMVCo QRCPS standard 16-bit Cyclic Redundancy Check (CRC-16-CCITT).
 * Polynomial: 0x1021 (X^16 + X^12 + X^5 + 1), Initial value: 0xFFFF.
 */
export const calculateEMVCoCRC16 = (payload: string): string => {
  let crc = 0xFFFF;
  for (let i = 0; i < payload.length; i++) {
    crc ^= (payload.charCodeAt(i) << 8);
    for (let j = 0; j < 8; j++) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xFFFF;
      } else {
        crc = (crc << 1) & 0xFFFF;
      }
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
};

export const generateBenefitPayCore = (
  amount: number,
  invoiceNo: string,
  config: BenefitPayConfig,
  formatOverride?: 'BENEFIT_JSON' | 'RAW_IBAN' | 'EMV_MERCHANT'
): string => {
  const isDynamic = typeof amount === 'number' && amount > 0;
  const formattedAmount = isDynamic ? Number(amount).toFixed(3) : '0.000';
  const cleanInvoice = (invoiceNo || `INV-${Date.now().toString().slice(-6)}`).trim();

  const cleanIban = (config.iban || '').replace(/\s+/g, '').toUpperCase();

  if (formatOverride === 'RAW_IBAN') {
    return cleanIban || 'BH77SBIN02740045310001';
  }

  if (formatOverride === 'BENEFIT_JSON' || (config.accountType === 'MOBILE_FAWRI' && formatOverride !== 'EMV_MERCHANT')) {
    if (cleanIban && cleanIban.startsWith('BH')) {
      return JSON.stringify({ iban: cleanIban });
    }
    let cleanMobile = (config.mobileNumber || '').replace(/[^\d]/g, '');
    if (cleanMobile.length === 8 && !cleanMobile.startsWith('973')) {
      cleanMobile = `973${cleanMobile}`;
    }
    if (cleanMobile) {
      return JSON.stringify({ mobile: cleanMobile });
    }
  }

  let emv = formatEMVCoTag('00', '01');
  emv += formatEMVCoTag('01', isDynamic ? '12' : '11');

  let sub26 = '';
  sub26 += formatEMVCoTag('00', 'bh.benefit');

  const cleanMerchant = (config.merchantId || '97300182').replace(/[^\w-]/g, '').trim();
  sub26 += formatEMVCoTag('01', cleanMerchant || '97300182');

  const branch = (config.branchId || 'POS-01').trim();
  if (branch) {
    sub26 += formatEMVCoTag('02', branch);
  }
  if (cleanIban) {
    sub26 += formatEMVCoTag('03', cleanIban);
  }
  emv += formatEMVCoTag('26', sub26);

  emv += formatEMVCoTag('52', '5411');
  emv += formatEMVCoTag('53', '048');

  if (isDynamic) {
    emv += formatEMVCoTag('54', formattedAmount);
  }

  emv += formatEMVCoTag('58', 'BH');

  const rawName = (config.merchantName || 'layali sbi').trim();
  const safeName = rawName.replace(/[^\x20-\x7E]/g, '').trim() || 'ASKAR SUPERMARKET';
  emv += formatEMVCoTag('59', safeName.slice(0, 25));
  emv += formatEMVCoTag('60', 'ASKAR');

  let sub62 = '';
  const cleanInv = cleanInvoice.slice(0, 20);
  if (cleanInv) {
    sub62 += formatEMVCoTag('01', cleanInv);
    sub62 += formatEMVCoTag('05', cleanInv);
  }
  if (branch) {
    sub62 += formatEMVCoTag('07', branch.slice(0, 10));
  }
  if (sub62) {
    emv += formatEMVCoTag('62', sub62);
  }

  emv += '6304';
  emv += calculateEMVCoCRC16(emv);
  return emv;
};
