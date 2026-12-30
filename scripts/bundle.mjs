// Bundles the CLI and all dependencies into one file for the Claude Desktop extension (.mcpb).
import { copyFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { addImageWorker } from './image-worker.mjs';

await build({
  entryPoints: ['src/index.ts'],
  outfile: 'mcpb/server/index.cjs',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node24',
  // CommonJS has no import.meta.
  define: { 'import.meta.dirname': '__dirname' },
  legalComments: 'inline',
  logLevel: 'info',
});
await addImageWorker(process.cwd(), 'mcpb/server', 'mjs');
await copyFile('LICENSE', 'mcpb/LICENSE');
await copyFile('node_modules/libheif-js/LICENSE', 'mcpb/server/libheif-LICENSE');
