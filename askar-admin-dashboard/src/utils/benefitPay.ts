/**
 * Bahrain BenefitPay Fawri+ Dynamic QR Code Payload Generator & Configuration Engine
 * Delegates core EMVCo / Fawri+ math to packages/shared-math/benefitPay.ts.
 */
export {
  type BenefitPayConfig,
  DEFAULT_BENEFIT_CONFIG,
  formatEMVCoTag,
  calculateEMVCoCRC16,
  generateBenefitPayCore as generateBenefitPayPayload,
} from '../../../packages/shared-math/benefitPay';
