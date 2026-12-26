/**
 * Agent hook: checks a coding agent's tool call before it runs, with the same rule file as
 * `check`. agents.ts reads each agent's event; here the call is turned into a change set:
 *
 * - `Write`, `Edit` (and `MultiEdit`): the file after the edit; added lines are the lines the
 *   edit brings in. Line rules run (`forbid-import`, `forbid-added-pattern`, `require-alongside`).
 *   File-level rules do not: writing a file is not staging it, and one edit never carries
 *   its companions.
 * - `apply_patch` (Codex): the same for every file the patch adds, updates or moves.
 * - `Bash` running `git add` or `git commit -a`: the files it would stage. Only
 *   `forbid-staged-path` runs, since nothing else about the change is known yet.
 *
 * Mode `shadow` (the default) only logs findings to the same log as `check`, so `report` and
 * `mark` measure them before anyone is blocked. Mode `rules` follows each rule's level:
 * `enforce` denies the call with the reason, `warn` lets it run and adds the reason to the
 * agent's context, `shadow` only logs.
 *
 * Fail closed: an unreadable rule file or hook input throws, and the CLI exits 2, which blocks
 * the call. Only reads files and runs read-only git commands, like the rest of the CLI.
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { Config, Rule } from './config.js';
import { git, repoRoot, type AddedLine, type ChangeSet, type ChangedFile } from './diff.js';
import { logPath, recordRun } from './log.js';
import { applyChunks, parsePatch } from './patch.js';
import { checkRule, type Violation } from './rules/index.js';

export type HookMode = 'shadow' | 'rules';

export interface HookInput {
  cwd: string;
  hook_event_name?: string;
  tool_name: string;
  tool_input: Record<string, unknown>;
}

export interface HookResult {
  findings: Violation[];
  /** Why the call must not run, or null. */
  deny: string | null;
  /** What to tell the agent about a call that runs, or null. */
  warn: string | null;
}

const LINE_KINDS: ReadonlyArray<Rule['kind']> = ['forbid-import', 'forbid-added-pattern', 'require-alongside'];
const STAGING_KINDS: ReadonlyArray<Rule['kind']> = ['forbid-staged-path'];

function lines(text: string): string[] {
  if (text === '') return [];
  const out = text.split('\n');
  if (text.endsWith('\n')) out.pop();
  return out;
}

/**
 * Lines `after` brings in compared with `before`: the changed middle (after removing the common
 * first and last lines), minus lines that were already in the old middle. Line numbers are in
 * `after`. A line moved within the changed region is not counted as added.
 */
export function addedBetween(before: string | null, after: string): AddedLine[] {
  const o = before === null ? [] : lines(before);
  const n = lines(after);
  let p = 0;
  while (p < o.length && p < n.length && o[p] === n[p]) p++;
  let s = 0;
  while (s < o.length - p && s < n.length - p && o[o.length - 1 - s] === n[n.length - 1 - s]) s++;
  const old = new Map<string, number>();
  for (const line of o.slice(p, o.length - s)) old.set(line, (old.get(line) ?? 0) + 1);
  const out: AddedLine[] = [];
  n.slice(p, n.length - s).forEach((text, i) => {
    const left = old.get(text) ?? 0;
    if (left > 0) old.set(text, left - 1);
    else out.push({ line: p + i + 1, text });
  });
  return out;
}

function str(input: Record<string, unknown>, key: string): string {
  const v = input[key];
  if (typeof v !== 'string') throw new Error(`hook: tool_input.${key} must be a string`);
  return v;
}

function applyEdit(content: string, oldString: string, newString: string, all: boolean, path: string): string {
  if (!content.includes(oldString)) throw new Error(`hook: old_string not found in ${path}`);
  return all ? content.split(oldString).join(newString) : content.replace(oldString, () => newString);
}

/** `path` with symlinks resolved, also for a file that does not exist yet (its nearest existing folder). */
function canonical(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  return parent === path ? path : join(canonical(parent), basename(path));
}

/** The file a Write/Edit/MultiEdit call targets and its content after the call. */
function editedFile(tool: string, input: Record<string, unknown>, root: string, cwd: string): { path: string; before: string | null; after: string } | null {
  const abs = str(input, 'file_path');
  const rel = relative(canonical(root), canonical(isAbsolute(abs) ? abs : resolve(cwd, abs)));
  if (rel.startsWith('..') || isAbsolute(rel)) return null; // outside the repository
  const full = join(root, rel);
  const before = existsSync(full) ? readFileSync(full, 'utf8') : null;
  const path = rel.split('\\').join('/');
  if (tool === 'Write') return { path, before, after: str(input, 'content') };
  if (tool === 'Insert') {
    const added = str(input, 'new_string');
    const old = lines(before ?? '');
    const at = typeof input.insert_line === 'number' ? Math.max(0, Math.min(old.length, input.insert_line)) : old.length;
    old.splice(at, 0, ...lines(added));
    return { path, before, after: old.map((l) => `${l}\n`).join('') };
  }
  // Some agents create a file with an edit that replaces nothing.
  if (before === null) {
    const edits = (tool === 'Edit' ? [input] : input.edits) as Array<Record<string, unknown>> | undefined;
    if (!Array.isArray(edits) || edits.some((e) => e.old_string !== '')) return null; // else the agent rejects it
    return { path, before, after: edits.map((e) => str(e, 'new_string')).join('') };
  }
  if (tool === 'Edit') {
    return { path, before, after: applyEdit(before, str(input, 'old_string'), str(input, 'new_string'), input.replace_all === true, path) };
  }
  const edits = input.edits;
  if (!Array.isArray(edits)) throw new Error('hook: tool_input.edits must be a list');
  let after = before;
  for (const e of edits as Array<Record<string, unknown>>) {
    after = applyEdit(after, str(e, 'old_string'), str(e, 'new_string'), e.replace_all === true, path);
  }
  return { path, before, after };
}

function workingTreeReader(root: string, override: Map<string, string>): (path: string) => string | null {
  return (path) => {
    if (override.has(path)) return override.get(path) ?? null;
    const full = join(root, path);
    return existsSync(full) ? readFileSync(full, 'utf8') : null;
  };
}

/** Repo paths a `git add` / `git commit -a` in `command` would stage, or null when it stages nothing. */
export function stagedByCommand(command: string, root: string, cwd: string): ChangedFile[] | null {
  const segments = command.split(/&&|\|\||;|\||\n/).map((s) => s.trim().split(/\s+/).filter(Boolean));
  const listNul = (args: string[]) => git(root, args).split('\0').filter((p) => p !== '');
  const changedTracked = (): ChangedFile[] => {
    const parts = listNul(['diff', '--name-status', '--no-renames', '-z']);
    const out: ChangedFile[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      out.push({ path: parts[i + 1], status: parts[i] === 'D' ? 'deleted' : parts[i] === 'A' ? 'added' : 'modified', added: [] });
    }
    return out;
  };
  const untracked = (): ChangedFile[] => listNul(['ls-files', '--others', '--exclude-standard', '-z']).map((path) => ({ path, status: 'added' as const, added: [] }));
  const files = new Map<string, ChangedFile>();
  const addAll = (list: ChangedFile[]) => list.forEach((f) => files.set(f.path, f));
  let staging = false;
  for (const words of segments) {
    const gi = words.indexOf('git');
    if (gi === -1) continue;
    // `git -c key=value add ...`: drop the config pairs. `git -C dir` is not followed.
    const [sub, ...args] = words.slice(gi + 1).filter((w, i, all) => w !== '-c' && all[i - 1] !== '-c');
    if (sub === 'add') {
      staging = true;
      const paths = args.filter((a) => !a.startsWith('-'));
      if (args.some((a) => a === '-A' || a === '--all' || a === '-u' || a === '--update') || paths.includes('.')) {
        addAll(changedTracked());
        if (!args.includes('-u') && !args.includes('--update')) addAll(untracked());
        continue;
      }
      const tracked = new Map(changedTracked().map((f) => [f.path, f]));
      for (const p of paths) {
        if (/[*?[]/.test(p)) continue; // a glob the shell or git expands; not resolved here
        const rel = relative(canonical(root), canonical(resolve(cwd, p))).split('\\').join('/');
        if (rel.startsWith('..')) continue; // outside the repository
        const known = tracked.get(rel);
        if (known) files.set(rel, known);
        else if (existsSync(join(root, rel)) && listNul(['ls-files', '-z', '--', rel]).length === 0) {
          files.set(rel, { path: rel, status: 'added', added: [] }); // untracked: staging adds it
        } // tracked and unchanged files stage nothing
        else addAll([...tracked.values()].filter((f) => f.path.startsWith(`${rel}/`)));
      }
    } else if (sub === 'commit' && args.some((a) => a === '--all' || /^-[a-zA-Z]*a[a-zA-Z]*$/.test(a))) {
      staging = true;
      addAll(changedTracked());
    }
  }
  return staging ? [...files.values()] : null;
}

/** The files an `apply_patch` call writes, and the content each has after it. */
function patchedFiles(patch: string, root: string, cwd: string): { files: ChangedFile[]; content: Map<string, string> } {
  const content = new Map<string, string>();
  const files = new Map<string, ChangedFile>();
  const locate = (path: string): string | null => {
    const rel = relative(canonical(root), canonical(resolve(cwd, path))).split('\\').join('/');
    return rel.startsWith('..') || isAbsolute(rel) ? null : rel; // outside the repository
  };
  const onDisk = (rel: string) => (existsSync(join(root, rel)) ? readFileSync(join(root, rel), 'utf8') : null);
  for (const op of parsePatch(patch)) {
    if (op.op === 'delete') continue; // no lines are added
    const from = locate(op.path);
    const to = op.op === 'update' && op.moveTo !== null ? locate(op.moveTo) : from;
    if (to === null) continue;
    let after: string;
    if (op.op === 'add') after = op.content;
    else {
      const source = from === null ? resolve(cwd, op.path) : null;
      const current = source !== null ? readFileSync(source, 'utf8') : (content.get(from!) ?? onDisk(from!));
      if (current === null) throw new Error(`hook: apply_patch: ${op.path} does not exist`);
      after = applyChunks(current, op.chunks, op.path);
    }
    const before = from === null ? null : onDisk(from);
    const moved = from !== null && from !== to;
    content.set(to, after);
    files.set(to, {
      path: to,
      status: moved ? 'renamed' : onDisk(to) === null ? 'added' : 'modified',
      ...(moved ? { oldPath: from } : {}),
      added: addedBetween(before, after),
    });
  }
  return { files: [...files.values()], content };
}

/** Runs the rules that apply to this tool call. */
export function checkToolCall(config: Config, input: HookInput): { ref: string; findings: Violation[] } | null {
  const root = repoRoot(input.cwd);
  const ref = `hook:${input.tool_name}`;
  let changes: ChangeSet;
  let kinds: ReadonlyArray<Rule['kind']>;
  if (['Write', 'Edit', 'MultiEdit', 'Insert'].includes(input.tool_name)) {
    const edited = editedFile(input.tool_name, input.tool_input, root, input.cwd);
    if (!edited) return null;
    changes = {
      ref,
      files: [{ path: edited.path, status: edited.before === null ? 'added' : 'modified', added: addedBetween(edited.before, edited.after) }],
      readFile: workingTreeReader(root, new Map([[edited.path, edited.after]])),
    };
    kinds = LINE_KINDS;
  } else if (input.tool_name === 'apply_patch') {
    const patched = patchedFiles(str(input.tool_input, 'command'), root, input.cwd);
    changes = { ref, files: patched.files, readFile: workingTreeReader(root, patched.content) };
    kinds = LINE_KINDS;
  } else if (input.tool_name === 'Bash') {
    const dir = typeof input.tool_input.cwd === 'string' && input.tool_input.cwd !== '' ? resolve(input.cwd, input.tool_input.cwd) : input.cwd;
    const staged = stagedByCommand(str(input.tool_input, 'command'), root, dir);
    if (!staged) return null;
    changes = { ref, files: staged, readFile: workingTreeReader(root, new Map()) };
    kinds = STAGING_KINDS;
  } else {
    return null;
  }
  const findings = config.rules.filter((r) => kinds.includes(r.kind)).flatMap((rule) => checkRule(rule, changes));
  return { ref, findings };
}

function reason(findings: Violation[]): string {
  return findings
    .map((v) => `GateLocal [${v.rule}] ${v.path}${v.line ? `:${v.line}` : ''}: ${v.message} (${v.source}). Found: ${v.detail}`)
    .join('\n');
}

/** Checks one tool call, logs its findings, and decides whether it runs. */
export function runHook(config: Config, input: HookInput, mode: HookMode, now = new Date()): HookResult {
  const silent = { findings: [], deny: null, warn: null };
  if (input.hook_event_name !== undefined && input.hook_event_name !== 'PreToolUse') return silent;
  const result = checkToolCall(config, input);
  if (!result || result.findings.length === 0) return silent;
  recordRun(logPath(repoRoot(input.cwd)), result.ref, result.findings, now);
  const said = (level: Violation['level']) => {
    const list = result.findings.filter((v) => v.level === level);
    return mode === 'rules' && list.length > 0 ? reason(list) : null;
  };
  const deny = said('enforce');
  return { findings: result.findings, deny, warn: deny === null ? said('warn') : null };
}
