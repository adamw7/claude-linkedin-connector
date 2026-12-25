import { mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LinkedInAuth } from '../src/auth/types.js';
import { UserInputError } from '../src/errors.js';
import { loadMedia } from '../src/linkedin/media.js';
import { ApiVersion } from '../src/linkedin/versions.js';
import { createConnectorServer } from '../src/mcp/server.js';
import { accessHint, blockedFolders, isDenied } from '../src/paths.js';
import { CONNECTIONS_CSV } from './helpers/connections.js';
import { PDF } from './helpers/http.js';

/** The files and folders the system refuses access to, and its error code. Not by chmod, which doesn't stop root. */
const refusals = vi.hoisted(() => new Map<string, string>());
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const guarded = (name: 'readdir' | 'readFile') => async (path: string, ...rest: unknown[]) => {
    const code = refusals.get(path);
    if (code) throw Object.assign(new Error(`${code}: refused, ${name} '${path}'`), { code });
    return (fs[name] as (...args: unknown[]) => unknown)(path, ...rest);
  };
  return { ...fs, readdir: guarded('readdir'), readFile: guarded('readFile') };
});

let downloads: string;
let desktop: string;

beforeEach(async () => {
  downloads = await realpath(await mkdtemp(join(tmpdir(), 'linkedin-downloads-')));
  desktop = await realpath(await mkdtemp(join(tmpdir(), 'linkedin-desktop-')));
});
afterEach(() => refusals.clear());

const cannotLook = (folders: string) => ` The system doesn't let the connector look in ${folders}, so it can't see files there. ${accessHint()}`;

describe('isDenied', () => {
  it('knows the codes systems refuse access with', () => {
    for (const code of ['EACCES', 'EPERM']) expect(isDenied(Object.assign(new Error(code), { code }))).toBe(true);
    for (const code of ['ENOENT', 'ENOTDIR', undefined]) expect(isDenied(Object.assign(new Error(code), { code }))).toBe(false);
  });
});

describe('accessHint', () => {
  it('names the setting on a Mac, where apps need permission for Downloads and Desktop', () => {
    expect(accessHint('darwin')).toBe(
      'Allow it in System Settings → Privacy & Security → Files & Folders, for Claude or, with Claude Code, for the app it runs in (such as Terminal), then restart that app.',
    );
    for (const platform of ['linux', 'win32'] as const) expect(accessHint(platform)).toBe('Check that your user account has permission to read it.');
  });
});

describe('blockedFolders', () => {
  it('names the folders the system refuses, not those that are missing', async () => {
    const missing = join(desktop, 'missing');
    expect(await blockedFolders([downloads, desktop, missing])).toBe('');
    refusals.set(downloads, 'EPERM');
    expect(await blockedFolders([downloads, desktop, missing])).toBe(cannotLook(downloads));
    refusals.set(desktop, 'EACCES');
    expect(await blockedFolders([downloads, desktop, missing])).toBe(cannotLook(`${downloads}, ${desktop}`));
  });
});

describe('a file the system refuses access to', () => {
  it("is not reported as missing when its folder can't be listed", async () => {
    refusals.set(downloads, 'EPERM');
    await expect(loadMedia('slides.pdf', 'document', { localFileDirs: [downloads, desktop] })).rejects.toThrow(
      new UserInputError(
        `Cannot find "slides.pdf" in the folders this connector may read files from (${downloads}, ${desktop}).${cannotLook(downloads)} If it is somewhere else, pass its full path.`,
      ),
    );
  });

  it.each(['EPERM', 'EACCES'])('says how to allow it when it is there but cannot be opened (%s)', async (code) => {
    const path = join(downloads, 'slides.pdf');
    await writeFile(path, PDF);
    refusals.set(path, code);
    await expect(loadMedia('slides.pdf', 'document', { localFileDirs: [downloads] })).rejects.toThrow(
      new UserInputError(`Cannot read ${path}: permission denied. ${accessHint()}`),
    );
  });

  it('gives the reason of any other failure to open it', async () => {
    const path = join(downloads, 'slides.pdf');
    await writeFile(path, PDF);
    refusals.set(path, 'EBUSY');
    await expect(loadMedia(path, 'document', { localFileDirs: [downloads] })).rejects.toThrow(
      new UserInputError(`Cannot read ${path}: EBUSY: refused, readFile '${path}'.`),
    );
  });
});

describe('linkedin_read_connections', () => {
  const readConnections = async () => {
    const server = createConnectorServer({
      mode: 'local',
      auth: {} as LinkedInAuth,
      version: new ApiVersion('202609'),
      scopes: [],
      localFileDirs: [downloads, desktop],
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(clientTransport);
    const { content } = await client.callTool({ name: 'linkedin_read_connections', arguments: {} });
    return (content as Array<{ text: string }>)[0]!.text;
  };

  it("doesn't tell the user to request an export that may be in a folder it can't look in", async () => {
    await writeFile(join(downloads, 'Connections.csv'), CONNECTIONS_CSV);
    refusals.set(downloads, 'EPERM');
    expect(await readConnections()).toBe(
      `No LinkedIn data export was found in ${downloads}, ${desktop}.${cannotLook(downloads)} If you have none yet, request one at ` +
        'https://www.linkedin.com/mypreferences/d/download-my-data (choose Connections) and save the zip archive LinkedIn emails you in one of those folders, or pass its path.',
    );
  });
});
