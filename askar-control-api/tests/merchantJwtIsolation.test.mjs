import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deriveMerchantJwtSecret,
  signFounderJwt,
  verifyFounderJwt,
  signMerchantJwt,
  verifyMerchantJwt
} from '../src/crypto.ts';

test('Merchant JWT and Founder JWT are cryptographically isolated', async () => {
  const controlSecret = 'super-secret-founder-key-123';
  const merchantSecret = await deriveMerchantJwtSecret({ CONTROL_JWT_SECRET: controlSecret });
  assert.notEqual(merchantSecret, controlSecret);

  const merchantToken = await signMerchantJwt(
    {
      sub: 'mrc_123',
      role: 'ONBOARDING_APPLICANT',
      phone: '97333419252'
    },
    merchantSecret,
    600
  );

  const verifiedMerchant = await verifyMerchantJwt(merchantToken, merchantSecret);
  assert.equal(verifiedMerchant?.sub, 'mrc_123');
  assert.equal(verifiedMerchant?.role, 'ONBOARDING_APPLICANT');
  assert.equal(verifiedMerchant?.typ, 'MERCHANT_JWT');

  // Even if someone passes the same secret or Founder secret, verifyFounderJwt must reject Merchant JWT
  assert.equal(await verifyFounderJwt(merchantToken, merchantSecret), null);
  assert.equal(await verifyFounderJwt(merchantToken, controlSecret), null);

  // Founder JWT must be rejected by verifyMerchantJwt
  const founderToken = await signFounderJwt(
    {
      sub: 'muhdans1@gmail.com',
      role: 'FOUNDER',
      epoch: 1,
      uaHash: 'abc'
    },
    controlSecret,
    600
  );
  assert.equal(await verifyMerchantJwt(founderToken, controlSecret), null);
  assert.equal(await verifyMerchantJwt(founderToken, merchantSecret), null);

  // Tampered Merchant JWT fails signature check
  const parts = merchantToken.split('.');
  const tamperedPayload = Buffer.from(
    JSON.stringify({ sub: 'mrc_123', role: 'MERCHANT_OWNER', typ: 'MERCHANT_JWT', phone: '97333419252', exp: 9999999999 })
  ).toString('base64url');
  assert.equal(await verifyMerchantJwt(`${parts[0]}.${tamperedPayload}.${parts[2]}`, merchantSecret), null);
});
