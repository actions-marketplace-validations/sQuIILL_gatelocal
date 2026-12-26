/**
 * Files a shell command writes (`>`, `tee`, `sed -i`, a script) cannot be checked before the
 * write. So the working folder is checked twice: before the command, to remember what was already
 * there, and after it, to report only what the command brought in.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Config } from './config.js';
import { headOrEmpty, workingChanges } from './diff.js';
import { logPath } from './log.js';
import { checkRule, type Violation } from './rules/index.js';

const LINE_KINDS: ReadonlyArray<string> = ['forbid-import', 'forbid-added-pattern', 'require-alongside'];

interface Snapshot {
  base: string;
  keys: string[];
}

const key = (v: Violation) => `${v.rule}\0${v.path}\0${v.detail}`;

function findings(config: Config, root: string, base: string): Violation[] {
  const changes = workingChanges(root, base);
  return config.rules.filter((r) => LINE_KINDS.includes(r.kind)).flatMap((r) => checkRule(r, changes));
}

/** One snapshot per call id; agents may run several commands at once. */
function snapshotPath(root: string, id: string): string {
  const name = createHash('sha256').update(id).digest('hex').slice(0, 16);
  return join(dirname(logPath(root)), 'shell', `${name}.json`);
}

export function rememberBefore(config: Config, root: string, id: string): void {
  const base = headOrEmpty(root);
  const path = snapshotPath(root, id);
  mkdirSync(dirname(path), { recursive: true });
  const snapshot: Snapshot = { base, keys: findings(config, root, base).map(key) };
  writeFileSync(path, JSON.stringify(snapshot));
}

/** What the command brought in: findings now that the snapshot did not have, counting repeats. */
export function newSince(config: Config, root: string, id: string): Violation[] {
  const path = snapshotPath(root, id);
  if (!existsSync(path)) {
    throw new Error('hook: no record from before this command; register the before-command hook with --shell-writes too');
  }
  const snapshot = JSON.parse(readFileSync(path, 'utf8')) as Snapshot;
  rmSync(path);
  const had = new Map<string, number>();
  for (const k of snapshot.keys) had.set(k, (had.get(k) ?? 0) + 1);
  return findings(config, root, snapshot.base).filter((v) => {
    const left = had.get(key(v)) ?? 0;
    if (left > 0) had.set(key(v), left - 1);
    return left === 0;
  });
}
