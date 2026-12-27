#!/bin/bash
# Installs dependencies in Claude Code cloud sessions so typecheck and tests run straight away.
set -euo pipefail

if [ "${CLAUDE_CODE_REMOTE:-}" != "true" ]; then
  exit 0
fi

# The connector needs Node.js 24, which these sessions have, but `node` can be an older one: test/setup-script.test.ts is
# then skipped. CLAUDE_ENV_FILE sets the PATH of the session's commands too.
node24=/opt/node24/bin
if [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 24 ] && [ -x "$node24/node" ]; then
  export PATH="$node24:$PATH"
  echo "export PATH=\"$node24:\$PATH\"" >> "${CLAUDE_ENV_FILE:-/dev/null}"
fi

cd "$CLAUDE_PROJECT_DIR"
# npm install (not ci) reuses the cached node_modules from earlier sessions.
# --ignore-scripts keeps dependencies' install scripts from running; it skips `prepare` too, so build here:
# test/setup-script.test.ts needs dist/.
npm install --no-audit --no-fund --ignore-scripts
npm run build
