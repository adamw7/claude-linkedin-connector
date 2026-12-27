import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { LinkedInTokens } from '../linkedin/oauth.js';
import type { MemberInfo } from './types.js';
import { NAME } from '../version.js';
import { readJsonFile, withFileLock, writePrivateJsonFile } from './json-file.js';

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

/** Persists the LinkedIn token in a JSON file readable only by the current user. */
export class TokenStore {
  constructor(readonly path: string) {}

  async read(): Promise<StoredToken | undefined> {
    const parsed = await readJsonFile(this.path);
    return isStoredToken(parsed) ? parsed : undefined;
  }

  write(token: StoredToken): Promise<void> {
    return withFileLock(this.path, () => writePrivateJsonFile(this.path, token));
  }

  /**
   * Replaces the stored token with `next`, or removes it without one, if it is still the one with `accessToken`.
   * Resolves false, changing nothing, when the user signed out or in again since it was read.
   */
  replace(accessToken: string, next: StoredToken | undefined): Promise<boolean> {
    return withFileLock(this.path, async () => {
      if ((await this.read())?.accessToken !== accessToken) return false;
      if (next) await writePrivateJsonFile(this.path, next);
      else await rm(this.path);
      return true;
    });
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
      rm(this.path).then(() => true, (error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? false : Promise.reject(error))),
    );
  }
}
