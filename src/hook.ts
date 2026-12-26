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
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { Config, Rule } from './config.js';
import { git, repoRoot, type AddedLine, type ChangeSet, type ChangedFile } from './diff.js';
import { logPath, recordRun } from './log.js';
import { applyChunks, parsePatch } from './patch.js';
import { checkRule, LINE_KINDS, type Violation } from './rules/index.js';
import { stagings } from './shell.js';
import { newSince, rememberBefore } from './shellwrites.js';

export type HookMode = 'shadow' | 'rules';

export interface HookInput {
  cwd: string;
  hook_event_name?: string;
  /** Sent by Cursor, which gets no check after the call. */
  cursor?: boolean;
  /** Identifies one call across its before and after events. */
  tool_use_id?: string;
  tool_name: string;
  tool_input: Record<string, unknown>;
}

export interface HookResult {
  findings: Violation[];
  /** Why the call must not run, or null. */
  deny: string | null;
  /** What to tell the agent about a call that runs, or null. */
  warn: string | null;
  /** Set for an event after the call, which is answered differently. */
  after?: 'PostToolUse' | 'PostToolUseFailure';
}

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
    else out.push({ line: p + i + 1, text: text.replace(/\r$/, '') });
  });
  return out;
}

function str(input: Record<string, unknown>, key: string): string {
  const v = input[key];
  if (typeof v !== 'string') throw new Error(`hook: tool_input.${key} must be a string`);
  return v;
}

/** Curly quotes read as straight ones; each is one character, so positions do not move. */
function straight(text: string): string {
  return text.replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"');
}

/** The edit as the agents apply it: they also match a CRLF file and curly quotes. */
function applyEdit(content: string, oldString: string, newString: string, all: boolean, path: string): string {
  let from = oldString;
  let to = newString;
  if (!content.includes(from) && content.includes('\r\n') && !from.includes('\r')) {
    from = from.replace(/\n/g, '\r\n');
    to = to.replace(/\n/g, '\r\n');
  }
  if (content.includes(from)) return all ? content.split(from).join(to) : content.replace(from, () => to);
  const at = straight(content).indexOf(straight(from));
  if (from === '' || at === -1) throw new Error(`hook: old_string not found in ${path}`);
  return content.slice(0, at) + to + content.slice(at + from.length);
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
  // An edit that replaces nothing creates the file.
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

/** Repo paths the `git add` / `git commit` calls in `command` would stage, or null when they stage nothing. */
export function stagedByCommand(command: string, root: string, cwd: string): ChangedFile[] | null {
  const calls = stagings(command);
  if (calls.length === 0) return null;
  const files = new Map<string, ChangedFile>();
  for (const call of calls) {
    let dir = cwd;
    for (const next of call.dirs) if (existsSync(resolve(dir, next))) dir = resolve(dir, next);
    if (relative(canonical(root), canonical(dir)).startsWith('..')) continue; // another repository
    // git expands folders and globs the same way for listing as for adding.
    for (const spec of call.paths.length > 0 ? call.paths : [':/']) {
      let changed: string[];
      let untracked: string[] = [];
      try {
        changed = listNul(dir, ['diff', '--name-status', '--no-renames', '-z', '--', spec]);
        if (call.untracked) {
          untracked = listNul(dir, ['ls-files', '-z', '--full-name', '--others', ...(call.force ? [] : ['--exclude-standard']), '--', spec]);
        }
      } catch {
        continue; // outside the repository: git refuses to add it too
      }
      for (let i = 0; i + 1 < changed.length; i += 2) {
        const status = changed[i] === 'D' ? 'deleted' : changed[i] === 'A' ? 'added' : 'modified';
        files.set(changed[i + 1], { path: changed[i + 1], status, added: [] });
      }
      for (const path of untracked) files.set(path, { path, status: 'added', added: [] });
    }
  }
  return [...files.values()];
}

function listNul(dir: string, args: string[]): string[] {
  return git(dir, args).split('\0').filter((p) => p !== '');
}

/** The file a call writes, for file tools. */
function targetPath(input: HookInput): string | null {
  const file = input.tool_input.file_path;
  return (input.tool_name === 'Write' || input.tool_name === 'Edit' || input.tool_name === 'MultiEdit') && typeof file === 'string'
    ? resolve(input.cwd, file)
    : null;
}

/** A folder or file of the other checkout a shell call or patch changes, if it changes one. */
function changedPlace(input: HookInput): string | null {
  const command = input.tool_input.command;
  if (typeof command !== 'string') return null;
  if (input.tool_name === 'Bash') {
    const call = stagings(command)[0];
    if (!call || call.dirs.length === 0) return null;
    let dir = input.cwd;
    for (const next of call.dirs) if (existsSync(resolve(dir, next))) dir = resolve(dir, next);
    return dir;
  }
  if (input.tool_name !== 'apply_patch' || !command.includes('*** Begin Patch')) return null;
  const first = parsePatch(command)[0];
  return first ? resolve(input.cwd, first.path) : null;
}

/**
 * The repository the call changes: the one holding the written file, the folder `git add` runs in
 * or the first patched file (a worktree or another checkout may differ from the agent's folder),
 * else the agent's. Null when there is none. One call is checked against one repository.
 */
export function callRoot(input: HookInput): string | null {
  const target = targetPath(input) ?? changedPlace(input);
  if (target === null) return repoRoot(input.cwd);
  let dir = target;
  while (!(existsSync(dir) && statSync(dir).isDirectory()) && dirname(dir) !== dir) dir = dirname(dir);
  try {
    return repoRoot(dir);
  } catch {
    return targetPath(input) === null ? repoRoot(input.cwd) : null;
  }
}

/** Whether the call does nothing but write `file`: how an agent repairs a broken rule file. */
export function writesOnly(input: HookInput, file: string): boolean {
  const same = (path: string) => canonical(resolve(input.cwd, path)) === canonical(file);
  const target = targetPath(input);
  if (target !== null) return same(target);
  if (input.tool_name !== 'apply_patch' || typeof input.tool_input.command !== 'string') return false;
  return parsePatch(input.tool_input.command).every((op) => op.op !== 'delete' && same(op.path) && (op.op !== 'update' || op.moveTo === null));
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
  const root = callRoot(input);
  if (root === null) return null;
  const ref = `hook:${input.tool_name}`;
  let changes: ChangeSet;
  let kinds: ReadonlyArray<Rule['kind']>;
  if (input.tool_name === 'Write' || input.tool_name === 'Edit' || input.tool_name === 'MultiEdit') {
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
export function runHook(config: Config, input: HookInput, mode: HookMode, now = new Date(), shellWrites = false): HookResult {
  const silent = { findings: [], deny: null, warn: null };
  const event = input.hook_event_name ?? 'PreToolUse';
  const after = event === 'PostToolUse' || event === 'PostToolUseFailure' ? event : undefined;
  if (after === undefined && event !== 'PreToolUse') return silent;
  const shell = shellWrites && !input.cursor && input.tool_name === 'Bash';
  if (after !== undefined && !shell) return silent;
  const root = callRoot(input);
  if (root === null) return silent;
  const id = input.tool_use_id ?? String(input.tool_input.command);
  let result: { ref: string; findings: Violation[] } | null;
  if (after === undefined) result = checkToolCall(config, input);
  else {
    const found = newSince(config, root, id);
    result = found === null ? null : { ref: 'hook:shell', findings: found };
  }
  const said = (level: Violation['level']) => {
    const list = result?.findings.filter((v) => v.level === level) ?? [];
    return mode === 'rules' && list.length > 0 ? reason(list) : null;
  };
  const deny = said('enforce');
  // A command that will not run writes nothing, so there is nothing to remember it by.
  let unchecked: string | null = null;
  if (shell && after === undefined && deny === null) {
    try {
      rememberBefore(config, root, id);
    } catch (error) {
      // The command itself passed; refusing it could also refuse the one that removes the cause.
      unchecked = `GateLocal cannot check what this command writes: ${(error as Error).message}`;
      console.error(unchecked);
    }
  }
  if (!result || result.findings.length === 0) return unchecked === null ? silent : { ...silent, warn: unchecked };
  if (!result || result.findings.length === 0) return silent;
  recordRun(logPath(root), result.ref, result.findings, now);
  const done = (text: string | null) => (text === null || after === undefined ? text : `These lines appeared while the command ran, so they are already written. Fix what it wrote (another call running at the same time may have written some).\n${text}`);
  return { findings: result.findings, deny: done(deny), warn: done(deny === null ? said('warn') : null), ...(after ? { after } : {}) };
}
