import { Capacitor } from '@capacitor/core';
import { getActiveStoreId } from './apiConfig';

export interface CapgoOtaSyncOptions {
  storeId?: string;
  controlPlaneUrl?: string;
  isCheckoutActive?: () => boolean;
}

export interface CapgoOtaSyncResult {
  skipped?: boolean;
  deferred?: boolean;
  updated?: boolean;
  reason?: string;
  rolloutRing?: string;
  targetVersion?: string;
}

const DEFAULT_CONTROL_PLANE_URL = 'https://askar-control-api.layali-askar-pos.workers.dev';

/**
 * Super Admin Over-The-Air (OTA) Silent Updater
 * Native Android hardware only (Sunmi D2 Mini / Android APK).
 * Browser / PC environments skip native plugin loading completely.
 */
export const initOTA = async () => {
  if (!Capacitor.isNativePlatform()) {
    console.log('🌐 [OTA Engine] Running in PC browser environment — native OTA updater dormant.');
    return;
  }

  try {
    const { CapacitorUpdater } = await import('@capgo/capacitor-updater');

    // 1. Tell Capgo the app booted successfully so it doesn't rollback
    try {
      await CapacitorUpdater.notifyAppReady();
      console.log('🛡️ [OTA Engine] Sunmi terminal marked READY & STABLE.');
    } catch {}
  } catch (error) {
    console.warn('⚠️ [OTA Engine] Native updater initialization skipped:', error);
  }
};

/**
 * Non-blocking Capgo OTA channel sync against Control Plane `/public/release-manifest/:storeId`.
 * Honors rolloutRing (refuses auto-updates on RING_3_PINNED_FLAGSHIP / autoUpdateAllowed=false)
 * and defers/queues via CapacitorUpdater.next() so active checkouts are never interrupted.
 */
export const syncCapgoOtaChannel = async (
  options: CapgoOtaSyncOptions = {}
): Promise<CapgoOtaSyncResult> => {
  if (!Capacitor.isNativePlatform()) {
    return { skipped: true, reason: 'NOT_NATIVE' };
  }

  const storeId = (options.storeId || getActiveStoreId() || 'store_askar_01').trim();
  const controlUrl = String(
    options.controlPlaneUrl ||
      (import.meta as any).env?.VITE_CONTROL_PLANE_URL ||
      DEFAULT_CONTROL_PLANE_URL
  ).replace(/\/+$/, '');

  try {
    const res = await fetch(`${controlUrl}/public/release-manifest/${encodeURIComponent(storeId)}`, {
      signal: AbortSignal.timeout(6000)
    });
    if (!res.ok) {
      return { skipped: true, reason: `MANIFEST_HTTP_${res.status}` };
    }

    const data = await res.json();
    const storeMeta = data?.store || {};
    const rolloutRing = String(storeMeta.rolloutRing || data?.rolloutRing || '').trim();
    const autoUpdateAllowed = data?.autoUpdateAllowed !== false && storeMeta.autoUpdateAllowed !== false;

    if (rolloutRing === 'RING_3_PINNED_FLAGSHIP' || !autoUpdateAllowed) {
      console.log(`🔒 [OTA Engine] Store ${storeId} pinned (${rolloutRing || 'DISALLOWED'}); skipping Capgo OTA.`);
      return { skipped: true, reason: 'PINNED_OR_DISALLOWED', rolloutRing };
    }

    const releases: any[] = Array.isArray(data?.releases) ? data.releases : [];
    const capgoTargets = new Set(['CAPGO_WEB', 'ANDROID_CAPGO', 'WEB_BUNDLE', 'CAPACITOR_WEB']);
    const matchedRelease =
      releases.find((r) => capgoTargets.has(String(r?.appTarget || '').toUpperCase())) ||
      data?.capgoBundle ||
      null;

    const targetVersion = String(
      data?.capgoVersion ||
        (rolloutRing === 'RING_0_CANARY'
          ? matchedRelease?.canaryVersion || matchedRelease?.stableVersion
          : matchedRelease?.stableVersion) ||
        ''
    ).trim();

    const bundleUrl = String(
      data?.capgoBundleUrl || matchedRelease?.bundleUrl || matchedRelease?.artifactUrl || ''
    ).trim();

    const isPaused = Boolean(data?.paused || matchedRelease?.paused);
    if (isPaused || !targetVersion || !bundleUrl || !/^https?:\/\//i.test(bundleUrl)) {
      return { skipped: true, reason: isPaused ? 'RELEASE_PAUSED' : 'NO_CAPGO_BUNDLE', rolloutRing };
    }

    if (options.isCheckoutActive?.()) {
      console.log('🛒 [OTA Engine] Active checkout in progress — deferring Capgo OTA check.');
      return { deferred: true, reason: 'CHECKOUT_ACTIVE', rolloutRing, targetVersion };
    }

    const { CapacitorUpdater } = await import('@capgo/capacitor-updater');
    const current = await CapacitorUpdater.current().catch(() => null);
    const currentVer = current?.bundle?.version || current?.native || '';
    if (currentVer === targetVersion) {
      return { skipped: true, reason: 'ALREADY_CURRENT', rolloutRing, targetVersion };
    }

    const downloaded = await CapacitorUpdater.download({
      url: bundleUrl,
      version: targetVersion
    });

    if (options.isCheckoutActive?.()) {
      console.log('🛒 [OTA Engine] Checkout became active during download — skipping immediate switch.');
      return { deferred: true, reason: 'CHECKOUT_ACTIVE_AFTER_DOWNLOAD', rolloutRing, targetVersion };
    }

    // Queue via .next() so bundle activates cleanly on next app background/restart without interrupting user
    await CapacitorUpdater.next({ id: downloaded.id });
    console.log(`✅ [OTA Engine] Capgo bundle v${targetVersion} (${rolloutRing}) staged for next resume.`);
    return { updated: true, rolloutRing, targetVersion };
  } catch (err) {
    console.warn('⚠️ [OTA Engine] Non-blocking Capgo OTA check failed:', err);
    return { skipped: true, reason: 'ERROR' };
  }
};
