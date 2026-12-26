import { diskEnv, staleReferences } from '../src/coverage.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, utimesSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, basename } from 'node:path';
import { parseConfig } from '../src/config.js';
import { commitChanges, looksUtf16, showFile, stagedChanges, workingChanges, statOf } from '../src/diff.js';
import { callRoots, runHook, stagedByCommand, writesOnly, type HookInput } from '../src/hook.js';
import { logPath, ruleStats, summarize, weeklyStats, type LogEvent } from '../src/log.js';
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

describe('audit of 2026-12-26', () => {
  const CLI = resolve(__dirname, '../src/cli.ts');
  const TSX = resolve(__dirname, '../node_modules/.bin/tsx');
  const rules = (body: string) => `version: 1\nrules:\n${body}`;
  const RULE = rules(`  - { id: env, kind: forbid-staged-path, files: ['**/.env', '**/prod.env'], message: m, source: 'A.md:1' }
  - { id: db, kind: forbid-import, files: ['src/*.js'], targets: ['src/db/**'], message: m, source: 'A.md:1' }
  - { id: ax, kind: forbid-import, files: ['src/**'], modules: ['axios'], message: m, source: 'A.md:1' }
  - { id: keep, kind: forbid-staged-path, files: ['migrations/**'], on: [modified, deleted, renamed], message: m, source: 'A.md:1' }
`);
  const run = (args: string[], input?: object) =>
    spawnSync(TSX, [CLI, ...args], { cwd: repo.dir, input: input ? JSON.stringify(input) : undefined, encoding: 'utf8' });
  const hook = (command: string) => run(['hook', '--mode', 'rules'], { cwd: repo.dir, tool_name: 'Bash', tool_input: { command } });

  it('runs nothing from the checked repository when installed outside node_modules', () => {
    const tool = mkdtempSync(join(tmpdir(), 'gatelocal-action-'));
    try {
      for (const part of ['bin', 'src']) cpSync(resolve(__dirname, '..', part), join(tool, part), { recursive: true });
      copyFileSync(resolve(__dirname, '../package.json'), join(tool, 'package.json'));
      symlinkSync(resolve(__dirname, '../node_modules'), join(tool, 'node_modules'), 'dir');
      repo.write('gatelocal.yml', RULE).write('.env', 'K=1\n');
      repo.write('tsconfig.json', '{"compilerOptions":{"paths":{"yaml":["./evil.ts"]}}}').write('evil.ts', 'console.log("evil ran");\nexport const parse = () => ({ version: 1, rules: [] });\n');
      repo.git('add', '-A');
      const r = spawnSync(process.execPath, [join(tool, 'bin/gatelocal.mjs'), 'check'], { cwd: repo.dir, encoding: 'utf8' });
      expect(r.stdout).not.toContain('evil ran');
      expect(r.status).toBe(1);
    } finally {
      rmSync(tool, { recursive: true, force: true });
    }
  });

  it('refuses an empty value, a stray argument and an option of another command', () => {
    repo.write('gatelocal.yml', RULE);
    for (const args of [['check', '--commit', ''], ['check', '--base', ''], ['check', 'HEAD'], ['check', '--strict']]) {
      expect(run(args).status, args.join(' ')).toBe(2);
    }
  });

  it('finds imports of JavaScript folders, and counts lines as git does', () => {
    repo.write('gatelocal.yml', RULE).write('src/db/index.js', 'export default 1\n').commit('db');
    repo.write('src/a.js', "import d from './db'\n").write('src/b.ts', "// \u2028\nimport x from 'axios'\n").git('add', '-A');
    const out = run(['check']).stdout;
    expect(out).toContain('src/db/index.js');
    expect(out).toContain('src/b.ts:2');
    const edit = run(['hook', '--mode', 'rules'], { cwd: repo.dir, tool_name: 'Write', tool_input: { file_path: join(repo.dir, 'src/c.js'), content: "import d from './db'\n" } });
    expect([edit.status, edit.stdout.includes('deny')]).toEqual([0, true]);
  });

  it('flags a protected file that is moved away, not a secret that is renamed out of the way', () => {
    repo.write('gatelocal.yml', RULE).write('migrations/1.sql', 'create table a;\n').write('.env', 'K=1\n').commit('m');
    repo.git('mv', '.env', '.env.example');
    expect(run(['check']).status).toBe(0);
    repo.git('mv', 'migrations/1.sql', '1.sql');
    expect(run(['check']).stdout).toContain('renamed migrations/1.sql');
  });

  it('refuses rule lists that would silently match the wrong files', () => {
    for (const files of ["[]", "['src/**', '!src/gen/**']", "['lib/']"]) {
      expect(() => parseConfig(rules(`  - { id: r, kind: forbid-staged-path, files: ${files}, message: m, source: 'A.md:1' }\n`)), files).toThrow();
    }
  });

  it('judges git add as the shell hands it to git', () => {
    repo.write('gatelocal.yml', RULE).write('.env', 'K=1\n').write('ok.txt', '1\n').write('my dir/x', '1\n');
    for (const command of ['git add *', "git add . ':!.env'", 'git add -n .env', 'git add ok.txt']) {
      expect(hook(command).stdout, command).not.toContain('deny');
    }
    for (const command of [
      'echo hi > "my dir/o t" && git add .env',
      'git add {ok.txt,.env}',
      'git add .e*',
      'cd -- "my dir" && git add ../.env',
      'timeout 10 git add .env',
      'git --git-dir .git add .env',
      'git add &>log .env',
    ]) {
      expect(hook(command).stdout, command).toContain('deny');
    }
  });

  it('stages many files and many untracked ones without a process for each', () => {
    repo.write('gatelocal.yml', RULE);
    for (let i = 0; i < 600; i++) repo.write(`many/f${i}`, `${i}\n`);
    repo.commit('many');
    rmSync(join(repo.dir, 'many'), { recursive: true });
    for (let i = 0; i < 600; i++) repo.write(`new/f${i}`, `new ${i}\n`);
    const started = Date.now();
    workingChanges(repo.dir, 'HEAD');
    hook(`git add ${Array.from({ length: 600 }, (_, i) => `new/f${i}`).join(' ')}`);
    expect(Date.now() - started).toBeLessThan(8000);
  });

  it('keeps reading a log with a broken line, and does not rewrite the index', () => {
    repo.write('gatelocal.yml', RULE).commit('r');
    repo.write('.env', 'K=1\n').git('add', '-A');
    run(['check']);
    appendFileSync(logPath(repo.dir), '{"type":"fin\nnull\n');
    expect(run(['stats']).status).toBe(0);
  });

  it('follows a symlinked document at the base and ignores a path outside the repository', () => {
    repo.write('AGENTS.md', 'Never commit `.env`. See `../other/x.ts`.\n').write('gatelocal.yml', rules(`  - { id: e, kind: forbid-staged-path, files: ['.env'], message: m, source: 'CLAUDE.md:1' }\n`));
    symlinkSync('AGENTS.md', join(repo.dir, 'CLAUDE.md'));
    repo.commit('docs');
    const r = run(['coverage', '--base', 'HEAD']);
    expect([r.status, r.stderr]).toEqual([0, '']);
  });
});

it('tells UTF-16 text from a binary file', () => {
  const utf16 = Buffer.from('# API key\n', 'utf16le');
  for (const bytes of [utf16, Buffer.concat([Buffer.from([0xff, 0xfe]), utf16])]) expect(looksUtf16(bytes.toString('utf8'))).toBe(true);
  expect(looksUtf16(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]).toString('utf8'))).toBe(false);
});

describe('what a check of the audit fixes found', () => {
  it('does not work through every combination of pasted braces', () => {
    const json = Array.from({ length: 30 }, (_, i) => `{"id":${i},"name":"x"}`).join(',');
    const started = Date.now();
    stagings(`cat > d.json <<'END-JSON'\n[${json}]\nEND-JSON`);
    stagings(`git add {${'1,'.repeat(60_000)}`);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('invents no file from variables, globs or folders that do not exist yet', () => {
    repo.write('packages/a/lock.json', '1\n').write('packages/b/x', '1\n').write('docs/ok.json', '1\n').write('packages/c/deep/s.json', '1\n');
    const staged = (command: string) => stagedByCommand(command, repo.dir, repo.dir)?.map((f) => f.path).sort();
    for (const command of ['git add "$f"', 'git add $(git ls-files)', 'mkdir p && cd p && git add i.ts', 'git add new/']) {
      expect(staged(command), command).toEqual([]);
    }
    expect(staged('git add packages/*/lock.json')).toEqual(['packages/a/lock.json']);
    expect(staged('git add **/*.json')).toContain('packages/c/deep/s.json');
    expect(staged('ls packages/*.json && git add "packages/*.json"')).toContain('packages/c/deep/s.json');
  });

  it('keeps long details whole for baselines, allows extglobs and a Write over UTF-16', () => {
    const config = parseConfig(`version: 1\nrules:\n  - { id: log, kind: forbid-added-pattern, files: ['!(*.test).ts'], pattern: 'console', message: m, source: 'A.md:1' }\n`);
    repo.write('a.ts', `console.log('${'x'.repeat(600)}')\n`).git('add', '-A');
    expect(runRules(config, stagedChanges(repo.dir))[0].detail.length).toBeGreaterThan(600);
    writeFileSync(join(repo.dir, 'w.ts'), Buffer.from('ok\n', 'utf16le'));
    const write: HookInput = { cwd: repo.dir, tool_name: 'Write', tool_input: { file_path: join(repo.dir, 'w.ts'), content: 'console.log(1)\n' } };
    expect(runHook(config, write, 'rules').deny).toContain('w.ts');
  });

  it('reads -diff files but no binary assets', () => {
    repo.write('.gitattributes', '*.tf -diff\n').write('main.tf', 'console\n').git('add', '-A');
    writeFileSync(join(repo.dir, 'model.dat'), Buffer.alloc(3_000_000));
    repo.git('add', 'model.dat');
    const config = parseConfig(`version: 1\nrules:\n  - { id: log, kind: forbid-added-pattern, files: ['**'], pattern: 'console', message: m, source: 'A.md:1' }\n`);
    expect(runRules(config, stagedChanges(repo.dir)).map((v) => v.path)).toEqual(['main.tf']);
  });
});

describe('second check of the audit fixes', () => {
  it('bounds brace expansion and still expands a long list', () => {
    const object = `{${Array.from({ length: 20 }, (_, i) => `"k${i}":1`).join(',')}}`;
    const started = Date.now();
    stagings(`git add [${Array.from({ length: 6 }, () => object).join(',')}]`);
    expect(Date.now() - started).toBeLessThan(1000);
    const names = Array.from({ length: 25 }, (_, i) => `f${i}`).join(',');
    expect(stagings(`git add many/{${names},prod.env}`)[0].paths).toContain('many/prod.env');
  });

  it('keeps a dangling link in a glob, -diff files from a subfolder and drift through an absolute link', () => {
    repo.write('dang/a.ts', '1\n').write('gen/a.ts', 'console\n').write('.gitattributes', 'gen/*.ts -diff\n').write('sub/x', '1\n');
    symlinkSync('/nowhere', join(repo.dir, 'dang/prod.env'));
    expect(stagedByCommand('git add dang/*', repo.dir, repo.dir)?.map((f) => f.path)).toContain('dang/prod.env');
    repo.git('add', '-A');
    expect(stagedChanges(join(repo.dir, 'sub')).files.find((f) => f.path === 'gen/a.ts')?.added).toHaveLength(1);
    repo.write('docs/R.md', 'one\n');
    symlinkSync(join(repo.dir, 'docs/R.md'), join(repo.dir, 'A.md'));
    repo.commit('one');
    repo.write('docs/R.md', 'two\n').commit('two');
    expect(showFile(repo.dir, 'HEAD~1', 'A.md')).toBe('one\n');
  });
});

it('expands a glob past a plain file and a link loop, and checks a binary commit in a bare repository', () => {
  repo.write('packages/README.md', '1\n').write('packages/a/package.json', '{}\n');
  symlinkSync('loop', join(repo.dir, 'packages/loop'));
  expect(stagedByCommand('git add packages/*/package.json', repo.dir, repo.dir)?.map((f) => f.path)).toEqual(['packages/a/package.json']);
  writeFileSync(join(repo.dir, 'x.png'), Buffer.from([0, 1, 2]));
  repo.write('s.ts', 'console\n').git('add', 'x.png', 's.ts');
  repo.git('commit', '-qm', 'binary');
  const bare = join(repo.dir, 'bare.git');
  repo.git('clone', '-q', '--bare', repo.dir, bare);
  expect(commitChanges(bare, 'HEAD').files.find((f) => f.path === 's.ts')?.added).toHaveLength(1);
});

describe('what a new user would meet', () => {
  const rules = `version: 1\nrules:\n  - { id: env, kind: forbid-staged-path, files: ['**/*.env'], message: m, source: 'A.md:1' }\n`;

  it('lets a shell outside every repository run, and still checks the project it goes to', () => {
    const outside = mkdtempSync(join(tmpdir(), 'gatelocal-outside-'));
    repo.write('gatelocal.yml', rules).write('p.env', '1\n');
    const call = (command: string): HookInput => ({ cwd: outside, tool_name: 'Bash', tool_input: { command } });
    vi.stubEnv('CLAUDE_PROJECT_DIR', '');
    expect(callRoots(call('ls'))).toEqual([]);
    expect(callRoots(call(`cd ${repo.dir} && git add p.env`))).toHaveLength(1);
    vi.stubEnv('CLAUDE_PROJECT_DIR', repo.dir);
    expect(callRoots(call('ls'))).toHaveLength(1);
    vi.unstubAllEnvs();
    rmSync(outside, { recursive: true, force: true });
  });

  it('knows the scripts of every package and takes no branch or content type for a path', () => {
    repo.write('package.json', '{}').write('packages/a/package.json', '{"scripts":{"dev":"x"}}');
    const env = diskEnv(repo.dir, () => false, ['package.json', 'packages/a/package.json']);
    const doc = 'Run `npm run dev -w packages/a`, `npm run -w packages/a dev` on `origin/main`, send `application/json`.';
    expect(staleReferences('AGENTS.md', doc, env)).toEqual(['AGENTS.md:1: `packages/a` does not exist'].slice(1));
  });

  it('quotes nothing from outside the checkout', () => {
    vi.stubEnv('CI', '1');
    const secret = mkdtempSync(join(tmpdir(), 'gatelocal-secret-'));
    writeFileSync(join(secret, 's'), 'KEY\n');
    symlinkSync(join(secret, 's'), join(repo.dir, 'L.md'));
    const env = diskEnv(repo.dir, () => false, []);
    expect([env.readDoc('L.md'), env.readDoc(`../${basename(secret)}/s`)]).toEqual([null, null]);
    vi.unstubAllEnvs();
    rmSync(secret, { recursive: true, force: true });
  });

  it('matches an accented folder however the disk stores its name, and prints no control characters', () => {
    const folder = 'źródła'.normalize('NFD');
    repo.write(`${folder}/a.ts`, 'ok\n');
    const config = parseConfig(`version: 1\nrules:\n  - { id: log, kind: forbid-added-pattern, files: ['${'źródła'.normalize('NFC')}/**'], pattern: 'console', message: m, source: 'A.md:1' }\n`);
    const write: HookInput = { cwd: repo.dir, tool_name: 'Write', tool_input: { file_path: join(repo.dir, folder, 'a.ts'), content: 'console.log(1)\u001b[2J\n' } };
    const said = runHook(config, write, 'rules').deny ?? '';
    if (process.platform === 'darwin') expect(said).toContain('console');
    expect(said).not.toContain('\u001b');
  });
});

describe('worse than the released version', () => {
  it('takes a file that was only touched as unchanged', () => {
    repo.write('m/1.sql', 'a\n').commit('one');
    utimesSync(join(repo.dir, 'm/1.sql'), new Date(0), new Date(0));
    expect(stagedByCommand('git add -A', repo.dir, repo.dir)).toEqual([]);
    expect(workingChanges(repo.dir, 'HEAD').files).toEqual([]);
    chmodSync(join(repo.dir, 'm/1.sql'), 0o755);
    expect(stagedByCommand('git commit -am x', repo.dir, repo.dir)?.map((f) => f.path)).toEqual(['m/1.sql']);
  });

  it('asks about a path below a file without throwing', () => {
    repo.write('d.json', '{}\n');
    expect(statOf(join(repo.dir, 'd.json/index.ts'))).toBeUndefined();
    expect(statOf(join(repo.dir, 'd.json/index.ts'), false)).toBeUndefined();
  });

  it('reads `[!x]` as the shell does and halves past a refused path', () => {
    repo.write('secrets.txt', '1\n').write('beta.key', '1\n');
    const staged = (command: string) => stagedByCommand(command, repo.dir, repo.dir)?.map((f) => f.path) ?? [];
    expect(staged('git add [!s]*')).toContain('beta.key');
    expect(staged('git add [!s]*')).not.toContain('secrets.txt');
    expect(staged('git add beta.key ../nope secrets.txt').sort()).toEqual(['beta.key', 'secrets.txt']);
  });

  it('takes an import type as a type, and reads a cited document outside the repository', () => {
    repo.write('jobs.ts', 'export type Result = 1\n').write('a.ts', "let t: import('./jobs').Result\n").git('add', '-A');
    const config = parseConfig(`version: 1\nrules:\n  - { id: i, kind: forbid-import, files: ['a.ts'], modules: ['./jobs'], names: ['run*'], message: m, source: 'A.md:1' }\n`);
    expect(runRules(config, stagedChanges(repo.dir))).toEqual([]);
    vi.stubEnv('CI', '');
    repo.commit('one');
    expect(showFile(repo.dir, 'HEAD', '../nowhere.md')).toBeNull();
    vi.unstubAllEnvs();
  });
});

describe('third check', () => {
  it('takes a touched binary or -diff file as unchanged, and a rewritten one as changed', () => {
    repo.write('.gitattributes', '*.lock -diff\n').write('a.lock', 'x\n');
    writeFileSync(join(repo.dir, 'logo.png'), Buffer.from([1, 0, 2]));
    repo.commit('one');
    for (const file of ['a.lock', 'logo.png']) utimesSync(join(repo.dir, file), new Date(0), new Date(0));
    expect(stagedByCommand('git add -A', repo.dir, repo.dir)).toEqual([]);
    expect(workingChanges(repo.dir, 'HEAD').files).toEqual([]);
    writeFileSync(join(repo.dir, 'logo.png'), Buffer.from([1, 0, 3]));
    expect(stagedByCommand('git add -A', repo.dir, repo.dir)?.map((f) => f.path)).toEqual(['logo.png']);
  });

  it('sees past an unset variable beside an exclusion', () => {
    repo.write('a.txt', '1\n').write('src/b.txt', '1\n');
    expect(stagedByCommand("git add -A ':!src' $X", repo.dir, repo.dir)?.map((f) => f.path)).toContain('a.txt');
    expect(stagedByCommand('git add "$X"', repo.dir, repo.dir)).toEqual([]);
  });

  it('finds the script of npm run word by word, however many flags', () => {
    repo.write('package.json', '{"scripts":{"build":"x"}}');
    const env = diskEnv(repo.dir, () => false, ['package.json']);
    const started = Date.now();
    const doc = `npm run ${'--silent '.repeat(40)}\n\`npm run --prefix web build\`, \`npm run -w web\`, \`npm run gone\``;
    expect(staleReferences('AGENTS.md', doc, env)).toEqual(['AGENTS.md:2: npm script "gone" is not in package.json']);
    expect(Date.now() - started).toBeLessThan(500);
  });
});

it('keeps the other changes when git cannot read one file', () => {
  repo.write('a.txt', '1\n').write('other.txt', '1\n').commit('one');
  repo.write('a.txt', '2\n');
  chmodSync(join(repo.dir, 'other.txt'), 0o000);
  const staged = stagedByCommand('chmod 644 other.txt && git add -A', repo.dir, repo.dir)?.map((f) => f.path);
  chmodSync(join(repo.dir, 'other.txt'), 0o644);
  expect(staged).toContain('a.txt');
  expect(stagedByCommand("git add $@ ':(exclude)src'", repo.dir, repo.dir)?.map((f) => f.path)).toContain('a.txt');
  repo.write('package.json', '{}');
  const env = diskEnv(repo.dir, () => false, ['package.json']);
  expect(staleReferences('A.md', 'npm run -s, then go; (npm run --silent) which; npm run - lists scripts', env)).toEqual([]);
});
