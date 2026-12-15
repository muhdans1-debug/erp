import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const POS_ROOT = path.resolve(__dirname, '..');

/**
 * Resolve the persistent mutable data directory for local.db, store.env, backups, uploads, and logs.
 * Keeps store state completely separated from application binaries when ASKAR_DATA_PATH is set.
 */
export function resolveDataDir() {
  const configured = String(process.env.ASKAR_DATA_PATH || '').trim();
  const dir = configured ? path.resolve(configured) : POS_ROOT;
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

/**
 * Return the writable store.env path inside the active data directory.
 */
export function getStoreEnvPath() {
  return path.join(resolveDataDir(), 'store.env');
}

/**
 * Parse key=value lines from a .env / store.env string into an ordered object.
 */
export function parseEnvText(rawEnv) {
  const parsed = {};
  for (const line of String(rawEnv || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const k = trimmed.slice(0, eqIdx).trim();
    let v = trimmed.slice(eqIdx + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    if (k) parsed[k] = v;
  }
  return parsed;
}

/**
 * Load store.env / .env files cleanly without overwriting already-exported OS/process variables.
 */
export function loadAskarEnv({ overrideStoreKeys = false } = {}) {
  const dataDir = resolveDataDir();
  const candidatePaths = [
    path.join(dataDir, 'store.env'),
    path.join(dataDir, '.env'),
    path.resolve(POS_ROOT, '.env'),
    path.resolve(process.cwd(), '.env'),
    path.resolve(process.cwd(), 'pos-mvp', '.env')
  ];
  const seen = new Set();
  for (const envFilePath of candidatePaths) {
    const normalized = path.normalize(envFilePath);
    if (seen.has(normalized) || !fs.existsSync(normalized)) continue;
    seen.add(normalized);
    try {
      const parsed = parseEnvText(fs.readFileSync(normalized, 'utf8'));
      for (const [k, v] of Object.entries(parsed)) {
        if (overrideStoreKeys || !process.env[k]) {
          process.env[k] = v;
        }
      }
    } catch {
      // Ignore unreadable env file
    }
  }
  return dataDir;
}

/**
 * Merge keys and persist them atomically to store.env inside ASKAR_DATA_PATH (or POS root fallback).
 */
export function writeStoreEnv(updates = {}) {
  const dataDir = resolveDataDir();
  const targetPath = path.join(dataDir, 'store.env');
  const existing = fs.existsSync(targetPath)
    ? parseEnvText(fs.readFileSync(targetPath, 'utf8'))
    : {};
  const merged = { ...existing };
  for (const [k, v] of Object.entries(updates)) {
    if (v === undefined || v === null) continue;
    const cleanKey = String(k).trim();
    if (!cleanKey) continue;
    merged[cleanKey] = String(v);
    process.env[cleanKey] = String(v);
  }
  const serialized = Object.entries(merged)
    .map(([k, v]) => `${k}=${v}`)
    .join('\r\n') + '\r\n';
  const tmpPath = `${targetPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, serialized, 'utf8');
  fs.renameSync(tmpPath, targetPath);
  return targetPath;
}

/**
 * Determine whether this node has completed initial store activation or already holds store config.
 */
export function isStoreConfigured() {
  if (process.env.STORE_ACTIVATED === 'true') return true;
  if (fs.existsSync(getStoreEnvPath())) return true;
  const dataDir = resolveDataDir();
  if (fs.existsSync(path.join(dataDir, '.env'))) return true;
  if (fs.existsSync(path.join(POS_ROOT, '.env')) && Boolean(process.env.STORE_ID)) return true;
  return false;
}
