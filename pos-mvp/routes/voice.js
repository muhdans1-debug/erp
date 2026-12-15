import fs from 'fs';
import path from 'path';
import { db } from '../db.js';
import {
  PRIMARY_VOICE_PERSONA,
  VOICE_PACK_VERSION,
  POS_ROOT_DIR,
  cleanSpokenName,
  computeNameHash,
  ensureCustomerClip,
  extractFirstName,
  removeCustomCustomerClip,
  resolveCustomCustomerClip,
  resolveVoiceDirs,
  saveCustomCustomerClip
} from '../services/voiceSynth.js';

function broadcastVoiceUpdated(fastify, payload) {
  try {
    const clients = fastify.websocketServer?.clients;
    if (!clients) return 0;
    const msg = JSON.stringify({
      type: 'VOICE_PACK_UPDATED',
      timestamp: Date.now(),
      ...payload
    });
    let count = 0;
    for (const client of clients) {
      if (client.readyState === 1) {
        client.send(msg);
        count++;
      }
    }
    return count;
  } catch {
    return 0;
  }
}

function decodeBase64Audio(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const idx = raw.indexOf(',');
  const b64 = idx >= 0 ? raw.slice(idx + 1) : raw;
  const buf = Buffer.from(b64.trim(), 'base64');
  return buf.length > 512 ? buf : null;
}

export default async function voiceRoutes(fastify) {
  /**
   * GET /api/voice/manifest
   * Returns merged bundled + runtime + custom override customer voice manifest.
   */
  fastify.get('/api/voice/manifest', async (_request, reply) => {
    const baseDir = POS_ROOT_DIR;
    const { bundledDir, distBundledDir, runtimeDir } = resolveVoiceDirs(baseDir);

    let bundledItems = {};
    for (const dir of [distBundledDir, bundledDir]) {
      const manifestPath = path.join(dir, 'manifest.json');
      if (fs.existsSync(manifestPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
          if (parsed?.items && parsed?.version === VOICE_PACK_VERSION) {
            bundledItems = parsed.items;
            break;
          }
        } catch { }
      }
    }

    const customers = await db.orm.Customer.all();
    const items = {};
    for (const c of customers) {
      if (!c?.id) continue;
      const id = String(c.id);
      const spoken = cleanSpokenName(c.name);
      const customWelcome = resolveCustomCustomerClip({ customerId: id, kind: 'welcome', baseDir });
      const customThankYou = resolveCustomCustomerClip({ customerId: id, kind: 'thankyou', baseDir });
      const customKhata = resolveCustomCustomerClip({ customerId: id, kind: 'khata', baseDir });

      if (!spoken && !customWelcome && !customThankYou) continue;

      const ttsHash = spoken ? computeNameHash(c.name, 'rush') : 'custom';
      const bundledEntry = bundledItems[id];
      const bundledTtsMatch = bundledEntry?.nameHash === ttsHash;
      const runtimeWelcome = path.join(runtimeDir, 'welcome', `${id}.mp3`);
      const runtimeThankYou = path.join(runtimeDir, 'thankyou', `${id}.mp3`);

      const welcomeHash = customWelcome ? customWelcome.nameHash : ttsHash;
      const thankYouHash = customThankYou ? customThankYou.nameHash : ttsHash;
      const compositeHash = (customWelcome || customThankYou)
        ? `custom:${welcomeHash}:${thankYouHash}`
        : ttsHash;

      const welcomeUrl = customWelcome
        ? (customWelcome.tier === 'bundled' || customWelcome.tier === 'dist'
            ? `/voices/custom/welcome/${id}.mp3?v=${encodeURIComponent(welcomeHash)}`
            : `/api/voice/clip/welcome/${id}?v=${encodeURIComponent(welcomeHash)}`)
        : (bundledTtsMatch
            ? `/voices/welcome/${id}.mp3?v=${ttsHash}`
            : `/api/voice/clip/welcome/${id}?v=${ttsHash}`);

      const thankYouUrl = customThankYou
        ? (customThankYou.tier === 'bundled' || customThankYou.tier === 'dist'
            ? `/voices/custom/thankyou/${id}.mp3?v=${encodeURIComponent(thankYouHash)}`
            : `/api/voice/clip/thankyou/${id}?v=${encodeURIComponent(thankYouHash)}`)
        : (bundledTtsMatch
            ? `/voices/thankyou/${id}.mp3?v=${ttsHash}`
            : `/api/voice/clip/thankyou/${id}?v=${ttsHash}`);

      const khataHash = customKhata ? customKhata.nameHash : thankYouHash;
      const khataUrl = customKhata
        ? (customKhata.tier === 'bundled' || customKhata.tier === 'dist'
            ? `/voices/custom/${customKhata.matchedKind}/${id}.mp3?v=${encodeURIComponent(khataHash)}`
            : `/api/voice/clip/khata/${id}?v=${encodeURIComponent(khataHash)}`)
        : `/api/voice/clip/khata/${id}?v=${encodeURIComponent(khataHash)}`;

      items[id] = {
        nameHash: compositeHash,
        welcomeHash,
        thankYouHash,
        isCustom: Boolean(customWelcome || customThankYou || customKhata),
        spokenName: spoken || c.name || 'Customer',
        firstName: extractFirstName(c.name) || c.name || 'Guest',
        welcomeUrl,
        thankYouUrl,
        khataUrl,
        cachedWelcome: Boolean(customWelcome) || bundledTtsMatch || fs.existsSync(runtimeWelcome),
        cachedThankYou: Boolean(customThankYou) || bundledTtsMatch || fs.existsSync(runtimeThankYou)
      };
    }

    reply.header('Cache-Control', 'no-cache');
    return reply.send({
      persona: PRIMARY_VOICE_PERSONA,
      version: VOICE_PACK_VERSION,
      count: Object.keys(items).length,
      items
    });
  });

  /**
   * GET /api/voice/clip/:kind/:customerId
   * Streams MP3 for welcome | thankyou | khata, preferring custom overrides before TTS synthesis.
   */
  fastify.get('/api/voice/clip/:kind/:customerId', async (request, reply) => {
    const rawKind = String(request.params?.kind || 'welcome').toLowerCase();
    const kind = rawKind === 'thankyou' || rawKind === 'khata' ? rawKind : 'welcome';
    const customerId = String(request.params?.customerId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!customerId) {
      return reply.status(400).send({ error: 'Invalid customerId' });
    }

    const customHit = resolveCustomCustomerClip({
      customerId,
      kind,
      baseDir: POS_ROOT_DIR
    });

    const customers = await db.orm.Customer.where({ id: customerId }).all();
    const customer = customers?.[0];
    if (!customHit && (!customer || !cleanSpokenName(customer.name))) {
      return reply.status(404).send({ error: 'Customer clip not available' });
    }

    try {
      const result = customHit || await ensureCustomerClip({
        customerId: customer.id,
        customerName: customer.name,
        kind,
        mode: 'rush',
        baseDir: POS_ROOT_DIR
      });
      if (!result?.filePath || !fs.existsSync(result.filePath)) {
        return reply.status(404).send({ error: 'Voice clip could not be generated' });
      }
      const hasVersionParam = Boolean(request.query?.v);
      reply.header('Content-Type', 'audio/mpeg');
      reply.header('Cache-Control', hasVersionParam ? 'public, max-age=31536000, immutable' : 'no-cache');
      reply.header('ETag', `"${result.nameHash}"`);
      reply.header('X-Voice-Persona', result.isCustom ? 'custom-override' : PRIMARY_VOICE_PERSONA);
      reply.header('X-Voice-Source', result.source);
      reply.header('X-Voice-Custom', result.isCustom ? 'true' : 'false');
      return reply.send(fs.createReadStream(result.filePath));
    } catch (err) {
      request.log.warn(`[VoiceRoute] Failed synthesizing ${kind} clip for ${customerId}: ${err?.message || err}`);
      return reply.status(503).send({ error: 'Voice synthesizer temporarily unavailable' });
    }
  });

  /**
   * POST /api/voice/custom/:kind/:customerId
   * Upload/save a custom MP3 override for a specific customer (multipart file or JSON { audioBase64 }).
   * Protected from automated TTS overwrites and immediately broadcast to connected POS terminals.
   */
  fastify.post('/api/voice/custom/:kind/:customerId', async (request, reply) => {
    const rawKind = String(request.params?.kind || 'welcome').toLowerCase();
    if (!['welcome', 'thankyou', 'khata'].includes(rawKind)) {
      return reply.status(400).send({ error: 'Invalid kind; expected welcome, thankyou, or khata' });
    }
    const customerId = String(request.params?.customerId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!customerId) {
      return reply.status(400).send({ error: 'Invalid customerId' });
    }

    const customers = await db.orm.Customer.where({ id: customerId }).all();
    const customer = customers?.[0];
    if (!customer) {
      return reply.status(404).send({ error: 'Customer not found' });
    }

    let audioBuf = null;
    let target = 'runtime';
    try {
      if (typeof request.isMultipart === 'function' && request.isMultipart()) {
        const file = await request.file();
        if (file) {
          audioBuf = await file.toBuffer();
        }
      } else if (Buffer.isBuffer(request.body)) {
        audioBuf = request.body;
      } else if (request.body && typeof request.body === 'object') {
        audioBuf = decodeBase64Audio(request.body.audioBase64 || request.body.base64 || request.body.dataUrl);
        if (request.body.target === 'bundled') target = 'bundled';
      }
    } catch (err) {
      return reply.status(400).send({ error: `Failed parsing uploaded audio: ${err?.message || err}` });
    }

    if (!audioBuf || audioBuf.length <= 512) {
      return reply.status(400).send({ error: 'Missing or invalid audio payload (> 512 bytes required)' });
    }

    const headAscii = audioBuf.subarray(0, 64).toString('utf8').trimStart().toLowerCase();
    if (headAscii.startsWith('<html') || headAscii.startsWith('<!doctype') || headAscii.startsWith('{')) {
      return reply.status(400).send({ error: 'Uploaded payload is not valid audio bytes' });
    }

    const saved = await saveCustomCustomerClip({
      customerId,
      kind: rawKind,
      buffer: audioBuf,
      baseDir: POS_ROOT_DIR,
      target
    });

    const broadcastCount = broadcastVoiceUpdated(fastify, {
      customerId,
      kind: rawKind,
      nameHash: saved.nameHash,
      action: 'updated'
    });

    return reply.send({
      success: true,
      customerId,
      customerName: customer.name,
      kind: rawKind,
      nameHash: saved.nameHash,
      source: saved.source,
      bytes: audioBuf.length,
      broadcastCount
    });
  });

  /**
   * DELETE /api/voice/custom/:kind/:customerId
   * Remove a custom MP3 override and revert the customer to standard Neerja TTS.
   */
  fastify.delete('/api/voice/custom/:kind/:customerId', async (request, reply) => {
    const rawKind = String(request.params?.kind || 'welcome').toLowerCase();
    if (!['welcome', 'thankyou', 'khata'].includes(rawKind)) {
      return reply.status(400).send({ error: 'Invalid kind' });
    }
    const customerId = String(request.params?.customerId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!customerId) {
      return reply.status(400).send({ error: 'Invalid customerId' });
    }

    const scope = String(request.query?.scope || 'runtime');
    let removed = await removeCustomCustomerClip({
      customerId,
      kind: rawKind,
      baseDir: POS_ROOT_DIR,
      target: 'runtime'
    });
    if (scope === 'all' || scope === 'bundled') {
      const removedBundled = await removeCustomCustomerClip({
        customerId,
        kind: rawKind,
        baseDir: POS_ROOT_DIR,
        target: 'bundled'
      });
      removed = removed || removedBundled;
    }

    const broadcastCount = broadcastVoiceUpdated(fastify, {
      customerId,
      kind: rawKind,
      action: 'removed'
    });

    return reply.send({ success: true, customerId, kind: rawKind, removed, broadcastCount });
  });

  /**
   * POST /api/voice/backfill
   * Triggers non-blocking background synthesis of missing welcome/thankyou clips for all active customers.
   */
  fastify.post('/api/voice/backfill', async (_request, reply) => {
    const customers = await db.orm.Customer.all();
    const targets = customers.filter((c) => c?.id && cleanSpokenName(c.name));
    setImmediate(async () => {
      for (const c of targets) {
        for (const kind of ['welcome', 'thankyou']) {
          try {
            await ensureCustomerClip({
              customerId: c.id,
              customerName: c.name,
              kind,
              mode: 'rush',
              baseDir: POS_ROOT_DIR
            });
          } catch { }
        }
      }
    });
    return reply.send({ started: true, queuedCustomers: targets.length, persona: PRIMARY_VOICE_PERSONA, version: VOICE_PACK_VERSION });
  });
}
