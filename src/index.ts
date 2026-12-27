#!/usr/bin/env node
import { NAME } from './version.js';

// Loads the CLI only now, not with an import statement: Node.js versions that lack something it uses would end with a stack
// trace before any of this ran, `setup` and its own check of the version included. Older ones that can load it may go on.
import('./cli.js').catch((error: unknown) => {
  const { node } = process.versions;
  if (Number(node.split('.')[0]) >= 24) throw error;
  process.stderr.write(
    `[${NAME}] Node.js 24 or later is required; you have ${node}. Install the LTS release from https://nodejs.org ` +
      '(or run `nvm install 24` if you use nvm), then run this again, or restart Claude if it started this.\n',
  );
  process.exitCode = 1;
});
