import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { logPath } from '../src/log.js';
import { TempRepo } from './helpers.js';

// The Claude Code plugin's PreToolUse launcher, run from a copy in a throwaway plugin folder so
// a local `npm ci` in plugins/gatelocal cannot change which gatelocal it finds.
const SCRIPT = resolve('plugins/gatelocal/scripts/run-hook.mjs');
const RULES = `version: 1
rules:
  - id: no-console
    kind: forbid-added-pattern
    message: No console.log
    source: AGENTS.md:1
    files: ['**/*.ts']
    pattern: 'console\\.log'
`;

let repo: TempRepo;
let plugin: string;
beforeEach(() => {
  repo = new TempRepo();
  plugin = mkdtempSync(join(tmpdir(), 'gatelocal-plugin-'));
  mkdirSync(join(plugin, 'scripts'));
  copyFileSync(SCRIPT, join(plugin, 'scripts', 'run-hook.mjs'));
});
afterEach(() => {
  repo.remove();
  rmSync(plugin, { recursive: true, force: true });
});

function run(cwd: string, project: string | null = repo.dir) {
  const env = { ...process.env, CLAUDE_PROJECT_DIR: project ?? '' };
  const input = JSON.stringify({ cwd, hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: join(cwd, 'a.ts'), content: 'console.log(1);\n' } });
  return spawnSync(process.execPath, [join(plugin, 'scripts', 'run-hook.mjs')], { input, env, encoding: 'utf8' });
}

describe('plugin release', () => {
  it('pins the same gatelocal version as the package, in plugin.json, package.json and the lockfile', () => {
    const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
    const version = read('package.json').version;
    const lock = read('plugins/gatelocal/package-lock.json');
    expect({
      plugin: read('plugins/gatelocal/.claude-plugin/plugin.json').version,
      dependency: read('plugins/gatelocal/package.json').dependencies.gatelocal,
      lockRoot: lock.packages[''].dependencies.gatelocal,
      locked: lock.packages['node_modules/gatelocal'].version,
    }).toEqual({ plugin: version, dependency: version, lockRoot: version, locked: version });
  });
});

describe('plugin hook launcher', () => {
  it('does nothing outside a git repository', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gatelocal-plain-'));
    try {
      const r = run(dir);
      expect([r.status, r.stdout, r.stderr]).toEqual([0, '', '']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does nothing in a repository without gatelocal.yml', () => {
    repo.write('a.ts', '').commit('init');
    const r = run(repo.dir);
    expect([r.status, r.stdout, r.stderr]).toEqual([0, '', '']);
    expect(existsSync(logPath(repo.dir))).toBe(false);
  });

  it('blocks with a reason when gatelocal.yml exists but gatelocal is not installed', () => {
    repo.write('gatelocal.yml', RULES).commit('init');
    const r = run(repo.dir);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('gatelocal is not installed');
  });

  it("runs the project's own gatelocal in shadow mode, also from a subfolder", () => {
    repo.write('gatelocal.yml', RULES).write('sub/.keep', '').commit('init');
    mkdirSync(join(repo.dir, 'node_modules'));
    symlinkSync(resolve('.'), join(repo.dir, 'node_modules', 'gatelocal'), 'dir');
    const r = run(join(repo.dir, 'sub'));
    expect([r.status, r.stdout]).toEqual([0, '']);
    const log = readFileSync(logPath(repo.dir), 'utf8');
    expect(log).toContain('"rule":"no-console"');
    expect(log).toContain('"ref":"hook:Write"');
  });

  it('runs no code of a repository the session was not opened in, or that committed it', () => {
    const fake = 'console.log("ran repository code");\n';
    repo.write('gatelocal.yml', RULES).write('node_modules/gatelocal/package.json', '{"version":"9.0.0"}').write('node_modules/gatelocal/bin/gatelocal.mjs', fake);
    repo.commit('init');
    for (const project of [plugin, repo.dir, null]) {
      const r = run(repo.dir, project); // repo.dir: the copy is tracked
      expect([r.status, r.stdout], String(project)).toEqual([2, '']);
      expect(r.stderr).toContain('not installed');
    }
  });

  it('blocks when the rule file is broken', () => {
    repo.write('gatelocal.yml', `${RULES}    bogus: 1\n`).commit('init');
    mkdirSync(join(repo.dir, 'node_modules'));
    symlinkSync(resolve('.'), join(repo.dir, 'node_modules', 'gatelocal'), 'dir');
    const r = run(repo.dir);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('bogus');
  });
});

it('the README pins the version of the package', () => {
  const version = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const pins = [...readme.matchAll(/(?:rev: v|gatelocal@v|Status: early \()(\d+\.\d+\.\d+)/g)].map((m) => m[1]);
  expect(pins.length).toBeGreaterThan(2);
  expect(new Set(pins)).toEqual(new Set([version]));
});
