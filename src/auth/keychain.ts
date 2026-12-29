import { type ChildProcess, execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { NAME } from '../version.js';

/** Where the system keeps secrets of the user who is signed in to it, encrypted with something only they have, such as their password. */
export interface Keychain {
  /** What people call it, as in "a key in the macOS Keychain". */
  readonly name: string;
  /** Has it keep `key`, and returns what {@link load} gets it back by. Fails where there is no such place, as on many servers. */
  store(key: Buffer): Promise<string>;
  /** The key that `reference` stands for; undefined when it is gone. Fails when that can't be told, as while the keychain is locked. */
  load(reference: string): Promise<Buffer | undefined>;
  remove(reference: string): Promise<void>;
}

interface Answer {
  /** The exit code; undefined when it was ended for taking too long. */
  code: number | undefined;
  stdout: string;
  stderr: string;
}

/** Long enough for the user to unlock their keyring when the system asks them to, but not for the tool call that waits for it to time out. */
const TIMEOUT_MS = 30_000;

/** Runs one of the system's own programs. Secrets go through `input`, as others on the computer can see the arguments. Fails when it can't be started. */
function run(program: string, args: string[], input = ''): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const child: ChildProcess = execFile(program, args, { encoding: 'utf8', timeout: TIMEOUT_MS, windowsHide: true }, (error, stdout, stderr) => {
      if (typeof error?.code === 'string') reject(new Error(`${program} can't be run (${error.code})`));
      else resolve({ code: error ? (error.code as number | undefined) ?? undefined : 0, stdout, stderr });
    });
    // It may end without reading all of it.
    child.stdin!.on('error', () => {});
    child.stdin!.end(input);
  });
}

const failed = (what: string, { code, stderr }: Answer) =>
  new Error(`${what} ${code === undefined ? "didn't answer in time" : `failed: ${stderr.trim().split(/\r?\n/)[0] || `exit code ${code}`}`}`);

const decode = (text: string): Buffer => Buffer.from(text.trim(), 'base64url');

/** Makes sure that `keychain` gives `key` back for `reference`, or the user would have to sign in again right away: not every failure shows when it is stored. */
async function verified(keychain: Keychain, key: Buffer, reference: string): Promise<string> {
  if (!(await keychain.load(reference))?.equals(key)) throw new Error(`${keychain.name} doesn't give the key back`);
  return reference;
}

/** By its own full path, like all programs that come with a system. */
const SECURITY = '/usr/bin/security';
/** What `security` exits with when there is no such item (errSecItemNotFound). */
const NO_SUCH_ITEM = 44;

const macOS: Keychain = {
  name: 'the macOS Keychain',
  async store(key) {
    const reference = randomUUID();
    // Commands on stdin rather than arguments, which would show the key to everyone on the computer.
    const command = `add-generic-password -a "${reference}" -s "${NAME}" -l "LinkedIn connector for Claude" -w "${key.toString('base64url')}"\n`;
    // It exits with 0 whatever becomes of them.
    await run(SECURITY, ['-i'], command);
    return verified(this, key, reference);
  },
  async load(reference) {
    const answer = await run(SECURITY, ['find-generic-password', '-a', reference, '-s', NAME, '-w']);
    if (answer.code === NO_SUCH_ITEM) return undefined;
    if (answer.code !== 0) throw failed(this.name, answer);
    return decode(answer.stdout);
  },
  async remove(reference) {
    await run(SECURITY, ['delete-generic-password', '-a', reference, '-s', NAME]);
  },
};

const linux: Keychain = {
  name: "the system's keyring",
  async store(key) {
    const reference = randomUUID();
    const answer = await run('secret-tool', ['store', '--label=LinkedIn connector for Claude', 'service', NAME, 'account', reference], key.toString('base64url'));
    if (answer.code !== 0) throw failed(this.name, answer);
    return verified(this, key, reference);
  },
  async load(reference) {
    const answer = await run('secret-tool', ['lookup', 'service', NAME, 'account', reference]);
    if (answer.code === 0) return decode(answer.stdout);
    // It says nothing when there is no such secret, but why when it can't look.
    if (answer.code === 1 && answer.stderr.trim() === '') return undefined;
    throw failed(this.name, answer);
  },
  async remove(reference) {
    await run('secret-tool', ['clear', 'service', NAME, 'account', reference]);
  },
};

/** Has Windows encrypt or decrypt what comes in, for this user on this computer. */
const dataProtection = (action: 'Protect' | 'Unprotect') =>
  "$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.Security; " +
  `$data = [Security.Cryptography.ProtectedData]::${action}([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()), $null, 'CurrentUser'); ` +
  '[Convert]::ToBase64String($data)';

/** Windows keeps no secrets of this size by name for programs, but encrypts them: the reference is the encrypted key itself. */
function windows(systemRoot = 'C:\\Windows'): Keychain {
  const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const protection = async (action: 'Protect' | 'Unprotect', data: string) => {
    const answer = await run(powershell, ['-NoProfile', '-NonInteractive', '-Command', dataProtection(action)], data);
    if (answer.code !== 0) throw failed('Windows data protection', answer);
    return answer.stdout.trim();
  };
  return {
    name: 'your Windows account',
    async store(key) {
      return verified(this, key, await protection('Protect', key.toString('base64')));
    },
    load: async (reference) => Buffer.from(await protection('Unprotect', reference), 'base64'),
    // Nothing is kept but the reference.
    remove: async () => {},
  };
}

/** The keychain of this system. Whether there really is one only shows once it is used. */
export function systemKeychain(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): Keychain {
  if (platform === 'darwin') return macOS;
  return platform === 'win32' ? windows(env.SystemRoot) : linux;
}
