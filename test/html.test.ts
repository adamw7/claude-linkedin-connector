import { describe, expect, it } from 'vitest';
import { decodeHtmlEntities, errorText, escapeHtml, page } from '../src/html.js';

describe('escapeHtml', () => {
  it('escapes every HTML-significant character', () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe('&#60;a href=&#34;x&#34; title=&#39;y&#39;&#62;&#38;&#60;/a&#62;');
    expect(escapeHtml('plain text')).toBe('plain text');
  });
});

describe('errorText', () => {
  it.each([
    ['the title of a web page', '<html>\r\n<head><title>502 Bad Gateway</title></head>\r\n<body><h1>nginx</h1></body></html>', '502 Bad Gateway'],
    ['a title with attributes, entities and line breaks', '\n <!DOCTYPE html><title lang="en">Access\n  denied &#8211; R&amp;D </title><p>x', 'Access denied – R&D'],
    ['the text of a page without a title', '<html><title-bar>Sign in</title-bar> to the <b class="a">Wi-Fi</b></html>', 'Sign in to the Wi-Fi'],
    ['the text of a page whose title is blank', '<html><title> </title><p>Blocked</p></html>', 'Blocked'],
    ['the text of XML', '<?xml version="1.0"?><error><status>401</status><message>No</message></error>', '401 No'],
    [
      'the text without styles, scripts and comments, which nobody sees',
      '<html><!-- a > b --><STYLE type="text/css">h1 > b { color: red }</style ><h1>Bad\ngateway</h1><script>\nif (1 > 0) go();\n</SCRIPT><!-- c\n-->Sorry</html>',
      'Bad gateway Sorry',
    ],
    ['no title that is only in a comment or script', '<!-- <title>Old</title> --><script>"<title>Js</title>"</script><title>Blocked</title>', 'Blocked'],
    ['the text up to a script or comment that breaks off', '<p>Blocked</p><script>go(); <p>x', 'Blocked'],
    ['the text up to a comment that breaks off', '<p>Blocked</p><!-- x > y', 'Blocked'],
    ['the text in a tag that only starts like a script', '<scripted>Blocked</scripted>', 'Blocked'],
    ['the text up to a tag that breaks off', '<h1>Bad gateway</h1><a href="', 'Bad gateway'],
    ['nothing for a page that says nothing', '<html><body></body></html>', ''],
    ['any other text as it is, but for the space around it', ' 5 < 6,\n<b>, and &amp; \n', '5 < 6,\n<b>, and &amp;'],
    ['nothing for a blank text', ' \r\n', ''],
    ['text that only starts with a bracket', '<3 & <b>', '<3 & <b>'],
  ])('gives %s', (_, body, text) => {
    expect(errorText(body)).toBe(text);
  });
});

describe('decodeHtmlEntities', () => {
  it('decodes numeric entities', () => {
    expect(decodeHtmlEntities('&#169; &#x1F680; &#X41; &unknown;')).toBe('© 🚀 A &unknown;');
  });

  it('keeps numeric entities that name no character as written, up to the last one there is', () => {
    expect(decodeHtmlEntities('&#0; &#x0; &#x110000; &#99999999999999999999;')).toBe('&#0; &#x0; &#x110000; &#99999999999999999999;');
    expect(decodeHtmlEntities('&#1;&#x10FFFF;')).toBe('\u0001\u{10ffff}');
  });

  it('reads numeric entities for Windows-1252 control codes as the characters older pages mean', () => {
    expect(decodeHtmlEntities('It&#146;s &#x80;5 &#150; &#159;&#127;&#160;')).toBe('It\u2019s \u20ac5 \u2013 \u0178\u007f\u00a0');
  });

  it('puts the halves of an emoji together, and never leaves one alone, which would break the request to LinkedIn', () => {
    expect(decodeHtmlEntities('We launched &#55357;&#56960; &#xD83D;&#xDE80;')).toBe('We launched 🚀 🚀');
    expect(decodeHtmlEntities('Cut off &#xD83D; &#xDE80;')).toBe('Cut off \ufffd \ufffd');
  });

  it('decodes the named entities pages use for typography, symbols and accented letters', () => {
    expect(decodeHtmlEntities('We launched 2.0 &mdash; it&rsquo;s here&hellip; &ldquo;Caf&eacute;&rdquo; &AMP; Gr&Uuml;&szlig;e &copy;&nbsp;2026')).toBe(
      'We launched 2.0 — it’s here… “Café” & GrÜße © 2026',
    );
    expect(decodeHtmlEntities('&Oslash;resund &ccedil;a &scaron; &AElig;')).toBe('Øresund ça š Æ');
    expect(decodeHtmlEntities('Za&zdot;&oacute;&lstrok;&cacute; g&eogon;&sacute;l&aogon; ja&zacute;&nacute; &Lstrok;&oacute;d&zacute; &Zdot;')).toBe('Zażółć gęślą jaźń Łódź Ż');
    expect(decodeHtmlEntities('&Idot;stanbul da&gbreve; &inodot;&imath; &abreve;&scedil;&tcedil; &odblac;&Udblac; &amacr;&emacr; &dstrok;&Dstrok; &edot;&uogon;')).toBe(
      'İstanbul dağ ıı ăşţ őŰ āē đĐ ėų',
    );
    expect(decodeHtmlEntities('1&ordm; &rarr; 2&frac12; &minus; 3&sup2; m&sup3; &plusmn;5&permil; &starf;&check;&hearts; a&thinsp;b')).toBe('1º → 2½ − 3² m³ ±5‰ ★✓♥ a b');
    expect(decodeHtmlEntities('Hi&excl; Why&quest; 5&percnt;&comma; &num;1&colon; &lpar;a&sol;b&rpar;&period; x&commat;y&semi; &dollar;2 &plus; 3 &equals; 5')).toBe(
      'Hi! Why? 5%, #1: (a/b). x@y; $2 + 3 = 5',
    );
    expect(decodeHtmlEntities('&#x1F469;&zwj;&#x1F4BB;')).toBe('👩\u200d💻');
    // A dot after these letters, or capitals within a name, make another symbol.
    expect(decodeHtmlEntities('&sdot; &odot; &rArr; &Rarr; &Lt; &COPY; &FRAC12;')).toBe('&sdot; &odot; ⇒ &Rarr; &Lt; © ½');
    // Names that aren't entities, including inherited object keys, stay as written.
    expect(decodeHtmlEntities('&constructor; &toString; &xyz; &eunknown;')).toBe('&constructor; &toString; &xyz; &eunknown;');
  });
});

describe('page', () => {
  it('escapes the title but not the pre-escaped body', () => {
    const html = page('<Sign in>', '<h1>Hello</h1>');
    expect(html).toMatch(/^<!doctype html>/);
    expect(html).toContain('<title>&#60;Sign in&#62;</title>');
    expect(html).toContain('<main><h1>Hello</h1></main>');
  });

  it('shows how it went as an icon above the body, hidden from screen readers', () => {
    const icon = (outcome: string, path: string) =>
      `<main><svg class="outcome ${outcome}" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="12"/><path d="${path}"/></svg><h1>Hello</h1></main>`;
    expect(page('Hello', '<h1>Hello</h1>', 'success')).toContain(icon('success', 'M7 12.5l3.5 3.5L17 9'));
    expect(page('Hello', '<h1>Hello</h1>', 'problem')).toContain(icon('problem', 'M12 6.5v7M12 17v.01'));
  });
});
