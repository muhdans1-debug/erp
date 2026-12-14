import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_BENEFIT_CONFIG,
  calculateEMVCoCRC16,
  generateBenefitPayCore,
} from '../../../packages/shared-math/benefitPay.ts';

test('shared BenefitPay core generates valid Fawri+ JSON and EMVCo CRC16 payloads', () => {
  const jsonPayload = generateBenefitPayCore(1.25, 'INV-100', DEFAULT_BENEFIT_CONFIG, 'BENEFIT_JSON');
  assert.equal(jsonPayload, JSON.stringify({ iban: 'BH77SBIN02740045310001' }));

  const emvPayload = generateBenefitPayCore(2.5, 'INV-100', DEFAULT_BENEFIT_CONFIG, 'EMV_MERCHANT');
  assert.ok(emvPayload.startsWith('000201010212'));
  assert.ok(emvPayload.includes('54052.500'));
  const bodyWithoutCrc = emvPayload.slice(0, -4);
  const crc = emvPayload.slice(-4);
  assert.equal(calculateEMVCoCRC16(bodyWithoutCrc), crc);
});
