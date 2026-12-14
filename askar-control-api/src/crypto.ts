const encoder = new TextEncoder();

export async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', encoder.encode(input));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function verifyPbkdf2Password(password: string, storedHash: string): Promise<boolean> {
  if (!password || !storedHash) return false;
  const parts = storedHash.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2_sha256') return false;
  const iterations = Number(parts[1]);
  const salt = parts[2];
  const expectedHex = parts[3];
  if (!iterations || !salt || !expectedHex) return false;

  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );

  const derived = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: encoder.encode(salt),
      iterations,
      hash: 'SHA-256'
    },
    keyMaterial,
    256
  );

  const derivedHex = Array.from(new Uint8Array(derived))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  return timingSafeEqualHex(derivedHex, expectedHex);
}

function toBase64Url(bytes: Uint8Array): string {
  let str = '';
  for (const b of bytes) str += String.fromCharCode(b);
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(str: string): Uint8Array {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export interface FounderJwtPayload {
  sub: string;
  role: 'FOUNDER';
  epoch: number;
  uaHash: string;
  iat: number;
  exp: number;
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

export async function signFounderJwt(
  payload: Omit<FounderJwtPayload, 'iat' | 'exp'>,
  secret: string,
  ttlSeconds = 900
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const fullPayload: FounderJwtPayload = {
    ...payload,
    iat: now,
    exp: now + ttlSeconds
  };
  const headerB64 = toBase64Url(encoder.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const bodyB64 = toBase64Url(encoder.encode(JSON.stringify(fullPayload)));
  const unsigned = `${headerB64}.${bodyB64}`;

  const key = await importHmacKey(secret);
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(unsigned));
  return `${unsigned}.${toBase64Url(new Uint8Array(sig))}`;
}

export async function verifyFounderJwt(token: string, secret: string): Promise<FounderJwtPayload | null> {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [headerB64, bodyB64, sigB64] = parts;
    const unsigned = `${headerB64}.${bodyB64}`;
    const key = await importHmacKey(secret);
    const sigBytes = fromBase64Url(sigB64);
    const valid = await crypto.subtle.verify('HMAC', key, sigBytes, encoder.encode(unsigned));
    if (!valid) return null;

    const payloadJson = new TextDecoder().decode(fromBase64Url(bodyB64));
    const payload = JSON.parse(payloadJson) as FounderJwtPayload & { typ?: string };
    const now = Math.floor(Date.now() / 1000);
    if (!payload.exp || payload.exp < now || payload.role !== 'FOUNDER' || payload.typ === 'MERCHANT_JWT') {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

export interface MerchantJwtPayload {
  sub: string;
  role: 'ONBOARDING_APPLICANT' | 'MERCHANT_OWNER';
  typ: 'MERCHANT_JWT';
  phone: string;
  storeId?: string;
  iat: number;
  exp: number;
}

export async function deriveMerchantJwtSecret(env: {
  MERCHANT_JWT_SECRET?: string;
  CONTROL_JWT_SECRET: string;
}): Promise<string> {
  const explicit = (env.MERCHANT_JWT_SECRET || '').trim();
  if (explicit) return explicit;
  return sha256Hex(`askar-merchant-jwt-v1:${env.CONTROL_JWT_SECRET}`);
}

export async function signMerchantJwt(
  payload: Omit<MerchantJwtPayload, 'typ' | 'iat' | 'exp'>,
  secret: string,
  ttlSeconds = 900
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const fullPayload: MerchantJwtPayload = {
    ...payload,
    typ: 'MERCHANT_JWT',
    iat: now,
    exp: now + ttlSeconds
  };
  const headerB64 = toBase64Url(encoder.encode(JSON.stringify({ alg: 'HS256', typ: 'MERCHANT_JWT' })));
  const bodyB64 = toBase64Url(encoder.encode(JSON.stringify(fullPayload)));
  const unsigned = `${headerB64}.${bodyB64}`;

  const key = await importHmacKey(secret);
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(unsigned));
  return `${unsigned}.${toBase64Url(new Uint8Array(sig))}`;
}

export async function verifyMerchantJwt(
  token: string,
  secret: string
): Promise<MerchantJwtPayload | null> {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [headerB64, bodyB64, sigB64] = parts;
    const unsigned = `${headerB64}.${bodyB64}`;
    const key = await importHmacKey(secret);
    const sigBytes = fromBase64Url(sigB64);
    const valid = await crypto.subtle.verify('HMAC', key, sigBytes, encoder.encode(unsigned));
    if (!valid) return null;

    const payloadJson = new TextDecoder().decode(fromBase64Url(bodyB64));
    const payload = JSON.parse(payloadJson) as MerchantJwtPayload;
    const now = Math.floor(Date.now() / 1000);
    if (
      !payload.exp ||
      payload.exp < now ||
      payload.typ !== 'MERCHANT_JWT' ||
      (payload.role !== 'ONBOARDING_APPLICANT' && payload.role !== 'MERCHANT_OWNER')
    ) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}
