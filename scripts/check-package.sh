#!/usr/bin/env bash
# Install the given tarball and check its public JavaScript and TypeScript exports.
set -euo pipefail

tarball="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
tools_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../node_modules" && pwd)"

# Install outside the repository, so a missing dependency can't resolve from its node_modules.
install_dir="$(mktemp -d "${TMPDIR:-/tmp}/apple-home-connect-install.XXXXXX")"
trap 'rm -rf "$install_dir"' EXIT
cd "$install_dir"
npm init --yes >/dev/null
npm install --ignore-scripts --no-audit --no-fund "$tarball"
cat > consumer.mts <<'EOF'
export type { Keys, Link, Player } from '@meetsanctum/apple-home-connect';
EOF
"$tools_dir/.bin/tsc" --noEmit --strict --target ES2023 --module Node16 \
  --typeRoots "$tools_dir/@types" --types node consumer.mts

node --input-type=module -e '
  const library = await import("@meetsanctum/apple-home-connect");
  const names = [
    "pairAirPlay", "pairCompanion", "connectCompanion", "connectPlayer",
    "createRecording", "scrub", "AppleHomeError", "PairingLost", "WrongCode",
  ];
  const missing = names.filter(name => typeof library[name] !== "function");
  if (missing.length > 0) {
    console.error(`::error::The installed package doesn'"'"'t export ${missing.join(", ")}`);
    process.exit(1);
  }
'
echo "The installed package exports the expected JavaScript and types"
