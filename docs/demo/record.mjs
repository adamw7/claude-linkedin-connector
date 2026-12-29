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
import { API_BASE, FakeLinkedIn, OAUTH_BASE } from '../../test/helpers/fake-linkedin.ts';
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

// The fake LinkedIn over HTTP, for the connector running as a process of its own. The member approves sign-ins at once.
const linkedin = new FakeLinkedIn();
const server = createServer(async (req, res) => {
  const url = new URL(req.url, base);
  if (url.pathname === '/oauth/v2/authorization') {
    const back = new URL(url.searchParams.get('redirect_uri'));
    back.searchParams.set('code', 'li-code');
    back.searchParams.set('state', url.searchParams.get('state'));
    return res.writeHead(302, { Location: back.href }).end();
  }
  const body = Buffer.concat(await Array.fromAsync(req));
  const text = url.pathname.startsWith('/upload') ? body : body.toString();
  const origin = url.pathname.startsWith('/upload/') ? 'https://upload.linkedin.test' : url.pathname.startsWith('/oauth/') ? OAUTH_BASE : API_BASE;
  const answer = await linkedin.fetch(`${origin}${url.pathname.replace(/^\/upload\//, '/')}${url.search}`, {
    method: req.method,
    headers: Object.entries(req.headers).filter(([, value]) => typeof value === 'string'),
    body: body.length > 0 ? text : undefined,
  });
  res.writeHead(answer.status, Object.fromEntries(answer.headers)).end((await answer.text()).replaceAll('https://upload.linkedin.test', `${base}/upload`));
});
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
    [/LinkedIn Client ID: $/, () => terminal.stdin.write('86abcdefgh1234\r')],
    [/as you paste it\): $/, () => terminal.stdin.write('test-secret\r')],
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

const env = {
  PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
  HOME: home,
  XDG_CONFIG_HOME: join(home, '.config'),
  LINKEDIN_API_BASE_URL: base,
  LINKEDIN_OAUTH_BASE_URL: base,
};

try {
  const setup = await recordSetup(env);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(ROOT, 'dist', 'index.js')],
    env: { ...env, LINKEDIN_CLIENT_ID: '86abcdefgh1234', LINKEDIN_CLIENT_SECRET: 'test-secret' },
    cwd: home,
  });
  const client = new Client({ name: 'demo', version: '1.0.0' }, { capabilities: { elicitation: { form: {} } } });
  let question;
  client.setRequestHandler('elicitation/create', ({ params }) => {
    question = params.message;
    return { action: 'accept', content: { approve: true } };
  });
  await client.connect(transport);
  /** A tool call as the video shows it: the arguments, what the connector asked the user first, and its answer. */
  const call = async (tool, args) => {
    question = undefined;
    const result = await client.callTool({ name: tool, arguments: args });
    if (result.isError) throw new Error(`${tool} failed: ${JSON.stringify(result.content)}`);
    return JSON.parse(JSON.stringify({ tool, args, question, result: result.structuredContent }).replaceAll(home, '~'));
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

  writeFileSync(join(HERE, 'recording.json'), `${JSON.stringify({ ...setup, calls }, null, 2)}\n`);
  console.log(`Wrote recording.json: ${Object.keys(calls).length} tool calls, ${linkedin.requests.length} requests to the fake LinkedIn.`);
} finally {
  server.closeAllConnections();
  server.close();
  rmSync(work, { recursive: true, force: true });
}
