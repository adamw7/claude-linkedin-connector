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

  it('tells packed objects from each other, however many there are', () => {
    const branch = (count: number) => `<< /Type /Pages /Parent  1 0 R /Count ${count} >>`;
    const others = Array.from({ length: 10 }, (_, index): [number, string] => [20 + index, branch(500 + index)]);
    const packed = (objects: Array<[number, string]>) => pdfPages(pdfOf([{ number: 9, object: packedObjects(objects) }]));
    // First, last and in between: each of the others says that it is a branch, and has a count of its own.
    expect(packed([[1, pagesNode(320)], ...others])).toBe(320);
    expect(packed([...others, [1, pagesNode(320)]])).toBe(320);
    expect(packed([...others.slice(0, 5), [1, pagesNode(320)], ...others.slice(5)])).toBe(320);
    expect(packed(others)).toBeUndefined();
    // By its own number, which another object takes later.
    const replaced = (number: number) => pdfPages(pdfOf([{ number: 9, object: packedObjects([...others, [1, pagesNode(320)], [30, branch(1)]]) }, { number, object: '<< /Type /Pages >>' }]));
    expect(replaced(1)).toBeUndefined();
    expect(replaced(30)).toBe(320);
  });

  it('takes any space there is between numbers', () => {
    expect(pdfPages(Buffer.from(`12  34 \n obj${pagesNode(7)}endobj`))).toBe(7);
    const content = `2  0\n${pagesNode(7)}`;
    const head = `<< /Type /ObjStm /N  1 /First  5 >>\nstream\n`;
    expect(pdfPages(pdfOf([{ number: 9, object: Buffer.concat([Buffer.from(head), deflateSync(content)]) }]))).toBe(7);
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
    // The number of the object that has the count, which is no count itself, however long it is.
    const elsewhere = (reference: string) => pdfPages(pdfOf(['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Kids [3 0 R] /Count ${reference} >>`, { number: 412, object: '1' }]));
    expect(elsewhere('412 0 R')).toBeUndefined();
    expect(elsewhere('412  0\nR')).toBeUndefined();
    expect(elsewhere('412 /Rotate 0')).toBe(412);
    expect(elsewhere('412 0 Rest')).toBe(412);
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
    // The same for objects that aren't packed, of up to 64 KB each.
    const padded = Buffer.concat([Buffer.from('7 0 obj << /Type /Pages /Parent 1 0 R'), Buffer.alloc(60 * 1024, ' '), Buffer.from('>> endobj\n')]);
    const plain = (count: number) => Buffer.concat([pdfOf([pagesNode(5)]), ...Array.from({ length: count }, () => padded)]);
    expect(pdfPages(plain(1000))).toBe(5);
    expect(pdfPages(plain(1200))).toBeUndefined();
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

  it('gives up on packed objects that take long although they say nothing', () => {
    const packed = (count: number, content: string) => Buffer.concat([Buffer.from(`<< /Type /ObjStm /N ${count} /First ${content.length} >>\nstream\n`), deflateSync(content)]);
    const groups = (count: number, object: Buffer) => pdfPages(pdfOf([pagesNode(5), ...Array.from({ length: count }, (_, index) => ({ number: 10 + index, object }))]));
    // 3 MB each, all of it about where the one object is.
    const long = packed(1, '7 0 '.repeat(768 * 1024));
    expect(groups(21, long)).toBe(5);
    expect(groups(22, long)).toBeUndefined();
    // 400 KB each, for 100,000 objects, which count as 128 bytes more apiece.
    const many = packed(100_000, '7 0 '.repeat(100_000));
    expect(groups(5, many)).toBe(5);
    expect(groups(6, many)).toBeUndefined();
    // One group that is mentioned again and again: a file of a few KB.
    const again = Buffer.concat([Buffer.from(`9 0 obj << ${'/ObjStm '.repeat(5000)}`), many, Buffer.from('endobj')]);
    expect(pdfPages(Buffer.concat([pdfOf([pagesNode(5)]), again]))).toBeUndefined();
  });

  it('gives up on a file that takes long to look through, although there is little in it to find', () => {
    const gap = 'x'.repeat(64 * 1024);
    const after = (text: string) => pdfPages(Buffer.concat([pdfOf([pagesNode(5)]), Buffer.from(text)]));
    // In no object, which is only clear 64 KB before it and after: 64 MB are looked through for 512 of them.
    const nowhere = (count: number) => after(`${gap}${'/Pages '.repeat(count)}${gap}`);
    expect(nowhere(511)).toBe(5);
    expect(nowhere(512)).toBeUndefined();
    // Without an end, or without a start.
    const endless = (count: number) => after(`9 0 obj ${'/Pages '.repeat(count)}${gap}`);
    expect(endless(900)).toBe(5);
    expect(endless(1000)).toBeUndefined();
    const startless = (count: number) => after(`${gap}${'/Pages '.repeat(count)}endobj`);
    expect(startless(900)).toBe(5);
    expect(startless(1000)).toBeUndefined();
    // Groups that say 60 KB about themselves, and have next to nothing in them.
    const wordy = Buffer.concat([Buffer.from(`<< /Type /ObjStm ${' '.repeat(60 * 1024)}>>\nstream\n`), deflateSync('x')]);
    const groups = (count: number) => pdfPages(pdfOf([pagesNode(5), ...Array.from({ length: count }, (_, index) => ({ number: 10 + index, object: wordy }))]));
    expect(groups(1000)).toBe(5);
    expect(groups(1200)).toBeUndefined();
  });

  it('gives up on packed objects that megabytes are read for, and that come to nothing', () => {
    // Deflate's way to say nothing at all takes 5 bytes, as often as one likes, ahead of what `content` packs to.
    const drawnOut = (times: number, content: string) => Buffer.concat([Buffer.from([0x78, 0x01]), Buffer.alloc(5 * times, Buffer.from([0, 0, 0, 0xff, 0xff])), deflateSync(content).subarray(2)]);
    // One group of 2 MB, mentioned again and again.
    const mentioned = (count: number) =>
      pdfPages(Buffer.concat([pdfOf([pagesNode(5)]), Buffer.from(`9 0 obj << ${'/ObjStm '.repeat(count)}>>\nstream\n`), drawnOut(400_000, 'x'), Buffer.from('endobj')]));
    expect(mentioned(33)).toBe(5);
    expect(mentioned(34)).toBeUndefined();
    // No more is read of one than it may have in it: 4 MB.
    const group = (times: number) => pdfPages(pdfOf([{ number: 9, object: Buffer.concat([Buffer.from('<< /Type /ObjStm /N 1 /First 4 >>\nstream\n'), drawnOut(times, `2 0 ${pagesNode(7)}`)]) }]));
    expect(group(800_000)).toBe(7);
    expect(group(900_000)).toBeUndefined();
  });

  it('takes any number of trees', () => {
    const roots = (first: number) => {
      const tree = '/Type/Pages/Count 7 ';
      const index = Array.from({ length: 100_000 }, (_, at) => `${first + at} ${at * tree.length} `).join('');
      return Buffer.concat([Buffer.from(`<< /Type /ObjStm /N 100000 /First ${index.length} >>\nstream\n`), deflateSync(index + tree.repeat(100_000))]);
    };
    expect(pdfPages(pdfOf([1, 2, 3, 4].map((group) => ({ number: group, object: roots(group * 1_000_000) }))))).toBe(7);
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
    expect(isEncryptedPdf(pdfWithPages(3, '/Encrypt\n12  0  R '))).toBe(true);
    // At the end of a file of some size, but not after more of them than a real one has.
    expect(isEncryptedPdf(pdfOf(['x'.repeat(50_000)], '/Encrypt 12 0 R '))).toBe(true);
    expect(isEncryptedPdf(pdfOf(['/Encrypt '.repeat(10_000)], '/Encrypt 12 0 R '))).toBe(true);
    expect(isEncryptedPdf(pdfOf(['/Encrypt '.repeat(10_001)], '/Encrypt 12 0 R '))).toBe(false);
  });
});
