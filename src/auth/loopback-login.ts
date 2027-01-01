import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { IncomingMessage, RequestListener, Server, ServerResponse } from 'node:http';
import { ConfigError, explained, sentence, UserInputError } from '../errors.js';
import { decodeHtmlEntities, escapeHtml, page, type PageOutcome } from '../html.js';
import { describeNetworkFailure } from '../linkedin/network-failure.js';
import { buildAuthorizationUrl, checkCredentials, exchangeAuthorizationCode, type LinkedInOAuthApp, type LinkedInTokens } from '../linkedin/oauth.js';
import { refusedScope, type RefusedScope } from '../linkedin/scopes.js';
import { isLoopbackUrl } from '../net/loopback.js';
import { nodeHttp } from '../net/node-http.js';

export interface LoopbackLoginOptions {
  app: LinkedInOAuthApp;
  redirectUri: string;
  /** Persists the tokens and returns the member's display name for the success page. */
  onTokens: (tokens: LinkedInTokens) => Promise<string | undefined>;
  timeoutMs?: number;
}

export interface LoopbackLoginHandle {
  authorizationUrl: string;
  /** Resolves with the member's name once the browser flow completes. */
  completion: Promise<string | undefined>;
  /** Epoch milliseconds after which the flow is abandoned. */
  expiresAt: number;
}

interface ActiveLogin extends LoopbackLoginHandle {
  /** Goes on with what LinkedIn sent the browser back with; undefined when that is about another sign-in. */
  answer: (params: URLSearchParams) => Promise<Page> | undefined;
  /** Ends the sign-in as timed out, unless the user has approved it: how that ends then shows in a moment. */
  expire: () => void;
}

/** The setting as the Claude Desktop extension names it, then as an environment variable. */
const REDIRECT_SETTING = '"Redirect URL" (LINKEDIN_REDIRECT_URI)';

export function validateLoopbackRedirect(redirectUri: string): URL {
  const url = URL.parse(redirectUri);
  if (!url) throw new ConfigError(`${REDIRECT_SETTING} "${redirectUri}" is not a valid URL.`);
  if (!isLoopbackUrl(url) || !url.port || url.port === '0') {
    throw new ConfigError(`${REDIRECT_SETTING} must look like http://localhost:<port>/<path> (got "${redirectUri}").`);
  }
  return url;
}

const APPS = 'https://www.linkedin.com/developers/apps';

/** What to do when LinkedIn won't authorize a scope because the app lacks its product; otherwise signing in just fails. */
function refusedScopeHelp({ scope, product, features, conflicts }: RefusedScope): string {
  if (features) {
    const what = features.map(({ setting }) => `"${setting}"`).join(', ') || scope;
    const remove = `remove ${features.map((feature) => feature.scope).join(', ') || scope} from LINKEDIN_SCOPES`;
    return (
      `Your LinkedIn app doesn't have the ${product} product, which ${what} need${features.length > 1 ? '' : 's'}. ` +
      'You can only apply for that with an app without other products: if you have one with it, enter the Client ID and Client Secret of that. ' +
      `Otherwise ${features.length > 0 ? `turn that off (${features.map(({ variable }) => variable).join(', ')}, or ${remove})` : remove}. Then sign in again.`
    );
  }
  if (conflicts) {
    return (
      `Your LinkedIn app doesn't have the ${product} product, which an app with the Community Management API can't have. ` +
      'Take openid, profile and email out of LINKEDIN_SCOPES and add r_basicprofile, or, if setup added the connector, run it again with --yes and the options of what you use, such as --comments. Then sign in again.'
    );
  }
  const other = scope === 'w_member_social' ? '' : ' If you can\'t, as the app has the Community Management API, set LINKEDIN_SCOPES to "r_basicprofile w_member_social" instead.';
  return product
    ? `Your LinkedIn app doesn't have the ${product} product: add it at ${APPS}, then sign in again.${other}`
    : `Your LinkedIn app doesn't have the product that grants ${scope}: add that product at ${APPS}, or remove ${scope} from LINKEDIN_SCOPES; then sign in again.`;
}

/** Ends a page about a failed sign-in: closing the tab isn't all there is to do. */
const TRY_AGAIN = '<p>To try again, close this tab and ask Claude to connect your LinkedIn account.</p>';

/** What the browser is shown. */
interface Page {
  status: number;
  title: string;
  body: string;
  outcome?: PageOutcome;
  /** Ends the sign-in, once the page is on its way; none when it goes on waiting. */
  end?: () => void;
}

function respond(res: ServerResponse, { status, title, body, outcome = 'problem' }: Page): void {
  const headers = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' };
  res.writeHead(status, headers).end(page(title, body, outcome));
}

/** The message as HTML, with the address of the LinkedIn apps as a link: in a new tab, as this page can't be loaded again. */
function messageHtml(message: string): string {
  return escapeHtml(message).replaceAll(APPS, `<a href="${APPS}" target="_blank" rel="noreferrer">${APPS}</a>`);
}

/** Listens where the browser returns to, `redirect`: for localhost on both of the addresses it can stand for. */
async function listen(redirect: URL, onRequest: RequestListener): Promise<Server[]> {
  const port = Number(redirect.port);
  const hosts = redirect.hostname === 'localhost' ? ['127.0.0.1', '::1'] : [redirect.hostname.replace(/^\[|\]$/g, '')];
  const servers: Server[] = [];
  for (const [index, host] of hosts.entries()) {
    const server = nodeHttp().createServer(onRequest);
    try {
      // Rejects with the 'error' the server emits instead of listening, such as EADDRINUSE.
      await once(server.listen(port, host), 'listening');
      servers.push(server);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // `localhost` may also resolve to ::1; skip it quietly where IPv6 is unavailable.
      if (index > 0 && (code === 'EADDRNOTAVAIL' || code === 'EAFNOSUPPORT')) continue;
      for (const started of servers) started.close();
      if (code !== 'EADDRINUSE') throw error;
      throw new ConfigError(
        `Port ${port} is already in use, so the sign-in callback cannot listen on ${redirect.origin}. ` +
          'Another LinkedIn sign-in may be waiting (for example in another Claude window or terminal): finish it or close it and try again. ' +
          `Otherwise free the port, or set ${REDIRECT_SETTING} to another localhost port and add it to your LinkedIn app's authorized redirect URLs.`,
      );
    }
  }
  return servers;
}

/** Fails, saying what to do, when the browser couldn't come back to `redirectUri` from LinkedIn, as nothing can listen there. */
export async function checkCallback(redirectUri: string): Promise<void> {
  for (const server of await listen(validateLoopbackRedirect(redirectUri), () => {})) server.close();
}

/**
 * Runs LinkedIn's authorization-code flow through the user's browser, with a
 * temporary HTTP listener on the loopback redirect URI to receive the code.
 */
export class LoopbackLogin {
  private active: ActiveLogin | undefined;
  /** A start still binding the listener, so concurrent calls share it instead of racing for the port. */
  private starting: Promise<LoopbackLoginHandle> | undefined;
  /** Why the most recent sign-in failed, until another one starts; only the browser showed it otherwise. */
  lastError: Error | undefined;

  constructor(private readonly options: LoopbackLoginOptions) {}

  /** Starts a sign-in, or returns the one already waiting for the browser. Rejects when LinkedIn refuses the app's credentials. */
  async start(): Promise<LoopbackLoginHandle> {
    if (this.active) {
      if (this.active.expiresAt > Date.now()) return this.active;
      // Timers stand still while the computer sleeps, so its own may be yet to fire: free the port for the next one.
      this.active.expire();
      if (this.active) return this.active;
    }
    this.starting ??= this.begin().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  /**
   * Finishes the sign-in that is waiting with `address`, where LinkedIn sent the user's browser: on another computer, that can't
   * reach this one. Resolves with the member's name, like the sign-in's completion.
   */
  async finish(address: string): Promise<string | undefined> {
    const { active } = this;
    if (!active) throw new UserInputError('No LinkedIn sign-in is waiting for this address: it was finished, or took longer than 10 minutes. Start a new one, and use the address that one ends on.');
    // Browsers leave out http:// in what they show, and people don't always copy all of it: the query is what counts.
    const params = new URLSearchParams(address.trim().replace(/^[^?]*\?/, '').replace(/#.*$/, ''));
    const page = await active.answer(params);
    if (!page?.end) {
      const { origin, pathname } = new URL(this.options.redirectUri);
      throw new UserInputError(
        `That is not the address this sign-in ends on, which starts with ${origin}${pathname}?. After approving access on LinkedIn's page, copy the whole address of the page that can't be reached from the browser's address bar.`,
      );
    }
    page.end();
    return active.completion;
  }

  private async begin(): Promise<LoopbackLoginHandle> {
    const redirect = validateLoopbackRedirect(this.options.redirectUri);
    await checkCredentials(this.options.app);
    const state = randomBytes(32).toString('base64url');
    const timeoutMs = this.options.timeoutMs ?? 10 * 60_000;

    const { promise: completion, resolve: resolveCompletion, reject: rejectCompletion } = Promise.withResolvers<string | undefined>();
    // Callers that care await it; don't crash the process if nobody does.
    completion.catch(() => {});

    let servers: Server[] = [];
    let timer: NodeJS.Timeout | undefined;
    let flow: ActiveLogin | undefined;
    let finished = false;
    /**
     * The code exchange under way. A callback that arrives meanwhile, as when the page is reloaded, gets its outcome:
     * exchanging its code too would fail, LinkedIn's codes being single-use, and report a sign-in that worked as failed. So
     * would a refusal, as when the user approves in one tab and cancels in another.
     */
    let exchange: Promise<string | undefined> | undefined;
    const finish = (error?: Error, name?: string) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      for (const server of servers) {
        server.close();
        server.closeIdleConnections();
      }
      if (this.active === flow) this.active = undefined;
      this.lastError = error;
      if (error) rejectCompletion(error);
      else resolveCompletion(name);
    };

    const exchanged = async (code: Promise<string | undefined>): Promise<Page> => {
      try {
        const name = await code;
        const who = name ? ` as <strong>${escapeHtml(name)}</strong>` : '';
        const body = `<h1>Connected to LinkedIn${who}</h1><p>You can close this tab and return to Claude.</p>`;
        return { status: 200, title: 'Connected to LinkedIn', body, outcome: 'success', end: () => finish(undefined, name) };
      } catch (cause) {
        // A network failure's own message is just "fetch failed".
        const unreachable = describeNetworkFailure(cause);
        const error = unreachable ? explained(cause, unreachable) : cause instanceof Error ? cause : new Error(String(cause));
        return { status: 500, title: 'Sign-in failed', body: `<h1>LinkedIn sign-in failed</h1><p>${messageHtml(error.message)}</p>${TRY_AGAIN}`, end: () => finish(error) };
      }
    };

    const answer = async (params: URLSearchParams): Promise<Page> => {
      if (exchange) return exchanged(exchange);
      const error = params.get('error');
      if (error) {
        // LinkedIn HTML-escapes quotes in descriptions: Scope &quot;w_member_social_feed&quot; is not authorized.
        const description = decodeHtmlEntities(params.get('error_description') ?? error);
        const refused = refusedScope(error, description, this.options.app.scopes);
        const message = refused ? `${sentence(description)} ${refusedScopeHelp(refused)}` : description;
        const body = `<h1>LinkedIn sign-in was not completed</h1><p>${messageHtml(message)}</p>${refused ? '' : TRY_AGAIN}`;
        return { status: 400, title: 'Sign-in cancelled', body, end: () => finish(new Error(`LinkedIn sign-in was not completed: ${message}`)) };
      }
      const code = params.get('code');
      if (!code) return { status: 400, title: 'Missing code', body: `<h1>LinkedIn did not return an authorization code</h1>${TRY_AGAIN}` };
      exchange = exchangeAuthorizationCode(this.options.app, code, this.options.redirectUri).then((tokens) => this.options.onTokens(tokens));
      return exchanged(exchange);
    };
    const answerOwn = (params: URLSearchParams) => (finished || params.get('state') !== state ? undefined : answer(params));

    const onRequest = async (req: IncomingMessage, res: ServerResponse) => {
      // Not `new URL`: Node accepts request targets such as `//[` that don't parse, and a throw here would crash the server.
      const url = URL.parse(req.url ?? '/', redirect.href);
      if (!url || url.pathname !== redirect.pathname) return void res.writeHead(404, { Connection: 'close' }).end();
      const expired: Page = { status: 400, title: 'Sign-in link expired', body: '<h1>This sign-in link has expired</h1><p>Start the LinkedIn sign-in again from Claude.</p>' };
      const page = (await answerOwn(url.searchParams)) ?? expired;
      respond(res, page);
      page.end?.();
    };

    servers = await listen(redirect, (req, res) => void onRequest(req, res));

    const expire = () => {
      // The exchange has time limits of its own, and ends the sign-in: this would report one that works as failed.
      if (!exchange) finish(new Error('LinkedIn sign-in timed out. Start it again.'));
    };
    timer = setTimeout(expire, timeoutMs);
    timer.unref();
    flow = {
      authorizationUrl: buildAuthorizationUrl(this.options.app, this.options.redirectUri, state),
      completion,
      expiresAt: Date.now() + timeoutMs,
      expire,
      answer: answerOwn,
    };
    this.active = flow;
    this.lastError = undefined;
    return flow;
  }
}
