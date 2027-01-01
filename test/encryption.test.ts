import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decrypt, encrypt, type Encrypted } from '../src/encryption.js';

describe('encryption', () => {
  const key = randomBytes(32);

  it('gives the text back, with the same key and for the same use only', () => {
    const encrypted = encrypt('Łódź', key, 'code');
    expect(decrypt(encrypted, key, 'code')).toBe('Łódź');
    expect(decrypt(encrypted, randomBytes(32), 'code')).toBeUndefined();
    expect(decrypt(encrypted, key, 'access')).toBeUndefined();
    expect(decrypt(encrypted, key)).toBeUndefined();
    expect(decrypt(encrypt('', key), key)).toBe('');
  });

  it('encrypts the same text in another way each time', () => {
    const [one, two] = [encrypt('text', key), encrypt('text', key)];
    expect(one.iv).toHaveLength(12);
    expect(one.iv).not.toEqual(two.iv);
    expect(one.data).not.toEqual(two.data);
  });

  it.each(['iv', 'tag', 'data'] as const)('notices when the %s was changed or cut off', (part) => {
    const encrypted = encrypt('some text', key);
    const changed = Buffer.from(encrypted[part]);
    changed[0]! ^= 1;
    // A shorter tag would be easier to guess, so it doesn't count even where it is right as far as it goes.
    const others: Encrypted[] = [{ ...encrypted, [part]: changed }, { ...encrypted, [part]: encrypted[part].subarray(0, 8) }, { ...encrypted, [part]: Buffer.alloc(0) }];
    for (const other of others) expect(decrypt(other, key)).toBeUndefined();
  });
});
