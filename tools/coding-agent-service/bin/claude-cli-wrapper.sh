#!/bin/bash
# Workaround for an SDK + CLI binary interaction bug. When the Node.js SDK
# (@anthropic-ai/claude-agent-sdk) writes a stream-json user message of
# ~146KB or more directly to the CLI's stdin pipe, the CLI's input parser
# fails ("Error parsing streaming input line: ...") and the process exits
# with code 1. Threshold is deterministic; bug reproduces against
# SDK 0.2.117 and 0.2.141 (CLI 2.1.117 and 2.1.141).
#
# Inserting ANY buffered process between the SDK and the CLI fixes it
# (verified with cat / dd / tee). We use `cat` because it's smallest and
# fastest. The buffering re-chunks Node's write into smaller pipe writes
# that the CLI's reader handles correctly.
#
# Configured in lib/engines/claude-code/runQuery.js via the SDK options
# pathToClaudeCodeExecutable and executable.

set -euo pipefail

# Locate the real claude binary in the package's node_modules, one folder up.
SDK_BASE="$(cd "$(dirname "$0")/.." && pwd)/node_modules/@anthropic-ai"
for variant in claude-agent-sdk-linux-x64-musl claude-agent-sdk-linux-x64 claude-agent-sdk-linux-arm64 claude-agent-sdk-linux-arm64-musl; do
  candidate="$SDK_BASE/$variant/claude"
  if [ -x "$candidate" ]; then
    CLAUDE="$candidate"
    break
  fi
done

if [ -z "${CLAUDE:-}" ]; then
  echo "claude-cli-wrapper.sh: no claude binary found under $SDK_BASE/" >&2
  exit 127
fi

exec cat | "$CLAUDE" "$@"
