#!/usr/bin/env bash
# After a release: what users now get is what was audited. Usage: verify-release.sh X.Y.Z
set -uo pipefail
v="${1:?usage: verify-release.sh X.Y.Z}"
here="$(cd "$(dirname "$0")" && pwd)"
cd "$(git -C "$here" rev-parse --show-toplevel)" || exit 1
slug="$(node -p 'require("./package.json").repository.url.match(/github\.com\/(.+?)(\.git)?$/)[1]')"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
bad=0
check() { # check NAME ACTUAL EXPECTED
  if [ "$2" = "$3" ]; then echo "ok   $1: $2"; else echo "FAIL $1: \"$2\", not \"$3\""; bad=1; fi
}
json() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const [,path]=process.argv;console.log(path.split("|").reduce((o,k)=>o?.[k],JSON.parse(s))??"")})' "$1"; }

git fetch -q --tags origin || exit 1
check 'npm latest' "$(npm view gatelocal dist-tags.latest --prefer-online)" "$v"
sha="$(git ls-remote origin "refs/tags/v$v^{}" "refs/tags/v$v" | tail -1 | cut -f1)"
[ -n "$sha" ] || { echo "FAIL no tag v$v on origin"; exit 1; }
git merge-base --is-ancestor "$sha" origin/main; check 'tag is on main' "$?" 0
check 'version at the tag' "$(git show "$sha:package.json" | json version)" "$v"
integrity="$(npm view "gatelocal@$v" dist.integrity)"
for ref in "$sha" origin/main; do
  check "plugin.json at ${ref:0:11}" "$(git show "$ref:plugins/gatelocal/.claude-plugin/plugin.json" | json version)" "$v"
  check "plugin lockfile at ${ref:0:11}" "$(git show "$ref:plugins/gatelocal/package-lock.json" | json 'packages|node_modules/gatelocal|integrity')" "$integrity"
done
# The published files are the files of the tag.
mkdir "$work/npm" "$work/tag" "$work/packed"
npm pack --silent "gatelocal@$v" --pack-destination "$work" > /dev/null && tar -xzf "$work/gatelocal-$v.tgz" -C "$work/npm"
git archive "$sha" | tar -x -C "$work/tag"
(cd "$work/tag" && npm pack --silent --ignore-scripts --pack-destination "$work/packed" > /dev/null) && mkdir "$work/fromtag" && tar -xzf "$work/packed/gatelocal-$v.tgz" -C "$work/fromtag"
diff -r "$work/npm" "$work/fromtag"; check 'npm package equals the tag' "$?" 0
check 'GitHub latest release' "$(gh release view --repo "$slug" --json tagName --jq .tagName)" "v$v"
check 'CI on the tagged commit' "$(gh run list --repo "$slug" --commit "$sha" --json conclusion --jq '[.[].conclusion] | unique | join(",")')" success
curl -fsS "https://github.com/marketplace/actions/gatelocal" -o "$work/marketplace" && grep -qF "v$v" "$work/marketplace"; check 'Marketplace shows the version' "$?" 0
bash "$here/tarball.sh" "gatelocal@$v" || bad=1
[ "$bad" = 0 ] && echo "RELEASE $v VERIFIED"
exit "$bad"
