import { describe, expect, it } from 'vitest';
import { decodeHtmlEntities, escapeHtml, page } from '../src/html.js';

describe('escapeHtml', () => {
  it('escapes every HTML-significant character', () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe('&#60;a href=&#34;x&#34; title=&#39;y&#39;&#62;&#38;&#60;/a&#62;');
    expect(escapeHtml('plain text')).toBe('plain text');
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
