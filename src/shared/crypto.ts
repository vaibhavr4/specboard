// Isomorphic zero-dependency cryptography for specboard multiplayer rooms.
// Uses WebCrypto (globalThis.crypto.subtle) + CompressionStream, available natively in Node 20+ and browsers.
//
// Security properties (passive-relay confidential + active-relay tamper/replay/spoof resistance):
// - 256-bit room secret (#k=) expanded via HKDF-SHA256 into separate keys per direction (h2g, g2h, presence).
// - Mandatory structured AAD: v2|roomId|dir|sender|recipient|epoch|counter prevents replay, reorder, reflection & re-attribution.
// - Ed25519 Host signing keypair (#h= public key in link, roomId = H(pubKey)) prevents roomId squatting and Host impersonation.
// - Transparent gzip compression for payloads > 8 KiB (with strict 4 MiB decompression limit against zip bombs).

const enc = new TextEncoder();
const dec = new TextDecoder();

const GZIP_THRESHOLD_BYTES = 8 * 1024;
const MAX_DECOMPRESSED_BYTES = 4 * 1024 * 1024;

export type CryptoDir = 'h2g' | 'g2h' | 'presence';

export function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(str: string): Uint8Array<ArrayBuffer> {
  if (!str || !/^[A-Za-z0-9_-]+$/.test(str)) throw new Error('invalid base64url');
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + pad;
  const bin = atob(b64);
  const buf = new ArrayBuffer(bin.length);
  const out = new Uint8Array(buf);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Generate a fresh 256-bit room key encoded as base64url (43 chars). Lives strictly in the URL #fragment. */
export function generateRoomKey(): string {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

/** Validate and import a base64url 256-bit room key directly for AES-256-GCM (low-level helper). */
export async function importRoomKey(keyB64: string): Promise<CryptoKey> {
  const raw = fromBase64Url(keyB64);
  if (raw.byteLength !== 32) throw new Error('room key must be 256 bits');
  return globalThis.crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export interface RoomKeys {
  h2g: CryptoKey;
  g2h: CryptoKey;
  presence: CryptoKey;
}

/** Derive separate non-extractable AES-256-GCM subkeys per direction via HKDF-SHA256. */
export async function deriveRoomKeys(roomKeyB64: string, roomId: string): Promise<RoomKeys> {
  if (!roomId) throw new Error('roomId is required for key derivation');
  const raw = fromBase64Url(roomKeyB64);
  if (raw.byteLength !== 32) throw new Error('room key must be 256 bits');
  const base = await globalThis.crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
  const salt = enc.encode(`specboard-salt:${roomId}`);
  const derive = (dir: CryptoDir) =>
    globalThis.crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode(`specboard-v2:${dir}`) },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
  const [h2g, g2h, presence] = await Promise.all([derive('h2g'), derive('g2h'), derive('presence')]);
  return { h2g, g2h, presence };
}

export interface HostKeypair {
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  pubB64: string;
}

/** Generate an ephemeral Ed25519 Host signing keypair for the room. */
export async function generateHostKeypair(): Promise<HostKeypair> {
  const kp = (await globalThis.crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as {
    privateKey: CryptoKey;
    publicKey: CryptoKey;
  };
  const rawPub = new Uint8Array(await globalThis.crypto.subtle.exportKey('raw', kp.publicKey));
  return { privateKey: kp.privateKey, publicKey: kp.publicKey, pubB64: toBase64Url(rawPub) };
}

/** Import a 32-byte raw Ed25519 Host public key from the invite URL #h= fragment. */
export async function importHostVerifyKey(pubB64: string): Promise<CryptoKey> {
  const raw = fromBase64Url(pubB64);
  if (raw.byteLength !== 32) throw new Error('host public key must be 256 bits');
  return globalThis.crypto.subtle.importKey('raw', raw, 'Ed25519', false, ['verify']);
}

/** Deterministically bind roomId to the Host's Ed25519 public key (128-bit SHA-256 prefix). */
export async function roomIdFromPubKey(pubB64: string): Promise<string> {
  const raw = fromBase64Url(pubB64);
  if (raw.byteLength !== 32) throw new Error('host public key must be 256 bits');
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', raw));
  return `r_${toBase64Url(digest.subarray(0, 16))}`;
}

/** SHA-256 hex digest (used to hash invite tokens so the Relay never sees plaintext invite tokens). */
export async function sha256Hex(input: string): Promise<string> {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', enc.encode(input)));
  let hex = '';
  for (let i = 0; i < digest.length; i++) hex += digest[i]!.toString(16).padStart(2, '0');
  return hex;
}

export interface AadParts {
  version?: number;
  roomId: string;
  dir: CryptoDir;
  sender: string;
  recipient: string;
  counter: number;
  epoch?: number;
}

/** Canonical AAD string binding version, room, direction, sender, recipient, epoch and monotonic counter. */
export function buildAad(p: AadParts): string {
  if (!p.roomId || !p.sender || !p.recipient) throw new Error('AAD requires roomId, sender, and recipient');
  return `v${p.version ?? 2}|${p.roomId}|${p.dir}|${p.sender}|${p.recipient}|${p.epoch ?? 0}|${p.counter}`;
}

export interface EncryptedEnvelope {
  /** Base64url 96-bit random IV. */
  iv: string;
  /** Base64url AES-256-GCM ciphertext + 128-bit auth tag. */
  ct: string;
  /** Monotonic per-sender counter bound into AAD. */
  c?: number;
  /** Optional room/session epoch bound into AAD. */
  e?: number;
  /** True when the plaintext JSON was gzip-compressed before encryption. */
  gz?: boolean;
  /** Optional Ed25519 Host signature over `aad|iv|ct` (for h2g Host-originated frames). */
  sig?: string;
}

async function gzipBytes(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const cs = new CompressionStream('gzip');
  const writer = cs.writable.getWriter();
  void writer.write(bytes).then(() => writer.close());
  const ab = await new Response(cs.readable).arrayBuffer();
  return new Uint8Array(ab);
}

async function gunzipBytes(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const ds = new DecompressionStream('gzip');
  const writer = ds.writable.getWriter();
  void writer.write(bytes).then(() => writer.close()).catch(() => {});
  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_DECOMPRESSED_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error('decompressed payload exceeds limit');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(new ArrayBuffer(total));
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/**
 * Encrypt any JSON-serializable payload with mandatory non-empty AAD.
 * Automatically gzips payloads larger than 8 KiB when CompressionStream is available.
 * Optionally signs `aad|iv|ct` with the Host's Ed25519 private key.
 */
export async function encryptPayload(
  key: CryptoKey,
  payload: unknown,
  aad: string,
  opts?: { counter?: number; epoch?: number; signKey?: CryptoKey; compress?: boolean },
): Promise<EncryptedEnvelope> {
  if (!aad) throw new Error('non-empty AAD is required');
  const ivBuf = new ArrayBuffer(12);
  const iv = new Uint8Array(ivBuf);
  globalThis.crypto.getRandomValues(iv);

  const rawBytes = enc.encode(JSON.stringify(payload));
  let plain: Uint8Array<ArrayBuffer> = new Uint8Array(rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength));
  let gz = false;
  if (opts?.compress !== false && plain.byteLength > GZIP_THRESHOLD_BYTES && typeof CompressionStream === 'function') {
    const compressed = await gzipBytes(plain);
    if (compressed.byteLength < plain.byteLength) {
      plain = compressed;
      gz = true;
    }
  }

  const ctBuf = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM' as const, iv, additionalData: enc.encode(aad) },
    key,
    plain,
  );
  const ivB64 = toBase64Url(iv);
  const ctB64 = toBase64Url(new Uint8Array(ctBuf));
  const out: EncryptedEnvelope = {
    iv: ivB64,
    ct: ctB64,
    ...(opts?.counter !== undefined ? { c: opts.counter } : {}),
    ...(opts?.epoch !== undefined ? { e: opts.epoch } : {}),
    ...(gz ? { gz: true } : {}),
  };
  if (opts?.signKey) {
    const sigBuf = await globalThis.crypto.subtle.sign('Ed25519', opts.signKey, enc.encode(`${aad}|${ivB64}|${ctB64}`));
    out.sig = toBase64Url(new Uint8Array(sigBuf));
  }
  return out;
}

/**
 * Decrypt an AES-256-GCM envelope with mandatory AAD.
 * If `verifyKey` is provided, requires and verifies a valid Ed25519 signature over `aad|iv|ct` BEFORE decrypting.
 */
export async function decryptPayload<T = unknown>(
  key: CryptoKey,
  env: EncryptedEnvelope,
  aad: string,
  opts?: { verifyKey?: CryptoKey },
): Promise<T> {
  if (!aad) throw new Error('non-empty AAD is required');
  if (opts?.verifyKey) {
    if (!env.sig) throw new Error('missing Host signature');
    const sigBytes = fromBase64Url(env.sig);
    if (sigBytes.byteLength !== 64) throw new Error('invalid signature length');
    const valid = await globalThis.crypto.subtle.verify(
      'Ed25519',
      opts.verifyKey,
      sigBytes,
      enc.encode(`${aad}|${env.iv}|${env.ct}`),
    );
    if (!valid) throw new Error('invalid Host signature');
  }
  const iv = fromBase64Url(env.iv);
  if (iv.byteLength !== 12) throw new Error('invalid IV length');
  const ct = fromBase64Url(env.ct);
  const plainBuf = await globalThis.crypto.subtle.decrypt(
    { name: 'AES-GCM' as const, iv, additionalData: enc.encode(aad) },
    key,
    ct,
  );
  let bytes: Uint8Array<ArrayBuffer> = new Uint8Array(plainBuf);
  if (env.gz) {
    if (typeof DecompressionStream !== 'function') throw new Error('gzip decompression unavailable');
    bytes = await gunzipBytes(bytes);
  }
  return JSON.parse(dec.decode(bytes)) as T;
}
