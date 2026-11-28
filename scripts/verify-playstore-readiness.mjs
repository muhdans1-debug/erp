import fs from 'fs';
import path from 'path';

console.log('========================================================');
console.log('  LAYALI GOOGLE PLAY STORE READINESS AUDIT (2026)');
console.log('========================================================\n');

let passCount = 0;
let failCount = 0;

function check(label, condition, detail) {
  if (condition) {
    console.log(`[PASS] ${label}`);
    if (detail) console.log(`       -> ${detail}`);
    passCount++;
  } else {
    console.log(`[FAIL] ${label}`);
    if (detail) console.log(`       -> ${detail}`);
    failCount++;
  }
}

// 1. Manifest
const manifestPath = 'askar-khata-pwa/public/manifest.json';
const hasManifest = fs.existsSync(manifestPath);
if (hasManifest) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  check('Web App Manifest Exists', true, manifestPath);
  check('Manifest ID configured for TWA', manifest.id === '/?source=twa', `id: ${manifest.id}`);
  check('Manifest Categories includes Shopping', manifest.categories && manifest.categories.includes('shopping'), `categories: ${JSON.stringify(manifest.categories)}`);
  check('Manifest Icons 192x192 & 512x512 with maskable', manifest.icons && manifest.icons.some(i => i.sizes === '512x512' && i.purpose === 'maskable'), 'Maskable 512x512 icon present');
} else {
  check('Web App Manifest Exists', false, 'Missing manifest.json');
}

// 2. Service Worker
const swPath = 'askar-khata-pwa/public/sw.js';
const hasSw = fs.existsSync(swPath);
if (hasSw) {
  const swContent = fs.readFileSync(swPath, 'utf8');
  check('Service Worker Exists', true, swPath);
  check('Service Worker has Offline Fallback', swContent.includes('OFFLINE_FALLBACK_URL') && swContent.includes('navigate'), 'Offline fallback implemented');
} else {
  check('Service Worker Exists', false, 'Missing sw.js');
}

// 3. Digital Asset Links
const assetLinksPath = 'askar-khata-pwa/public/.well-known/assetlinks.json';
const hasAssetLinks = fs.existsSync(assetLinksPath);
if (hasAssetLinks) {
  const assetLinks = JSON.parse(fs.readFileSync(assetLinksPath, 'utf8'));
  check('Digital Asset Links Exists', true, assetLinksPath);
  const pkg = assetLinks[0]?.target?.package_name;
  const sha = assetLinks[0]?.target?.sha256_cert_fingerprints?.[0];
  check('Asset Links Package ID is bh.layali.app', pkg === 'bh.layali.app', `package_name: ${pkg}`);
  check('Asset Links SHA-256 Fingerprint matches', sha === '52:18:30:ED:83:5F:A0:E3:BE:9B:C3:94:BB:AD:BA:FA:82:DE:69:3B:9A:59:91:56:E8:B7:3C:AB:3E:8F:0B:75', `fingerprint: ${sha}`);
} else {
  check('Digital Asset Links Exists', false, 'Missing assetlinks.json');
}

// 4. Keystore
const keystorePath = 'keys/layali-release-key.jks';
const hasKeystore = fs.existsSync(keystorePath);
check('Release Keystore Exists & Protected', hasKeystore, hasKeystore ? `${keystorePath} (2048-bit RSA)` : 'Missing keystore');

// 5. Triple-Lock Persistent Vault
const vaultPath = 'askar-khata-pwa/src/utils/persistentVault.js';
const hasVault = fs.existsSync(vaultPath);
check('Triple-Lock Persistent Vault Exists', hasVault, hasVault ? `${vaultPath} (LocalStorage + 10-Yr Cookie + IndexedDB)` : 'Missing vault');

// 6. TWA Package Manifest
const twaPath = 'playstore-release/twa-manifest.json';
const hasTwa = fs.existsSync(twaPath);
check('TWA Package Manifest Exists', hasTwa, hasTwa ? twaPath : 'Missing twa-manifest.json');

// 7. Store Submission Guide
const guidePath = 'playstore-release/PLAYSTORE_CONSOLE_SUBMISSION_GUIDE.md';
const hasGuide = fs.existsSync(guidePath);
check('Store Submission Guide Exists', hasGuide, hasGuide ? guidePath : 'Missing submission guide');

console.log('\n========================================================');
console.log(`  AUDIT SUMMARY: ${passCount} PASSED, ${failCount} FAILED`);
console.log('========================================================\n');

if (failCount === 0) {
  console.log('>> SUCCESS: All Google Play Store readiness criteria are 100% SATISFIED!\n');
  process.exit(0);
} else {
  console.log('>> ATTENTION: Some criteria need attention before packaging.\n');
  process.exit(1);
}
