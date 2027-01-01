import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { decrypt, encrypt, IV_BYTES, KEY_BYTES, TAG_BYTES } from '../encryption.js';
import { parseJson } from '../json.js';

interface Keys {
  encryption: Buffer;
  signing: Buffer;
}

function deriveKeys(secret: string): Keys {
  const derive = (use: string) => Buffer.from(hkdfSync('sha256', secret, 'claude-linkedin-connector', use, KEY_BYTES));
  return { encryption: derive('encryption'), signing: derive('signing') };
}

function hmac(key: Buffer, purpose: string, value: string): string {
  return createHmac('sha256', key).update(purpose).update('\0').update(value).digest('base64url');
}

/**
 * Signs or encrypts the server's OAuth artifacts (client IDs, codes, tokens)
 * so the server can stay stateless. `purpose` is bound into every MAC and
 * ciphertext, so an artifact minted for one use is rejected for another.
 *
 * New artifacts always use the current secret; previous secrets only open
 * artifacts issued before a rotation, so it disconnects no one.
 */
export class Sealer {
  private readonly keys: [Keys, ...Keys[]];

  constructor(secret: string, previousSecret?: string) {
    this.keys = previousSecret === undefined ? [deriveKeys(secret)] : [deriveKeys(secret), deriveKeys(previousSecret)];
  }

  /** Encrypts and authenticates a JSON payload (AES-256-GCM). */
  seal(purpose: string, payload: unknown): string {
    const { iv, tag, data } = encrypt(JSON.stringify(payload), this.keys[0].encryption, purpose);
    // In this order, as all that was issued before.
    return Buffer.concat([iv, data, tag]).toString('base64url');
  }

  unseal<T>(purpose: string, token: string): T | undefined {
    const raw = Buffer.from(token, 'base64url');
    if (raw.length <= IV_BYTES + TAG_BYTES) return undefined;
    const end = raw.length - TAG_BYTES;
    const encrypted = { iv: raw.subarray(0, IV_BYTES), data: raw.subarray(IV_BYTES, end), tag: raw.subarray(end) };
    for (const { encryption } of this.keys) {
      const plaintext = decrypt(encrypted, encryption, purpose);
      if (plaintext !== undefined) return parseJson(plaintext) as T | undefined;
    }
    return undefined;
  }

  /** Signs (but does not hide) a JSON payload (HMAC-SHA256). */
  sign(purpose: string, payload: unknown): string {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${body}.${this.mac(purpose, body)}`;
  }

  verify<T>(purpose: string, token: string): T | undefined {
    const dot = token.lastIndexOf('.');
    if (dot <= 0) return undefined;
    const body = token.slice(0, dot);
    if (!this.macMatches(purpose, body, token.slice(dot + 1))) return undefined;
    return parseJson(Buffer.from(body, 'base64url').toString('utf8')) as T | undefined;
  }

  /** The MAC of `value` under the current secret. */
  mac(purpose: string, value: string): string {
    return hmac(this.keys[0].signing, purpose, value);
  }

  /** Whether `mac` is the MAC of `value` under the current or a previous secret. */
  macMatches(purpose: string, value: string, mac: string): boolean {
    return this.keys.some(({ signing }) => safeEqual(mac, hmac(signing, purpose, value)));
  }
}

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

/** RFC 7636 S256 code challenge for a verifier. */
export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}
