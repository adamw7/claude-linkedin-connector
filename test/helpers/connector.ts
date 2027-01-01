import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Client, type ClientCapabilities } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { afterAll, beforeAll } from 'vitest';
import { Drafts } from '../../src/auth/drafts.js';
import { otherComputerHint, signInPageHint } from '../../src/auth/hints.js';
import { PostHistory } from '../../src/auth/post-history.js';
import type { AuthStatus, LinkedInAuth, LinkedInSession, LoginStart, MemberInfo } from '../../src/auth/types.js';
import { NotAuthenticatedError } from '../../src/errors.js';
import { ApiVersion } from '../../src/linkedin/versions.js';
import { createConnectorServer, type ToolCallEvent } from '../../src/mcp/server.js';
import { PASTE_TO_CLAUDE } from '../../src/mcp/sign-in.js';
import { CONNECTIONS_CSV } from './connections.js';
import { API_BASE, FakeLinkedIn } from './fake-linkedin.js';
import { tempDir, writeAged } from './files.js';
import { MP4, PDF, PNG, serve, startServer, type TestServer } from './http.js';
import { WEBP } from './images.js';

export const DEFAULT_SCOPES = ['openid', 'profile', 'email', 'w_member_social'];
export const COMMENT_SCOPES = [...DEFAULT_SCOPES, 'w_member_social_feed'];
export const PAGE_SCOPES = [...DEFAULT_SCOPES, 'w_organization_social', 'w_organization_social_feed'];
/** Posting as Pages, but not commenting: a list of scopes as `setup --pages` made it up to 0.9.0. */
export const PAGE_POST_SCOPES = [...DEFAULT_SCOPES, 'w_organization_social'];
export const ALL_SCOPES = [...COMMENT_SCOPES, 'w_organization_social', 'w_organization_social_feed'];
export const STATISTICS_SCOPES = [...DEFAULT_SCOPES, 'r_member_postAnalytics'];
export const PROFILE_STATISTICS_SCOPES = [...DEFAULT_SCOPES, 'r_member_profileAnalytics'];
/** Reading Pages, and answering the comments there. */
export const READ_PAGES_SCOPES = [...PAGE_SCOPES, 'r_organization_social', 'r_organization_social_feed'];
export const LIST_PAGES_SCOPES = [...PAGE_SCOPES, 'rw_organization_admin'];
/** What a sign-in that is still waiting says to check, should LinkedIn show an error page instead. */
export const CHECK_APP = signInPageHint('http://localhost:8723/callback');
/** What says that the sign-in page is open. */
export const SIGN_IN_OPEN =
  "The LinkedIn sign-in page is open in your browser; if it didn't appear, open this link (valid for 10 minutes): " +
  `https://www.linkedin.com/oauth/v2/authorization?state=x ${CHECK_APP}`;
/** What a sign-in page that didn't open says too, as the user's browser may be on another computer. */
export const OTHER_COMPUTER = otherComputerHint('http://localhost:8723/callback', PASTE_TO_CLAUDE);
export const PAGES_OFF =
  'Acting as a Page needs "Post as LinkedIn Pages" (LINKEDIN_PAGES) turned on for this connector (Community Management API). Leave out "organization" to act as yourself.';

/** What warnings about tags in a post end with. */
export const TAG_FORMAT = 'Only companies can be tagged, written as @[Page name](urn:li:organization:<ID>).';
export const EMBED_HINT =
  'To find it, choose "Embed this post" in the post\'s menu on linkedin.com and pass the embed code, which contains urn:li:share:… or urn:li:ugcPost:….';

/** Whom LinkedIn's userinfo is about. */
export const ADA = { id: 'abc123', name: 'Ada Lovelace' };

export class StubAuth implements LinkedInAuth {
  member: MemberInfo | undefined;
  signedIn = true;
  /** Why getSession fails while signed out. */
  signedOutMessage = 'You are not signed in to LinkedIn.';
  signedOutDetails: NotAuthenticatedError['details'] = {};
  source: AuthStatus['source'] = 'token-file';
  /** What the sign-in granted; the harness grants what the connector is configured with. */
  scopes = DEFAULT_SCOPES;
  missingScopes: string[] | undefined;
  logins = 0;
  accessToken = 'li-token';

  async getSession(): Promise<LinkedInSession> {
    if (!this.signedIn) throw new NotAuthenticatedError(this.signedOutMessage, this.signedOutDetails);
    return { accessToken: this.accessToken, scopes: this.scopes, ...(this.member ? { memberId: this.member.id, name: this.member.name, language: this.member.language } : {}) };
  }
  async rememberMember(member: MemberInfo): Promise<void> {
    this.member = member;
  }
  async status(): Promise<AuthStatus> {
    return this.signedIn
      ? {
          authenticated: true,
          source: this.source,
          scopes: this.scopes,
          missingScopes: this.missingScopes,
          ...(this.member ? { memberUrn: `urn:li:person:${this.member.id}` } : {}),
          message: 'Signed in as Ada.',
        }
      : { authenticated: false, source: 'none', scopes: [], message: 'Not signed in.' };
  }
}

export class StubLocalAuth extends StubAuth {
  /** How the next browser sign-in ends: the member's name, a failure, or never (the user hasn't finished). */
  completion: Promise<string | undefined> = new Promise(() => {});
  browserOpened = true;
  /** For each sign-in asked for, whether to open the page of one already waiting again. */
  readonly reopens: boolean[] = [];
  /** Who the next sign-in signs in, when not whoever was signed in before. */
  signsInAs: MemberInfo | undefined;
  /** When set, the user approves the next sign-in at once, and is signed in with this. */
  approved: Partial<Pick<StubAuth, 'accessToken' | 'scopes'>> | undefined;
  rejected?: (session: LinkedInSession) => Promise<boolean>;
  /** For `rejected`: forgets the sign-in, and remembers its access token here. */
  readonly forgotten: string[] = [];
  readonly forget = async ({ accessToken }: LinkedInSession) => {
    this.forgotten.push(accessToken);
    this.signedIn = false;
    return true;
  };

  async login(reopen = false): Promise<LoginStart> {
    this.logins += 1;
    this.reopens.push(reopen);
    this.member = this.signsInAs ?? this.member;
    if (this.approved) {
      Object.assign(this, { signedIn: true, ...this.approved });
      this.completion = Promise.resolve(this.member?.name);
    }
    return {
      authorizationUrl: 'https://www.linkedin.com/oauth/v2/authorization?state=x',
      expiresInSeconds: 600,
      redirectUri: 'http://localhost:8723/callback',
      browserOpened: this.browserOpened,
      completion: this.completion,
    };
  }
  /** The addresses given to finish a sign-in with. */
  readonly finished: string[] = [];
  async finishLogin(address: string): Promise<string | undefined> {
    this.finished.push(address);
    this.signedIn = true;
    return this.member?.name;
  }
  async logout(): Promise<boolean> {
    const was = this.signedIn;
    this.signedIn = false;
    return was;
  }
}

export const localAuth = (state: Partial<StubLocalAuth>) => Object.assign(new StubLocalAuth(), state);

export interface Harness {
  client: Client;
  linkedin: FakeLinkedIn;
  auth: StubAuth;
  /** What was reported about each call, as for an audit log. */
  events: ToolCallEvent[];
}

/** Time that passes only when the server sleeps or a test moves it on. */
export class FakeClock {
  time = 0;
  readonly now = () => this.time;
  private sleepers: Array<{ until: number; wake: () => void }> = [];
  /** Sleepers wake in order of time, once everything else has come to rest, so parallel ones share the clock. */
  readonly sleep = (ms: number) =>
    new Promise<void>((wake) => {
      this.sleepers.push({ until: this.time + ms, wake });
      if (this.sleepers.length === 1) setImmediate(this.advance);
    });
  private readonly advance = () => {
    this.time = Math.max(this.time, Math.min(...this.sleepers.map(({ until }) => until)));
    const due = this.sleepers.filter(({ until }) => until <= this.time);
    this.sleepers = this.sleepers.filter(({ until }) => until > this.time);
    if (this.sleepers.length > 0) setImmediate(this.advance);
    for (const { wake } of due) wake();
  };
}

export async function harness(
  options: { scopes?: string[]; mode?: 'local' | 'remote'; auth?: StubAuth; history?: PostHistory; drafts?: Drafts; clock?: FakeClock; localFileDirs?: string[]; fetch?: typeof fetch; askApproval?: boolean; confirmationKey?: string; language?: string; updateNotice?: () => string | undefined; capabilities?: ClientCapabilities; modern?: boolean } = {},
): Promise<Harness> {
  const linkedin = new FakeLinkedIn();
  const events: ToolCallEvent[] = [];
  const mode = options.mode ?? 'local';
  const auth = options.auth ?? (mode === 'local' ? new StubLocalAuth() : new StubAuth());
  if (!options.auth) auth.scopes = options.scopes ?? DEFAULT_SCOPES;
  const server = () => createConnectorServer({
    mode,
    auth,
    version: new ApiVersion('202609'),
    scopes: options.scopes ?? DEFAULT_SCOPES,
    apiBaseUrl: API_BASE,
    fetch: options.fetch ?? linkedin.fetch,
    onToolCall: (event) => events.push(event),
    allowPrivateNetwork: true,
    localFileDirs: options.localFileDirs ?? [files],
    history: options.history,
    drafts: options.drafts,
    sleep: options.clock?.sleep ?? (async () => {}),
    now: options.clock?.now,
    // What the tools do once the user has approved it; "approval in the app" and "approval through Claude" are about that.
    askApproval: options.askApproval ?? false,
    updateNotice: options.updateNotice,
    language: options.language,
    confirmationKey: options.confirmationKey ?? 'test-key',
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  // As the CLI does, which serves the older protocols and the one from 2026.
  if (options.modern) serveStdio(server, { transport: serverTransport });
  else await server().connect(serverTransport);
  const client = new Client(
    { name: 'test-client', version: '1.0.0' },
    { capabilities: options.capabilities, ...(options.modern ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}) },
  );
  await client.connect(clientTransport);
  // As Claude does. The client then refuses an answer with a field its tool doesn't declare, which the server lets through.
  await client.listTools();
  return { client, linkedin, auth, events };
}

export async function call(h: Harness, name: string, args: Record<string, unknown> = {}) {
  const result = await h.client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ type: string; text?: string }>)[0]?.text ?? '';
  const structured = result.structuredContent as Record<string, any> | undefined;
  return { isError: result.isError === true, text, data: structured && withoutNotes(structured) };
}

const withoutNotes = ({ notes: _, ...data }: Record<string, any>): Record<string, any> => data;

/** What Claude is told to do about the result of {@link call}, by field. */
export const notesOn = async (...args: Parameters<typeof call>) => JSON.parse((await call(...args)).text).notes as Record<string, string> | undefined;

/** What {@link call} gives for a call that fails with this message. */
export const failsWith = (text: string) => ({ isError: true, data: undefined, text });

/** The tools Claude is offered, by name. */
export async function offeredTools({ client }: Pick<Harness, 'client'>) {
  const { tools } = await client.listTools();
  return Object.fromEntries(tools.map((tool) => [tool.name, tool]));
}

export const namesIn = (data: Record<string, any> | undefined): string[] => data!.connections.map((c: { name: string }) => c.name);

/** Lists the names linkedin_read_connections finds among `rows` of Connections.csv (after its header), given `args`. */
export async function connectionNames(rows: string[]) {
  const h = await harness();
  const csv = ['First Name,Last Name,URL,Email Address,Company,Position,Connected On', ...rows].join('\n');
  return async (args: Record<string, unknown>) => namesIn((await call(h, 'linkedin_read_connections', { csv, ...args })).data);
}

export const ARCHIVE = 'Complete_LinkedInDataExport_10-01-2026.zip';

/** A folder with these files, such as LinkedIn's data exports, the first the newest. */
export async function folderWith(contents: Record<string, string | Buffer>) {
  const folder = await tempDir('exports');
  for (const [age, [name, content]] of Object.entries(contents).entries()) await writeAged(join(folder, name), age, content);
  return folder;
}

/** What was sent to LinkedIn to change something. */
export const writes = ({ linkedin }: Harness) => linkedin.requests.filter(({ method }) => method !== 'GET').map(({ method, url }) => `${method} ${decodeURIComponent(url.pathname)}`);

/** A history of posts that nothing was published to yet. */
export const newHistory = async () => new PostHistory(join(await tempDir('history'), 'posts.json'));

/** Files behind links, of which each request gets the next in `versions`, and then the last one. */
export const changing = (...versions: Buffer[]) => serve((_req, res) => void res.end(versions.length > 1 ? versions.shift() : versions[0]));
export const OTHER_PNG = Buffer.concat([PNG, Buffer.from('x')]);

export const PAGES: Record<string, string> = {
  '/article': '<html><head><meta property="og:title" content="Engines &amp; Ideas"><meta property="og:description" content="A note."><meta property="og:image" content="/card.png"></head></html>',
  '/counted': '<html><head><meta property="og:title" content="Counted"><meta property="og:image" content="/card.png"></head></html>',
  '/bare': '<html><body>No metadata here</body></html>',
  '/bot-check': '<html><head><title>Client Challenge</title></head></html>',
  '/broken-card': '<title>Broken</title><meta property="og:image" content="/gone.png">',
  '/webp-card': '<html><head><title>Modern</title><meta property="og:image" content="/card.webp"></head></html>',
  '/svg-card': '<html><head><title>Newest</title><meta property="og:image" content="/card.svg"></head></html>',
};
export const FILES: Record<string, string | Buffer> = {
  '/card.webp': WEBP,
  '/card.svg': Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
  '/card.png': PNG,
  '/talk.pdf': PDF,
  '/Connections.csv': CONNECTIONS_CSV,
};
/** PDFs named as cloud drives' download links name the file, which their URLs don't. */
export const NAMED: Record<string, string> = {
  '/download': `attachment; filename="Q3 results.pdf"; filename*=UTF-8''Q3%20results%20%E2%80%93%20final.pdf`,
  '/file': 'attachment; filename="Board deck.pdf"',
  '/path-in-name': 'attachment; filename="..\\\\..\\\\Windows\\\\deck.pdf"',
};

export let web: TestServer;
export let files: string;
export const photo = () => ({ source: join(files, 'photo.png') });
/** Requests for /counted, a page with full preview metadata. */
export const pageFetches = { count: 0 };

/** Has {@link web} and {@link files} there for the tests of the file that calls this. */
export function withWebAndFiles(): void {
  beforeAll(async () => {
    files = await tempDir('tools');
    await writeFile(join(files, 'photo.png'), PNG);
    await writeFile(join(files, 'clip.mp4'), MP4);
    await writeFile(join(files, 'Connections.csv'), CONNECTIONS_CSV);
    web = await startServer((req, res) => {
      const path = req.url!.replace(/\?.*/, '');
      if (path === '/counted') pageFetches.count += 1;
      if (PAGES[path]) res.setHeader('Content-Type', 'text/html; charset=utf-8').end(PAGES[path]);
      else if (FILES[path]) res.end(FILES[path]);
      else if (NAMED[path]) res.setHeader('Content-Disposition', NAMED[path]).end(PDF);
      else if (path.startsWith('/docs/')) res.end(PDF);
      else res.writeHead(404).end();
    });
  });
  afterAll(() => web.close());
}
