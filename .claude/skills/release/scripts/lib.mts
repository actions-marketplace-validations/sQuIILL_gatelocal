/** Shared by the release checks: unpacking a version, running commands under a time limit, seeds. */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const HOME = join(realpathSync(tmpdir()), 'gatelocal-release');
const ROOT = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: import.meta.dirname, encoding: 'utf8' }).trim();

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.quotePath=false', ...args], { cwd, encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'pipe'] });
}

/** GateLocal as it is at `ref`, with the dependencies of its own lockfile; `.` is the working tree. */
export function version(ref: string): string {
  if (ref === '.') return ROOT;
  const sha = git(ROOT, 'rev-parse', '--verify', `${ref}^{commit}`).trim();
  const dir = join(HOME, sha);
  if (existsSync(dir)) return dir;
  mkdirSync(HOME, { recursive: true });
  const part = mkdtempSync(join(HOME, 'unpack-'));
  execFileSync('tar', ['-x', '-C', part], { input: execFileSync('git', ['archive', sha], { cwd: ROOT, maxBuffer: 1 << 30 }) });
  execFileSync('npm', ['ci', '--omit=dev', '--ignore-scripts', '--prefer-offline', '--no-audit', '--no-fund'], { cwd: part, stdio: ['ignore', 'ignore', 'inherit'] });
  renameSync(part, dir); // only a complete copy gets the final name
  return dir;
}

/** An empty work folder, removed at the end. */
export function workFolder(): string {
  mkdirSync(HOME, { recursive: true });
  const dir = mkdtempSync(join(HOME, 'run-'));
  process.on('exit', () => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

/** `--name value` options (each may repeat) and the other arguments. */
export function options(names: string[]): { get(name: string, fallback: string): string; all(name: string): string[]; rest: string[] } {
  const found = new Map<string, string[]>();
  const rest: string[] = [];
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) rest.push(resolve(argv[i]));
    else {
      const name = argv[i].slice(2);
      if (!names.includes(name) || argv[i + 1] === undefined) throw new Error(`unknown option or missing value: ${argv[i]} (known: ${names.join(', ')})`);
      found.set(name, [...(found.get(name) ?? []), argv[++i]]);
    }
  }
  return { get: (name, fallback) => found.get(name)?.at(-1) ?? fallback, all: (name) => found.get(name) ?? [], rest };
}

export function random(seed: number): { next(): number; pick<T>(list: T[]): T } {
  let s = seed;
  const next = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, pick: (list) => list[Math.floor(next() * list.length)] };
}

export interface Ran {
  /** Exit code; `timeout` when it was stopped. */
  code: number | string;
  out: string;
  err: string;
  ms: number;
}

/** Runs a command and stops it, with everything it started, after `limit` ms. */
export function run(argv: string[], cwd: string, env: NodeJS.ProcessEnv, stdin = '', limit = 30_000): Promise<Ran> {
  return new Promise((done, fail) => {
    const started = Date.now();
    const child = spawn(argv[0], argv.slice(1), { cwd, env, detached: true });
    let out = '';
    let err = '';
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      process.kill(-child.pid!, 'SIGKILL');
    }, limit);
    child.stdout.setEncoding('utf8').on('data', (d) => (out += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (err += d));
    child.stdin.on('error', () => {}); // the command may end without reading it
    child.stdin.end(stdin);
    child.on('error', fail);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      done({ code: late ? 'timeout' : (code ?? String(signal)), out, err, ms: Date.now() - started });
    });
  });
}

/** Works through `next()` with `width` workers until it returns null. */
export async function pool<T>(width: number, next: () => T | null, work: (job: T, worker: number) => Promise<void>): Promise<void> {
  await Promise.all(
    Array.from({ length: width }, async (_, worker) => {
      for (let job = next(); job !== null; job = next()) await work(job, worker);
    })
  );
}
