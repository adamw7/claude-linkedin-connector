import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VERSION } from '../src/version.js';

const json = (path: string) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'));

describe('release metadata', () => {
  it('uses one version everywhere', () => {
    expect(json('package.json').version).toBe(VERSION);
    expect(json('mcpb/manifest.json').version).toBe(VERSION);
    expect(json('package-lock.json').version).toBe(VERSION);
    const { version, packages } = json('server.json');
    expect([version, packages[0].version]).toEqual([VERSION, VERSION]);
  });

  it('is listed in the MCP Registry as the npm package says, which is how the registry tells that it is ours', () => {
    const { name, description, packages } = json('server.json');
    const npm = json('package.json');
    expect(name).toBe(npm.mcpName);
    expect(packages).toMatchObject([{ registryType: 'npm', identifier: npm.name }]);
    // The registry refuses a longer one, and would only when the version is on npm already.
    expect(description.length).toBeLessThanOrEqual(100);
  });

  it('offers the settings of the Claude Desktop extension in the MCP Registry too', () => {
    const { server, user_config } = json('mcpb/manifest.json');
    const settings = Object.entries<string>(server.mcp_config.env).map(([name, value]) => {
      const { description, type, required, sensitive, default: fallback } = user_config[/^\$\{user_config\.(\w+)\}$/.exec(value)![1]!];
      return {
        name,
        description,
        ...(required && { isRequired: true }),
        ...(sensitive && { isSecret: true }),
        ...(type === 'boolean' && { format: 'boolean' }),
        ...((fallback ?? '') !== '' && { default: String(fallback) }),
      };
    });
    expect(json('server.json').packages[0].environmentVariables).toEqual(settings);
  });

  it('has a changelog entry for the current version', () => {
    const changelog = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
    expect(changelog).toMatch(new RegExp(`^## \\[${VERSION.replaceAll('.', '\\.')}\\] - \\d{4}-\\d{2}-\\d{2}$`, 'm'));
  });

  it('publishes source maps that carry their sources, since src/ is not in the npm package', () => {
    expect(json('package.json').files).not.toContain('src');
    expect(json('tsconfig.build.json').compilerOptions).toMatchObject({ sourceMap: true, inlineSources: true });
  });
});
