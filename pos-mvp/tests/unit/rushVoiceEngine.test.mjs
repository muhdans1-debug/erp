import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import voiceRoutes from '../../routes/voice.js';
import {
  VOICE_PACK_VERSION,
  buildWelcomeText,
  buildThankYouText,
  cleanSpokenName,
  extractFirstName
} from '../../services/voiceSynth.js';
import {
  buildCustomerCardIndex,
  findCustomerFast,
  normalizeCardToken
} from '../../src/utils/customerFastIndex.ts';
import { computeTrimmedBoundsFromSamples } from '../../src/utils/pcmTrim.ts';

test('Rush sentences & name sanitization', () => {
  assert.equal(VOICE_PACK_VERSION, 'v2-rush');
  assert.equal(cleanSpokenName('Aaaaaa'), '');
  assert.equal(extractFirstName('Malik Salman (VIP) #99'), 'Malik');
  assert.equal(buildWelcomeText('Malik Salman', 'rush'), 'Welcome, Malik!');
  assert.equal(buildWelcomeText('', 'rush'), 'Welcome back!');
  assert.equal(buildThankYouText('', 'SALE', 'rush'), 'Thank you!');
  assert.equal(buildThankYouText('Malik Salman', 'SALE', 'rush'), 'Thank you, Malik!');
  assert.equal(buildThankYouText('', 'KHATA_PAYMENT', 'rush'), 'Payment received, thank you!');
  assert.equal(buildThankYouText('Malik Salman', 'KHATA_PAYMENT', 'rush'), 'Thank you, Malik!');
  assert.equal(buildThankYouText('', 'ASKAR', 'rush'), 'Settled, thank you!');
});

test('O(1) CustomerFastIndex handles cardUid, nfcCardId, snake_case nfc_card_id & rush lookup volume', () => {
  const synthCustomers = [
    { id: 'c1', name: 'Malik Salman', cardUid: 'AA:BB:CC:01', phone: '+973 39001122', cpr: '880101123' },
    { id: 'c2', name: 'Ashraf Ali', nfcCardId: '11223344', phone: '33445566' },
    { id: 'c3', name: 'Tariq Mahmood', nfc_card_id: 'DE-AD-BE-EF', cpr: '910202456' }
  ];
  for (let i = 4; i <= 1000; i++) {
    synthCustomers.push({ id: `c${i}`, name: `Customer ${i}`, nfc_card_id: `CARD${i}` });
  }

  buildCustomerCardIndex(synthCustomers);

  assert.equal(normalizeCardToken('CUST-c1'), 'c1');
  assert.equal(findCustomerFast('aabbcc01')?.id, 'c1');
  assert.equal(findCustomerFast('11:22:33:44')?.id, 'c2');
  assert.equal(findCustomerFast('DEADBEEF')?.id, 'c3');
  assert.equal(findCustomerFast('39001122')?.id, 'c1');
  assert.equal(findCustomerFast('910202456')?.id, 'c3');

  const t0 = performance.now();
  for (let i = 0; i < 1000; i++) {
    const hit = findCustomerFast(`CARD${(i % 900) + 10}`);
    assert.ok(hit);
  }
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 25, `1000 O(1) lookups took ${elapsedMs.toFixed(2)}ms`);
});

test('Fastify voice manifest & rush clips respond 200 audio/mpeg with bundled cache', async () => {
  const app = Fastify();
  await app.register(voiceRoutes);

  const m = await app.inject({ method: 'GET', url: '/api/voice/manifest' });
  assert.equal(m.statusCode, 200);
  const manifest = m.json();
  assert.equal(manifest.version, 'v2-rush');
  assert.ok(manifest.count >= 157, `Expected >= 157 speakable customer clips, got ${manifest.count}`);

  // Verify Thomas Nass has protected custom bundled voices active
  const thomasId = 'b05b9ecb-7278-400c-a9fb-adde7075c348';
  const thomasEntry = manifest.items[thomasId];
  assert.ok(thomasEntry, 'Thomas Nass must exist in voice manifest');
  assert.equal(thomasEntry.isCustom, true);
  assert.match(thomasEntry.welcomeHash, /^custom:/);
  assert.match(thomasEntry.thankYouHash, /^custom:/);
  assert.ok(thomasEntry.welcomeUrl.startsWith(`/voices/custom/welcome/${thomasId}.mp3`));
  assert.ok(thomasEntry.thankYouUrl.startsWith(`/voices/custom/thankyou/${thomasId}.mp3`));

  const thomasWelcome = await app.inject({ method: 'GET', url: `/api/voice/clip/welcome/${thomasId}` });
  assert.equal(thomasWelcome.statusCode, 200);
  assert.equal(thomasWelcome.headers['x-voice-custom'], 'true');
  assert.equal(thomasWelcome.headers['x-voice-source'], 'custom-bundled');
  assert.equal(thomasWelcome.rawPayload.length, 23473);

  const thomasThankYou = await app.inject({ method: 'GET', url: `/api/voice/clip/thankyou/${thomasId}` });
  assert.equal(thomasThankYou.statusCode, 200);
  assert.equal(thomasThankYou.headers['x-voice-custom'], 'true');
  assert.equal(thomasThankYou.rawPayload.length, 19712);

  // Khata falls back to Thomas's custom thankyou voice when no separate khata override exists
  const thomasKhata = await app.inject({ method: 'GET', url: `/api/voice/clip/khata/${thomasId}` });
  assert.equal(thomasKhata.statusCode, 200);
  assert.equal(thomasKhata.headers['x-voice-custom'], 'true');
  assert.equal(thomasKhata.rawPayload.length, 19712);

  const standardId = Object.keys(manifest.items).find(
    (id) => id !== thomasId && !manifest.items[id].isCustom && manifest.items[id].cachedWelcome && manifest.items[id].cachedThankYou
  );
  assert.ok(standardId, 'At least one standard customer clip should have cached welcome & thankyou assets');

  const wClip = await app.inject({ method: 'GET', url: `/api/voice/clip/welcome/${standardId}` });
  assert.equal(wClip.statusCode, 200);
  assert.equal(wClip.headers['content-type'], 'audio/mpeg');

  const tClip = await app.inject({ method: 'GET', url: `/api/voice/clip/thankyou/${standardId}` });
  assert.equal(tClip.statusCode, 200);
  assert.equal(tClip.headers['content-type'], 'audio/mpeg');
  assert.ok(tClip.rawPayload.length < 22000, `Short thankyou MP3 should stay compact (${tClip.rawPayload.length} bytes)`);

  // Verify runtime upload + manifest hash update + delete revert flow on a non-Thomas customer
  const sampleMp3 = fs.readFileSync(path.resolve('public', 'voices', 'custom', 'welcome', `${thomasId}.mp3`));
  const fakeModifiedMp3 = Buffer.concat([sampleMp3, Buffer.from('TEST_OVERRIDE_BYTES')]);
  const postRes = await app.inject({
    method: 'POST',
    url: `/api/voice/custom/welcome/${standardId}`,
    payload: { audioBase64: fakeModifiedMp3.toString('base64') }
  });
  assert.equal(postRes.statusCode, 200);
  const postBody = postRes.json();
  assert.equal(postBody.success, true);
  assert.equal(postBody.source, 'custom-runtime');

  const runtimeClip = await app.inject({ method: 'GET', url: `/api/voice/clip/welcome/${standardId}` });
  assert.equal(runtimeClip.statusCode, 200);
  assert.equal(runtimeClip.headers['x-voice-source'], 'custom-runtime');
  assert.equal(runtimeClip.rawPayload.length, fakeModifiedMp3.length);

  const delRes = await app.inject({
    method: 'DELETE',
    url: `/api/voice/custom/welcome/${standardId}`
  });
  assert.equal(delRes.statusCode, 200);
  assert.equal(delRes.json().removed, true);

  await app.close();
});

test('PCM silence trimmer strips leading and trailing dead air accurately', () => {
  const sampleRate = 24000;
  // Simulate 0.30s leading silence + 0.70s spoken speech + 1.20s trailing silence = 2.20s container
  const samples = new Float32Array(Math.round(sampleRate * 2.2));
  const speechStart = Math.round(sampleRate * 0.30);
  const speechEnd = Math.round(sampleRate * 1.00);
  for (let i = speechStart; i < speechEnd; i++) {
    samples[i] = 0.25 * Math.sin(i * 0.05);
  }
  const bounds = computeTrimmedBoundsFromSamples(samples, sampleRate);
  assert.ok(bounds.offsetSec >= 0.28 && bounds.offsetSec <= 0.31, `Expected offset ~0.292s, got ${bounds.offsetSec}`);
  assert.ok(bounds.durationSec >= 0.68 && bounds.durationSec <= 0.76, `Expected duration ~0.73s, got ${bounds.durationSec}`);
});
