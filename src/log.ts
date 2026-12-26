/**
 * Append-only finding log kept inside the repository's git directory
 * (`<git-common-dir>/gatelocal/log.jsonl`), so it is never tracked and needs no .gitignore entry.
 * Verdicts are separate `mark` events; nothing is rewritten.
 */
import { shorten } from './rules/types.js';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { git } from './diff.js';
import type { Violation } from './rules/index.js';

export type Verdict = 'hit' | 'false';

export interface RunEvent {
  type: 'run';
  at: string;
  ref: string;
  findings: number;
}
/** A logged finding. Logs written before rule levels existed have no `level`. */
export interface FindingEvent extends Omit<Violation, 'level'> {
  level?: Violation['level'];
  type: 'finding';
  id: string;
  at: string;
  ref: string;
}
export interface MarkEvent {
  type: 'mark';
  id: string;
  verdict: Verdict;
  at: string;
}
export type LogEvent = RunEvent | FindingEvent | MarkEvent;

export function logPath(repo: string): string {
  const dir = git(repo, ['rev-parse', '--git-common-dir']).trim();
  return join(isAbsolute(dir) ? dir : join(repo, dir), 'gatelocal', 'log.jsonl');
}

export function readLog(path: string): LogEvent[] {
  if (!existsSync(path)) return [];
  let bad = 0;
  const events = readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .flatMap((l): LogEvent[] => {
      try {
        const event = JSON.parse(l) as LogEvent | null;
        if (typeof event?.type === 'string') return [event];
      } catch {
        // counted below
      }
      bad += 1;
      return [];
    });
  // One half-written line (a full disk, a killed process) must not stop `stats` and `report`.
  if (bad > 0) console.error(`gatelocal: ${path}: ${bad} unreadable line(s) skipped`);
  return events;
}

function append(path: string, events: LogEvent[]): void {
  mkdirSync(join(path, '..'), { recursive: true });
  appendFileSync(path, events.map((e) => `${JSON.stringify(e)}\n`).join(''));
}

export function findingId(v: Violation, at: string, index = 0): string {
  const nth = index === 0 ? '' : `\0${index}`; // two identical findings of one run need two ids
  return createHash('sha256').update(`${at}\0${v.rule}\0${v.path}\0${v.line}\0${v.detail}${nth}`).digest('hex').slice(0, 8);
}

/** Records one check run and its findings; returns the findings with their ids. */
export function recordRun(path: string, ref: string, findings: Violation[], now = new Date()): FindingEvent[] {
  const at = now.toISOString();
  const seen = new Map<string, number>();
  const events = findings.map((v): FindingEvent => {
    const key = `${v.rule}\0${v.path}\0${v.line}\0${v.detail}`;
    const index = seen.get(key) ?? 0;
    seen.set(key, index + 1);
    return { type: 'finding', id: findingId(v, at, index), at, ref, ...v, detail: shorten(v.detail) };
  });
  append(path, [{ type: 'run', at, ref, findings: findings.length }, ...events]);
  return events;
}

export function recordMark(path: string, id: string, verdict: Verdict, now = new Date()): FindingEvent {
  const finding = readLog(path).find((e): e is FindingEvent => e.type === 'finding' && e.id === id);
  if (!finding) throw new Error(`No finding with id ${id} in ${path}`);
  append(path, [{ type: 'mark', id, verdict, at: now.toISOString() }]);
  return finding;
}

export interface WeekStats {
  week: string;
  runs: number;
  findings: number;
  hit: number;
  false: number;
  unmarked: number;
}

/** ISO week label (e.g. 2026-W48) of a timestamp, in UTC. */
export function isoWeek(at: string): string {
  const d = new Date(at);
  const day = (d.getUTCDay() + 6) % 7;
  const thursday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day + 3));
  const yearStart = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round(((thursday.getTime() - yearStart.getTime()) / 86400000 - 3 + ((yearStart.getUTCDay() + 6) % 7)) / 7);
  return `${thursday.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

/** One problem, however many runs logged it. */
interface Group {
  /** Rule versions that found it. */
  versions: Set<string | undefined>;
  first: FindingEvent;
  newest: FindingEvent;
  verdict?: Verdict;
}

/**
 * Every check that sees the same problem logs it again (the agent hook, the commit, a retry), so
 * findings are grouped by rule, path and detail, not by line, which moves as the file changes.
 * The same text several times in one run stays several problems. The latest mark on any id of a
 * group marks it.
 */
function grouped(events: LogEvent[]): Group[] {
  const marks = new Map<string, { verdict: Verdict; order: number }>();
  events.forEach((e, order) => {
    if (e.type === 'mark') marks.set(e.id, { verdict: e.verdict, order });
  });
  const nth = new Map<string, number>();
  const groups = new Map<string, Group & { order: number }>();
  for (const e of events) {
    if (e.type !== 'finding') continue;
    const same = `${e.rule}\0${e.path}\0${e.detail}`;
    const run = `${e.at}\0${e.ref}\0${same}`;
    const index = nth.get(run) ?? 0;
    nth.set(run, index + 1);
    const key = `${same}\0${index}`;
    const group = groups.get(key) ?? { versions: new Set<string | undefined>(), first: e, newest: e, order: -1 };
    group.versions.add(e.ruleVersion);
    if (e.at >= group.newest.at) group.newest = e;
    const mark = marks.get(e.id);
    if (mark && mark.order > group.order) Object.assign(group, { verdict: mark.verdict, order: mark.order });
    groups.set(key, group);
  }
  return [...groups.values()];
}

function count(into: { findings: number; hit: number; false: number; unmarked: number }, verdict: Verdict | undefined): void {
  into.findings += 1;
  into[verdict ?? 'unmarked'] += 1;
}

/** Counts per ISO week; a problem counts in the week it was first seen. */
export function weeklyStats(events: LogEvent[]): WeekStats[] {
  const weeks = new Map<string, WeekStats>();
  const bucket = (at: string) => {
    const week = isoWeek(at);
    let s = weeks.get(week);
    if (!s) weeks.set(week, (s = { week, runs: 0, findings: 0, hit: 0, false: 0, unmarked: 0 }));
    return s;
  };
  for (const e of events) if (e.type === 'run') bucket(e.at).runs += 1;
  for (const g of grouped(events)) count(bucket(g.first.at), g.verdict);
  return [...weeks.values()].sort((a, b) => a.week.localeCompare(b.week));
}

export interface RuleStats {
  rule: string;
  findings: number;
  hit: number;
  false: number;
  unmarked: number;
  /** Problems only an earlier version of the rule found; not part of the counts above. */
  older: number;
}

/**
 * Counts per rule, for deciding which level a rule has earned. With `current` (rule id to
 * version), only what the rule as it is now found is counted.
 */
export function ruleStats(events: LogEvent[], current?: Map<string, string>): RuleStats[] {
  const rules = new Map<string, RuleStats>();
  for (const g of grouped(events)) {
    const rule = g.first.rule;
    let s = rules.get(rule);
    if (!s) rules.set(rule, (s = { rule, findings: 0, hit: 0, false: 0, unmarked: 0, older: 0 }));
    const version = current?.get(rule);
    if (version !== undefined && !g.versions.has(version)) s.older += 1;
    else count(s, g.verdict);
  }
  return [...rules.values()].sort((a, b) => a.rule.localeCompare(b.rule));
}

export interface RepoSummary {
  runs: number;
  findings: number;
  hit: number;
  false: number;
  unmarked: number;
  /** Newest finding of each unmarked group, newest first. */
  open: FindingEvent[];
}

/** One repository's totals, optionally only problems seen at or after `since`; marks of any age count. */
export function summarize(events: LogEvent[], since?: Date): RepoSummary {
  const inRange = (at: string) => since === undefined || new Date(at) >= since;
  const runs = events.filter((e) => e.type === 'run' && inRange(e.at)).length;
  const all = grouped(events).filter((g) => inRange(g.newest.at));
  const open = all.filter((g) => g.verdict === undefined).map((g) => g.newest);
  return {
    runs,
    findings: all.length,
    hit: all.filter((g) => g.verdict === 'hit').length,
    false: all.filter((g) => g.verdict === 'false').length,
    unmarked: open.length,
    open: open.sort((a, b) => b.at.localeCompare(a.at)),
  };
}
