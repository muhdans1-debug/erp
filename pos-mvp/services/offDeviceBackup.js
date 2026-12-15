// pos-mvp/services/offDeviceBackup.js
/**
 * Off-Device SQLite Snapshot Mirror
 * - Resolves a user/OneDrive cloud-synced folder (even when server runs as SYSTEM)
 * - Copies WAL-clean SQLite snapshots atomically (.tmp -> rename) with SHA-256 verification
 * - Enforces rolling retention so OneDrive/cloud storage stays bounded
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const DEFAULT_MAX_KEEP = 14;
const SQLITE_HEADER = 'SQLite format 3\0';

/**
 * Resolve configured or auto-detected OneDrive backup directory.
 * Checks explicit OFF_DEVICE_BACKUP_DIR first, then %OneDrive% / %OneDriveCommercial%,
 * then scans C:\Users\*\OneDrive (needed when Watchdog runs under LocalSystem).
 */
export function resolveOffDeviceBackupDir() {
  const configured = (process.env.OFF_DEVICE_BACKUP_DIR || '').trim();
  if (configured) {
    return path.resolve(configured);
  }

  const envOneDrive = (process.env.OneDrive || process.env.OneDriveCommercial || '').trim();
  if (envOneDrive && fs.existsSync(envOneDrive)) {
    return path.join(envOneDrive, 'Askar-POS-Backups');
  }

  if (process.platform === 'win32') {
    const usersRoot = 'C:\\Users';
    try {
      if (fs.existsSync(usersRoot)) {
        const preferred = ['Lenovo', 'ACER', 'Admin', 'Owner'];
        const entries = fs.readdirSync(usersRoot, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => d.name)
          .sort((a, b) => {
            const ia = preferred.indexOf(a);
            const ib = preferred.indexOf(b);
            if (ia !== -1 || ib !== -1) {
              return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
            }
            return a.localeCompare(b);
          });

        for (const userDir of entries) {
          const candidate = path.join(usersRoot, userDir, 'OneDrive');
          if (fs.existsSync(candidate)) {
            return path.join(candidate, 'Askar-POS-Backups');
          }
        }
      }
    } catch {
      // Ignore profile scan errors
    }
  }

  return null;
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const data = fs.readFileSync(filePath);
  hash.update(data);
  return hash.digest('hex');
}

function hasValidSqliteHeader(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, buf, 0, 16, 0);
    return bytesRead === 16 && buf.toString('utf8') === SQLITE_HEADER;
  } finally {
    fs.closeSync(fd);
  }
}

export function pruneOffDeviceSnapshots(targetDir, maxKeep = DEFAULT_MAX_KEEP) {
  if (!targetDir || !fs.existsSync(targetDir)) return 0;

  const dbFiles = fs.readdirSync(targetDir)
    .filter((f) => f.endsWith('.db') && !f.endsWith('.tmp'))
    .map((f) => {
      const fullPath = path.join(targetDir, f);
      const stat = fs.statSync(fullPath);
      return { name: f, fullPath, mtimeMs: stat.mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  let pruned = 0;
  for (const old of dbFiles.slice(maxKeep)) {
    try {
      fs.unlinkSync(old.fullPath);
      const sidecar = `${old.fullPath}.sha256.json`;
      if (fs.existsSync(sidecar)) fs.unlinkSync(sidecar);
      pruned++;
    } catch {
      // Ignore locked file during OneDrive upload
    }
  }
  return pruned;
}

/**
 * Atomically mirror a verified SQLite snapshot into the off-device backup directory.
 */
export function mirrorSnapshotOffDevice(sourcePath, options = {}) {
  const targetDir = options.targetDir || resolveOffDeviceBackupDir();
  const maxKeep = options.maxKeep ?? DEFAULT_MAX_KEEP;

  if (!targetDir) {
    return { mirrored: false, reason: 'NO_OFF_DEVICE_DIR_FOUND' };
  }
  if (!sourcePath || !fs.existsSync(sourcePath)) {
    return { mirrored: false, reason: 'SOURCE_NOT_FOUND', targetDir };
  }
  if (!hasValidSqliteHeader(sourcePath)) {
    return { mirrored: false, reason: 'INVALID_SQLITE_HEADER', targetDir };
  }

  fs.mkdirSync(targetDir, { recursive: true });

  const baseName = path.basename(sourcePath);
  const destPath = path.join(targetDir, baseName);
  const tmpPath = path.join(targetDir, `.${baseName}.${Date.now()}.tmp`);

  try {
    fs.copyFileSync(sourcePath, tmpPath);
    const sourceHash = sha256File(sourcePath);
    const copiedHash = sha256File(tmpPath);
    if (sourceHash !== copiedHash) {
      throw new Error('Checksum mismatch after copy');
    }

    if (fs.existsSync(destPath)) {
      fs.unlinkSync(destPath);
    }
    fs.renameSync(tmpPath, destPath);

    const stat = fs.statSync(destPath);
    const manifest = {
      filename: baseName,
      sizeBytes: stat.size,
      sha256: copiedHash,
      trigger: options.trigger || 'AUTO_MIRROR',
      mirroredAt: new Date().toISOString()
    };

    const sidecarPath = `${destPath}.sha256.json`;
    const sidecarTmp = `${sidecarPath}.${Date.now()}.tmp`;
    fs.writeFileSync(sidecarTmp, JSON.stringify(manifest, null, 2), 'utf8');
    if (fs.existsSync(sidecarPath)) {
      fs.unlinkSync(sidecarPath);
    }
    fs.renameSync(sidecarTmp, sidecarPath);

    const pruned = pruneOffDeviceSnapshots(targetDir, maxKeep);

    return {
      mirrored: true,
      targetDir,
      destPath,
      filename: baseName,
      sizeBytes: stat.size,
      sha256: copiedHash,
      pruned
    };
  } catch (err) {
    if (fs.existsSync(tmpPath)) {
      try { fs.unlinkSync(tmpPath); } catch {}
    }
    return {
      mirrored: false,
      targetDir,
      error: err?.message || String(err)
    };
  }
}

export function getOffDeviceBackupStatus(targetDirOverride = null) {
  const targetDir = targetDirOverride || resolveOffDeviceBackupDir();
  if (!targetDir) {
    return {
      configured: false,
      targetDir: null,
      exists: false,
      count: 0,
      latest: null,
      snapshots: []
    };
  }

  const exists = fs.existsSync(targetDir);
  if (!exists) {
    return {
      configured: true,
      targetDir,
      exists: false,
      count: 0,
      latest: null,
      snapshots: []
    };
  }

  const snapshots = fs.readdirSync(targetDir)
    .filter((f) => f.endsWith('.db') && !f.endsWith('.tmp'))
    .map((f) => {
      const fullPath = path.join(targetDir, f);
      const stat = fs.statSync(fullPath);
      let manifest = null;
      const sidecar = `${fullPath}.sha256.json`;
      if (fs.existsSync(sidecar)) {
        try {
          manifest = JSON.parse(fs.readFileSync(sidecar, 'utf8'));
        } catch {}
      }
      return {
        filename: f,
        sizeBytes: stat.size,
        sizeMb: Number((stat.size / (1024 * 1024)).toFixed(2)),
        createdAt: stat.mtime.toISOString(),
        sha256: manifest?.sha256 || null,
        trigger: manifest?.trigger || null
      };
    })
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

  return {
    configured: true,
    targetDir,
    exists: true,
    count: snapshots.length,
    latest: snapshots[0] || null,
    snapshots: snapshots.slice(0, 20)
  };
}
