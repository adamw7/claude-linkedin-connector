import { afterAll, describe, expect, it } from 'vitest';
import { fetchLinkPreview, parseLinkPreview } from '../src/linkedin/link-preview.js';
import { FetchError } from '../src/net/safe-fetch.js';
import { serve, startServer, type TestServer } from './helpers/http.js';

describe('parseLinkPreview', () => {
  it('reads Open Graph tags in any attribute order', () => {
    const html = `<html><head>
      <title>Fallback</title>
      <meta content="Ship it &amp; celebrate" property="og:title">
      <meta property='og:description' content='How we &quot;shipped&quot; it'>
      <meta name="twitter:image" content="/img/card.png">
    </head></html>`;
    expect(parseLinkPreview(html, 'https://example.com/blog/post')).toEqual({
      title: 'Ship it & celebrate',
      description: 'How we "shipped" it',
      imageUrl: 'https://example.com/img/card.png',
    });
  });

  it('falls back to <title> and the meta description', () => {
    const html = '<title>\n  Plain   page </title><meta name="description" content="About us">';
    expect(parseLinkPreview(html, 'https://example.com/')).toEqual({ title: 'Plain page', description: 'About us' });
  });

  it('shortens long titles and descriptions by whole characters, so an emoji is never cut in half', () => {
    const html = `<title>${'a'.repeat(198)}🚀🚀 launch</title><meta name="description" content="${'🚀'.repeat(300)}">`;
    expect(parseLinkPreview(html, 'https://example.com/')).toEqual({ title: `${'a'.repeat(198)}🚀…`, description: '🚀'.repeat(300) });
    expect(parseLinkPreview(`<meta name="description" content="${'🚀'.repeat(301)}">`, 'https://example.com/')).toEqual({
      description: `${'🚀'.repeat(299)}…`,
    });
  });

  it('parses hostile pages in linear time', () => {
    const megabyte = 1024 * 1024;
    const filled = (part: string) => part.repeat(megabyte / part.length);
    const pages = [
      `<meta ${filled('a')}>`,
      ...['<meta', '<title', '<!--', '<!---->', '<title>', '<script>', '<script></script>', '<script></style><style></script>'].map(filled),
      ...['<meta ="', "<meta ='<meta =\"", '=""', '<meta =" ', '= '].map((part) => `<meta ${filled(part)}`),
    ];
    for (const page of pages) {
      const start = performance.now();
      parseLinkPreview(page, 'https://example.com/');
      // Milliseconds, or up to a second as the mutation tests run it; searching a page again and again took minutes.
      expect(performance.now() - start, page.slice(0, 40)).toBeLessThan(5_000);
    }
  });

  it('ignores tags in HTML comments', () => {
    const title = (html: string) => parseLinkPreview(html, 'https://example.com/').title;
    expect(title('<!-- <meta property="og:title" content="Old"> --><meta property="og:title" content="New"><!-- <title>x</title> -->')).toBe('New');
    expect(title('<!--><title>After an empty comment</title><!-- -->')).toBe('After an empty comment');
    expect(title('<!--[if !IE]><!--><title>Conditional</title><!--<![endif]-->')).toBe('Conditional');
    expect(title('<title>Before</title><!-- cut off')).toBe('Before');
  });

  it('takes <!-- in a script or style sheet for no comment, whatever comes after it', () => {
    const title = (html: string) => parseLinkPreview(html, 'https://example.com/').title;
    const comment = '<!-- end -->';
    expect(title('<script>s = "<!--"</script><title>After a script</title>')).toBe('After a script');
    expect(title(`<script>s = "<!--"</script><title>Before a comment</title>${comment}`)).toBe('Before a comment');
    expect(title(`<STYLE type="text/css"><!-- p {} </STYLE><title>After a style sheet</title>${comment}`)).toBe('After a style sheet');
    expect(title(`<script>a()</script><!-- <title>Old</title> --><script>b()</script><title>New</title>`)).toBe('New');
    // One in a comment is part of it, and one that is never closed hides nothing.
    expect(title('<!--[if lt IE 9]><script src="old.js"></script><title>Old</title><![endif]--><title>New</title>')).toBe('New');
    expect(title(`<title>Before</title><script>s = "<!--"; ${comment}`)).toBe('Before');
    // What looks like a script may be text, so nothing up to the end of the next one is dropped.
    expect(title('<title>The <script> element</title><script>a()</script>')).toBe('The <script> element');
    // Another name that starts the same is no script.
    expect(title('<scripts><!-- <title>Old</title> --><title>New</title></scripts></script>')).toBe('New');
  });

  it('ignores what looks like tags in scripts and style sheets, as in templates', () => {
    const template = `<title>{{name}}</title><meta property="og:title" content="{{title}}"><meta name="description" content="{{text}}">`;
    const page = '<title>Launch</title><meta property="og:title" content="We launched"><meta name="description" content="At last">';
    const launched = { title: 'We launched', description: 'At last' };
    for (const start of [`<script>card = '${template}'</script>`, `<SCRIPT type="text/template">${template}</SCRIPT >`, `<style>/* ${template} */</style>`]) {
      expect(parseLinkPreview(start + page, 'https://example.com/')).toEqual(launched);
      expect(parseLinkPreview(page + start, 'https://example.com/')).toEqual(launched);
      expect(parseLinkPreview(start, 'https://example.com/')).toEqual({});
    }
    // A title is plain text, which may name them.
    expect(parseLinkPreview(`<title>Use <style> or <!-- --></title><style>a {}</style><meta name="description" content="Notes">`, 'https://example.com/')).toEqual({
      title: 'Use <style> or <!-- -->',
      description: 'Notes',
    });
  });

  it('reads unquoted attribute values, as HTML allows', () => {
    expect(parseLinkPreview('<meta property=og:title content=Launch><meta name=description content=Notes>', 'https://example.com/')).toEqual({
      title: 'Launch',
      description: 'Notes',
    });
  });

  it('keeps the first of repeated tags, and skips blank ones', () => {
    const html = '<meta property="og:title" content=""><meta property="og:title" content="First"><meta property="og:title" content="Second"><title> \n </title>';
    expect(parseLinkPreview(html, 'https://example.com/')).toEqual({ title: 'First' });
    expect(parseLinkPreview('<title> &nbsp; </title>', 'https://example.com/')).toEqual({});
  });

  it('reads titles and descriptions that hold < or >', () => {
    const html = `<title>Fallback</title><meta property="og:title" content="Profit > loss"><meta name='description' content = 'We <3 "it"'>`;
    expect(parseLinkPreview(html, 'https://example.com/')).toEqual({ title: 'Profit > loss', description: 'We <3 "it"' });
    expect(parseLinkPreview('<TITLE lang="en">I <3 maps</TITLE>', 'https://example.com/')).toEqual({ title: 'I <3 maps' });
    expect(parseLinkPreview('<title>Never closed', 'https://example.com/')).toEqual({});
  });

  it('does not let a stray quote in one tag hide the next', () => {
    const html = `<meta name="keywords" content="5" screen"><meta name=x content=Don't><meta property="og:title" content="Launch">`;
    expect(parseLinkPreview(html, 'https://example.com/')).toEqual({ title: 'Launch' });
  });

  it('falls back to <title> when the preview title is only whitespace', () => {
    expect(parseLinkPreview('<title>Launch</title><meta property="og:title" content=" &nbsp; ">', 'https://example.com/')).toEqual({ title: 'Launch' });
  });

  it('ignores non-http image URLs', () => {
    expect(parseLinkPreview('<meta property="og:image" content="javascript:alert(1)">', 'https://example.com/')).toEqual({});
  });

  it('takes the first image that has a web address', () => {
    const html = (...images: string[]) =>
      ['og:image:secure_url', 'og:image', 'twitter:image'].map((key, i) => `<meta property="${key}" content="${images[i]}">`).join('');
    const image = (...images: string[]) => parseLinkPreview(html(...images), 'https://example.com/post').imageUrl;
    expect(image('https://', 'data:image/gif;base64,R0lGODlh', '/card.png')).toBe('https://example.com/card.png');
    expect(image('data:,', 'http://example.com/a.png', '/card.png')).toBe('http://example.com/a.png');
    expect(image('/first.png', '/second.png', '/card.png')).toBe('https://example.com/first.png');
  });
});

describe('fetchLinkPreview', () => {
  let site: TestServer;
  afterAll(() => site?.close());

  it('reads the page in the encoding its header or <meta> tag names', async () => {
    // "Zażółć gęślą jaźń" in ISO-8859-2, as older Polish sites serve it.
    const latin2 = Buffer.from([0x5a, 0x61, 0xbf, 0xf3, 0xb3, 0xe6, 0x20, 0x67, 0xea, 0xb6, 0x6c, 0xb1, 0x20, 0x6a, 0x61, 0xbc, 0xf1]);
    const pages: Record<string, [string, Buffer]> = {
      '/header': ['text/html; charset=ISO-8859-2', Buffer.concat([Buffer.from('<title>'), latin2, Buffer.from('</title>')])],
      '/meta': ['text/html', Buffer.concat([Buffer.from('<meta charset="iso-8859-2"><meta property="og:title" content="'), latin2, Buffer.from('">')])],
      '/http-equiv': ['text/html', Buffer.concat([Buffer.from('<meta http-equiv="Content-Type" content="text/html; charset=windows-1252"><title>Caf'), Buffer.from([0xe9]), Buffer.from('</title>')])],
      '/utf8': ['text/html', Buffer.from('<title>Łódź</title>')],
      '/unknown': ['text/html; charset=x-made-up', Buffer.from('<title>Łódź</title>')],
      // As .NET writes pages it then saves in UTF-8. A page in UTF-16 has no tag that can be read before its encoding is known.
      '/meta-utf16': ['text/html', Buffer.from('<META http-equiv="Content-Type" content="text/html; charset=utf-16"><title>Łódź</title>')],
      '/meta-unicode': ['text/html', Buffer.from('<meta charset="unicode"><title>Łódź</title>')],
      '/header-utf16': ['text/html; charset=utf-16', Buffer.from('<title>Łódź</title>', 'utf16le')],
      // Saved with a byte order mark, whatever the server or the page says.
      '/marked-header': ['text/html; charset=ISO-8859-1', Buffer.from('\ufeff<title>Łódź</title>')],
      '/marked-meta': ['text/html', Buffer.from('\ufeff<meta charset="windows-1252"><title>Łódź</title>')],
      '/marked-utf16le': ['text/html', Buffer.from('\ufeff<title>Łódź</title>', 'utf16le')],
      '/marked-utf16be': ['text/html; charset=utf-8', Buffer.from('\ufeff<title>Łódź</title>', 'utf16le').swap16()],
    };
    site = await startServer((req, res) => {
      const [type, body] = pages[req.url ?? ''] ?? ['text/plain', Buffer.alloc(0)];
      res.writeHead(200, { 'Content-Type': type }).end(body);
    });
    const title = async (path: string) => (await fetchLinkPreview(site.url + path, { allowPrivateNetwork: true })).title;
    expect(await title('/header')).toBe('Zażółć gęślą jaźń');
    expect(await title('/meta')).toBe('Zażółć gęślą jaźń');
    expect(await title('/http-equiv')).toBe('Café');
    expect(await title('/utf8')).toBe('Łódź');
    expect(await title('/unknown')).toBe('Łódź');
    for (const path of ['/meta-utf16', '/meta-unicode', '/header-utf16']) expect(await title(path), path).toBe('Łódź');
    for (const path of ['/marked-header', '/marked-meta', '/marked-utf16le', '/marked-utf16be']) expect(await title(path)).toBe('Łódź');
  });

  it('fails for a check for bots shown instead of the page, but not for a page that is about one', async () => {
    const pages: Record<string, string> = {
      // As pypi.org shows it.
      '/fastly': '<html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1" /><title>Client Challenge</title></head></html>',
      '/cloudflare': '<title>Just a moment...</title>',
      '/imperva': '<title>Pardon Our Interruption</title>',
      '/amazon': '<title>Robot Check</title>',
      '/anubis': '<title>Making sure you&#39;re not a bot!</title>',
      '/anubis-typographic': '<title>Making sure you’re not a bot!</title>',
      '/described': '<title>Client Challenge</title><meta name="description" content="Our yearly event for clients">',
      '/pictured': '<title>Robot Check</title><meta property="og:image" content="/robot.png">',
      '/longer': '<title>Robot Check 2026</title>',
      '/later': '<title>The Robot Check</title>',
      '/untitled': '<p>Nothing here</p>',
    };
    const checks = await serve((req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end(pages[req.url ?? '']));
    const preview = (path: string) => fetchLinkPreview(checks.url + path, { allowPrivateNetwork: true });
    for (const path of ['/fastly', '/cloudflare', '/imperva', '/amazon', '/anubis', '/anubis-typographic']) {
      await expect(preview(path), path).rejects.toThrow(new FetchError('The site answered with a check for bots instead of the page.'));
    }
    expect(await preview('/described')).toEqual({ title: 'Client Challenge', description: 'Our yearly event for clients' });
    expect(await preview('/pictured')).toEqual({ title: 'Robot Check', imageUrl: `${checks.url}/robot.png` });
    expect(await preview('/longer')).toEqual({ title: 'Robot Check 2026' });
    expect(await preview('/later')).toEqual({ title: 'The Robot Check' });
    expect(await preview('/untitled')).toEqual({});
  });

  it('gives no preview for a link to a file rather than a page', async () => {
    const files = await serve((req, res) => {
      const type = { '/deck.pdf': 'application/pdf', '/photo.png': 'image/png', '/feed': 'application/rss+xml' }[req.url ?? ''];
      res.writeHead(200, type ? { 'Content-Type': type } : {}).end('<title>Not a page</title>');
    });
    const preview = (path: string) => fetchLinkPreview(files.url + path, { allowPrivateNetwork: true });
    expect(await preview('/deck.pdf')).toEqual({});
    expect(await preview('/photo.png')).toEqual({});
    // XML may be a page; a missing Content-Type is read as one.
    expect(await preview('/feed')).toEqual({ title: 'Not a page' });
    expect(await preview('/untyped')).toEqual({ title: 'Not a page' });
  });
});
