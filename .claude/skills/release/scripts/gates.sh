#!/usr/bin/env bash
# Every check of a release candidate that needs no judgement, on the commit HEAD.
#   gates.sh LAST_TAG [--accept REGEX]... REPO...
# REPO: checked-out git repositories to try real history and paths on; they are only read.
# Prints the size of the release first. Ends with "GATES PASSED <sha>" or "GATES FAILED: names".
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
top="$(git -C "$here" rev-parse --show-toplevel)"
last="${1:?usage: gates.sh LAST_TAG [--accept REGEX]... REPO...}"; shift
accept=()
while [ "${1:-}" = --accept ]; do accept+=(--accept "$2"); shift 2; done
[ "$#" -gt 0 ] || { echo 'gates: name at least one repository besides this one' >&2; exit 2; }
repos=()
for r in "$@"; do repos+=("$(cd "$r" && git rev-parse --show-toplevel)") || exit 2; done
cd "$top" || exit 2
git rev-parse -q --verify "$last^{commit}" > /dev/null || { echo "gates: no tag $last" >&2; exit 2; }
[ -z "$(git status --porcelain)" ] || { echo 'gates: commit or remove your changes first; the checks run on HEAD' >&2; exit 2; }
sha="$(git rev-parse HEAD)"

lines="$(git diff --numstat "$last" HEAD -- src bin plugins/gatelocal/scripts action.yml .pre-commit-hooks.yaml | awk '{n += $1 + $2} END {print n + 0}')"
risky="$(git diff --name-only "$last" HEAD -- src/hook.ts src/shell.ts src/shellwrites.ts src/diff.ts src/patch.ts src/setup.ts src/agents.ts bin action.yml .pre-commit-hooks.yaml plugins/gatelocal/scripts plugins/gatelocal/hooks package-lock.json | tr '\n' ' ')"
if [ "$lines" -le 100 ] && [ -z "$risky" ]; then size=SMALL; else size=FULL; fi
echo "SIZE $size: $lines changed lines of shipped code since $last${risky:+; risky files: $risky}"

failed=()
# private-packs/ is not in git; its names must not be in git either.
no_private_names() {
  local found=0 file name
  for file in private-packs/*.yml; do
    [ -e "$file" ] || { echo 'no private-packs/ here: names not checked'; return 0; }
    name="$(basename "$file")"
    git grep -iIl -e "${name%%.*}" HEAD && found=1
  done
  return "$found"
}
gate() { # gate NAME command...
  local name="$1" started=$SECONDS; shift
  echo "== $name"
  if "$@"; then echo "PASS $name ($((SECONDS - started)) s)"; else echo "FAIL $name ($((SECONDS - started)) s)"; failed+=("$name"); fi
}
gate private-names no_private_names
gate typecheck npm run --silent typecheck
gate tests npm test --silent
gate self-check npm run --silent gatelocal -- check --base "$last"
gate weaken npm run --silent gatelocal -- weaken --base "$last"
gate coverage npm run --silent gatelocal -- coverage --strict
gate packs npm run --silent eval:packs
gate history npx tsx "$here/history.mts" "$top" "${repos[@]}"
gate stress npx tsx "$here/stress.mts" --seconds 120 "$top" "${repos[@]}"
gate tarball bash "$here/tarball.sh"
gate differential npx tsx "$here/differential.mts" --old "$last" ${accept[@]+"${accept[@]}"} "$top" "${repos[@]}"
[ "$(git rev-parse HEAD)" = "$sha" ] && [ -z "$(git status --porcelain)" ] || failed+=('the repository changed meanwhile')
if [ "${#failed[@]}" -eq 0 ]; then echo "GATES PASSED $sha"; else printf 'GATES FAILED:'; printf ' %s;' "${failed[@]}"; echo; exit 1; fi
