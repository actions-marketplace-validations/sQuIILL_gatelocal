# Briefs for the audit agents

Paste COMMON, then one brief. Fill in the words in angle brackets; add no opinion of your own.

## COMMON

> GateLocal checks git changes and coding agents' tool calls against rules in `gatelocal.yml`. Repository: `<path>`,
> commit `<sha>`; last release: tag `<LAST>`. Read `AGENTS.md`, then `README.md`. Unpacked copies with dependencies, to run:
> new `<path>`, last release `<path>`. Work only in your own new folder under `<scratch>`; change nothing in the repository or in
> the repositories named below, and publish nothing. Do not hand this work to other agents.
>
> Run the code; a finding you only read is a suspicion, and you say so. For each finding give: the exact commands that show it from
> an empty folder, what happens, what the README or a sensible user expects, what the last release does with the same commands, and
> file and line. Order by harm: runs foreign code or discloses files; hangs; damages files; crashes; denies or reports wrongly;
> misses what the README promises; misleads. Leave out style and wishes.
>
> End with what you tried that held, and what you did not try. Finding nothing is a valid result; do not fill the list.

## ADVERSARY

> Read all of `src/`, `bin/`, `plugins/gatelocal/scripts/` and `action.yml` line by line and try to break them. Assume the checked
> repository and the pull request are hostile and the machine is unusual. At least: can anything in a repository (config files, links,
> attributes, git settings, file names, a committed `node_modules`) make GateLocal, the plugin or the Action run or print something it should
> not? Which input makes a call last over 10 s or never end? What happens with no commits, a shallow or bare clone, worktrees, submodules,
> nested repositories, conflicts, SHA-256, unreadable files, UTF-16, CRLF, names with spaces, quotes and newlines? Which errors
> are swallowed, so that "no findings" means "not checked"?

## REGRESSION

> Find where the new version is worse than the last release. Read `git diff <LAST> <sha>` completely. For each changed function
> list the inputs it treats differently, then run both versions on them, in ordinary repositories first: a file only touched, a
> file rewritten with the same bytes, `git add` of folders, globs and missing names, a project without rules, a folder outside
> git, large changes. Everyday use that got worse matters more than rare input that got better. Use these repositories for real history and
> paths: `<REPOS>`. Also read `<differences file>`, written by `differential.mts`: is each CHANGED group intended?

## NEW USER

> You know nothing about GateLocal. Use only the package `<tgz>` and its README; do not open the source until something fails. In
> new projects do literally every step and run every command and example of the README: npm, pnpm and yarn; a monorepo with the package in a
> subfolder; a project path with spaces and non-ASCII letters; the pre-commit hook and the pre-commit framework; the hook entries for all
> three agents, by hand and through `setup`, also over existing configuration; the plugin's launcher; the steps of `action.yml` run by
> hand; Node.js 20.6 and the newest. Then break the rules on purpose and see that each promised message appears. Report where you were stuck or misled.

## CLAIMS

> List every checkable sentence of the README, the command help and the release notes draft `<file>`. Run something that would show each one
> false. Then run every command on copies of real repositories and their finding logs (`git clone --no-local`; copy
> `.git/gatelocal/log.jsonl`): `<REPOS>`. Does the advice of `stats`, `report` and `backtest` make sense to
> somebody who knows that repository? Report sentences that are false, advice that is wrong, and numbers that do not add up.

## VERIFY

> These findings were fixed between `<sha of the last round>` and `<sha>`: `<findings, with their commands>`. First replay each one. Then
> treat every fix as new code from a stranger: read `git diff <sha of the last round> <sha>` and attack each changed line with input next to the
> reported one (the quoted form, the empty one, the missing one, the folder instead of the file, ten thousand of them), and compare with the
> version before the fix and with the last release. Fixes have often broken ordinary use; look there first.
