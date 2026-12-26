import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { parseConfig } from '../src/config.js';
import { stagedChanges } from '../src/diff.js';
import { runHook, stagedByCommand, writesOnly, type HookInput } from '../src/hook.js';
import { ruleStats, summarize, weeklyStats, type LogEvent } from '../src/log.js';
import { runRules } from '../src/rules/index.js';
import { stagings } from '../src/shell.js';
import { TempRepo } from './helpers.js';

const config = () =>
  parseConfig(
    [
      'version: 1',
      'rules:',
      '  - id: nolog',
      '    kind: forbid-added-pattern',
      "    files: ['**/*.ts']",
      "    pattern: 'console\\.log|debugger;$'",
      "    message: 'no log'",
      "    source: 'AGENTS.md:1'",
    ].join('\n')
  );

let repo: TempRepo;
beforeEach(() => {
  repo = new TempRepo();
  repo.write('README.md', 'x\n').commit('init');
});
afterEach(() => repo.remove());

const found = () => runRules(config(), stagedChanges(repo.dir)).map((v) => `${v.path}:${v.line}`);
const input = (tool: string, toolInput: Record<string, unknown>, cwd = repo.dir): HookInput => ({
  cwd,
  hook_event_name: 'PreToolUse',
  tool_name: tool,
  tool_input: toolInput,
});

describe('staged diff', () => {
  it('sees a file with a space in its name, CRLF lines and a file git calls binary', () => {
    repo.write('src/my file.ts', 'console.log(1)\n').write('crlf.ts', 'debugger;\r\n').write('nul.ts', 'console.log(1)\n\0\n').stage();
    expect(found().sort()).toEqual(['crlf.ts:1', 'nul.ts:1', 'src/my file.ts:1']);
  });

  it('is not changed by the person’s git configuration', () => {
    repo.git('config', 'diff.mnemonicPrefix', 'true');
    repo.git('config', 'diff.interHunkContext', '10');
    repo.write('a.ts', '1\n2\n3\n4\n5\n').commit('a');
    repo.write('a.ts', 'console.log(0)\n2\n3\n4\nconsole.log(5)\n').stage();
    expect(found()).toEqual(['a.ts:1', 'a.ts:5']);
  });
});

describe('git add in a command', () => {
  const staged = (command: string, cwd = repo.dir) => (stagedByCommand(command, repo.dir, cwd) ?? []).map((f) => f.path).sort();

  it('expands folders, quotes, bundled flags, cd and subshells', () => {
    repo.write('cfg/x', '1\n').commit('cfg');
    repo.write('secrets/.env', 'K=1\n').write('cfg/.env', 'K=1\n');
    for (const command of ['git add secrets/', "git add 'secrets/.env'", 'git add ".env" secrets', 'cd secrets && git add .env', 'git -C secrets add .']) {
      expect(staged(command), command).toContain('secrets/.env');
    }
    for (const command of ['git add cfg/', 'git add -Av', 'git add -fA', '(git add -A)', 'FOO=1 git add --all; echo ok']) {
      expect(staged(command), command).toContain('cfg/.env');
    }
  });

  it('follows comments, subshells, stage, if and a git given by path', () => {
    repo.write('.env', 'K=1\n').write('sub/x', '1\n');
    for (const command of ["ls # don't\ngit add .env", '(cd sub && ls); git add .env', 'if git add .env; then echo; fi', 'git stage .env', '/usr/bin/git add .env', 'cd sub && cd - && git add .env']) {
      expect(staged(command), command).toContain('.env');
    }
    expect(stagings('ls # ; git add .env')).toEqual([]);
  });

  it('ignores text that only mentions git add, and limits . to the folder it runs in', () => {
    repo.write('docs/a.md', 'a\n').write('.env', 'K=1\n');
    expect(stagings('echo "do not run git add -A here"')).toEqual([]);
    expect(stagings('git commit -m "explain the -a flag"')).toEqual([]);
    expect(stagings("git commit -m \"$(cat <<'EOF'\nit's: git add -A\nEOF\n)\"")).toEqual([]);
    expect(staged('git add -A docs')).toEqual(['docs/a.md']);
    expect(staged('git add .', join(repo.dir, 'docs'))).toEqual(['docs/a.md']);
  });
});

describe('agent hook', () => {
  it('matches an edit across CRLF and curly quotes, as the agents do', () => {
    repo.write('a.ts', 'say(“hi”);\r\none\r\ntwo\r\n');
    const edit = (old_string: string, new_string: string) =>
      runHook(config(), input('Edit', { file_path: join(repo.dir, 'a.ts'), old_string, new_string }), 'rules').findings.map((v) => v.line);
    expect(edit('one\ntwo', 'one\nconsole.log(2)')).toEqual([3]);
    expect(edit('say("hi");', 'console.log("hi");')).toEqual([1]);
  });

  it('judges a written file by its own repository, not the folder the agent is in', () => {
    const other = new TempRepo();
    try {
      const file = join(repo.dir, 'new/b.ts');
      const result = runHook(config(), input('Write', { file_path: file, content: 'console.log(1)\n' }, other.dir), 'rules');
      expect(result.findings.map((v) => v.path)).toEqual(['new/b.ts']);
    } finally {
      other.remove();
    }
  });

  it('knows an edit that only repairs the rule file', () => {
    const rules = join(repo.dir, 'gatelocal.yml');
    expect(writesOnly(input('Edit', { file_path: rules }), rules)).toBe(true);
    expect(writesOnly(input('Edit', { file_path: join(repo.dir, 'a.ts') }), rules)).toBe(false);
    expect(writesOnly(input('Bash', { command: 'git add -A' }), rules)).toBe(false);
  });
});

describe('measurement', () => {
  const finding = (id: string, at: string, line: number): LogEvent => ({
    type: 'finding', id, at, ref: 'staged', rule: 'nolog', kind: 'forbid-added-pattern', path: 'a.ts', line,
    detail: 'console.log(1)', message: 'm', source: 's',
  });
  const run = (at: string): LogEvent => ({ type: 'run', at, ref: 'staged', findings: 1 });
  const events: LogEvent[] = [
    run('2026-12-01T10:00:00.000Z'), finding('a', '2026-12-01T10:00:00.000Z', 2),
    { type: 'mark', id: 'a', verdict: 'hit', at: '2026-12-01T11:00:00.000Z' },
    run('2026-12-10T10:00:00.000Z'), finding('b', '2026-12-10T10:00:00.000Z', 3),
  ];

  it('counts a problem once after its line moved, in stats and report alike', () => {
    expect(ruleStats(events)).toEqual([{ rule: 'nolog', findings: 1, hit: 1, false: 0, unmarked: 0, older: 0 }]);
    expect(weeklyStats(events).map((w) => [w.runs, w.findings, w.hit])).toEqual([[1, 1, 1], [1, 0, 0]]);
    expect(summarize(events)).toMatchObject({ findings: 1, hit: 1, unmarked: 0 });
  });

  it('keeps an older mark when only newer runs are asked for', () => {
    expect(summarize(events, new Date('2026-12-05'))).toMatchObject({ runs: 1, findings: 1, hit: 1, unmarked: 0 });
  });
});
