import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseJson } from '../json.js';
import type { LinkedInTokens } from '../linkedin/oauth.js';
import type { MemberInfo } from './types.js';
import { NAME } from '../version.js';
import { readJsonFile, withFileLock, writePrivateJsonFile } from './json-file.js';
import type { Keychain } from './keychain.js';

export interface StoredToken extends LinkedInTokens {
  version: 1;
  member?: MemberInfo;
}

export function defaultTokenFile(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32' && env.APPDATA) return join(env.APPDATA, NAME, 'token.json');
  const configHome = env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(configHome, NAME, 'token.json');
}

function isStoredToken(value: unknown): value is StoredToken {
  const token = value as Partial<StoredToken> | null | undefined;
  return token?.version === 1 && typeof token.accessToken === 'string' && Array.isArray(token.scopes);
}

/** What the file has when the token in it is encrypted: that, and what the keychain has the key by. */
interface SealedToken {
  version: 2;
  key: string;
  token: string;
}

function isSealedToken(value: unknown): value is SealedToken {
  const sealed = value as Partial<SealedToken> | null | undefined;
  return sealed?.version === 2 && typeof sealed.key === 'string' && typeof sealed.token === 'string';
}

const CIPHER = 'aes-256-gcm';
const [KEY_BYTES, IV_BYTES, TAG_BYTES] = [32, 12, 16];

function seal(token: StoredToken, key: Buffer): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(CIPHER, key, iv, { authTagLength: TAG_BYTES });
  const data = Buffer.concat([cipher.update(JSON.stringify(token), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
}

/** Undefined when `sealed` is damaged, or was made with another key. */
function unseal(sealed: string, key: Buffer): StoredToken | undefined {
  const bytes = Buffer.from(sealed, 'base64url');
  try {
    const decipher = createDecipheriv(CIPHER, key, bytes.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES });
    decipher.setAuthTag(bytes.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    const token = parseJson(Buffer.concat([decipher.update(bytes.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8'));
    return isStoredToken(token) ? token : undefined;
  } catch {
    return undefined;
  }
}

/** There is a token, but the system's keychain doesn't give the key to it. */
export class LockedTokenError extends Error {
  override readonly name = 'LockedTokenError';
}

/**
 * Persists the LinkedIn token in a JSON file readable only by the current user. With a `keychain`, a sign-in's token is encrypted there
 * with a key the keychain has, so that a copy of the file, such as one in a backup, is of no use. A token that is there already stays as
 * it is until the next sign-in: another connector on this computer, of a version before that, may be using it too.
 */
export class TokenStore {
  /** The keys the keychain gave, by what it has them by: asking it takes a moment, and every tool call reads the token. */
  private readonly keys = new Map<string, Buffer>();
  /** Whether the token was encrypted when it was last read or written. */
  private sealed = false;

  constructor(readonly path: string, private readonly keychain?: Keychain) {}

  /** Where the token is, for the user. */
  get location(): string {
    return this.sealed && this.keychain ? `${this.path}, encrypted with a key only ${this.keychain.name} has` : this.path;
  }

  /** Undefined when there is none, or none that can be read any more. Fails with a {@link LockedTokenError} when the keychain doesn't give its key now. */
  async read(): Promise<StoredToken | undefined> {
    const file = await readJsonFile(this.path);
    this.sealed = isSealedToken(file);
    if (!isSealedToken(file)) return isStoredToken(file) ? file : undefined;
    const key = await this.keyOf(file);
    return key && unseal(file.token, key);
  }

  private async keyOf({ key: reference }: SealedToken): Promise<Buffer | undefined> {
    const known = this.keys.get(reference);
    if (known) return known;
    if (!this.keychain) throw new LockedTokenError('it is encrypted, and LINKEDIN_KEYCHAIN is false');
    const key = await this.keychain.load(reference).catch((error: Error) => {
      throw new LockedTokenError(error.message, { cause: error });
    });
    if (key?.length !== KEY_BYTES) return undefined;
    this.keys.set(reference, key);
    return key;
  }

  /** The key for a new token, and what the keychain has it by: the one of the token it replaces, if there is one. Undefined without a keychain that works. */
  private async newKey(): Promise<Pick<SealedToken, 'key'> | undefined> {
    if (!this.keychain) return undefined;
    const file = await readJsonFile(this.path);
    if (isSealedToken(file) && (await this.keyOf(file).catch(() => undefined))) return { key: file.key };
    const key = randomBytes(KEY_BYTES);
    const reference = await this.keychain.store(key).catch(() => undefined);
    if (reference === undefined) return undefined;
    this.keys.set(reference, key);
    return { key: reference };
  }

  private save(token: StoredToken, sealing: Pick<SealedToken, 'key'> | undefined): Promise<void> {
    this.sealed = sealing !== undefined;
    return writePrivateJsonFile(this.path, sealing ? { version: 2, key: sealing.key, token: seal(token, this.keys.get(sealing.key)!) } : token);
  }

  /** Stores the token of a new sign-in. */
  async write(token: StoredToken): Promise<void> {
    // Before the lock, which counts as left behind after a few seconds: the system may ask the user to unlock their keychain.
    const sealing = await this.newKey();
    return withFileLock(this.path, () => this.save(token, sealing));
  }

  /**
   * Replaces the stored token with `next`, or removes it without one, if it is still the one with `accessToken`.
   * Resolves false, changing nothing, when the user signed out or in again since it was read.
   */
  replace(accessToken: string, next: StoredToken | undefined): Promise<boolean> {
    return withFileLock(this.path, async () => {
      const file = await readJsonFile(this.path);
      if ((await this.read())?.accessToken !== accessToken) return false;
      if (next) await this.save(next, isSealedToken(file) ? file : undefined);
      else await this.discard();
      return true;
    });
  }

  /** Removes the file, and the key to it. */
  private async discard(): Promise<void> {
    const file = await readJsonFile(this.path).catch(() => undefined);
    await rm(this.path);
    if (!isSealedToken(file)) return;
    this.keys.delete(file.key);
    // Of no use any more, wherever it is.
    await this.keychain?.remove(file.key).catch(() => {});
  }

  /**
   * Runs `renew`, which gets a token to replace an expired one, while no other connector on this computer does the same:
   * LinkedIn may take a refresh token only once, and the others would take its refusal for the end of the sign-in. The others
   * wait 5 seconds at most, as the lock then counts as left behind; where it can't be made, as on a full disk, none waits.
   */
  async renewing<T>(renew: () => Promise<T>): Promise<T> {
    let started = false;
    try {
      // Not the lock on the file itself, which is only ever held for the moment it takes to read and write it.
      return await withFileLock(`${this.path}.refresh`, () => {
        started = true;
        return renew();
      });
    } catch (error) {
      if (started) throw error;
      return renew();
    }
  }

  async clear(): Promise<boolean> {
    // Without a token there may be no folder either, which taking the lock would create.
    if (!existsSync(this.path)) return false;
    return withFileLock(this.path, () =>
      this.discard().then(() => true, (error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? false : Promise.reject(error))),
    );
  }
}
