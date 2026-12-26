/**
 * Files a shell command writes (`>`, `tee`, `sed -i`, a script) cannot be checked before the
 * write. So the working folder is checked twice: before the command, to remember what was already
 * there, and after it, to report only what the command brought in.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Config } from './config.js';
import { headOrEmpty, workingChanges } from './diff.js';
import { logPath } from './log.js';
import { checkRule, LINE_KINDS, type Violation } from './rules/index.js';

type Seen = Pick<Violation, 'rule' | 'path' | 'detail'>;

const key = (v: Seen) => `${v.rule}\0${v.path}\0${v.detail}`;

function findings(config: Config, root: string): Violation[] {
  const changes = workingChanges(root, headOrEmpty(root));
  return config.rules.filter((r) => LINE_KINDS.includes(r.kind)).flatMap((r) => checkRule(r, changes));
}

/** One snapshot per call id; agents may run several commands at once. */
function snapshotPath(root: string, id: string): string {
  // Worktrees share the log folder, and one command may be checked in several.
  const name = createHash('sha256').update(`${root}\0${id}`).digest('hex').slice(0, 16);
  return join(dirname(logPath(root)), 'shell', `${name}.json`);
}

export function rememberBefore(config: Config, root: string, id: string): void {
  const path = snapshotPath(root, id);
  mkdirSync(dirname(path), { recursive: true });
  // A call that was refused or cancelled gets no event after it, so its record stays behind.
  for (const name of readdirSync(dirname(path))) {
    const old = join(dirname(path), name);
    if (Date.now() - (statSync(old, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) > 86_400_000) rmSync(old, { force: true });
  }
  const seen: Seen[] = findings(config, root).map(({ rule, path: file, detail }) => ({ rule, path: file, detail }));
  writeFileSync(path, JSON.stringify(seen));
}

/**
 * What the command brought in: uncommitted findings now that were not there before, counting
 * repeats. Committed work (a commit, checkout or merge in the command) is left to the commit
 * check and CI. Null when there is nothing to compare with: the command was not seen before it
 * ran (it created the rule file, changed repository), or a second hook already took the record.
 */
export function newSince(config: Config, root: string, id: string): Violation[] | null {
  const path = snapshotPath(root, id);
  const claimed = `${path}.${process.pid}`;
  try {
    renameSync(path, claimed); // atomic: of two hooks for one call, one gets it
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const seen = JSON.parse(readFileSync(claimed, 'utf8')) as Seen[];
  rmSync(claimed);
  const left = new Map<string, number>();
  for (const v of seen) left.set(key(v), (left.get(key(v)) ?? 0) + 1);
  const unseen = findings(config, root).filter((v) => {
    const n = left.get(key(v)) ?? 0;
    if (n > 0) left.set(key(v), n - 1);
    return n === 0;
  });
  // What was in a file that is gone now moved with it.
  const moved = seen.filter((v) => !existsSync(join(root, v.path)));
  return unseen.filter((v) => {
    const at = moved.findIndex((m) => m.rule === v.rule && m.detail === v.detail);
    if (at === -1) return true;
    moved.splice(at, 1);
    return false;
  });
}
