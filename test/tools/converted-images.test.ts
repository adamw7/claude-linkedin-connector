import { beforeEach, describe, expect, it, vi } from 'vitest';
import { convertImage } from '../../src/linkedin/images.js';
import { call, harness } from '../helpers/connector.js';
import { dataUri } from '../helpers/http.js';
import { HEIC, SEE_THROUGH_WEBP, WEBP } from '../helpers/images.js';
import { signedInClient, startRemote } from '../helpers/remote.js';

vi.mock('../../src/linkedin/images.js', { spy: true });

const images = [HEIC, WEBP, SEE_THROUGH_WEBP].map((data, index) => ({ source: dataUri(index === 0 ? 'image/heic' : 'image/webp', data), altText: 'A rectangle' }));
const post = { text: 'Look', images };

/** What the converted images were uploaded as, the start of each. */
const uploads = (linkedin: { find: (method: string, path: string) => Array<{ body: unknown }> }) =>
  linkedin.find('PUT', '/').map(({ body }) => Buffer.from(body as Uint8Array).subarray(0, 4).toString('hex')).sort();
const JPEG = 'ffd8ffe0';
const PNG = '89504e47';

describe('images that are converted', () => {
  beforeEach(() => void vi.mocked(convertImage).mockClear());

  it('are not converted again to publish the post that was previewed', async () => {
    const h = await harness();
    expect((await call(h, 'linkedin_preview_post', post)).data).toMatchObject({ images: 3, warnings: [] });
    expect(convertImage).toHaveBeenCalledTimes(3);
    // With the memory of the first post's images free again.
    for (let time = 0; time < 2; time++) {
      h.linkedin.requests.length = 0;
      expect((await call(h, 'linkedin_create_post', post)).isError).toBeFalsy();
      expect(uploads(h.linkedin)).toEqual([PNG, JPEG, JPEG]);
    }
    expect(convertImage).toHaveBeenCalledTimes(3);
    // Several at once, up to 50 megapixels.
    expect(vi.mocked(convertImage).mock.calls.map(([, format, maxPixels, options]) => [format, maxPixels, options!.alone])).toEqual([
      ['heic', 50_000_000, false],
      ['webp', 50_000_000, false],
      ['webp', 50_000_000, false],
    ]);
  });

  it('are not on a remote server either, which has a connector of its own for each call and converts one at a time', async () => {
    const remote = await startRemote();
    const client = await signedInClient(remote);
    expect((await client.callTool({ name: 'linkedin_preview_post', arguments: post })).structuredContent).toMatchObject({ images: 3 });
    expect((await client.callTool({ name: 'linkedin_create_post', arguments: post })).isError).toBeFalsy();
    expect(uploads(remote.linkedin)).toEqual([PNG, JPEG, JPEG]);
    expect(vi.mocked(convertImage).mock.calls.map(([, , maxPixels, options]) => [maxPixels, options!.alone])).toEqual(Array(3).fill([12_500_000, true]));
  });
});
