import { Capacitor } from '@capacitor/core';
import { PushNotifications } from '@capacitor/push-notifications';
import { LocalNotifications } from '@capacitor/local-notifications';
import { apiUrl, resilientApiFetch } from './apiConfig';
import { getOrCreateDeviceId } from './persistentVault';

const APP_VERSION = '1.4.11';

export const ANDROID_PUSH_CHANNELS = [
  {
    id: 'transactions_high',
    name: 'Purchases & Khata Charges',
    description: 'Instant alerts when your NFC card or Khata account is used',
    importance: 5,
    visibility: 1,
    sound: 'default',
    vibration: true,
    lights: true
  },
  {
    id: 'payments_high',
    name: 'Payments, Refunds & Deposits',
    description: 'Instant confirmations for payments, settlements, refunds, and voids',
    importance: 5,
    visibility: 1,
    sound: 'default',
    vibration: true,
    lights: true
  },
  {
    id: 'security_alerts',
    name: 'Account & Card Security',
    description: 'Immediate alerts when card/Khata is frozen, unlocked, or paired',
    importance: 5,
    visibility: 1,
    sound: 'default',
    vibration: true,
    lights: true
  },
  {
    id: 'reminders_default',
    name: 'Payment Reminders',
    description: 'Friendly overdue balance reminders and statements',
    importance: 3,
    visibility: 1
  }
];

let nativeChannelsCreated = false;
let nativeListenersRegistered = false;
let activeFcmToken = null;
let onTapCallback = null;
let onForegroundTxCallback = null;

function hashStringToPositiveInt(str) {
  let hash = 0;
  const s = String(str || Date.now());
  for (let i = 0; i < s.length; i++) {
    hash = ((hash << 5) - hash) + s.charCodeAt(i);
    hash |= 0;
  }
  const positive = Math.abs(hash) || 1;
  return (positive % 2147483000) + 1;
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

async function ensureAndroidChannels() {
  if (!Capacitor.isNativePlatform() || nativeChannelsCreated) return;
  for (const ch of ANDROID_PUSH_CHANNELS) {
    try {
      await LocalNotifications.createChannel(ch);
    } catch {}
    try {
      await PushNotifications.createChannel(ch);
    } catch {}
  }
  nativeChannelsCreated = true;
}

async function uploadDevicePushToken(payload) {
  try {
    await resilientApiFetch('/api/notifications/register-device', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
  } catch {
    try {
      await fetch(apiUrl('/api/notifications/register-device'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
    } catch {}
  }
}

export async function showNativeAndroidBarNotification({
  eventId,
  title,
  body,
  channelId = 'transactions_high',
  deepLink = '/'
}) {
  if (!Capacitor.isNativePlatform()) return false;
  try {
    await ensureAndroidChannels();
    const perm = await LocalNotifications.checkPermissions();
    if (perm.display !== 'granted') {
      const req = await LocalNotifications.requestPermissions();
      if (req.display !== 'granted') return false;
    }
    const idNum = hashStringToPositiveInt(eventId || `${title}_${Date.now()}`);
    await LocalNotifications.schedule({
      notifications: [
        {
          id: idNum,
          title: String(title || 'Layali Supermarket'),
          body: String(body || ''),
          channelId: String(channelId || 'transactions_high'),
          smallIcon: 'ic_stat_layali',
          iconColor: '#0071E3',
          autoCancel: true,
          extra: {
            eventId: String(eventId || ''),
            deepLink: String(deepLink || '/')
          }
        }
      ]
    });
    return true;
  } catch {
    return false;
  }
}

export async function requestCustomerPushPermission() {
  if (Capacitor.isNativePlatform()) {
    await ensureAndroidChannels();
    let granted = false;
    try {
      const localPerm = await LocalNotifications.requestPermissions();
      if (localPerm.display === 'granted') granted = true;
    } catch {}
    try {
      const fcmPerm = await PushNotifications.requestPermissions();
      if (fcmPerm.receive === 'granted') granted = true;
    } catch {}
    return granted ? 'granted' : 'denied';
  }
  if (typeof window !== 'undefined' && 'Notification' in window) {
    try {
      return await Notification.requestPermission();
    } catch {
      return Notification.permission || 'default';
    }
  }
  return 'unsupported';
}

export async function initCustomerPushNotifications({
  customerId,
  lang = 'en',
  enabled = true,
  onNotificationTap,
  onForegroundTransaction
} = {}) {
  if (!customerId || !enabled) return { mode: 'DISABLED' };
  onTapCallback = onNotificationTap || onTapCallback;
  onForegroundTxCallback = onForegroundTransaction || onForegroundTxCallback;

  const deviceInstallId = getOrCreateDeviceId();

  // 1. NATIVE ANDROID APK (Capacitor)
  if (Capacitor.isNativePlatform()) {
    await ensureAndroidChannels();

    try {
      const localCheck = await LocalNotifications.checkPermissions();
      if (localCheck.display === 'prompt' || localCheck.display === 'prompt-with-rationale') {
        await LocalNotifications.requestPermissions().catch(() => {});
      }
    } catch {}

    if (!nativeListenersRegistered) {
      nativeListenersRegistered = true;

      try {
        LocalNotifications.addListener('localNotificationActionPerformed', (action) => {
          const deepLink = action?.notification?.extra?.deepLink;
          if (deepLink && typeof onTapCallback === 'function') {
            onTapCallback(deepLink, action?.notification?.extra || {});
          }
        });
      } catch {}

      try {
        PushNotifications.addListener('registration', async (token) => {
          if (!token?.value) return;
          activeFcmToken = token.value;
          try {
            localStorage.setItem('khata_fcm_token', token.value);
          } catch {}
          await uploadDevicePushToken({
            customerId: localStorage.getItem('khata_active_push_cust_id') || customerId,
            tokenType: 'FCM_ANDROID',
            deviceToken: token.value,
            deviceInstallId,
            platform: 'android_apk',
            appVersion: APP_VERSION,
            lang: localStorage.getItem('khata_lang') || lang,
            notificationsEnabled: true
          });
        });

        PushNotifications.addListener('registrationError', () => {
          // Graceful fallback when google-services.json is absent: local native bar notifications remain active.
        });

        PushNotifications.addListener('pushNotificationReceived', (notification) => {
          const data = notification?.data || {};
          if (typeof onForegroundTxCallback === 'function') {
            onForegroundTxCallback({
              id: data.eventId || notification?.id,
              eventId: data.eventId,
              txType: data.txType || 'SALE_KHATA',
              title: notification?.title || data.title,
              message: notification?.body || data.body,
              amount: Number(data.amount || 0),
              formattedAmount: data.formattedAmount || (data.amount ? `${Number(data.amount).toFixed(3)} BHD` : ''),
              newBalance: data.newBalance !== undefined && data.newBalance !== '' ? Number(data.newBalance) : null,
              versionMs: data.versionMs ? Number(data.versionMs) : Date.now(),
              invoiceNo: data.invoiceNo || '',
              reference: data.reference || '',
              customerId: data.customerId || customerId,
              channelId: data.channelId || 'transactions_high',
              deepLink: data.deepLink || '/'
            });
          }
        });

        PushNotifications.addListener('pushNotificationActionPerformed', (action) => {
          const data = action?.notification?.data || {};
          if (data.deepLink && typeof onTapCallback === 'function') {
            onTapCallback(data.deepLink, data);
          }
        });
      } catch {}
    }

    try {
      localStorage.setItem('khata_active_push_cust_id', String(customerId));
    } catch {}

    // If token was already captured on startup, bind it immediately to this customerId + lang
    const cachedFcm = activeFcmToken || (() => {
      try { return localStorage.getItem('khata_fcm_token'); } catch { return null; }
    })();
    if (cachedFcm) {
      await uploadDevicePushToken({
        customerId,
        tokenType: 'FCM_ANDROID',
        deviceToken: cachedFcm,
        deviceInstallId,
        platform: 'android_apk',
        appVersion: APP_VERSION,
        lang,
        notificationsEnabled: true
      });
    }

    try {
      const fcmPerm = await PushNotifications.checkPermissions();
      if (fcmPerm.receive === 'prompt' || fcmPerm.receive === 'prompt-with-rationale') {
        const reqRes = await PushNotifications.requestPermissions();
        if (reqRes.receive === 'granted') {
          await PushNotifications.register();
          return { mode: cachedFcm ? 'FCM_ACTIVE' : 'FCM_REGISTERING' };
        }
      } else if (fcmPerm.receive === 'granted') {
        await PushNotifications.register();
        return { mode: cachedFcm ? 'FCM_ACTIVE' : 'FCM_REGISTERING' };
      }
    } catch {
      return { mode: 'LOCAL_BAR_READY' };
    }

    return { mode: 'LOCAL_BAR_READY' };
  }

  // 2. BROWSER PWA (VAPID Web Push + SW)
  try {
    if (typeof window === 'undefined' || !('serviceWorker' in navigator) || !('PushManager' in window)) {
      return { mode: 'IN_APP_ONLY' };
    }
    if (Notification.permission === 'denied') return { mode: 'PERMISSION_DENIED' };
    if (Notification.permission === 'default') {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') return { mode: 'PERMISSION_DISMISSED' };
    }

    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      const keyRes = await resilientApiFetch('/api/notifications/vapid-public-key');
      const keyJson = await keyRes.json().catch(() => ({}));
      if (keyJson?.publicKey) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(keyJson.publicKey)
        });
      }
    }
    if (sub) {
      const subJson = sub.toJSON();
      await uploadDevicePushToken({
        customerId,
        tokenType: 'WEB_PUSH',
        deviceToken: subJson.endpoint,
        p256dh: subJson.keys?.p256dh,
        auth: subJson.keys?.auth,
        deviceInstallId,
        platform: 'web_pwa',
        appVersion: APP_VERSION,
        lang,
        notificationsEnabled: true
      });
      return { mode: 'WEB_PUSH_ACTIVE' };
    }
  } catch {}
  return { mode: 'IN_APP_ONLY' };
}

export async function unregisterPushForCustomer(customerId) {
  try {
    const deviceInstallId = getOrCreateDeviceId();
    const cachedFcm = activeFcmToken || localStorage.getItem('khata_fcm_token');
    await resilientApiFetch('/api/notifications/unregister-device', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerId,
        deviceInstallId,
        deviceToken: cachedFcm || undefined
      })
    });
  } catch {}
}

export async function fetchNotificationHistory(customerId, limit = 30) {
  if (!customerId) return { notifications: [], unreadCount: 0 };
  try {
    const res = await resilientApiFetch(`/api/notifications/history/${encodeURIComponent(customerId)}?limit=${limit}`);
    if (!res.ok) return { notifications: [], unreadCount: 0 };
    const data = await res.json().catch(() => ({}));
    return {
      notifications: Array.isArray(data.notifications) ? data.notifications : [],
      unreadCount: Number(data.unreadCount || 0)
    };
  } catch {
    return { notifications: [], unreadCount: 0 };
  }
}

export async function markNotificationsRead(customerId) {
  if (!customerId) return;
  try {
    await resilientApiFetch(`/api/notifications/history/${encodeURIComponent(customerId)}/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
  } catch {}
}
