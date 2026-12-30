import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { LocalAuth } from '../../src/auth/local-auth.js';
import { PostHistory } from '../../src/auth/post-history.js';
import { TokenStore } from '../../src/auth/token-store.js';
import { loadLocalConfig, loadRemoteConfig } from '../../src/config.js';
import { ApiVersion } from '../../src/linkedin/versions.js';
import { createConnectorServer } from '../../src/mcp/server.js';
import { createRemoteApp } from '../../src/remote/app.js';
import { jsonLogger, type Logger } from '../../src/remote/logger.js';
import { API_BASE, FakeLinkedIn, MEMBER, OAUTH_BASE } from '../../test/helpers/fake-linkedin.js';
import { startServer } from '../../test/helpers/http.js';
import type { RemoteServer } from '../../test/helpers/oauth-client.js';

/** The LinkedIn app settings both modes are configured with, pointed at the fake LinkedIn. */
const APP = {
  LINKEDIN_CLIENT_ID: 'test-client',
  LINKEDIN_CLIENT_SECRET: 'test-secret',
  LINKEDIN_API_BASE_URL: API_BASE,
  LINKEDIN_OAUTH_BASE_URL: OAUTH_BASE,
  // Nobody is there to approve the posts.
  LINKEDIN_ASK_APPROVAL: 'false',
};

const VERSION = '202609';

/** Calls a tool and returns its structured result, throwing if it failed: a benchmark must not time an error path by mistake. */
export async function callTool(client: Client, name: string, args: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) throw new Error(`${name} failed: ${JSON.stringify(result.content)}`);
  return result.structuredContent as Record<string, any>;
}

export interface Local {
  client: Client;
  linkedin: FakeLinkedIn;
  /** The folder local files may come from (LINKEDIN_FILE_DIRS). */
  files: string;
  close: () => Promise<void>;
}

/**
 * The connector as `claude-linkedin-connector stdio` composes it, with its token and post history on disk, signed in
 * (as after `login` and a first tool call that looked up the member) and connected to an MCP client in memory.
 */
export async function startLocal(): Promise<Local> {
  const home = await mkdtemp(join(tmpdir(), 'linkedin-bench-'));
  const files = join(home, 'files');
  await mkdir(files);
  const config = loadLocalConfig({ ...APP, LINKEDIN_TOKEN_FILE: join(home, 'token.json'), LINKEDIN_FILE_DIRS: files });
  await new TokenStore(config.tokenFile).write({
    version: 1,
    accessToken: 'li-token',
    expiresAt: Date.now() + 30 * 86_400_000,
    scopes: config.scopes,
    member: { id: MEMBER.sub, name: MEMBER.name, email: MEMBER.email },
  });
  const linkedin = new FakeLinkedIn();
  const version = new ApiVersion(VERSION);
  const server = createConnectorServer({
    mode: 'local',
    auth: new LocalAuth({ config, version, fetch: linkedin.fetch }),
    version,
    scopes: config.scopes,
    apiBaseUrl: config.apiBaseUrl,
    fetch: linkedin.fetch,
    // Link previews come from a page served on loopback.
    allowPrivateNetwork: true,
    localFileDirs: config.fileDirs,
    history: new PostHistory(config.postHistoryFile),
    askApproval: config.askApproval,
    confirmationKey: 'bench-key',
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'bench', version: '1.0.0' });
  await client.connect(clientTransport);
  return {
    client,
    linkedin,
    files,
    close: async () => {
      await client.close();
      await rm(home, { recursive: true, force: true });
    },
  };
}

export interface Remote extends RemoteServer {
  linkedin: FakeLinkedIn;
  /** The events logged at warn or error level: a benchmark that caused any measured something going wrong. */
  problems: string[];
  close: () => Promise<void>;
}

/** The connector as `claude-linkedin-connector http` composes it, listening on loopback, logging as in production but to nowhere. */
export async function startRemote(): Promise<Remote> {
  const server = await startServer((req, res) => remote.app(req, res));
  const config = loadRemoteConfig({
    ...APP,
    PUBLIC_URL: server.url,
    SERVER_SECRET: 'bench-secret-that-is-at-least-32-characters-long',
    // The benchmarks send many times more requests a minute than the limits allow anyone.
    RATE_LIMIT_OAUTH: '0',
    RATE_LIMIT_MCP: '0',
  });
  const linkedin = new FakeLinkedIn();
  const problems: string[] = [];
  const production = jsonLogger(() => {});
  const logger: Logger = (level, event, fields) => {
    if (level !== 'info') problems.push(event);
    production(level, event, fields);
  };
  const remote = createRemoteApp({ config, version: new ApiVersion(VERSION), fetch: linkedin.fetch, allowPrivateNetwork: true, logger });
  return {
    base: config.publicUrl.origin,
    mcpUrl: remote.mcpUrl,
    scopes: config.scopes,
    linkedin,
    problems,
    close: async () => {
      await remote.close();
      await server.close();
    },
  };
}

/** An MCP client connected to the remote connector with this access token, as Claude connects to a custom connector. */
export async function connectRemote(remote: Remote, accessToken: string): Promise<Client> {
  const client = new Client({ name: 'bench', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(remote.mcpUrl, { requestInit: { headers: { Authorization: `Bearer ${accessToken}` } } }));
  return client;
}
