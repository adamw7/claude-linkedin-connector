import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openBrowser } from '../src/auth/open-browser.js';

const URL = 'https://www.linkedin.com/oauth/v2/authorization?response_type=code&state=x';

describe.skipIf(process.platform === 'win32')('openBrowser', () => {
  let dir: string;
  const { PATH, SystemRoot } = process.env;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'opener-'));
    process.env.PATH = dir;
    process.env.SystemRoot = join(dir, 'windows');
    mkdirSync(join(dir, 'windows', 'System32'), { recursive: true });
  });
  afterEach(() => {
    process.env.PATH = PATH;
    if (SystemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = SystemRoot;
    rmSync(dir, { recursive: true, force: true });
  });

  /** Stand-ins for xdg-open (Linux) and open (macOS), the only commands on the PATH. */
  function opener(script: string): void {
    for (const name of ['xdg-open', 'open']) {
      writeFileSync(join(dir, name), `#!/bin/sh\nPATH=/usr/bin:/bin\n${script}\n`);
      chmodSync(join(dir, name), 0o755);
    }
  }

  it('resolves true once the opener has handed the page to the browser', async () => {
    opener(`printf '%s' "$1" > "${join(dir, 'opened')}"`);
    expect(await openBrowser(URL)).toBe(true);
    expect(readFileSync(join(dir, 'opened'), 'utf8')).toBe(URL);
  });

  describe.each([
    ['darwin', 'open', [URL]],
    // By its full path: Windows looks for one without in the working directory first, which can be a project somebody else wrote.
    ['win32', 'windows/System32/rundll32.exe', ['url.dll,FileProtocolHandler', URL]],
    ['linux', 'xdg-open', [URL]],
    ['freebsd', 'xdg-open', [URL]],
  ])('on %s', (platform, command, args) => {
    const actual = process.platform;
    beforeEach(() => void Object.defineProperty(process, 'platform', { value: platform }));
    afterEach(() => void Object.defineProperty(process, 'platform', { value: actual }));

    it(`opens the page with ${command}`, async () => {
      writeFileSync(join(dir, command), `#!/bin/sh\nprintf '%s\\n' "$@" > "${join(dir, 'opened')}"\n`);
      chmodSync(join(dir, command), 0o755);
      expect(await openBrowser(URL)).toBe(true);
      // Argument by argument: no shell reads the URL, whose & would end the command.
      expect(readFileSync(join(dir, 'opened'), 'utf8').trimEnd().split('\n')).toEqual(args);
    });
  });

  it('resolves false without an opener, as in WSL and on servers, or when it found no browser', async () => {
    expect(await openBrowser(URL)).toBe(false);
    // xdg-open: "no method available for opening".
    opener('exit 3');
    expect(await openBrowser(URL)).toBe(false);
  });

  it('counts an opener still running after a while as having opened the page', async () => {
    opener('sleep 2');
    expect(await openBrowser(URL, 100)).toBe(true);
  });
});
