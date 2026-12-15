import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('Edge API & Vercel Portal CORS allowlists permit all headers emitted by CustomerTab and APK clients', () => {
  const edgeIndex = fs.readFileSync(new URL('../../askar-edge-api/src/index.ts', import.meta.url), 'utf8');
  const vercelApi = fs.readFileSync(new URL('../api/server.js', import.meta.url), 'utf8');

  const requiredHeaders = [
    'Content-Type',
    'Authorization',
    'x-khata-pin',
    'x-khata-token',
    'x-khata-customer-id',
    'x-khata-device-token',
    'x-khata-phone-locked',
    'Cache-Control',
    'Pragma',
    'Expires'
  ];

  for (const h of requiredHeaders) {
    assert.ok(edgeIndex.includes(h), `Edge CORS allowHeaders must include ${h}`);
    assert.ok(vercelApi.includes(h), `Vercel Access-Control-Allow-Headers must include ${h}`);
  }
});
