#!/usr/bin/env bash
# The main commands on the oldest Node.js that package.json promises, which vitest does not run on.
set -euo pipefail
gatelocal="$(cd "$(dirname "$0")/.." && pwd)/bin/gatelocal.mjs"
repo="$(mktemp -d)"
trap 'rm -rf "$repo"' EXIT
cd "$repo"
git init -q
git config user.name smoke
git config user.email smoke@localhost
cat > gatelocal.yml <<'RULES'
version: 1
rules:
  - { id: no-fixme, kind: forbid-added-pattern, files: ['**/*.ts'], pattern: FIXME, message: No FIXME, source: 'AGENTS.md:1' }
  - { id: no-jobs, kind: forbid-import, files: ['src/**'], targets: ['jobs/**'], message: No jobs here, source: 'AGENTS.md:1' }
RULES
echo 'Never leave FIXME.' > AGENTS.md
mkdir src
echo '{}' > src/data.json
git add -A
git commit -qm start

# An import of a file that is not source code must not stop the hook.
write() {
  printf '{"cwd":"%s","tool_name":"Write","tool_input":{"file_path":"%s/src/a.ts","content":"%s"}}' "$repo" "$repo" "$1" |
    node "$gatelocal" hook --mode rules
}
write "import d from './data.json';"
if write '// FIXME' | grep -q '"deny"'; then :; else echo 'smoke: a FIXME was not denied' >&2; exit 1; fi

printf "import d from './data.json';\n" > src/a.ts
git add -A
node "$gatelocal" check
git commit -qm second
node "$gatelocal" check --commit HEAD
node "$gatelocal" check --base HEAD~1 --format sarif > /dev/null
node "$gatelocal" coverage --strict --base HEAD~1
node "$gatelocal" weaken --base HEAD~1
node "$gatelocal" test
node "$gatelocal" baseline > /dev/null
node "$gatelocal" stats
node "$gatelocal" report
