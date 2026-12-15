// pos-mvp/updater.js
// ====================================================================
// ASKAR SUPERMARKET ERP - GITOPS PULL-BASED FLEET AUTO-UPDATER
// Runs as an independent background daemon alongside Fastify API in PM2.
// Autonomously queries central canary version controller and updates stores.
// ====================================================================

import { exec } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import util from 'util';
import { fileURLToPath } from 'url';

const execPromise = util.promisify(exec);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const VERSION_FILE = path.resolve(__dirname, 'version.json');
const DEFAULT_VERSION = '1.0.4';
const DEFAULT_STORE_ID = process.env.STORE_ID || process.env.ASKAR_STORE_ID || 'store_askar_01';
const DEFAULT_LOCATION = process.env.ASKAR_STORE_LOCATION || 'Askar, Southern Governorate, Bahrain';

// Resolves Control Plane release-manifest and central telemetry endpoints
const CONTROL_PLANE_URL = (
  process.env.CONTROL_PLANE_URL || 'https://askar-control-api.layali-askar-pos.workers.dev'
).replace(/\/$/, '');
const VERSION_CHECK_URL = process.env.ASKAR_VERSION_CHECK_URL || '';
const CENTRAL_TELEMETRY_URL = process.env.ASKAR_CENTRAL_TELEMETRY_URL || 'http://localhost:3000/api/telemetry';
const CHECK_INTERVAL_MS = Number(process.env.ASKAR_UPDATE_INTERVAL_MS) || (60 * 60 * 1000); // 1 hour
const PINNED_FLAGSHIP_RING = 'RING_3_PINNED_FLAGSHIP';

export const resolveManifestUrl = (storeId) => {
  if (VERSION_CHECK_URL) return VERSION_CHECK_URL;
  return `${CONTROL_PLANE_URL}/public/release-manifest/${encodeURIComponent(storeId)}`;
};

/**
 * Read local store version and configuration
 */
export const getLocalVersionData = () => {
  try {
    if (fs.existsSync(VERSION_FILE)) {
      const raw = fs.readFileSync(VERSION_FILE, 'utf-8');
      return JSON.parse(raw);
    }
  } catch (err) {
    console.warn('⚠️ [Updater] Could not read local version.json, using defaults:', err.message);
  }
  return {
    version: DEFAULT_VERSION,
    storeId: DEFAULT_STORE_ID,
    storeName: 'Askar Supermarket',
    location: DEFAULT_LOCATION,
    channel: 'pilot',
    lastUpdated: new Date().toISOString()
  };
};

/**
 * Persist updated version locally
 */
export const saveLocalVersionData = (newData) => {
  try {
    fs.writeFileSync(VERSION_FILE, JSON.stringify(newData, null, 2), 'utf-8');
    console.log(`💾 [Updater] version.json successfully updated to version ${newData.version}`);
  } catch (err) {
    console.error('❌ [Updater] Failed to write version.json:', err.message);
  }
};

/**
 * Transmit store telemetry heartbeat to central fleet dashboard
 */
export const reportTelemetry = async (payload) => {
  try {
    const res = await fetch(CENTRAL_TELEMETRY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000)
    });
    if (res.ok) {
      console.log(`📡 [Updater Telemetry] Heartbeat reported to central controller (${payload.status}).`);
    }
  } catch (err) {
    console.warn('⚠️ [Updater Telemetry] Central telemetry ping warning:', err.message);
  }
};

const LOCAL_HEALTH_URL = process.env.ASKAR_LOCAL_HEALTH_URL || 'http://127.0.0.1:3000/api/health';
const LOCAL_SYNC_STATUS_URL = process.env.ASKAR_LOCAL_SYNC_STATUS_URL || 'http://127.0.0.1:3000/api/sync/status';
const LOCAL_SHIFT_STATUS_URL = process.env.ASKAR_LOCAL_SHIFT_STATUS_URL || 'http://127.0.0.1:3000/api/shifts/current';

const verifyLocalHealth = async () => {
  const res = await fetch(LOCAL_HEALTH_URL, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) {
    throw new Error(`Health probe returned HTTP ${res.status}`);
  }
  const body = await res.json().catch(() => ({}));
  if (body.status && body.status !== 'ok') {
    throw new Error(`Unexpected health status: ${body.status}`);
  }
};

const getPendingOutboxCount = async () => {
  try {
    const res = await fetch(LOCAL_SYNC_STATUS_URL, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return 0;
    const data = await res.json();
    return Number(data?.pendingCount ?? data?.pending ?? 0);
  } catch {
    return 0;
  }
};

export const hasActiveOpenShift = async () => {
  try {
    const res = await fetch(LOCAL_SHIFT_STATUS_URL, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return false;
    const data = await res.json();
    return Boolean(data?.hasActiveShift || (data?.shift && data.shift.status === 'OPEN'));
  } catch {
    return false;
  }
};

export const computeFileSha256 = (filePath) => {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex').toLowerCase();
};

export const verifySha256Checksum = (filePath, expectedSha256) => {
  const normalizedExpected = String(expectedSha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalizedExpected)) {
    throw new Error(`Invalid expected SHA-256 checksum format: "${expectedSha256}"`);
  }
  const actualSha256 = computeFileSha256(filePath);
  if (actualSha256 !== normalizedExpected) {
    throw new Error(`SHA-256 mismatch: expected ${normalizedExpected}, got ${actualSha256}`);
  }
  return actualSha256;
};

const downloadAndVerifyArtifact = async (artifactUrl, expectedSha256, targetVersion) => {
  const res = await fetch(artifactUrl, { signal: AbortSignal.timeout(60000) });
  if (!res.ok) {
    throw new Error(`Artifact download failed with HTTP ${res.status}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  const tempPath = path.join(os.tmpdir(), `askar-pos-update-${targetVersion}-${Date.now()}.zip`);
  fs.writeFileSync(tempPath, buf);
  try {
    if (expectedSha256) {
      verifySha256Checksum(tempPath, expectedSha256);
    }
    return tempPath;
  } catch (err) {
    try { fs.unlinkSync(tempPath); } catch {}
    throw err;
  }
};

/**
 * ⚡ Pull-Based Auto-Update Cycle
 * Queries Control Plane `/public/release-manifest/:storeId`, honors RING_3_PINNED_FLAGSHIP
 * and autoUpdateAllowed=false, checks active open shift & outbox safety, verifies SHA-256
 * when provided, and rolls back automatically on deploy failure.
 */
export const checkForUpdates = async () => {
  const localConfig = getLocalVersionData();
  const currentVersion = localConfig.version || DEFAULT_VERSION;
  const storeId = (process.env.STORE_ID || process.env.ASKAR_STORE_ID || localConfig.storeId || DEFAULT_STORE_ID).trim();
  const channel = localConfig.channel || 'pilot';

  console.log(`\n🔍 [Updater] Checking for fleet updates (Store: ${storeId}, Installed: v${currentVersion})...`);

  try {
    const requestUrl = resolveManifestUrl(storeId);
    const response = await fetch(requestUrl, { signal: AbortSignal.timeout(10000) });
    if (!response.ok) {
      throw new Error(`Release manifest returned HTTP ${response.status}`);
    }

    const data = await response.json();
    const storeMeta = data.store || {};
    const rolloutRing = String(storeMeta.rolloutRing || data.rolloutRing || localConfig.rolloutRing || '').trim();
    const autoUpdateAllowed = data.autoUpdateAllowed !== false && storeMeta.autoUpdateAllowed !== false;

    if (rolloutRing === PINNED_FLAGSHIP_RING || !autoUpdateAllowed) {
      console.log(`🔒 [Updater] Auto-update refused cleanly for ${storeId} (rolloutRing=${rolloutRing || 'UNSET'}, autoUpdateAllowed=${autoUpdateAllowed}).`);
      await reportTelemetry({
        storeId,
        storeName: localConfig.storeName,
        location: localConfig.location,
        status: 'PINNED_NO_AUTO_UPDATE',
        version: currentVersion,
        rolloutRing
      });
      return { skipped: true, reason: 'PINNED_OR_DISALLOWED', rolloutRing };
    }

    const releases = Array.isArray(data.releases) ? data.releases : [];
    const preferredTarget = process.env.ASKAR_APP_TARGET || 'POS_SERVER';
    const matchedRelease =
      releases.find((r) => String(r.appTarget || '').toUpperCase() === preferredTarget) ||
      releases[0] ||
      null;

    const latestVersion =
      data.targetVersion ||
      data.latestVersion ||
      data.version ||
      (rolloutRing === 'RING_0_CANARY'
        ? (matchedRelease?.canaryVersion || matchedRelease?.stableVersion)
        : matchedRelease?.stableVersion) ||
      null;

    const isPaused = Boolean(data.paused || matchedRelease?.paused);

    if (!latestVersion) {
      console.log('ℹ️ [Updater] No version data in release manifest. Maintaining current version.');
      return;
    }

    // Check if new version detected and not paused
    if (latestVersion !== currentVersion && !isPaused) {
      // Pre-flight guard 1: never interrupt an active open cashier shift
      const activeOpenShift = await hasActiveOpenShift();
      if (activeOpenShift) {
        console.warn(`⏳ [GitOps] Deferring update to v${latestVersion}: active cashier shift is OPEN.`);
        await reportTelemetry({
          storeId,
          storeName: localConfig.storeName,
          location: localConfig.location,
          status: 'DEFERRED_OPEN_SHIFT',
          version: currentVersion,
          targetVersion: latestVersion,
          rolloutRing
        });
        return { deferred: true, reason: 'ACTIVE_OPEN_SHIFT' };
      }

      // Pre-flight guard 2: defer update while unsynced offline bills exist in queue
      const pendingOutbox = await getPendingOutboxCount();
      if (pendingOutbox > 0 && !data.forceUpdate) {
        console.warn(`⏳ [GitOps] Deferring update to v${latestVersion}: ${pendingOutbox} offline sync items pending.`);
        await reportTelemetry({
          storeId,
          storeName: localConfig.storeName,
          location: localConfig.location,
          status: 'DEFERRED_PENDING_SYNC',
          version: currentVersion,
          targetVersion: latestVersion,
          pendingOutbox
        });
        return;
      }

      // Pre-flight guard 3: verify SHA-256 checksum when provided
      const expectedSha256 = String(
        data.sha256 || data.artifactSha256 || data.checksumSha256 || matchedRelease?.sha256 || ''
      ).trim();
      const artifactUrl = String(
        data.artifactUrl || data.downloadUrl || matchedRelease?.artifactUrl || ''
      ).trim();
      const localBundlePath = String(
        data.bundlePath || process.env.ASKAR_UPDATE_BUNDLE_PATH || ''
      ).trim();

      let downloadedArtifactPath = null;
      if (expectedSha256) {
        if (artifactUrl && /^https?:\/\//i.test(artifactUrl)) {
          console.log(`🔐 [GitOps] Downloading & verifying SHA-256 for v${latestVersion}...`);
          downloadedArtifactPath = await downloadAndVerifyArtifact(artifactUrl, expectedSha256, latestVersion);
        } else if (localBundlePath && fs.existsSync(localBundlePath)) {
          console.log(`🔐 [GitOps] Verifying local bundle SHA-256 for v${latestVersion}...`);
          verifySha256Checksum(localBundlePath, expectedSha256);
        } else {
          if (!/^[a-f0-9]{64}$/i.test(expectedSha256)) {
            throw new Error(`Invalid SHA-256 checksum provided in manifest: ${expectedSha256}`);
          }
          console.log(`🔐 [GitOps] Manifest SHA-256 validated (${expectedSha256.slice(0, 12)}...).`);
        }
      }

      console.log(`🚀 [GitOps] New version ${latestVersion} detected (Ring: ${rolloutRing || data.currentStage || 'PRODUCTION'})!`);
      console.log(`📦 Initiating atomic pre-backed-up deployment script...`);

      // 1. Report UPDATING status to Central Dashboard
      await reportTelemetry({
        storeId,
        storeName: localConfig.storeName,
        location: localConfig.location,
        status: 'UPDATING',
        version: currentVersion,
        targetVersion: latestVersion,
        rolloutRing,
        stage: data.currentStage || matchedRelease?.rolloutStage || 'CANARY'
      });

      // 2. Resolve root deployment script cleanly (pos-mvp/deploy.bat delegates to root deploy.bat)
      const rootDeployScript = path.resolve(__dirname, '..', 'deploy.bat');
      const localDeployScript = path.resolve(__dirname, 'deploy.bat');
      const deployScript = fs.existsSync(rootDeployScript) ? rootDeployScript : localDeployScript;
      if (!fs.existsSync(deployScript)) {
        if (downloadedArtifactPath) {
          try { fs.unlinkSync(downloadedArtifactPath); } catch {}
        }
        throw new Error(`Missing deployment script at ${rootDeployScript} or ${localDeployScript}`);
      }

      console.log(`🛠️ Executing: ${deployScript}`);
      try {
        const { stdout, stderr } = await execPromise(`"${deployScript}"`, {
          cwd: path.dirname(deployScript),
          timeout: 300000, // 5 minutes timeout
          env: {
            ...process.env,
            ...(downloadedArtifactPath ? { ASKAR_VERIFIED_BUNDLE_PATH: downloadedArtifactPath } : {})
          }
        });
        if (stdout) console.log(stdout.trim());
        if (stderr) console.warn(stderr.trim());

        // 3. Hard post-deploy health gate before marking new version active
        await verifyLocalHealth();
      } catch (execErr) {
        console.error(`❌ [Updater] Deployment or health gate failed: ${execErr.message}`);
        const rollbackScript = path.resolve(__dirname, '..', 'scripts', 'rollback.ps1');
        if (fs.existsSync(rollbackScript)) {
          try {
            console.warn('⏪ [GitOps] Triggering automatic rollback to N-1 release...');
            await execPromise(`powershell.exe -ExecutionPolicy Bypass -File "${rollbackScript}"`, {
              cwd: path.resolve(__dirname, '..'),
              timeout: 60000
            });
          } catch (rbErr) {
            console.error('❌ [GitOps] Rollback script error:', rbErr.message);
          }
        }

        // Preserve currentVersion in version.json so failed rollout is never falsely marked updated
        await reportTelemetry({
          storeId,
          storeName: localConfig.storeName,
          location: localConfig.location,
          status: 'ROLLBACK_TRIGGERED',
          version: currentVersion,
          failedTargetVersion: latestVersion,
          error: execErr.message
        });
        return;
      } finally {
        if (downloadedArtifactPath) {
          try { fs.unlinkSync(downloadedArtifactPath); } catch {}
        }
      }

      // 4. Only update version.json AFTER deploy script & health probe both pass
      const updatedConfig = {
        ...localConfig,
        storeId,
        rolloutRing: rolloutRing || localConfig.rolloutRing,
        version: latestVersion,
        previousVersion: currentVersion,
        lastUpdated: new Date().toISOString()
      };
      saveLocalVersionData(updatedConfig);

      // 5. Report SUCCESS back to Central Telemetry
      await reportTelemetry({
        storeId,
        storeName: localConfig.storeName,
        location: localConfig.location,
        status: 'UPDATED',
        version: latestVersion,
        rolloutRing,
        stage: data.currentStage || matchedRelease?.rolloutStage || 'CANARY',
        lastUpdated: updatedConfig.lastUpdated
      });

      console.log(`✅ [GitOps] Auto-update to v${latestVersion} complete! Store is running latest fleet release.`);
    } else {
      console.log(`✨ [Updater] Store is up-to-date at v${currentVersion} (Ring: ${rolloutRing || data.currentStage || 'STABLE'}).`);
      // Report ONLINE heartbeat
      await reportTelemetry({
        storeId,
        storeName: localConfig.storeName,
        location: localConfig.location,
        status: 'ONLINE',
        version: currentVersion,
        rolloutRing,
        channel
      });
    }
  } catch (error) {
    console.error('❌ [Updater] Update check failed, will retry on next schedule:', error.message);
    await reportTelemetry({
      storeId,
      status: 'HEARTBEAT_DEGRADED',
      version: currentVersion,
      error: error.message
    }).catch(() => {});
  }
};

// Handle CLI execution modes: --check-now or background daemon interval
const isDirectExecution = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isDirectExecution) {
  const args = process.argv.slice(2);
  const isOneShot = args.includes('--check-now') || args.includes('--run-once');

  console.log('🤖 Askar ERP Fleet Auto-Updater Initialized.');
  checkForUpdates().then(() => {
    if (isOneShot) {
      console.log('🏁 Single-run update check finished.');
    } else {
      console.log(`⏰ Scheduled pull-based update check every ${Math.round(CHECK_INTERVAL_MS / 60000)} minutes.`);
      setInterval(checkForUpdates, CHECK_INTERVAL_MS);
    }
  });
}
