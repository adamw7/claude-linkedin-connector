// Turns video.html into the MP4: photographs every frame with Chromium, mixes in the voice and encodes with ffmpeg.
//
// Usage: node docs/demo/render.mjs             writes build/demo.mp4 and build/demo.srt
//        node docs/demo/render.mjs 3 12.5 40   only photographs these seconds, as build/still-<seconds>.png
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';

const { chromium } = createRequire(import.meta.url)('playwright');
const HERE = import.meta.dirname;
const BUILD = join(HERE, 'build');
const FPS = 30;
const read = (file) => JSON.parse(readFileSync(join(HERE, file), 'utf8'));
const data = { recording: read('recording.json'), voice: read('build/voice/voice.json') };

const browser = await chromium.launch();
async function open() {
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error));
  await page.addInitScript((value) => (window.DATA = value), data);
  await page.goto(`file://${join(HERE, 'video.html')}`);
  await page.waitForFunction(() => window.seek, undefined, { timeout: 10_000 }).catch((error) => {
    throw errors[0] ?? error;
  });
  return page;
}

function ffmpeg(args) {
  const result = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`ffmpeg failed: ${result.stderr}`);
}

/** Subtitles from the times of the words: a new one after each sentence, and at a comma or after a few words if it gets long. */
function subtitles({ starts, voice }) {
  const time = (seconds) => new Date(Math.round(seconds * 1000)).toISOString().slice(11, 23).replace('.', ',');
  const cues = [];
  for (const [id, { text, words }] of Object.entries(voice)) {
    let cue;
    text.split(' ').forEach((word, index, all) => {
      cue ??= { from: starts[id] + words[index].start, text: '' };
      cue.text += `${cue.text && ' '}${word}`;
      const long = cue.text.length > 34 && /,$/.test(word) || cue.text.length > 58 && all.length - index > 4;
      if (/[.?]$/.test(word) || long) {
        cues.push({ ...cue, to: starts[id] + words[index].end });
        cue = undefined;
      }
    });
  }
  return cues.map(({ from, to, text }, index) => `${index + 1}\n${time(from)} --> ${time(Math.min(to + 0.25, cues[index + 1]?.from ?? Infinity))}\n${text}\n`).join('\n');
}

const stills = process.argv.slice(2);
if (stills.length > 0) {
  const page = await open();
  for (const still of stills) {
    await page.evaluate((t) => window.seek(t), Number(still));
    await page.screenshot({ path: join(BUILD, `still-${still}.png`) });
  }
  console.log(await page.evaluate(() => JSON.stringify({ duration: window.TIMELINE.duration, starts: window.TIMELINE.starts })));
} else {
  const frames = join(BUILD, 'frames');
  rmSync(frames, { recursive: true, force: true });
  mkdirSync(frames, { recursive: true });
  const pages = await Promise.all(Array.from({ length: Math.min(4, availableParallelism()) }, open));
  const timeline = await pages[0].evaluate(() => window.TIMELINE);
  const count = Math.round(timeline.duration * FPS);
  const file = (frame) => join(frames, `${String(frame).padStart(5, '0')}.png`);
  const share = Math.ceil(count / pages.length);
  await Promise.all(
    pages.map(async (page, worker) => {
      let before;
      for (let frame = worker * share; frame < Math.min(count, (worker + 1) * share); frame++) {
        // A frame that looks like the one before is copied, which is faster.
        const looks = await page.evaluate((t) => (window.seek(t), document.body.outerHTML.replace(/<script[^]*?<\/script>/, '')), frame / FPS);
        if (looks === before) copyFileSync(file(frame - 1), file(frame));
        else await page.screenshot({ path: file(frame) });
        before = looks;
      }
    }),
  );

  writeFileSync(join(BUILD, 'demo.srt'), subtitles(timeline));
  const lines = Object.entries(timeline.starts);
  const mix = lines.map(([, start], index) => `[${index}:a]aresample=48000,adelay=${Math.round(start * 1000)}:all=1[a${index}]`);
  ffmpeg([
    ...lines.flatMap(([id]) => ['-i', join(BUILD, 'voice', `${id}.wav`)]),
    '-filter_complex',
    `${mix.join(';')};${lines.map((_, index) => `[a${index}]`).join('')}amix=${lines.length}:normalize=0,highpass=f=70,loudnorm=I=-16:TP=-1.5:LRA=11,apad[voice]`,
    '-map', '[voice]', '-ar', '48000', '-ac', '2', '-t', String(count / FPS), join(BUILD, 'voice.wav'),
  ]);
  ffmpeg([
    '-framerate', String(FPS), '-i', join(frames, '%05d.png'), '-i', join(BUILD, 'voice.wav'), '-i', join(BUILD, 'demo.srt'),
    '-map', '0:v', '-map', '1:a', '-map', '2:s',
    '-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
    '-c:v', 'libx264', '-preset', 'slow', '-tune', 'animation', '-crf', '18', '-c:a', 'aac', '-b:a', '160k',
    '-c:s', 'mov_text', '-metadata:s:s:0', 'language=eng', '-disposition:s:0', '0', '-metadata', 'title=LinkedIn connector for Claude',
    '-movflags', '+faststart', join(BUILD, 'demo.mp4'),
  ]);
  console.log(`Wrote build/demo.mp4: ${(count / FPS).toFixed(1)} seconds.`);
}
await browser.close();
