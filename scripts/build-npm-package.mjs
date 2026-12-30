// Builds the npm package in npm-package/, which the Release workflow publishes: the connector with its dependencies bundled
// into a few files, so that npm and npx fetch one package. Installed apart, the dependencies are 75 packages with about
// 3,000 files, which a new user waits for, and Claude Code again when it first starts the connector.
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { addImageWorker, CODEC_PACKAGES } from './image-worker.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const OUT = join(ROOT, 'npm-package');
const COPIED = ['scripts/setup-claude-code.mjs', '.claude/skills/use-linkedin/SKILL.md', 'README.md', 'CHANGELOG.md', 'LICENSE'];
const LICENSES = 'THIRD-PARTY-LICENSES.txt';
const PLUGIN = '.claude-plugin/plugin.json';

/** The licenses of the bundled packages, which ask for their text to go wherever their code goes. */
async function thirdPartyLicenses(inputs) {
  const folders = new Set([...inputs.map((path) => /^(?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+/.exec(path)?.[0]).filter(Boolean), ...CODEC_PACKAGES]);
  const licenses = [];
  for (const folder of [...folders].sort()) {
    const { name, version, license } = JSON.parse(await readFile(join(ROOT, folder, 'package.json'), 'utf8'));
    const file = (await readdir(join(ROOT, folder))).find((entry) => /^licen[cs]e/i.test(entry));
    if (!file && !license) throw new Error(`${name} has no license`);
    const text = file ? await readFile(join(ROOT, folder, file), 'utf8') : `License: ${license}`;
    licenses.push(`${name}@${version}\n\n${text.trim()}\n`);
  }
  return `The files in dist/ contain code of these packages, under these licenses.\n\n${licenses.join(`\n${'-'.repeat(80)}\n\n`)}`;
}

/**
 * What makes the package a Claude Code plugin too, which .claude-plugin/marketplace.json offers: the connector with the settings the
 * Claude Desktop extension has, and the skill.
 */
async function pluginManifest({ version, homepage, license, keywords }) {
  const { display_name, description, author, server, user_config } = JSON.parse(await readFile(join(ROOT, 'mcpb', 'manifest.json'), 'utf8'));
  return {
    $schema: 'https://json.schemastore.org/claude-code-plugin-manifest.json',
    name: 'linkedin',
    displayName: display_name,
    version,
    description,
    author,
    homepage,
    license,
    keywords,
    skills: ['./.claude/skills/use-linkedin'],
    userConfig: user_config,
    mcpServers: { linkedin: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/dist/index.js', 'stdio'], env: server.mcp_config.env } },
  };
}

/** Leaves the dependencies out of the source maps, which would otherwise be larger than all the code. */
const unmappedDependencies = {
  name: 'unmapped-dependencies',
  setup(build) {
    const emptyMap = Buffer.from('{"version":3,"sources":["unmapped"],"sourcesContent":[""],"mappings":"AAAA"}').toString('base64');
    build.onLoad({ filter: /[\\/]node_modules[\\/].*\.[cm]?js$/ }, async ({ path }) => ({
      contents: `${await readFile(path, 'utf8')}\n//# sourceMappingURL=data:application/json;base64,${emptyMap}`,
      loader: 'js',
    }));
  },
};

await rm(OUT, { recursive: true, force: true });
const { metafile } = await build({
  absWorkingDir: ROOT,
  entryPoints: ['src/index.ts'],
  outdir: join(OUT, 'dist'),
  bundle: true,
  // Keeps what src/ imports with import() in files of its own: src/index.ts then still runs on a Node.js version that is
  // too old for the rest, and only the remote server loads Express.
  splitting: true,
  format: 'esm',
  platform: 'node',
  target: 'node24',
  // Bundled CommonJS packages, such as Express, load Node's own modules with require(), which ES modules don't have.
  banner: { js: "import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);" },
  legalComments: 'inline',
  // With the TypeScript sources in them, as src/ isn't in the package.
  sourcemap: true,
  plugins: [unmappedDependencies],
  metafile: true,
});
await addImageWorker(ROOT, join(OUT, 'dist'), 'js', { sourcemap: true, plugins: [unmappedDependencies] });

for (const file of COPIED) {
  await mkdir(dirname(join(OUT, file)), { recursive: true });
  await cp(join(ROOT, file), join(OUT, file));
}
await writeFile(join(OUT, LICENSES), await thirdPartyLicenses(Object.keys(metafile.inputs)));

// What only a clone needs is left out, above all the dependencies, which npm would install although dist/ has them.
const { scripts, dependencies, devDependencies, overrides, ...manifest } = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
await writeFile(join(OUT, 'package.json'), `${JSON.stringify({ ...manifest, files: ['dist', ...COPIED, LICENSES, PLUGIN] }, null, 2)}\n`);
await mkdir(dirname(join(OUT, PLUGIN)), { recursive: true });
await writeFile(join(OUT, PLUGIN), `${JSON.stringify(await pluginManifest(manifest), null, 2)}\n`);
console.log(`Built ${manifest.name}@${manifest.version} in npm-package/`);
