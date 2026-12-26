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
// Uses only Node.js built-ins; reads files and runs `git rev-parse` and `node`, nothing else.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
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

const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8' });
if (top.error) block(`cannot run git in ${dir}: ${top.error.message}`);
if (top.status !== 0) process.exit(0); // not a git repository
const root = top.stdout.trim();
if (!existsSync(join(root, 'gatelocal.yml'))) process.exit(0);

const candidates = [
  join(root, 'node_modules', 'gatelocal', 'bin', 'gatelocal.mjs'),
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
