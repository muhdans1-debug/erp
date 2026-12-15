// askar-edge-api/src/services/pushNotifications.ts
/**
 * Cloudflare Worker Zero-Dependency Push Engine (FCM HTTP v1 via Web Crypto + Turso History + Portal Fallback).
 */
import type { DbClient, Env } from '../db.ts';
import { emitCustomerRealtimeUpdate } from './realtimeStream.ts';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';

let cachedAccessToken: string | null = null;
let cachedExpiresAt = 0;

function base64Url(buf: ArrayBuffer | Uint8Array | string): string {
  const bytes = typeof buf === 'string'
    ? new TextEncoder().encode(buf)
    : (buf instanceof Uint8Array ? buf : new Uint8Array(buf));
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const clean = pem
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/[\r\n\s]/g, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

export interface EdgeEnvWithPush extends Env {
  FCM_SERVICE_ACCOUNT_JSON?: string;
  FCM_PROJECT_ID?: string;
  FCM_CLIENT_EMAIL?: string;
  FCM_PRIVATE_KEY?: string;
  PUSH_DISPATCH_SECRET?: string;
  PORTAL_PUSH_DISPATCH_URL?: string;
}

function resolveServiceAccount(env: EdgeEnvWithPush) {
  if (env.FCM_SERVICE_ACCOUNT_JSON?.trim()) {
    try {
      const raw = env.FCM_SERVICE_ACCOUNT_JSON.trim();
      const jsonStr = raw.startsWith('{') ? raw : atob(raw);
      const parsed = JSON.parse(jsonStr);
      if (parsed.project_id && parsed.client_email && parsed.private_key) return parsed;
    } catch {}
  }
  if (env.FCM_PROJECT_ID && env.FCM_CLIENT_EMAIL && env.FCM_PRIVATE_KEY) {
    return {
      project_id: env.FCM_PROJECT_ID.trim(),
      client_email: env.FCM_CLIENT_EMAIL.trim(),
      private_key: env.FCM_PRIVATE_KEY.replace(/\\n/g, '\n')
    };
  }
  return null;
}

async function getFcmAccessTokenEdge(sa: { project_id: string; client_email: string; private_key: string }) {
  const now = Date.now();
  if (cachedAccessToken && now < cachedExpiresAt - 120_000) {
    return cachedAccessToken;
  }

  const iat = Math.floor(now / 1000);
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64Url(JSON.stringify({
    iss: sa.client_email,
    scope: FCM_SCOPE,
    aud: TOKEN_URL,
    iat,
    exp: iat + 3600
  }));

  const signingInput = `${header}.${claims}`;
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToArrayBuffer(sa.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(signingInput));
  const jwtAssertion = `${signingInput}.${base64Url(sigBuf)}`;

  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwtAssertion
    })
  });

  const data: any = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(data.error_description || data.error || `OAuth HTTP ${res.status}`);
  }
  cachedAccessToken = data.access_token;
  cachedExpiresAt = now + (Number(data.expires_in || 3600) * 1000);
  return cachedAccessToken;
}

let edgeSchemaReady = false;
export async function ensureEdgePushTables(db: DbClient) {
  if (edgeSchemaReady) return;
  const statements = [
    `CREATE TABLE IF NOT EXISTS DevicePushToken (
      id TEXT PRIMARY KEY,
      customerId TEXT NOT NULL,
      tokenType TEXT NOT NULL DEFAULT 'FCM_ANDROID',
      deviceToken TEXT NOT NULL,
      p256dh TEXT,
      auth TEXT,
      deviceInstallId TEXT,
      platform TEXT NOT NULL DEFAULT 'android_apk',
      appVersion TEXT,
      lang TEXT NOT NULL DEFAULT 'en',
      notificationsEnabled INTEGER NOT NULL DEFAULT 1,
      isActive INTEGER NOT NULL DEFAULT 1,
      failureCount INTEGER NOT NULL DEFAULT 0,
      lastError TEXT,
      lastSeenAt TEXT NOT NULL DEFAULT (datetime('now')),
      updatedAt TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_device_push_unique_token ON DevicePushToken(tokenType, deviceToken)`,
    `CREATE INDEX IF NOT EXISTS idx_device_push_cust_active ON DevicePushToken(customerId, isActive, notificationsEnabled)`,
    `CREATE TABLE IF NOT EXISTS CustomerNotification (
      id TEXT PRIMARY KEY,
      eventId TEXT NOT NULL UNIQUE,
      customerId TEXT NOT NULL,
      txType TEXT NOT NULL,
      channel TEXT NOT NULL DEFAULT 'transactions_high',
      amount REAL NOT NULL DEFAULT 0,
      newBalance REAL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      titleAr TEXT,
      bodyAr TEXT,
      deepLink TEXT,
      metadataJson TEXT,
      deliveryStatus TEXT NOT NULL DEFAULT 'PENDING',
      sentCount INTEGER NOT NULL DEFAULT 0,
      isRead INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL DEFAULT (datetime('now')),
      sentAt TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_cust_notif_history ON CustomerNotification(customerId, createdAt DESC)`
  ];
  for (const sql of statements) {
    await db.execute(sql).catch(() => {});
  }
  edgeSchemaReady = true;
}

export interface EdgePushTxInput {
  eventId?: string;
  customerId: string;
  customerName?: string | null;
  txType: string;
  channel?: 'transactions_high' | 'payments_high' | 'security_alerts' | 'reminders_default';
  amount?: number;
  newBalance?: number | null;
  paymentMethod?: string;
  invoiceNo?: string;
  reference?: string;
  titleEn: string;
  bodyEn: string;
  titleAr?: string;
  bodyAr?: string;
  metadata?: Record<string, any>;
}

export async function dispatchEdgeCustomerNotification(
  db: DbClient,
  env: EdgeEnvWithPush,
  input: EdgePushTxInput
) {
  const customerId = String(input.customerId || '').trim();
  if (!customerId) return;

  await ensureEdgePushTables(db);
  const amount = Number((input.amount || 0).toFixed(3));
  const eventId = String(input.eventId || `${input.txType}_${input.reference || input.invoiceNo || Date.now()}_${customerId}`)
    .replace(/[^a-zA-Z0-9_.:-]/g, '_')
    .slice(0, 120);
  const channelId = input.channel || 'transactions_high';
  const deepLink = `/customer/${customerId}?tx=${encodeURIComponent(eventId)}`;
  const versionMs = Date.now();

  await emitCustomerRealtimeUpdate(env, {
    type: 'BALANCE_UPDATED',
    customerId,
    versionMs,
    newBalance: input.newBalance ?? null,
    amount,
    txType: input.txType,
    invoiceNo: input.invoiceNo || null,
    reference: input.reference || null
  }).catch(() => {});

  await db.execute({
    sql: `INSERT OR IGNORE INTO CustomerNotification (
            id, eventId, customerId, txType, channel, amount, newBalance, title, body, titleAr, bodyAr,
            deepLink, metadataJson, deliveryStatus, sentCount, isRead, createdAt
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', 0, 0, datetime('now'))`,
    args: [
      `notif_${crypto.randomUUID().slice(0, 12)}`,
      eventId,
      customerId,
      input.txType,
      channelId,
      amount,
      input.newBalance ?? null,
      input.titleEn,
      input.bodyEn,
      input.titleAr || null,
      input.bodyAr || null,
      deepLink,
      JSON.stringify(input.metadata || {})
    ]
  }).catch(() => {});

  let fcmSent = 0;
  const sa = resolveServiceAccount(env);

  if (sa) {
    try {
      const tokenRes = await db.execute({
        sql: `SELECT deviceToken, lang FROM DevicePushToken
              WHERE (customerId = ? OR customerId = 'ALL') AND tokenType = 'FCM_ANDROID' AND isActive = 1 AND notificationsEnabled = 1`,
        args: [customerId]
      });
      if ((tokenRes.rows || []).length > 0) {
        const accessToken = await getFcmAccessTokenEdge(sa);
        for (const r of tokenRes.rows) {
          const langPref = String(r.lang || 'en');
          const title = langPref === 'ar' ? (input.titleAr || input.titleEn) : input.titleEn;
          const body = langPref === 'ar'
            ? (input.bodyAr || input.bodyEn)
            : (langPref === 'bilingual' && input.bodyAr ? `${input.bodyEn} | ${input.bodyAr}` : input.bodyEn);

          const res = await fetch(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              message: {
                token: String(r.deviceToken),
                notification: { title, body },
                data: {
                  eventId,
                  customerId,
                  txType: input.txType,
                  amount: amount.toFixed(3),
                  formattedAmount: `${Math.abs(amount).toFixed(3)} BHD`,
                  newBalance: input.newBalance !== undefined && input.newBalance !== null ? String(input.newBalance) : '',
                  versionMs: String(versionMs),
                  invoiceNo: String(input.invoiceNo || ''),
                  reference: String(input.reference || ''),
                  deepLink,
                  channelId
                },
                android: {
                  priority: 'HIGH',
                  ttl: '86400s',
                  notification: {
                    title,
                    body,
                    channel_id: channelId,
                    tag: eventId,
                    icon: 'ic_stat_layali',
                    color: '#0071E3',
                    sound: 'default',
                    default_vibrate_timings: true,
                    notification_priority: 'PRIORITY_HIGH',
                    visibility: 'PUBLIC'
                  }
                }
              }
            })
          });
          if (res.ok) {
            fcmSent++;
          } else if (res.status === 404 || res.status === 410) {
            await db.execute({
              sql: `UPDATE DevicePushToken SET isActive = 0, updatedAt = datetime('now') WHERE tokenType = 'FCM_ANDROID' AND deviceToken = ?`,
              args: [String(r.deviceToken)]
            }).catch(() => {});
          }
        }
      }
    } catch {}
  }

  // Also trigger Portal API for WEB_PUSH subscribers (and FCM fallback if Edge secret absent)
  let portalSent = 0;
  try {
    const portalUrl = env.PORTAL_PUSH_DISPATCH_URL || 'https://askar-khata-pwa.vercel.app/api/notifications/dispatch';
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (env.PUSH_DISPATCH_SECRET) headers['x-push-dispatch-secret'] = env.PUSH_DISPATCH_SECRET;
    const pRes = await fetch(portalUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        eventId,
        customerId,
        customerName: input.customerName || null,
        txType: input.txType,
        channel: channelId,
        amount,
        newBalance: input.newBalance ?? null,
        paymentMethod: input.paymentMethod || 'CASH',
        invoiceNo: input.invoiceNo || '',
        reference: input.reference || '',
        titleEn: input.titleEn,
        bodyEn: input.bodyEn,
        titleAr: input.titleAr,
        bodyAr: input.bodyAr,
        deepLink,
        metadata: input.metadata || {}
      })
    });
    if (pRes.ok) {
      const pJson: any = await pRes.json().catch(() => ({}));
      portalSent = Number(pJson?.dispatched || 0);
    }
  } catch {}

  const totalSent = fcmSent + portalSent;
  if (totalSent > 0) {
    await db.execute({
      sql: `UPDATE CustomerNotification SET deliveryStatus = 'SENT', sentCount = MAX(sentCount, ?), sentAt = COALESCE(sentAt, datetime('now')) WHERE eventId = ?`,
      args: [totalSent, eventId]
    }).catch(() => {});
  }
}
