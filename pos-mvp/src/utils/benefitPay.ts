/**
 * Bahrain BenefitPay Fawri+ Dynamic QR Code Payload Generator & Configuration Engine
 * Standardized to EMVCo Merchant-Presented Mode (MPM) QRCPS specifications
 * as enforced by the Central Bank of Bahrain (CBB) & The BENEFIT Company.
 *
 * Supports both:
 * 1. Merchant Accounts (Corporate Fawri+ QR with Merchant ID & Terminal ID)
 * 2. Mobile Fawri+ / IBAN Accounts (Direct phone number / IBAN settlement for SME & Sole Proprietorships)
 */

import { getManagerPin } from './authUtils';
import { getApiBaseUrl } from './apiConfig';
import {
  type BenefitPayConfig,
  DEFAULT_BENEFIT_CONFIG,
  formatEMVCoTag,
  calculateEMVCoCRC16,
  generateBenefitPayCore,
} from '../../../packages/shared-math/benefitPay';

export {
  type BenefitPayConfig,
  DEFAULT_BENEFIT_CONFIG,
  formatEMVCoTag,
  calculateEMVCoCRC16,
};

/**
 * Retrieve cached BenefitPay configuration from localStorage with safe fallback
 */
export const getStoredBenefitPayConfig = (): BenefitPayConfig => {
  if (typeof window === 'undefined') return DEFAULT_BENEFIT_CONFIG;
  try {
    const raw = localStorage.getItem('benefitpay_config');
    if (raw) {
      const parsed = JSON.parse(raw);
      const clean = (parsed && parsed.config) ? { ...parsed, ...parsed.config } : parsed;
      delete clean.config;
      delete clean.success;
      return { ...DEFAULT_BENEFIT_CONFIG, ...clean };
    }
    // Backward compatibility with legacy key
    const legacyMerchantId = localStorage.getItem('benefitpay_merchant_id');
    if (legacyMerchantId) {
      return { ...DEFAULT_BENEFIT_CONFIG, merchantId: legacyMerchantId };
    }
  } catch (e) {
    console.warn('Error reading BenefitPay config:', e);
  }
  return DEFAULT_BENEFIT_CONFIG;
};

/**
 * Broadcast configuration update across all open tabs, windows, and dual screens
 */
export const broadcastBenefitPayConfig = (config: BenefitPayConfig) => {
  if (typeof window === 'undefined') return;
  try {
    const ch1 = new BroadcastChannel('sunmi_dual_screen');
    ch1.postMessage({ type: 'BENEFIT_PAY_CONFIG_UPDATED', config });
    ch1.close();

    const ch2 = new BroadcastChannel('askar_customer_display_channel');
    ch2.postMessage({ type: 'BENEFIT_PAY_CONFIG_UPDATED', config });
    ch2.close();
  } catch (e) {
    console.warn('BroadcastChannel error:', e);
  }
  window.dispatchEvent(new CustomEvent('benefitpay_config_updated', { detail: config }));
};

/**
 * Save configuration to localStorage, broadcast to fleet, and sync to master server
 */
export const saveStoredBenefitPayConfig = async (
  updated: Partial<BenefitPayConfig>,
  apiBase?: string
): Promise<BenefitPayConfig> => {
  const current = getStoredBenefitPayConfig();
  const merged: BenefitPayConfig = {
    ...current,
    ...updated,
    updatedAt: new Date().toISOString(),
  };

  if (typeof window !== 'undefined') {
    localStorage.setItem('benefitpay_config', JSON.stringify(merged));
    localStorage.setItem('benefitpay_merchant_id', merged.merchantId);
    broadcastBenefitPayConfig(merged);
  }

  // Synchronize with master backend server / Cloudflare Edge API
  const targetApi = apiBase || getApiBaseUrl();

  try {
    const res = await fetch(`${targetApi}/api/config/benefit-account`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-manager-pin': getManagerPin(),
        'x-pos-client': 'pos-register',
      },
      body: JSON.stringify(merged),
      signal: AbortSignal.timeout(4000),
    });
    if (res.ok) {
      const data = await res.json();
      const clean = (data && data.config) ? data.config : data;
      if (clean && typeof clean === 'object') {
        const finalized = { ...DEFAULT_BENEFIT_CONFIG, ...clean };
        delete (finalized as any).config;
        delete (finalized as any).success;
        if (typeof window !== 'undefined') {
          localStorage.setItem('benefitpay_config', JSON.stringify(finalized));
        }
        return finalized;
      }
    }
  } catch (err) {
    console.warn('Failed to sync BenefitPay config to backend server:', err);
  }

  return merged;
};

/**
 * Fetch latest BenefitPay configuration from backend server and update cache
 */
export const fetchBenefitPayConfig = async (apiBase?: string): Promise<BenefitPayConfig> => {
  const targetApi = apiBase || getApiBaseUrl();

  try {
    const res = await fetch(`${targetApi}/api/config/benefit-account`, {
      headers: {
        'x-pos-client': 'pos-register',
      },
      signal: AbortSignal.timeout(4000),
    });
    if (res.ok) {
      const data = await res.json();
      if (data && typeof data === 'object') {
        const raw = (data as any).config || data;
        const clean = { ...raw };
        delete clean.config;
        delete clean.success;
        if (clean.merchantId || clean.mobileNumber || clean.iban) {
          const merged = { ...DEFAULT_BENEFIT_CONFIG, ...clean };
          if (typeof window !== 'undefined') {
            localStorage.setItem('benefitpay_config', JSON.stringify(merged));
            if (clean.merchantId) localStorage.setItem('benefitpay_merchant_id', clean.merchantId);
          }
          return merged;
        }
      }
    }
  } catch (e) {
    // Graceful offline fallback to cached config
  }
  return getStoredBenefitPayConfig();
};

/**
 * Format a standard EMVCo Tag-Length-Value (TLV) segment
 */
export const generateBenefitPayPayload = (
  amount: number,
  invoiceNo: string,
  configOrMerchant?: BenefitPayConfig | string,
  formatOverride?: 'BENEFIT_JSON' | 'RAW_IBAN' | 'EMV_MERCHANT'
): string => {
  let config: BenefitPayConfig;
  if (!configOrMerchant) {
    config = getStoredBenefitPayConfig();
  } else if (typeof configOrMerchant === 'string') {
    config = { ...getStoredBenefitPayConfig(), merchantId: configOrMerchant };
  } else {
    config = configOrMerchant;
  }
  return generateBenefitPayCore(amount, invoiceNo, config, formatOverride);
};

/**
 * Direct BenefitPay Fawri+ IBAN payload
 */
export const generateFawriIbanPayload = (config?: BenefitPayConfig): string => {
  const cfg = config || getStoredBenefitPayConfig();
  const cleanIban = (cfg.iban || '').replace(/\s+/g, '').toUpperCase();
  return JSON.stringify({ iban: cleanIban || 'BH77SBIN02740045310001' });
};

/**
 * Raw IBAN string for direct copy / general banking apps
 */
export const generateFawriRawIban = (config?: BenefitPayConfig): string => {
  const cfg = config || getStoredBenefitPayConfig();
  return (cfg.iban || '').replace(/\s+/g, '').toUpperCase() || 'BH77SBIN02740045310001';
};

/**
 * Legacy Fawri string (backward compatibility)
 */
export const generateFawriRawString = (
  _amount?: number,
  _invoiceNo?: string,
  config?: BenefitPayConfig
): string => {
  return generateFawriIbanPayload(config);
};

export default generateBenefitPayPayload;
