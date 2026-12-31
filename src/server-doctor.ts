import { randomUUID } from 'node:crypto';
import type { RemoteConfig } from './config.js';
import { credentialsAccepted, type Finding, fine, note, problem } from './doctor.js';
import { ConfigError } from './errors.js';
import { parseJson } from './json.js';
import { isBlockedAddress } from './net/safe-fetch.js';
import { isLoopbackHostname } from './net/loopback.js';
import { probe, type ProbeAnswer } from './net/probe.js';
import { isTlsVersionRefused } from './net/tls.js';
import { Sealer } from './remote/crypto.js';
import { REPORT_HEADER, REPORT_PATH, reportTicket, type SelfReport } from './remote/self-report.js';
import { HOMEPAGE, VERSION } from './version.js';

/** Where to read on. */
export const SERVER_GUIDE = `${HOMEPAGE}/blob/main/docs/deployment.md`;

/** Stands for a client that says it is somewhere else: an address for documentation (RFC 5737), at which nobody is. */
const CLAIMED = '192.0.2.1';
/** How often the server is asked about itself: with several replicas, most likely not the same one each time. */
const REPORTS = 6;
/** More than the 1 MB that nginx, for one, takes unless it is told to take more. */
const LARGE_BODY_BYTES = 2 * 1024 * 1024;

export interface Server {
  /** Reads the server's settings, and fails for those it wouldn't start with; `warn` is told of what it would only warn of. */
  loadConfig: (warn: (message: string) => void) => RemoteConfig;
  fetch?: typeof globalThis.fetch;
}

function membersAllowed({ allowedMembers, publicUrl }: RemoteConfig): Finding | undefined {
  if (!allowedMembers.includes('*')) return fine(`Members: ${allowedMembers.length} may connect (LINKEDIN_ALLOWED_MEMBERS).`);
  if (isLoopbackHostname(publicUrl.hostname)) return undefined;
  return note('Members: LINKEDIN_ALLOWED_MEMBERS is *, so whoever finds the address can connect, and use up what LinkedIn allows your app in a day. List who may instead.');
}

/** What may be the matter only here, when nothing at all could be reached. */
const FROM_HERE = "Some networks don't let a server reach its own public address: if Claude can connect, run this with the same settings on another computer.";

/** Why there was no answer from the server's own address. */
function unreachable(error: NodeJS.ErrnoException, { hostname, protocol, port }: URL): string {
  const { code = '', name, message } = error;
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return `there is no DNS entry for ${hostname}, or it can't be looked up from here. Point the domain at your server. ${FROM_HERE}`;
  if (code === 'ECONNREFUSED') return `nothing accepts connections there. Check that the proxy with your certificate runs, and that port ${port || (protocol === 'https:' ? 443 : 80)} is open. ${FROM_HERE}`;
  if (name === 'AbortError' || name === 'TimeoutError' || code === 'ETIMEDOUT') return `it does not answer. Check the firewall, and that the domain points at your server. ${FROM_HERE}`;
  if (isTlsVersionRefused(error)) return 'it offers only TLS versions older than 1.3. Turn on TLS 1.3 in your proxy.';
  if (/CERT|SELF_SIGNED|ISSUER|LEAF_SIGNATURE/.test(code)) return `its certificate isn't accepted (${message.split(';')[0]}). Claude won't connect either: get one from a public authority for ${hostname}.`;
  return `${message}.`;
}

/** Whether the connector answers at PUBLIC_URL. */
async function answersThere({ publicUrl }: RemoteConfig): Promise<Finding> {
  let answer: ProbeAnswer;
  try {
    answer = await probe(new URL('/healthz', publicUrl));
  } catch (error) {
    return problem(`Address: ${publicUrl.origin} can't be reached: ${unreachable(error as Error, publicUrl)}`);
  }
  const { status, body } = answer;
  if ((parseJson(body) as { status?: unknown } | undefined)?.status === 'ok') return fine(`Address: the connector answers at ${publicUrl.origin}.`);
  if (status >= 502 && status <= 504) {
    return problem(`Address: a proxy answers at ${publicUrl.origin}, but can't reach the connector (HTTP ${status}). Check that it runs, and that the proxy passes requests on to its PORT; from another container or computer, that takes HOST=0.0.0.0.`);
  }
  return problem(`Address: something other than the connector answers at ${publicUrl.origin} (HTTP ${status} for /healthz). Check where the domain leads, and that your proxy passes on all paths.`);
}

/** Whether the server also takes connections with a TLS version older than the connector uses itself, which neither Claude nor a browser of today needs. */
async function takesOldTls({ publicUrl }: RemoteConfig): Promise<Finding | undefined> {
  if (publicUrl.protocol !== 'https:') return undefined;
  try {
    await probe(new URL('/healthz', publicUrl), { oldTls: true });
  } catch (error) {
    // Anything else says nothing about the version.
    return isTlsVersionRefused(error as Error) ? fine('TLS: the server takes TLS 1.3, and refuses 1.2.') : undefined;
  }
  return note('TLS: the server takes TLS 1.3, but 1.2 as well. If you can set that in your proxy, have it take 1.3 only (in nginx: ssl_protocols TLSv1.3).');
}

/** Whether the server goes by the address it is asked at. */
async function knowsItsAddress({ publicUrl, allowedHosts, host }: RemoteConfig): Promise<Finding | undefined> {
  const { status, body } = await probe(new URL('/.well-known/oauth-protected-resource', publicUrl));
  if (status === 403) {
    const configured = !allowedHosts || allowedHosts.includes(publicUrl.hostname);
    return problem(
      `Host names: the server refuses requests for ${publicUrl.hostname}. ` +
        (configured ? 'Your proxy sends another name as the Host header: have it pass on the original one. The log has it, as host_refused.' : `Add it to ALLOWED_HOSTS, which is ${allowedHosts!.join(', ')}.`),
    );
  }
  const resource = (parseJson(body) as { resource?: unknown } | undefined)?.resource;
  const expected = new URL('/mcp', publicUrl).href;
  if (typeof resource !== 'string') return problem(`Sign-in: Claude can't find out how to sign in (HTTP ${status} for /.well-known/oauth-protected-resource). Have your proxy pass on all paths, that one included.`);
  if (resource !== expected) return problem(`Sign-in: the server that answers was started with another PUBLIC_URL than these settings have: it takes itself for ${resource}, not ${expected}. Restart it with these.`);
  if (allowedHosts || isLoopbackHostname(host)) return fine(`Host names: the server takes requests for ${publicUrl.hostname}, and refuses those for others.`);
  return note(`Host names: the server takes requests for any. Set ALLOWED_HOSTS=${publicUrl.hostname} to have it refuse those for others.`);
}

/** Whether proxies let through what people post: images and documents in a request, and files on the upload page. */
async function takesFiles({ publicUrl }: RemoteConfig): Promise<Finding | undefined> {
  const answer = await probe(new URL('/mcp', publicUrl), { method: 'POST', body: Buffer.alloc(LARGE_BODY_BYTES) }).catch(() => undefined);
  if (answer?.status === 413) {
    return problem(`Files: your proxy refuses requests of ${LARGE_BODY_BYTES / 1024 / 1024} MB, and so most photos. Have it take up to 100 MB (in nginx: client_max_body_size 100m).`);
  }
  // The connector refuses it too, but only for want of a sign-in. Anything else says nothing about its size.
  return answer?.status === 401 ? fine('Files: requests with a photo in them get through.') : undefined;
}

const withoutPrefix = (address: string): string => address.replace(/^::ffff:/i, '');

/** Whether the server tells clients apart, by which its limits go: each proxy adds whom it got the request from to X-Forwarded-For. */
function clientsTold({ ip, peer, forwarded = '' }: SelfReport, { publicUrl, trustProxy }: RemoteConfig): Finding | undefined {
  if (isLoopbackHostname(publicUrl.hostname)) return undefined;
  const seen = withoutPrefix(ip);
  const entries = forwarded.split(',').map((entry) => withoutPrefix(entry.trim())).filter(Boolean);
  // Some proxies drop what a client claims.
  const added = entries[0] === CLAIMED ? entries.slice(1) : entries;
  const setting = `TRUST_PROXY=${trustProxy}`;
  if (seen === CLAIMED) {
    if (typeof trustProxy === 'string' && isBlockedAddress(added[0] ?? withoutPrefix(peer))) {
      return note(`Clients: ${setting} covers this computer too, so whether the server knows where others are can't be told from here. Run this with the same settings on a computer outside your network.`);
    }
    const fix = added.length > 0 ? `Set TRUST_PROXY=${added.length}, the number of proxies there are.` : 'No proxy sets X-Forwarded-For: have yours do so or, if there is none, remove TRUST_PROXY.';
    return problem(`Clients: the server believes whatever address a client claims to be at (${setting}), so anyone can get around its limits. ${fix}`);
  }
  if (added.length > 0) {
    if (seen === added[0]) return fine(`Clients: the server sees where each is, with ${setting}; this computer is at ${seen}.`);
    return problem(`Clients: the server takes all of them for the proxy at ${seen} (${setting}), so they share one limit, and get "Too many requests" together. Set TRUST_PROXY=${added.length}.`);
  }
  if (isBlockedAddress(seen)) {
    return note(`Clients: the server takes this one to be at ${seen}. Unless that is this computer's own address, it is your proxy's, and all clients share one limit: have the proxy set X-Forwarded-For, and set TRUST_PROXY=1.`);
  }
  return fine(`Clients: the server sees where each is; this computer is at ${seen}.`);
}

/** What the server says about itself, which takes its secret. */
async function selfReports(config: RemoteConfig): Promise<Array<Finding | undefined>> {
  const sealer = new Sealer(config.secret);
  const ask = async (): Promise<SelfReport | number> => {
    // Nothing may answer with what it kept of an earlier request.
    const url = new URL(`${REPORT_PATH}?${randomUUID()}`, config.publicUrl);
    const { status, body } = await probe(url, { headers: { [REPORT_HEADER]: reportTicket(sealer), 'X-Forwarded-For': CLAIMED } });
    const report = parseJson(body) as SelfReport | undefined;
    return typeof report?.version === 'string' ? report : status;
  };
  const answers = await Promise.all(Array.from({ length: REPORTS }, ask));
  const reports = answers.filter((answer) => typeof answer !== 'number');
  if (answers.includes(429)) return [note('Secret: not checked, as this computer has reached RATE_LIMIT_OAUTH. Try again in a minute.')];
  const [report] = reports;
  if (!report) {
    return [problem(`Secret: the server that answers has another SERVER_SECRET than these settings, or is older than version ${VERSION}. Restart it with these settings and this version.`)];
  }
  const versions = [...new Set(reports.map(({ version }) => version))].sort();
  const others = versions.filter((version) => version !== VERSION);
  return [
    reports.length < answers.length
      ? problem('Secret: not all replicas of the server have this SERVER_SECRET, or this version, so connections fail now and then. Give all of them the same.')
      : fine('Secret: the server has this SERVER_SECRET.'),
    clientsTold(report, config),
    others.length > 0 ? note(`Version: the server runs ${versions.join(' and ')}; this is ${VERSION}.`) : undefined,
  ];
}

/** Looks at a remote server, given its settings, the way Claude reaches it: without signing in, or changing anything. */
export async function examineServer({ loadConfig, fetch }: Server): Promise<Finding[]> {
  const warnings: Finding[] = [];
  let config: RemoteConfig;
  try {
    config = loadConfig((message) => warnings.push(note(`Settings: ${message}`)));
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return [problem(`Settings: ${error.message}`)];
  }
  const address = await answersThere(config);
  /** One that gets no answer now, although the server gave one before. */
  const interrupted = (error: unknown) => problem(`Address: the connection to ${config.publicUrl.origin} broke: ${unreachable(error as Error, config.publicUrl)} Try again.`);
  const findings = await Promise.all([
    fine(`Settings: complete, for ${config.publicUrl.origin}.`),
    ...warnings,
    membersAllowed(config),
    credentialsAccepted({ config, fetch }),
    fine(`Redirect URL: your LinkedIn app has to list ${new URL('/oauth/callback', config.publicUrl).href}, exactly as written, on its Auth tab; only LinkedIn can tell whether it does.`),
    address,
    // Without an answer, there is nothing to be said about those.
    ...(address.result === 'fine' ? [takesOldTls(config), knowsItsAddress(config).catch(interrupted), takesFiles(config)] : []),
  ]);
  const reports = address.result === 'fine' ? await selfReports(config).catch((error: unknown) => [interrupted(error)]) : [];
  return [...findings, ...reports].filter((finding) => finding !== undefined);
}
