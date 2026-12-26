/**
 * Replays real history: every line a commit added must be seen, with the right number.
 *
 *   npx tsx history.mts [--ref HEAD] [--commits 200] REPO...
 *
 * Independent of GateLocal's own patch parser: the file before and after the commit is read from
 * git and compared line by line. Exit 1 on any wrong or missed line, any error, or nothing to check.
 */
import { basename, join } from 'node:path';
import { git, options, version } from './lib.mjs';

const args = options(['ref', 'commits']);
if (args.rest.length === 0) throw new Error('name at least one repository');
const { commitChanges } = await import(join(version(args.get('ref', 'HEAD')), 'src/diff.ts'));

function content(repo: string, spec: string): string[] {
  let text: string;
  try {
    text = git(repo, 'cat-file', 'blob', spec);
  } catch {
    return []; // not there, or a submodule
  }
  const lines = text.replace(/^\uFEFF/, '').split('\n').map((l) => l.replace(/\r$/, ''));
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

function count(lines: string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const l of lines) out.set(l, (out.get(l) ?? 0) + 1);
  return out;
}

let failed = false;
for (const repo of args.rest) {
  const shas = git(repo, 'log', '--no-merges', '--format=%H', '-n', args.get('commits', '200')).split('\n').filter(Boolean);
  const total = { files: 0, lines: 0, wrong: 0, missed: 0, errors: 0 };
  const say = (kind: 'wrong' | 'missed' | 'errors', what: string) => {
    if (++total[kind] <= 3) console.log(`  ${kind}: ${what}`);
  };
  for (const sha of shas) {
    try {
      const numstat = git(repo, 'show', '--format=', '--numstat', '--no-renames', '-z', sha).split('\0');
      const counted = new Map(numstat.map((r) => r.replace(/^\n/, '').split('\t')).filter((r) => r.length === 3).map(([plus, , path]) => [path, plus]));
      const files = commitChanges(repo, sha).files;
      const seen = new Set(files.map((f: { path: string }) => f.path));
      for (const [path, plus] of counted) if (!seen.has(path) && plus !== '0' && plus !== '-') say('missed', `${sha.slice(0, 9)} ${path}: the whole file`);
      for (const f of files) {
        if (f.status === 'deleted' || counted.get(f.path) === '-') continue; // binary
        const now = content(repo, `${sha}:${f.path}`);
        if (now.some((l) => l.includes('\0'))) continue;
        total.files++;
        total.lines += f.added.length;
        const at = `${sha.slice(0, 9)} ${f.path}`;
        for (const l of f.added) if (now[l.line - 1] !== l.text) say('wrong', `${at}:${l.line}`);
        const before = f.status === 'added' ? new Map() : count(content(repo, `${sha}^:${f.oldPath ?? f.path}`));
        const added = count(f.added.map((l: { text: string }) => l.text));
        for (const [text, n] of count(now)) if (n - (before.get(text) ?? 0) > (added.get(text) ?? 0)) say('missed', `${at}: ${JSON.stringify(text.slice(0, 80))}`);
      }
    } catch (error) {
      say('errors', `${sha.slice(0, 9)} ${(error as Error).message.split('\n')[0]}`);
    }
  }
  const bad = total.wrong + total.missed + total.errors;
  if (bad > 0 || total.lines === 0) failed = true;
  console.log(`${bad === 0 && total.lines > 0 ? 'ok  ' : 'FAIL'} ${basename(repo)}: ${shas.length} commits, ${total.files} files, ${total.lines} added lines; ${total.wrong} wrong, ${total.missed} missed, ${total.errors} errors`);
}
process.exitCode = failed ? 1 : 0;
