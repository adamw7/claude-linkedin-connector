import { describe, expect, it } from 'vitest';
import { Downloads } from '../src/linkedin/downloads.js';
import { KeptMedia } from '../src/linkedin/kept-media.js';
import { serve } from './helpers/http.js';

describe('KeptMedia', () => {
  it('hands out the same file each time where nobody frees its memory, and else a copy each time', () => {
    const item = { data: Buffer.from('a'), name: 'a' };
    const [shared, copied] = [new KeptMedia(10, false), new KeptMedia(10)];
    shared.keep('a', item);
    expect(shared.get('a')).toBe(item);
    copied.keep('a', item);
    item.data.fill('x');
    const first = copied.get<typeof item>('a')!;
    expect(first).toEqual({ data: Buffer.from('a'), name: 'a' });
    first.data.fill('y');
    expect(copied.get('a')).toEqual({ data: Buffer.from('a'), name: 'a' });
  });

  it('keeps the newest of two by the same name, and counts only that', () => {
    const kept = new KeptMedia(10);
    for (const letter of ['a', 'b', 'c']) kept.keep('file', { data: Buffer.from(letter.repeat(4)) });
    kept.keep('other', { data: Buffer.from('d'.repeat(6)) });
    expect([kept.get('file'), kept.get('other')].map((item) => item?.data.toString())).toEqual(['cccc', 'dddddd']);
    // One that is too large to keep takes the place of an earlier one all the same, which would be out of date.
    kept.keep('file', { data: Buffer.alloc(11) });
    expect(kept.get('file')).toBeUndefined();
    kept.forget('file');
    expect(kept.get('other')?.data.toString()).toBe('dddddd');
  });
});

describe('Downloads', () => {
  const LIMIT = { maxBytes: 100, allowPrivateNetwork: true };
  /** A site that numbers its answers, and downloads of it. */
  async function numbered(account?: string, kept = new KeptMedia(1000)) {
    let count = 0;
    const { url } = await serve((_req, res) => void res.setHeader('Content-Disposition', 'attachment; filename="a.txt"').end(`${++count}`));
    const downloads = new Downloads(kept, account);
    return { url, kept, downloads, get: async (reuse: boolean, options = LIMIT) => (await downloads.forCall(reuse).fetch(`${url}/a`, options)).data.toString() };
  }

  it('reuses what an earlier call downloaded, and all that is known about it', async () => {
    const { url, downloads, get } = await numbered();
    const first = await downloads.forCall(true).fetch(`${url}/a`, LIMIT);
    expect(first).toMatchObject({ data: Buffer.from('1'), contentDisposition: 'attachment; filename="a.txt"', url: `${url}/a` });
    expect(await downloads.forCall(true).fetch(`${url}/a`, LIMIT)).toEqual(first);
    expect((await downloads.forCall(true).fetch(`${url}/b`, LIMIT)).data.toString()).toBe('2');
    // For another use, it may be too large or have been cut off.
    expect(await get(true, { ...LIMIT, maxBytes: 101 })).toBe('3');
  });

  it('downloads anew for a preview, which the calls after it then reuse', async () => {
    const { get } = await numbered();
    expect([await get(false), await get(true), await get(false), await get(true), await get(true)]).toEqual(['1', '1', '2', '2', '2']);
  });

  it('forgets the files a call used, and no others', async () => {
    const { url, downloads, get } = await numbered();
    const [posting, other] = [downloads.forCall(true), downloads.forCall(true)];
    for (const name of ['a', 'b']) await posting.fetch(`${url}/${name}`, LIMIT);
    await other.fetch(`${url}/c`, LIMIT);
    posting.forget();
    expect(await get(true)).toBe('4');
    expect((await downloads.forCall(true).fetch(`${url}/c`, LIMIT)).data.toString()).toBe('3');
  });

  it('gives nobody what was downloaded for another account', async () => {
    const { url, kept, get } = await numbered('ada');
    expect(await get(true)).toBe('1');
    const others = await new Downloads(kept, 'grace').forCall(true).fetch(`${url}/a`, LIMIT);
    expect(others.data.toString()).toBe('2');
    expect(await get(true)).toBe('1');
  });

  it('keeps no failure', async () => {
    const answers = [404, 200];
    const { url } = await serve((_req, res) => void res.writeHead(answers.shift()!).end('ok'));
    const downloads = new Downloads(new KeptMedia(100));
    await expect(downloads.forCall(true).fetch(url, LIMIT)).rejects.toThrow('HTTP 404');
    expect((await downloads.forCall(true).fetch(url, LIMIT)).data.toString()).toBe('ok');
  });
});
