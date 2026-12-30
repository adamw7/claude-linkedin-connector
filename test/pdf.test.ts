import { randomBytes } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { isEncryptedPdf, pdfPages } from '../src/linkedin/pdf.js';
import { PDF } from './helpers/http.js';
import { packedObjects, pagesNode, pdfOf, pdfWithPages } from './helpers/media.js';

describe('pdfPages', () => {
  it('finds how many pages a PDF has, however that is written', () => {
    expect(pdfPages(pdfWithPages(12))).toBe(12);
    expect(pdfPages(pdfOf(['<</Type/Catalog/Pages 2 0 R>>', '<</Count  301/Kids[3 0 R]/Type  /Pages>>']))).toBe(301);
    expect(pdfPages(pdfOf([{ number: 1234, object: pagesNode(7) }]))).toBe(7);
  });

  it('counts the whole document, not its parts', () => {
    const branch = (count: number) => `<< /Type /Pages /Parent 1 0 R /Count ${count} >>`;
    expect(pdfPages(pdfOf([pagesNode(400), branch(100), branch(300)]))).toBe(400);
    expect(pdfPages(pdfOf([branch(100), branch(300), pagesNode(400)]))).toBe(400);
  });

  it('finds them among objects that are packed together', () => {
    const catalog = '<< /Type /Catalog /Pages 2 0 R >>';
    for (const end of ['\n', '\r\n']) {
      expect(pdfPages(pdfOf([{ number: 9, object: packedObjects([[1, catalog], [2, pagesNode(321)], [3, '<< /Type /Page >>']], end) }]))).toBe(321);
      // The last one goes on to the end.
      expect(pdfPages(pdfOf([{ number: 9, object: packedObjects([[1, catalog], [2, pagesNode(321)]], end) }]))).toBe(321);
    }
  });

  it('goes by what a changed PDF says last, which still has in it what it said before', () => {
    const [before, after] = [{ number: 2, object: pagesNode(400) }, { number: 2, object: pagesNode(10) }];
    expect(pdfPages(pdfOf([before, after]))).toBe(10);
    expect(pdfPages(pdfOf([after, before]))).toBe(400);
    const packed = (count: number) => ({ number: 9, object: packedObjects([[2, pagesNode(count)]]) });
    expect(pdfPages(pdfOf([before, packed(10)]))).toBe(10);
    expect(pdfPages(pdfOf([packed(10), before]))).toBe(400);
    // Its number is used for something else since.
    expect(pdfPages(pdfOf([before, { number: 9, object: packedObjects([[2, '<< /Type /Page >>']]) }]))).toBeUndefined();
    // Another tree took its place, under another number: rather too few than too many.
    expect(pdfPages(pdfOf([before, { number: 5, object: pagesNode(20) }]))).toBe(20);
  });

  it("says nothing about a PDF it can't tell that of", () => {
    expect(pdfPages(PDF)).toBeUndefined();
    expect(pdfPages(Buffer.alloc(0))).toBeUndefined();
    expect(pdfPages(pdfOf(['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [] >>']))).toBeUndefined();
    // Not an object, no end, or one that is no number.
    expect(pdfPages(Buffer.from(pagesNode(400)))).toBeUndefined();
    expect(pdfPages(Buffer.from(`2 0 obj ${pagesNode(400)}`))).toBeUndefined();
    expect(pdfPages(Buffer.from(`x 0 obj ${pagesNode(400)} endobj`))).toBeUndefined();
    // A name that only starts like it, and an outline, which has a count of its own.
    expect(pdfPages(pdfOf(['<< /Type /PagesOfMine /Count 400 >>', '<< /Type /Outlines /Count 500 /Dest /Pages >>']))).toBeUndefined();
    // Packed objects that are encrypted, or cut off.
    const packed = (content: Buffer) => Buffer.concat([Buffer.from('<< /Type /ObjStm /N 1 /First 4 >>\nstream\n'), content]);
    expect(pdfPages(pdfOf([{ number: 9, object: packed(randomBytes(64)) }]))).toBeUndefined();
    expect(pdfPages(pdfOf([{ number: 9, object: packed(deflateSync(`2 0 ${pagesNode(400)}`).subarray(0, 20)) }]))).toBeUndefined();
    expect(pdfPages(pdfOf([{ number: 9, object: '<< /Type /ObjStm >>\nstream\n' }, pagesNode(8)]))).toBe(8);
  });

  it('gives up on a file made to take long', () => {
    const many = (count: number) => pdfOf([pagesNode(5), ...Array.from({ length: count }, () => '<< /Type /Pages /Parent 1 0 R >>')]);
    expect(pdfPages(many(9_999))).toBe(5);
    expect(pdfPages(many(10_000))).toBeUndefined();
    // Each unpacks to 3 MB: 21 of them are read, and 22 are too many.
    const large = packedObjects([[7, ' '.repeat(3 * 1024 * 1024)]]);
    const groups = (count: number) => pdfOf([pagesNode(5), ...Array.from({ length: count }, (_, index) => ({ number: 10 + index, object: large }))]);
    expect(pdfPages(groups(21))).toBe(5);
    expect(pdfPages(groups(22))).toBeUndefined();
    // Too large to unpack, which takes as long.
    const larger = packedObjects([[2, pagesNode(5)], [7, ' '.repeat(4 * 1024 * 1024)]]);
    expect(pdfPages(pdfOf([pagesNode(5), { number: 9, object: larger }]))).toBe(5);
    expect(pdfPages(pdfOf([{ number: 9, object: larger }]))).toBeUndefined();
    expect(pdfPages(pdfOf([pagesNode(5), ...Array.from({ length: 17 }, (_, index) => ({ number: 10 + index, object: larger }))]))).toBeUndefined();
  });
});

describe('isEncryptedPdf', () => {
  it('tells whether a PDF is protected', () => {
    expect(isEncryptedPdf(pdfWithPages(3, '/Encrypt 12 0 R '))).toBe(true);
    expect(isEncryptedPdf(pdfWithPages(3, '/Encrypt<< /Filter /Standard >> '))).toBe(true);
    expect(isEncryptedPdf(pdfWithPages(3))).toBe(false);
    expect(isEncryptedPdf(pdfWithPages(3, '/EncryptMetadata false '))).toBe(false);
    expect(isEncryptedPdf(pdfWithPages(3, '/EncryptMetadata false /Encrypt 12 0 R '))).toBe(true);
    expect(isEncryptedPdf(pdfOf(['(How to /Encrypt a file)']))).toBe(false);
  });
});
