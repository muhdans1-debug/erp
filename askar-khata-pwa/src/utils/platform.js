/**
 * platform.js - Multi-Platform Detection Engine for Layali Customer Khata
 * Distinguishes between Standalone Release APK, Web PWA, and Mobile Browsers.
 */

export function isApk() {
  if (typeof window === 'undefined') return false;

  // 1. Explicit APK build environment marker injected in APK packaging
  if (window.__KHATA_APK_ENV__ === true || window.__IS_STANDALONE_APK__ === true) {
    return true;
  }

  // 2. Capacitor Android Native Bridge
  if (typeof window.Capacitor !== 'undefined' && typeof window.Capacitor.isNativePlatform === 'function') {
    if (window.Capacitor.isNativePlatform()) {
      return true;
    }
  }

  // 3. Android WebView Origin Check (Capacitor serves assets locally from http://localhost)
  if (window.location.protocol === 'file:') {
    return true;
  }
  if (window.location.hostname === 'localhost' && (!window.location.port || window.location.port === '80' || window.location.port === '')) {
    return true;
  }

  // 4. Query Parameter Override (for developer sandbox, automated QA, and testing)
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get('source') === 'apk' || params.get('mode') === 'apk' || params.get('app') === '1') {
      return true;
    }
    if (params.get('source') === 'web' || params.get('mode') === 'web') {
      return false;
    }
  } catch { }

  // 5. Local Storage developer preference
  try {
    const stored = localStorage.getItem('khata_app_mode');
    if (stored === 'apk') return true;
    if (stored === 'web') return false;
  } catch { }

  // Default to web
  return false;
}

export function isWeb() {
  return !isApk();
}

export function isTwa() {
  if (typeof window === 'undefined') return false;
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get('source') === 'twa') return true;
    if (document.referrer && document.referrer.startsWith('android-app://')) return true;
    if (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches && /android/i.test(navigator.userAgent || '')) {
      return true;
    }
  } catch { }
  return false;
}

export function getPlatformInfo() {
  if (typeof window === 'undefined') return { isApk: false, isTwa: false, isMobile: false, os: 'server' };
  
  const ua = navigator.userAgent || '';
  const isAndroid = /android/i.test(ua);
  const isIOS = /ipad|iphone|ipod/i.test(ua);
  const isHuawei = /huawei|harmonyos|hms/i.test(ua);
  const isXiaomi = /xiaomi|miui|redmi|poco/i.test(ua);
  const isSamsungBrowser = /samsungbrowser/i.test(ua);
  const isChrome = /chrome/i.test(ua) && !/edg|opr|samsungbrowser|huawei/i.test(ua);
  const isMobile = isAndroid || isIOS || /mobile/i.test(ua);
  
  let recommendedTrack = 'PWA_DIRECT';
  if (isIOS) recommendedTrack = 'IOS_ADD_HOME';
  else if (isHuawei || isXiaomi) recommendedTrack = 'UNIVERSAL_APK';
  else if (isAndroid && !isChrome && !isSamsungBrowser) recommendedTrack = 'UNIVERSAL_APK';
  else if (isAndroid) recommendedTrack = 'CHROME_INSTANT_OR_PLAY';

  return {
    isApk: isApk(),
    isTwa: isTwa(),
    isAndroid,
    isIOS,
    isHuawei,
    isXiaomi,
    isChrome,
    isSamsungBrowser,
    isMobile,
    recommendedTrack,
    hostname: window.location.hostname,
    protocol: window.location.protocol
  };
}
