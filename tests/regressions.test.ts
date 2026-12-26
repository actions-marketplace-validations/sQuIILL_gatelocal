import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseConfig } from '../src/config.js';
import { commitChanges, stagedChanges } from '../src/diff.js';
import { callRoots, runHook, stagedByCommand, writesOnly, type HookInput } from '../src/hook.js';
import { ruleStats, summarize, weeklyStats, type LogEvent } from '../src/log.js';
import { runRules } from '../src/rules/index.js';
import { setupHooks } from '../src/setup.js';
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

describe('other checkouts, shallow clones, old entries', () => {
  it('refuses to compare a shallow commit with nothing', () => {
    repo.write('a.ts', 'console.log(1)\n').commit('old');
    repo.write('b.ts', '1\n').commit('new');
    const clone = join(repo.dir, 'shallow');
    repo.git('clone', '-q', '--depth', '1', `file://${repo.dir}`, clone);
    expect(() => commitChanges(clone, 'HEAD')).toThrow('fetch-depth');
  });

  it('checks git add and apply_patch in another checkout with that checkout’s rules', () => {
    const other = new TempRepo();
    try {
      other.write('.env', 'K=1\n');
      for (const command of [`git -C ${other.dir} add .env`, `cd ${other.dir} && git add .env`]) {
        const call = input('Bash', { command });
        expect(callRoots(call), command).toEqual([realpathSync(repo.dir), realpathSync(other.dir)]);
        expect(stagedByCommand(command, other.dir, repo.dir)?.map((f) => f.path), command).toEqual(['.env']);
      }
      const patch = `*** Begin Patch\n*** Add File: ${join(other.dir, 'p.ts')}\n+console.log(1)\n*** End Patch`;
      expect(runHook(config(), input('apply_patch', { command: patch }), 'rules', new Date(), false, other.dir).findings.map((v) => v.path)).toEqual(['p.ts']);
    } finally {
      other.remove();
    }
  });

  it('brings an old rules-mode entry fully up to date', () => {
    const command = './node_modules/.bin/gatelocal hook --mode rules';
    repo.write('.claude/settings.json', JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Write|Edit|Bash', hooks: [{ type: 'command', command }] }] } }));
    setupHooks(repo.dir, ['claude']);
    const { hooks } = JSON.parse(readFileSync(join(repo.dir, '.claude/settings.json'), 'utf8'));
    expect(hooks.PreToolUse[0]).toMatchObject({ matcher: 'Write|Edit|MultiEdit|Bash', hooks: [{ onFailure: 'block' }] });
    for (const event of ['PreToolUse', 'PostToolUse', 'PostToolUseFailure']) {
      expect(hooks[event][0].hooks[0].command).toContain('git rev-parse --show-toplevel');
      expect(hooks[event][0].hooks[0].command).toContain('--mode rules');
    }
  });

  it('finds the rule file at the repository root from a subfolder, and says when there is none', () => {
    const CLI = resolve(__dirname, '../src/cli.ts');
    const TSX = resolve(__dirname, '../node_modules/.bin/tsx');
    repo.write('sub/x', '1\n');
    const run = () => spawnSync(TSX, [CLI, 'check'], { cwd: join(repo.dir, 'sub'), encoding: 'utf8' });
    expect(run().stderr).toContain('write one first');
    repo.write('gatelocal.yml', "version: 1\nrules:\n  - { id: e, kind: forbid-staged-path, files: ['.env'], message: m, source: 'A.md:1' }\n");
    expect(run().status).toBe(0);
  });
});

describe('commands cut short', () => {
  it('returns for a command that ends in a redirection', () => {
    for (const line of ['git add . >', 'git add . <', 'git commit -am x 2>&', 'cat <<EOF<', '>', '<']) {
      expect(() => stagings(line), line).not.toThrow();
    }
  });
});

describe('a call that changes two repositories', () => {
  const RULES = `version: 1
rules:
  - { id: env, kind: forbid-staged-path, files: ['secret.env'], message: m, source: 'A.md:1' }
  - { id: log, kind: forbid-added-pattern, files: ['**/*.ts'], pattern: 'console', message: m, source: 'A.md:1' }
`;
  const CLI = resolve(__dirname, '../src/cli.ts');
  const TSX = resolve(__dirname, '../node_modules/.bin/tsx');
  const hook = (event: object, extra: string[] = []) =>
    spawnSync(TSX, [CLI, 'hook', '--mode', 'rules', ...extra], { cwd: repo.dir, input: JSON.stringify(event), encoding: 'utf8' });

  it('still checks the agent’s own repository', () => {
    const other = new TempRepo();
    try {
      repo.write('gatelocal.yml', RULES).write('secret.env', 'K=1\n');
      other.write('f.ts', '1\n');
      for (const command of [
        `git -C ${other.dir} add f.ts && git add secret.env`,
        `(cd ${other.dir} && git add f.ts) && git add secret.env`,
        `git -C ${other.dir} add -A; git add -A`,
      ]) {
        expect(hook({ cwd: repo.dir, tool_name: 'Bash', tool_input: { command } }).stdout, command).toContain('deny');
      }
      const patch = `*** Begin Patch\n*** Add File: ${join(other.dir, 'n.ts')}\n+1\n*** Add File: bad.ts\n+console.log(1)\n*** End Patch`;
      expect(hook({ cwd: repo.dir, tool_name: 'apply_patch', tool_input: { command: patch } }).stdout).toContain('deny');
      const call = { cwd: repo.dir, tool_name: 'Bash', tool_use_id: 'x', tool_input: { command: `echo x > bad.ts && git -C ${other.dir} add f.ts` } };
      hook(call, ['--shell-writes']);
      repo.write('bad.ts', 'console.log(1)\n');
      expect(hook({ ...call, hook_event_name: 'PostToolUse' }, ['--shell-writes']).stdout).toContain('block');
    } finally {
      other.remove();
    }
  });

  it('keeps two split hook entries split and takes the mode only from hooks', () => {
    const entry = (matcher: string, mode: string) => ({ matcher, hooks: [{ type: 'command', command: `npx gatelocal hook --config "my rules.yml" --mode ${mode}` }] });
    repo.write('.claude/settings.json', JSON.stringify({ hooks: { PreToolUse: [entry('Write|Edit', 'rules'), entry('Bash', 'rules')] } }));
    setupHooks(repo.dir, ['claude']);
    const { hooks } = JSON.parse(readFileSync(join(repo.dir, '.claude/settings.json'), 'utf8'));
    expect(hooks.PreToolUse.map((e: { matcher: string }) => e.matcher)).toEqual(['Write|Edit', 'Bash']);
    expect(hooks.PostToolUse[0].hooks[0].command).toContain('--mode rules');
    repo.write('.claude/settings.json', JSON.stringify({ permissions: { allow: ['Bash(npx gatelocal hook --mode rules:*)'] } }));
    setupHooks(repo.dir, ['claude']);
    expect(JSON.parse(readFileSync(join(repo.dir, '.claude/settings.json'), 'utf8')).hooks.PreToolUse[0].hooks[0].command).toContain('--mode shadow');
  });

  it('prefers a rule file in the current folder over the root one', () => {
    repo.write('gatelocal.yml', RULES).write('pkg/gatelocal.yml', RULES.replace("files: ['secret.env']", "files: ['pkg/**']")).write('pkg/a.txt', '1\n');
    repo.git('add', '-A');
    const run = spawnSync(TSX, [CLI, 'check'], { cwd: join(repo.dir, 'pkg'), encoding: 'utf8' });
    expect(run.status).toBe(1);
  });

  it('ignores here-document bodies, also many unfinished ones, quickly', () => {
    expect(stagings("cat > f <<'EOF'\ngit add secret\nEOF\ngit add f")).toMatchObject([{ paths: ['f'] }]);
    expect(stagings('x=$(cat <<A\n  git add no\n  A)\ngit add f')).toMatchObject([{ paths: ['f'] }]);
    const started = Date.now();
    stagings(Array.from({ length: 6000 }, (_, i) => `cat <<W${i}`).join('\n') + '\n'.repeat(50000));
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('worktrees, nested repositories and failures', () => {
  const RULES = `version: 1
rules:
  - { id: fix, kind: forbid-added-pattern, files: ['**/*.txt', '**/*.js'], pattern: 'FIXME', message: m, source: 'A.md:1' }
  - { id: env, kind: forbid-staged-path, files: ['**/.env'], message: m, source: 'A.md:1' }
`;
  const CLI = resolve(__dirname, '../src/cli.ts');
  const TSX = resolve(__dirname, '../node_modules/.bin/tsx');
  const hook = (event: object, extra: string[] = []) =>
    spawnSync(TSX, [CLI, 'hook', '--mode', 'rules', ...extra], { cwd: repo.dir, input: JSON.stringify(event), encoding: 'utf8' });

  it('keeps one before-call record per worktree', () => {
    repo.write('gatelocal.yml', RULES).commit('rules');
    const wt = `${repo.dir}-wt`;
    repo.git('worktree', 'add', '-q', wt);
    try {
      repo.write('old.txt', 'FIXME old\n');
      const call = { cwd: repo.dir, tool_name: 'Bash', tool_use_id: 'w', tool_input: { command: `git -C ${wt} add -A` } };
      hook(call, ['--shell-writes']);
      expect(hook({ ...call, hook_event_name: 'PostToolUse' }, ['--shell-writes']).stdout).toBe('');
    } finally {
      repo.git('worktree', 'remove', '--force', wt);
    }
  });

  it('keeps a nested repository without a rule file under the outer rules', () => {
    repo.write('gatelocal.yml', RULES).write('sub/.env', 'K=1\n');
    spawnSync('git', ['init', '-q'], { cwd: join(repo.dir, 'sub') });
    expect(hook({ cwd: repo.dir, tool_name: 'Bash', tool_input: { command: 'cd sub && git add .env' } }).stdout).toContain('deny');
    const patch = '*** Begin Patch\n*** Add File: sub/x.js\n+// FIXME\n*** End Patch';
    expect(hook({ cwd: repo.dir, tool_name: 'apply_patch', tool_input: { command: patch } }).stdout).toContain('deny');
  });

  it('refuses the call when git cannot read the agent’s repository', () => {
    repo.write('gatelocal.yml', RULES);
    appendFileSync(join(repo.dir, '.git/config'), 'garbage [\n');
    const patch = '*** Begin Patch\n*** Add File: x.js\n+// FIXME\n*** End Patch';
    expect(hook({ cwd: repo.dir, tool_name: 'apply_patch', tool_input: { command: patch } }).status).toBe(2);
  });

  it('reports what the command wrote when another repository has a broken rule file', () => {
    const dep = new TempRepo();
    try {
      repo.write('gatelocal.yml', RULES);
      dep.write('gatelocal.yml', RULES);
      const call = { cwd: repo.dir, tool_name: 'Bash', tool_use_id: 'b', tool_input: { command: `echo x && git -C ${dep.dir} add -A` } };
      hook(call, ['--shell-writes']);
      repo.write('n.txt', 'FIXME\n');
      dep.write('gatelocal.yml', 'broken: [');
      const out = hook({ ...call, hook_event_name: 'PostToolUse' }, ['--shell-writes']).stdout;
      expect(out).toContain('n.txt');
      expect(out).toContain('could not check everything');
    } finally {
      dep.remove();
    }
  });

  it('finds a later here-document when an earlier mark on the line has no end', () => {
    const line = 'echo "<<TAG"; cat > n.md <<EOF\nit\'s done\nEOF\ngit add .env';
    expect(stagings(line)).toMatchObject([{ paths: ['.env'] }]);
    expect(stagings('echo "<<TAG"; cat <<EOF\ngit add .env\nEOF\nls')).toEqual([]);
  });
});

it('adds setup flags to the gatelocal command, not to one chained after it', () => {
  const command = 'node_modules/.bin/gatelocal hook 2>&1; ./other.sh';
  repo.write('.claude/settings.json', JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }] } }));
  setupHooks(repo.dir, ['claude'], 'rules');
  const { hooks } = JSON.parse(readFileSync(join(repo.dir, '.claude/settings.json'), 'utf8'));
  expect(hooks.PreToolUse[0].hooks[0].command).toMatch(/hook 2>&1 --mode rules --shell-writes; \.\/other\.sh$/);
});
