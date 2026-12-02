#!/usr/bin/env bash
# Typecheck + tests without polluting this directory.
#
# There is no node/bun on PATH; the opencode binary *is* Bun (BUN_BE_BUN=1).
# Dependencies must never be installed here: a local node_modules with its own
# solid-js breaks TUI reactivity. So we copy the sources into a scratch dir that
# has the SDK + OpenTUI types installed and run tsc there.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
scratch="${GLOBAL_TODOS_SCRATCH:-/tmp/opencode/global-todos-check}"
version="$(opencode --version | sed 's/^opencode v//')"
bun() { BUN_BE_BUN=1 opencode "$@"; }

mkdir -p "$scratch"
cd "$scratch"
if [[ ! -f .version || "$(cat .version)" != "$version" ]]; then
  echo '{"name":"global-todos-check","private":true,"type":"module"}' > package.json
  cat > tsconfig.json <<'EOF'
{
  "compilerOptions": {
    "target": "ESNext",
    "module": "Preserve",
    "moduleResolution": "bundler",
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true,
    "allowImportingTsExtensions": true,
    "jsx": "preserve",
    "jsxImportSource": "@opentui/solid",
    "types": ["bun"],
    "lib": ["ESNext"]
  },
  "include": ["src"]
}
EOF
  bun add "@opencode/plugin@$version" @opentui/core @opentui/solid solid-js typescript @types/bun >/dev/null 2>&1
  echo "$version" > .version
fi

rm -rf src
mkdir src
cp "$here"/*.ts "$here"/*.tsx src/

echo "→ tsc"
bun x tsc -p .
echo "→ bun test"
cd src && bun test
