#!/usr/bin/env node
// Checks the "linkedin" server that `npm run setup` registered with Claude Code: that its settings arrived unchanged
// and that it starts. Reads them where Claude Code stores them, as `claude mcp get` hides the secret and starts no
// server in a folder the user hasn't trusted.
//
// Usage: node scripts/check-registered-server.mjs NAME=value...   (after npm ci)
//   The environment variables it must be registered with, no others; its LINKEDIN_CLIENT_SECRET must be this
//   process's, which needs no quoting.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

function fail(message) {
  console.error(`::error::${message}`);
  process.exit(1);
}

const expected = { LINKEDIN_CLIENT_SECRET: process.env.LINKEDIN_CLIENT_SECRET };
for (const setting of process.argv.slice(2)) {
  const at = setting.indexOf('=');
  expected[setting.slice(0, at)] = setting.slice(at + 1);
}

const config = JSON.parse(readFileSync(join(process.env.CLAUDE_CONFIG_DIR || homedir(), '.claude.json'), 'utf8'));
const server = config.mcpServers?.linkedin;
if (!server) fail('no "linkedin" server is registered in user scope');
if (!isDeepStrictEqual(server.env, expected)) {
  fail(`the settings are wrong: registered ${JSON.stringify(server.env)}, expected ${JSON.stringify(expected)}`);
}

const client = new Client({ name: 'setup-check', version: '1.0.0' });
try {
  await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: server.env }));
  const { tools } = await client.listTools();
  if (!tools.some((tool) => tool.name === 'linkedin_create_post')) fail('the server does not offer linkedin_create_post');
} catch (error) {
  fail(`the server does not start: ${error.message}`);
}
console.log(`The registered server has the expected settings and starts (version ${client.getServerVersion()?.version}).`);
await client.close();
