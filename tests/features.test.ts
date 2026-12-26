import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hookOutput, parseHookInput } from '../src/agents.js';
import { parseConfig } from '../src/config.js';
import { runHook, type HookInput } from '../src/hook.js';
import { ruleStats, type LogEvent } from '../src/log.js';
import { nextStep } from '../src/readiness.js';
import { ruleVersion } from '../src/rules/types.js';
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
    expect(hookOutput(result, 'claude')).toMatchObject({ decision: 'block', reason: expect.stringContaining('already written') });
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

  it('stays quiet without a record from before, also for a second hook, and without the option', () => {
    repo.write('b.ts', 'console.log(1)\n');
    expect(hook('PostToolUse').findings).toEqual([]);
    repo.write('b.ts', '');
    hook('PreToolUse');
    repo.write('b.ts', 'console.log(2)\n');
    expect(hook('PostToolUse').findings).toHaveLength(1);
    expect(hook('PostToolUse').findings).toEqual([]);
    expect(runHook(config(), event('PostToolUse'), 'rules').findings).toEqual([]);
  });

  it('does not report what a checkout or a plain move brings along', () => {
    repo.git('checkout', '-q', '-b', 'other');
    repo.write('theirs.ts', 'console.log("theirs")\n').commit('theirs');
    repo.git('checkout', '-q', 'main');
    hook('PreToolUse');
    repo.git('checkout', '-q', 'other');
    expect(hook('PostToolUse').findings).toEqual([]);
    hook('PreToolUse');
    renameSync(join(repo.dir, 'a.ts'), join(repo.dir, 'moved.ts'));
    expect(hook('PostToolUse').findings).toEqual([]);
    repo.write('dirty.ts', 'console.log("mine")\n');
    hook('PreToolUse');
    renameSync(join(repo.dir, 'dirty.ts'), join(repo.dir, 'dirty2.ts'));
    expect(hook('PostToolUse').findings).toEqual([]);
  });

  it('skips what it cannot read and still checks the rest', () => {
    hook('PreToolUse');
    repo.write('big.bin', 'x'.repeat(3 * 1024 * 1024)).write('b.ts', 'console.log(1)\n');
    expect(hook('PostToolUse').findings.map((v) => v.path)).toEqual(['b.ts']);
  });

  it('works before the first commit', () => {
    const fresh = new TempRepo();
    try {
      const call = (name: string) => runHook(config(), { ...event(name), cwd: fresh.dir }, 'rules', new Date(), true);
      call('PreToolUse');
      fresh.write('b.ts', 'console.log(1)\n');
      expect(call('PostToolUse').findings).toHaveLength(1);
    } finally {
      fresh.remove();
    }
  });

  it('never exits 2 after a command, and says what went unchecked', () => {
    const CLI = resolve(__dirname, '../src/cli.ts');
    const TSX = resolve(__dirname, '../node_modules/.bin/tsx');
    repo.write('gatelocal.yml', 'version: 1\nrules: []\n');
    const run = spawnSync(TSX, [CLI, 'hook', '--shell-writes'], { cwd: repo.dir, input: JSON.stringify(event('PostToolUse')), encoding: 'utf8' });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('could not check');
  });

  it('lets Cursor’s after-call events pass', () => {
    const raw = JSON.stringify({ cursor_version: '1', hook_event_name: 'postToolUse', workspace_roots: [repo.dir], tool_name: 'Shell' });
    expect(runHook(config(), parseHookInput(raw), 'rules', new Date(), true).findings).toEqual([]);
  });
});

describe('rule readiness', () => {
  const stats = (hit: number, wrong: number) => ({ rule: 'r', findings: hit + wrong, hit, false: wrong, unmarked: 0, older: 0 });
  it('advises from the marks and the current level', () => {
    expect(nextStep(stats(3, 0), 'shadow')).toBe('mark 7 more to judge');
    expect(nextStep(stats(10, 0), 'shadow')).toBe('ready for warn');
    expect(nextStep(stats(9, 1), 'warn')).toBe('ready for enforce');
    expect(nextStep(stats(8, 2), 'warn')).toContain('keep the level');
    expect(nextStep(stats(3, 2), 'enforce')).toContain('noisy');
    expect(nextStep(stats(10, 0), null)).toBe('not in the rule file');
  });

  it('does not judge a changed rule by the marks of its earlier version', () => {
    const version = (extra: string) => ruleVersion(parseConfig(`${yaml}${extra}`).rules[0]);
    expect(version("\n    level: shadow\n    reason: x")).toBe(version(''));
    expect(version("\n    allow: ['gen/**']")).not.toBe(version(''));
    expect(version("\n    allow: ['a/**', 'b/**']")).toBe(version("\n    allow: ['b/**', 'a/**']"));
    const finding = (id: string, ruleV?: string): LogEvent => ({
      type: 'finding', id, at: '2026-12-01T10:00:00.000Z', ref: 'staged', rule: 'nolog', kind: 'forbid-added-pattern',
      path: `${id}.ts`, line: 1, detail: 'console.log(1)', message: 'm', source: 's', ruleVersion: ruleV,
    });
    const events: LogEvent[] = [finding('old', 'aaa'), finding('none'), finding('new', version('')), { type: 'mark', id: 'old', verdict: 'false', at: '2026-12-02T10:00:00.000Z' }];
    expect(ruleStats(events, new Map([['nolog', version('')]]))[0]).toMatchObject({ findings: 1, false: 0, older: 2 });
    expect(ruleStats(events)[0]).toMatchObject({ findings: 3, false: 1, older: 0 });
  });

  it('is printed by stats', () => {
    const CLI = resolve(__dirname, '../src/cli.ts');
    const TSX = resolve(__dirname, '../node_modules/.bin/tsx');
    repo.write('gatelocal.yml', `${yaml}\n`).write('b.ts', 'console.log(1)\n').stage('b.ts');
    spawnSync(TSX, [CLI, 'check'], { cwd: repo.dir });
    const out = spawnSync(TSX, [CLI, 'stats'], { cwd: repo.dir, encoding: 'utf8' }).stdout;
    expect(out).toContain('nolog\tenforce\t1\t0\t0\t1\t-\t0\tmark 10 more to judge');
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
    expect(setupHooks(repo.dir, ['claude', 'codex', 'cursor']).every((l) => l.includes('left unchanged'))).toBe(true);
  });

  it('brings an older hook up to date and keeps the rest of its command', () => {
    const command = './node_modules/.bin/gatelocal hook --mode shadow --config rules.yml';
    repo.write('.claude/settings.json', JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command }] }] } }));
    expect(setupHooks(repo.dir, ['claude'], 'rules')[0]).toContain('updated PreToolUse');
    expect(read('.claude/settings.json').hooks.PreToolUse[0].hooks[0].command).toBe(
      '"${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel)}"/node_modules/.bin/gatelocal hook --mode rules --config rules.yml --shell-writes'
    );
  });

  it('writes nothing when one file cannot be read', () => {
    repo.write('.cursor/hooks.json', '{ broken');
    expect(() => setupHooks(repo.dir, ['claude', 'cursor'], 'shadow')).toThrow('left alone');
    expect(existsSync(join(repo.dir, '.claude/settings.json'))).toBe(false);
  });
});
