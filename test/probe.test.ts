import https from 'node:https';
import { describe, expect, it, onTestFinished } from 'vitest';
import { probe } from '../src/net/probe.js';
import { USER_AGENT } from '../src/version.js';
import { serve } from './helpers/http.js';

describe('probe', () => {
  it('says how an address answers, whatever the status, and sends what it is given', async () => {
    const { url } = await serve(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const { 'user-agent': agent, 'x-extra': extra, 'content-length': length } = req.headers;
      res.writeHead(418, { 'X-Teapot': 'yes' }).end(JSON.stringify([req.method, agent, extra, length, Buffer.concat(chunks).toString()]));
    });
    const got = await probe(new URL(url), { headers: { 'X-Extra': '1' } });
    expect([got.status, got.headers['x-teapot'], JSON.parse(got.body)]).toEqual([418, 'yes', ['GET', USER_AGENT, '1', null, '']]);
    expect(JSON.parse((await probe(new URL(url), { method: 'POST', body: Buffer.from('żółw') })).body)).toEqual(['POST', USER_AGENT, null, '7', 'żółw']);
  });

  it('asks for plain text, on a connection the server is not to close before it has read all', async () => {
    const { url } = await serve((req, res) => void res.end(JSON.stringify([req.headers['accept-encoding'], req.headers.connection])));
    expect(JSON.parse((await probe(new URL(url))).body)).toEqual(['identity', 'keep-alive']);
  });

  it('goes through the proxy that Node.js uses, if there is one', async () => {
    const asked: string[] = [];
    const proxy = await serve((req, res) => void (asked.push(req.url!), res.end('through the proxy')));
    https.globalAgent.options.proxyEnv = { HTTP_PROXY: proxy.url };
    onTestFinished(() => void (https.globalAgent.options.proxyEnv = undefined));
    expect((await probe(new URL('http://linkedin-mcp.test/healthz'))).body).toBe('through the proxy');
    expect(asked).toEqual(['http://linkedin-mcp.test/healthz']);
  });

  it('gets the answer of a server that does not wait for the whole request', async () => {
    const { url } = await serve((_req, res) => void res.writeHead(401).end('no'));
    for (let time = 0; time < 5; time++) expect(await probe(new URL(url), { method: 'POST', body: Buffer.alloc(4 * 1024 * 1024) })).toMatchObject({ status: 401, body: 'no' });
  });

  it('makes a connection of its own for each request, so that they can reach different replicas', async () => {
    const ports = new Set<number | undefined>();
    const { url } = await serve((req, res) => {
      ports.add(req.socket.remotePort);
      res.end();
    });
    for (let time = 0; time < 3; time++) await probe(new URL(url));
    expect(ports.size).toBe(3);
  });

  it('reads no more than it needs, and fails when the connection does', async () => {
    const endless = await serve((_req, res) => {
      const more = () => {
        while (res.write(Buffer.alloc(64 * 1024, 'x')));
        res.once('drain', more);
      };
      more();
    });
    const { body } = await probe(new URL(endless.url));
    expect(body.length).toBeGreaterThan(256 * 1024);
    expect(body.length).toBeLessThan(2 * 1024 * 1024);
    const broken = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Length': 100 }).write('half');
      setTimeout(() => res.destroy(), 20);
    });
    await expect(probe(new URL(broken.url))).rejects.toThrow('aborted');
    const gone = await serve((req) => void req.socket.destroy());
    await expect(probe(new URL(gone.url))).rejects.toThrow('socket hang up');
  });
});
