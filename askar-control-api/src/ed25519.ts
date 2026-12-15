export async function signControlCommandEd25519(
  privateJwkJson: string,
  canonicalMessage: string
): Promise<string> {
  const jwk = JSON.parse(privateJwkJson);
  const key = await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'Ed25519' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign(
    'Ed25519',
    key,
    new TextEncoder().encode(canonicalMessage)
  );
  const bytes = new Uint8Array(sigBuf);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function buildCanonicalCommandPayload(cmd: {
  id: string;
  storeId: string;
  commandType: string;
  nonce: string;
  issuedAt: string;
  expiresAt: string;
  payloadJson: string;
}): string {
  return `${cmd.id}|${cmd.storeId}|${cmd.commandType}|${cmd.nonce}|${cmd.issuedAt}|${cmd.expiresAt}|${cmd.payloadJson}`;
}
