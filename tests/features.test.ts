import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hookOutput, parseHookInput } from '../src/agents.js';
import { parseConfig } from '../src/config.js';
import { runHook, type HookInput } from '../src/hook.js';
import { nextStep } from '../src/readiness.js';
import { setupHooks } from '../src/setup.js';
import { TempRepo } from './helpers.js';

const yaml = [
  'version: 1',
  'rules:',
  '  - id: nolog',
  '    kind: forbid-added-pattern',
  "    files: ['**/*.ts']",
  "    pattern: 'console\\.log'",
  "    message: 'no log'",
  "    source: 'AGENTS.md:1'",
].join('\n');
const config = () => parseConfig(yaml);

let repo: TempRepo;
beforeEach(() => {
  repo = new TempRepo();
  repo.write('a.ts', 'console.log("old")\n').commit('init');
});
afterEach(() => repo.remove());

const event = (name: string, command = 'x', id = 't1'): HookInput => ({
  cwd: repo.dir,
  hook_event_name: name,
  tool_use_id: id,
  tool_name: 'Bash',
  tool_input: { command },
});
const hook = (name: string, mode: 'shadow' | 'rules' = 'rules') => runHook(config(), event(name), mode, new Date(), true);

describe('shell writes', () => {
  it('reports only what the command wrote, in new and changed files', () => {
    repo.write('dirty.ts', 'console.log("mine")\n');
    expect(hook('PreToolUse')).toMatchObject({ findings: [] });
    repo.write('a.ts', 'console.log("old")\nconsole.log("new")\n').write('sub/b.ts', 'console.log(2)\n');
    const result = hook('PostToolUse');
    expect(result.findings.map((v) => [v.path, v.line])).toEqual([['a.ts', 2], ['sub/b.ts', 1]]);
    expect(hookOutput(result, 'claude')).toMatchObject({ decision: 'block', reason: expect.stringContaining('already ran') });
  });

  it('tells a failed command’s agent through context, and stays quiet in shadow mode', () => {
    hook('PreToolUse');
    repo.write('b.ts', 'console.log(1)\n');
    expect(hookOutput(hook('PostToolUseFailure'), 'codex')).toMatchObject({ hookSpecificOutput: { hookEventName: 'PostToolUseFailure' } });
    hook('PreToolUse', 'shadow');
    repo.write('c.ts', 'console.log(1)\n');
    const quiet = hook('PostToolUse', 'shadow');
    expect(quiet.findings).toHaveLength(1);
    expect(hookOutput(quiet, 'claude')).toBeNull();
  });

  it('refuses to guess without a record from before, and does nothing without the option', () => {
    expect(() => hook('PostToolUse')).toThrow('--shell-writes');
    expect(runHook(config(), event('PostToolUse'), 'rules').findings).toEqual([]);
  });

  it('lets Cursor’s after-call events pass', () => {
    const raw = JSON.stringify({ cursor_version: '1', hook_event_name: 'postToolUse', workspace_roots: [repo.dir], tool_name: 'Shell' });
    expect(runHook(config(), parseHookInput(raw), 'rules', new Date(), true).findings).toEqual([]);
  });
});

describe('rule readiness', () => {
  const stats = (hit: number, wrong: number) => ({ rule: 'r', findings: hit + wrong, hit, false: wrong, unmarked: 0 });
  it('advises from the marks and the current level', () => {
    expect(nextStep(stats(3, 0), 'shadow')).toBe('mark 7 more to judge');
    expect(nextStep(stats(10, 0), 'shadow')).toBe('ready for warn');
    expect(nextStep(stats(9, 1), 'warn')).toBe('ready for enforce');
    expect(nextStep(stats(8, 2), 'warn')).toContain('keep the level');
    expect(nextStep(stats(3, 2), 'enforce')).toContain('noisy');
    expect(nextStep(stats(10, 0), null)).toBe('not in the rule file');
  });

  it('is printed by stats', () => {
    const CLI = resolve(__dirname, '../src/cli.ts');
    const TSX = resolve(__dirname, '../node_modules/.bin/tsx');
    repo.write('gatelocal.yml', `${yaml}\n`).write('b.ts', 'console.log(1)\n').stage('b.ts');
    spawnSync(TSX, [CLI, 'check'], { cwd: repo.dir });
    const out = spawnSync(TSX, [CLI, 'stats'], { cwd: repo.dir, encoding: 'utf8' }).stdout;
    expect(out).toContain('nolog\tenforce\t1\t0\t0\t1\t-\tmark 10 more to judge');
  });
});

describe('setup', () => {
  const read = (file: string) => JSON.parse(readFileSync(join(repo.dir, file), 'utf8'));

  it('adds the entries, keeps what was there and does not add twice', () => {
    repo.write('.claude/settings.json', JSON.stringify({ model: 'x', hooks: { PreToolUse: [{ matcher: 'Read', hooks: [] }] } }));
    setupHooks(repo.dir, ['claude', 'codex', 'cursor'], 'shadow');
    const claude = read('.claude/settings.json');
    expect(claude.model).toBe('x');
    expect(claude.hooks.PreToolUse).toHaveLength(2);
    expect(claude.hooks.PostToolUse[0].hooks[0].command).toContain('--shell-writes');
    expect(read('.codex/hooks.json').hooks.PreToolUse[0].matcher).toBe('Bash|apply_patch');
    expect(read('.cursor/hooks.json')).toMatchObject({ version: 1 });
    expect(setupHooks(repo.dir, ['claude', 'codex', 'cursor'], 'rules').every((l) => l.includes('left unchanged'))).toBe(true);
  });

  it('writes nothing when one file cannot be read', () => {
    repo.write('.cursor/hooks.json', '{ broken');
    expect(() => setupHooks(repo.dir, ['claude', 'cursor'], 'shadow')).toThrow('left alone');
    expect(existsSync(join(repo.dir, '.claude/settings.json'))).toBe(false);
  });
});
