import { existsSync, readFileSync } from 'node:fs';
import { extractGraph, ImportKind, projectFiles, type FileInfo } from 'archunit';
import { describe, expect, it } from 'vitest';

// Architecture rules for src/, checked with ArchUnitTS. The intended layering, bottom to top:
//
//   errors, version, html, paths, user-folders, json, encryption — leaf modules, no project imports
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
// Nothing here may import from src/: Stryker then leaves these tests out, which read the source as it is, not with mutants in it.
//
// ArchUnitTS registers `toPassAsync` on Vitest's global expect, hence `globals: true` in vitest.config.ts.

/** Has `export … from` and lazy `import()`, such as those of src/cli.ts, count as dependencies too, which ArchUnitTS otherwise leaves out. */
const ALL = { extendedDependencies: true };

const notImporting = (pattern: RegExp) => (file: FileInfo) => !pattern.test(file.content);
/** Checks each file of src/; `reason` is what one that fails is told. */
const everyFile = (check: (file: FileInfo) => boolean, reason: string) => expect(projectFiles().inFolder('src/**').should().adhereTo(check, reason)).toPassAsync();

// ArchUnitTS reports every file as depending on itself, so a target pattern must leave out the source file.
const srcExcept = (file: string) => new RegExp(`^src/(?!${file.replaceAll('.', '\\.')}$)`);

/** The files of src/, and what they import from each other. */
async function sourceGraph() {
  const edges = (await extractGraph(undefined, ALL)).filter(({ source }) => source.startsWith('src/'));
  return { files: [...new Set(edges.map(({ source }) => source))], imports: edges.filter(({ source, target }) => source !== target) };
}

type Imports = Awaited<ReturnType<typeof sourceGraph>>['imports'];

/** `files` and what they import, through any number of `imports`. */
function reachedFrom(files: string[], imports: Imports): string[] {
  const reached = new Set(files);
  // A set also goes through what is added to it meanwhile.
  for (const file of reached) for (const { source, target } of imports) if (source === file) reached.add(target);
  return [...reached];
}

/** Type-only imports load nothing. */
const loading = (imports: Imports) => imports.filter(({ importKinds }) => importKinds.includes(ImportKind.VALUE));

/** The files of src/ that loading those in `folder` loads, through any number of imports. */
async function loadedFrom(folder: string): Promise<string[]> {
  const { files, imports } = await sourceGraph();
  return reachedFrom(files.filter((file) => file.startsWith(folder)), loading(imports));
}

/** The npm packages and modules of Node.js that a file loads, as it names them: the graph has only the project's own files. */
const modulesLoaded = (file: string) =>
  [...readFileSync(file, 'utf8').matchAll(/^(?:import|export)\b(?! type\b)[\w\s{},*$]*?from '([^'.][^']*)'|\bimport\(?\s*'([^'.][^']*)'/gm)].map(([, from, alone]) => (from ?? alone)!);

/** The layers in the table of a document, from the bottom up, each as the files and folders (`src/net/`) it has. */
function documentedLayers(document: string): string[][] {
  const rows = /^\| Layer \|.*\n\|[-|]+\n((?:\|.*\n?)+)/m.exec(readFileSync(document, 'utf8'))![1]!.trimEnd().split('\n');
  return rows.map((row) => [...row.split('|')[2]!.matchAll(/`(?:src\/)?([^`]+)`/g)].map(([, module]) => `src/${module}`));
}

describe('architecture', () => {
  // Builds the import graph of all of src/, which takes 5 to 15 seconds on a busy 4-core machine.
  it('has no circular dependencies', async () => {
    await expect(projectFiles().inFolder('src/**').should().haveNoCycles()).toPassAsync(ALL);
  }, 60_000);

  it.each(['errors.ts', 'version.ts', 'html.ts', 'paths.ts', 'user-folders.ts', 'json.ts', 'encryption.ts', 'linkedin/image-worker.ts'])('keeps src/%s free of project imports', async (leaf) => {
    await expect(projectFiles().inPath(`src/${leaf}`).shouldNot().dependOnFiles().inPath(srcExcept(leaf))).toPassAsync(ALL);
  });

  // Unlike the rules below, this also holds for modules that are new.
  it.each(['docs/architecture.md', 'CLAUDE.md'])('has each module import only from its own layer or those below it, as %s lists them', async (document) => {
    const { files, imports } = await sourceGraph();
    const layers = documentedLayers(document);
    const isIn = (file: string, module: string) => (module.endsWith('/') ? file.startsWith(module) : file === module);
    const layerOf = (file: string) => layers.findIndex((modules) => modules.some((module) => isIn(file, module)));
    expect(layers.flat().filter((module) => !files.some((file) => isIn(file, module))), 'layers of modules that are gone').toEqual([]);
    expect(files.filter((file) => layerOf(file) < 0), 'modules without a layer').toEqual([]);
    expect(imports.filter(({ source, target }) => layerOf(target) > layerOf(source)).map(({ source, target }) => `${source} imports ${target}`)).toEqual([]);
  }, 60_000);

  it.each(['docs/architecture.md', 'CLAUDE.md'])('names only modules in %s that there are', (document) => {
    const named = readFileSync(document, 'utf8').match(/\bsrc\/[\w./-]*[\w/]/g)!;
    expect([...new Set(named)].filter((path) => !existsSync(path))).toEqual([]);
  });

  it('has no module that nothing uses', async () => {
    const { files, imports } = await sourceGraph();
    const used = reachedFrom(['src/index.ts'], imports);
    expect(files.filter((file) => !used.includes(file))).toEqual([]);
  }, 60_000);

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
    await expect(projectFiles().inPath(layer).shouldNot().dependOnFiles().inPath(other)).toPassAsync(ALL);
  });

  // The rules above see direct imports only, so the MCP server, which both modes share, could load local sign-in for a hint it shows.
  it.each([
    ['src/mcp/', ['hints', 'member']],
    ['src/remote/', ['hints', 'member', 'status']],
  ])('keeps %s from loading local sign-in and storage, through other modules too', async (folder, allowed) => {
    const loaded = await loadedFrom(folder);
    expect(loaded.filter((file) => file.startsWith('src/auth/')).sort()).toEqual(allowed.map((name) => `src/auth/${name}.ts`));
  }, 60_000);

  it('puts the tools together only in src/mcp/server.ts; what they share is in the modules next to it', async () => {
    const { imports } = await sourceGraph();
    expect([...new Set(imports.filter(({ target }) => target.startsWith('src/mcp/tools/')).map(({ source }) => source))]).toEqual(['src/mcp/server.ts']);
  }, 60_000);

  it('imports the composition root from nowhere', async () => {
    await expect(projectFiles().inPath(srcExcept('index.ts')).shouldNot().dependOnFiles().inPath('src/index.ts')).toPassAsync(ALL);
    await expect(projectFiles().inPath(/^src\/(?!(cli|index)\.ts$)/).shouldNot().dependOnFiles().inPath('src/cli.ts')).toPassAsync(ALL);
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
    await expect(projectFiles().inFolder('src/**').shouldNot().dependOnFiles().inFolder('test/**')).toPassAsync(ALL);
  });

  it('uses Express only in src/remote', async () => {
    await everyFile(
      (file) => file.path.includes('src/remote/') || notImporting(/from '(express|@modelcontextprotocol\/express)'/)(file),
      'only src/remote may import express',
    );
  });

  // Connections opened elsewhere would get around the checks of safeFetch, and files read elsewhere around LINKEDIN_FILE_DIRS. The MCP server works over any
  // transport, and nothing below it knows of MCP.
  it.each([
    ['opens connections', /^(node:(https?|http2|net|tls|dns|dgram)(\/|$)|undici$)/, /^src\/(net\/|auth\/loopback-login\.ts$)/],
    ['reads and writes files', /^node:fs(\/|$)/, /^src\/(?!net\/|mcp\/|remote\/)/],
    ['starts other programs', /^node:child_process$/, /^src\/(cli|user-folders|auth\/(keychain|open-browser))\.ts$/],
    ['speaks MCP', /^@modelcontextprotocol\//, /^src\/(mcp\/|remote\/|cli\.ts$)/],
    ['speaks MCP over stdio', /^@modelcontextprotocol\/server\/stdio$/, /^src\/cli\.ts$/],
  ])('%s only where it is meant to', async (_, module, allowed) => {
    const users = (await sourceGraph()).files.filter((file) => modulesLoaded(file).some((name) => module.test(name)));
    expect(users).not.toEqual([]);
    expect(users.filter((file) => !allowed.test(file))).toEqual([]);
  }, 60_000);

  // `npm ci --omit=dev` in the Docker image and `npm audit --omit=dev` go by this list. It has no built-in modules, so those need their node: prefix.
  it('lists exactly the npm packages it loads as dependencies', async () => {
    const packages = (await sourceGraph()).files.flatMap(modulesLoaded).filter((name) => !name.startsWith('node:')).map((name) => /^(@[^/]+\/)?[^/]+/.exec(name)![0]);
    // src/linkedin/image-worker.ts loads libheif-js by the path of its file.
    expect([...new Set([...packages, 'libheif-js'])].sort()).toEqual(Object.keys(JSON.parse(readFileSync('package.json', 'utf8')).dependencies).sort());
  }, 60_000);

  it('decodes images only in the thread for that', async () => {
    await everyFile((file) => file.path.endsWith('src/linkedin/image-worker.ts') || notImporting(/'(@jsquash\/|libheif-js)/)(file), 'only src/linkedin/image-worker.ts may load image codecs');
    // Whoever loads it runs the codecs in its own thread: it is to be started as a Worker.
    expect(loading((await sourceGraph()).imports).filter(({ target }) => target === 'src/linkedin/image-worker.ts')).toEqual([]);
  }, 60_000);

  it('reads environment variables neither in the clients nor in the servers, which are given their settings', async () => {
    await everyFile((file) => !/src\/(net|linkedin|mcp|remote)\//.test(file.path) || notImporting(/\bprocess\.env\b/)(file), 'src/config.ts reads the settings');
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
