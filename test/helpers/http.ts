import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { onTestFinished } from 'vitest';

export interface TestServer {
  url: string;
  server: Server;
  close: () => Promise<void>;
}

/** Starts an HTTP server on a random loopback port. */
export async function startServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<TestServer> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    server,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Like {@link startServer}, for the test that calls it: the server is closed when that ends. */
export async function serve(handler: Parameters<typeof startServer>[0]): Promise<TestServer> {
  const server = await startServer(handler);
  onTestFinished(server.close);
  return server;
}

/** Where LinkedIn sends the browser back to from its sign-in page at `authorizationUrl`, with `params`. */
export function callbackUrl(authorizationUrl: string, params: Record<string, string>): string {
  const { searchParams } = new URL(authorizationUrl);
  const url = new URL(searchParams.get('redirect_uri')!.replace('localhost', '127.0.0.1'));
  url.search = new URLSearchParams({ state: searchParams.get('state')!, ...params }).toString();
  return url.href;
}

/** A loopback port that was free a moment ago (for code that needs a fixed port up front). */
export async function freePort(): Promise<number> {
  const { url, close } = await startServer(() => {});
  await close();
  return Number(new URL(url).port);
}

export const dataUri = (mimeType: string, data: Buffer): string => `data:${mimeType};base64,${data.toString('base64')}`;

/** 1x1 transparent PNG. */
export const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

export const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n');

/** Captions for a video, with one line. */
export const SRT = Buffer.from('1\n00:00:00,000 --> 00:00:02,500\nHello – and welcome\n');

/** The start of an MP4 file, padded to a recognizable 40 bytes. */
export const MP4 = Buffer.from('\0\0\0\x18ftypmp42\0\0\0\0mp42isom0123456789abcdef');
