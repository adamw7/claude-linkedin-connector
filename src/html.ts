export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

/** The named entities pages use in titles and descriptions: typography, symbols, punctuation and letters {@link ACCENTS} doesn't make. */
const NAMED_ENTITIES = new Map(
  Object.entries({
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', shy: '',
    ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', sbquo: '‚', ldquo: '“', rdquo: '”', bdquo: '„', hellip: '…',
    laquo: '«', raquo: '»', lsaquo: '‹', rsaquo: '›', bull: '•', middot: '·', iexcl: '¡', iquest: '¿', sect: '§', para: '¶',
    copy: '©', reg: '®', trade: '™', deg: '°', euro: '€', pound: '£', yen: '¥', cent: '¢', times: '×', divide: '÷',
    ensp: ' ', emsp: ' ', thinsp: ' ', zwnj: '\u200c', zwj: '\u200d', larr: '←', uarr: '↑', rarr: '→', darr: '↓', harr: '↔', rArr: '⇒',
    minus: '−', plusmn: '±', permil: '‰', micro: 'µ', infin: '∞', asymp: '≈', ne: '≠', le: '≤', ge: '≥', dagger: '†', Dagger: '‡',
    frac12: '½', frac14: '¼', frac34: '¾', sup1: '¹', sup2: '²', sup3: '³', ordf: 'ª', ordm: 'º', hearts: '♥', check: '✓', star: '☆', starf: '★',
    excl: '!', quest: '?', num: '#', dollar: '$', percnt: '%', commat: '@', comma: ',', period: '.', colon: ':', semi: ';',
    lpar: '(', rpar: ')', lsqb: '[', rsqb: ']', sol: '/', lowbar: '_', plus: '+', equals: '=', ast: '*', vert: '|',
    lstrok: 'ł', Lstrok: 'Ł', dstrok: 'đ', Dstrok: 'Đ', inodot: 'ı', imath: 'ı',
    cdot: 'ċ', Cdot: 'Ċ', edot: 'ė', Edot: 'Ė', gdot: 'ġ', Gdot: 'Ġ', Idot: 'İ', zdot: 'ż', Zdot: 'Ż',
    szlig: 'ß', aelig: 'æ', AElig: 'Æ', oelig: 'œ', OElig: 'Œ', oslash: 'ø', Oslash: 'Ø', eth: 'ð', ETH: 'Ð', thorn: 'þ', THORN: 'Þ',
  }),
);

/** Accented letters are named after the letter and the accent (&eacute;, &Uuml;): the letter takes the accent's combining mark. */
const ACCENTS = new Map(
  Object.entries({
    acute: '\u0301', grave: '\u0300', circ: '\u0302', uml: '\u0308', tilde: '\u0303', ring: '\u030a',
    cedil: '\u0327', caron: '\u030c', ogon: '\u0328', breve: '\u0306', macr: '\u0304', dblac: '\u030b',
  }),
);

/** Numeric references to these control codes mean the Windows-1252 character (&#146; is ’), as in browsers. */
const WINDOWS_1252 = new TextDecoder('windows-1252');

/**
 * Decodes the character references in text taken from HTML, keeping any it does not know as written. Some sites write an
 * emoji as its two UTF-16 halves (&#55357;&#56832;), which make one character again; half of one alone becomes �, as in browsers.
 */
export function decodeHtmlEntities(text: string): string {
  const decoded = text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (match, entity: string) => {
    if (entity[0] === '#') {
      const code = entity[1] === 'x' || entity[1] === 'X' ? Number.parseInt(entity.slice(2), 16) : Number.parseInt(entity.slice(1), 10);
      if (code >= 0x80 && code <= 0x9f) return WINDOWS_1252.decode(Uint8Array.of(code));
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    // Some pages write a whole name in capitals (&AMP;); with only some, it can be another symbol: &rArr; is ⇒, &rarr; is →.
    const named = NAMED_ENTITIES.get(entity) ?? (/[a-z]/.test(entity) ? undefined : NAMED_ENTITIES.get(entity.toLowerCase()));
    if (named !== undefined) return named;
    const accented = /^([a-z])([a-z]+)$/i.exec(entity);
    const mark = accented && ACCENTS.get(accented[2]!);
    return mark ? `${accented[1]}${mark}`.normalize('NFC') : match;
  });
  return decoded.toWellFormed();
}

/** What a page holds but doesn't show: comments, scripts and style sheets. One that is never closed goes on to the end, as in browsers. */
const NOT_SHOWN = /<!--.*?(?:-->|$)|<(script|style)(?=[\s/>]).*?(?:<\/\1[^<>]*>|$)/gis;

/**
 * What the body of a failed request says, for the user. Proxies and gateways answer with a web page: its title sums it up, or
 * else its text does, but not its markup. Empty when it says nothing.
 */
export function errorText(body: string): string {
  if (!/^\s*<[a-z!?]/i.test(body)) return body.trim();
  const words = (markup: string) => decodeHtmlEntities(markup.replace(/<[^<>]*>?/g, ' ')).replace(/\s+/g, ' ').trim();
  const shown = body.replace(NOT_SHOWN, '');
  return words(/<title(?:\s[^<>]*)?>([^<]*)/i.exec(shown)?.[1] ?? '') || words(shown);
}

/** Decodes percent-encoding; undefined when the text isn't valid percent-encoded UTF-8. */
export function decodePercent(text: string): string | undefined {
  try {
    return decodeURIComponent(text);
  } catch {
    return undefined;
  }
}

/** How what the page reports went: shown as an icon above the heading. */
export type PageOutcome = 'success' | 'problem';

/** Decorative, since the heading says the same; drawn inline, as the pages load nothing. */
const OUTCOME_PATHS: Record<PageOutcome, string> = {
  success: 'M7 12.5l3.5 3.5L17 9',
  problem: 'M12 6.5v7M12 17v.01',
};

/** A minimal standalone page for OAuth screens, in the language with this two-letter code; `body` must already be escaped. */
export function page(title: string, body: string, outcome?: PageOutcome, language = 'en'): string {
  const icon = outcome ? `<svg class="outcome ${outcome}" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="12"/><path d="${OUTCOME_PATHS[outcome]}"/></svg>` : '';
  return `<!doctype html>
<html lang="${language}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; --fg: #1d2226; --muted: #56636d; --bg: #f4f2ee; --card: #fff; --accent: #0a66c2; --accent-strong: #004182; --border: #d9dde1; --success: #057642; --problem: #a85d00; }
  @media (prefers-color-scheme: dark) { :root { --fg: #e9edf0; --muted: #a6b0b8; --bg: #1b1f23; --card: #262b31; --accent: #70b5f9; --accent-strong: #a8d4ff; --border: #3a4148; --success: #6cc792; --problem: #f0b35a; } }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; padding: 1.5rem 1rem; display: grid; grid-template-columns: minmax(0, 32rem); place-content: center; background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  main { padding: clamp(1.5rem, 6vw, 2.25rem); background: var(--card); border: 1px solid var(--border); border-radius: 12px; box-shadow: 0 1px 2px #0000000f, 0 8px 24px #0000000f; overflow-wrap: anywhere; }
  main > :last-child { margin-bottom: 0; }
  h1 { margin: 0 0 .75rem; font-size: 1.5rem; line-height: 1.25; text-wrap: balance; }
  h1 strong { font-weight: inherit; }
  p { margin: 0 0 1rem; color: var(--muted); }
  strong { color: var(--fg); }
  a { color: var(--accent); text-underline-offset: .15em; }
  a:hover { color: var(--accent-strong); }
  .outcome { display: block; width: 3rem; height: 3rem; margin-bottom: 1.25rem; }
  .outcome circle { fill: currentColor; }
  .outcome path { fill: none; stroke: var(--card); stroke-width: 2.25; stroke-linecap: round; stroke-linejoin: round; }
  .success { color: var(--success); }
  .problem { color: var(--problem); }
  ul { margin: 0 0 1.25rem; padding: 0; list-style: none; border-block: 1px solid var(--border); }
  li { position: relative; padding: .65rem 0 .65rem 1.75rem; }
  li + li { border-top: 1px solid var(--border); }
  li::before { content: ""; position: absolute; left: .4rem; top: 1rem; width: .35rem; height: .7rem; border: solid var(--accent); border-width: 0 2px 2px 0; transform: rotate(45deg); }
  .address { display: block; padding: .75rem 1rem; border: 1px solid var(--border); border-radius: 8px; background: var(--bg); color: var(--fg); font-size: .95rem; user-select: all; -webkit-user-select: all; }
  textarea.address { width: 100%; resize: vertical; font: .85rem/1.4 ui-monospace, monospace; }
  input[type=file] { max-width: 100%; font: inherit; color: var(--fg); }
  input[type=file]::file-selector-button { min-height: 2.75rem; margin-right: 1rem; padding: .5rem 1.25rem; border: 0; border-radius: 999px; background: var(--accent); color: var(--card); font: inherit; font-weight: 600; cursor: pointer; }
  #list p { margin: 0 0 .5rem; }
  #note { margin-top: 1rem; }
  .warning { padding: .75rem 1rem; border-radius: 8px; border: 1px solid var(--problem); color: var(--fg); }
  .actions { display: flex; flex-wrap: wrap-reverse; gap: .75rem; justify-content: flex-end; margin-top: 1.5rem; }
  button { min-height: 2.75rem; padding: .5rem 1.25rem; border: 1px solid var(--muted); border-radius: 999px; background: transparent; color: var(--fg); font: inherit; font-weight: 600; white-space: nowrap; cursor: pointer; }
  button:hover { border-color: var(--fg); background: var(--bg); }
  button.primary { border-color: var(--accent); background: var(--accent); color: var(--card); }
  button.primary:hover { border-color: var(--accent-strong); background: var(--accent-strong); }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  @media (max-width: 26rem) { button { flex: 1 1 100%; } }
</style>
</head>
<body><main>${icon}${body}</main></body>
</html>`;
}
