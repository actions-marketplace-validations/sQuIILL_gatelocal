/**
 * Input nobody would write by hand: the code that reads it must answer, quickly and without a throw.
 *
 *   npx tsx stress.mts [--ref HEAD] [--seconds 60] [--seed N] REPO...
 *
 * 1. random command lines through the shell parser;
 * 2. every pair of shell and patch tokens repeated to 20 KB through each text parser;
 * 3. every regular expression in src/ and the plugin's launcher against strings built from its own
 *    source, short ones (exponential) and long ones (quadratic);
 * 4. random `git add` globs over the files of each REPO (read only).
 * A case over its limit is reported with its input. A worker does the work, so an endless loop
 * cannot stop the report. Exit 1 on any throw, slow case or hang.
 */
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import ts from 'typescript';
import { git, options, random, version } from './lib.mjs';

const SLOW = 1000; // ms for one case; a hook has 30 s for the whole call
const HANG = 5000;

type Step = 'shell' | 'repeat' | 'regex' | 'globs';
interface Task { step: Step; dir: string; repo?: string; seconds: number; seed: number }

if (isMainThread) await main();
else await work(workerData.task as Task, new Int32Array(workerData.clock), new Uint8Array(workerData.text));

async function main(): Promise<void> {
  const args = options(['ref', 'seconds', 'seed']);
  const dir = version(args.get('ref', 'HEAD'));
  const seed = Number(args.get('seed', String(Date.now() % 1e6)));
  const each = Number(args.get('seconds', '60')) / 4;
  const steps: Task[] = (['shell', 'repeat', 'regex'] as Step[]).map((step) => ({ step, dir, seconds: each, seed }));
  for (const repo of args.rest) steps.push({ step: 'globs', dir, repo: realpathSync(repo), seconds: each / args.rest.length, seed });
  const results = await Promise.all(steps.map(watch));
  for (const r of results) console.log(r.text);
  console.log(`seed ${seed}${args.rest.length === 0 ? '; no REPO given, globs not tried' : ''}`);
  process.exitCode = results.every((r) => r.ok) ? 0 : 1;
}

/** Runs one step in a worker and stops it when a single case does not end. */
function watch(task: Task): Promise<{ ok: boolean; text: string }> {
  const name = task.repo ? `${task.step} ${basename(task.repo)}` : task.step;
  const clock = new SharedArrayBuffer(8); // [cases done, length of the current input]
  const text = new SharedArrayBuffer(4000);
  return new Promise((done) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { task, clock, text } });
    const state = new Int32Array(clock);
    let last = -1;
    let since = Date.now();
    const finish = (ok: boolean, said: string) => {
      clearInterval(timer);
      void worker.terminate();
      done({ ok, text: `${ok ? 'ok  ' : 'FAIL'} ${name}: ${said}` });
    };
    const timer = setInterval(() => {
      const now = Atomics.load(state, 0);
      if (now !== last) [last, since] = [now, Date.now()];
      else if (now > 0 && Date.now() - since > HANG) finish(false, `case ${now} did not end in ${HANG / 1000} s: ${Buffer.from(new Uint8Array(text).slice(0, state[1])).toString('utf8')}`);
    }, 250);
    worker.on('message', (m: { cases: number; bad: string[]; note: string }) => {
      finish(m.bad.length === 0 && m.cases > 0, `${m.cases} cases${m.note}${m.bad.map((b) => `\n     ${b}`).join('')}`);
    });
    worker.on('error', (error) => finish(false, `stopped: ${error.message}`));
  });
}

async function work(task: Task, clock: Int32Array, text: Uint8Array): Promise<void> {
  const { next, pick } = random(task.seed);
  const until = Date.now() + task.seconds * 1000;
  const load = (file: string) => import(join(task.dir, file));
  let cases = 0;
  const bad = new Map<string, string>(); // one example per kind
  const attempt = (label: string, input: string, call: () => unknown) => {
    const shown = `${label} ${JSON.stringify(input.slice(0, 300))}${input.length > 300 ? ` (${input.length} characters)` : ''}`;
    clock[1] = new TextEncoder().encodeInto(shown, text.subarray(0)).written;
    Atomics.add(clock, 0, 1);
    cases++;
    const started = performance.now();
    try {
      call();
    } catch (error) {
      bad.set(`${label} throws ${(error as Error).message.split('\n')[0].replace(/'[^']*'/g, "'…'").slice(0, 100)}`, shown);
    }
    const ms = Math.round(performance.now() - started);
    if (ms > SLOW) bad.set(`${label} is slow`, `${ms} ms: ${shown}`);
  };
  let note = '';

  const bits = ['git', ' add ', 'commit', ' -A', ' -am', "'", '"', '$(', ')', '(', ';', '&&', '|', '<<EOF', '<<A ', 'EOF', '\n', '#', '\\', ' cd ', '..', ' -C ', ' . ', '>', '<', '2>&1', ' -- ', '*', 'ą', ' ', '--message=', '-m', '{', '}', '{a,b}', ',', '`', '$X', '[', '!', '~'];
  if (task.step === 'shell') {
    const { shellCommands, stagings } = await load('src/shell.ts');
    while (Date.now() < until) {
      const line = Array.from({ length: Math.floor(next() * 18) }, () => pick(bits)).join('');
      attempt('shell', line, () => [shellCommands(line), stagings(line)]);
    }
  }

  if (task.step === 'repeat') {
    const { stagings } = await load('src/shell.ts');
    const { parsePatch } = await load('src/patch.ts');
    const { parseAddedLines } = await load('src/diff.ts');
    const tokens = [...bits, '*** Update File: a\n', '@@\n', '+x\n', '-x\n', 'diff --git a/a b/a\n', '@@ -1 +1 @@\n'];
    const pairs = tokens.flatMap((a) => ['', ...tokens].map((b) => a + b)).sort(() => next() - 0.5);
    let done = 0;
    for (const unit of pairs) {
      if (Date.now() > until) break;
      const line = unit.repeat(Math.ceil(20_000 / unit.length));
      attempt('stagings', line, () => stagings(`git add ${line}`));
      attempt('stagings, end word', line, () => stagings(`${line}\nA\nEOF\n`));
      attempt('parseAddedLines', line, () => parseAddedLines(line));
      attempt('parsePatch', line, () => {
        try {
          parsePatch(`*** Begin Patch\n${line}\n*** End Patch`);
        } catch {
          // a malformed patch is refused; only the time counts
        }
      });
      done++;
    }
    note = ` (${done} of ${pairs.length} token pairs)`;
  }

  if (task.step === 'regex') {
    const files = [...readdirSync(join(task.dir, 'src'), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts')).map((f) => join('src', f)), 'plugins/gatelocal/scripts/run-hook.mjs'];
    const found = files.flatMap((file) => literals(file, readFileSync(join(task.dir, file), 'utf8'))).sort(() => next() - 0.5);
    let done = 0;
    for (const { at, regex } of found) {
      if (Date.now() > until) break;
      const { starts, units } = pumps(regex.source);
      for (const start of starts) for (const unit of units) for (const end of ['', '\u0001', ' !']) {
        // 28 repeats show doubling per repeat; 20 KB shows work that grows with the square.
        for (const size of [28 * unit.length, 20_000]) {
          const input = start + unit.repeat(Math.ceil(size / unit.length)) + end;
          attempt(`${at} ${String(regex).slice(0, 60)}`, input, () => (regex.global ? [...input.matchAll(regex)].length : regex.test(input)));
        }
        if (Date.now() > until) break;
      }
      done++;
    }
    note = ` (${done} of ${found.length} expressions)`;
  }

  if (task.step === 'globs') {
    const { stagedByCommand } = await load('src/hook.ts');
    const repo = task.repo!;
    const paths = git(repo, 'ls-files').split('\n').filter(Boolean);
    if (paths.length === 0) throw new Error(`${repo} has no files checked out`);
    while (Date.now() < until) {
      const parts = pick(paths).split('/').map((p) => pick([p, p, '*', `${p[0]}*`, `*${p.slice(-3)}`, '**', `?${p.slice(1)}`, `{${p},x}`, `[!${p[0]}]*`, `[a-m]*`]));
      const command = `git add ${parts.join('/')}${pick(['', '', '/*', '/x.json', '/', ` ':!${parts[0]}'`, ' $X'])}`;
      attempt('git add', command, () => stagedByCommand(command, repo, repo));
    }
  }

  parentPort!.postMessage({ cases, note, bad: [...bad].slice(0, 12).map(([kind, example]) => `${kind}\n       ${example}`) });
}

function literals(file: string, text: string): Array<{ at: string; regex: RegExp }> {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const out: Array<{ at: string; regex: RegExp }> = [];
  const visit = (node: ts.Node) => {
    if (ts.isRegularExpressionLiteral(node)) {
      const end = node.text.lastIndexOf('/');
      out.push({ at: `${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`, regex: new RegExp(node.text.slice(1, end), node.text.slice(end + 1)) });
    }
    node.forEachChild(visit);
  };
  visit(source);
  return out;
}

/** Strings an expression may stumble on: what it starts with, and its own pieces to repeat. */
function pumps(source: string): { starts: string[]; units: string[] } {
  const plain = source.replace(/\\[bB]|\(\?(?:[:=!]|<[=!]|<\w+>)/g, '').replace(/\\s/g, ' ').replace(/\\d/g, '1').replace(/\\w/g, 'a').replace(/\\([^\w])/g, '$1');
  const words = [...new Set(plain.match(/[A-Za-z]+(?:[ -][A-Za-z]+)*|1|[^\sA-Za-z1()|?*+^$]/g) ?? [])];
  const atoms = [...new Set(['a', ' ', '-', ' --a', ...words])].slice(0, 14);
  // Everything the expression spells out, cut after each word: `npm`, `npm run`, `npm run-script`.
  const spelled = plain.replace(/[()?*+^$]/g, '').split('|')[0];
  const starts = [...spelled.matchAll(/[A-Za-z]+/g)].map((m) => spelled.slice(0, m.index + m[0].length)).filter((p) => p.length <= 40);
  return { starts: ['', ...new Set(starts)].slice(0, 6), units: [...new Set(atoms.flatMap((a) => [a, ...atoms.map((b) => a + b)]))] };
}
