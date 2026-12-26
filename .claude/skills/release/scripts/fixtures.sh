#!/usr/bin/env bash
# Builds one small repository per unusual situation in DIR. Usage: fixtures.sh DIR
# To cover a defect that a release check missed, add its repository here.
set -euo pipefail
mkdir -p "$1/home"
cd "$1"
D="$PWD"
export HOME="$D/home" GIT_CONFIG_NOSYSTEM=1 GIT_AUTHOR_DATE=2026-01-05T10:00:00Z GIT_COMMITTER_DATE=2026-01-05T10:00:00Z
git config --global user.name a
git config --global user.email a@localhost
git config --global init.defaultBranch main
git config --global protocol.file.allow always

rules() {
  cat > gatelocal.yml <<'Y'
version: 1
prose: [AGENTS.md:2]
rules:
  - {id: imp, kind: forbid-import, files: ['**'], modules: ['node:*','axios'], targets: ['**/secret/**'], message: m, source: 'AGENTS.md:1', level: enforce}
  - {id: tr, kind: forbid-import, files: ['**/*.ts'], targets: ['**/secret/**'], transitive: true, message: m, source: 'AGENTS.md:1', level: warn}
  - {id: pat, kind: forbid-added-pattern, files: ['**'], allow: ['gatelocal*.yml'], pattern: 'TODO', message: m, source: 'AGENTS.md:3', level: enforce}
  - {id: first, kind: forbid-added-pattern, files: ['**/*.txt'], pattern: '^start', message: m, source: 'AGENTS.md:1', level: warn}
  - {id: st, kind: forbid-staged-path, files: ['**/*.key','vend/**','mig/**'], on: [added, modified, renamed, copied, type_changed], message: m, source: 'AGENTS.md:1', level: enforce}
  - {id: del, kind: forbid-staged-path, files: ['mig/**'], on: [modified, deleted, renamed], message: m, source: 'AGENTS.md:1', level: warn}
  - {id: co, kind: require-companion, files: ['src/*.ts'], companions: ['tests/{stem}.test.ts'], message: m, source: 'AGENTS.md:1', level: warn}
  - {id: al, kind: require-alongside, files: ['**/*.ts'], when: 'fetch', require: 'timeout', message: m, source: 'AGENTS.md:1', level: warn}
Y
}
commit() { git add -A && git commit -qm "$1"; }
# A repository with a first commit; the shell is left inside it.
base() {
  git init -q "$1" && cd "$1" && rules
  printf 'Never import axios.\nAlways be nice.\nNever use TODO in `src/a.ts`.\n' > AGENTS.md
  mkdir -p src/secret tests mig vend
  echo 'export const s=1' > src/secret/s.ts
  echo "import './b'" > src/a.ts
  echo "import './secret/s'" > src/b.ts
  echo '{"a":1}' > src/data.json
  echo 1 > mig/1.sql; echo v > vend/v.js; seq 1 40 > src/long.txt; printf 'x\0y' > src/pic.png
  commit init
}
# Changes of every awkward sort, staged.
fill() {
  echo "import axios from 'axios'; // TODO" >> src/a.ts
  echo "import './b'; import d from './data.json'" > src/c.ts
  printf 'start\r\nTODO\r\n' > crlf.txt
  printf '\xef\xbb\xbfstart TODO\n' > bom.txt
  printf 'start TODO\n' | iconv -t UTF-16 > u16.txt
  printf 'start TODO\n' | iconv -t UTF-16LE > u16.strings
  echo k > a.key
  echo 'fetch() // TODO' > 'sp ace ż"q.ts'
  printf TODO > "$(printf 'tab\there.txt')"; printf TODO > '[id].ts'; echo TODO > -d.txt
  ln -sf src/a.ts link.ts; ln -sf TODO dang
  printf 'x\0TODO\n' > bin.dat; printf 'x\0TODO\n' > src/nul.ts
  printf 'TODO\n+++ x\n--- y\n' > pp.txt
  echo 'a.dat -diff' > .gitattributes; echo TODO > a.dat
  git add -A
}
(base plain; fill)
(base clean)
# Rewritten with the same bytes: modified for git's index, unchanged for everyone else.
(base touched; for f in src/a.ts mig/1.sql vend/v.js src/pic.png; do cp "$f" "$f.new"; mv "$f.new" "$f"; touch -t 203001010000 "$f"; done)
(base unstaged; fill; git reset -q)
(base committed; fill; git commit -qm second; git mv mig/1.sql src/1.sql; git mv src/b.ts src/bb.ts; echo TODO >> src/bb.ts; git rm -q vend/v.js; commit third
 git checkout -q -b feat HEAD~1; echo TODO > f.txt; commit feat)
(git init -q unborn; cd unborn; cp ../plain/gatelocal.yml ../plain/AGENTS.md .; mkdir src; fill)
(git clone -q --bare committed bare.git)
(cd committed; git worktree add -q -b w2 ../worktree; cd ../worktree; fill)
(git clone -q --depth 1 "file://$D/committed" shallow; cd shallow; fill)
(base super; git submodule add -q "$D/committed" sub; fill; cd sub; echo TODO >> src/a.ts; git add -A)
(base nested; (base inner; fill); echo TODO > o.txt; git add o.txt)
(base conflict; git checkout -q -b o; echo 'TODO o' > src/a.ts; commit o; git checkout -q main; echo 'main TODO' > src/a.ts; echo n > z.key; commit m; git merge o > /dev/null 2>&1 || true)
(base merged; git checkout -q -b o; echo TODO > o.txt; commit o; git checkout -q main; echo TODO > m.txt; commit m; git merge -q -m mm o)
(git init -q --object-format=sha256 sha256; cd sha256; cp ../plain/gatelocal.yml ../plain/AGENTS.md .; mkdir src; commit i; fill)
(base linkedrules; mkdir cfg; mv gatelocal.yml cfg/r.yml; ln -s cfg/r.yml gatelocal.yml; mv AGENTS.md CLAUDE.md; ln -s CLAUDE.md AGENTS.md; commit sym; fill)
(base settings; for s in 'diff.mnemonicPrefix true' 'diff.noprefix true' 'diff.renames copies' 'core.autocrlf true' 'diff.external /usr/bin/false' 'color.ui always' 'diff.context 9' 'diff.interHunkContext 9' 'diff.relative true' 'status.showUntrackedFiles no'; do git config "${s% *}" "${s#* }"; done; fill 2> /dev/null)
(base many; for i in $(seq 1 200); do echo TODO > "src/f$i.ts"; done; git add -A)
(base 'sp ace'; fill)
(base unreadable; fill; echo TODO > noread.txt)
(base broken; echo '  - {id: x' >> gatelocal.yml)
(base norules; git rm -q --cached gatelocal.yml; rm gatelocal.yml; fill)
mkdir notgit; echo TODO > notgit/x.txt

# What random `git add` lines run in: a rule that reports every path, and nothing committed since.
mkdir staging && cd staging && git init -q r && cd r
catchall() { printf "version: 1\nrules:\n  - {id: %s, kind: forbid-staged-path, files: ['**'], on: [added, modified, deleted, renamed, copied, type_changed], message: m, source: 'A.md:1'}\n" "$1" > gatelocal.yml; echo x > A.md; }
catchall staged
mkdir -p src/deep 'a b' dist '(auth)' lib .hid 'x{y}'
for f in src/a.ts src/b.ts src/t.ts src/deep/c.ts 'a b/s p.ts' '(auth)/p.ts' lib/l.js .hid/h.ts top.md .env.example 'x{y}/z.ts' 'br[1].ts' 'star*.ts' -dash.ts 'q?.ts' README.md '!bang.ts' "it's.ts"; do echo 1 > "./$f"; done
printf 'dist/\n*.log\n.env\n' > .gitignore; echo plain > plain; printf 'x\0y' > src/pic.png
ln -s src lnk; ln -s nowhere dang
commit i
for f in src/a.ts lib/l.js 'a b/s p.ts' README.md 'br[1].ts' 'q?.ts' '!bang.ts'; do echo 2 >> "$f"; done
rm src/b.ts; touch -t 203001010000 src/t.ts src/pic.png lib
for f in src/new.ts .env dist/o.js src/x.log 'a b/n w.ts' src/deep/secret.key lib/.dot '(auth)/new.ts' 'x{y}/n.ts' ./-n.ts br1.ts '#h.ts' żółć.ts; do echo n > "$f"; done
for q in nest nestr ../other; do git init -q "$q"; (cd "$q"; [ "$q" = nest ] || catchall nested; echo n > f.ts; commit n; echo z >> f.ts; echo o > o.ts); done
# `git` that notes how each call ended, for the runs that show what a shell line stages.
mkdir "$D/watched"
printf '#!/bin/bash\n"%s" "$@"\ncode=$?\necho $code >> "$GIT_CALLS"\nexit $code\n' "$(command -v git)" > "$D/watched/git"
chmod +x "$D/watched/git"
# Programs a random line may name and some machines lack; `sudo` must not be the real one.
mkdir "$D/bin"
printf '#!/bin/bash\n[[ $1 == -n ]] && shift\nexec "$@"\n' > "$D/bin/sudo"
printf '#!/bin/bash\nwhile [[ $1 == -* ]]; do [[ $1 == -s || $1 == -k ]] && shift; shift; done\nshift\nexec "$@"\n' > "$D/bin/timeout"
chmod +x "$D/bin/"*
