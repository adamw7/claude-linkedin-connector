import { readFileSync } from 'node:fs';
import { extractGraph, ImportKind, projectFiles, type FileInfo } from 'archunit';
import { describe, expect, it } from 'vitest';

// Architecture rules for src/, checked with ArchUnitTS. The intended layering, bottom to top:
//
//   errors, version, html, paths, user-folders, json — leaf modules, no project imports
//   net                          — outbound HTTP, no LinkedIn or MCP knowledge
//   linkedin                     — LinkedIn API and OAuth client
//   auth, config                 — local sign-in and token storage, configuration
//   mcp                          — the MCP server and its tools, transport agnostic
//   remote                       — the HTTP transport and connector OAuth server
//   doctor, server-doctor        — what is wrong with an installation, or a server
//   cli                          — composition root
//   index                        — starts the CLI, or explains why this Node.js version can't
//
// Type-only imports count as dependencies too.
//
// ArchUnitTS registers `toPassAsync` on Vitest's global expect, hence `globals: true` in vitest.config.ts.

const notImporting = (pattern: RegExp) => (file: FileInfo) => !pattern.test(file.content);
/** Checks each file of src/; `reason` is what one that fails is told. */
const everyFile = (check: (file: FileInfo) => boolean, reason: string) => expect(projectFiles().inFolder('src/**').should().adhereTo(check, reason)).toPassAsync();

// ArchUnitTS reports every file as depending on itself, so a target pattern must leave out the source file.
const srcExcept = (file: string) => new RegExp(`^src/(?!${file.replaceAll('.', '\\.')}$)`);

/** The files of src/ that loading those in `folder` loads, through any number of imports. Type-only ones load nothing. */
async function loadedFrom(folder: string): Promise<Set<string>> {
  const edges = (await extractGraph()).filter(({ source, target, importKinds }) => source !== target && (!importKinds.includes(ImportKind.TYPE) || importKinds.includes(ImportKind.VALUE)));
  const loaded = new Set(edges.map(({ source }) => source).filter((file) => file.startsWith(folder)));
  // A set also goes through what is added to it meanwhile.
  for (const file of loaded) for (const { source, target } of edges) if (source === file && target.startsWith('src/')) loaded.add(target);
  return loaded;
}

describe('architecture', () => {
  // Builds the import graph of all of src/, which takes 5 to 15 seconds on a busy 4-core machine.
  it('has no circular dependencies', async () => {
    await expect(projectFiles().inFolder('src/**').should().haveNoCycles()).toPassAsync();
  }, 60_000);

  it.each(['errors.ts', 'version.ts', 'html.ts', 'paths.ts', 'user-folders.ts', 'json.ts'])('keeps src/%s free of project imports', async (leaf) => {
    await expect(projectFiles().inPath(`src/${leaf}`).shouldNot().dependOnFiles().inPath(srcExcept(leaf))).toPassAsync();
  });

  it.each(
    Object.entries({
      'src/net/**': ['src/linkedin/**', 'src/auth/**', 'src/mcp/**', 'src/remote/**', 'src/config.ts'],
      'src/linkedin/**': ['src/auth/**', 'src/mcp/**', 'src/remote/**', 'src/config.ts'],
      'src/auth/**': ['src/mcp/**', 'src/remote/**'],
      'src/config.ts': ['src/mcp/**', 'src/remote/**'],
      // The MCP server is transport agnostic.
      'src/mcp/**': ['src/remote/**', 'src/config.ts'],
      // Remote mode keeps off local sign-in and storage.
      'src/remote/**': ['local-auth.ts', 'token-store.ts', 'loopback-login.ts', 'post-history.ts', 'json-file.ts'].map((file) => `src/auth/${file}`),
    }).flatMap(([layer, others]) => others.map((other) => [layer, other] as const)),
  )('keeps %s independent of %s', async (layer, other) => {
    await expect(projectFiles().inPath(layer).shouldNot().dependOnFiles().inPath(other)).toPassAsync();
  });

  // The rules above see direct imports only, so the MCP server, which both modes share, could load local sign-in for a hint it shows.
  it.each(['src/mcp/', 'src/remote/'])('keeps %s from loading local sign-in and storage, through other modules too', async (folder) => {
    const loaded = [...(await loadedFrom(folder))].filter((file) => file.startsWith('src/auth/'));
    expect(loaded).toContain('src/auth/hints.ts');
    expect(loaded.filter((file) => !/\/(hints|member|status)\.ts$/.test(file))).toEqual([]);
  }, 60_000);

  it('imports the composition root from nowhere', async () => {
    await expect(projectFiles().inPath(srcExcept('index.ts')).shouldNot().dependOnFiles().inPath('src/index.ts')).toPassAsync();
    await expect(projectFiles().inPath(/^src\/(?!(cli|index)\.ts$)/).shouldNot().dependOnFiles().inPath('src/cli.ts')).toPassAsync();
  });

  // Node.js links everything imported statically before it runs a line, and an older version fails at that.
  it('imports nothing statically into src/index.ts that an old Node.js version could fail to load', () => {
    const source = readFileSync('src/index.ts', 'utf8');
    expect(source.match(/^import\b.*$/gm)).toEqual(["import { NAME } from './version.js';", "import('./cli.js').catch((error: unknown) => {"]);
  });

  // That has Node load its WebSocket client too, for which every start of a local server would wait. src/net/probe.ts is only loaded to diagnose one.
  it("loads Node's HTTP modules only once they are needed, not with an import statement", async () => {
    await everyFile(
      (file) => file.path.endsWith('src/net/probe.ts') || notImporting(/^import (?!type\b).*'(?:node:)?https?'/m)(file),
      'src/net/node-http.ts has node:http and node:https',
    );
    expect(readFileSync('src/net/probe.ts', 'utf8')).toMatch(/^import (?!type\b).*'(?:node:)?https?'/m);
    const loaded = await loadedFrom('src/auth/');
    expect(loaded).toContain('src/net/node-http.ts');
    expect(loaded).not.toContain('src/net/probe.ts');
  }, 60_000);

  it('never imports test code from src', async () => {
    await expect(projectFiles().inFolder('src/**').shouldNot().dependOnFiles().inFolder('test/**')).toPassAsync();
  });

  it('uses Express only in src/remote', async () => {
    await everyFile(
      (file) => file.path.includes('src/remote/') || notImporting(/from '(express|@modelcontextprotocol\/express)'/)(file),
      'only src/remote may import express',
    );
  });

  // stdout carries the MCP protocol in stdio mode, so a stray write there corrupts it. Other modules report through
  // an injected Logger or warn callback, which the composition root points at stderr.
  it('writes to the console, stdout and stderr only from the composition root and the JSON logger', async () => {
    await everyFile(
      (file) =>
        file.path.endsWith('src/cli.ts') ||
        (/src\/(index|remote\/logger)\.ts$/.test(file.path) ? notImporting(/\bconsole\.|process\.stdout\b/)(file) : notImporting(/\bconsole\.|process\.(stdout|stderr)\b/)(file)),
      'only src/cli.ts may write to the console; src/index.ts and src/remote/logger.ts may write to stderr',
    );
  });

  it('prints diagnostics with log() on stderr, never console.error, warn, info, debug or trace', async () => {
    await everyFile(notImporting(/\bconsole\.(error|warn|info|debug|trace|dir|table)\b/), 'console.log is for command output only');
  });

  it('keeps stdout to the MCP protocol in stdio mode', () => {
    const source = readFileSync('src/cli.ts', 'utf8');
    const runStdio = /^function runStdio\(\)[^\n]*\n([\s\S]*?)^\}$/m.exec(source)?.[1];
    expect(runStdio).toBeDefined();
    expect(runStdio).not.toMatch(/\bconsole\.|process\.stdout\b/);
  });

  it('creates the JSON logger only in the composition root; other modules take a Logger', async () => {
    await everyFile((file) => /src\/(cli|remote\/logger)\.ts$/.test(file.path) || notImporting(/\bjsonLogger\(/)(file), 'only src/cli.ts may call jsonLogger');
  });

  // It has none of the guards of safeFetch, which are for addresses that Claude, or a page it read, may have chosen.
  it('asks addresses without the guards of safeFetch only to diagnose a server, for its operator', async () => {
    await everyFile((file) => file.path.endsWith('src/server-doctor.ts') || notImporting(/\/probe\.js'/)(file), 'only src/server-doctor.ts may import src/net/probe.ts');
  });

  it('calls the global fetch only from the LinkedIn clients; other outbound requests go through safeFetch', async () => {
    await everyFile(
      (file) => file.path.includes('src/linkedin/') || notImporting(/(?<!typeof )globalThis\.fetch\b|(?<![\w.])fetch\(/)(file),
      'only src/linkedin may call the global fetch',
    );
  });
});
