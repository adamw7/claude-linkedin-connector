// Puts what converts images next to a bundle: src/linkedin/image-worker.ts, which runs in a thread of its own and so has to be a
// file of its own, and the codecs it loads.
import { copyFile, mkdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { build } from 'esbuild';

/** The packages, for their licenses, and the files the worker looks for by these names. */
export const CODEC_PACKAGES = ['@jsquash/avif', '@jsquash/jpeg', '@jsquash/png', '@jsquash/resize', '@jsquash/webp', 'libheif-js'].map((name) => `node_modules/${name}`);
const CODECS = [
  '@jsquash/avif/codec/dec/avif_dec.wasm',
  '@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm',
  '@jsquash/jpeg/codec/enc/mozjpeg_enc.wasm',
  '@jsquash/png/codec/pkg/squoosh_png_bg.wasm',
  '@jsquash/resize/lib/resize/pkg/squoosh_resize_bg.wasm',
  '@jsquash/webp/codec/dec/webp_dec.wasm',
  // Under the LGPL, which lets anyone replace it: so it isn't bundled.
  'libheif-js/libheif-wasm/libheif.js',
  'libheif-js/libheif-wasm/libheif.wasm',
];

/** Builds the worker as `folder`/image-worker.`extension` with the codecs; `options` are esbuild's. */
export async function addImageWorker(root, folder, extension, options = {}) {
  await mkdir(folder, { recursive: true });
  await build({
    absWorkingDir: root,
    entryPoints: ['src/linkedin/image-worker.ts'],
    outfile: join(folder, `image-worker.${extension}`),
    bundle: true,
    platform: 'node',
    // Also next to a CommonJS bundle, as it waits for the codecs at its top level.
    format: 'esm',
    target: 'node24',
    legalComments: 'inline',
    ...options,
  });
  // Scripts by the name that says they are CommonJS, whatever the package they are now in says.
  for (const path of CODECS) await copyFile(join(root, 'node_modules', path), join(folder, basename(path).replace(/\.js$/, '.cjs')));
}
