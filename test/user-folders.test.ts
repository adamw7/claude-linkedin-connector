import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseShellFolders, parseUserDirs, userFolders } from '../src/user-folders.js';

describe('the folders of a Linux desktop', () => {
  it('are those user-dirs.dirs names, relative to the home folder or not', () => {
    const text = [
      '# This file is written by xdg-user-dirs-update',
      'XDG_DESKTOP_DIR="$HOME/Pulpit"',
      '  XDG_DOWNLOAD_DIR = "/data/Pobrane \\"nowe\\""',
      '# XDG_PICTURES_DIR="$HOME/Old"',
      'XDG_PICTURES_DIR="$HOME/Obrazy $&"',
      'XDG_MUSIC_DIR="$HOME/Muzyka"',
      '',
    ].join('\n');
    expect(parseUserDirs(text, '/home/ada')).toEqual({ Desktop: '/home/ada/Pulpit', Downloads: '/data/Pobrane "nowe"', Pictures: '/home/ada/Obrazy $&' });
  });

  it('keep a backslash in the path of the home folder', () => {
    const text = 'XDG_DESKTOP_DIR="$HOME/Pulpit \\"nowy\\""\nXDG_DOWNLOAD_DIR="$HOME"\n';
    expect(parseUserDirs(text, '/home/a\\da')).toEqual({ Desktop: '/home/a\\da/Pulpit "nowy"', Downloads: '/home/a\\da' });
  });

  it('are left out when they are not a path the file may hold', () => {
    expect(parseUserDirs('XDG_DESKTOP_DIR="Pulpit"\nXDG_DOWNLOAD_DIR="$HOMEPobrane"\nXDG_PICTURES_DIR=$HOME/Obrazy\n', '/home/ada')).toEqual({});
    // How a folder is turned off.
    expect(parseUserDirs('XDG_DESKTOP_DIR="$HOME/"\nXDG_DOWNLOAD_DIR="$HOME"', '/home/ada')).toEqual({ Desktop: '/home/ada/', Downloads: '/home/ada' });
  });
});

/** A registry value with variables, as `reg export` writes it: the bytes of its text, broken into lines. */
const expandable = (name: string, text: string) => {
  const bytes = [...Buffer.from(`${text}\0`, 'utf16le')].map((byte) => byte.toString(16).padStart(2, '0'));
  return `"${name}"=hex(2):${bytes.slice(0, 20).join(',')},\\\r\n  ${bytes.slice(20).join(',')}\r\n`;
};

describe('the folders of Windows', () => {
  const env = { UserProfile: 'C:\\Users\\Łukasz', OneDrive: 'C:\\Users\\Łukasz\\OneDrive' };

  it('are those the registry names, with their variables filled in', () => {
    const exported =
      '\ufeffWindows Registry Editor Version 5.00\r\n\r\n[HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders]\r\n' +
      expandable('Desktop', '%USERPROFILE%\\OneDrive\\Pulpit') +
      '"My Pictures"="D:\\\\Zdjęcia"\r\n' +
      expandable('My Music', '%USERPROFILE%\\Music') +
      expandable('{374DE290-123F-4565-9164-39C4925E467B}', '%OneDrive%\\Pobrane');
    expect(parseShellFolders(exported, env)).toEqual({
      Desktop: 'C:\\Users\\Łukasz\\OneDrive\\Pulpit',
      Pictures: 'D:\\Zdjęcia',
      Downloads: 'C:\\Users\\Łukasz\\OneDrive\\Pobrane',
    });
  });

  it('are left out when they are on another computer or have a variable that is not set', () => {
    expect(parseShellFolders(expandable('Desktop', '\\\\server\\ada\\Desktop') + expandable('My Pictures', 'C:\\%NOWHERE%\\Pictures'), env)).toEqual({});
  });

  it.runIf(process.platform === 'win32')('are read from the registry', () => {
    expect(userFolders(homedir(), process.env, 'win32')).toMatchObject({ Desktop: expect.stringMatching(/^[A-Z]:\\/i) });
  });
});

describe('userFolders', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'user-folders-'));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it.skipIf(process.platform === 'win32')('reads the settings of the desktop from where it keeps them', () => {
    expect(userFolders(home, {}, 'linux')).toEqual({});
    for (const dir of ['.config', 'elsewhere']) {
      mkdirSync(join(home, dir));
      writeFileSync(join(home, dir, 'user-dirs.dirs'), `XDG_DESKTOP_DIR="$HOME/${dir}"\n`);
    }
    expect(userFolders(home, {}, 'linux')).toEqual({ Desktop: join(home, '.config') });
    expect(userFolders(home, { XDG_CONFIG_HOME: '' }, 'freebsd')).toEqual({ Desktop: join(home, '.config') });
    expect(userFolders(home, { XDG_CONFIG_HOME: join(home, 'elsewhere') }, 'linux')).toEqual({ Desktop: join(home, 'elsewhere') });
    // Its folders have the same names in every language.
    expect(userFolders(home, {}, 'darwin')).toEqual({});
  });

  it('has none when the registry cannot be read', () => {
    expect(userFolders(home, { SystemRoot: home }, 'win32')).toEqual({});
  });
});
