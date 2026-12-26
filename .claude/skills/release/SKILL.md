---
name: release
description: Audit and release a new GateLocal version. Use whenever the user asks to release, publish, tag, bump or "wydaj" a version, or asks whether the code is ready for one. Nothing is published before every gate here has passed on one commit.
---

# Release GateLocal

An npm version cannot be replaced, and `main` is what plugin users install. So find the defects
before step 5, and do not answer a defect with one more patch release.

`S=.claude/skills/release/scripts`, `LAST` = the newest release tag, `X.Y.Z` = the new version.
`REPOS` = two or more checked-out repositories to test on; ask the user which, and prefer their
own large ones. The scripts only read them. Never write their names or paths into this repository,
a commit, a pull request or release notes.

Never say that everything is found. Say which gates passed, on which commit, and what was not tried.

## 1. Freeze

1. List what goes in. From here on nothing else does; new ideas wait for the next version.
2. Everything committed on a branch, pushed, CI green. Work in this order; a gate that fails stops
   the release until step 4 says otherwise.

## 2. Gates without judgement (about 12 minutes, in the background)

```bash
bash $S/gates.sh LAST REPOS...
```

Expected last line: `GATES PASSED <sha>`, where `<sha>` is `git rev-parse HEAD`.

- The first line says `SIZE SMALL` or `SIZE FULL`. The size, not the version number, decides how
  much audit follows: 0.6.1 was called a patch and changed 1600 lines.
- `differential` compares with `LAST`. Read every `CHANGED` group: it is either wanted, and then in
  the release notes, or a defect. `WORSE` fails the gate; pass
  `--accept REGEX` for an intended refusal or a known issue, and only for one that is in the release notes. When an intended
  addition to the output repeats in every group, run `differential.mts` once more with `--ignore REGEX`.
- `stress` prints a seed; repeat a failure with `--seed N`.

`SIZE FULL` also needs the hooks in real agents, with the package that `tarball` printed:

```bash
bash $S/live.sh PACKAGE.tgz NEW_FOLDER      # expected: ok   live: cursor-agent was refused ...
```

It prints three requests for Claude Code and Codex. Ask the user to make them (Claude Code needs
their login, Codex their approval in `/hooks`). What the user skips is written in the release notes
as not tried in that agent.

## 3. Audit by agents that did not write the code

Start them in parallel on the commit that passed step 2, each new, on Opus, each with its brief
from [briefs.md](briefs.md) unchanged. Do not tell them what you think of the code.

| Size | First round | Every later round |
| --- | --- | --- |
| SMALL | REGRESSION | VERIFY |
| FULL | ADVERSARY, REGRESSION, NEW USER, CLAIMS | VERIFY and REGRESSION |

Reproduce each finding yourself before you count it. Then sort it:

**Blocks the release**, always:
- code of a checked repository or a pull request runs, or a file of the machine is disclosed;
- a hang, or a hook call over 10 s on a repository of ordinary size;
- a file of the user is damaged, or their agent configuration is written wrongly;
- a step of the README does not work as written.

**Blocks when `LAST` did not have it** (try it on `LAST`; `node "$TMPDIR"/gatelocal-release/<sha of LAST>/bin/gatelocal.mjs`):
- a crash, a false denial or false finding, or a missed finding the README promises.

**Known issue**, everything else, and the two kinds above when `LAST` has them too and the fix is
not a few lines. It goes in the release notes under "Known issues": what happens, when, what to do instead.

Done when one round, with step 2 passed on the same commit, reports nothing that blocks, and no
file under `src/`, `bin/`, `plugins/gatelocal/`, `action.yml` or `.pre-commit-hooks.yaml` changed since.
One changed line there means step 2 and one more round.

## 4. Fixing without breaking

Almost every fix round of 0.6.1 added a defect. So:

1. After round 1 fix only what blocks. The rest is a known issue, however easy it looks.
2. First a failing test in `tests/regressions.test.ts`. If a script of step 2 should have caught
   it, add the case there too (a repository in `fixtures.sh`, a token in `stress.mts`).
3. The smallest change, one defect per commit. No tidying, no wider matching "while here".
4. Before committing, answer for each changed line: missing file, a file where a folder is expected,
   no access, a link, a folder outside git, an empty or huge input, Node.js 20.6, a file only
   touched. A new regex, loop or git call per file also gets
   `npx tsx $S/stress.mts --ref . --seconds 60 REPOS`.
5. Collect all fixes of a round, then run step 2 once, then the next round of step 3.
6. The same function needs a second fix: stop patching it. Put back what `LAST` did, or redesign it
   with a table of cases that the user has seen.
7. Round 3 still finds something that blocks: stop. Show the user the list and two choices: take
   the feature out of this version, or postpone the release. Do not start round 4 on your own.

## 5. Publish

Write the release notes first: New, Fixed, Changed behaviour, Known issues, Not tried. Show them to
the user with the audited sha and the results of steps 2 and 3, and ask for a yes to publish X.Y.Z.
A request to release given before the audit is not that yes.

1. `git switch -c release/X.Y.Z`, then `npm version X.Y.Z --no-git-tag-version`; the same version in
   the README (three pins), `plugins/gatelocal/.claude-plugin/plugin.json` and
   `plugins/gatelocal/package.json`. Commit "Bump to X.Y.Z". Do not push: the plugin's lockfile
   cannot exist yet, and `main` with a version npm lacks breaks the plugin for everybody.
2. `git diff <audited sha> HEAD --stat -- src bin action.yml .pre-commit-hooks.yaml plugins/gatelocal/scripts plugins/gatelocal/hooks plugins/gatelocal/skills`
   prints nothing.
3. `npm test`: exactly one test fails, "pins the same gatelocal version as the package".
4. `bash $S/tarball.sh` prints `ok   tarball: gatelocal X.Y.Z works installed: FILE`.
5. `npm publish FILE`: that file, not the folder, so that what was tested is what is published. **The user
   confirms in the browser.** Wait until `npm view gatelocal@X.Y.Z version` prints X.Y.Z.
6. In `plugins/gatelocal/`: `npm install --package-lock-only --ignore-scripts`. `npm test` passes
   completely. Commit, push, open the pull request, wait for green CI, merge.
7. `git fetch && git tag vX.Y.Z origin/main && git push origin vX.Y.Z`, then
   `gh release create vX.Y.Z --verify-tag --title vX.Y.Z --notes-file NOTES`.
8. The user opens the release on GitHub and checks that "Publish this Action to the GitHub
   Marketplace" is ticked.

## 6. Verify what users get

```bash
bash $S/verify-release.sh X.Y.Z             # expected last line: RELEASE X.Y.Z VERIFIED
```

It compares npm with the tag, the plugin's pin, CI, the release, the Marketplace page, and installs
from npm. Then ask the user to run `/plugin marketplace update gatelocal` once and make one edit.

A failure here, or a defect reported later:
- A failed tag, release or Marketplace line: correct that; no new version.
- A defect that always blocks (step 3): ask the user to approve `npm dist-tag add gatelocal@<LAST version> latest`,
  and a line at the top of the release notes. Then a new version from step 1. The gates are not shortened.
- Any other defect: a known issue, added to the release notes, fixed in the next planned version.
- In both cases write down which gate should have found it, and extend that gate in the same change.

## The user decides

Only the user's own yes in the chat allows: publishing to npm, merging and tagging when they have not
asked for a release, `npm dist-tag` or `npm deprecate`, releasing with a finding that blocks, taking a
feature out, and starting a fourth round. The browser confirmation and the Marketplace tick are theirs to do.
