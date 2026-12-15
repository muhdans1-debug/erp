/**
 * Weekly Automated SQLite Backup Restore Drill & Control Plane Certificate Emitter
 * 1. Locates the newest off-device or local backup snapshot (.db)
 * 2. Restores it into an isolated temp directory and verifies SHA-256
 * 3. Executes `scripts/financial_integrity_gate.mjs --db <restored> --drill-migrations --json`
 * 4. Ships proof certificate to Control Plane (`POST /ingest/backup-drill`) and cleans temp dir
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function loadControlIngestKey() {
  if (process.env.CONTROL_INGEST_KEY) return process.env.CONTROL_INGEST_KEY.trim();
  const candidates = [
    path.join(repoRoot, 'pos-mvp', '.env'),
    path.join(repoRoot, '.env'),
    path.join(repoRoot, 'askar-control-api', '.dev.vars')
  ];
  for (const p of candidates) {
    if (!fs.existsSync(p)) continue;
    for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
      const t = line.trim();
      if (t.startsWith('CONTROL_INGEST_KEY=') || t.startsWith('INITIAL_STORE01_INGEST_KEY_PLAIN=')) {
        return t.split('=')[1].trim().replace(/^['"]|['"]$/g, '');
      }
    }
  }
  return '';
}

function findNewestBackupDb() {
  const dirs = [
    path.join(repoRoot, 'backups-from-lenovo'),
    path.join(repoRoot, 'pos-mvp', 'backups'),
    path.join(os.homedir(), 'OneDrive', 'Askar-POS-Backups')
  ];
  let best = null;
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.db') || ent.name.endsWith('.tmp')) continue;
      const full = path.join(dir, ent.name);
      const stat = fs.statSync(full);
      if (!best || stat.mtimeMs > best.mtimeMs) {
        best = { name: ent.name, fullPath: full, mtimeMs: stat.mtimeMs, sizeBytes: stat.size };
      }
    }
  }
  return best;
}

const latest = findNewestBackupDb();
if (!latest) {
  console.error('No backup .db file found for restore drill.');
  process.exit(1);
}

const sha256 = crypto.createHash('sha256').update(fs.readFileSync(latest.fullPath)).digest('hex');
const sizeMb = Number((latest.sizeBytes / (1024 * 1024)).toFixed(2));
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'askar-restore-drill-'));
const restoredPath = path.join(tmpDir, 'restored_drill.db');

let gateReport = null;
let drillExitCode = 0;

try {
  fs.copyFileSync(latest.fullPath, restoredPath);
  const rawOut = execFileSync(
    process.execPath,
    [
      path.join(repoRoot, 'scripts', 'financial_integrity_gate.mjs'),
      '--db',
      restoredPath,
      '--drill-migrations',
      '--json'
    ],
    { encoding: 'utf8', cwd: repoRoot }
  );
  gateReport = JSON.parse(rawOut);
} catch (err) {
  drillExitCode = 1;
  try {
    gateReport = JSON.parse(err.stdout || '{}');
  } catch {
    gateReport = { passed: false, error: err.message };
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

const sourceAudit = gateReport?.drillResult?.postDrillAudit || gateReport?.liveAudit || {};
const integrityOk = Boolean(
  drillExitCode === 0 &&
    sourceAudit.integrity === 'ok' &&
    Number(sourceAudit.brokenHashLinks || 0) === 0 &&
    Number(sourceAudit.unbalancedJournals || 0) === 0
);

const payload = {
  backupFilename: latest.name,
  backupSha256: sha256,
  backupSizeMb: sizeMb,
  integrityOk,
  brokenHashLinks: Number(sourceAudit.brokenHashLinks || 0),
  khataDriftCount: Number(sourceAudit.khataDriftCount || 0),
  dueCycleMismatches: Number(sourceAudit.dueCycleMismatches || 0),
  unbalancedJournals: Number(sourceAudit.unbalancedJournals || 0),
  summary: `Restored ${latest.name} (${sizeMb} MB) | integrity=${sourceAudit.integrity} | brokenHashLinks=${sourceAudit.brokenHashLinks || 0} | dupInvoices=${sourceAudit.duplicateInvoices || 0}`
};

const ingestKey = loadControlIngestKey();
const controlUrl = (
  process.env.CONTROL_PLANE_URL || 'https://askar-control-api.layali-askar-pos.workers.dev'
).replace(/\/$/, '');

if (ingestKey) {
  const res = await fetch(`${controlUrl}/ingest/backup-drill`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-telemetry-ingest-key': ingestKey
    },
    body: JSON.stringify(payload)
  });
  console.log('Control Plane Backup Drill Upload:', res.status, await res.text());
}

console.log('DRILL_RESULT:', JSON.stringify(payload, null, 2));
if (!integrityOk) process.exit(1);
