/**
 * The same input to the last release and to this version; whatever differs must be meant.
 *
 *   npx tsx differential.mts --old v0.6.0 [--new HEAD] [--seconds 480] [--seed N] [--accept REGEX]...
 *       [--ignore REGEX]... [REPO...]
 *
 * 1. commands and hook events over the repositories of fixtures.sh;
 * 2. commits of each REPO (a clone; nothing is written to it) with rules that match a lot;
 * 3. random edits of source files through the hook;
 * 4. random `git add` / `git commit` lines: where the versions differ, bash (and zsh when
 *    installed) runs the line in a copy and the index says which one was right.
 *
 * WORSE, exit 1: a new error, timeout or slowness, or a staged path reported wrongly now and
 * rightly before. --accept lets one through that is meant or a known issue; it is matched on the
 * error message, or on `reported, not staged: PATH` and `staged, not reported: PATH`.
 * Text that --ignore matches is taken out of both outputs first, for an addition that is meant and
 * would otherwise hide every other difference behind it, such as a new key in the JSON output.
 * CHANGED: every other difference, one example per kind. Read each: it is a defect or it is in the
 * release notes. All differences are written to the file named at the end.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { git, options, pool, random, run, version, workFolder, type Ran } from './lib.mjs';

const args = options(['old', 'new', 'seconds', 'seed', 'accept', 'ignore']);
if (args.get('old', '') === '') throw new Error('--old TAG is needed: the last release');
const src = { old: version(args.get('old', '')), new: version(args.get('new', 'HEAD')) };
type Side = keyof typeof src;
const seed = Number(args.get('seed', String(Date.now() % 1e6)));
const accept = args.all('accept').map((a) => new RegExp(a, 'm'));
const ignore = args.all('ignore').map((a) => new RegExp(a, 'g'));
const seconds = Number(args.get('seconds', '480'));
const { next, pick } = random(seed);
const width = Math.max(2, Math.ceil(availableParallelism() * 0.75));
/** A call takes about half a second; one that takes this long counts as a hang. */
const LIMIT = 10_000;
const work = workFolder();

execFileSync('bash', [join(import.meta.dirname, 'fixtures.sh'), join(work, 'src')], { stdio: ['ignore', 'ignore', 'inherit'] });
const copy = (from: string, to: string) => execFileSync('cp', ['-Rp', from, to]);
/** A copied file looks modified to git until the index is refreshed; `touched` files should. */
function refresh(repo: string, touched: string[] = []): void {
  spawnSync('git', ['update-index', '-q', '--refresh'], { cwd: repo, stdio: 'ignore' }); // fails outside git
  const later = new Date('2030-01-01');
  for (const file of touched) utimesSync(join(repo, file), later, later);
}
// Folder names of one length, so that nothing is cut or wrapped differently.
for (const side of ['old', 'new'] as const) {
  copy(join(work, 'src'), join(work, side));
  for (const repo of readdirSync(join(work, side))) refresh(join(work, side, repo), repo === 'touched' ? ['src/a.ts', 'mig/1.sql', 'vend/v.js', 'src/pic.png'] : []);
  chmodSync(join(work, side, 'unreadable/noread.txt'), 0);
}

const env = (root: string): NodeJS.ProcessEnv => ({
  PATH: `${join(work, 'src/bin')}:${dirname(process.execPath)}:${process.env.PATH}`,
  HOME: join(root, 'home'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CEILING_DIRECTORIES: work,
  LANG: 'en_US.UTF-8',
});

interface Difference { verdict: 'WORSE' | 'CHANGED' | 'accepted'; kind: string; example: string; old: unknown; new: unknown }
const differences: Difference[] = [];
const tally = { same: 0 };

/** Takes out what may differ between two runs of one version. */
function plain(text: string, side: Side): string {
  return ignore
    .reduce((t, r) => t.replace(r, ''), text)
    .replaceAll(src[side], 'GATELOCAL')
    .replaceAll(join(work, side), 'W')
    .replace(/\bgit (?:-c \S+ )+/g, 'git ') // settings in the message of a failed git call
    .replace(/("id": ?"|\bid |\bmark )[0-9a-f]{8}\b/g, '$1ID')
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'TIME')
    .replace(/\bat .*\n?/g, (l) => (/:\d+:\d+\)?\s*$/.test(l) ? '' : l));
}

const cli = async (side: Side, argv: string[], cwd: string, stdin = ''): Promise<Ran> => {
  const r = await run([process.execPath, join(src[side], 'bin/gatelocal.mjs'), ...argv], cwd, env(join(work, side)), stdin, LIMIT);
  return { ...r, out: plain(r.out, side), err: plain(r.err, side) };
};

/** The first line that only one side printed, without names and numbers, to group by. */
function firstDifference(a: string, b: string): string {
  const [x, y] = [a.split('\n'), b.split('\n')];
  const only = (from: string[], other: string[]) => from.find((l) => !other.includes(l))?.trim().slice(0, 150) ?? '';
  return `- ${only(x, y)}\n       + ${only(y, x)}`;
}

function compare(what: string, example: string, a: Ran, b: Ran): void {
  const slow = a.code !== 2 && b.ms > 4000 && b.ms > 3 * a.ms;
  if (a.code === b.code && a.out === b.out && a.err === b.err && !slow) {
    tally.same++;
    return;
  }
  // 0 and 1 are answers, 2 is a refusal, anything else (a timeout, a signal) is worse than both.
  const rank = (c: Ran['code']) => (c === 0 || c === 1 ? 0 : c === 2 ? 1 : 2);
  const failed = rank(b.code) > rank(a.code);
  const verdict = failed && accept.some((r) => r.test(b.err)) ? 'accepted' : failed || slow ? 'WORSE' : 'CHANGED';
  const shown = firstDifference(a.out + a.err, b.out + b.err);
  const kind = `${what}: exit ${a.code} -> ${b.code}${slow ? `, ${a.ms} ms -> ${b.ms} ms` : ''}\n       ${shown}`;
  differences.push({ verdict, kind, example, old: a, new: b });
}

function shuffled<T>(list: T[]): T[] {
  return list.map((v) => [next(), v] as const).sort((a, b) => a[0] - b[0]).map(([, v]) => v);
}

/** Runs jobs until the list ends or its share of the time does, and says how far it got. */
async function phase<T>(name: string, share: number, jobs: T[], work: (job: T, worker: number) => Promise<void>): Promise<void> {
  const until = Date.now() + seconds * 1000 * share;
  let at = 0;
  await pool(width, () => (at < jobs.length && Date.now() < until ? jobs[at++] : null), work);
  console.log(`${name}: ${at} of ${jobs.length}`);
  if (at === 0) throw new Error(`${name}: nothing was compared`);
}

// 1. Commands and hook events over the fixtures.
const event = (agent: string, tool: string, input: object, id: number) =>
  JSON.stringify(
    agent === 'cursor'
      ? { hook_event_name: 'preToolUse', workspace_roots: ['@'], cwd: '@', tool_name: tool === 'Bash' ? 'Shell' : tool, tool_input: input }
      : { hook_event_name: 'PreToolUse', cwd: '@', tool_name: tool, tool_use_id: `u${id}`, tool_input: input }
  );
interface Job { repo: string; argv: string[]; stdin: string; sub: string }
const jobs: Job[] = [];
const repos = readdirSync(join(work, 'src')).filter((r) => !['home', 'bin', 'watched', 'staging'].includes(r));
for (const repo of repos) {
  const add = (argv: string[], stdin = '', sub = '') => jobs.push({ repo, argv, stdin, sub });
  for (const f of ['text', 'json', 'github', 'sarif']) add(['check', '--format', f]);
  for (const c of ['HEAD', 'HEAD~1', 'HEAD^2', 'main', 'nope', '']) add(['check', '--json', '--commit', c]);
  for (const c of ['HEAD~1', 'main', 'nope', '']) add(['check', '--json', '--base', c]);
  for (const c of ['HEAD~1', 'main', 'nope']) add(['weaken', '--base', c]);
  add(['check', '--json', '--repo', 'src']);
  add(['check', '--json', '--config', '../gatelocal.yml'], '', 'src');
  for (const sub of ['', 'src']) for (const a of [['check', '--json'], ['check', '--report-only'], ['test'], ['coverage'], ['coverage', '--strict'], ['coverage', '--base', 'HEAD~1'], ['baseline', '--out', '/dev/stdout'], ['backtest', '--since', '2020-01-01', '--out', '/dev/stdout']]) add(a, '', sub);
  for (const a of [['mark'], ['mark', 'deadbeef', 'hit'], ['mark', 'deadbeef', 'maybe'], ['bogus'], [], ['--help'], ['check', 'extra'], ['test', '--commit', 'HEAD']]) add(a);
  for (const [agent, ...rest] of [['claude', '--mode', 'rules', '--shell-writes'], ['codex', '--mode', 'rules'], ['cursor', '--mode', 'rules'], ['claude', '--mode', 'shadow']]) {
    const hook = ['hook', '--agent', agent, ...rest];
    const send = (tool: string, input: object, sub = '') => add(hook, event(agent, tool, input, jobs.length), sub);
    for (const command of ['git add -A', 'git add .', 'git add src/*.ts a.key', 'git commit -am x', 'ls', 'git add -f . && git commit -m "x"', 'cd src && git add ..', 'cd sub && git add .', 'cd inner && git add -A', "git commit -a -F - <<'E'\nTODO\nE"]) send('Bash', { command });
    send('Bash', { command: 'git add -A' }, 'src');
    for (const [path, content] of [['src/n.ts', "import x from 'axios'\nimport d from './data.json'\n// TODO\nfetch()\n"], ['new/dir/n.ts', "import '../../src/secret/s'\n"], ['inner/src/n.ts', '// TODO'], ['../notgit/x.ts', 'TODO'], ['gatelocal.yml', 'version: 1\nrules: []\n']]) send('Write', { file_path: `@/${path}`, content });
    for (const [path, from, to] of [['src/a.ts', "import './b'", "import './b' // TODO"], ['crlf.txt', 'start', 'TODO'], ['u16.txt', 'start', 'TODO'], ['nope', 'start', 'TODO']]) send('Edit', { file_path: `@/${path}`, old_string: from, new_string: to });
    send('Read', { file_path: '@/src/a.ts' });
    send('apply_patch', { command: "*** Begin Patch\n*** Update File: src/a.ts\n@@\n import './b'\n+// TODO\n*** Add File: q.ts\n+import 'axios'\n*** End Patch" });
    add(hook, 'not json');
    add(hook, '{}');
  }
}
await phase('commands on unusual repositories', 0.45, shuffled(jobs), async (job) => {
  const at = (side: Side) => join(work, side, job.repo, job.sub);
  if (!existsSync(at('new'))) return;
  const [a, b] = await Promise.all((['old', 'new'] as const).map((side) => cli(side, job.argv, at(side), job.stdin.replaceAll('@', at(side)))));
  const what = job.argv[0] === 'hook' ? `hook ${/"tool_name":"(\w+)"/.exec(job.stdin)?.[1] ?? 'input'}` : (job.argv[0] ?? '(no command)');
  compare(what, `${job.repo}${job.sub ? `/${job.sub}` : ''}: gatelocal ${job.argv.map((w) => w || "''").join(' ')}${job.stdin ? ` <<< ${job.stdin}` : ''}`, a, b);
});

// The log commands read what the runs above wrote, which differs by design: start a log of their own.
for (const repo of ['plain', 'committed', 'sp ace']) {
  const results: Ran[][] = [];
  for (const side of ['old', 'new'] as const) {
    const cwd = join(work, side, repo);
    rmSync(join(cwd, '.git/gatelocal'), { recursive: true, force: true });
    results.push([]);
    for (const argv of [['check'], ['stats'], ['report'], ['report', '--since', '2026-01-01', '.']]) results.at(-1)!.push(await cli(side, argv, cwd));
  }
  results[0].forEach((a, i) => compare(['check', 'stats', 'report', 'report'][i], `${repo}: log commands`, a, results[1][i]));
}

// 2. Real history, with rules that match a lot.
const broad = join(work, 'broad.yml');
writeFileSync(broad, `version: 1
rules:
  - {id: imp, kind: forbid-import, files: ['**'], modules: ['**'], message: m, source: 'A:1', level: warn}
  - {id: tr, kind: forbid-import, files: ['**'], targets: ['**/{index,types,utils,config}.*'], transitive: true, message: m, source: 'A:1', level: warn}
  - {id: pat, kind: forbid-added-pattern, files: ['**'], pattern: 'const|TODO|the', message: m, source: 'A:1', level: warn}
  - {id: paths, kind: forbid-staged-path, files: ['**'], on: [added, modified, deleted, renamed, copied, type_changed], message: m, source: 'A:1', level: warn}
  - {id: co, kind: require-companion, files: ['**/*.{ts,js,py}'], companions: ['**/{stem}.test.*'], message: m, source: 'A:1', level: warn}
  - {id: al, kind: require-alongside, files: ['**'], when: 'async', require: 'await', message: m, source: 'A:1', level: warn}
`);
if (args.rest.length > 0) {
  const commits = args.rest.flatMap((repo, i) => {
    const clone = join(work, `clone${i}`);
    git(work, 'clone', '-q', '--no-local', '--no-checkout', realpathSync(repo), clone);
    return shuffled(git(clone, 'log', '--format=%H', '-n', '400').split('\n').filter(Boolean)).map((sha) => ({ clone, sha, name: basename(repo) }));
  });
  await phase('commits of real repositories', 0.15, shuffled(commits), async ({ clone, sha, name }) => {
    const [a, b] = await Promise.all((['old', 'new'] as const).map((side) => cli(side, ['check', '--json', '--commit', sha, '--config', broad], clone)));
    compare('check --commit on history', `${name} ${sha.slice(0, 9)}`, a, b);
  });
}

// 3. Random edits. Nothing says which side is right, so each kind of difference has to be read.
const modules = ['./secret/s', './secret/s.js', './b', './b.ts', './data.json', './secret', '.', '..', 'axios', 'node:fs', 'fs', './nope', './a.ts/x', './s.css', './b?raw', '../src/b'];
const line = () => {
  const m = `${pick(["'", "'", '"'])}${pick(modules)}'`.replace(/^"(.*)'$/, '"$1"');
  return pick([`import a from ${m};`, `import { run, b } from ${m};`, `import type { T } from ${m};`, `import { type T } from ${m};`, `export * from ${m};`, `const x = require(${m});`, `await import(${m});`, `import ${m};`, `import x = require(${m});`, `let t: import(${m}).T;`, `require.resolve(${m});`, `// import a from ${m}`, `const s = "import a from './b'";`, `import {\n  run,\n} from ${m};`, '// TODO x', 'fetch("a");', 'timeout', '', 'const a = 1;', '}', '`', '/*', '*/', '“TODO”', 'a\rb', '<div>it’s</div>', '\\', '\t']);
};
const source = () => {
  const end = pick(['\n', '\n', '\r\n']);
  return pick(['', '', '\uFEFF']) + Array.from({ length: Math.floor(next() * 8) }, line).join(end) + pick(['', end]);
};
const target = () => pick(['src/a.ts', 'src/new.tsx', 'src/d.js', 'src/v.vue', 'src/r.md', 'src/deep/new/z.ts', 'src/a b.ts', '..foo/x.ts', 'src/plain', 'src/data.json']);
const edits = Array.from({ length: 5000 }, (_, i) => {
  const [path, text] = [target(), source()];
  const patch = pick([`*** Add File: ${path}\n${text.split('\n').map((l) => `+${l}`).join('\n')}`, `*** Update File: src/a.ts\n${pick(['', `*** Move to: ${path}\n`])}@@\n${pick([' ', '-'])}import './b'\n${line().split('\n').map((l) => `+${l}`).join('\n')}`]);
  return pick([
    () => event('claude', 'Write', { file_path: `@/${path}`, content: text }, i),
    () => event('claude', 'Edit', { file_path: '@/src/a.ts', old_string: pick(["import './b'", 'import', "'./b'", '\n', '']), new_string: text, replace_all: next() < 0.2 }, i),
    () => event('codex', 'apply_patch', { command: `*** Begin Patch\n${patch}\n*** End Patch` }, i),
  ])();
});
await phase('random edits', 0.15, edits, async (stdin) => {
  const [a, b] = await Promise.all((['old', 'new'] as const).map((side) => cli(side, ['hook', '--mode', 'rules'], join(work, side, 'clean'), stdin.replaceAll('@', join(work, side, 'clean')))));
  compare(`hook ${/"tool_name":"(\w+)"/.exec(stdin)![1]} (random)`, stdin, a, b);
});

// 4. Random staging commands, judged by what a shell really stages.
const paths = ['src', 'src/', '.', './src', 'src/a.ts', 'src/t.ts', 'src/pic.png', 'src/new.ts', 'src/*.ts', 'src/**', 'src/**/*.ts', '*', '*.ts', '.env', '.*', 'lib', 'lib/*', './lib/../src', '"a b"', 'a\\ b/*', "'a b/s p.ts'", '"src/*.ts"', "'*.ts'", 'src/{a,b}.ts', '{src,lib}', '{src,lib}/*', 'src/{new.ts,x.log}', '"{src,lib}"', 'src/\\{a,b\\}.ts', 'plain/*', 'plain', '*/a.ts', '*/*.ts', '\\(auth\\)', '"(auth)/new.ts"', 'lnk', 'lnk/new.ts', 'dang', 'd*', 'nope', 'nope*', 'nest', 'nestr', 'nest/f.ts', 'nestr/f.ts', '../other', '../other/o.ts', '$PWD/src', '$X', '${X}', '"$(echo src)"', '$(echo src)', '`echo src`', ':/', "':!.env'", "':!src'", "':(exclude)lib'", '"br[1].ts"', 'br[1].ts', 'br[0-9].ts', 'q?.ts', '"q?.ts"', '[!s]*', 'src/[a-n]*.ts', 'x{y}', '"x{y}/n.ts"', '~', '~/x', '-- -n.ts', './-n.ts', '!bang.ts', '\\#h.ts', '#h.ts', 'żółć.ts', 'ż*', 'dist', 'dist/*', 'src/x.log', 'src/deep/*', '""', '@/src/*.ts', '"it\'s.ts"', 'src//a.ts', 'src/{a,new}.{ts,js}', '{a,b', '{}', 'src/a.ts{,.bak}', '{1..3}', '.[a-z]*'];
const several = () => Array.from({ length: 1 + Math.floor(next() * 3) }, () => pick(paths)).join(' ');
const program = () => pick(['git', 'git', 'git', 'git', 'git -C src', 'git -C "a b"', 'git -C ../other', 'git -C nestr', 'git -c x.y=z', 'git --no-pager', 'git --git-dir=.git', 'git -C . -C src']);
const staging = (): string => {
  const k = next();
  if (k < 0.7) return `${program()} add ${pick(['', '', '-A', '-u', '-f', '--all', '-v', '--force', '-n', '--update', '--', '-Av', '--dry-run', '--no-all', '--ignore-errors', '--chmod=+x'])} ${next() < 0.9 ? several() : ''}`;
  if (k < 0.75) return `${program()} stage ${several()}`;
  if (k < 0.88) return `${program()} commit ${pick(['-am m', '-a -m "x y"', '-m m', '-qam m', `-m "add {a,b}" ${several()}`, `-m m -- ${several()}`, `-o ${several()} -m m`, `-i ${several()} -m m`, '--all --message m', '-am "git add .env"', "-F - -a <<'E'\ngit add .env\nE\n", '--amend -a --no-edit', '-aC HEAD', `-m "$(cat <<'EOF'\nmsg git add .\nEOF\n)" ${several()}`])}`;
  return pick(['cd src', 'cd ..', 'cd -', 'cd nope', 'cd "a b"', 'cd ../other', 'cd nestr', 'cd', 'cd ~', 'cd -- src', 'cd s*', 'echo "git add ."', 'true', 'false', '# git add .', 'cat <<EOF\ngit add .env\nEOF\n', "cat > w.txt <<'X'\ngit add -A\n  X\nX\n", 'pushd src', 'echo $((1<<2))', 'echo hi > src/zz.txt', 'git status', 'git reset -q', "grep '<<EOF' README.md"]);
};
const oneCommand = () => {
  const prefix = pick(['', '', '', '', '', 'FOO=1 ', 'env A=b ', 'time ', 'command ', 'if true; then ', '! ', 'nice ', 'timeout 5 ', 'timeout -s KILL 5 ', '{ ', 'exec ', 'sudo ']);
  const body = staging();
  const redirect = body.endsWith('\n') ? '' : ` ${pick(['', '', '', '> out.txt', '2>&1', '2>/dev/null', '&>/dev/null', '>"o ut"', '< /dev/null', '>|x1', '2>&-', '<<< hi'])}`;
  return prefix + body + redirect + (prefix.startsWith('if') ? '; fi' : prefix === '{ ' ? '; }' : '');
};
const lines = Array.from({ length: 20_000 }, () => {
  let text = oneCommand();
  while (next() < 0.4) text += (text.endsWith('\n') ? '' : pick([' && ', '; ', '\n', ' || '])) + oneCommand();
  return next() < 0.08 ? `(${text}\n)` : text;
});

const template = join(work, 'src/staging');
const shells = ['bash', ...(existsSync('/bin/zsh') || existsSync('/usr/bin/zsh') ? ['zsh'] : [])];
/** Each worker has its own folder, so that a line that writes or commits disturbs no other. */
function fresh(worker: number): string {
  const dir = join(work, 'run', String(worker), 'w');
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  mkdirSync(dirname(dir), { recursive: true });
  copy(template, dir);
  mkdirSync(join(dir, 'home'));
  cpSync(join(work, 'src/home/.gitconfig'), join(dir, 'home/.gitconfig'));
  refresh(join(dir, 'r'), ['src/t.ts', 'src/pic.png']);
  return join(dir, 'r');
}
const index = (repo: string) => new Map(git(repo, 'ls-files', '-s', '-z').split('\0').filter(Boolean).map((l) => [l.slice(l.indexOf('\t') + 1), l.slice(0, l.indexOf('\t'))]));
const inRun = (repo: string): NodeJS.ProcessEnv => ({ ...env(''), HOME: join(dirname(repo), 'home') });

const verdicts = { same: 0, better: 0, unclear: 0, worse: 0 };
const ready = new Map<number, string>();
await phase('random staging commands', 0.25, lines, async (text, worker) => {
  const repo = ready.get(worker) ?? fresh(worker);
  ready.set(worker, repo);
  const command = text.replaceAll('@', repo);
  const said = {} as Record<Side, Set<string>>;
  for (const side of ['old', 'new'] as const) {
    const input = JSON.stringify({ hook_event_name: 'PreToolUse', cwd: repo, tool_name: 'Bash', tool_input: { command } });
    const r = await run([process.execPath, join(src[side], 'bin/gatelocal.mjs'), 'hook', '--mode', 'rules'], repo, inRun(repo), input, LIMIT);
    const reason = r.code === 0 ? (r.out === '' ? '' : String(JSON.parse(r.out).hookSpecificOutput?.permissionDecisionReason ?? '')) : '';
    said[side] = new Set([...reason.matchAll(/^GateLocal \[staged\] (.*?): m \(A\.md:1\)/gm)].map((m) => m[1].replace(/\/$/, ''))); // git lists a nested repository as `nest/`
    if (r.code !== 0) said[side].add(`(exit ${r.code}: ${r.err.trim().split('\n')[0].slice(0, 150)})`);
  }
  if (said.old.size === said.new.size && [...said.old].every((p) => said.new.has(p))) {
    verdicts.same++;
    return;
  }
  const staged: Set<string>[] = [];
  let refused = false; // a git call failed or was never reached, so not all it names was staged
  for (const shell of shells) {
    const at = fresh(worker);
    const before = index(at);
    const calls = join(dirname(at), 'calls');
    const watched = inRun(at);
    await run([shell, '-c', command], at, { ...watched, PATH: `${join(work, 'src/watched')}:${watched.PATH}`, GIT_CALLS: calls }, '', 15_000);
    const ended = existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter(Boolean) : [];
    if (ended.some((c) => c !== '0') || ended.length < [...text.matchAll(/\bgit (?!add \.(?:env)?["\n])/g)].length) refused = true;
    const after = index(at);
    staged.push(new Set([...new Set([...before.keys(), ...after.keys()])].filter((p) => before.get(p) !== after.get(p))));
  }
  const followed = !/[$`]/.test(text); // the README says variables and substitutions are not
  fresh(worker);
  const errors = (side: Side) => {
    const extra = [...said[side]].filter((p) => p.startsWith('(exit') || !refused).filter((p) => !staged.some((s) => s.has(p))).map((p) => `reported, not staged: ${p}`);
    const missed = [...staged[0]].filter((p) => followed && staged.every((s) => s.has(p)) && !said[side].has(p)).map((p) => `staged, not reported: ${p}`);
    return [...extra, ...missed];
  };
  const [was, now] = [errors('old'), errors('new')];
  const worse = now.filter((e) => !was.includes(e) && !accept.some((r) => r.test(e)));
  const verdict = worse.length > 0 ? 'worse' : now.length < was.length ? 'better' : 'unclear';
  verdicts[verdict]++;
  if (verdict === 'worse') differences.push({ verdict: 'WORSE', kind: `staging: ${worse[0].replace(/:.*/, '')}`, example: `${JSON.stringify(text)}\n       ${worse.slice(0, 4).join('; ')}`, old: [...said.old], new: [...said.new] });
});
console.log(`   judged by the shell: ${verdicts.same} the same, ${verdicts.better} better, ${verdicts.unclear} different but no worse, ${verdicts.worse} worse`);

const report = join(realpathSync(tmpdir()), 'gatelocal-release', `differences-${seed}.json`);
writeFileSync(report, JSON.stringify(differences, null, 1));
for (const verdict of ['accepted', 'CHANGED', 'WORSE'] as const) {
  const groups = new Map<string, Difference[]>();
  for (const d of differences.filter((x) => x.verdict === verdict)) {
    const like = d.kind.replace(/\bW\/[^\s']+/g, 'W/…').replace(/\d+/g, 'N');
    groups.set(like, [...(groups.get(like) ?? []), d]);
  }
  for (const list of [...groups.values()].sort((a, b) => b.length - a.length)) console.log(`${verdict} ${list.length}x ${list[0].kind}\n     e.g. ${list[0].example.slice(0, 400)}`.replace(/[\0-\x08\x0b-\x1f]/g, '?'));
}
const total = (v: Difference['verdict']) => differences.filter((d) => d.verdict === v).length;
console.log(`${total('WORSE') === 0 ? 'ok  ' : 'FAIL'} differential ${args.get('old', '')} -> ${args.get('new', 'HEAD')}: ${total('WORSE')} worse, ${total('CHANGED')} changed, ${total('accepted')} accepted, ${tally.same + verdicts.same} the same; seed ${seed}; all in ${report}`);
process.exitCode = total('WORSE') === 0 ? 0 : 1;
