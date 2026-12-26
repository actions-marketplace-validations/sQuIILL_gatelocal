import { createHash } from 'node:crypto';
import picomatch from 'picomatch';
import type { ChangeSet, ChangedFile } from '../diff.js';
import type { Level, Rule } from '../config.js';

export interface Violation {
  rule: string;
  kind: Rule['kind'];
  path: string;
  /** 1-based line in the file after the change; null for file-level findings. */
  line: number | null;
  /** The added line that brought the finding in, when `line` is an unchanged first line of it. */
  addedLine?: number;
  message: string;
  source: string;
  /** What exactly was found, e.g. the offending line or the missing companion. */
  detail: string;
  /** The rule's level when the finding was made. */
  level: Level;
  /** Which version of the rule found it; findings logged before 0.6.1 have none. */
  ruleVersion?: string;
}

/**
 * Identifies what a rule flags: everything but its wording, level and examples. A narrowed or
 * widened rule is a new version, so marks made on the old one do not judge it.
 */
export function ruleVersion(rule: Rule): string {
  const { id, level, message, source, reason, tests, ...flags } = rule;
  // Lists are sets: listing the same globs in another order flags the same things.
  const text = JSON.stringify(flags, (_key, value: unknown) => {
    if (value instanceof RegExp) return String(value);
    return Array.isArray(value) && value.every((v) => typeof v === 'string') ? [...value].sort() : value;
  });
  return createHash('sha256').update(text).digest('hex').slice(0, 12);
}

export type RuleCheck<R extends Rule> = (rule: R, changes: ChangeSet) => Violation[];

export function matcher(globs: string[]): (path: string) => boolean {
  if (globs.length === 0) return () => false;
  return picomatch(globs, { dot: true });
}

/** Changed files (not deleted) that the rule covers: in `files`, not in `allow`. */
export function coveredFiles(rule: Rule, changes: ChangeSet): ChangedFile[] {
  const inScope = matcher(rule.files);
  const exempt = matcher(rule.allow);
  return changes.files.filter((f) => f.status !== 'deleted' && inScope(f.path) && !exempt(f.path));
}

/** A detail fit to print, log or send to an agent: a minified line can be hundreds of KB. */
export function shorten(detail: string): string {
  const plain = detail.replace(/(?!\t)\p{Cc}/gu, '?'); // a checked line must not drive the terminal
  return plain.length > 500 ? `${plain.slice(0, 500)}… (${detail.length} characters)` : plain;
}

export function violation(rule: Rule, path: string, line: number | null, detail: string): Violation {
  return { rule: rule.id, kind: rule.kind, path, line, message: rule.message, source: rule.source, detail, level: rule.level, ruleVersion: ruleVersion(rule) };
}
