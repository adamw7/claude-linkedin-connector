import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const CIPHER = 'aes-256-gcm';
export const KEY_BYTES = 32;
export const IV_BYTES = 12;
export const TAG_BYTES = 16;

/** Encrypted text: a start value that is another each time, a tag that tells whether anything was changed, and the text itself. */
export interface Encrypted {
  iv: Buffer;
  tag: Buffer;
  data: Buffer;
}

/** Encrypts and authenticates `text` (AES-256-GCM). It can only be decrypted for the same `use`. */
export function encrypt(text: string, key: Buffer, use = ''): Encrypted {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(CIPHER, key, iv, { authTagLength: TAG_BYTES }).setAAD(Buffer.from(use));
  const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return { iv, tag: cipher.getAuthTag(), data };
}

/** Undefined when it is damaged, was made with another key, or is for another `use`. */
export function decrypt({ iv, tag, data }: Encrypted, key: Buffer, use = ''): string | undefined {
  try {
    const decipher = createDecipheriv(CIPHER, key, iv, { authTagLength: TAG_BYTES }).setAAD(Buffer.from(use)).setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return undefined;
  }
}
