// askar-khata-pwa/api/fcmHttpV1.js
/**
 * Zero-dependency Firebase Cloud Messaging (FCM) HTTP v1 sender for Vercel Portal API.
 */
import crypto from 'crypto';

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
      const jsonStr = trimmed.startsWith('{') ? trimmed : Buffer.from(trimmed, 'base64').toString('utf8');
      const parsed = JSON.parse(jsonStr);
      if (parsed.project_id && parsed.client_email && parsed.private_key) return parsed;
    } catch {}
  }

  const projectId = process.env.FCM_PROJECT_ID || process.env.FIREBASE_PROJECT_ID || '';
  const clientEmail = process.env.FCM_CLIENT_EMAIL || process.env.FIREBASE_CLIENT_EMAIL || '';
  const privateKey = (process.env.FCM_PRIVATE_KEY || process.env.FIREBASE_PRIVATE_KEY || '').replace(/\\n/g, '\n');
  if (projectId && clientEmail && privateKey) {
    return { project_id: projectId.trim(), client_email: clientEmail.trim(), private_key: privateKey };
  }
  return null;
}

export function getFcmStatus() {
  const sa = resolveServiceAccount();
  return { configured: Boolean(sa), projectId: sa?.project_id || null };
}

async function getAccessToken(sa) {
  const now = Date.now();
  if (cachedToken && now < cachedTokenExpiresAt - 120_000) {
    return cachedToken;
  }

  const iat = Math.floor(now / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64UrlEncode(JSON.stringify({
    iss: sa.client_email,
    scope: FCM_SCOPE,
    aud: TOKEN_URL,
    iat,
    exp: iat + 3600
  }));

  const signingInput = `${header}.${claims}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const sig = base64UrlEncode(signer.sign(String(sa.private_key).replace(/\\n/g, '\n')));

  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${signingInput}.${sig}`
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(data.error_description || data.error || `FCM OAuth HTTP ${res.status}`);
  }
  cachedToken = data.access_token;
  cachedTokenExpiresAt = now + (Number(data.expires_in || 3600) * 1000);
  return cachedToken;
}

export async function sendFcmV1Message({ token, title, body, channelId = 'transactions_high', tag = '', data = {} }) {
  const sa = resolveServiceAccount();
  if (!sa) return { success: false, configured: false, error: 'FCM service account not configured' };

  const accessToken = await getAccessToken(sa);
  const strData = {};
  for (const [k, v] of Object.entries({ ...data, title: String(title || ''), body: String(body || ''), channelId })) {
    if (v === undefined || v === null) continue;
    strData[String(k)] = typeof v === 'string' ? v : (typeof v === 'object' ? JSON.stringify(v) : String(v));
  }

  const res = await fetch(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      message: {
        token,
        notification: { title: String(title || 'Layali Supermarket'), body: String(body || '') },
        data: strData,
        android: {
          priority: 'HIGH',
          ttl: '86400s',
          notification: {
            title: String(title || 'Layali Supermarket'),
            body: String(body || ''),
            channel_id: String(channelId || 'transactions_high'),
            tag: String(tag || ''),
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

  const respJson = await res.json().catch(() => ({}));
  if (!res.ok) {
    const code = respJson?.error?.details?.find?.((d) => d.errorCode)?.errorCode || respJson?.error?.status || String(res.status);
    return {
      success: false,
      configured: true,
      unregistered: res.status === 404 || res.status === 410 || /UNREGISTERED|NOT_FOUND/i.test(String(code)),
      error: respJson?.error?.message || `FCM HTTP ${res.status}`
    };
  }
  return { success: true, configured: true, messageId: respJson?.name || null };
}
