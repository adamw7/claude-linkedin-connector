import { setTimeout as delay } from 'node:timers/promises';
import { UserInputError } from '../errors.js';
import type { AssetKind, LinkedInClient } from '../linkedin/client.js';
import { type LoadedMedia, megabytes, sizeOf } from '../linkedin/media.js';
import type { ConnectorOptions } from './options.js';
import { mapParallel } from './parallel.js';
import type { Report } from './progress.js';

/** `check` is for when LinkedIn can't process an upload, for which it gives no reason: its limits the connector doesn't check. */
const ASSETS = {
  images: { noun: 'image', check: 'Check that it opens, and that it has at most 36 megapixels, or save it again as a JPEG or PNG.' },
  documents: { noun: 'document', check: "Check that it opens, isn't protected by a password and has at most 300 pages, or export it again as PDF." },
  videos: { noun: 'video', check: 'Check that it plays and lasts between 3 seconds and 30 minutes, or export it again as MP4.' },
} as const;

/** The longest wait for LinkedIn to process one image, so a slow one leaves time for the rest. */
const IMAGE_WAIT_MS = 15_000;

/** How many parts of a video are uploaded at once. */
const PARALLEL_VIDEO_PARTS = 4;

/** Uploading what is attached to a post. */
export function createUploads({ sleep = delay, now = Date.now }: Pick<ConnectorOptions, 'sleep' | 'now'>) {
  /** Uploads an image or document, then waits a while (until `deadline` at the latest) for LinkedIn to process it. */
  const upload = async (client: LinkedInClient, kind: AssetKind, owner: string, media: LoadedMedia, deadline: number): Promise<string> => {
    const send = async () => {
      const { uploadUrl, urn } = await client.initializeUpload(kind, owner);
      await client.upload(uploadUrl, media.data);
      return urn;
    };
    const urn = media.uploaded?.urn ?? (await send());
    await processed(client, kind, urn, kind === 'images' ? Math.min(deadline, now() + IMAGE_WAIT_MS) : deadline);
    return urn;
  };

  /**
   * Uploads a video part by part, and what goes with it, then waits like {@link upload}. `ready` is false when LinkedIn was
   * still processing it.
   */
  const uploadVideo = async (
    client: LinkedInClient,
    owner: string,
    { media, captions, thumbnail }: { media: LoadedMedia; captions?: LoadedMedia; thumbnail?: LoadedMedia },
    deadline: number,
    report: Report,
  ): Promise<{ urn: string; ready: boolean }> => {
    if (media.uploaded) {
      report('Waiting for LinkedIn to process the video');
      return { urn: media.uploaded.urn, ready: await processed(client, 'videos', media.uploaded.urn, deadline) };
    }
    let uploaded = 0;
    const uploading = () => report(`Uploading the video: ${megabytes(uploaded)} of ${megabytes(sizeOf(media))} MB`);
    uploading();
    const video = await client.initializeVideoUpload(owner, media.data.length, { captions: captions !== undefined, thumbnail: thumbnail !== undefined });
    const partIds = await mapParallel(video.parts, PARALLEL_VIDEO_PARTS, async ({ uploadUrl, firstByte, lastByte }) => {
      const partId = await client.uploadVideoPart(uploadUrl, media.data.subarray(firstByte, lastByte + 1));
      uploaded += lastByte + 1 - firstByte;
      uploading();
      return partId;
    });
    if (captions) await client.uploadVideoCaptions(video.captionsUrl!, captions.data);
    if (thumbnail) await client.uploadVideoThumbnail(video.thumbnailUrl!, thumbnail.data);
    report('Waiting for LinkedIn to process the video');
    await client.finalizeVideoUpload(video, partIds);
    return { urn: video.urn, ready: await processed(client, 'videos', video.urn, deadline) };
  };

  /** Waits until LinkedIn has processed an upload, or can't say; false when it was still at it at `until`. */
  const processed = async (client: LinkedInClient, kind: keyof typeof ASSETS, urn: string, until: number): Promise<boolean> => {
    for (let wait = 500; ; wait = Math.min(wait * 2, 4_000)) {
      // Status lookups are best effort; LinkedIn validates the asset when posting.
      const status = await client.getAssetStatus(kind, urn).catch(() => undefined);
      if (status === undefined || status === 'AVAILABLE') return true;
      if (status === 'PROCESSING_FAILED') {
        const { noun, check } = ASSETS[kind];
        throw new UserInputError(`LinkedIn could not process the uploaded ${noun}, so nothing was published. ${check}`);
      }
      if (now() + wait > until) return false;
      await sleep(wait);
    }
  };

  return { upload, uploadVideo };
}
