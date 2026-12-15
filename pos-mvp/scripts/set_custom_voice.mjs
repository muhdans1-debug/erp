import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { db } from '../db.js';
import {
  PRIMARY_VOICE_PERSONA,
  VOICE_PACK_VERSION,
  POS_ROOT_DIR,
  cleanSpokenName,
  computeNameHash,
  extractFirstName,
  removeCustomCustomerClip,
  resolveCustomCustomerClip,
  saveCustomCustomerClip
} from '../services/voiceSynth.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const posRoot = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      i++;
    }
  }
  return args;
}

async function resolveCustomer(query) {
  const clean = String(query || '').trim();
  if (!clean) throw new Error('Missing --customer <id|name|cardUid>');

  const all = await db.orm.Customer.all();
  const exactId = all.find((c) => String(c.id) === clean);
  if (exactId) return exactId;

  const upper = clean.toUpperCase();
  const cardMatch = all.find(
    (c) =>
      String(c.cardUid || '').toUpperCase() === upper ||
      String(c.nfcCardId || '').toUpperCase() === upper ||
      String(c.nfc_card_id || '').toUpperCase() === upper
  );
  if (cardMatch) return cardMatch;

  const lower = clean.toLowerCase();
  const nameMatches = all.filter((c) => String(c.name || '').toLowerCase().includes(lower));
  if (nameMatches.length === 1) return nameMatches[0];
  if (nameMatches.length > 1) {
    const summary = nameMatches.map((m) => `  - ${m.id} | ${m.name} | card=${m.cardUid || 'none'}`).join('\n');
    throw new Error(`Multiple customers matched "${clean}":\n${summary}\nPass exact customer ID with --customer.`);
  }
  throw new Error(`No customer found matching "${clean}".`);
}

async function rebuildBundledManifest() {
  const voicesRoot = path.join(posRoot, 'public', 'voices');
  const welcomeDir = path.join(voicesRoot, 'welcome');
  const thankYouDir = path.join(voicesRoot, 'thankyou');
  const manifestPath = path.join(voicesRoot, 'manifest.json');

  const customers = await db.orm.Customer.all();
  const items = {};
  for (const cust of customers) {
    if (!cust?.id) continue;
    const id = String(cust.id);
    const spoken = cleanSpokenName(cust.name);
    const customWelcome = resolveCustomCustomerClip({ customerId: id, kind: 'welcome', baseDir: posRoot });
    const customThankYou = resolveCustomCustomerClip({ customerId: id, kind: 'thankyou', baseDir: posRoot });
    const welcomeFile = path.join(welcomeDir, `${id}.mp3`);
    const thankYouFile = path.join(thankYouDir, `${id}.mp3`);
    const hasTts = Boolean(spoken && fs.existsSync(welcomeFile) && fs.existsSync(thankYouFile));

    if (!customWelcome && !customThankYou && !hasTts) continue;

    const ttsHash = spoken ? computeNameHash(cust.name, 'rush') : 'custom';
    const welcomeHash = customWelcome ? customWelcome.nameHash : ttsHash;
    const thankYouHash = customThankYou ? customThankYou.nameHash : ttsHash;
    const isCustom = Boolean(customWelcome || customThankYou);

    items[id] = {
      nameHash: isCustom ? `custom:${welcomeHash}:${thankYouHash}` : ttsHash,
      welcomeHash,
      thankYouHash,
      isCustom,
      welcomeUrl: customWelcome
        ? `/voices/custom/welcome/${id}.mp3?v=${encodeURIComponent(welcomeHash)}`
        : `/voices/welcome/${id}.mp3`,
      thankYouUrl: customThankYou
        ? `/voices/custom/thankyou/${id}.mp3?v=${encodeURIComponent(thankYouHash)}`
        : `/voices/thankyou/${id}.mp3`,
      spokenName: spoken || cust.name || 'Customer',
      firstName: extractFirstName(cust.name) || cust.name || 'Guest'
    };
  }

  const manifest = {
    persona: PRIMARY_VOICE_PERSONA,
    version: VOICE_PACK_VERSION,
    generatedAt: new Date().toISOString(),
    count: Object.keys(items).length,
    items
  };
  await fsp.mkdir(voicesRoot, { recursive: true });
  await fsp.writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  return manifest;
}

async function pushToLanServer(lanBaseUrl, customerId, kind, buffer) {
  const url = `${lanBaseUrl.replace(/\/+$/, '')}/api/voice/custom/${kind}/${encodeURIComponent(customerId)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ audioBase64: buffer.toString('base64') }),
    signal: AbortSignal.timeout(8000)
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`LAN push failed (${res.status}): ${errText}`);
  }
  return res.json();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const customer = await resolveCustomer(args.customer);
  const customerId = String(customer.id);
  const target = ['bundled', 'runtime', 'both'].includes(String(args.target)) ? String(args.target) : 'bundled';

  console.log(`Target customer: ${customer.name} (${customerId})`);

  if (args.remove) {
    for (const kind of ['welcome', 'thankyou', 'khata']) {
      if (target === 'bundled' || target === 'both') {
        await removeCustomCustomerClip({ customerId, kind, baseDir: POS_ROOT_DIR, target: 'bundled' });
      }
      if (target === 'runtime' || target === 'both') {
        await removeCustomCustomerClip({ customerId, kind, baseDir: POS_ROOT_DIR, target: 'runtime' });
      }
    }
    const manifest = await rebuildBundledManifest();
    console.log(`Removed custom clips for ${customer.name}. Manifest count: ${manifest.count}`);
    process.exit(0);
  }

  const jobs = [
    { kind: 'welcome', file: args.welcome },
    { kind: 'thankyou', file: args.thankyou },
    { kind: 'khata', file: args.khata }
  ].filter((j) => typeof j.file === 'string' && j.file.trim().length > 0);

  if (jobs.length === 0) {
    throw new Error('Provide at least one clip: --welcome <file>, --thankyou <file>, or --khata <file>');
  }

  for (const job of jobs) {
    const absPath = path.resolve(job.file);
    if (!fs.existsSync(absPath)) {
      throw new Error(`Audio file not found: ${absPath}`);
    }
    const buf = await fsp.readFile(absPath);
    if (target === 'bundled' || target === 'both') {
      const res = await saveCustomCustomerClip({
        customerId,
        kind: job.kind,
        buffer: buf,
        baseDir: POS_ROOT_DIR,
        target: 'bundled'
      });
      console.log(`  ✔ Bundled ${job.kind}: ${res.filePath} (${buf.length} bytes, hash=${res.nameHash})`);
    }
    if (target === 'runtime' || target === 'both') {
      const res = await saveCustomCustomerClip({
        customerId,
        kind: job.kind,
        buffer: buf,
        baseDir: POS_ROOT_DIR,
        target: 'runtime'
      });
      console.log(`  ✔ Runtime ${job.kind}: ${res.filePath} (${buf.length} bytes, hash=${res.nameHash})`);
    }
    if (typeof args['push-lan'] === 'string' && args['push-lan']) {
      const pushRes = await pushToLanServer(args['push-lan'], customerId, job.kind, buf);
      console.log(`  ✔ Pushed ${job.kind} to LAN (${args['push-lan']}): broadcast=${pushRes.broadcastCount}`);
    }
  }

  if (target === 'bundled' || target === 'both') {
    const manifest = await rebuildBundledManifest();
    console.log(`✔ Updated pos-mvp/public/voices/manifest.json (${manifest.count} entries)`);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error('Error:', err?.message || err);
  process.exit(1);
});
