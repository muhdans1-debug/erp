// Authoritative Control Plane Ed25519 Verification Keyring (Public Keys Only — Never Holds Signing Secrets)
export const CONTROL_PLANE_ED25519_PUBLIC_KEY_PEM =
  "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAv1gRmryckAkwYM0Aq8SB8Piwrhkzg5ruzBFZ5yzb7rY=\n-----END PUBLIC KEY-----\n";

export const CONTROL_PLANE_ED25519_PUBLIC_KEYS = (() => {
  const keyring = {
    k1: CONTROL_PLANE_ED25519_PUBLIC_KEY_PEM
  };
  try {
    const extraRaw = process.env.CONTROL_ED25519_EXTRA_KEYS_JSON;
    if (extraRaw) {
      const parsed = JSON.parse(extraRaw);
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string' && v.includes('BEGIN PUBLIC KEY')) {
            keyring[String(k)] = v;
          }
        }
      }
    }
  } catch {}
  return keyring;
})();
