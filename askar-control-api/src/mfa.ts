const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function randomChallengeB64Url(numBytes = 32): string {
  const bytes = new Uint8Array(numBytes);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let str = '';
  for (const b of bytes) str += String.fromCharCode(b);
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlToBytes(b64u: string): Uint8Array {
  const padded = b64u.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((b64u.length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function generateBase32Secret(byteLen = 20): string {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

function decodeBase32(secret: string): Uint8Array {
  const clean = secret.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

async function hotpCode(keyBytes: Uint8Array, counter: number): Promise<string> {
  const counterBuf = new ArrayBuffer(8);
  const view = new DataView(counterBuf);
  const high = Math.floor(counter / 0x100000000);
  const low = counter >>> 0;
  view.setUint32(0, high, false);
  view.setUint32(4, low, false);

  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign']
  );
  const hmac = new Uint8Array(await crypto.subtle.sign('HMAC', key, counterBuf));
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binCode =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(binCode % 1_000_000).padStart(6, '0');
}

export async function verifyTotpCode(secretBase32: string, code: string, window = 1): Promise<boolean> {
  const clean = String(code || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(clean) || !secretBase32) return false;
  const keyBytes = decodeBase32(secretBase32);
  if (keyBytes.length < 10) return false;

  const currentStep = Math.floor(Date.now() / 1000 / 30);
  for (let delta = -window; delta <= window; delta++) {
    const candidate = await hotpCode(keyBytes, currentStep + delta);
    let diff = 0;
    for (let i = 0; i < 6; i++) diff |= candidate.charCodeAt(i) ^ clean.charCodeAt(i);
    if (diff === 0) return true;
  }
  return false;
}

// Convert ASN.1 DER-encoded ECDSA signature into raw 64-byte IEEE P1363 (r || s) for Web Crypto P-256
function derEcdsaToP1363(der: Uint8Array): Uint8Array | null {
  if (der.length < 8 || der[0] !== 0x30) return null;
  let offset = 2;
  if (der[1] & 0x80) {
    const lenBytes = der[1] & 0x7f;
    offset = 2 + lenBytes;
  }
  if (der[offset] !== 0x02) return null;
  const rLen = der[offset + 1];
  const rStart = offset + 2;
  const rBytes = der.slice(rStart, rStart + rLen);
  offset = rStart + rLen;
  if (der[offset] !== 0x02) return null;
  const sLen = der[offset + 1];
  const sStart = offset + 2;
  const sBytes = der.slice(sStart, sStart + sLen);

  const out = new Uint8Array(64);
  const copyTrimmed = (src: Uint8Array, destOffset: number) => {
    const trimmed = src.length > 32 ? src.slice(src.length - 32) : src;
    out.set(trimmed, destOffset + (32 - trimmed.length));
  };
  copyTrimmed(rBytes, 0);
  copyTrimmed(sBytes, 32);
  return out;
}

export async function verifyWebAuthnAssertion(params: {
  publicKeySpkiB64: string;
  storedSignCount: number;
  expectedChallenge: string;
  expectedOrigin: string;
  expectedRpId: string;
  clientDataJSONB64: string;
  authenticatorDataB64: string;
  signatureB64: string;
}): Promise<{ ok: boolean; newSignCount: number; reason?: string }> {
  try {
    const clientDataBytes = base64UrlToBytes(params.clientDataJSONB64);
    const clientData = JSON.parse(new TextDecoder().decode(clientDataBytes));
    if (clientData?.type !== 'webauthn.get') {
      return { ok: false, newSignCount: params.storedSignCount, reason: 'Invalid WebAuthn type' };
    }
    if (clientData?.challenge !== params.expectedChallenge) {
      return { ok: false, newSignCount: params.storedSignCount, reason: 'Challenge mismatch' };
    }
    if (params.expectedOrigin && clientData?.origin !== params.expectedOrigin) {
      return { ok: false, newSignCount: params.storedSignCount, reason: 'Origin mismatch' };
    }

    const authData = base64UrlToBytes(params.authenticatorDataB64);
    if (authData.length < 37) {
      return { ok: false, newSignCount: params.storedSignCount, reason: 'Malformed authenticatorData' };
    }

    // Verify RP ID SHA-256 hash matches host
    const rpIdHashExpected = new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(params.expectedRpId))
    );
    const rpIdHashActual = authData.slice(0, 32);
    for (let i = 0; i < 32; i++) {
      if (rpIdHashActual[i] !== rpIdHashExpected[i]) {
        return { ok: false, newSignCount: params.storedSignCount, reason: 'RP ID hash mismatch' };
      }
    }

    const flags = authData[32];
    const userPresent = (flags & 0x01) !== 0;
    if (!userPresent) {
      return { ok: false, newSignCount: params.storedSignCount, reason: 'User presence bit missing' };
    }

    const view = new DataView(authData.buffer, authData.byteOffset, authData.byteLength);
    const newSignCount = view.getUint32(33, false);
    if (params.storedSignCount > 0 && newSignCount > 0 && newSignCount <= params.storedSignCount) {
      return { ok: false, newSignCount: params.storedSignCount, reason: 'SignCount regression detected (possible cloned key)' };
    }

    const clientDataHash = new Uint8Array(
      await crypto.subtle.digest('SHA-256', clientDataBytes)
    );
    const signedPayload = new Uint8Array(authData.length + clientDataHash.length);
    signedPayload.set(authData, 0);
    signedPayload.set(clientDataHash, authData.length);

    const spkiBytes = base64UrlToBytes(params.publicKeySpkiB64);
    const key = await crypto.subtle.importKey(
      'spki',
      spkiBytes,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    );

    const derSig = base64UrlToBytes(params.signatureB64);
    const p1363Sig = derEcdsaToP1363(derSig);
    if (!p1363Sig) {
      return { ok: false, newSignCount: params.storedSignCount, reason: 'Invalid ECDSA DER signature' };
    }

    const verified = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      p1363Sig,
      signedPayload
    );

    return verified
      ? { ok: true, newSignCount }
      : { ok: false, newSignCount: params.storedSignCount, reason: 'Signature verification failed' };
  } catch (err: any) {
    return { ok: false, newSignCount: params.storedSignCount, reason: err?.message || 'WebAuthn error' };
  }
}
