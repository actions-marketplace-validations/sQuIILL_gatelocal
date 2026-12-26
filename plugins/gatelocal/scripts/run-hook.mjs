#!/usr/bin/env node
// Claude Code PreToolUse hook of the GateLocal plugin. The plugin is enabled for every project,
// so this decides whether the project the agent works in has GateLocal rules, and if it has,
// runs `gatelocal hook --mode shadow` on the tool call (findings are logged, nothing is blocked).
//
// - Not inside a git repository, or no gatelocal.yml at its root: nothing to check, exit 0.
// - gatelocal.yml exists: the project's own installed gatelocal runs it (the same version as its
//   pre-commit hook and CI), else the copy installed with the plugin. If neither exists, exit 2:
//   the project has rules that cannot be checked, and Claude Code blocks the call with the reason.
// - A broken rule file or bad input makes gatelocal exit 2, which also blocks (fail closed).
//
// Uses only Node.js built-ins; reads files and runs `git rev-parse`, `git ls-files` and `node`.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function block(message) {
  process.stderr.write(`GateLocal plugin: ${message}\n`);
  process.exit(2);
}

const stdin = readFileSync(0, 'utf8');
let cwd;
let file;
try {
  const event = JSON.parse(stdin);
  cwd = event.cwd;
  file = event.tool_input?.file_path;
} catch {
  // Let gatelocal report the malformed input; it exits 2.
}
if (typeof cwd !== 'string') cwd = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();

// A written file may be in another checkout than the agent's (a worktree): its rules apply.
let dir = cwd;
if (typeof file === 'string') {
  dir = dirname(resolve(cwd, file));
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
}

function git(at, args) {
  return spawnSync('git', ['-c', 'core.fsmonitor=false', ...args], { cwd: at, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
}

/** Whether a folder at or above `at` has a rule file. */
function ruled(at) {
  for (let dir = resolve(at); ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'gatelocal.yml'))) return true;
    if (dirname(dir) === dir) return false;
  }
}

/**
 * The root of the repository holding `at`, or null outside one. When git fails for another reason
 * the call is blocked only where there are rules: other projects must stay usable.
 */
function repository(at) {
  const run = git(at, ['rev-parse', '--show-toplevel']);
  if (run.status === 0) return run.stdout.trim();
  if (/not a git repository|must be run in a work tree/.test(run.stderr)) return null;
  if (!ruled(at)) return null;
  return block(`git cannot read the repository at ${at}: ${run.error?.message ?? run.stderr.trim()}`);
}

const root = repository(dir);
if (root === null) process.exit(0);
if (!existsSync(join(root, 'gatelocal.yml'))) process.exit(0);

// A repository's own copy is code from that repository: run it only for the project the session
// was opened in, and only when it was installed there, not committed to it.
const project = process.env.CLAUDE_PROJECT_DIR;
const own =
  typeof project === 'string' &&
  existsSync(project) &&
  repository(project) === root &&
  // Committed under any spelling (a case-insensitive disk), or `node_modules` linked elsewhere.
  git(root, ['ls-files', '--', ':(icase)node_modules']).stdout === '' && // undefined when git failed
  // The folder must be spelled exactly so: a disk may open `node_moduleſ` under this name.
  readdirSync(root).includes('node_modules') &&
  lstatSync(join(root, 'node_modules')).isDirectory();
const candidates = [
  ...(own ? [join(root, 'node_modules', 'gatelocal', 'bin', 'gatelocal.mjs')] : []),
  join(pluginRoot, 'node_modules', 'gatelocal', 'bin', 'gatelocal.mjs'),
];
const bin = candidates.find((path) => existsSync(path));
if (!bin) {
  block(
    `${join(root, 'gatelocal.yml')} exists but gatelocal is not installed. ` +
      'Run `npm install --save-dev gatelocal` in the project, or reinstall the plugin so Claude Code installs its dependencies.',
  );
}

// Checking what a shell command wrote needs gatelocal 0.6.0; an older copy only checks before a call.
const [major, minor] = JSON.parse(readFileSync(join(dirname(bin), '..', 'package.json'), 'utf8')).version.split('.').map(Number);
const shellWrites = major > 0 || minor >= 6;
let event;
try {
  event = JSON.parse(stdin).hook_event_name;
} catch {
  event = undefined; // gatelocal reports the unreadable input itself
}
if (!shellWrites && typeof event === 'string' && event.startsWith('Post')) process.exit(0);

const run = spawnSync(process.execPath, [bin, 'hook', '--mode', 'shadow', ...(shellWrites ? ['--shell-writes'] : [])], { input: stdin, stdio: ['pipe', 'inherit', 'inherit'] });
if (run.error) block(`cannot run ${bin}: ${run.error.message}`);
process.exit(run.status ?? 2);
