import type { McpServer, ToolAnnotations } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { PostHistory } from '../auth/post-history.js';
import type { LinkedInSession } from '../auth/types.js';
import { UserInputError } from '../errors.js';
import { ConvertedImages } from '../linkedin/converted-images.js';
import { MAX_EXPORT_BYTES } from '../linkedin/data-export.js';
import { Downloads } from '../linkedin/downloads.js';
import { KeptMedia } from '../linkedin/kept-media.js';
import type { MediaKind } from '../linkedin/formats.js';
import { type LoadedMedia, loadMedia, readSource } from '../linkedin/media.js';
import { COMMENTS, type Feature, LIST_PAGES, PAGE_ENGAGEMENT, PAGES, PROFILE_STATISTICS, READ_PAGE_COMMENTS, READ_PAGES, STATISTICS } from '../linkedin/scopes.js';
import { createActors } from './actors.js';
import type { Call } from './call.js';
import { strictWithOrganization } from './inputs.js';
import { type ConnectorOptions, localFolderPaths, localFolders, settingName as nameSetting } from './options.js';
import { createToolRunner } from './run-tool.js';
import { createSessions } from './sessions.js';
import { StatisticsCache } from './statistics-cache.js';
import { isReceipt } from './upload-page.js';
import { createUploads } from './uploads.js';
import { type Wording, wordingFor } from './wording/index.js';

export type { Call } from './call.js';

/**
 * For a tool that changes nothing on LinkedIn, but opens links Claude gives it. Not marked read-only, as apps may run those without
 * asking: a page that talks Claude into it could then have what is in the conversation sent to its owner, in the address of a link.
 */
export const OPENS_LINKS = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const satisfies ToolAnnotations;

/** What the files of a post may take of the memory of the user's computer: those of the largest video there can be, and of the images of another. */
const MAX_KEPT_BYTES = 250 * 1024 * 1024;

/** What the tools share: registering them on `server`, connecting to LinkedIn, acting as the member or a Page, and uploads. */
export function createToolkit(server: McpServer, options: ConnectorOptions) {
  const { mode, auth, history, drafts, uploadPage, askApproval = true, now = Date.now } = options;
  const scopes = new Set(options.scopes);
  const organizations = scopes.has(PAGES.scope);
  const pageEngagement = scopes.has(PAGE_ENGAGEMENT.scope);
  const listsPages = scopes.has(LIST_PAGES.scope);
  const localFileDirs = localFolderPaths(options);
  const folders = localFolders(options);
  const mediaSources =
    localFileDirs !== undefined
      ? `a local file in ${folders} (its absolute path, or just its name), an http(s) URL or a base64 data: URI`
      : `an http(s) URL${uploadPage ? ', a code from the page linkedin_get_upload_link leads to' : ''} or a base64 data: URI (data: URIs up to about 20 MB; use a URL for larger files)`;
  /** Where a data export may come from. Not a link on the user's computer, where they have the file: reading one can then do without their permission. */
  const exportSources =
    localFileDirs !== undefined
      ? `a local file in ${folders} (its absolute path, or just its name) or a base64 data: URI`
      : 'an http(s) URL or a base64 data: URI (data: URIs up to about 20 MB; use a URL for larger files)';
  const settingName = (feature: Feature) => nameSetting(mode, feature);
  const sessions = createSessions(options);
  const actors = createActors(options);
  /** What to ask the user in: the language they use LinkedIn in, unless the settings name another. Known only once {@link createActors} has told who acts. */
  const wordsFor = ({ language }: LinkedInSession): Wording => wordingFor(options.language ?? language);

  /** Keeps the history up to date. What was published must never be reported as failed because it couldn't be remembered. */
  const remember = async <T>(update: (history: PostHistory) => Promise<T>): Promise<T | undefined> => {
    try {
      return history && (await update(history));
    } catch {
      return undefined;
    }
  };

  // Nothing frees their memory on the user's computer, so they need no copies there.
  const keptMedia = options.keptMedia ?? new KeptMedia(MAX_KEPT_BYTES, false);
  const sources = {
    localFileDirs,
    allowPrivateNetwork: options.allowPrivateNetwork,
    convertedImages: new ConvertedImages(keptMedia),
  };
  /** A file the user uploaded on the connector's page, by the receipt they got there. */
  const uploadedFile = (receipt: string, kind: MediaKind): LoadedMedia => {
    const file = uploadPage?.open(receipt.trim());
    if (!file) {
      throw new UserInputError(
        `"${receipt.trim()}" is not a code the connector's upload page gave this account, or not all of one. Have the user copy it again there${uploadPage ? ', or get them a new link with linkedin_get_upload_link' : ''}.`,
      );
    }
    const { urn, owner, size, mimeType, filename } = file;
    const is = urn.split(':')[2]!;
    if (is !== kind) throw new UserInputError(`That is the code of ${is === 'image' ? 'an' : 'a'} ${is}${filename === undefined ? '' : ` ("${filename}")`}, not of ${kind === 'image' ? 'an image' : kind === 'captions' ? 'captions, for which a link is needed' : `a ${kind}`}.`);
    return { data: Buffer.alloc(0), mimeType, filename, place: "the connector's upload page", uploaded: { urn, owner, size } };
  };
  const load = async (source: string, kind: MediaKind, { signal, download }: Pick<Call, 'signal' | 'download'>): Promise<LoadedMedia> =>
    isReceipt(source) ? uploadedFile(source, kind) : loadMedia(source, kind, { ...sources, signal, fetch: download });
  /** The content of one of LinkedIn's data exports, or of a file from one. */
  const loadExport = async (source: string, signal: AbortSignal, maxBytes = MAX_EXPORT_BYTES): Promise<Buffer> => {
    if (localFileDirs !== undefined && /^\s*https?:/i.test(source)) {
      throw new UserInputError(`This doesn't open links. Have the user save the file in one of the folders local files may come from (${folders}), and pass its name or path.`);
    }
    return (await readSource(source, maxBytes, 'file', { ...sources, signal })).data;
  };

  const organizationField = z.string().optional().describe(
    'Act as this LinkedIn Page instead of as the member: its organization ID, or the address of its admin view, linkedin.com/company/<ID>/admin/. ' +
      `The user must be its super admin or content admin.${listsPages ? ' linkedin_list_pages finds it by name.' : ''}`,
  );
  // Strict, nested objects too, because these tools publish: an argument dropped silently (a mistyped key, or
  // `organization` without Pages) would publish something other than what the user approved, or as someone else.
  const pagesOff = `Acting as a Page needs ${settingName(PAGES)} turned on for this connector (Community Management API). Leave out "organization" to act as yourself.`;
  /** `brief` leaves out what `organization` is for, in a tool that refers to another for that. */
  const withOrganization = <T extends z.ZodRawShape>(shape: T, { brief = false } = {}) =>
    strictWithOrganization(shape, brief ? z.string().optional() : organizationField, organizations ? undefined : pagesOff);
  const pageEngagementOff =
    `Commenting and reacting as a Page needs the scope ${PAGE_ENGAGEMENT.scope}, which LINKEDIN_SCOPES lacks: turning on ${settingName(PAGES)} adds it` +
    `${mode === 'local' ? ' (if setup added the connector, run it again with --yes --pages)' : ''}. Leave out "organization" to act as yourself.`;
  /** Like {@link withOrganization}, for a tool that comments or reacts. */
  const withEngagingOrganization = <T extends z.ZodRawShape>(shape: T) =>
    strictWithOrganization(shape, organizationField, pageEngagement ? undefined : organizations ? pageEngagementOff : pagesOff);

  return {
    mode,
    /** What the connector is configured with. */
    scopes: options.scopes,
    auth,
    history,
    drafts,
    uploadPage,
    /** Whether linkedin_find_company is there, for tags. */
    findsCompanies: history !== undefined || listsPages,
    askApproval,
    organizations,
    memberEngagement: scopes.has(COMMENTS.scope),
    pageEngagement,
    statistics: scopes.has(STATISTICS.scope),
    profileStatistics: scopes.has(PROFILE_STATISTICS.scope),
    listsPages,
    readsPages: scopes.has(READ_PAGES.scope),
    readsPageComments: scopes.has(READ_PAGE_COMMENTS.scope),
    now,
    localFileDirs,
    mediaSources,
    exportSources,
    settingName,
    updateNotice: options.updateNotice,
    statisticsCache: options.statisticsCache ?? new StatisticsCache(now),
    wordsFor,
    signIn: sessions.signIn,
    tool: createToolRunner(server, options, sessions, new Downloads(keptMedia, options.account)),
    ...actors,
    sources,
    load,
    loadExport,
    ...createUploads(options),
    withOrganization,
    withEngagingOrganization,
    remember,
  };
}

export type Toolkit = ReturnType<typeof createToolkit>;
