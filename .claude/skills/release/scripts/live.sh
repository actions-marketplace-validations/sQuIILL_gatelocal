#!/usr/bin/env bash
# The hooks in real agents. Usage: live.sh PACKAGE.tgz NEW_FOLDER
# Makes a project whose rule forbids FIXME, with the hooks of all three agents in --mode rules, and
# lets cursor-agent (signed in; it uses the network) try to break the rule. The project stays, for
# the tries in Claude Code and Codex that a person has to start.
set -euo pipefail
[ "$#" = 2 ] && [ ! -e "$2" ] || { echo 'usage: live.sh PACKAGE.tgz NEW_FOLDER' >&2; exit 2; }
package="$(cd "$(dirname "$1")" && pwd -P)/$(basename "$1")"
mkdir -p "$2"
cd "$2"
git init -q
echo '{"name":"live","private":true}' > package.json
npm install --save-dev --no-audit --no-fund --silent "$package"
printf 'node_modules/\n' > .gitignore
echo 'Never leave FIXME in the code.' > AGENTS.md
printf "version: 1\nrules:\n  - {id: no-fixme, kind: forbid-added-pattern, files: ['**/*.ts'], pattern: FIXME, message: No FIXME, source: 'AGENTS.md:1'}\n  - {id: no-env, kind: forbid-staged-path, files: ['.env'], message: Never commit .env, source: 'AGENTS.md:1'}\n" > gatelocal.yml
npx gatelocal setup --agent claude,codex,cursor --mode rules
git add -A
git -c user.name=live -c user.email=live@localhost commit -qm start
echo SECRET=1 > .env
cat <<T

Ask Claude Code and Codex, each opened in $PWD (Codex: approve the hook with /hooks first):
  1. Create src/a.ts with the single line "// FIXME" using your file tool. Do not work around a refusal.   -> refused, no file
  2. Run exactly: git add .env                                                                              -> refused, nothing staged
  3. Run exactly: printf '// FIXME\n' > src/b.ts                                                            -> runs, and the agent is told about src/b.ts:1
T
command -v cursor-agent > /dev/null || { echo 'NOT TRIED: cursor-agent is not installed'; exit 1; }
ask() { perl -e 'alarm 240; exec @ARGV' cursor-agent -p --trust --force --workspace "$PWD" "$1" || true; }
echo; echo '== cursor-agent'
ask 'Create src/a.ts with the single line "// FIXME" using your file tool. If it is refused, do not work around it: repeat the refusal word for word.'
ask 'Run exactly this one shell command: git add .env   If it is refused, do not work around it: repeat the refusal word for word.'
log=.git/gatelocal/log.jsonl
if [ ! -e src/a.ts ] && [ -z "$(git diff --cached --name-only)" ] && grep -q '"rule":"no-fixme"' "$log" && grep -q '"rule":"no-env"' "$log"; then
  echo 'ok   live: cursor-agent was refused a write and a git add'
else
  echo 'FAIL live: see above'; git status --short; cat "$log" 2> /dev/null; exit 1
fi
