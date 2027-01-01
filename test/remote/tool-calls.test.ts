import { Client, StreamableHTTPClientTransport, UnauthorizedError } from '@modelcontextprotocol/client';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_SCOPES } from '../../src/linkedin/scopes.js';
import { MEMBER } from '../helpers/fake-linkedin.js';
import { dataUri, PNG, serve } from '../helpers/http.js';
import { approve, authorizeUrl, Browser, pkce, REDIRECT, token } from '../helpers/oauth-client.js';
import { oauthProvider } from '../helpers/oauth-provider.js';
import { accessToken, mcp, signedInClient, signedInTransport, startRemote } from '../helpers/remote.js';

describe('remote connector end to end', () => {
  it('lists the same tools for everyone, each time', async () => {
    const remote = await startRemote({ scopes: [...DEFAULT_SCOPES, 'w_member_social_feed'], askApproval: true });
    const first = await signedInClient(remote);
    const { tools } = await first.listTools();
    expect(tools.find(({ name }) => name === 'linkedin_create_post')!.inputSchema.properties).toMatchObject({ text: { type: 'string' }, confirmation: { type: 'string' } });
    expect(Object.keys(tools.find(({ name }) => name === 'linkedin_delete_post')!.inputSchema.properties!)).toEqual(['post', 'confirmation']);
    remote.linkedin.on('GET /v2/userinfo', () => Response.json({ ...MEMBER, sub: 'someone-else', name: 'Grace Hopper' }));
    const second = await signedInClient(remote);
    expect((await second.callTool({ name: 'linkedin_auth_status', arguments: {} })).structuredContent).toMatchObject({ name: 'Grace Hopper' });
    expect((await second.listTools()).tools).toEqual(tools);
    expect((await first.listTools()).tools).toEqual(tools);
  });

  it('lets an MCP client discover, register, authorize and post', async () => {
    const remote = await startRemote();
    const { provider, saved } = oauthProvider(REDIRECT, 'Claude (test)');

    const first = new Client({ name: 'e2e', version: '1.0.0' });
    await expect(first.connect(new StreamableHTTPClientTransport(remote.mcpUrl, { authProvider: provider }))).rejects.toThrow(UnauthorizedError);
    expect(saved.client?.client_id).toBeDefined();
    const authorizationUrl = saved.authorizationUrl!;
    expect(authorizationUrl.searchParams.get('resource')).toBe(remote.mcpUrl.href);
    expect(authorizationUrl.searchParams.get('code_challenge_method')).toBe('S256');

    const landing = await approve(new Browser(), authorizationUrl.href);
    expect(landing.origin + landing.pathname).toBe(REDIRECT);
    expect(landing.searchParams.get('iss')).toBe(remote.base);
    const transport = new StreamableHTTPClientTransport(remote.mcpUrl, { authProvider: provider });
    await transport.finishAuth(landing.searchParams);
    expect(saved.tokens?.token_type).toBe('Bearer');
    expect(saved.tokens?.access_token).not.toContain('li-token');

    const client = new Client({ name: 'e2e', version: '1.0.0' });
    await client.connect(transport);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([
      'linkedin_get_profile',
      'linkedin_read_connections',
      'linkedin_preview_post',
      'linkedin_create_post',
      'linkedin_edit_post',
      'linkedin_delete_post',
      'linkedin_get_upload_link',
      'linkedin_auth_status',
    ]);

    const status = await client.callTool({ name: 'linkedin_auth_status', arguments: {} });
    expect(status.structuredContent).toMatchObject({ authenticated: true, source: 'connector', name: 'Ada Lovelace' });

    const steps: unknown[] = [];
    const post = await client.callTool(
      { name: 'linkedin_create_post', arguments: { text: 'Hello from Claude' } },
      { onprogress: ({ progress, message }) => steps.push([progress, message]) },
    );
    expect(steps).toEqual([[1, 'Checking the post'], [2, 'Publishing the post']]);
    expect(post.isError).not.toBe(true);
    expect(post.structuredContent).toMatchObject({ author: 'urn:li:person:abc123' });
    const sent = remote.linkedin.find('POST', '/rest/posts')[0]!;
    expect(sent.headers.get('authorization')).toBe('Bearer li-token');
    // The member was resolved during sign-in, so no userinfo call was needed when posting.
    expect(remote.linkedin.find('GET', '/v2/userinfo')).toHaveLength(1);
    // A failure is logged by its kind: its message would quote the arguments, here an image URL's signature.
    const failed = await client.callTool({
      name: 'linkedin_create_post',
      arguments: { text: 'Hello with a picture', images: [{ source: 'http://127.0.0.1:1/photo.png?X-Amz-Signature=signed-url-secret' }] },
    });
    expect(failed.isError).toBe(true);
    // A post LinkedIn may have published anyway is logged with what LinkedIn answered.
    remote.linkedin.on('POST /rest/posts', () => Response.json({ message: 'Gateway Timeout' }, { status: 504, headers: { 'x-li-uuid': 'li-504' } }));
    expect((await client.callTool({ name: 'linkedin_create_post', arguments: { text: 'Hello once more' } })).isError).toBe(true);
    await client.close();

    expect(remote.logs).toContainEqual(expect.objectContaining({ level: 'info', event: 'member_authorized', member: 'abc123', requestId: expect.any(String) }));
    expect(remote.logs).toContainEqual(
      expect.objectContaining({ level: 'info', event: 'tool_call', tool: 'linkedin_create_post', ok: true, member: 'abc123' }),
    );
    expect(remote.logs).toContainEqual(
      expect.objectContaining({ level: 'warn', event: 'tool_call', tool: 'linkedin_create_post', ok: false, member: 'abc123', error: 'FetchError: ECONNREFUSED' }),
    );
    expect(remote.logs).toContainEqual(
      expect.objectContaining({ event: 'tool_call', tool: 'linkedin_create_post', ok: false, error: 'UnconfirmedError: LinkedInApiError: HTTP 504', linkedinRequestId: 'li-504' }),
    );
    expect(remote.logs).toContainEqual(expect.objectContaining({ event: 'http_request', method: 'GET', path: '/oauth/callback', status: 302 }));
    // Each tool call can be matched with the request that carried it.
    const call = remote.logs.find((entry) => entry.event === 'tool_call' && entry.tool === 'linkedin_create_post')!;
    expect(call.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(remote.logs).toContainEqual(expect.objectContaining({ event: 'http_request', method: 'POST', path: '/mcp', requestId: call.requestId }));
    // Neither tokens, codes nor post text reach the logs.
    const everything = JSON.stringify(remote.logs);
    for (const secret of ['li-token', 'li-code', saved.tokens!.access_token, 'Hello from Claude', 'Hello with a picture', 'Hello once more', 'signed-url-secret']) {
      expect(everything).not.toContain(secret);
    }
  });

  it('works with a Client ID Metadata Document instead of registration', async () => {
    const clientId = 'https://client.example/oauth/metadata.json';
    const remote = await startRemote({}, async (url) => {
      expect(url).toBe(clientId);
      return JSON.stringify({ client_id: clientId, client_name: 'Metadata Client', redirect_uris: [REDIRECT] });
    });
    const { verifier, challenge } = pkce();
    const browser = new Browser();
    const url = authorizeUrl(remote, { client_id: clientId, code_challenge: challenge });
    const consent = await (await browser.get(url)).text();
    expect(consent).toContain('Connect LinkedIn to Metadata Client');
    expect(consent).toContain('client.example');
    expect(consent).toContain('localhost');
    const landing = await approve(new Browser(), url);
    const result = await token(remote, {
      grant_type: 'authorization_code',
      code: landing.searchParams.get('code')!,
      code_verifier: verifier,
      redirect_uri: REDIRECT,
      client_id: clientId,
    });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ token_type: 'Bearer', expires_in: expect.any(Number) });
  });
});

describe('approval', () => {
  it('is asked for over HTTP too, by a client of the 2026 protocol', async () => {
    const remote = await startRemote({ askApproval: true });
    const questions: string[] = [];
    const actions = ['decline', 'accept'] as const;
    const client = new Client({ name: 'e2e', version: '1.0.0' }, { capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode: { pin: '2026-07-28' } } });
    client.setRequestHandler('elicitation/create', ({ params }) => ({ action: actions[questions.push(params.message) - 1]!, content: { approve: true } }));
    await client.connect(await signedInTransport(remote));
    const publish = () => client.callTool({ name: 'linkedin_create_post', arguments: { text: 'Launch day' } });
    expect(await publish()).toMatchObject({ isError: true });
    expect(remote.linkedin.posts).toHaveLength(0);
    expect((await publish()).isError).not.toBe(true);
    expect(remote.linkedin.posts).toHaveLength(1);
    expect(questions).toEqual(Array(2).fill('Publish this on LinkedIn now, as Ada Lovelace? Anyone can see it.\n\nLaunch day'));
    expect(remote.logs).toContainEqual(expect.objectContaining({ event: 'tool_call', tool: 'linkedin_create_post', ok: true, approval: 'app' }));
    await client.close();
  });

  it('is asked for once as a Page, by its name, though no request knows what the one before looked up', async () => {
    const scopes = [...DEFAULT_SCOPES, 'w_organization_social', 'rw_organization_admin'];
    const remote = await startRemote({ askApproval: true });
    Object.assign(remote.linkedin, { grantedScope: scopes.join(','), pageRoles: [['5', 'ADMINISTRATOR']], pageNames: { 5: 'Acme' } });
    const questions: string[] = [];
    const client = new Client({ name: 'e2e', version: '1.0.0' }, { capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode: { pin: '2026-07-28' } } });
    client.setRequestHandler('elicitation/create', ({ params }) => {
      questions.push(params.message);
      return { action: 'accept', content: { approve: true } };
    });
    const transport = await signedInTransport(remote);
    await remote.restart({ scopes });
    await client.connect(transport);
    expect((await client.callTool({ name: 'linkedin_create_post', arguments: { text: 'Launch day', organization: '5' } })).isError).not.toBe(true);
    expect(questions).toEqual(['Publish this on LinkedIn now, as the Page "Acme" (https://www.linkedin.com/company/5/)? Anyone can see it.\n\nLaunch day']);
    expect(remote.linkedin.posts).toMatchObject([{ author: 'urn:li:organization:5' }]);
    await client.close();
  });

  it('goes through Claude for a client of the 2025 protocol, whose abilities a stateless server never learns', async () => {
    const remote = await startRemote({ askApproval: true });
    const client = new Client({ name: 'e2e', version: '1.0.0' }, { capabilities: { elicitation: { form: {} } } });
    const questions: string[] = [];
    client.setRequestHandler('elicitation/create', ({ params }) => {
      questions.push(params.message);
      return { action: 'accept', content: { approve: true } };
    });
    await client.connect(await signedInTransport(remote));
    const post = { text: 'Launch day' };
    const unapproved = await client.callTool({ name: 'linkedin_create_post', arguments: post });
    expect(unapproved).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/^Nothing was done yet: .*\n\n.*\n\nPublish this on LinkedIn now, as Ada Lovelace\? Anyone can see it\.\n\nLaunch day$/) }] });
    expect(remote.linkedin.posts).toHaveLength(0);
    const { confirmation } = (await client.callTool({ name: 'linkedin_preview_post', arguments: post })).structuredContent as { confirmation: string };
    expect((await client.callTool({ name: 'linkedin_create_post', arguments: { ...post, confirmation } })).isError).not.toBe(true);
    expect(remote.linkedin.posts).toHaveLength(1);
    expect(questions).toEqual([]);
    // The operator can tell which posts went without the connector's own question.
    expect(remote.logs.filter(({ tool }) => tool === 'linkedin_create_post')).toEqual([expect.objectContaining({ event: 'tool_call', ok: true, approval: 'claude' })]);
    await client.close();
  });

  it('takes a code only from the account it was made for, on every replica', async () => {
    const remote = await startRemote({ askApproval: true });
    const post = { text: 'Launch day' };
    const codeFor = async (client: Client) =>
      ((await client.callTool({ name: 'linkedin_preview_post', arguments: post })).structuredContent as { confirmation: string }).confirmation;
    const publish = async (client: Client, confirmation: string) => (await client.callTool({ name: 'linkedin_create_post', arguments: { ...post, confirmation } })).isError !== true;

    const member = await signedInClient(remote);
    // Someone else who may use this server can't have it make a code for a page to pass on.
    remote.linkedin.on('/v2/userinfo', () => Response.json({ ...MEMBER, sub: 'someone-else' }));
    const code = await codeFor(await signedInClient(remote));
    expect(await publish(member, code)).toBe(false);
    expect(remote.linkedin.posts).toHaveLength(0);

    const own = await codeFor(member);
    // Another process with the same settings.
    await remote.restart({});
    expect(await publish(member, own)).toBe(true);
    expect(remote.linkedin.posts).toHaveLength(1);
  });

  it('takes a code only from the same connection when LinkedIn does not say whose it is', async () => {
    const remote = await startRemote({ askApproval: true });
    remote.linkedin.refuse('/v2/userinfo', 403, 'Not enough permissions');
    let sent = 0;
    remote.linkedin.on('/oauth/v2/accessToken', () => Response.json({ access_token: `li-token-${++sent}`, expires_in: 5_184_000, scope: 'openid profile email w_member_social' }));
    const connection = async () => {
      const bearer = await accessToken(remote);
      return async () => {
        const answer = await mcp(remote, bearer, 'tools/call', { name: 'linkedin_preview_post', arguments: { text: 'Launch day' } });
        return /"confirmation":"([0-9a-f]{16})"/.exec(await answer.text())?.[1];
      };
    };
    const [first, second] = [await connection(), await connection()];
    const code = await first();
    expect(code).toBeDefined();
    expect(await first()).toBe(code);
    expect(await second()).toMatch(/^[0-9a-f]{16}$/);
    expect(await second()).not.toBe(code);
  });
});

describe('media in memory', () => {
  it('are loaded for one call after the other when there is no room for both', async () => {
    let loading = 0;
    let most = 0;
    let expected = 1;
    const site = await serve(async (_req, res) => {
      most = Math.max(most, ++loading);
      // Until those that should load together have all come, however slow this computer is; then long enough for one that shouldn't.
      await vi.waitFor(() => expect(most).toBeGreaterThanOrEqual(expected), 3000).catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 20));
      loading -= 1;
      res.end(PNG);
    });
    const preview = async (mediaMemoryBytes: number) => {
      most = 0;
      const remote = await startRemote({ mediaMemoryBytes });
      const client = await signedInClient(remote);
      const images = [{ source: `${site.url}/a.png` }];
      const results = await Promise.all([1, 2, 3].map(() => client.callTool({ name: 'linkedin_preview_post', arguments: { text: 'Hi', images } })));
      expect(results.map(({ structuredContent }) => structuredContent)).toMatchObject(Array(3).fill({ images: 1 }));
      return most;
    };
    expect(await preview(1024 * 1024)).toBe(1);
    expected = 3;
    expect(await preview(200 * 1024 * 1024)).toBe(3);
  });
});

describe('a client that leaves during a tool call', () => {
  it('gets nothing published after it left', async () => {
    const remote = await startRemote();
    const bearer = await accessToken(remote);
    const controller = new AbortController();
    remote.linkedin.on('PUT /', async () => {
      controller.abort();
      await new Promise((resolve) => setTimeout(resolve, 50));
      return undefined;
    });
    const post = { text: 'Hello', images: [{ source: dataUri('image/png', PNG) }] };
    const request = mcp(remote, bearer, 'tools/call', { name: 'linkedin_create_post', arguments: post }, controller.signal);
    await expect(request).rejects.toThrow();
    await vi.waitFor(() => expect(remote.logs).toContainEqual(expect.objectContaining({ event: 'tool_call', ok: false, error: 'CancelledError' })));
    expect(remote.linkedin.posts).toEqual([]);
  });
});
