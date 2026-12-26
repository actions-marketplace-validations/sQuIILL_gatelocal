#!/usr/bin/env bash
# Installs the package the way a user gets it and runs what the README says.
#   tarball.sh                    packs HEAD; keeps the file and prints its path, to publish that very file
#   tarball.sh gatelocal@X.Y.Z    the published version (a path to a .tgz works too)
set -euo pipefail
top="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
work="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "$work"' EXIT
fail() { echo "FAIL tarball: $*" >&2; exit 1; }
# Runs a command and checks its exit code: want CODE command...
want() {
  local code=0 expected="$1"; shift
  "$@" > "$work/out" 2>&1 || code=$?
  [ "$code" = "$expected" ] || { cat "$work/out" >&2; fail "exit $code, not $expected: $*"; }
}
has() { grep -qF -- "$1" "$work/out" || { cat "$work/out" >&2; fail "no \"$1\" in the output of $2"; }; }

mkdir "$work/source"
git -C "$top" archive HEAD | tar -x -C "$work/source"
package="${1:-}"
if [ -z "$package" ]; then
  keep="${TMPDIR:-/tmp}/gatelocal-release/$(git -C "$top" rev-parse HEAD)-package"
  mkdir -p "$keep"
  package="$(cd "$keep" && pwd -P)/$(cd "$work/source" && npm pack --silent --ignore-scripts --pack-destination "$keep")"
  tar -tzf "$package" | grep -vE '^package/(bin/|src/|package\.json$|README\.md$|LICENSE$)' && fail 'files that do not belong in the package'
  tar -tzf "$package" | grep -q '^package/src/eval\.ts$' && fail 'src/eval.ts starts git clone and must stay out'
elif [ -f "$package" ]; then
  package="$(cd "$(dirname "$package")" && pwd -P)/$(basename "$package")"
fi

# A folder name with a space and letters outside ASCII.
project="$work/zażółć project"
mkdir -p "$project/src"
cd "$project"
export HOME="$work/home" npm_config_cache="${npm_config_cache:-$(npm config get cache)}"
mkdir "$HOME"
git config --global user.name smoke
git config --global user.email smoke@localhost
git config --global init.defaultBranch main
unset CLAUDE_PROJECT_DIR CI
git init -q
echo '{"name":"smoke","private":true}' > package.json
want 0 npm install --save-dev --no-audit --no-fund "$package"
version="$(node -p 'require("./node_modules/gatelocal/package.json").version')"
echo node_modules/ > .gitignore
echo 'Never leave FIXME in the code.' > AGENTS.md
cat > gatelocal.yml <<'Y'
version: 1
rules:
  - id: no-fixme
    kind: forbid-added-pattern
    message: No FIXME
    source: AGENTS.md:1
    files: ['**/*.ts']
    pattern: FIXME
    tests:
      - expect: fail
        files: [{ path: a.ts, add: ['// FIXME'] }]
Y
echo 'export const a = 1;' > src/a.ts
git add -A
want 0 npx gatelocal check
git commit -qm start
want 0 npx gatelocal --help
for command in 'test' 'coverage --strict' 'coverage --strict --base HEAD' 'weaken --base HEAD' 'check --commit HEAD' 'check --base HEAD --format sarif' 'backtest --since 2020-01-01' 'baseline' 'stats' 'report'; do
  # shellcheck disable=SC2086
  want 0 npx gatelocal $command
done
rm -f backtest.tsv gatelocal.baseline.json

# The hook entries as `setup` writes them, each run by a shell from a subfolder, as the agents do.
want 0 npx gatelocal setup --agent claude,codex,cursor --mode rules
cat > "$work/hooks.mjs" <<'J'
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
const cwd = process.cwd();
const content = '// FIXME\n';
const events = {
  '.claude/settings.json': ['PreToolUse', { cwd, hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: `${cwd}/src/b.ts`, content } }, `${cwd}/src`],
  '.codex/hooks.json': ['PreToolUse', { cwd, hook_event_name: 'PreToolUse', tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Add File: src/b.ts\n+// FIXME\n*** End Patch' } }, `${cwd}/src`],
  '.cursor/hooks.json': ['preToolUse', { workspace_roots: [cwd], hook_event_name: 'preToolUse', tool_name: 'Write', tool_input: { file_path: `${cwd}/src/b.ts`, content } }, cwd],
};
for (const [file, [name, event, from]] of Object.entries(events)) {
  const entry = JSON.parse(readFileSync(file, 'utf8')).hooks[name][0];
  const command = entry.command ?? entry.hooks[0].command;
  const run = spawnSync(command, { shell: true, cwd: from, input: JSON.stringify(event), encoding: 'utf8', timeout: 30_000 });
  if (run.status !== 0 || !run.stdout.includes('"deny"') || !run.stdout.includes('AGENTS.md:1')) {
    console.error(`${file}: a forbidden write was not denied (exit ${run.status})\n${command}\n${run.stdout}${run.stderr}`);
    process.exit(1);
  }
}
J
want 0 node "$work/hooks.mjs"

# The README's pre-commit hook, without --report-only.
printf '#!/bin/sh\nexec ./node_modules/.bin/gatelocal check\n' > .git/hooks/pre-commit
chmod +x .git/hooks/pre-commit
echo '// FIXME' > src/b.ts
git add -A
want 1 git commit -m 'breaks the rule'
has 'src/b.ts:1' 'the pre-commit hook'
echo '// fine' > src/b.ts
git add -A
want 0 git commit -m 'keeps the rule'

# The plugin with this package as its installed dependency: silent without rules, logging with them.
cp -R "$work/source/plugins/gatelocal" "$work/plugin"
(cd "$work/plugin" && npm install --no-save --ignore-scripts --no-audit --no-fund "$package" > /dev/null)
plugin() {
  printf '{"cwd":"%s","hook_event_name":"PreToolUse","tool_name":"Write","tool_use_id":"1","tool_input":{"file_path":"%s/c.ts","content":"// FIXME"}}' "$1" "$1" | node "$work/plugin/scripts/run-hook.mjs"
}
mkdir "$work/other" && git init -q "$work/other"
want 0 plugin "$work/other"
[ ! -s "$work/out" ] || fail 'the plugin says something in a project without rules'
rm -f .git/gatelocal/log.jsonl
want 0 plugin "$project"
grep -q '"ref":"hook:Write"' .git/gatelocal/log.jsonl || fail 'the plugin logged nothing'
echo "ok   tarball: gatelocal $version works installed: $package"
