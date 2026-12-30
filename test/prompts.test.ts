import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { Drafts } from '../src/auth/drafts.js';
import { PostHistory } from '../src/auth/post-history.js';
import type { LinkedInAuth } from '../src/auth/types.js';
import { FEATURES } from '../src/linkedin/scopes.js';
import { ApiVersion } from '../src/linkedin/versions.js';
import type { ConnectorOptions } from '../src/mcp/options.js';
import { createConnectorServer } from '../src/mcp/server.js';
import { tempDir } from './helpers/files.js';

/** Nothing here signs in. */
const auth = {} as LinkedInAuth;

async function connect(options: Partial<ConnectorOptions> = {}) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createConnectorServer({ mode: 'local', auth, version: new ApiVersion('202609'), scopes: [], confirmationKey: 'k', localFileDirs: [], ...options });
  await server.connect(serverTransport);
  const client = new Client({ name: 'prompts-test', version: '1.0.0' });
  await client.connect(clientTransport);
  return {
    client,
    prompts: async () => (await client.listPrompts()).prompts,
    ask: async (name: string, args?: Record<string, string>) => {
      const { messages } = await client.getPrompt({ name, arguments: args });
      expect(messages).toEqual([{ role: 'user', content: { type: 'text', text: expect.any(String) } }]);
      return (messages[0]!.content as { text: string }).text;
    },
  };
}

const everything = async () => {
  const folder = await tempDir('prompts');
  return connect({ scopes: FEATURES.map(({ scope }) => scope), history: new PostHistory(join(folder, 'posts.json')), drafts: new Drafts(join(folder, 'drafts.json')) });
};

describe('the requests apps offer in a menu', () => {
  it('are those the tools can do something about', async () => {
    const names = async (options?: Partial<ConnectorOptions>) => (await (await connect(options)).prompts()).map(({ name }) => name);
    expect(await names({ mode: 'remote' })).toEqual(['draft_post', 'share_link', 'who_do_i_know']);
    expect(await names()).toEqual(['draft_post', 'share_link', 'who_do_i_know', 'improve_profile']);
    const all = await everything();
    expect((await all.prompts()).map(({ name }) => name)).toEqual(['draft_post', 'share_link', 'who_do_i_know', 'due_drafts', 'how_did_my_posts_do', 'improve_profile', 'page_comments']);
  });

  it('say what they do, and need nothing filled in', async () => {
    const { prompts, ask } = await everything();
    for (const { name, title, description, arguments: fields = [] } of await prompts()) {
      expect([title, description], name).toEqual([expect.stringMatching(/\S/), expect.stringMatching(/\S/)]);
      for (const field of fields) expect(field, name).toEqual({ name: expect.any(String), description: expect.stringMatching(/\S/), required: false });
      expect(await ask(name), name).not.toMatch(/undefined|\n\n/);
    }
  });

  it.each([
    ['draft_post', 'topic', 'our 2.0 release', 'Draft a LinkedIn post about this: our 2.0 release', 'Help me write a LinkedIn post. Ask me what it is about first, and who should read it.'],
    ['share_link', 'url', 'https://example.com', 'I want to share this on LinkedIn: https://example.com', 'I want to share a link on LinkedIn. Ask me for it.'],
    ['who_do_i_know', 'who', 'designers at Acme', 'Who do I know on LinkedIn: designers at Acme?', 'Search my LinkedIn connections for me. Ask me for a company, a job or a name.'],
    ['improve_profile', 'goal', 'clients', 'Suggest a better headline and summary for my LinkedIn profile. What I want from it: clients', 'Suggest a better headline and summary for my LinkedIn profile. Ask me first what I want from it, such as a new job or clients.'],
    ['page_comments', 'page', 'Acme', 'What did people comment on the last posts of our LinkedIn Page Acme?', 'What did people comment on the last posts of my LinkedIn Page?'],
  ])('%s starts with what was filled in, or asks for it', async (name, field, value, filled, blank) => {
    const { ask } = await everything();
    expect((await ask(name, { [field]: ` ${value} ` })).split('\n')[0]).toBe(filled);
    for (const args of [undefined, {}, { [field]: ' ' }]) expect((await ask(name, args)).split('\n')[0]).toBe(blank);
  });

  it('mention earlier posts and drafts only where there can be any', async () => {
    const [local, remote] = [await everything(), await connect({ mode: 'remote', scopes: FEATURES.map(({ scope }) => scope) })];
    expect(await local.ask('draft_post')).toContain('Look at my last few posts first');
    expect(await local.ask('draft_post')).toMatch(/ask whether to publish it or keep it as a draft\.$/);
    expect(await remote.ask('draft_post')).not.toContain('last few posts');
    expect(await remote.ask('draft_post')).toMatch(/ask whether to publish it\.$/);
    expect(await local.ask('how_did_my_posts_do')).toContain('Find them, and compare them in one call.');
    expect(await remote.ask('how_did_my_posts_do')).toContain('Ask me for the links to the posts');
  });
});
