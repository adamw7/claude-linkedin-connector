import type { ExecFileException } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { text } from 'node:stream/consumers';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { systemKeychain } from '../src/auth/keychain.js';

type Outcome = { code?: number | string | null; stdout?: string; stderr?: string };
interface Started {
  program: string;
  args: string[];
  options: object;
  input: string;
}

/** The programs that were started, and how each ends: by `answer`, or really when there is none. */
const system = vi.hoisted(() => ({ started: [] as Started[], answer: undefined as ((call: Started) => Outcome) | undefined }));

vi.mock('node:child_process', async (original) => {
  const real = await original<typeof import('node:child_process')>();
  type Callback = (error: ExecFileException | null, stdout: string, stderr: string) => void;
  const execFile = (program: string, args: string[], options: object, callback: Callback) => {
    if (!system.answer) return real.execFile(program, args, options, callback as never);
    const stdin = new PassThrough();
    void text(stdin).then((input) => {
      const call = { program, args, options, input };
      system.started.push(call);
      const { code = 0, stdout = '', stderr = '' } = system.answer!(call);
      callback(code === 0 ? null : (Object.assign(new Error('failed'), { code }) as ExecFileException), stdout, stderr);
    });
    return { stdin };
  };
  return { ...real, execFile };
});

beforeEach(() => {
  system.started.length = 0;
  system.answer = undefined;
});

const KEY = Buffer.from(Array.from({ length: 32 }, (_, index) => index * 8));
const OPTIONS = { encoding: 'utf8', timeout: 30_000, windowsHide: true };
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

describe('the macOS Keychain', () => {
  const keychain = systemKeychain('darwin', {});
  const encoded = KEY.toString('base64url');

  it('is given the key on stdin, not in arguments, which others on the computer can see', async () => {
    system.answer = ({ args }) => (args[0] === 'find-generic-password' ? { stdout: `${encoded}\n` } : {});
    const reference = await keychain.store(KEY);
    expect(reference).toMatch(UUID);
    expect(system.started).toEqual([
      {
        program: '/usr/bin/security',
        args: ['-i'],
        options: OPTIONS,
        input: `add-generic-password -a "${reference}" -s "claude-linkedin-connector" -l "LinkedIn connector for Claude" -w "${encoded}"\n`,
      },
      { program: '/usr/bin/security', args: ['find-generic-password', '-a', reference, '-s', 'claude-linkedin-connector', '-w'], options: OPTIONS, input: '' },
    ]);
  });

  it('counts as not storing the key when it does not give it back', async () => {
    // It says nothing of what became of a command on stdin.
    system.answer = ({ args }) => (args[0] === 'find-generic-password' ? { code: 44, stderr: 'The specified item could not be found in the keychain.' } : {});
    await expect(keychain.store(KEY)).rejects.toThrow(new Error("the macOS Keychain doesn't give the key back"));
    system.answer = () => ({ stdout: randomBytes(32).toString('base64url') });
    await expect(keychain.store(KEY)).rejects.toThrow(new Error("the macOS Keychain doesn't give the key back"));
  });

  it('tells a key that is gone from one it does not give now', async () => {
    system.answer = () => ({ stdout: `${encoded}\n` });
    expect(await keychain.load('a')).toEqual(KEY);
    system.answer = () => ({ code: 44 });
    expect(await keychain.load('a')).toBeUndefined();
    system.answer = () => ({ code: 36, stderr: 'security: User interaction is not allowed.\n' });
    await expect(keychain.load('a')).rejects.toThrow(new Error('the macOS Keychain failed: security: User interaction is not allowed.'));
    system.answer = () => ({ code: 51 });
    await expect(keychain.load('a')).rejects.toThrow(new Error('the macOS Keychain failed: exit code 51'));
    // Ended for taking too long.
    system.answer = () => ({ code: null });
    await expect(keychain.load('a')).rejects.toThrow(new Error("the macOS Keychain didn't answer in time"));
  });

  it('forgets a key', async () => {
    system.answer = () => ({ code: 44 });
    await keychain.remove('a');
    expect(system.started).toMatchObject([{ program: '/usr/bin/security', args: ['delete-generic-password', '-a', 'a', '-s', 'claude-linkedin-connector'] }]);
  });
});

describe('the keyring on Linux', () => {
  const keychain = systemKeychain('linux', {});
  const encoded = KEY.toString('base64url');

  it('is given the key on stdin', async () => {
    system.answer = ({ args }) => (args[0] === 'lookup' ? { stdout: encoded } : {});
    const reference = await keychain.store(KEY);
    expect(reference).toMatch(UUID);
    expect(system.started).toEqual([
      { program: 'secret-tool', args: ['store', '--label=LinkedIn connector for Claude', 'service', 'claude-linkedin-connector', 'account', reference], options: OPTIONS, input: encoded },
      { program: 'secret-tool', args: ['lookup', 'service', 'claude-linkedin-connector', 'account', reference], options: OPTIONS, input: '' },
    ]);
  });

  it('says why it stores or gives nothing, unless there is no such key', async () => {
    const noService = 'secret-tool: Cannot autolaunch D-Bus without X11 $DISPLAY\nmore';
    system.answer = () => ({ code: 1, stderr: noService });
    const error = new Error("the system's keyring failed: secret-tool: Cannot autolaunch D-Bus without X11 $DISPLAY");
    await expect(keychain.store(KEY)).rejects.toThrow(error);
    await expect(keychain.load('a')).rejects.toThrow(error);
    system.answer = () => ({ code: 1 });
    expect(await keychain.load('a')).toBeUndefined();
    system.answer = () => ({ code: 2 });
    await expect(keychain.load('a')).rejects.toThrow(new Error("the system's keyring failed: exit code 2"));
    // As on most servers.
    system.answer = () => ({ code: 'ENOENT' });
    await expect(keychain.store(KEY)).rejects.toThrow(new Error("secret-tool can't be run (ENOENT)"));
  });

  it('forgets a key', async () => {
    system.answer = () => ({ code: 1 });
    await keychain.remove('a');
    expect(system.started).toMatchObject([{ program: 'secret-tool', args: ['clear', 'service', 'claude-linkedin-connector', 'account', 'a'] }]);
  });

  it('is that of every other system too', () => {
    expect(systemKeychain('freebsd', {}).name).toBe("the system's keyring");
  });
});

describe('data protection on Windows', () => {
  const powershell = (root: string) => join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = (action: string) =>
    "$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.Security; " +
    `$data = [Security.Cryptography.ProtectedData]::${action}([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()), $null, 'CurrentUser'); [Convert]::ToBase64String($data)`;

  it('encrypts the key for this user, and nothing else keeps it', async () => {
    const keychain = systemKeychain('win32', { SystemRoot: 'D:\\Windows' });
    expect(keychain.name).toBe('your Windows account');
    system.answer = ({ args }) => ({ stdout: args[3]!.includes('::Protect(') ? 'cHJvdGVjdGVk\r\n' : `${KEY.toString('base64')}\r\n` });
    expect(await keychain.store(KEY)).toBe('cHJvdGVjdGVk');
    const [program, common] = [powershell('D:\\Windows'), ['-NoProfile', '-NonInteractive', '-Command']];
    expect(system.started).toEqual([
      { program, args: [...common, script('Protect')], options: OPTIONS, input: KEY.toString('base64') },
      { program, args: [...common, script('Unprotect')], options: OPTIONS, input: 'cHJvdGVjdGVk' },
    ]);
    expect(await keychain.load('cHJvdGVjdGVk')).toEqual(KEY);
    system.started.length = 0;
    await keychain.remove('cHJvdGVjdGVk');
    expect(system.started).toEqual([]);
  });

  it('says why it fails, as for a file copied from another computer', async () => {
    const keychain = systemKeychain('win32', {});
    system.answer = () => ({ code: 1, stderr: 'Exception calling "Unprotect": "Key not valid for use in specified state."\r\nAt line:1 char:89\r\n' });
    await expect(keychain.load('x')).rejects.toThrow(new Error('Windows data protection failed: Exception calling "Unprotect": "Key not valid for use in specified state."'));
    expect(system.started[0]!.program).toBe(powershell('C:\\Windows'));
  });
});

// On CI, whose computers nobody keeps anything on, or when asked to: on Linux, that takes a keyring (docs/development.md).
const real = process.env.TEST_KEYCHAIN === '1' || (process.env.CI !== undefined && process.platform !== 'linux');
describe.runIf(real)('the keychain of this computer', () => {
  it('keeps a key until it is told to forget it', async () => {
    const keychain = systemKeychain();
    const key = randomBytes(32);
    const reference = await keychain.store(key);
    expect(reference).not.toContain(key.toString('base64').slice(0, 20));
    expect(await keychain.load(reference)).toEqual(key);
    await keychain.remove(reference);
    if (process.platform === 'win32') await expect(keychain.load('AAAA')).rejects.toThrow(/^Windows data protection failed: /);
    else expect(await keychain.load(reference)).toBeUndefined();
  }, 60_000);
});
