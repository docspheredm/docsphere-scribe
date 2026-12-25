// End-to-end encryption for everything the phone and computer pass through the server.
// The key is created on the computer and reaches the phone only inside the QR code's
// URL fragment (#k=…), which browsers never send to a server.

const toB64Url = (bytes: Uint8Array): string => {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const fromB64Url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

export type SealedKind = 'photo' | 'dictation' | 'result';

export const newSessionKey = (): string => toB64Url(crypto.getRandomValues(new Uint8Array(32)));

export const keyFromHash = (hash: string): string => new URLSearchParams(hash.replace(/^#/, '')).get('k') || '';

async function importKey(key: string): Promise<CryptoKey> {
  const raw = fromB64Url(key);
  if (raw.length !== 32) throw new Error('Missing session key');
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

// Binding the session and kind stops a stored item being replayed somewhere else.
const context = (sessionId: string, kind: SealedKind) => new TextEncoder().encode(`${sessionId}:${kind}`);

export async function seal(key: string, sessionId: string, kind: SealedKind, value: unknown): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: context(sessionId, kind) },
    await importKey(key),
    new TextEncoder().encode(JSON.stringify(value)),
  );
  return `v1.${toB64Url(iv)}.${toB64Url(new Uint8Array(data))}`;
}

export async function unseal<T>(key: string, sessionId: string, kind: SealedKind, sealed: string): Promise<T> {
  const [version, iv, data] = sealed.split('.');
  if (version !== 'v1' || !iv || !data) throw new Error('Unrecognised encrypted item');
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromB64Url(iv), additionalData: context(sessionId, kind) },
    await importKey(key),
    fromB64Url(data),
  );
  return JSON.parse(new TextDecoder().decode(plain)) as T;
}
