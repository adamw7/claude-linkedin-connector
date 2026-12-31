// Runs the connector against the tests' fake LinkedIn, doing what the demo video shows, and writes what it really said
// to recording.json. Needs Node.js 24, `npm ci` and, for the sign-in through a terminal, `script` (util-linux).
//
// Usage: node docs/demo/record.mjs
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { FakeLinkedIn, overHttp } from '../../test/helpers/fake-linkedin.ts';
import { zipArchive } from '../../test/helpers/zip.ts';

const HERE = import.meta.dirname;
const ROOT = join(HERE, '..', '..');
const work = mkdtempSync(join(tmpdir(), 'demo-'));
const home = join(work, 'home');
const downloads = join(home, 'Downloads');
mkdirSync(downloads, { recursive: true });
for (const file of ['launch.png', 'handbook.pdf', 'cover.png']) copyFileSync(join(HERE, 'assets', file), join(downloads, file));

/** Made-up connections: the four the video asks about, among others. */
function connectionsCsv() {
  const known = [
    ['Maya', 'Okafor', 'Orbital Labs', 'Head of Engineering', '18 Dec 2026'],
    ['Łukasz', 'Kowalski', 'Orbital Labs', 'Product Manager', '02 May 2026'],
    ['Priya', 'Raman', 'Orbital Labs', 'Data Scientist', '21 Aug 2025'],
    ['Tom', 'Lindqvist', 'Orbital Labs', 'Recruiter', '30 Mar 2025'],
  ];
  const others = Array.from({ length: 408 }, (_, index) => [
    ['Ana', 'Ben', 'Chloé', 'Daniel', 'Elif', 'Femi'][index % 6],
    ['Novak', 'Silva', 'Berg', 'Haddad', 'Moreau'][index % 5],
    ['Northwind Traders', 'Contoso', 'Fabrikam', 'Acme'][index % 4],
    ['Engineer', 'Designer', 'Founder'][index % 3],
    `${String((index % 28) + 1).padStart(2, '0')} Jun ${2025 - (index % 9)}`,
  ]);
  const row = ([first, last, company, position, date], index) => `${first},${last},https://www.linkedin.com/in/member-${index},,${company},${position},${date}`;
  return ['First Name,Last Name,URL,Email Address,Company,Position,Connected On', ...[...known, ...others].map(row)].join('\n');
}
writeFileSync(join(downloads, 'Complete_LinkedInDataExport_12-20-2026.zip'), zipArchive({ 'Connections.csv': connectionsCsv() }));

const linkedin = new FakeLinkedIn();
linkedin.app.id = '86abcdefgh1234';
/** What LinkedIn counted for the post, made up too. */
const COUNTS = { IMPRESSION: 2184, MEMBERS_REACHED: 1367, REACTION: 86, COMMENT: 14, RESHARE: 9 };
linkedin.on('GET /rest/memberCreatorPostAnalytics', ({ url }) => {
  const metricType = url.searchParams.get('queryType');
  return Response.json({ elements: [{ count: COUNTS[metricType], metricType }], paging: { count: 10, start: 0, links: [] } });
});
const server = createServer(overHttp(linkedin));
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

function run(command, args, options) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed:\n${result.stdout}${result.stderr}`);
  return result.stdout;
}

/** `setup` of the packed and installed npm package, in a terminal, with a stand-in for `claude`; returns what it printed. */
async function recordSetup(env) {
  const [{ filename }] = JSON.parse(run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', work], { cwd: ROOT }));
  run('npm', ['install', '--global', '--no-audit', '--no-fund', '--prefix', join(work, 'prefix'), join(work, filename)], { cwd: work });
  const claude = join(work, 'claude');
  writeFileSync(claude, '#!/bin/sh\n[ "$1 $2" != "mcp get" ]\n');
  chmodSync(claude, 0o755);
  const bin = join(work, 'prefix', 'bin', 'claude-linkedin-connector');
  const terminal = spawn('script', ['-qefc', `${bin} setup`, '/dev/null'], { cwd: work, env: { ...env, PATH: `${work}:${env.PATH}` } });
  let printed = '';
  let page;
  const steps = [
    [/LinkedIn Client ID: $/, () => terminal.stdin.write(`${linkedin.app.id}\r`)],
    [/as you paste it\): $/, () => terminal.stdin.write(`${linkedin.app.secret}\r`)],
    [/(http\S+\/oauth\/v2\/authorization\S+)\s/, (link) => fetch(link).then(async (answer) => (page = await answer.text()))],
  ];
  terminal.stdout.on('data', (chunk) => {
    // Without the codes that move the cursor.
    printed += String(chunk).replace(/\x1b\[[\d;]*[A-Za-z]/g, '');
    const match = steps[0]?.[0].exec(printed);
    if (match) steps.shift()[1](match[1]);
  });
  const timer = setTimeout(() => terminal.kill(), 20_000);
  const [code] = await once(terminal, 'close');
  clearTimeout(timer);
  if (code !== 0 || !page) throw new Error(`setup ended with ${code}:\n${printed}`);
  return { printed: printed.replaceAll('\r\n', '\n').replaceAll(home, '~'), signedInPage: page };
}

/** Signs in again, as turning on a feature that needs another scope takes. */
async function signIn(env) {
  const login = spawn(process.execPath, [join(ROOT, 'dist', 'index.js'), 'login', '--no-browser'], { cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let printed = '';
  let opened = false;
  const read = (chunk) => {
    printed += chunk;
    const link = /(http\S+\/oauth\/v2\/authorization\S+)\s/.exec(printed)?.[1];
    if (!link || opened) return;
    opened = true;
    fetch(link).then((answer) => answer.text(), (error) => (printed += error));
  };
  login.stdout.on('data', read);
  login.stderr.on('data', read);
  const timer = setTimeout(() => login.kill(), 20_000);
  const [code] = await once(login, 'close');
  clearTimeout(timer);
  if (code !== 0) throw new Error(`login ended with ${code}:\n${printed}`);
}

const env = {
  PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
  HOME: home,
  XDG_CONFIG_HOME: join(home, '.config'),
  LINKEDIN_API_BASE_URL: base,
  LINKEDIN_OAUTH_BASE_URL: base,
};

try {
  const setup = await recordSetup(env);

  const settings = { ...env, LINKEDIN_CLIENT_ID: linkedin.app.id, LINKEDIN_CLIENT_SECRET: linkedin.app.secret };
  let question;
  let yes;
  const connect = async (env) => {
    const client = new Client({ name: 'demo', version: '1.0.0' }, { capabilities: { elicitation: { form: {} } } });
    client.setRequestHandler('elicitation/create', ({ params }) => {
      question = params.message;
      yes = params.requestedSchema.properties.approve.title;
      return { action: 'accept', content: { approve: true } };
    });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, 'dist', 'index.js')], env, cwd: home }));
    return client;
  };
  let client = await connect(settings);
  /** A tool call as the video shows it: the arguments, what the connector asked the user first, with what to turn on for a yes, and its answer. */
  const call = async (tool, args) => {
    question = yes = undefined;
    const result = await client.callTool({ name: tool, arguments: args });
    if (result.isError) throw new Error(`${tool} failed: ${JSON.stringify(result.content)}`);
    return JSON.parse(JSON.stringify({ tool, args, question, yes, result: result.structuredContent }).replaceAll(home, '~'));
  };

  const text =
    'Analytical Engine 2.0 is here.\n\nIt works through your punched cards three times faster, and it can now repeat them: loops!\n\nSee it running on Tuesday at 10:00 in London.\n\n#engineering #launch';
  const post = { text, images: [{ source: 'launch.png', altText: 'Analytical Engine 2.0 launch card' }] };
  const calls = {
    connections: await call('linkedin_read_connections', { company: 'Orbital Labs' }),
    preview: await call('linkedin_preview_post', post),
    create: await call('linkedin_create_post', post),
  };
  calls.list = await call('linkedin_list_posts', { query: 'Analytical Engine 2.0' });
  calls.edit = await call('linkedin_edit_post', { post: calls.list.result.posts[0].postUrn, text: text.replace('Tuesday', 'Wednesday') });
  calls.document = await call('linkedin_create_post', {
    text: 'Our operator handbook, as a carousel.',
    document: { source: 'handbook.pdf', title: 'Operator handbook' },
  });
  calls.poll = await call('linkedin_create_post', {
    text: 'Settling this once and for all.',
    poll: { question: 'Tabs or spaces?', options: ['Tabs', 'Spaces', 'Whatever the linter says'], days: 3 },
  });
  calls.link = await call('linkedin_create_post', {
    text: 'How we taught the Engine to loop.',
    article: { url: 'https://example.com/blog/loops', title: 'Teaching the Engine to loop', description: 'A year of punched cards.', thumbnail: 'cover.png' },
  });
  await client.close();

  const withStatistics = { ...settings, LINKEDIN_STATISTICS: 'true' };
  linkedin.grantedScope += ',r_member_postAnalytics';
  await signIn(withStatistics);
  client = await connect(withStatistics);
  calls.statistics = await call('linkedin_get_post_statistics', { post: calls.create.result.postUrn });
  await client.close();

  writeFileSync(join(HERE, 'recording.json'), `${JSON.stringify({ ...setup, calls }, null, 2)}\n`);
  console.log(`Wrote recording.json: ${Object.keys(calls).length} tool calls, ${linkedin.requests.length} requests to the fake LinkedIn.`);
} finally {
  server.closeAllConnections();
  server.close();
  rmSync(work, { recursive: true, force: true });
}
