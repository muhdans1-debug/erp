// Zero-dependency MDM Security, Supply-Chain Origin Validation & Android FCM Wake Helper

const DEFAULT_ALLOWED_ARTIFACT_HOSTS = [
  'askar-control-api.layali-askar-pos.workers.dev',
  'askar-master.tail8d0b17.ts.net',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'askar-pos-mvp.vercel.app',
  'releases.askarpos.com'
];

/**
 * Validates that downloadable update artifacts (ZIPs, Electron installers, Capgo bundles, APKs)
 * strictly originate from HTTPS trusted release hosts configured via ALLOWED_ARTIFACT_ORIGINS.
 */
export function validateArtifactUrl(
  rawUrl: unknown,
  extraOriginsCsv?: string
): { ok: boolean; url?: string; error?: string } {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    return { ok: false, error: 'Missing artifactUrl / bundleUrl.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Invalid artifact URL format.' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Artifact downloads must use HTTPS.' };
  }

  const host = parsed.hostname.toLowerCase();
  const extraHosts = String(extraOriginsCsv || '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
    .map((entry) => {
      try {
        return entry.includes('://') ? new URL(entry).hostname.toLowerCase() : entry;
      } catch {
        return entry;
      }
    });

  const allowedExact = new Set([...DEFAULT_ALLOWED_ARTIFACT_HOSTS, ...extraHosts]);
  const isR2Wildcard = host.endsWith('.r2.dev') || host.endsWith('.r2.cloudflarestorage.com');

  if (!allowedExact.has(host) && !isR2Wildcard) {
    return {
      ok: false,
      error: `Artifact host '${host}' is not in ALLOWED_ARTIFACT_ORIGINS.`
    };
  }
  return { ok: true, url: parsed.toString() };
}

function toBase64Url(input: Uint8Array | string): string {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const b64 = pem
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/\s+/g, '');
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

let cachedFcmToken: { token: string; expiresAt: number } | null = null;

/**
 * Dispatches an FCM HTTP v1 high-priority data-only silent wake push to wake sleeping
 * Android Sunmi/tablet terminals so they reconnect WSS and fetch pending Ed25519 commands.
 */
export async function sendAndroidMdmWakePush(
  env: { FCM_SERVICE_ACCOUNT_JSON?: string },
  fcmToken: string,
  payload: Record<string, string>
): Promise<{ sent: boolean; reason?: string }> {
  const cleanToken = String(fcmToken || '').trim();
  const rawJson = String(env?.FCM_SERVICE_ACCOUNT_JSON || '').trim();
  if (!cleanToken) return { sent: false, reason: 'NO_FCM_TOKEN' };
  if (!rawJson) return { sent: false, reason: 'FCM_NOT_CONFIGURED' };

  try {
    const sa = JSON.parse(rawJson);
    if (!sa?.project_id || !sa?.client_email || !sa?.private_key) {
      return { sent: false, reason: 'INVALID_FCM_SERVICE_ACCOUNT' };
    }

    const nowSec = Math.floor(Date.now() / 1000);
    let accessToken =
      cachedFcmToken && cachedFcmToken.expiresAt > Date.now() + 60_000
        ? cachedFcmToken.token
        : '';

    if (!accessToken) {
      const headerB64 = toBase64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
      const claimB64 = toBase64Url(
        JSON.stringify({
          iss: sa.client_email,
          scope: 'https://www.googleapis.com/auth/firebase.messaging',
          aud: 'https://oauth2.googleapis.com/token',
          iat: nowSec,
          exp: nowSec + 3600
        })
      );
      const signingInput = `${headerB64}.${claimB64}`;
      const key = await crypto.subtle.importKey(
        'pkcs8',
        pemToArrayBuffer(String(sa.private_key).replace(/\\n/g, '\n')),
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['sign']
      );
      const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(signingInput));
      const assertion = `${signingInput}.${toBase64Url(new Uint8Array(sig))}`;

      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion
        }).toString()
      });
      if (!tokenRes.ok) return { sent: false, reason: `OAUTH_${tokenRes.status}` };
      const tokenData = (await tokenRes.json()) as { access_token?: string; expires_in?: number };
      if (!tokenData?.access_token) return { sent: false, reason: 'NO_ACCESS_TOKEN' };
      accessToken = tokenData.access_token;
      cachedFcmToken = {
        token: accessToken,
        expiresAt: Date.now() + Number(tokenData.expires_in || 3500) * 1000
      };
    }

    const fcmRes = await fetch(
      `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(sa.project_id)}/messages:send`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          message: {
            token: cleanToken,
            data: { type: 'ASKAR_MDM_WAKE', ...payload },
            android: {
              priority: 'high',
              ttl: '120s'
            }
          }
        })
      }
    );
    return fcmRes.ok ? { sent: true } : { sent: false, reason: `FCM_${fcmRes.status}` };
  } catch (err: any) {
    return { sent: false, reason: String(err?.message || 'FCM_ERROR').slice(0, 80) };
  }
}
