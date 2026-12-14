import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import { verifySignedCommandEnvelope } from '../../services/controlCommandExecutor.js';

function signEnvelope(privateKey, fields) {
  const canonical = `${fields.id}|${fields.storeId}|${fields.commandType}|${fields.nonce}|${fields.issuedAt}|${fields.expiresAt}|${fields.payloadJson}`;
  const sig = crypto.sign(null, Buffer.from(canonical, 'utf8'), privateKey);
  return { ...fields, signatureB64: sig.toString('base64') };
}

test('verifySignedCommandEnvelope validates Ed25519 kid rotation, rejects unknown kids, tampered payloads, and replays', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

  const baseCmd = {
    id: 'cmd_test_1',
    kid: 'k2',
    storeId: 'store_askar_01',
    commandType: 'RUN_FINANCIAL_PROOF',
    nonce: `nonce_${Date.now()}_1`,
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    payloadJson: JSON.stringify({ trigger: 'test' })
  };

  const signed = signEnvelope(privateKey, baseCmd);

  // Unknown kid rejected
  assert.equal(verifySignedCommandEnvelope(signed), false);

  // Valid rotated kid passes once
  assert.equal(verifySignedCommandEnvelope(signed, { k2: pubPem }), true);

  // Replay of same nonce rejected
  assert.equal(verifySignedCommandEnvelope(signed, { k2: pubPem }), false);

  // Tampered payload rejected
  const tampered = {
    ...signed,
    nonce: `nonce_${Date.now()}_2`,
    payloadJson: JSON.stringify({ trigger: 'tampered' })
  };
  assert.equal(verifySignedCommandEnvelope(tampered, { k2: pubPem }), false);
});
