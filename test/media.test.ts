import { mkdir, mkdtemp, open, realpath, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, parse } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { UserInputError } from '../src/errors.js';
import { formatName, imagePixels, sniffCaptions, sniffDocument, sniffImage, utf8Captions } from '../src/linkedin/formats.js';
import { loadMedia, maxMediaBytes, readSource } from '../src/linkedin/media.js';
import { tempDir, writeAged } from './helpers/files.js';
import { dataUri as asDataUri, PDF, PNG, serve, SRT, startServer, type TestServer } from './helpers/http.js';
import { AVIF, HEIC, WEBP } from './helpers/images.js';
import { FTYP, movieHeader, mp4Box, mp4Lasting, oleFile, pdfWithPages } from './helpers/media.js';
import { zipArchive } from './helpers/zip.js';

const DENIED_HINT =
  'On a Mac, turn the folder on for the app Claude runs in (such as Claude or Terminal) under System Settings → Privacy & Security → Files & Folders, then restart that app.';

/** Files and folders the system refuses to open, and its error code. File permissions wouldn't do: root ignores them. */
const refused = vi.hoisted(() => new Map<string, string>());
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const unlessRefused = (open: (...args: never[]) => Promise<unknown>) => async (...args: unknown[]) => {
    const code = refused.get(String(args[0]));
    if (code) throw Object.assign(new Error(`${code}: refused`), { code });
    return open(...(args as never[]));
  };
  return { ...fs, readdir: unlessRefused(fs.readdir), readFile: unlessRefused(fs.readFile) };
});

const GIF = Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1');

describe('file type detection', () => {
  it('recognizes LinkedIn image formats', () => {
    expect(sniffImage(PNG)).toBe('image/png');
    expect(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]))).toBe('image/jpeg');
    expect(sniffImage(Buffer.from('GIF89a......'))).toBe('image/gif');
    expect(sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeUndefined();
  });

  it('recognizes LinkedIn document formats', () => {
    expect(sniffDocument(PDF)).toBe('application/pdf');
    const docx = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('....[Content_Types].xml....word/document.xml')]);
    expect(sniffDocument(docx)).toMatch(/wordprocessingml/);
    const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('....secrets.txt')]);
    expect(sniffDocument(zip)).toBeUndefined();
    expect(sniffDocument(Buffer.from('plain text'))).toBeUndefined();
    expect(sniffDocument(Buffer.from('Notes on [Content_Types].xml and word/document.xml'))).toBeUndefined();
  });

  it('goes by what an Office file is, not by the ones in it', () => {
    const manifest = { '[Content_Types].xml': '<Types/>' };
    const word = zipArchive({ ...manifest, 'word/document.xml': '<document/>' }, { stored: true });
    const excel = zipArchive({ ...manifest, 'xl/workbook.xml': '<workbook/>', 'xl/embeddings/note.docx': word }, { stored: true });
    const slides = zipArchive({ ...manifest, 'ppt/embeddings/note.docx': word, 'ppt/embeddings/sheet.xlsx': excel, 'ppt/presentation.xml': '<presentation/>' }, { stored: true });
    expect(sniffDocument(word)).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    expect(sniffDocument(slides)).toBe('application/vnd.openxmlformats-officedocument.presentationml.presentation');
    expect(sniffDocument(excel)).toBeUndefined();
    // One of the other files names the folder.
    expect(sniffDocument(zipArchive({ ...manifest, 'notes/word/document.xml': 'x' }))).toBeUndefined();

    for (const names of [['WordDocument'], ['PowerPoint Document'], ['Workbook', 'WordDocument'], ['Book', 'PowerPoint Document'], ['WordDocument', 'EncryptedPackage'], ['Something'], []]) {
      expect(sniffDocument(oleFile(...names)), names.join()).toBe('application/x-ole-storage');
    }
    for (const names of [['Workbook'], ['Book'], ['EncryptedPackage']]) expect(sniffDocument(oleFile(...names)), names.join()).toBeUndefined();
    // In the text of the file, and not as the name of one in it.
    expect(sniffDocument(Buffer.concat([oleFile('WordDocuments'), Buffer.from('Book now', 'utf16le')]))).toBe('application/x-ole-storage');
  });
});

describe('captions', () => {
  const cue = '00:00:01,000 --> 00:00:02,000';

  it('are recognized by their first line of text, however a program wrote it', () => {
    for (const text of [`1\n${cue}\nHi`, `\ufeff1\r\n${cue}\r\nHi`, `\n\n 1 \n${cue}\nHi`, `${cue}\nHi`, '1\n0:00:01.5-->0:00:02.25\nHi', `12\n  ${cue} X1:40\nHi`]) {
      expect(sniffCaptions(Buffer.from(text)), JSON.stringify(text)).toBe('application/x-subrip');
    }
    expect(sniffCaptions(Buffer.from(`\ufeff1\n${cue}\nHi`, 'utf16le'))).toBe('application/x-subrip');
    // The start that is looked at ends in the middle of a character.
    expect(sniffCaptions(Buffer.from(`1\n${cue}\n${'–'.repeat(1000)}`))).toBe('application/x-subrip');
  });

  it('are not taken for any other text, which could be a secret', () => {
    for (const text of ['', 'API_KEY=1', `API_KEY=1\n1\n${cue}\nHi`, `one\n${cue}`, '00:00:01,000', `WEBVTT\n\n${cue}\nHi`, '1\n00:01,000 --> 00:02,000']) {
      expect(sniffCaptions(Buffer.from(text)), JSON.stringify(text)).toBeUndefined();
    }
  });

  it('are turned into UTF-8', () => {
    const text = `1\n${cue}\nCafé`;
    expect(utf8Captions(Buffer.from(text)).toString()).toBe(text);
    expect(utf8Captions(Buffer.from(`\ufeff${text}`)).toString()).toBe(text);
    expect(utf8Captions(Buffer.from(`\ufeff${text}`, 'utf16le')).toString()).toBe(text);
    expect(utf8Captions(Buffer.from(text, 'latin1')).toString()).toBe(text);
  });

  it('are loaded up to 1 MB', async () => {
    const media = await loadMedia(asDataUri('text/plain', SRT), 'captions', {});
    expect(media).toEqual({ data: SRT, mimeType: 'application/x-subrip', filename: undefined });
    expect(formatName(media)).toBe('SRT');
    const long = Buffer.concat([SRT, Buffer.alloc(1024 * 1024 - SRT.length, 'x')]);
    expect((await loadMedia(asDataUri('text/plain', long), 'captions', {})).data).toHaveLength(1024 * 1024);
    await expect(loadMedia(asDataUri('text/plain', Buffer.concat([long, SRT])), 'captions', {})).rejects.toThrow(new UserInputError('The captions file is larger than 1 MB.'));
    await expect(loadMedia(' ', 'captions', {})).rejects.toThrow(new UserInputError('No captions file was given: its name, path or link is empty.'));
  });
});

describe('loadMedia', () => {
  /** Stands in for the home folder where a test says so. */
  let root: string;
  let dir: string;
  let second: string;
  let outside: string;
  let server: TestServer;

  beforeAll(async () => {
    root = await tempDir('media');
    dir = join(root, 'allowed');
    second = join(root, 'second');
    outside = join(root, 'private');
    await mkdir(dir);
    await mkdir(second);
    await mkdir(outside);
    await writeFile(join(root, 'top.png'), PNG);
    await writeFile(join(second, 'photo.png'), PNG);
    await writeFile(join(dir, 'dupe.png'), PNG);
    await writeFile(join(second, 'dupe.png'), GIF);
    await writeFile(join(outside, 'secret.png'), PNG);
    await writeFile(join(dir, '..pixel.png'), PNG);
    await symlink(join(outside, 'secret.png'), join(dir, 'link.png'));
    await symlink(outside, join(dir, 'private-folder'));
    await writeFile(join(dir, 'pixel.png'), PNG);
    await writeFile(join(dir, 'notes.txt'), 'not an image');
    server = await startServer((req, res) => {
      if (req.url === '/deck.pdf' || req.url === '/100%.pdf' || req.url === '/' || req.url?.startsWith('/reports')) res.end(PDF);
      else if (req.url?.startsWith('/get?')) {
        const disposition = new URL(req.url, server.url).searchParams.get('disposition');
        if (disposition) res.setHeader('Content-Disposition', disposition);
        res.end(PDF);
      } else if (req.url === '/film.mp4') res.writeHead(200, { 'Content-Length': 100 * 1024 * 1024 + 1 }).flushHeaders();
      else if (req.url === '/data:x;base64,AAAA') res.end(PDF);
      else res.writeHead(404).end();
    });
  });
  afterAll(() => server.close());

  it('reads local files in local mode', async () => {
    const media = await loadMedia(join(dir, 'pixel.png'), 'image', { localFileDirs: [dir] });
    expect(media).toEqual({ data: PNG, mimeType: 'image/png', filename: 'pixel.png', place: dir });
    const relative = await loadMedia('pixel.png', 'image', { localFileDirs: [dir], cwd: dir });
    expect(relative.mimeType).toBe('image/png');
  });

  it('only reads local files inside the allowed folders', async () => {
    const message = /outside the folders this connector may read files from .*LINKEDIN_FILE_DIRS/;
    // The setting replaces the folders allowed now, so the value to set keeps them.
    await expect(loadMedia(join(outside, 'secret.png'), 'image', { localFileDirs: [dir, '/data/media'] })).rejects.toThrow(
      new UserInputError(
        `${join(outside, 'secret.png')} is outside the folders this connector may read files from (${dir}, /data/media). ` +
          `Move the file into one of them, or allow its folder by setting "Folders for local files" (LINKEDIN_FILE_DIRS) to ${dir},/data/media,${outside}: ` +
          'the setting replaces the folders allowed now rather than adding to them, so this keeps them.',
      ),
    );
    await expect(loadMedia(join(outside, 'missing.png'), 'image', { localFileDirs: [dir] })).rejects.toThrow(`(LINKEDIN_FILE_DIRS) to ${dir},${outside}:`);
    await expect(loadMedia(join(dir, '..', 'private', 'secret.png'), 'image', { localFileDirs: [dir] })).rejects.toThrow(message);
    // A relative path is only looked for inside the folders.
    await expect(loadMedia('../private/secret.png', 'image', { localFileDirs: [dir], cwd: dir })).rejects.toThrow(
      new UserInputError(
        `Cannot find "../private/secret.png" in the folders this connector may read files from (${dir}). If it is somewhere else, pass its full path.`,
      ),
    );
    await expect(loadMedia(join(outside, 'secret.png'), 'image', { localFileDirs: [] })).rejects.toThrow(/\(none\)/);
    // A file name that merely starts with two dots is still inside.
    expect((await loadMedia(join(dir, '..pixel.png'), 'image', { localFileDirs: [dir] })).mimeType).toBe('image/png');
  });

  it('does not follow symlinks out of the allowed folders', async () => {
    // Allowing the link's folder wouldn't help, and where it leads isn't for a caller to learn.
    for (const path of [join(dir, 'link.png'), join(dir, 'private-folder', 'secret.png')]) {
      await expect(loadMedia(path, 'image', { localFileDirs: [dir] })).rejects.toThrow(
        new UserInputError(`${path} links to a file outside the folders this connector may read files from (${dir}). Move or copy the file itself into one of them.`),
      );
    }
  });

  it('does not reveal whether files outside the allowed folders exist', async () => {
    await expect(loadMedia(join(outside, 'missing.png'), 'image', { localFileDirs: [dir] })).rejects.toThrow(/outside the folders/);
  });

  it('reads only files, up to the limit for their kind', async () => {
    await mkdir(join(dir, 'album'), { recursive: true });
    await expect(loadMedia(join(dir, 'album'), 'image', { localFileDirs: [dir] })).rejects.toThrow(new UserInputError(`${join(dir, 'album')} is not a file.`));
    // Sparse, so nothing is written: what counts is the size the file says it has.
    const huge = join(dir, 'huge.png');
    const file = await open(huge, 'w');
    await file.truncate(20 * 1024 * 1024 + 1);
    await file.close();
    await expect(loadMedia(huge, 'image', { localFileDirs: [dir] })).rejects.toThrow(new UserInputError(`${huge} is larger than 20 MB.`));
  });

  it.each(['isom', 'iso6', 'mp41', 'mp42', 'avc1', 'M4V ', 'M4VH', 'mmp4', 'dash', 'MSNV'])('takes an MP4 of the %s brand', async (brand) => {
    const uri = `data:;base64,${Buffer.from(`\0\0\0\x18ftyp${brand}\0\0\0\0`).toString('base64')}`;
    expect((await loadMedia(uri, 'video', {})).mimeType).toBe('video/mp4');
  });

  const ftyp = (...brands: string[]) => {
    const box = Buffer.from(`\0\0\0\0ftyp${brands[0]}\0\0\0\0${brands.slice(1).join('')}`, 'latin1');
    box.writeUInt32BE(box.length);
    return box;
  };
  const video = (data: Buffer) => loadMedia(`data:;base64,${data.toString('base64')}`, 'video', {});

  it('takes a video of a camera maker’s own brand that says it can be read as MP4', async () => {
    expect((await video(ftyp('XAVC', 'XAVC', 'mp42', 'iso2'))).mimeType).toBe('video/mp4');
    expect((await video(ftyp('f4v ', 'isom'))).mimeType).toBe('video/mp4');
    await expect(video(ftyp('XAVC', 'XAVC', 'xxxx'))).rejects.toThrow('" is not an MP4 video.');
    // What follows the box says nothing about the format.
    await expect(video(Buffer.concat([ftyp('XAVC', 'XAVC'), Buffer.from('mp42')]))).rejects.toThrow('" is not an MP4 video.');
  });

  it.each([
    ['M4A ', '" is not an MP4 video.'],
    ['M4B ', '" is not an MP4 video.'],
    ['crx ', '" is not an MP4 video.'],
    ['qt  ', 'is a QuickTime (MOV) video'],
    ['3gp4', 'is a 3GP video'],
    ['heic', 'is a HEIC image'],
    ['avif', 'is an AVIF image'],
  ])('refuses a file of the %s brand although it says it can be read as MP4', async (brand, message) => {
    await expect(video(ftyp(brand, 'isom', 'mp42'))).rejects.toThrow(message);
  });

  it('refuses videos that are too short or too long for LinkedIn', async () => {
    const refusal = (data: Buffer) => video(data).then(() => undefined, (error: unknown) => (error as Error).message.replace(/^"[^"]+"/, 'It'));
    for (const seconds of [2.5, 3, 75, 1800, 1800.4]) expect(await refusal(mp4Lasting(seconds)), String(seconds)).toBeUndefined();
    const short = 'It lasts less than 3 seconds, and LinkedIn takes videos of 3 seconds to 30 minutes. Use a longer one.';
    expect(await refusal(mp4Lasting(2.4))).toBe(short);
    // Not known, unlike one that is known to be very short.
    expect(await refusal(Buffer.concat([FTYP, mp4Box('moov', movieHeader(0))]))).toBeUndefined();
    expect(await refusal(mp4Lasting(0.1))).toBe(short);
    const long = (minutes: number) => `It lasts ${minutes} minutes, and LinkedIn takes videos of 3 seconds to 30 minutes. Use a shorter one.`;
    expect(await refusal(mp4Lasting(1800.5))).toBe(long(31));
    expect(await refusal(mp4Lasting(7200))).toBe(long(120));
  });

  it('refuses PDFs with more pages than LinkedIn takes', async () => {
    const load = (pages: number) => loadMedia(asDataUri('application/pdf', pdfWithPages(pages)), 'document', {});
    expect((await load(300)).mimeType).toBe('application/pdf');
    await expect(load(301)).rejects.toThrow(/^"data:application\/pdf;base64,[^"]+" has 301 pages, and LinkedIn takes 300 at most\. Save the ones to show as a PDF of their own\.$/);
    await expect(load(301)).rejects.toThrow(UserInputError);
  });

  it('takes videos of up to 200 MB, and 100 MB on a remote server', async () => {
    const long = join(dir, 'long.mp4');
    const file = await open(long, 'w');
    await file.truncate(200 * 1024 * 1024 + 1);
    await file.close();
    await expect(loadMedia(long, 'video', { localFileDirs: [dir] })).rejects.toThrow(new UserInputError(`${long} is larger than 200 MB.`));
    expect(maxMediaBytes('video', { localFileDirs: [] })).toBe(200 * 1024 * 1024);
    expect(maxMediaBytes('video', {})).toBe(100 * 1024 * 1024);
    await expect(loadMedia(`${server.url}/film.mp4`, 'video', { allowPrivateNetwork: true })).rejects.toThrow(`${server.url}/film.mp4 is larger than 100 MB.`);
  });

  it('limits data: URIs as it does files and downloads', async () => {
    const uri = (bytes: number) => `data:application/octet-stream;base64,${Buffer.alloc(bytes).toString('base64')}`;
    expect((await readSource(uri(1024 * 1024), 1024 * 1024, 'file', {})).data).toHaveLength(1024 * 1024);
    await expect(readSource(uri(1024 * 1024 + 1), 1024 * 1024, 'file', {})).rejects.toThrow(new UserInputError('The file is larger than 1 MB.'));
  });

  it("says why a path in the allowed folders can't be read", async () => {
    const path = join(dir, 'pixel.png', 'inside-a-file.png');
    await expect(loadMedia(path, 'image', { localFileDirs: [dir] })).rejects.toThrow(
      // Windows says only that there is no such file.
      new UserInputError(`Cannot read ${path}: ${process.platform === 'win32' ? 'the file does not exist' : `ENOTDIR: not a directory, realpath '${path}'`}.`),
    );
  });

  it('never reads local files in remote mode', async () => {
    await expect(loadMedia(join(dir, 'pixel.png'), 'image', {})).rejects.toThrow(/Local files cannot be read/);
  });

  it('rejects files that are not the expected type', async () => {
    await expect(loadMedia(join(dir, 'notes.txt'), 'image', { localFileDirs: [dir] })).rejects.toThrow(UserInputError);
    await expect(loadMedia(join(dir, 'notes.txt'), 'document', { localFileDirs: [dir] })).rejects.toThrow(
      // Only the end: the temporary folder's path is long on macOS, and long paths are shortened.
      `notes.txt" is not a PDF, DOC, DOCX, PPT or PPTX document.`,
    );
    await expect(loadMedia(join(dir, 'missing.png'), 'image', { localFileDirs: [dir] })).rejects.toThrow(
      `Cannot read ${join(dir, 'missing.png')}: the file does not exist.`,
    );
  });

  it.each([
    ['photo.avif', AVIF, 'document', 'is an AVIF image, not a PDF, DOC, DOCX, PPT or PPTX document. Attach it under images instead.'],
    ['photo.heic', HEIC, 'video', 'is a HEIC image, not an MP4 video. Attach it under images instead.'],
    ['photo.webp', WEBP, 'document', 'is a WebP image, not a PDF, DOC, DOCX, PPT or PPTX document. Attach it under images instead.'],
    ['scan.tif', Buffer.from('II*\0\x08\0\0\0'), 'image', 'is a TIFF image, not a JPEG, PNG or GIF image. Convert it to JPEG or PNG first (on a Mac, open it in Preview and choose File → Export).'],
    ['scan.tiff', Buffer.from('MM\0*\0\0\0\x08'), 'image', 'is a TIFF image, not a JPEG'],
    ['old.bmp', Buffer.from('BM\x0a\0\0\0\0\0\0\0'), 'image', 'is a BMP image, not a JPEG'],
    ['logo.svg', Buffer.from('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image', 'is an SVG image, not a JPEG, PNG or GIF image. Convert it to PNG first.'],
    ['clip.mp4', Buffer.from('\0\0\0\x20ftypisom\0\0\x02\0'), 'image', "is a video, not a JPEG, PNG or GIF image. Attach it as the post's video instead."],
    ['clip.mov', Buffer.from('\0\0\0\x14ftypqt  \0\0\0\0'), 'document', 'is a QuickTime (MOV) video, not a PDF, DOC, DOCX, PPT or PPTX document. Convert or export it to MP4 first.'],
    ['screen.mov', Buffer.from('\0\0\0\x14ftypqt  \0\0\0\0'), 'video', 'is a QuickTime (MOV) video, not an MP4 video. Convert or export it to MP4 first.'],
    ['screen.webm', Buffer.from('\x1a\x45\xdf\xa3\x01\0\0\0', 'latin1'), 'video', 'is a WebM or MKV video, not an MP4 video. Convert or export it to MP4 first.'],
    ['old.avi', Buffer.from('RIFF\x24\0\0\0AVI LIST'), 'video', 'is an AVI video, not an MP4 video. Convert or export it to MP4 first.'],
    ['cdma.3g2', Buffer.from('\0\0\0\x18ftyp3g2a\0\0\0\0'), 'video', 'is a 3GP video, not an MP4 video. Convert or export it to MP4 first.'],
    ['song.wav', Buffer.from('RIFF\x24\0\0\0WAVEfmt '), 'video', '" is not an MP4 video.'],
    ['song.m4a', Buffer.from('\0\0\0\x18ftypM4A \0\0\0\0'), 'video', '" is not an MP4 video.'],
    ['photo.png', PNG, 'video', 'is a PNG image, not an MP4 video. Attach it under images instead.'],
    ['deck.pdf', PDF, 'video', "is a PDF, not an MP4 video. Attach it as the post's document instead."],
    ['camera.mp4', Buffer.from('\0\0\0\x18ftypiso2\0\0\0\0'), 'image', 'is a video, not a JPEG'],
    ['phone.mp4', Buffer.from('\0\0\0\x18ftypmp42\0\0\0\0'), 'image', 'is a video, not a JPEG'],
    ['old-phone.3gp', Buffer.from('\0\0\0\x18ftyp3gp4\0\0\0\0'), 'image', 'is a 3GP video, not a JPEG'],
    ['page.html', Buffer.from('\n<!DOCTYPE html><html><body><img src="x.png"></body></html>'), 'image', 'is a web page, not a JPEG, PNG or GIF image. Pass a link to the file itself: for a picture on a web page, right-click it and copy the image address. Share links from cloud drives usually lead to a page.'],
    ['deck.pdf', PDF, 'image', `is a PDF, not a JPEG, PNG or GIF image. Attach it as the post's document instead.`],
    ['pixel.png', PNG, 'document', 'is a PNG image, not a PDF, DOC, DOCX, PPT or PPTX document. Attach it under images instead.'],
    ['talk.key', Buffer.from('PK\x03\x04....Index/Document.iwa....'), 'document', 'is a Keynote, Pages or Numbers file, not a PDF, DOC, DOCX, PPT or PPTX document. Export it as PDF first.'],
    ['talk.odp', Buffer.from(`PK\x03\x04${'.'.repeat(26)}mimetypeapplication/vnd.oasis.opendocument.presentation`), 'document', 'is an OpenDocument file, not a PDF'],
    ['sheet.xlsx', Buffer.from('PK\x03\x04....[Content_Types].xml....xl/workbook.xml'), 'document', 'is an Excel spreadsheet, not a PDF, DOC, DOCX, PPT or PPTX document. Export it as PDF first.'],
    ['old.xls', oleFile('Workbook'), 'document', 'is an Excel spreadsheet, not a PDF, DOC, DOCX, PPT or PPTX document. Export it as PDF first.'],
    ['older.xls', oleFile('Book'), 'document', 'is an Excel spreadsheet, not a PDF'],
    ['secret.docx', oleFile('EncryptionInfo', 'EncryptedPackage'), 'document', 'is an Office file with a password, not a PDF, DOC, DOCX, PPT or PPTX document. Save it without the password first, or export it as PDF.'],
    ['talk.vtt', Buffer.from('WEBVTT\n\n00:01.000 --> 00:02.000\nHi'), 'captions', 'is a WebVTT captions file, not an SRT captions file. Save it as SRT first.'],
    ['mark.vtt', Buffer.from('\ufeffWEBVTT'), 'captions', 'is a WebVTT captions file, not an SRT'],
    ['notes.txt', Buffer.from('Notes on WEBVTT'), 'captions', '" is not an SRT captions file.'],
    ['talk.srt', SRT, 'video', 'is an SRT captions file, not an MP4 video. Attach it as captions, with the video they are for instead.'],
    ['photo.png', PNG, 'captions', 'is a PNG image, not an SRT captions file. Attach it under images instead.'],
    ['photos.zip', Buffer.from('PK\x03\x04....photo.jpg'), 'image', 'is a zip archive, not a JPEG, PNG or GIF image. Extract the file from it first.'],
  ] as const)('says what %s is and what to do instead', async (_name, data, kind, message) => {
    await expect(loadMedia(`data:application/octet-stream;base64,${data.toString('base64')}`, kind, {})).rejects.toThrow(message);
  });

  it('keeps the file name of a long path in errors, and the media type of a long data: URI', async () => {
    const deep = join(dir, 'a-folder-with-a-rather-long-name', 'and-another-folder-inside-it-that-is-long-too');
    await mkdir(deep, { recursive: true });
    const tiff = Buffer.from('II*\0\x08\0\0\0');
    const path = join(deep, 'IMG_0001 😀.TIFF');
    await writeFile(path, tiff);
    await expect(loadMedia(path, 'image', { localFileDirs: [dir] })).rejects.toThrow(`"...${path.slice(-77)}" is a TIFF image`);
    // The cut falls in the middle of the emoji.
    const emoji = join(deep, `${'x'.repeat(40)}😀${'y'.repeat(71)}.tiff`);
    await writeFile(emoji, tiff);
    await expect(loadMedia(emoji, 'image', { localFileDirs: [dir] })).rejects.toThrow(`"...${'y'.repeat(71)}.tiff" is a TIFF image`);
    const dataUri = `data:text/plain;base64,${Buffer.from('x'.repeat(100)).toString('base64')}`;
    await expect(loadMedia(dataUri, 'image', {})).rejects.toThrow(`"${dataUri.slice(0, 77)}..." is not a JPEG`);
  });

  const zip = (...entries: string[]) => Buffer.from(`PK\x03\x04....${entries.join('....')}`);
  const ole = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]);

  it.each([
    ['a Word document', zip('[Content_Types].xml', 'word/document.xml'), 'image', "Attach it as the post's document instead."],
    ['a PowerPoint presentation', zip('[Content_Types].xml', 'ppt/presentation.xml'), 'image', "Attach it as the post's document instead."],
    ['an Office document', ole, 'image', "Attach it as the post's document instead."],
    ['a JPEG image', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]), 'document', 'Attach it under images instead.'],
    ['a GIF image', Buffer.from('GIF87a......'), 'document', 'Attach it under images instead.'],
  ] as const)('names %s given in the wrong place', async (what, data, kind, fix) => {
    const expected = kind === 'image' ? 'JPEG, PNG or GIF image' : 'PDF, DOC, DOCX, PPT or PPTX document';
    await expect(loadMedia(`data:;base64,${data.toString('base64')}`, kind, {})).rejects.toThrow(`is ${what}, not a ${expected}. ${fix}`);
  });

  it.each([
    ['an HTML page without a doctype', Buffer.from('<html lang="en"><head><title>Photo</title></head></html>'), 'a web page'],
    ['an HTML page with only a doctype', Buffer.from('<!doctype html>\n<title>Photo</title>'), 'a web page'],
    ['a bare SVG', Buffer.from('<svg viewBox="0 0 1 1"></svg>'), 'an SVG image'],
    ['the smallest BMP header', Buffer.from('BM\x06\0\0\0'), 'a BMP image'],
    ['a zip with a mimetype that is not OpenDocument', Buffer.from(`PK\x03\x04${'.'.repeat(26)}mimetypeapplication/epub+zip`), 'a zip archive'],
    ['a zip with an xl/ folder but no Office manifest', zip('xl/notes.txt'), 'a zip archive'],
    ['an OpenDocument manifest that is not first in the zip', zip('mimetypeapplication/vnd.oasis.opendocument.text'), 'a zip archive'],
    ['an Office manifest without Word, PowerPoint or Excel parts', zip('[Content_Types].xml', 'docProps/app.xml'), 'a zip archive'],
  ] as const)('recognizes %s', async (_name, data, what) => {
    await expect(loadMedia(`data:;base64,${data.toString('base64')}`, 'image', {})).rejects.toThrow(`is ${what}, not a JPEG`);
  });

  it.each([
    ['"heic" without an ftyp box', Buffer.from('\0\0\0\x18abcdheic\0\0\0\0')],
    ['an ftyp box of another kind', Buffer.from('\0\0\0\x18ftypcrx \0\0\0\0')],
    ['"BM" shorter than a BMP header', Buffer.from('BMxy')],
    ['"BM" whose size does not match', Buffer.from('BM\x07\0\0\0')],
    ['"RIFF" that is not WebP', Buffer.from('RIFF\x24\0\0\0WAVEfmt ')],
    ['"<svg" inside a word', Buffer.from('this is <svgish> text')],
    ['"WEBP" without "RIFF"', Buffer.from('ABCD\x24\0\0\0WEBPVP8 ')],
    ['a BMP-sized header without "BM"', Buffer.from('XY\x06\0\0\0')],
  ] as const)('does not guess a format for %s', async (_name, data) => {
    const source = `data:;base64,${data.toString('base64')}`;
    await expect(loadMedia(source, 'image', {})).rejects.toThrow(new UserInputError(`"${source}" is not a JPEG, PNG or GIF image.`));
  });

  it('shows a source of up to 80 characters in full', async () => {
    const source = `data:text/plain;base64,${'QUJD'.repeat(14)}x`;
    expect(source).toHaveLength(80);
    await expect(loadMedia(source, 'image', {})).rejects.toThrow(`"${source}" is not a JPEG`);
  });

  it('says only what was expected for files it does not recognize', async () => {
    const bmpLookalike = Buffer.from('BM is not a bitmap');
    await expect(loadMedia(`data:text/plain;base64,${bmpLookalike.toString('base64')}`, 'image', {})).rejects.toThrow(
      /^"data:text\/plain;base64,[^"]+" is not a JPEG, PNG or GIF image\.$/,
    );
  });

  it('reads file: URLs, and explains the ones that name no local file', async () => {
    expect((await loadMedia(pathToFileURL(join(dir, 'pixel.png')).href, 'image', { localFileDirs: [dir] })).mimeType).toBe('image/png');
    const failure = loadMedia('file://server/share/photo.png', 'image', { localFileDirs: [dir] });
    await expect(failure).rejects.toThrow(UserInputError);
    await expect(failure).rejects.toThrow(
      // On Windows it names a network share.
      process.platform === 'win32'
        ? /^\\\\server\\share\\photo\.png is outside the folders/
        : /^"file:\/\/server\/share\/photo\.png" is not a local file URL \(.+\)\. Pass the file's path instead\.$/,
    );
  });

  it.runIf(process.platform === 'win32')('refuses network shares outside the allowed folders without contacting the server', async () => {
    const start = performance.now();
    // Reserved addresses nothing answers on: Windows takes 20 seconds or more to give up on one.
    for (const path of ['\\\\192.0.2.1\\share\\photo.png', '//192.0.2.1/share/photo.png', '\\\\?\\UNC\\192.0.2.1\\share\\photo.png']) {
      await expect(loadMedia(path, 'image', { localFileDirs: [dir] })).rejects.toThrow(/ is outside the folders/);
    }
    expect(performance.now() - start).toBeLessThan(2_000);
  });

  it('looks for a file name in the allowed folders, since Claude Desktop runs the server in /', async () => {
    const options = { localFileDirs: [dir, second], cwd: '/', home: root };
    expect(await loadMedia('photo.png', 'image', options)).toMatchObject({ mimeType: 'image/png', filename: 'photo.png' });
    // Or under the home folder, as in "Downloads/photo.png".
    expect((await loadMedia('second/photo.png', 'image', options)).filename).toBe('photo.png');
    await expect(loadMedia('missing.png', 'image', options)).rejects.toThrow(
      new UserInputError(
        `Cannot find "missing.png" in the folders this connector may read files from (${dir}, ${second}). If it is somewhere else, pass its full path.`,
      ),
    );
  });

  it('finds a file whose name only looks like the one typed, as macOS screenshots have a narrow no-break space', async () => {
    const shots = await mkdtemp(join(root, 'shots-'));
    const named = 'Screenshot 2026-12-20 at 3.15.02\u202fPM.png';
    await writeFile(join(shots, named), PNG);
    await writeFile(join(shots, 'Ada’s Cafe\u0301.png'), PNG);
    const options = { localFileDirs: [shots], cwd: '/', home: root };
    const typed = 'Screenshot 2026-12-20 at 3.15.02 PM.png';
    expect((await loadMedia(typed, 'image', options)).filename).toBe(named);
    expect((await loadMedia(typed, 'image', { ...options, cwd: shots })).filename).toBe(named);
    expect((await loadMedia(join(shots, typed), 'image', options)).filename).toBe(named);
    expect((await loadMedia("Ada's Café.png", 'image', options)).filename).toBe('Ada’s Cafe\u0301.png');

    // A space is still one: this is another name.
    await expect(loadMedia(typed.replace(' PM', 'PM'), 'image', options)).rejects.toThrow(/^Cannot find/);

    // The exact name wins; without one, two that look alike are not guessed between.
    await writeFile(join(shots, 'a b.png'), PNG);
    await writeFile(join(shots, 'a\u00a0b.png'), GIF);
    expect((await loadMedia('a b.png', 'image', options)).mimeType).toBe('image/png');
    await expect(loadMedia('a\u2009b.png', 'image', options)).rejects.toThrow(/^Cannot find/);
    await expect(loadMedia(join(shots, 'a\u2009b.png'), 'image', options)).rejects.toThrow(/the file does not exist\. Files with similar names: /);
  });

  it.each(['EPERM', 'EACCES'])('says when a file may be in a folder the system does not let it look in (%s)', async (code) => {
    const [downloads, desktop] = [await mkdtemp(join(root, 'downloads-')), await mkdtemp(join(root, 'desktop-'))];
    const load = (...dirs: string[]) => loadMedia('cover.png', 'image', { localFileDirs: dirs, cwd: '/', home: root });
    const notFound = (dirs: string[], why: string) =>
      new UserInputError(`Cannot find "cover.png" in the folders this connector may read files from (${dirs.join(', ')}).${why} If it is somewhere else, pass its full path.`);
    refused.set(downloads, code);
    await expect(load(downloads, dir)).rejects.toThrow(
      notFound([downloads, dir], ` The connector isn't allowed to look in ${downloads}, so it can't tell what is there. ${DENIED_HINT}`),
    );
    refused.set(desktop, code);
    await expect(load(downloads, desktop)).rejects.toThrow(
      notFound([downloads, desktop], ` The connector isn't allowed to look in ${downloads} or ${desktop}, so it can't tell what is there. ${DENIED_HINT}`),
    );
    refused.clear();
    await expect(load(downloads, desktop)).rejects.toThrow(notFound([downloads, desktop], ''));
  });

  it('says when a folder it was to look in is not there, as after a typo in the setting', async () => {
    const [typo, file] = [join(root, 'Dowloads'), join(dir, 'pixel.png')];
    const load = (...dirs: string[]) => loadMedia('cover.png', 'image', { localFileDirs: dirs, cwd: '/', home: root });
    const setting = '"Folders for local files" (LINKEDIN_FILE_DIRS) sets where to look. If it is somewhere else, pass its full path.';
    await expect(load(typo, dir)).rejects.toThrow(`(${typo}, ${dir}). There is no folder ${typo}: ${setting}`);
    await expect(load(typo, file)).rejects.toThrow(`(${typo}, ${file}). There is no folder ${typo} or ${file}: ${setting}`);
    // Any other trouble with a folder says nothing about what to do.
    refused.set(dir, 'EIO');
    await expect(load(dir)).rejects.toThrow(`(${dir}). If it is somewhere else, pass its full path.`);
    refused.clear();
  });

  it('says why a file that is there could not be read', async () => {
    const path = join(dir, 'pixel.png');
    const load = () => loadMedia(path, 'image', { localFileDirs: [dir] });
    for (const code of ['EPERM', 'EACCES']) {
      refused.set(await realpath(path), code);
      await expect(load()).rejects.toThrow(new UserInputError(`Cannot read ${path}: permission denied. ${DENIED_HINT}`));
    }
    refused.set(await realpath(path), 'EIO');
    await expect(load()).rejects.toThrow(new UserInputError(`Cannot read ${path}: EIO: refused.`));
    refused.clear();
  });

  it('lists files with similar names when there is none by that name, newest first', async () => {
    const [downloads, desktop] = [await mkdtemp(join(root, 'downloads-')), await mkdtemp(join(root, 'desktop-'))];
    const options = { localFileDirs: [downloads, desktop], cwd: '/', home: root };
    const folders = `the folders this connector may read files from (${downloads}, ${desktop})`;
    const older = await writeAged(join(downloads, 'Q3_Résults (1).pdf'), 9, PDF);
    const newer = await writeAged(join(desktop, 'final-q3-results.pptx'), 3, PDF);
    await writeAged(join(downloads, 'Q3 budget.pdf'), 1, PDF);
    await writeAged(join(downloads, '---.pdf'), 1, PDF);
    await mkdir(join(downloads, 'q3 results'));
    const similar = (...paths: string[]) => ` Files with similar names: ${paths.join(', ')}. Check with the user before using one of them.`;

    await expect(loadMedia('q3 results.pdf', 'document', options)).rejects.toThrow(
      new UserInputError(`Cannot find "q3 results.pdf" in ${folders}.${similar(newer, older)} If it is somewhere else, pass its full path.`),
    );
    // Also a name with words the file's lacks.
    await expect(loadMedia('The final Q3 results.pdf', 'document', options)).rejects.toThrow(similar(newer));
    // By full path: in the other folders, where the file may be instead, and in its own.
    const wrong = join(downloads, 'final-q3-results.pptx');
    await expect(loadMedia(wrong, 'document', options)).rejects.toThrow(
      new UserInputError(`Cannot read ${wrong}: the file does not exist.${similar(newer)}`),
    );
    await mkdir(join(downloads, 'talks'));
    const talk = await writeAged(join(downloads, 'talks', 'keynote v2.pdf'), 1, PDF);
    const misnamed = join(downloads, 'talks', 'keynote.pdf');
    await expect(loadMedia(misnamed, 'document', options)).rejects.toThrow(
      new UserInputError(`Cannot read ${misnamed}: the file does not exist.${similar(talk)}`),
    );
    // The vowel signs of Hindi are part of its words.
    const hindi = await writeAged(join(downloads, 'रिपोर्ट-2026.pdf'), 1, PDF);
    await writeAged(join(downloads, 'रपट-2026.pdf'), 1, PDF);
    await expect(loadMedia('रिपोर्ट.pdf', 'document', options)).rejects.toThrow(similar(hindi));
    // Nothing similar, or a name without a word to go by.
    for (const name of ['roadmap.pdf', '???.pdf']) {
      await expect(loadMedia(name, 'document', options)).rejects.toThrow(
        new UserInputError(`Cannot find "${name}" in ${folders}. If it is somewhere else, pass its full path.`),
      );
    }

    // An allowed folder that doesn't exist, as Pictures may not, is passed over.
    await expect(loadMedia('q3 -- results.pdf', 'document', { ...options, localFileDirs: [join(root, 'none'), desktop] })).rejects.toThrow(similar(newer));

    const many = [];
    for (let n = 1; n <= 6; n++) many.push(await writeAged(join(desktop, `slide ${n}.pdf`), n, PDF));
    await expect(loadMedia('slide.pdf', 'document', options)).rejects.toThrow(similar(...many.slice(0, 5)));
  });

  it('does not look for similar names outside the allowed folders', async () => {
    const shots = await mkdtemp(join(root, 'hidden-'));
    await writeFile(join(shots, 'x\u202fy.png'), PNG);
    await symlink(shots, join(dir, 'linked-out'));
    // Named as typed, so nothing tells that a similar file exists.
    await expect(loadMedia(join(shots, 'x y.png'), 'image', { localFileDirs: [dir] })).rejects.toThrow(`${join(shots, 'x y.png')} is outside`);
    await expect(loadMedia(join(dir, 'linked-out', 'x y.png'), 'image', { localFileDirs: [dir] })).rejects.toThrow(/the file does not exist\.$/);
    await expect(loadMedia('linked-out/x y.png', 'image', { localFileDirs: [dir], cwd: '/', home: root })).rejects.toThrow(/\(\S+\)\. If it is somewhere else/);
  });

  it('says when a file is empty or none was named', async () => {
    await writeFile(join(dir, 'empty.png'), '');
    await expect(loadMedia(join(dir, 'empty.png'), 'image', { localFileDirs: [dir] })).rejects.toThrow(
      /empty\.png" is an empty file, not a JPEG, PNG or GIF image\. Download or save it again\.$/,
    );
    await expect(loadMedia(' ', 'image', { localFileDirs: [dir], cwd: dir })).rejects.toThrow(
      new UserInputError('No image was given: its name, path or link is empty.'),
    );
  });

  it('asks which file is meant when a file name is in several folders, unless one is the working directory', async () => {
    await expect(loadMedia('dupe.png', 'image', { localFileDirs: [dir, second], cwd: '/', home: root })).rejects.toThrow(
      new UserInputError(`"dupe.png" matches more than one file: ${join(dir, 'dupe.png')}, ${join(second, 'dupe.png')}. Pass the full path of the one you mean.`),
    );
    // Claude Code runs the server in the project, which is one of the folders.
    expect((await loadMedia('dupe.png', 'image', { localFileDirs: [dir, second], cwd: second, home: root })).mimeType).toBe('image/gif');
    // A folder listed twice holds the file once.
    expect((await loadMedia('pixel.png', 'image', { localFileDirs: [dir, dir], cwd: '/', home: root })).filename).toBe('pixel.png');
  });

  it('never suggests allowing the home folder, or a folder holding it such as /', async () => {
    for (const path of [join(root, 'top.png'), join(parse(root).root, 'top.png')]) {
      await expect(loadMedia(path, 'image', { localFileDirs: [dir], home: root })).rejects.toThrow(
        new UserInputError(
          `${path} is outside the folders this connector may read files from (${dir}). ` +
            `Move or copy the file into one of them: allowing ${dirname(path)} would let the connector read every file in your home folder.`,
        ),
      );
    }
  });

  it('decodes base64 data URIs', async () => {
    const media = await loadMedia(`data:image/png;base64,${PNG.toString('base64')}`, 'image', {});
    expect(media.mimeType).toBe('image/png');
  });

  it('accepts data URIs whose media type has parameters', async () => {
    const media = await loadMedia(`data:application/pdf;name=deck.pdf;base64,${PDF.toString('base64')}`, 'document', {});
    expect(media.mimeType).toBe('application/pdf');
    await expect(loadMedia('data:image/png;charset=utf-8,abc', 'image', {})).rejects.toThrow(/Only base64/);
  });

  it('decodes percent-encoded data URIs, whose file would otherwise be damaged but still look like one', async () => {
    // Its base64 has each of the characters that are encoded.
    const image = Buffer.concat([PNG, Buffer.from([0, 0xfb, 0xef, 0xbe, 0xff, 0xff, 0xff, 0])]);
    const base64 = image.toString('base64');
    for (const character of '+/=') expect(base64).toContain(character);
    expect((await loadMedia(`data:image/png;base64,${encodeURIComponent(base64)}`, 'image', {})).data).toEqual(image);
    await expect(loadMedia(`data:image/png;base64,${base64}%`, 'image', {})).rejects.toThrow(
      new UserInputError('The data: URI of the image is damaged: it has a "%" that encodes nothing. Pass the whole URI again.'),
    );
  });

  it('takes the scheme of a data: or file: URI, and "base64", in any case', async () => {
    const base64 = PNG.toString('base64');
    expect((await loadMedia(`DATA:image/png;BASE64,${base64}`, 'image', {})).data).toEqual(PNG);
    await expect(loadMedia(`DATA:text/plain;base64,${'QUJD'.repeat(40)}`, 'image', {})).rejects.toThrow(/^"DATA:text\/plain;base64,(?:QUJD)+Q?U?J?\.\.\." is not/);
    await writeFile(join(dir, 'any case.png'), PNG);
    const url = pathToFileURL(join(dir, 'any case.png')).href.replace('file:', 'FILE:');
    expect(await loadMedia(url, 'image', { localFileDirs: [dir] })).toMatchObject({ data: PNG, filename: 'any case.png' });
  });

  it('downloads URLs', async () => {
    const media = await loadMedia(`${server.url}/deck.pdf`, 'document', { allowPrivateNetwork: true });
    expect(media).toEqual({ data: PDF, mimeType: 'application/pdf', filename: 'deck.pdf', place: new URL(server.url).host });
    // An odd one, that only looks like it holds the data.
    expect((await readSource(`${server.url}/data:x;base64,AAAA`, 1024, 'document', { allowPrivateNetwork: true })).data).toEqual(PDF);
  });

  it.each([
    ['attachment; filename="Q3 results.pdf"', 'Q3 results.pdf'],
    ['attachment; filename=deck.pdf', 'deck.pdf'],
    // Not quoted, as a name with spaces has to be.
    ['attachment; filename=Q3 board results.pdf ; size=8', 'Q3 board results.pdf'],
    [`attachment; filename*=UTF-8''Q3 board%20results.pdf ; size=8`, 'Q3 board results.pdf'],
    ['attachment; filename= ; size=8', 'get'],
    ['attachment; filename="say \\"hi\\".pdf"', 'say "hi".pdf'],
    [`attachment; filename="Lodz.pdf"; filename*=UTF-8''%C5%81%C3%B3d%C5%BA.pdf`, 'Łódź.pdf'],
    [`attachment; filename*=utf-8'en'Q3%20results.pdf`, 'Q3 results.pdf'],
    [`attachment; filename* = UTF-8''spaced%20out.pdf; filename="fallback.pdf"`, 'spaced out.pdf'],
    [`attachment; filename*=UTF-8''%E9.pdf; filename="fallback.pdf"`, 'fallback.pdf'],
    [`attachment; filename*=ISO-8859-1''na%EFve.pdf; filename="naive.pdf"`, 'naive.pdf'],
    ['attachment; filename="../../etc/passwd.pdf"', 'passwd.pdf'],
    ['attachment; filename="C:\\\\Users\\\\ada\\\\deck.pdf"', 'deck.pdf'],
    ['attachment; filename=""', 'get'],
    ['attachment', 'get'],
  ])('names a download by its Content-Disposition, %s', async (disposition, filename) => {
    const media = await loadMedia(`${server.url}/get?disposition=${encodeURIComponent(disposition)}`, 'document', { allowPrivateNetwork: true });
    expect(media.filename).toBe(filename);
  });

  it.each([
    ['UTF-8', 'utf8', 'Łódź.pdf'],
    ['Latin-1', 'latin1', 'Café.pdf'],
  ] as const)('reads a file name sent as raw %s bytes', async (_name, encoding, filename) => {
    // Written to the socket, as Node's server garbles such a Content-Disposition header.
    const site = await serve((_req, res) => {
      res.socket!.end(Buffer.from(`HTTP/1.1 200 OK\r\nContent-Disposition: attachment; filename="${filename}"\r\nConnection: close\r\n\r\n%PDF-1.7`, encoding));
    });
    expect((await loadMedia(`${site.url}/get`, 'document', { allowPrivateNetwork: true })).filename).toBe(filename);
  });

  it.each([
    ['/reports%2F2026%2FQ3%20results.pdf', 'Q3 results.pdf'],
    ['/reports%5C2026%5CQ3%20results.pdf', 'Q3 results.pdf'],
    ['/reports%2F2026/Q3%20results.pdf', 'Q3 results.pdf'],
  ])('names a download at %s without the folders its address escapes', async (path, filename) => {
    expect((await loadMedia(`${server.url}${path}`, 'document', { allowPrivateNetwork: true })).filename).toBe(filename);
  });

  it('leaves a download unnamed when neither its headers nor its URL name it', async () => {
    const media = await loadMedia(`${server.url}/`, 'document', { allowPrivateNetwork: true });
    expect(media.mimeType).toBe('application/pdf');
    expect(media.filename).toBeUndefined();
  });

  it('keeps file names that are not valid percent-encoding', async () => {
    const media = await loadMedia(`${server.url}/100%.pdf`, 'document', { allowPrivateNetwork: true });
    expect(media).toMatchObject({ mimeType: 'application/pdf', filename: '100%.pdf' });
  });
});

describe('imagePixels', () => {
  const png = (width: number, height: number) => {
    const data = Buffer.from(PNG);
    data.writeUInt32BE(width, 16);
    data.writeUInt32BE(height, 20);
    return data;
  };
  /** A JPEG with these segments (their marker and data), up to where its picture starts. */
  const jpeg = (...segments: Array<[marker: number, data: Buffer]>) =>
    Buffer.concat([Buffer.from([0xff, 0xd8]), ...segments.flatMap(([marker, data]) => [Buffer.from([0xff, marker, (data.length + 2) >> 8, (data.length + 2) & 0xff]), data])]);
  const frame = (width: number, height: number) => Buffer.from([8, height >> 8, height & 0xff, width >> 8, width & 0xff, 3]);

  it('finds how many pixels a PNG or GIF has', () => {
    expect(imagePixels(png(9000, 6000))).toBe(54_000_000);
    expect(imagePixels(Buffer.from('GIF89a\x10\x27\x02\x00\0', 'latin1'))).toBe(20_000);
  });

  it('finds the size of a JPEG behind its other segments, a thumbnail in them included', () => {
    const thumbnail = jpeg([0xc0, frame(160, 120)]);
    expect(imagePixels(jpeg([0xe1, thumbnail], [0xc4, frame(1, 1)], [0xdb, Buffer.alloc(64)], [0xc2, frame(8256, 5504)]))).toBe(45_441_024);
    const padded = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xff]), jpeg([0xc0, frame(300, 200)]).subarray(2)]);
    expect(imagePixels(padded)).toBe(60_000);
  });

  it('does not guess when the size is missing', () => {
    expect(imagePixels(png(1, 1).subarray(0, 23))).toBeUndefined();
    expect(imagePixels(Buffer.from('GIF89a\x10\x27\x02', 'latin1'))).toBeUndefined();
    expect(imagePixels(jpeg([0xe0, Buffer.alloc(20)]))).toBeUndefined();
    expect(imagePixels(Buffer.concat([jpeg([0xe0, Buffer.alloc(4)]), Buffer.alloc(20)]))).toBeUndefined();
    expect(imagePixels(jpeg([0xc0, frame(300, 200)]).subarray(0, 10))).toBeUndefined();
    expect(imagePixels(PDF)).toBeUndefined();
  });
});
