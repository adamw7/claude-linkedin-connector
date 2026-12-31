import { decodeHtmlEntities } from '../html.js';
import { FetchError, safeFetch } from '../net/safe-fetch.js';
import type { Download } from './downloads.js';
import { markedEncoding, straightApostrophes } from './text.js';

export interface LinkPreview {
  title?: string;
  description?: string;
  /** Absolute URL of the page's preview image. */
  imageUrl?: string;
}

const TITLE_KEYS = ['og:title', 'twitter:title'];
const DESCRIPTION_KEYS = ['og:description', 'twitter:description', 'description'];
const IMAGE_KEYS = ['og:image:secure_url', 'og:image:url', 'og:image', 'twitter:image', 'twitter:image:src'];

/**
 * The page's text in the encoding its Content-Type header or a <meta> tag names (Windows-1252, ISO-8859-2,
 * Shift_JIS and the like on older sites), or UTF-8 when it names none or one there is no decoder for. As in browsers, a
 * byte order mark counts for more: many servers name one encoding for all files, whatever an editor saved them in.
 */
function decodePage(data: Buffer, contentType: string | undefined): string {
  const known = markedEncoding(data) ?? /charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType ?? '')?.[1];
  const inTag = /<meta\b[^<>]*charset\s*=\s*["']?([\w.:-]+)/i.exec(data.subarray(0, 4096).toString('latin1'))?.[1];
  try {
    const decoder = new TextDecoder(known ?? inTag ?? 'utf-8');
    // The tag could be found, so the page isn't in UTF-16, whatever the tag says: browsers read it as UTF-8 then too.
    if (known === undefined && decoder.encoding.startsWith('utf-16')) return data.toString('utf8');
    return decoder.decode(data);
  } catch {
    return data.toString('utf8');
  }
}

function clean(value: string | undefined, maxLength: number): string | undefined {
  if (!value) return undefined;
  const text = decodeHtmlEntities(value).replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  // Cut whole characters: slicing UTF-16 units can split an emoji, leaving half of it to show as � on the card.
  const characters = [...text];
  return characters.length > maxLength ? `${characters.slice(0, maxLength - 1).join('')}…` : text;
}

/**
 * The page without its HTML comments, which may hold tags no longer in use, and without its scripts and style sheets, which
 * may hold templates of tags; one that is never closed is kept. In a script, style sheet or title, `<!--` starts no comment:
 * taking it for one would drop everything up to the end of the page's next comment. Nor does `<script>` in a title start one.
 */
function shownMarkup(html: string): string {
  const opening = /<!--|<(script|style|title)(?=[\s/>])/gi;
  let text = '';
  let at = 0;
  for (let start = opening.exec(html); start; start = opening.exec(html)) {
    // The opening's own dashes may close a comment: `<!-->` is an empty one.
    const closing = start[1] === undefined ? /-->/g : new RegExp(`</${start[1]}`, 'gi');
    closing.lastIndex = start.index + 2;
    // Going on after one that never ends would have a crafted page searched to its end again and again, for minutes.
    if (!closing.test(html)) break;
    if (start[1]?.toLowerCase() !== 'title') {
      text += html.slice(at, start.index);
      at = closing.lastIndex;
    }
    opening.lastIndex = closing.lastIndex;
  }
  return text + html.slice(at);
}

/** Extracts Open Graph / Twitter card metadata, as LinkedIn's Posts API does not generate link previews itself. */
export function parseLinkPreview(page: string, pageUrl: string): LinkPreview {
  const html = shownMarkup(page);
  const meta = new Map<string, string>();
  // A quoted value may hold < and >, as in content="Profit > loss". The page is untrusted: matching a tag never fails
  // once begun, and the lookbehind stops retries within a name, so these scans stay linear and a crafted page
  // (`<meta<meta…`, or a huge attribute name) can't stall the server for minutes.
  for (const tag of html.matchAll(/<meta\b(?:[^<>=]+|=\s*"[^"]*"|=\s*'[^']*'|=)*/gi)) {
    const attributes = new Map<string, string>();
    for (const attr of tag[0].matchAll(/(?<![a-zA-Z_:.-])([a-zA-Z_:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
      attributes.set(attr[1]!.toLowerCase(), attr[2] ?? attr[3] ?? attr[4] ?? '');
    }
    const key = (attributes.get('property') ?? attributes.get('name'))?.toLowerCase();
    const content = attributes.get('content');
    if (key && content && decodeHtmlEntities(content).trim() && !meta.has(key)) meta.set(key, content);
  }
  const first = (keys: string[]) => keys.map((key) => meta.get(key)).find(Boolean);
  // Up to the closing tag, as a title is plain text that may hold a <; split in two steps to stay linear.
  const titleStart = /<title\b[^<>]*>/i.exec(html);
  const titleText = titleStart ? html.slice(titleStart.index + titleStart[0].length) : '';
  const titleEnd = titleText.search(/<\/title/i);
  const titleTag = titleEnd < 0 ? undefined : titleText.slice(0, titleEnd);

  const preview: LinkPreview = { title: clean(first(TITLE_KEYS) ?? titleTag, 200), description: clean(first(DESCRIPTION_KEYS), 300) };
  // Unparseable and non-http(s) image URLs, such as a placeholder's data: URL, are passed over for the next tag's.
  const image = IMAGE_KEYS.flatMap((key) => meta.get(key) ?? [])
    .map((address) => URL.parse(decodeHtmlEntities(address.trim()), pageUrl))
    .find((url) => url?.protocol === 'http:' || url?.protocol === 'https:');
  if (image) preview.imageUrl = image.toString();
  return preview;
}

/**
 * Titles of the pages that services against bots show instead of the one asked for, with a status that says all is well:
 * those of Fastly (as on pypi.org), Cloudflare, Imperva, Amazon and Anubis.
 */
const BOT_CHECK = /^(?:client challenge|just a moment|pardon our interruption|robot check|making sure you're not a bot)[.!…]*$/i;

/** Whether a preview is that of a check for bots. One has nothing but its title; a page that has more to show is a real one. */
const isBotCheck = ({ title, description, imageUrl }: LinkPreview) =>
  title !== undefined && description === undefined && imageUrl === undefined && BOT_CHECK.test(straightApostrophes(title));

/** Reads what a page says about itself; fails when it can't be read, also when the site shows a check for bots instead. */
export async function fetchLinkPreview(url: string, { fetch = safeFetch, allowPrivateNetwork, signal }: { fetch?: Download; allowPrivateNetwork?: boolean; signal?: AbortSignal } = {}): Promise<LinkPreview> {
  const page = await fetch(url, {
    maxBytes: 1024 * 1024,
    truncate: true,
    timeoutMs: 10_000,
    accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
    allowPrivateNetwork,
    signal,
  });
  if (page.contentType && !/html|xml/i.test(page.contentType)) return {};
  const preview = parseLinkPreview(decodePage(page.data, page.contentType), page.url);
  if (isBotCheck(preview)) throw new FetchError('The site answered with a check for bots instead of the page.');
  return preview;
}
