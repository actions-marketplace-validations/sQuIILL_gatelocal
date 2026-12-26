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
import { shorten } from './rules/types.js';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import picomatch from 'picomatch';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { Config, Rule } from './config.js';
import { cleanLine, git, looksUtf16, reallyChanged, repoRoot, statOf, type AddedLine, type ChangeSet, type ChangedFile } from './diff.js';
import { logPath, recordRun } from './log.js';
import { applyChunks, parsePatch } from './patch.js';
import { checkRule, LINE_KINDS, type Violation } from './rules/index.js';
import { stagings, type Staging } from './shell.js';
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
    else out.push({ line: p + i + 1, text: cleanLine(text, p + i + 1) });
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

/** Whether a relative path leaves the folder it is relative to. A name may start with two dots. */
function outside(rel: string): boolean {
  return rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel);
}

/** `path` with symlinks resolved, also for a file that does not exist yet (its nearest existing folder). */
function realPath(path: string): string {
  if (existsSync(path)) return realpathSync.native(path); // the case the disk has, also on macOS
  const parent = dirname(path);
  return parent === path ? path : join(canonical(parent), basename(path));
}

/** `realPath` with names composed, as git reports them on macOS. */
function canonical(path: string): string {
  return process.platform === 'darwin' ? realPath(path).normalize('NFC') : realPath(path);
}

/** The file a Write/Edit/MultiEdit call targets and its content after the call. */
function editedFile(tool: string, input: Record<string, unknown>, root: string, cwd: string): { path: string; before: string | null; after: string } | null {
  const abs = str(input, 'file_path');
  const rel = relative(canonical(root), canonical(isAbsolute(abs) ? abs : resolve(cwd, abs)));
  if (outside(rel)) return null; // outside the repository
  const full = join(root, rel);
  const before = existsSync(full) ? readFileSync(full, 'utf8') : null;
  const path = rel.split('\\').join('/');
  // A Write gives the whole new text, so it is checked as a new file; an edit of UTF-16 cannot be.
  if (before !== null && looksUtf16(before)) {
    if (tool === 'Write') return { path, before: null, after: str(input, 'content') };
    console.error(`gatelocal: not checked (UTF-16 text): ${path}`);
    return null;
  }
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
    return statOf(full)?.isFile() ? readFileSync(full, 'utf8') : null;
  };
}

/** Repo paths the `git add` / `git commit` calls in `command` would stage, or null when they stage nothing. */
export function stagedByCommand(command: string, root: string, cwd: string): ChangedFile[] | null {
  const calls = stagings(command);
  if (calls.length === 0) return null;
  const files = new Map<string, ChangedFile>();
  for (const call of calls) {
    const dir = stagingDir(call, cwd);
    if (ruleRoot(dir, root) !== root) continue; // another repository
    // `git add ':!x' $UNSET` stages all but x: the variable word goes, unless it was the only one.
    const known = call.paths.filter((p) => !/^\$(\w+|\{\w+\}|[@*])$/.test(p));
    const paths = known.some((p) => /^:([!^]|\(exclude)/.test(p)) ? known : call.paths;
    const specs = paths.length > 0 ? pathspecs({ ...call, paths }, dir) : [':/'];
    const list = (part: string[]) => {
      const changed = listNul(dir, ['diff', '--name-status', '--no-renames', '-z', '--', ...part]);
      const untracked = call.untracked
        ? listNul(dir, ['ls-files', '-z', '--full-name', '--others', ...(call.force ? [] : ['--exclude-standard']), '--', ...part])
        : [];
      let modified: Set<string> | null = null; // null: every listed file counts
      if (changed.includes('M')) {
        try {
          modified = reallyChanged(dir, ['--', ...part]);
        } catch {
          // git could not read a file (no access): the command may make it readable and stage all.
        }
      }
      for (let i = 0; i + 1 < changed.length; i += 2) {
        if (changed[i] === 'M' && modified !== null && !modified.has(changed[i + 1])) continue;
        const status = changed[i] === 'D' ? 'deleted' : changed[i] === 'A' ? 'added' : 'modified';
        files.set(changed[i + 1], { path: changed[i + 1], status, added: [] });
      }
      for (const path of untracked) files.set(path, { path, status: 'added', added: [] });
    };
    // All at once, so an exclusion (`:!.env`) applies to the others. A refused one (outside the
    // repository) is found by halving: a process per path would outlast the hook's time.
    const listAll = (part: string[]): void => {
      try {
        list(part);
      } catch {
        if (part.length === 1) return; // git refuses to add it too
        listAll(part.slice(0, part.length >> 1));
        listAll(part.slice(part.length >> 1));
      }
    };
    for (let i = 0; i < specs.length; i += 500) listAll(specs.slice(i, i + 500));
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

/** The repository holding `path`, which need not exist yet; null outside git. */
function rootOf(path: string): string | null {
  let dir = path;
  while (!(existsSync(dir) && statSync(dir).isDirectory()) && dirname(dir) !== dir) dir = dirname(dir);
  try {
    return repoRoot(dir);
  } catch (error) {
    const said = String((error as { stderr?: string }).stderr);
    if (/not a git repository|must be run in a work tree/.test(said)) return null;
    throw error; // a repository git cannot read is not one without rules
  }
}

/**
 * The repository whose rules apply to `path`: the nearest folder above it with `.git`. One nested
 * inside `outer` without its own rule file stays `outer`'s. Looks at the file system only, so a
 * patch of many files starts no process per file.
 */
function ruleRoot(path: string, outer: string): string | null {
  const top = canonical(outer);
  for (let dir = canonical(path); ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) {
      if (dir === top) return outer;
      const nested = !outside(relative(top, dir));
      if (!nested || existsSync(join(dir, 'gatelocal.yml'))) return dir;
    }
    if (dirname(dir) === dir) return null;
  }
}

/** The folder a shell call starts in; Codex and Cursor may name one. */
function shellDir(input: HookInput): string {
  const dir = input.tool_input.cwd;
  return typeof dir === 'string' && dir !== '' ? resolve(input.cwd, dir) : input.cwd;
}

/** `~` as the shell reads an unquoted one. */
function home(path: string, expands: Set<string>): string {
  return expands.has(path) && (path === '~' || path.startsWith('~/')) ? homedir() + path.slice(1) : path;
}

/** Where one `git add` / `git commit` of a command line runs. */
function stagingDir(call: Staging, start: string): string {
  let dir = start;
  for (const next of call.dirs.map((d) => home(d, call.expands))) if (existsSync(resolve(dir, next))) dir = resolve(dir, next);
  return dir;
}

/** The names in a folder; none when it is not one or cannot be read, as the shell finds none. */
function names(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
}

/** What the shell makes of a glob: names in one folder per part, no dotfiles for `*`; itself if none. */
function expandGlob(pattern: string, dir: string): string[] {
  const absolute = pattern.startsWith('/');
  let found = [absolute ? '/' : ''];
  for (const part of pattern.split('/').filter((p) => p !== '')) {
    if (!/[*?[]/.test(part)) {
      found = found.map((f) => (f === '' || f === '/' ? f + part : `${f}/${part}`));
      continue;
    }
    const fits = picomatch(part.replace(/\[!/g, '[^').replace(/^!/, '\\!'), { dot: false, noglobstar: true });
    found = found.flatMap((f) => {
      return names(resolve(dir, f === '' ? '.' : f))
        .filter((name) => fits(name))
        .map((name) => (f === '' || f === '/' ? f + name : `${f}/${name}`));
    });
    if (found.length > 2000) return [pattern];
  }
  const real = found.filter((f) => {
    try {
      return lstatSync(resolve(dir, f), { throwIfNoEntry: false }) !== undefined; // a dangling link too
    } catch {
      return false; // a plain file where a folder is expected, a link loop, no access
    }
  });
  return real.length > 0 ? real : [pattern];
}

/** The pathspecs git receives, with the shell's own expansion done. */
function pathspecs(call: Staging, dir: string): string[] {
  return call.paths.flatMap((spec) => {
    if (!call.expands.has(spec)) return [spec];
    const path = home(spec, call.expands);
    // zsh recurses on `**` as git's own pattern does, so that one is left to git.
    return /[*?[]/.test(path) && !path.includes('**') ? expandGlob(path, dir) : [path];
  });
}

/**
 * Every repository the call changes, the agent's own first. A written file has one. A shell call
 * or a patch always includes the agent's repository, plus each other one (a worktree, a nested or
 * a neighbouring checkout) that a `git add` / `git commit` runs in or a patched file belongs to.
 */
export function callRoots(input: HookInput): string[] {
  const target = targetPath(input);
  if (target !== null) {
    const root = rootOf(target);
    return root === null ? [] : [root];
  }
  const own = agentRoot(input);
  const places: string[] = [];
  const command = input.tool_input.command;
  if (typeof command === 'string' && input.tool_name === 'Bash') {
    const start = shellDir(input);
    places.push(start, ...stagings(command).map((call) => stagingDir(call, start)));
  } else if (typeof command === 'string' && input.tool_name === 'apply_patch' && command.includes('*** Begin Patch')) {
    for (const op of parsePatch(command)) {
      places.push(resolve(input.cwd, op.path));
      if (op.op === 'update' && op.moveTo !== null) places.push(resolve(input.cwd, op.moveTo));
    }
  }
  const roots = places.map((place) => ruleRoot(place, own ?? place)).filter((root): root is string => root !== null);
  return [...new Set(own === null ? roots : [own, ...roots])];
}

/**
 * The repository the agent works in: the one its shell is in, or the project's when the shell is
 * outside every repository. Fails, and so blocks the call, when git cannot say.
 */
export function agentRoot(input: HookInput): string | null {
  const project = process.env.CLAUDE_PROJECT_DIR;
  return rootOf(input.cwd) ?? (project ? rootOf(project) : null);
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
    if (outside(rel)) return null; // outside the repository
    return ruleRoot(resolve(cwd, path), root) === root ? rel : null; // else a nested repository's file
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
export function checkToolCall(config: Config, input: HookInput, root: string): { ref: string; findings: Violation[] } | null {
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
    const staged = stagedByCommand(str(input.tool_input, 'command'), root, shellDir(input));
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
    .map((v) => `GateLocal [${v.rule}] ${v.path}${v.line ? `:${v.line}` : ''}: ${v.message} (${v.source}). Found: ${shorten(v.detail)}`)
    .join('\n');
}

/** One answer for a call checked against several repositories. */
export function mergeResults(results: HookResult[]): HookResult {
  const join = (texts: Array<string | null>) => {
    const said = texts.filter((t): t is string => t !== null);
    return said.length > 0 ? said.join('\n') : null;
  };
  const deny = join(results.map((r) => r.deny));
  const after = results.find((r) => r.after)?.after;
  return {
    findings: results.flatMap((r) => r.findings),
    deny,
    warn: deny === null ? join(results.map((r) => r.warn)) : null,
    ...(after ? { after } : {}),
  };
}

/** Checks one tool call against one repository it changes, logs its findings, and decides whether it runs. */
export function runHook(
  config: Config,
  input: HookInput,
  mode: HookMode,
  now = new Date(),
  shellWrites = false,
  root: string | null = callRoots(input)[0] ?? null
): HookResult {
  const silent = { findings: [], deny: null, warn: null };
  const event = input.hook_event_name ?? 'PreToolUse';
  const after = event === 'PostToolUse' || event === 'PostToolUseFailure' ? event : undefined;
  if (after === undefined && event !== 'PreToolUse') return silent;
  const shell = shellWrites && !input.cursor && input.tool_name === 'Bash';
  if (after !== undefined && !shell) return silent;
  if (root === null) return silent;
  const id = input.tool_use_id ?? String(input.tool_input.command);
  let result: { ref: string; findings: Violation[] } | null;
  if (after === undefined) result = checkToolCall(config, input, root);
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
  recordRun(logPath(root), result.ref, result.findings, now);
  const done = (text: string | null) => (text === null || after === undefined ? text : `These lines appeared while the command ran, so they are already written. Fix what it wrote (another call running at the same time may have written some).\n${text}`);
  return { findings: result.findings, deny: done(deny), warn: done(deny === null ? said('warn') : null), ...(after ? { after } : {}) };
}
