import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hookFailure, hookResponse, normaliseCall, parseHookInput, type Agent } from '../src/agents.js';
import { parseConfig } from '../src/config.js';
import { applyChunks, parsePatch } from '../src/patch.js';
import { addedBetween, runHook, stagedByCommand, type HookInput } from '../src/hook.js';
import { logPath, readLog } from '../src/log.js';
import { TempRepo } from './helpers.js';

const out = (result: ReturnType<typeof runHook>, agent: Agent) => hookResponse(result, agent).stdout;

const RULES = `version: 1
rules:
  - id: plugins-isolated
    kind: forbid-import
    message: Plugins never import other plugins
    source: CLAUDE.md:22
    files: ['src/plugins/*.ts']
    targets: ['src/plugins/*.ts']
  - id: no-red
    kind: forbid-added-pattern
    message: Use theme color helpers
    source: AGENTS.md:20
    files: ['**/*.tsx']
    pattern: 'bg-red-\\d'
    level: warn
  - id: no-db
    kind: forbid-staged-path
    message: Do not commit databases
    source: CLAUDE.md:46
    files: ['var/*.db']
  - id: contract
    kind: require-companion
    message: Change the API schema with its test
    source: AGENTS.md:14
    files: ['src/api/schema.ts']
    companions: ['tests/*.test.ts']
`;

let repo: TempRepo;
beforeEach(() => {
  repo = new TempRepo();
  repo.write('src/plugins/b.ts', 'export const b = 1;\n').write('src/plugins/a.ts', 'export const a = 1;\n');
  repo.write('var/x.db', 'db').write('src/api/schema.ts', 'export type C = 1;\n').write('gatelocal.yml', RULES);
  repo.commit('init');
});
afterEach(() => repo.remove());

const config = () => parseConfig(RULES);
const input = (tool_name: string, tool_input: Record<string, unknown>): HookInput => ({
  cwd: repo.dir,
  hook_event_name: 'PreToolUse',
  tool_name,
  tool_input,
});

describe('addedBetween', () => {
  it('finds the lines an edit brings in, with their line numbers after it', () => {
    expect(addedBetween('a\nb\nc\n', 'a\nB\nb\nc\n')).toEqual([{ line: 2, text: 'B' }]);
    expect(addedBetween(null, 'x\ny\n')).toEqual([
      { line: 1, text: 'x' },
      { line: 2, text: 'y' },
    ]);
    expect(addedBetween('a\nb\nc\nd\n', 'a\nc\nb\nd\n')).toEqual([]);
    expect(addedBetween('a\n', 'a\n')).toEqual([]);
  });
});

describe('hook', () => {
  it('shadow mode logs a finding of an Edit and prints nothing', () => {
    const result = runHook(config(), input('Edit', { file_path: join(repo.dir, 'src/plugins/a.ts'), old_string: 'export const a = 1;', new_string: "import { b } from './b.js';\nexport const a = b;" }), 'shadow');
    expect(out(result, 'claude')).toBeNull();
    expect(result.findings).toEqual([expect.objectContaining({ rule: 'plugins-isolated', line: 1, detail: 'imports ./b.js → src/plugins/b.ts' })]);
    const logged = readLog(logPath(repo.dir)).filter((e) => e.type === 'finding');
    expect(logged).toEqual([expect.objectContaining({ ref: 'hook:Edit', rule: 'plugins-isolated' })]);
  });

  it('rules mode denies on an enforce finding and adds context on a warn finding', () => {
    const deny = runHook(config(), input('Write', { file_path: join(repo.dir, 'src/plugins/c.ts'), content: "import { b } from './b.js';\n" }), 'rules');
    expect(out(deny, 'claude')).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: expect.stringContaining('GateLocal [plugins-isolated] src/plugins/c.ts:1: Plugins never import other plugins (CLAUDE.md:22)'),
      },
    });
    const warn = runHook(config(), input('Write', { file_path: join(repo.dir, 'ui/a.tsx'), content: '<a className="bg-red-500" />\n' }), 'rules');
    expect(out(warn, 'claude')).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: expect.stringContaining('[no-red]') } });
  });

  it('does not run file-level rules on edits', () => {
    const result = runHook(config(), input('Edit', { file_path: join(repo.dir, 'src/api/schema.ts'), old_string: '= 1', new_string: '= 2' }), 'rules');
    expect(result.findings).toEqual([]);
  });

  it('checks what git add and git commit -a would stage', () => {
    repo.write('var/x.db', 'db2').write('var/new.db', 'n').write('notes.md', 'n\n');
    const staged = (cmd: string) => stagedByCommand(cmd, repo.dir, repo.dir)?.map((f) => `${f.status} ${f.path}`).sort() ?? null;
    expect(staged('npm test')).toBeNull();
    expect(staged('git add notes.md')).toEqual(['added notes.md']);
    expect(staged('git add src/plugins/a.ts')).toEqual([]);
    expect(staged('npm test && git add -A && git commit -m x')).toEqual(['added notes.md', 'added var/new.db', 'modified var/x.db']);
    expect(staged('git commit -am "wip"')).toEqual(['modified var/x.db']);
    expect(staged('git -c core.x=y add var/x.db')).toEqual(['modified var/x.db']);
    const viaHook = runHook(config(), input('Bash', { command: 'git add var/x.db' }), 'shadow');
    expect(viaHook.findings.map((v) => v.detail)).toEqual(['modified var/x.db']);
    const result = runHook(config(), input('Bash', { command: 'git add .' }), 'rules');
    expect(result.findings.map((v) => v.detail).sort()).toEqual(['added var/new.db', 'modified var/x.db']);
    expect(out(result, 'claude')).toEqual(expect.objectContaining({ hookSpecificOutput: expect.objectContaining({ permissionDecision: 'deny' }) }));
  });

  it('ignores other tools, other events and files outside the repository', () => {
    expect(out(runHook(config(), input('Read', { file_path: join(repo.dir, 'src/plugins/a.ts') }), 'rules'), 'claude')).toBeNull();
    expect(out(runHook(config(), { ...input('Write', { file_path: join(repo.dir, 'src/plugins/c.ts'), content: "import { b } from './b.js';\n" }), hook_event_name: 'PostToolUse' }, 'rules'), 'claude')).toBeNull();
    expect(out(runHook(config(), input('Write', { file_path: '/tmp/elsewhere/src/plugins/c.ts', content: "import { b } from './b.js';\n" }), 'rules'), 'claude')).toBeNull();
  });
});

describe('hook CLI', () => {
  const CLI = resolve(__dirname, '../src/cli.ts');
  const TSX = resolve(__dirname, '../node_modules/.bin/tsx');
  const run = (stdin: string, ...args: string[]) => spawnSync(TSX, [CLI, 'hook', ...args], { cwd: repo.dir, input: stdin, encoding: 'utf8' });

  it('prints the deny decision in rules mode and nothing in shadow mode', () => {
    const event = JSON.stringify(input('Write', { file_path: join(repo.dir, 'src/plugins/c.ts'), content: "import { b } from './b.js';\n" }));
    const rules = run(event, '--mode', 'rules');
    expect(rules.status).toBe(0);
    expect(JSON.parse(rules.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
    const shadow = run(event);
    expect(shadow.status).toBe(0);
    expect(shadow.stdout).toBe('');
  });

  it('fails closed with exit 2 on bad input or a broken rule file', () => {
    expect(run('not json').status).toBe(2);
    repo.write('gatelocal.yml', 'version: 1\nrules: []\n');
    const broken = run(JSON.stringify(input('Bash', { command: 'git add .' })));
    expect(broken.status).toBe(2);
    expect(broken.stderr).toContain('"rules" must be a non-empty list');
  });
});

const patch = (...body: string[]) => ['*** Begin Patch', ...body, '*** End Patch'].join('\n');

describe('apply_patch (Codex)', () => {
  it('applies hunks as Codex does: context line, loose whitespace and punctuation, additions at the end', () => {
    const [op] = parsePatch(patch('*** Update File: a.ts', '@@ function two() {', '-  return 1;', '+  return 2;'));
    if (op.op !== 'update') throw new Error('not an update');
    const before = 'function one() {\n  return 1;\n}\nfunction two() {\n  return 1;  \n}\n';
    expect(applyChunks(before, op.chunks, 'a.ts')).toBe('function one() {\n  return 1;\n}\nfunction two() {\n  return 2;\n}\n');
    expect(applyChunks('say(“hi”)\n', [{ context: null, oldLines: ['say("hi")'], newLines: ['say("yo")'], endOfFile: false }], 'a.ts')).toBe('say("yo")\n');
    expect(applyChunks('a\nb\n', [{ context: 'a', oldLines: [], newLines: ['c'], endOfFile: false }], 'a.ts')).toBe('a\nb\nc\n');
  });

  it('flags added, updated and moved files with their line numbers', () => {
    const text = patch(
      '*** Add File: src/plugins/c.ts',
      "+import { b } from './b.js';",
      '*** Update File: src/plugins/a.ts',
      ' export const a = 1;',
      "+import { b } from './b.js';",
      '*** Delete File: var/x.db'
    );
    const result = runHook(config(), input('apply_patch', { command: text }), 'rules');
    expect(result.findings.map((v) => [v.rule, v.path, v.line])).toEqual([
      ['plugins-isolated', 'src/plugins/c.ts', 1],
      ['plugins-isolated', 'src/plugins/a.ts', 2],
    ]);
    const moved = runHook(config(), input('apply_patch', { command: patch('*** Update File: src/plugins/a.ts', '*** Move to: src/plugins/d.ts', '+// bg', "+import { b } from './b.js';") }), 'rules');
    expect(moved.findings.map((v) => [v.path, v.line])).toEqual([['src/plugins/d.ts', 3]]);
  });

  it('throws on a patch it cannot read or that does not fit the file', () => {
    expect(() => parsePatch('echo hi')).toThrow('Begin Patch');
    expect(() => parsePatch(patch('*** Rename File: a'))).toThrow('unknown line');
    const missing = input('apply_patch', { command: patch('*** Update File: src/plugins/a.ts', '-not there', '+x') });
    expect(() => runHook(config(), missing, 'rules')).toThrow('not found');
  });
});

describe('Cursor', () => {
  const event = (fields: object) =>
    JSON.stringify({ hook_event_name: 'preToolUse', workspace_roots: [repo.dir], conversation_id: 'c', ...fields });
  const run = (text: string) => runHook(config(), parseHookInput(text, 'cursor'), 'rules');

  it('checks a Write and answers in the form Cursor reads', () => {
    const write = event({ tool_name: 'Write', tool_input: { file_path: join(repo.dir, 'src/plugins/a.ts'), content: "import { b } from './b.js';\n" } });
    expect(out(run(write), 'cursor')).toEqual({
      permission: 'deny',
      user_message: expect.stringContaining('[plugins-isolated]'),
      agent_message: expect.stringContaining('[plugins-isolated]'),
    });
    expect(out(run(event({ tool_name: 'Read', tool_input: { file_path: 'x' } })), 'cursor')).toEqual({ permission: 'allow' });
  });

  it('checks a shell command sent with an empty cwd, from either event', () => {
    repo.write('var/y.db', 'db');
    const shell = event({ tool_name: 'Shell', tool_input: { command: 'git add var/y.db', cwd: '' } });
    const before = event({ hook_event_name: 'beforeShellExecution', command: 'git add var/y.db', cwd: '' });
    for (const text of [shell, before]) expect(run(text).findings.map((v) => v.rule)).toEqual(['no-db']);
  });

  it('throws on an event it does not handle', () => {
    expect(() => parseHookInput(event({ hook_event_name: 'afterFileEdit' }), 'cursor')).toThrow('afterFileEdit');
  });

  it('runs through the CLI', () => {
    const cli = resolve('bin/gatelocal.mjs');
    const text = event({ tool_name: 'Write', tool_input: { file_path: join(repo.dir, 'src/plugins/a.ts'), content: "import { b } from './b.js';\n" } });
    const out = spawnSync(process.execPath, [cli, 'hook', '--agent', 'cursor', '--mode', 'rules'], { input: text, encoding: 'utf8' });
    expect(out.status).toBe(0);
    expect(JSON.parse(out.stdout)).toMatchObject({ permission: 'deny' });
    expect(spawnSync(process.execPath, [cli, 'hook', '--agent', 'vim'], { input: text }).status).toBe(2);
  });
});

describe('other agents', () => {
  const bad = "import { b } from './b.js';\n";
  const file = () => join(repo.dir, 'src/plugins/c.ts');
  const events: Array<[Agent, () => object]> = [
    ['copilot', () => ({ cwd: repo.dir, toolName: 'create', toolArgs: JSON.stringify({ path: file(), file_text: bad }) })],
    ['copilot', () => ({ cwd: repo.dir, toolName: 'apply_patch', toolArgs: patch('*** Add File: src/plugins/c.ts', `+${bad.trim()}`) })],
    ['gemini', () => ({ cwd: repo.dir, hook_event_name: 'BeforeTool', tool_name: 'replace', tool_input: { file_path: file(), old_string: '', new_string: bad } })],
    ['antigravity', () => ({ workspacePaths: [repo.dir], cwd: '', toolCall: { name: 'write_file', args: { Path: file(), Content: bad } } })],
    ['windsurf', () => ({ agent_action_name: 'pre_write_code', tool_info: { file_path: join(repo.dir, 'src/plugins/a.ts'), edits: [{ old_string: 'export const a = 1;', new_string: bad }] } })],
    ['cline', () => ({ workspaceRoots: [repo.dir], tool_call: { name: 'editor', input: { path: file(), new_text: bad } } })],
    ['generic', () => ({ working_dir: repo.dir, tool_name: 'write', tool_input: { path: file(), content: bad } })],
    ['claude', () => ({ cwd: repo.dir, hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { path: file(), file_text: bad } })],
  ];

  it.each(events)('%s: a forbidden import is refused in the form it reads', (agent, event) => {
    const result = runHook(config(), parseHookInput(JSON.stringify(event()), agent, repo.dir), 'rules');
    expect(result.findings.map((v) => v.rule)).toEqual(['plugins-isolated']);
    const response = hookResponse(result, agent);
    expect(JSON.stringify([response.stdout, response.stderr])).toContain('[plugins-isolated]');
    expect(response.exit).toBe(agent === 'windsurf' || agent === 'generic' ? 2 : 0);
  });

  it('checks a new file written as an edit of nothing, and a path relative to the folder of the call', () => {
    const made = input('MultiEdit', { file_path: join(repo.dir, 'src/plugins/new.ts'), edits: [{ old_string: '', new_string: bad }] });
    expect(runHook(config(), made, 'rules').findings.map((v) => v.path)).toEqual(['src/plugins/new.ts']);
    const nested = { ...input('Write', { file_path: 'plugins/c.ts', content: bad }), cwd: join(repo.dir, 'src') };
    expect(runHook(config(), nested, 'rules').findings.map((v) => v.path)).toEqual(['src/plugins/c.ts']);
  });

  it('reads shell commands, inserted text and unknown tools', () => {
    expect(normaliseCall('run_commands', { commands: ['git add a', 'ls'] })).toEqual({ tool_name: 'Bash', tool_input: { command: 'git add a\nls' } });
    expect(normaliseCall('run_command', { CommandLine: 'ls' }).tool_input).toEqual({ command: 'ls' });
    const insert = input('Insert', { file_path: join(repo.dir, 'src/plugins/a.ts'), insert_line: 1, new_string: bad });
    expect(runHook(config(), insert, 'rules').findings.map((v) => v.line)).toEqual([2]);
    expect(normaliseCall('view', { path: 'a' }).tool_name).toBe('view');
    expect(() => normaliseCall('edit', { path: 'a' })).toThrow('new_string');
  });

  it('refuses a call it cannot check, also where an error exit would let it run', () => {
    expect(hookFailure('boom', 'antigravity')).toMatchObject({ exit: 0, stdout: { decision: 'deny' } });
    expect(hookFailure('boom', 'cline')).toMatchObject({ exit: 0, stdout: { cancel: true } });
    expect(hookFailure('boom', 'gemini')).toMatchObject({ exit: 2, stderr: expect.stringContaining('boom') });
  });
});
