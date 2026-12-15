// pos-mvp/services/fcmHttpV1.js
/**
 * Zero-dependency Firebase Cloud Messaging (FCM) HTTP v1 Dispatcher.
 * Uses Node's native crypto.createSign (RS256) + fetch — no firebase-admin SDK required.
 * Works seamlessly once FCM_SERVICE_ACCOUNT_JSON (or FCM_PROJECT_ID + FCM_CLIENT_EMAIL + FCM_PRIVATE_KEY)
 * or keys/firebase-service-account.json is configured.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';

let cachedToken = null;
let cachedTokenExpiresAt = 0;

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function resolveServiceAccount() {
  const raw = process.env.FCM_SERVICE_ACCOUNT_JSON || process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '';
  if (raw && raw.trim()) {
    const trimmed = raw.trim();
    try {
      if (trimmed.startsWith('{')) {
        const parsed = JSON.parse(trimmed);
        if (parsed.project_id && parsed.client_email && parsed.private_key) return parsed;
      } else if (fs.existsSync(trimmed)) {
        const parsed = JSON.parse(fs.readFileSync(trimmed, 'utf8'));
        if (parsed.project_id && parsed.client_email && parsed.private_key) return parsed;
      } else {
        const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
        const parsed = JSON.parse(decoded);
        if (parsed.project_id && parsed.client_email && parsed.private_key) return parsed;
      }
    } catch {
      // ignore invalid env payload
    }
  }

  const projectId = process.env.FCM_PROJECT_ID || process.env.FIREBASE_PROJECT_ID || '';
  const clientEmail = process.env.FCM_CLIENT_EMAIL || process.env.FIREBASE_CLIENT_EMAIL || '';
  const privateKey = (process.env.FCM_PRIVATE_KEY || process.env.FIREBASE_PRIVATE_KEY || '').replace(/\\n/g, '\n');
  if (projectId && clientEmail && privateKey) {
    return { project_id: projectId.trim(), client_email: clientEmail.trim(), private_key: privateKey };
  }

  const candidateFiles = [
    path.resolve(process.cwd(), 'firebase-service-account.json'),
    path.resolve(process.cwd(), 'pos-mvp/firebase-service-account.json'),
    path.resolve(process.cwd(), 'keys/firebase-service-account.json'),
    path.resolve(process.cwd(), '../keys/firebase-service-account.json')
  ];
  for (const filePath of candidateFiles) {
    try {
      if (fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (parsed.project_id && parsed.client_email && parsed.private_key) return parsed;
      }
    } catch {
      // skip invalid file
    }
  }

  return null;
}

export function isFcmConfigured() {
  return Boolean(resolveServiceAccount());
}

export function getFcmStatus() {
  const sa = resolveServiceAccount();
  return {
    configured: Boolean(sa),
    projectId: sa?.project_id || null,
    clientEmail: sa?.client_email || null
  };
}

export async function getFcmAccessToken(sa = resolveServiceAccount()) {
  if (!sa) return null;

  const now = Date.now();
  if (cachedToken && now < cachedTokenExpiresAt - 120_000) {
    return { accessToken: cachedToken, projectId: sa.project_id };
  }

  const iat = Math.floor(now / 1000);
  const exp = iat + 3600;
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claimSet = base64UrlEncode(JSON.stringify({
    iss: sa.client_email,
    scope: FCM_SCOPE,
    aud: TOKEN_URL,
    iat,
    exp
  }));

  const signingInput = `${header}.${claimSet}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = base64UrlEncode(signer.sign(String(sa.private_key).replace(/\\n/g, '\n')));
  const jwtAssertion = `${signingInput}.${signature}`;

  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwtAssertion
    })
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(data.error_description || data.error || `OAuth token request failed (${res.status})`);
  }

  cachedToken = data.access_token;
  cachedTokenExpiresAt = now + (Number(data.expires_in || 3600) * 1000);
  return { accessToken: cachedToken, projectId: sa.project_id };
}

function stringifyDataMap(obj = {}) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    out[String(k)] = typeof v === 'string' ? v : (typeof v === 'object' ? JSON.stringify(v) : String(v));
  }
  return out;
}

export async function sendFcmV1Message({
  token,
  title,
  body,
  channelId = 'transactions_high',
  tag = '',
  data = {}
}) {
  if (!token) return { success: false, error: 'Missing FCM device token' };

  const sa = resolveServiceAccount();
  if (!sa) {
    return { success: false, configured: false, error: 'FCM service account not configured' };
  }

  const { accessToken, projectId } = await getFcmAccessToken(sa);
  const endpoint = `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`;

  const messagePayload = {
    message: {
      token,
      notification: {
        title: String(title || 'Layali Supermarket'),
        body: String(body || '')
      },
      data: stringifyDataMap({
        ...data,
        title: String(title || ''),
        body: String(body || ''),
        channelId: String(channelId || 'transactions_high')
      }),
      android: {
        priority: 'HIGH',
        ttl: '86400s',
        notification: {
          title: String(title || 'Layali Supermarket'),
          body: String(body || ''),
          channel_id: String(channelId || 'transactions_high'),
          tag: String(tag || data?.eventId || ''),
          icon: 'ic_stat_layali',
          color: '#0071E3',
          sound: 'default',
          default_vibrate_timings: true,
          notification_priority: 'PRIORITY_HIGH',
          visibility: 'PUBLIC'
        }
      }
    }
  };

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(messagePayload)
  });

  const respJson = await res.json().catch(() => ({}));
  if (!res.ok) {
    const fcmErrorCode =
      respJson?.error?.details?.find?.((d) => d.errorCode)?.errorCode ||
      respJson?.error?.status ||
      String(res.status);
    const unregistered =
      res.status === 404 ||
      res.status === 410 ||
      /UNREGISTERED|NOT_FOUND|INVALID_ARGUMENT/i.test(String(fcmErrorCode));
    return {
      success: false,
      configured: true,
      statusCode: res.status,
      errorCode: fcmErrorCode,
      unregistered,
      error: respJson?.error?.message || `FCM HTTP ${res.status}`
    };
  }

  return {
    success: true,
    configured: true,
    messageId: respJson?.name || null
  };
}
