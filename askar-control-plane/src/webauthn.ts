import { controlFetch } from './api';

function bufferToBase64Url(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let str = '';
  for (const b of bytes) str += String.fromCharCode(b);
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToUint8Array(b64u: string): Uint8Array {
  const padded = b64u.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((b64u.length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function isWebAuthnSupported(): boolean {
  return typeof window !== 'undefined' && Boolean(window.PublicKeyCredential && navigator.credentials);
}

export async function enrollFounderPasskey(label: string) {
  if (!isWebAuthnSupported()) {
    throw new Error('WebAuthn / Passkeys are not supported in this browser context.');
  }

  const opts = await controlFetch('/auth/passkey/register-options', { method: 'POST' });
  const cred = (await navigator.credentials.create({
    publicKey: {
      challenge: base64UrlToUint8Array(opts.challenge) as BufferSource,
      rp: {
        name: 'Askar Control Plane',
        id: window.location.hostname
      },
      user: {
        id: new TextEncoder().encode(opts.user.id),
        name: opts.user.name,
        displayName: opts.user.displayName
      },
      pubKeyCredParams: [{ alg: -7, type: 'public-key' }],
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'required'
      },
      timeout: 60000,
      excludeCredentials: (opts.excludeCredentials || []).map((c: any) => ({
        id: base64UrlToUint8Array(c.id) as BufferSource,
        type: 'public-key'
      }))
    }
  })) as PublicKeyCredential | null;

  if (!cred) throw new Error('Passkey enrollment was cancelled.');
  const resp = cred.response as AuthenticatorAttestationResponse;
  const spki = resp.getPublicKey?.();
  if (!spki) {
    throw new Error('Browser did not expose SPKI public key. Please use modern Chrome, Edge, or Safari.');
  }

  const alg = resp.getPublicKeyAlgorithm?.() ?? -7;
  const transports = resp.getTransports?.() || ['internal'];

  return controlFetch('/auth/passkey/register-verify', {
    method: 'POST',
    body: JSON.stringify({
      challenge: opts.challenge,
      credentialId: cred.id,
      publicKeySpkiB64: bufferToBase64Url(spki),
      alg,
      transports,
      label
    })
  });
}

export async function loginWithFounderPasskey() {
  if (!isWebAuthnSupported()) {
    throw new Error('WebAuthn / Passkeys are not supported in this browser.');
  }

  const opts = await controlFetch('/auth/passkey/login-options', { method: 'POST' });
  const assertion = (await navigator.credentials.get({
    publicKey: {
      challenge: base64UrlToUint8Array(opts.challenge) as BufferSource,
      rpId: window.location.hostname,
      userVerification: 'required',
      timeout: 60000,
      allowCredentials: (opts.allowCredentials || []).map((c: any) => ({
        id: base64UrlToUint8Array(c.id) as BufferSource,
        type: 'public-key',
        transports: c.transports
      }))
    }
  })) as PublicKeyCredential | null;

  if (!assertion) throw new Error('Passkey verification cancelled.');
  const resp = assertion.response as AuthenticatorAssertionResponse;

  return controlFetch('/auth/passkey/login-verify', {
    method: 'POST',
    body: JSON.stringify({
      challenge: opts.challenge,
      rpId: window.location.hostname,
      id: assertion.id,
      response: {
        clientDataJSON: bufferToBase64Url(resp.clientDataJSON),
        authenticatorData: bufferToBase64Url(resp.authenticatorData),
        signature: bufferToBase64Url(resp.signature)
      }
    })
  });
}
