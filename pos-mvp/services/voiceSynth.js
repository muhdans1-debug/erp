import crypto from 'crypto';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const POS_ROOT_DIR = path.resolve(__dirname, '..');

export const PRIMARY_VOICE_PERSONA = 'en-IN-NeerjaExpressiveNeural';
export const FALLBACK_VOICE_PERSONA = 'en-IN-NeerjaNeural';
export const VOICE_PACK_VERSION = 'v2-rush';

/**
 * Clean a customer display name into a natural spoken form.
 * Removes card tags, parenthetical notes, and obvious test strings.
 */
export function cleanSpokenName(rawName) {
  if (!rawName || typeof rawName !== 'string') return '';
  let name = rawName
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[#*_~`|<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  name = name.replace(/\s+\d+$/g, '').trim();

  if (name.length < 2) return '';
  if (/^\d+$/.test(name)) return '';
  if (/(.)\1{3,}/i.test(name)) return '';
  if (/^test(\s+user|\s*\d*)?$/i.test(name)) return '';

  return name;
}

/**
 * Extract crisp first name for rapid rush-hour greeting & checkout appreciation.
 */
export function extractFirstName(rawName) {
  const full = cleanSpokenName(rawName);
  if (!full) return '';
  const parts = full.split(/\s+/);
  if (parts.length >= 2 && /^(mr|mrs|ms|dr|md|mohd|shk|sheikh)\.?$/i.test(parts[0])) {
    return `${parts[0].replace('.', '')} ${parts[1]}`;
  }
  return parts[0];
}

export function computeNameHash(rawName, mode = 'rush') {
  const clean = cleanSpokenName(rawName) || '__generic__';
  return crypto
    .createHash('sha1')
    .update(`${PRIMARY_VOICE_PERSONA}:${VOICE_PACK_VERSION}:${mode}:${clean}`)
    .digest('hex')
    .slice(0, 10);
}

export function buildWelcomeText(rawName, mode = 'rush') {
  const name = mode === 'full' ? cleanSpokenName(rawName) : extractFirstName(rawName);
  if (!name) {
    return mode === 'full' ? 'Welcome back to Layali!' : 'Welcome back!';
  }
  return `Welcome, ${name}!`;
}

export function buildThankYouText(rawName, kind = 'SALE', mode = 'rush') {
  const first = extractFirstName(rawName);
  if (mode === 'full') {
    if (kind === 'KHATA_PAYMENT' || kind === 'khata') {
      return first
        ? `Thank you, ${first}! Your Khata payment has been received.`
        : 'Thank you. Your Khata payment has been received.';
    }
    if (kind === 'ASKAR' || kind === 'askar') {
      return 'Thank you for your settlement payment, appreciated!';
    }
    return first
      ? `Thank you for shopping at Layali, ${first}! Have a wonderful day.`
      : 'Thank you for shopping at Layali! Have a wonderful day.';
  }

  // Shortest crisp rush-hour phrases (< 950ms active voice after PCM trim)
  if (kind === 'KHATA_PAYMENT' || kind === 'khata') {
    return first ? `Thank you, ${first}!` : 'Payment received, thank you!';
  }
  if (kind === 'ASKAR' || kind === 'askar') {
    return 'Settled, thank you!';
  }
  return first ? `Thank you, ${first}!` : 'Thank you!';
}

/**
 * Synthesize an MP3 Buffer using Edge Neural TTS (Neerja Expressive -> Neerja fallback).
 */
export async function synthesizeNeerjaBuffer(text, options = {}) {
  const rate = options.rate || '+2%';
  const pitch = options.pitch || '+1Hz';
  const voices = [options.voice || PRIMARY_VOICE_PERSONA, FALLBACK_VOICE_PERSONA];

  let lastErr;
  for (const voice of voices) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const tts = new MsEdgeTTS();
        await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
        const { audioStream } = tts.toStream(text, { rate, pitch });
        const buf = await new Promise((resolve, reject) => {
          const chunks = [];
          const timeout = setTimeout(() => reject(new Error('TTS stream timeout (8s)')), 8000);
          audioStream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
          audioStream.on('end', () => {
            clearTimeout(timeout);
            const merged = Buffer.concat(chunks);
            if (merged.length < 1024) {
              reject(new Error(`Empty/short audio buffer (${merged.length} bytes)`));
            } else {
              resolve(merged);
            }
          });
          audioStream.on('error', (err) => {
            clearTimeout(timeout);
            reject(err);
          });
        });
        try { tts.close?.(); } catch { }
        return buf;
      } catch (err) {
        lastErr = err;
        await new Promise((r) => setTimeout(r, 350));
      }
    }
  }
  throw lastErr || new Error('Neerja synthesis failed');
}

export async function writeAudioFileAtomic(outPath, buffer) {
  await fsp.mkdir(path.dirname(outPath), { recursive: true });
  const tmpPath = `${outPath}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmpPath, buffer);
  await fsp.rename(tmpPath, outPath);
}

export function resolveVoiceDirs(baseDir = POS_ROOT_DIR) {
  const effectiveRoot = fs.existsSync(path.resolve(baseDir, 'public'))
    ? baseDir
    : POS_ROOT_DIR;
  const runtimeRoot = String(process.env.ASKAR_DATA_PATH || '').trim()
    ? path.resolve(String(process.env.ASKAR_DATA_PATH).trim())
    : effectiveRoot;
  const bundledDir = path.resolve(effectiveRoot, 'public', 'voices');
  const distBundledDir = path.resolve(effectiveRoot, 'dist', 'voices');
  const runtimeDir = path.resolve(runtimeRoot, 'public', 'uploads', 'voices');
  const customBundledDir = path.join(bundledDir, 'custom');
  const customDistBundledDir = path.join(distBundledDir, 'custom');
  const customRuntimeDir = path.join(runtimeDir, 'custom');
  return {
    bundledDir,
    distBundledDir,
    runtimeDir,
    customBundledDir,
    customDistBundledDir,
    customRuntimeDir
  };
}

export function computeBufferHash(buffer, prefix = 'custom') {
  const hex = crypto
    .createHash('sha1')
    .update(buffer)
    .digest('hex')
    .slice(0, 12);
  return prefix ? `${prefix}:${hex}` : hex;
}

export function resolveCustomCustomerClip({
  customerId,
  kind = 'welcome',
  baseDir = POS_ROOT_DIR
}) {
  const safeId = String(customerId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeId) return null;

  const cleanKind = kind === 'thankyou' || kind === 'khata' ? kind : 'welcome';
  const kindSearchOrder = cleanKind === 'khata' ? ['khata', 'thankyou'] : [cleanKind];
  const { customRuntimeDir, customDistBundledDir, customBundledDir } = resolveVoiceDirs(baseDir);

  const dirCandidates = [
    { dir: customRuntimeDir, source: 'custom-runtime', tier: 'runtime' },
    { dir: customDistBundledDir, source: 'custom-bundled', tier: 'dist' },
    { dir: customBundledDir, source: 'custom-bundled', tier: 'bundled' }
  ];

  for (const k of kindSearchOrder) {
    for (const candidate of dirCandidates) {
      const filePath = path.join(candidate.dir, k, `${safeId}.mp3`);
      try {
        if (fs.existsSync(filePath) && fs.statSync(filePath).size > 512) {
          const buf = fs.readFileSync(filePath);
          const nameHash = computeBufferHash(buf, 'custom');
          return {
            filePath,
            nameHash,
            source: candidate.source,
            tier: candidate.tier,
            isCustom: true,
            matchedKind: k
          };
        }
      } catch { }
    }
  }

  return null;
}

export async function saveCustomCustomerClip({
  customerId,
  kind = 'welcome',
  buffer,
  baseDir = POS_ROOT_DIR,
  target = 'runtime'
}) {
  const safeId = String(customerId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeId) throw new Error('Invalid customerId');

  const cleanKind = kind === 'thankyou' || kind === 'khata' ? kind : 'welcome';
  if (!Buffer.isBuffer(buffer) || buffer.length <= 512) {
    throw new Error('Audio buffer is too small or empty');
  }

  const { customRuntimeDir, customBundledDir } = resolveVoiceDirs(baseDir);
  const rootDir = target === 'bundled' ? customBundledDir : customRuntimeDir;
  const outPath = path.join(rootDir, cleanKind, `${safeId}.mp3`);
  const hashPath = path.join(rootDir, cleanKind, `${safeId}.sha1`);
  const nameHash = computeBufferHash(buffer, 'custom');

  await writeAudioFileAtomic(outPath, buffer);
  await writeAudioFileAtomic(hashPath, Buffer.from(nameHash, 'utf8'));

  return {
    filePath: outPath,
    nameHash,
    kind: cleanKind,
    customerId: safeId,
    source: target === 'bundled' ? 'custom-bundled' : 'custom-runtime',
    isCustom: true
  };
}

export async function removeCustomCustomerClip({
  customerId,
  kind = 'welcome',
  baseDir = POS_ROOT_DIR,
  target = 'runtime'
}) {
  const safeId = String(customerId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeId) return false;
  const cleanKind = kind === 'thankyou' || kind === 'khata' ? kind : 'welcome';
  const { customRuntimeDir, customBundledDir } = resolveVoiceDirs(baseDir);
  const rootDir = target === 'bundled' ? customBundledDir : customRuntimeDir;
  const outPath = path.join(rootDir, cleanKind, `${safeId}.mp3`);
  const hashPath = path.join(rootDir, cleanKind, `${safeId}.sha1`);
  let removed = false;
  for (const p of [outPath, hashPath]) {
    try {
      if (fs.existsSync(p)) {
        await fsp.unlink(p);
        removed = true;
      }
    } catch { }
  }
  return removed;
}

const inFlightSynthesis = new Map();

export async function ensureCustomerClip({
  customerId,
  customerName,
  kind = 'welcome',
  mode = 'rush',
  baseDir = POS_ROOT_DIR
}) {
  const safeId = String(customerId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeId) return null;

  const cleanKind = kind === 'thankyou' || kind === 'khata' ? kind : 'welcome';

  // 0. Protected custom override layer (never overwritten by automated TTS)
  const customHit = resolveCustomCustomerClip({
    customerId: safeId,
    kind: cleanKind,
    baseDir
  });
  if (customHit) {
    return customHit;
  }

  const nameHash = computeNameHash(customerName, mode);
  const { bundledDir, distBundledDir, runtimeDir } = resolveVoiceDirs(baseDir);

  // 1. Check runtime uploads cache (with sha1 sidecar check)
  const runtimeFile = path.join(runtimeDir, cleanKind, `${safeId}.mp3`);
  const hashFile = path.join(runtimeDir, cleanKind, `${safeId}.sha1`);
  if (fs.existsSync(runtimeFile) && fs.existsSync(hashFile)) {
    try {
      const storedHash = fs.readFileSync(hashFile, 'utf8').trim();
      if (storedHash === nameHash && fs.statSync(runtimeFile).size > 1024) {
        return { filePath: runtimeFile, nameHash, source: 'runtime' };
      }
    } catch { }
  }

  // 2. Check bundled static pack (welcome + thankyou baked into dist/public)
  if (cleanKind === 'welcome' || cleanKind === 'thankyou') {
    for (const root of [distBundledDir, bundledDir]) {
      const manifestPath = path.join(root, 'manifest.json');
      const staticFile = path.join(root, cleanKind, `${safeId}.mp3`);
      if (fs.existsSync(staticFile) && fs.existsSync(manifestPath)) {
        try {
          const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
          if (manifest?.items?.[safeId]?.nameHash === nameHash) {
            return { filePath: staticFile, nameHash, source: 'bundled' };
          }
        } catch { }
      }
    }
  }

  // 3. Deduplicated in-flight synthesis
  const key = `${cleanKind}:${safeId}:${nameHash}`;
  if (inFlightSynthesis.has(key)) {
    return inFlightSynthesis.get(key);
  }

  const job = (async () => {
    const text =
      cleanKind === 'welcome'
        ? buildWelcomeText(customerName, mode)
        : cleanKind === 'khata'
          ? buildThankYouText(customerName, 'KHATA_PAYMENT', mode)
          : buildThankYouText(customerName, 'SALE', mode);
    const buf = await synthesizeNeerjaBuffer(text, { rate: '+2%', pitch: '+1Hz' });
    await writeAudioFileAtomic(runtimeFile, buf);
    await fsp.writeFile(hashFile, nameHash, 'utf8');
    return { filePath: runtimeFile, nameHash, source: 'synthesized' };
  })().finally(() => {
    inFlightSynthesis.delete(key);
  });

  inFlightSynthesis.set(key, job);
  return job;
}

export function queueCustomerVoiceSynthesis(customer, baseDir = POS_ROOT_DIR) {
  if (!customer?.id || !customer?.name) return;
  const clean = cleanSpokenName(customer.name);
  if (!clean) return;
  setImmediate(async () => {
    for (const kind of ['welcome', 'thankyou']) {
      try {
        await ensureCustomerClip({
          customerId: customer.id,
          customerName: customer.name,
          kind,
          mode: 'rush',
          baseDir
        });
      } catch (err) {
        console.warn(`[VoiceSynth] Background ${kind} synthesis failed for ${customer.id}:`, err?.message || err);
      }
    }
  });
}
