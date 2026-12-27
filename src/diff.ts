/**
 * Reads a change set from git: the staged index, or one commit against its first parent.
 * Only read-only git commands are used.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync, type Stats } from 'node:fs';
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path';

/** The id of the empty tree, which depends on the repository's hash function. */
function emptyTree(repo: string): string {
  return git(repo, ['hash-object', '-t', 'tree', '/dev/null']).trim();
}

export type ChangeStatus = 'added' | 'modified' | 'deleted' | 'renamed' | 'copied' | 'type_changed';

export interface AddedLine {
  /** 1-based line number in the file after the change. */
  line: number;
  text: string;
}

export interface ChangedFile {
  path: string;
  status: ChangeStatus;
  /** Path before a rename or copy. */
  oldPath?: string;
  added: AddedLine[];
}

export interface ChangeSet {
  /** `staged` or the commit hash. */
  ref: string;
  files: ChangedFile[];
  /** Content of a file after the change; null when it does not exist there or is not a blob. */
  readFile(path: string): string | null;
}

/**
 * The person's and the repository's git settings must not change what is read or run a program:
 * no fsmonitor command, no index rewrite behind a concurrent `git add`, whole-repository paths.
 */
const SETTINGS = ['core.quotePath=false', 'core.fsmonitor=false', 'diff.autoRefreshIndex=false', 'diff.relative=false', 'log.showSignature=false'];

export function git(repo: string, args: string[]): string {
  return execFileSync('git', [...SETTINGS.flatMap((s) => ['-c', s]), ...args], {
    env: { ...process.env, LC_ALL: 'C' }, // callers tell errors apart by their English text
    cwd: repo,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

const STATUS: Record<string, ChangeStatus> = {
  A: 'added',
  M: 'modified',
  D: 'deleted',
  R: 'renamed',
  C: 'copied',
  T: 'type_changed',
};

/** `stat` or `lstat` that says nothing, not throws, for `a-file/below` (Node 20.6 throws ENOTDIR). */
export function statOf(path: string, follow = true): Stats | undefined {
  try {
    return (follow ? statSync : lstatSync)(path);
  } catch {
    return undefined;
  }
}

/** The paths `git diff --numstat -z` lists; a rename gives its new path. */
function numstat(fields: string[]): Array<{ path: string; binary: boolean }> {
  const out: Array<{ path: string; binary: boolean }> = [];
  for (let i = 0; i < fields.length; i++) {
    const m = /^(\d+|-)\t(\d+|-)\t/.exec(fields[i]);
    if (!m) continue;
    const path = fields[i].slice(m[0].length) || fields[i + 2]; // a rename: old and new follow
    out.push({ path, binary: m[1] === '-' });
  }
  return out;
}

/**
 * Against the working tree, a file that was only touched or rewritten with the same bytes is listed
 * as modified, since the index is not refreshed. `--numstat` leaves such a text file out; a binary
 * one it lists either way, so that one's content is hashed and compared.
 */
function changedFiles(dir: string, args: string[]): Array<{ path: string; binary: boolean }> {
  const counted = numstat(git(dir, ['diff', '--numstat', '-z', ...args]).split('\0'));
  if (!counted.some((f) => f.binary)) return counted;
  // `:<mode> <mode> <id> <id> M`, path; an id of zeros is a working tree file git has not read.
  const raw = git(dir, ['diff', '--raw', '--no-abbrev', '-z', ...args]).split('\0');
  const before = new Map<string, string>();
  for (let i = 0; i + 1 < raw.length; i++) {
    const m = /^:(\d+) (\d+) ([0-9a-f]+) 0+ M$/.exec(raw[i]);
    if (m && m[1] === m[2]) before.set(raw[i + 1], m[3]);
  }
  const unread = counted.filter((f) => f.binary && before.has(f.path)).map((f) => f.path);
  if (unread.length === 0) return counted;
  const root = repoRoot(dir);
  const same = new Set<string>();
  for (let i = 0; i < unread.length; i += 200) {
    const batch = unread.slice(i, i + 200);
    const ids = git(root, ['hash-object', '--', ...batch]).split('\n');
    batch.forEach((path, n) => {
      if (ids[n] === before.get(path)) same.add(path);
    });
  }
  return counted.filter((f) => !same.has(f.path));
}

export function reallyChanged(dir: string, args: string[]): Set<string> {
  return new Set(changedFiles(dir, ['--no-renames', ...args]).map((f) => f.path));
}

/** Parses `git diff --name-status -z` output. */
export function parseNameStatus(raw: string): Array<Omit<ChangedFile, 'added'>> {
  const parts = raw.split('\0').filter((p) => p !== '');
  const out: Array<Omit<ChangedFile, 'added'>> = [];
  for (let i = 0; i < parts.length; ) {
    const code = parts[i++];
    const status = STATUS[code[0]];
    if (!status) throw new Error(`Unknown git status "${code}"`);
    if (status === 'renamed' || status === 'copied') {
      out.push({ status, oldPath: parts[i], path: parts[i + 1] });
      i += 2;
    } else {
      out.push({ status, path: parts[i] });
      i += 1;
    }
  }
  return out;
}

/** Undoes git's C-style quoting of a path ("a\"b" → a"b). */
export function unquoteGitPath(raw: string): string {
  if (!raw.startsWith('"')) return raw;
  const body = raw.slice(1, -1);
  const bytes: number[] = [];
  const simple: Record<string, number> = { n: 10, t: 9, '"': 34, '\\': 92, a: 7, b: 8, f: 12, r: 13, v: 11 };
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch !== '\\') {
      bytes.push(...Buffer.from(ch, 'utf8'));
      continue;
    }
    const next = body[i + 1];
    if (/[0-7]/.test(next)) {
      bytes.push(parseInt(body.slice(i + 1, i + 4), 8));
      i += 3;
    } else {
      bytes.push(simple[next] ?? next.charCodeAt(0));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/**
 * Parses `git diff -U0` output into added lines per new path.
 * `--- ` and `+++ ` are file headers only between `diff --git` and the first hunk; inside a hunk
 * they are a removed line starting with `-- ` or an added line starting with `++ `.
 */
export function parseAddedLines(patch: string): Map<string, AddedLine[]> {
  const result = new Map<string, AddedLine[]>();
  let current: AddedLine[] | null = null;
  let inHeader = false;
  let nextLine = 0;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      current = null;
      inHeader = true;
      continue;
    }
    if (inHeader && line.startsWith('+++ ')) {
      // git ends the header of a path with a space in it with a tab.
      const target = unquoteGitPath(line.slice(4).replace(/\t$/, ''));
      if (target === '/dev/null') {
        current = null;
      } else {
        const path = target.replace(/^b\//, '');
        current = [];
        result.set(path, current);
      }
      continue;
    }
    if (inHeader && line.startsWith('--- ')) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      inHeader = false;
      nextLine = Number(hunk[1]);
      continue;
    }
    if (current && line.startsWith('+')) {
      current.push({ line: nextLine, text: cleanLine(line.slice(1), nextLine) });
      nextLine += 1;
    }
  }
  return result;
}

/** A line as rules see it: without the CR of a CRLF file or the byte order mark of its first line. */
export function cleanLine(text: string, line: number): string {
  const out = text.replace(/\r$/, '');
  return line === 1 ? out.replace(/^\uFEFF/, '') : out;
}

/** What `ref` (`:` for the index, `<sha>:` for a commit) holds: repo path to blob id, listed once. */
function blobs(repo: string, blobPrefix: string): Map<string, string> {
  const commit = blobPrefix.slice(0, -1);
  const out = commit === '' ? git(repo, ['ls-files', '-s', '-z', '--full-name', ':/']) : git(repo, ['ls-tree', '-r', '-z', '--full-tree', commit]);
  const map = new Map<string, string>();
  for (const record of out.split('\0')) {
    const tab = record.indexOf('\t');
    if (tab === -1) continue;
    const [mode, second, third] = record.slice(0, tab).split(' ');
    if (mode === '160000') continue; // a submodule is not a file
    map.set(record.slice(tab + 1), commit === '' ? second : third);
  }
  return map;
}

function lazy<T>(make: () => T): () => T {
  let value: T | undefined;
  return () => (value ??= make());
}

/**
 * UTF-16 read as UTF-8: every other byte of ASCII text is NUL, after a byte order mark (two
 * replacement characters) or without one. An image starting with invalid bytes is not one.
 */
export function looksUtf16(content: string): boolean {
  const at = content.startsWith('\uFFFD\uFFFD') && content[2] !== '\uFFFD' ? 2 : 0;
  const nul = (i: number) => content[at + i] === '\0';
  return (!nul(0) && nul(1) && !nul(2) && nul(3)) || (at === 2 && nul(0) && !nul(1) && nul(2));
}

const MEDIA_FILE = /\.(?:png|jpe?g|gif|webp|avif|ico|bmp|tiff?|pdf|zip|gz|tgz|bz2|xz|7z|mp[34]|mov|avi|wav|ogg|webm|woff2?|ttf|otf|eot|db|sqlite|bin|exe|dll|so|dylib|wasm|class|jar)$/i;

/** Text that tools often write as UTF-16: read only to say it was not checked. */
const OFTEN_UTF16 = /\.(?:strings|ps1|psm1|reg|xml|plist|ini|cfg|conf|csv|tsv|properties|bat|cmd|log)$/i;

/** Which of `paths` have their diff switched off by an attribute (`-diff` or `binary`). */
function withoutDiff(repo: string, paths: string[]): Set<string> {
  const marked = new Set<string>();
  for (let i = 0; i < paths.length; i += 200) {
    const out = git(repo, ['check-attr', '-z', 'diff', '--', ...paths.slice(i, i + 200)]).split('\0');
    for (let n = 0; n + 2 < out.length; n += 3) if (out[n + 2] === 'unset') marked.add(out[n]);
  }
  return marked;
}

/** Says which changed files the line rules could not read, instead of passing them in silence. */
function reportUnread(paths: string[]): void {
  if (paths.length > 0) console.error(`gatelocal: not checked (UTF-16 text): ${paths.join(', ')}`);
}

const TEXT_FILE = /\.(?:[mc]?[jt]sx?|json|ya?ml|toml|md|py|rb|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|php|sh|sql|html|css|scss|vue|svelte|env|txt)$|(?:^|\/)\.env[^/]*$/i;

function buildChangeSet(
  repo: string,
  ref: string,
  diffArgs: string[],
  blobPrefix: string
): ChangeSet {
  const common = ['--no-color', '--no-ext-diff', '-M'];
  const listedNames = parseNameStatus(git(repo, ['diff', ...common, '--name-status', '-z', ...diffArgs]));
  // The person's git configuration must not change what the rules see: prefixes, text conversion,
  // files treated as binary and merged hunks would all hide added lines.
  const stable = ['--src-prefix=a/', '--dst-prefix=b/', '--no-textconv', '--inter-hunk-context=0'];
  const added = parseAddedLines(git(repo, ['diff', ...common, ...stable, '-U0', ...diffArgs]));
  const listed = lazy(() => blobs(repo, blobPrefix));
  const cache = new Map<string, string | null>();
  const readFile = (path: string): string | null => {
    if (!cache.has(path)) {
      const id = listed().get(path);
      cache.set(path, id === undefined ? null : git(repo, ['cat-file', 'blob', id]));
    }
    return cache.get(path) ?? null;
  };
  // A file with a NUL byte or a `-diff` attribute counts as binary and would have no lines. Source
  // files, and any other one that holds no NUL byte, are read as text; images and archives are not.
  const counted = changedFiles(repo, [...common, ...diffArgs]);
  const binary = new Set(counted.filter((f) => f.binary).map((f) => f.path));
  const changed = new Set(counted.map((f) => f.path));
  const names = listedNames.filter((f) => f.status !== 'modified' || changed.has(f.path));
  const candidates = names.filter((f) => f.status !== 'deleted' && binary.has(f.path));
  // The paths are relative to the root, also when `--repo` is a folder inside it.
  // A bare repository has no root folder and needs none.
  const top = candidates.length > 0 && git(repo, ['rev-parse', '--is-inside-work-tree']).trim() === 'true' ? repoRoot(repo) : repo;
  const marked = withoutDiff(top, candidates.map((f) => f.path).filter((p) => !TEXT_FILE.test(p) && !MEDIA_FILE.test(p)));
  const unread: string[] = [];
  for (const f of candidates) {
    // Only source files and files a `-diff` attribute hides: a binary asset is not worth reading.
    if (!TEXT_FILE.test(f.path) && !OFTEN_UTF16.test(f.path) && !marked.has(f.path)) continue;
    let content: string | null;
    try {
      content = readFile(f.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOBUFS') throw error;
      console.error(`gatelocal: not checked (too large): ${f.path}`);
      continue;
    }
    if (content === null) continue;
    if (looksUtf16(content)) {
      unread.push(f.path);
      continue;
    }
    if (content.includes('\0') && !TEXT_FILE.test(f.path)) continue;
    if (OFTEN_UTF16.test(f.path) && !TEXT_FILE.test(f.path) && !marked.has(f.path)) continue;
    const paths = f.oldPath === undefined ? [f.path] : [f.oldPath, f.path];
    const lines = parseAddedLines(git(top, ['--literal-pathspecs', 'diff', ...common, ...stable, '--text', '-U0', ...diffArgs, '--', ...paths]));
    added.set(f.path, lines.get(f.path) ?? []);
  }
  reportUnread(unread);
  return {
    ref,
    files: names.map((f) => ({ ...f, added: f.status === 'deleted' ? [] : added.get(f.path) ?? [] })),
    readFile,
  };
}

/**
 * Everything in the working folder that differs from commit `base`: tracked changes, staged or
 * not, and untracked files that are not ignored.
 */
export function workingChanges(repo: string, base: string): ChangeSet {
  const root = repoRoot(repo);
  const tracked = buildChangeSet(root, 'working', [base], ':');
  // A symlink's content is its target, as in git.
  const read = (path: string): string | null => {
    const full = join(root, path);
    const stat = statOf(full, false);
    if (stat?.isSymbolicLink()) return readlinkSync(full);
    return stat?.isFile() ? readFileSync(full, 'utf8') : null;
  };
  // A plain `mv` shows as a deletion plus an untracked file: the same content is not new.
  const deleted = tracked.files.filter((f) => f.status === 'deleted');
  const before = deleted.length > 0 ? blobs(root, `${base}:`) : new Map<string, string>();
  const moved = new Set(deleted.map((f) => before.get(f.path)));
  const untracked: ChangedFile[] = [];
  const skipped: string[] = [];
  for (const path of git(root, ['ls-files', '-z', '--others', '--exclude-standard']).split('\0')) {
    if (path === '') continue;
    const stat = statOf(join(root, path), false);
    if (!stat?.isFile()) continue;
    let content: string;
    try {
      if (stat.size > MAX_UNTRACKED_BYTES) throw new Error('too large');
      content = readFileSync(join(root, path), 'utf8');
    } catch {
      skipped.push(path);
      continue;
    }
    if (content.includes('\0') && !TEXT_FILE.test(path)) continue;
    const lines = content.split('\n');
    if (content.endsWith('\n')) lines.pop();
    untracked.push({ path, status: 'added', added: lines.map((text, i) => ({ line: i + 1, text: cleanLine(text, i + 1) })) });
  }
  if (moved.size > 0) {
    for (let i = 0; i < untracked.length; i += 200) {
      const batch = untracked.slice(i, i + 200);
      const ids = git(root, ['hash-object', '--', ...batch.map((f) => f.path)]).split('\n');
      batch.forEach((f, n) => {
        if (moved.has(ids[n])) f.added = [];
      });
    }
  }
  if (skipped.length > 0) console.error(`gatelocal: not checked (unreadable or over 2 MB): ${skipped.join(', ')}`);
  return { ref: 'working', files: [...tracked.files, ...untracked], readFile: read };
}

const MAX_UNTRACKED_BYTES = 2 * 1024 * 1024;

/** The commit HEAD points at, or the empty tree before the first commit. */
export function headOrEmpty(repo: string): string {
  try {
    return git(repo, ['rev-parse', '--verify', '-q', 'HEAD']).trim();
  } catch {
    return emptyTree(repo);
  }
}

/** Changes staged in the index of `repo`. */
export function stagedChanges(repo: string): ChangeSet {
  return buildChangeSet(repo, 'staged', ['--cached'], ':');
}

/** Changes introduced by `commit` relative to its first parent (empty tree for a root commit). */
export function commitChanges(repo: string, commit: string): ChangeSet {
  const sha = git(repo, ['rev-parse', '--verify', `${commit}^{commit}`]).trim();
  let base: string;
  try {
    base = git(repo, ['rev-parse', '--verify', '-q', `${sha}^1`]).trim();
  } catch {
    // A shallow clone hides the parents too, and comparing with nothing would call all code new.
    if (/^parent /m.test(git(repo, ['cat-file', 'commit', sha]).split('\n\n')[0])) {
      throw new Error(`the parent of commit ${sha.slice(0, 12)} is not in this clone; fetch more history (actions/checkout: fetch-depth: 0)`);
    }
    base = emptyTree(repo); // root commit has no parent
  }
  return buildChangeSet(repo, sha, [base, sha], `${sha}:`);
}

/** Changes from the merge base of `base` and HEAD to HEAD: what a pull request adds. */
export function rangeChanges(repo: string, base: string): ChangeSet {
  const head = git(repo, ['rev-parse', '--verify', 'HEAD^{commit}']).trim();
  const baseSha = git(repo, ['rev-parse', '--verify', `${base}^{commit}`]).trim();
  const mergeBase = git(repo, ['merge-base', baseSha, head]).trim();
  return buildChangeSet(repo, `${mergeBase}..${head}`, [mergeBase, head], `${head}:`);
}

/** Where the history of `ref` and HEAD part; `ref` itself when they share none. */
export function mergeBase(repo: string, ref: string): string {
  const sha = git(repo, ['rev-parse', '--verify', `${ref}^{commit}`]).trim();
  try {
    return git(repo, ['merge-base', sha, 'HEAD']).trim();
  } catch {
    return sha;
  }
}

/** Content of `path` at `ref`; null when the path does not exist there or is not a blob. */
export function showFile(repo: string, ref: string, path: string, followed = 0): string | null {
  if (path === '..' || path.startsWith('../') || isAbsolute(path)) {
    const full = resolve(repo, path);
    return !process.env.CI && statOf(full)?.isFile() ? readFileSync(full, 'utf8') : null;
  }
  const spec = `${ref}:${path}`;
  // A symlink's blob is its target: follow it, as reading the file on disk does.
  const link = followed < 5 && git(repo, ['ls-tree', '--full-tree', ref, '--', path]).startsWith('120000 ');
  if (link) {
    const to = git(repo, ['cat-file', 'blob', spec]);
    // A relative target is a path in the same commit; only an absolute one has to be located today.
    const full = resolve(repo, posix.dirname(path), to);
    const inside = posix.isAbsolute(to)
      ? relative(realpathSync(repo), existsSync(full) ? realpathSync(full) : full).split(sep).join('/')
      : posix.normalize(posix.join(posix.dirname(path), to));
    if (inside !== '..' && !inside.startsWith('../') && !isAbsolute(inside)) return showFile(repo, ref, inside, followed + 1);
    // Outside the repository there is no history: both sides read the file as it is now.
    if (process.env.CI) return null; // a pull request's link could quote a file of the runner
    return statOf(full)?.isFile() ? readFileSync(full, 'utf8') : null;
  }
  try {
    if (git(repo, ['cat-file', '-t', spec]).trim() !== 'blob') return null;
  } catch {
    return null; // path absent at this ref
  }
  return git(repo, ['cat-file', 'blob', spec]);
}

/** Whether git ignores the repo-relative `path` (`git check-ignore`; exit 1 means it does not). */
export function isIgnored(repo: string, path: string): boolean {
  try {
    git(repo, ['check-ignore', '-q', '--no-index', '--', path]);
    return true;
  } catch (error) {
    if ((error as { status?: number }).status === 1) return false;
    // Outside the repository or beyond a symlink: git cannot say, so it is not reported missing.
    if (/outside (the )?repository|beyond a symbolic link/.test(String((error as { stderr?: string }).stderr))) return true;
    throw error;
  }
}

/** Why `dir` cannot be used as a repository (with or without a working tree), or null when it can. */
export function repositoryProblem(dir: string): string | null {
  // git started in a missing folder fails with ENOENT, the same as when git itself is missing.
  const stat = statOf(dir);
  if (stat === undefined) return `repository folder not found: ${dir}`;
  if (!stat.isDirectory()) return `${dir} is not a folder`;
  try {
    git(dir, ['rev-parse', '--git-dir']);
    return null;
  } catch (error) {
    const said = String((error as { stderr?: string }).stderr ?? '').trim();
    if (said === '') return `${dir}: ${(error as Error).message}`;
    return /not a git repository/.test(said) ? `${dir} is not a git repository` : `${dir}: ${said}`;
  }
}

/** Path of the repository's top folder. */
export function repoRoot(repo: string): string {
  return git(repo, ['rev-parse', '--show-toplevel']).trim();
}

/**
 * Every file at `ref` that `include` accepts, as if one change had added all of it: each line is
 * an added line. Files with a NUL byte count as binary and get no added lines. Used to list the
 * findings that already exist in a tree (`baseline`).
 */
export function treeChanges(from: string, ref: string, include: (path: string) => boolean): ChangeSet {
  const repo = repoRoot(from); // `ls-tree` lists only the folder it runs in
  const sha = git(repo, ['rev-parse', '--verify', `${ref}^{commit}`]).trim();
  const paths = git(repo, ['ls-tree', '-r', '-z', '--name-only', sha])
    .split('\0')
    .filter((p) => p !== '' && include(p));
  const cache = new Map<string, string | null>();
  const read = (path: string): string | null => {
    if (!cache.has(path)) cache.set(path, showFile(repo, sha, path));
    return cache.get(path) ?? null;
  };
  return {
    ref: sha,
    files: paths.map((path) => {
      const content = read(path) ?? '';
      const added =
        content === '' || content.includes('\0')
          ? []
          : content
              .replace(/\n$/, '')
              .split('\n')
              .map((text, i) => ({ line: i + 1, text: cleanLine(text, i + 1) }));
      return { path, status: 'added' as const, added };
    }),
    readFile: read,
  };
}

/** Repo-relative paths of tracked files and of untracked files git does not ignore. */
export function listFiles(repo: string): string[] {
  return git(repo, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']).split('\0').filter((p) => p !== '');
}
