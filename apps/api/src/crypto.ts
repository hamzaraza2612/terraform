import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { config } from './config.js';

const scryptAsync = promisify(scrypt) as (pw: string, salt: Buffer, len: number, opts: object) => Promise<Buffer>;
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

/** Random token for sessions, links and API keys. The plain token is shown once; only its hash is stored. */
export function newToken(prefix = ''): string {
  return prefix + randomBytes(32).toString('base64url');
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(pw, salt, 32, SCRYPT);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(pw: string, stored: string | null): Promise<boolean> {
  if (!stored?.startsWith('scrypt$')) return false;
  const [, s, k] = stored.split('$');
  const key = await scryptAsync(pw, Buffer.from(s, 'base64'), 32, SCRYPT);
  const want = Buffer.from(k, 'base64');
  return want.length === key.length && timingSafeEqual(want, key);
}

// ---- Envelope encryption: each org gets its own data key, derived from the master key.
// Sealed format: [1 byte key version][12 byte IV][16 byte tag][ciphertext]
function orgKey(orgId: string, master: string): Buffer {
  return Buffer.from(hkdfSync('sha256', Buffer.from(master, 'base64'), Buffer.from(orgId), 'bunyaad-org-data-key-v1', 32));
}

export function seal(orgId: string, plain: Buffer | string): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', orgKey(orgId, config.masterKey), iv);
  c.setAAD(Buffer.from(orgId));
  const body = Buffer.concat([c.update(typeof plain === 'string' ? Buffer.from(plain) : plain), c.final()]);
  return Buffer.concat([Buffer.from([1]), iv, c.getAuthTag(), body]);
}

export function unseal(orgId: string, sealed: Buffer): Buffer {
  const iv = sealed.subarray(1, 13), tag = sealed.subarray(13, 29), body = sealed.subarray(29);
  for (const master of [config.masterKey, config.masterKeyOld].filter(Boolean) as string[]) {
    try {
      const d = createDecipheriv('aes-256-gcm', orgKey(orgId, master), iv);
      d.setAAD(Buffer.from(orgId));
      d.setAuthTag(tag);
      return Buffer.concat([d.update(body), d.final()]);
    } catch { /* try the previous master key */ }
  }
  throw new Error('Could not decrypt: wrong key or tampered data');
}
