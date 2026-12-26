/**
 * Coverage of the documents a rule file cites, and of the agent rule files it does not cite yet
 * (see ruledocs.ts): which instructions in them are checked by a rule,
 * which a person marked as prose (`prose:` in the rule file), and which nobody decided on yet.
 * Also reports citations that point at nothing, paths and npm scripts the documents name that do
 * not exist, and, against a base commit, rules whose cited text changed (the document was edited
 * or its lines moved without the rule following).
 *
 * Documents are split into blocks (a paragraph or one list item; headings, table rows, HTML
 * comment lines and fenced code are not blocks) and blocks into sentences. A sentence is an
 * instruction when it contains never, always, must, required, only, every, do not or don't, or
 * one of the Polish words nigdy, zawsze, tylko, musi (muszą, musisz, musimy), trzeba, wymaga
 * (wymagane, wymagany), każdy (and its forms), nie wolno, zabronione, zakaz, or when it starts
 * with "Nie" (the Polish counterpart of "Do not"; a "nie" inside a sentence is mostly description,
 * so it does not count).
 * Coverage is judged per sentence, so a rule citing one sentence of a paragraph does not cover
 * the paragraph's other instructions.
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ConfigError, parseCitations, parseConfig, type Citation, type Config } from './config.js';
import { ruleDocs } from './ruledocs.js';

const WORDS = [
  'never', 'always', 'must', 'required', 'only', 'every', 'do not', "don['’]t",
  'nigdy', 'zawsze', 'tylko', 'musi', 'muszą', 'musisz', 'musimy', 'trzeba', 'wymaga', 'wymagan[aey]', 'wymagany',
  'każd(?:y|a|e|ego|ej|emu|ym|ą)', 'nie wolno', 'zabronion[aey]', 'zakaz',
];

/** An instruction word (letters on both sides excluded, so Polish letters count as word characters), or a leading "Nie". */
export const DIRECTIVE = new RegExp(
  `(?<!\\p{L})(?:${WORDS.join('|')})(?!\\p{L})|^(?:[-*+]\\s+|\\d+[.)]\\s+)?(?:\\*\\*)?nie(?!\\p{L})`,
  'iu'
);

export interface Block {
  /** First and last line, 1-based. */
  from: number;
  to: number;
  text: string;
}

/** A sentence and the lines it spans. */
export type Sentence = Block;

export type InstructionStatus = 'cited' | 'prose' | 'uncovered';

export interface DocCoverage {
  doc: string;
  /** Instruction sentences only, in document order. */
  instructions: Array<Sentence & { status: InstructionStatus; rules: string[] }>;
}

export interface CoverageResult {
  docs: DocCoverage[];
  /** Citations that cannot be right: unparsable, missing document, line out of range or blank. */
  problems: string[];
  /** Paths and npm scripts a document names that do not exist (and are not git-ignored). */
  stale: string[];
  /** Citations worth a look: the cited sentences state no instruction word. */
  notes: string[];
  /** Rules whose cited text differs from the base commit's; empty without a base. */
  drift: string[];
}

/** What coverage may look at in the checked-out repository. */
export interface CoverageEnv {
  /** A document's text, or null when it does not exist. */
  readDoc(doc: string): string | null;
  /** Whether a repo-relative file or folder exists. */
  exists(path: string): boolean;
  /** Whether git ignores a repo-relative path (generated or local files). */
  isIgnored(path: string): boolean;
  /** Repo-relative paths of the files in the repository, for finding rule files nothing cites. */
  files: string[];
  /** Script names in the root package.json, or null when there is none. */
  scripts: Set<string> | null;
}

interface Part {
  line: number;
  text: string;
}

/** Lines with a leading YAML frontmatter block (Cursor, Copilot and Claude rule files) blanked. */
function bodyLines(text: string): string[] {
  const lines = text.split('\n');
  if (lines[0]?.trim() !== '---') return lines;
  const end = lines.findIndex((line, i) => i > 0 && line.trim() === '---');
  return end === -1 ? lines : lines.map((line, i) => (i <= end ? '' : line));
}

function splitParts(text: string): Part[][] {
  const lines = bodyLines(text);
  const blocks: Part[][] = [];
  let current: Part[] | null = null;
  let inFence = false;
  const close = () => {
    if (current) blocks.push(current);
    current = null;
  };
  lines.forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) {
      close();
      inFence = !inFence;
      return;
    }
    if (inFence) return;
    if (line.trim() === '' || /^\s{0,3}#{1,6}(\s|$)/.test(line) || /^\s*\|/.test(line) || /^\s*<!--.*-->\s*$/.test(line)) {
      close();
      return;
    }
    if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) close();
    if (!current) current = [];
    current.push({ line: i + 1, text: line.trim() });
  });
  close();
  return blocks;
}

/** Splits markdown into paragraph and list-item blocks. */
export function splitBlocks(text: string): Block[] {
  return splitParts(text).map((parts) => ({
    from: parts[0].line,
    to: parts[parts.length - 1].line,
    text: parts.map((p) => p.text).join(' '),
  }));
}

/** A sentence ends at . ! or ? followed by space and a capital (any alphabet), a backtick, a quote or a bracket. */
const SENTENCE_END = /[.!?](?=\s+[\p{Lu}`"'(\[*])/gu;

/** Splits every block into sentences, each with the lines it spans. */
export function splitSentences(text: string): Sentence[] {
  const out: Sentence[] = [];
  for (const parts of splitParts(text)) {
    let joined = '';
    const starts: Array<{ offset: number; line: number }> = [];
    for (const p of parts) {
      if (joined !== '') joined += ' ';
      starts.push({ offset: joined.length, line: p.line });
      joined += p.text;
    }
    const lineAt = (offset: number) => {
      let line = starts[0].line;
      for (const s of starts) if (s.offset <= offset) line = s.line;
      return line;
    };
    let from = 0;
    const cuts = [...joined.matchAll(SENTENCE_END)].map((m) => (m.index ?? 0) + 1);
    for (const end of [...cuts, joined.length]) {
      const raw = joined.slice(from, end);
      const lead = raw.length - raw.trimStart().length;
      const sentence = raw.trim();
      if (sentence !== '') {
        out.push({ from: lineAt(from + lead), to: lineAt(from + lead + sentence.length - 1), text: sentence });
      }
      from = end;
    }
  }
  return out;
}

function overlaps(span: Block, c: Citation): boolean {
  return c.from <= span.to && c.to >= span.from;
}

interface Cited {
  rule: string;
  citation: Citation;
}

/** Every parsable citation of every rule; unparsable sources are added to `problems`. */
function ruleCitations(config: Config, problems: string[]): Cited[] {
  return config.rules.flatMap((rule) => {
    try {
      return parseCitations(rule.source, `rule ${rule.id}: source`).map((citation) => ({ rule: rule.id, citation }));
    } catch (error) {
      problems.push((error as Error).message);
      return [];
    }
  });
}

function citedText(lines: string[], c: Citation): string {
  return lines.slice(c.from - 1, c.to).join('\n');
}

/** Characters that make a backticked token a pattern or placeholder rather than a path. */
const NOT_A_PATH = /[\s*?<>{}|$()[\]=,;'"]/;

/** Extensions a document may leave off when it names a source file (`research/session2` for `research/session2.mjs`). */
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.py', '.sh'];

/**
 * Paths and npm scripts a document names that do not exist. A path is a backticked token with a
 * `/` in it, outside fenced code, that is not a URL or a pattern; it may be relative to the
 * repository root or to the document's folder. A script is `npm run <name>` or `npm test`.
 */
export function staleReferences(doc: string, text: string, env: CoverageEnv): string[] {
  const out: string[] = [];
  const docDir = doc.includes('/') ? doc.slice(0, doc.lastIndexOf('/')) : '';
  let inFence = false;
  text.split('\n').forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      return;
    }
    if (inFence) return;
    const where = `${doc}:${i + 1}`;
    for (const m of line.matchAll(/`([^`]+)`/g)) {
      const token = m[1].replace(/:\d+(-\d+)?$/, '').replace(/[.,]$/, '');
      if (!token.includes('/') || NOT_A_PATH.test(token) || /^[a-z]+:\/\//i.test(token) || token.startsWith('-')) continue;
      if (NOT_A_FILE.test(token)) continue;
      const path = token.replace(/^\.\//, '').replace(/\/$/, '');
      if (path === '' || path.startsWith('/') || path.startsWith('~') || path.startsWith('@')) continue;
      const candidates = docDir === '' ? [path] : [path, `${docDir}/${path}`];
      if (candidates.some((c) => env.exists(c) || env.isIgnored(c))) continue;
      if (!/\.[\w-]+$/.test(path) && candidates.some((c) => SOURCE_EXTENSIONS.some((ext) => env.exists(c + ext)))) continue;
      out.push(`${where}: \`${token}\` does not exist`);
    }
    if (env.scripts) {
      for (const m of line.matchAll(/\bnpm (?:run(?:-script)?(?= )|(test)\b)/g)) {
        const script = m[1] ?? scriptName(line.slice(m.index + m[0].length));
        if (script === null) continue;
        const prefix = script.endsWith('<');
        const scripts = env.scripts;
        if (prefix) {
          // `npm run pages:read:<lens>`: a family of scripts; at least one must exist.
          const start = script.slice(0, -1);
          if (![...scripts].some((s) => s.startsWith(start))) out.push(`${where}: no npm script starts with "${start}"`);
          continue;
        }
        const name = script.replace(/[.,:]$/, '');
        if (!scripts.has(name)) out.push(`${where}: npm script "${name}" is not in package.json`);
      }
    }
  });
  return out;
}

/**
 * Coverage of the documents cited by `config` in the checked-out repository.
 * `base`, when given, is the rule file and a reader for the documents at a base commit, for drift.
 */
export function coverage(
  config: Config,
  env: CoverageEnv,
  base?: { config: Config; readDoc: (doc: string) => string | null }
): CoverageResult {
  const problems: string[] = [];
  const notes: string[] = [];
  const stale: string[] = [];
  const cited = ruleCitations(config, problems);
  const named = new Set([...cited.map((c) => c.citation.doc), ...config.prose.map((p) => p.doc)]);
  // Rule files nothing cites, unless their text is the same as a file already listed (a symlink
  // or a copy under another agent's name).
  const seen = new Set([...named].map((doc) => env.readDoc(doc)));
  const found = ruleDocs(env.files).filter((doc) => {
    if (named.has(doc)) return false;
    const text = env.readDoc(doc);
    if (text === null || seen.has(text) || !splitSentences(text).some((s) => DIRECTIVE.test(s.text))) return false;
    seen.add(text);
    return true;
  });
  const docNames = [...named, ...found].sort();
  const docs: DocCoverage[] = [];
  for (const doc of docNames) {
    const text = env.readDoc(doc);
    const users = cited.filter((c) => c.citation.doc === doc);
    if (text === null) {
      problems.push(`${doc}: cited by ${[...new Set(users.map((u) => u.rule))].join(', ') || 'prose'} but not found`);
      continue;
    }
    const lines = text.split('\n');
    const lineCount = text.endsWith('\n') ? lines.length - 1 : lines.length;
    const sentences = splitSentences(text);
    const checkCitation = (who: string, c: Citation) => {
      const label = `${c.doc}:${c.from}${c.to === c.from ? '' : `-${c.to}`}`;
      if (c.to > lineCount) {
        problems.push(`${who}: ${label} is past the end of ${doc} (${lineCount} lines)`);
        return;
      }
      if (citedText(lines, c).trim() === '') {
        problems.push(`${who}: ${label} is blank`);
        return;
      }
      const hit = sentences.filter((s) => overlaps(s, c));
      if (hit.length > 0 && !hit.some((s) => DIRECTIVE.test(s.text))) {
        notes.push(`${who}: ${label} states no instruction word; check it still states the rule`);
      }
    };
    for (const u of users) checkCitation(`rule ${u.rule}`, u.citation);
    for (const p of config.prose.filter((c) => c.doc === doc)) checkCitation('prose', p);
    stale.push(...staleReferences(doc, text, env));
    docs.push({
      doc,
      instructions: sentences
        .filter((s) => DIRECTIVE.test(s.text))
        .map((s) => {
          const rules = [...new Set(users.filter((u) => overlaps(s, u.citation)).map((u) => u.rule))];
          const prose = config.prose.some((p) => p.doc === doc && overlaps(s, p));
          const status: InstructionStatus = rules.length > 0 ? 'cited' : prose ? 'prose' : 'uncovered';
          return { ...s, status, rules };
        }),
    });
  }
  return { docs, problems, stale, notes, drift: base ? drift(config, env.readDoc, base.config, base.readDoc) : [] };
}

/** Rules present at both ends whose cited text is not the same. */
function drift(
  head: Config,
  readHead: (doc: string) => string | null,
  base: Config,
  readBase: (doc: string) => string | null
): string[] {
  const text = (config: Config, read: (doc: string) => string | null, id: string): string | null => {
    const rule = config.rules.find((r) => r.id === id);
    if (!rule) return null;
    let citations: Citation[];
    try {
      citations = parseCitations(rule.source, id);
    } catch {
      return null; // reported as a problem for the head side
    }
    return citations
      .map((c) => {
        const doc = read(c.doc);
        return doc === null ? `<${c.doc} missing>` : citedText(doc.split('\n'), c).trim();
      })
      .join('\n');
  };
  const out: string[] = [];
  for (const rule of head.rules) {
    const before = text(base, readBase, rule.id);
    const now = text(head, readHead, rule.id);
    if (before === null || now === null || before === now) continue;
    out.push(`rule ${rule.id}: cited text changed\n      was: ${before.replace(/\n/g, ' / ')}\n      now: ${now.replace(/\n/g, ' / ')}`);
  }
  return out;
}

/** Reads documents, existence and package.json scripts from a folder on disk. */
export function diskEnv(dir: string, isIgnored: (path: string) => boolean, files: string[]): CoverageEnv {
  // A monorepo's document may name a script of any of its packages.
  let scripts: Set<string> | null = null;
  for (const file of new Set(['package.json', ...files.filter((f) => /(^|\/)package\.json$/.test(f))])) {
    const path = join(dir, file);
    if (!existsSync(path)) continue;
    let pkg: { scripts?: Record<string, string> } | null;
    try {
      pkg = JSON.parse(readFileSync(path, 'utf8')) as { scripts?: Record<string, string> };
    } catch (error) {
      if (file === 'package.json') throw error;
      continue; // a fixture that is broken on purpose
    }
    scripts ??= new Set();
    for (const name of Object.keys(pkg?.scripts ?? {})) scripts.add(name);
  }
  // A document may start a path with the repository's own name (`app/AGENTS.md` inside `app`).
  const own = `${basename(resolve(dir))}/`;
  return {
    readDoc: (doc) => {
      const path = join(dir, doc);
      if ((process.env.CI && leaves(dir, resolve(dir, doc))) || !existsSync(path) || !statSync(path).isFile()) return null;
      // In CI a pull request's link could make the log quote a file of the runner.
      if (process.env.CI && leaves(realpathSync(dir), realpathSync(path))) return null;
      return readFileSync(path, 'utf8');
    },
    exists: (path) =>
      existsSync(join(dir, path)) || (path.startsWith(own) && existsSync(join(dir, path.slice(own.length)))),
    isIgnored,
    files,
    scripts,
  };
}

/** Whether `path` lies outside the folder `dir`, by name. */
function leaves(dir: string, path: string): boolean {
  const rel = relative(resolve(dir), path);
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

/** A backticked token with a `/` that is no path of this repository. */
const NOT_A_FILE =
  /^(?:(?:origin|upstream)\/|(?:application\/(?:json|xml|pdf|zip|yaml|javascript|octet-stream|x-www-form-urlencoded)|text\/(?:plain|html|css|csv|javascript|markdown|xml)|image\/(?:png|jpeg|gif|webp|svg\+xml)|multipart\/form-data)$)/;

/**
 * The script named after `npm run`, with a trailing `<` for a family of them; null when none is.
 * Word by word: one pattern over all the flags backtracks exponentially.
 */
function scriptName(rest: string): string | null {
  const words = rest.split('`')[0].replace(/"[^"]*"|'[^']*'/g, 'quoted').split(' ').filter((w) => w !== '');
  for (let i = 0; i < words.length; i++) {
    if (words[i] === '-w' || words[i] === '--workspace' || words[i] === '--prefix') i++;
    else if (words[i].startsWith('-')) {
      if (!/^--?[\w-]+(=\S*)?$/.test(words[i])) return null; // punctuation: prose, not a command
    } else return /^[\w:.@/][\w:.@/-]*<?/.exec(words[i])?.[0] ?? null;
  }
  return null;
}

/** Parses a rule file read from a base commit; its rule tests are not run. */
export function parseBaseConfig(text: string | null, origin: string): Config | null {
  if (text === null) return null;
  try {
    return parseConfig(text, origin);
  } catch (error) {
    throw new ConfigError(`${origin}: the rule file at the base cannot be read by this version: ${(error as Error).message}`);
  }
}

export function hasUncovered(result: CoverageResult): boolean {
  return result.docs.some((d) => d.instructions.some((s) => s.status === 'uncovered'));
}

export function formatCoverage(result: CoverageResult): string {
  const out: string[] = [];
  for (const d of result.docs) {
    const count = (s: InstructionStatus) => d.instructions.filter((x) => x.status === s).length;
    out.push(
      `${d.doc}: ${d.instructions.length} instruction(s), ${count('cited')} cited by a rule, ${count('prose')} marked prose, ${count('uncovered')} not decided`
    );
    for (const s of d.instructions.filter((x) => x.status === 'uncovered')) {
      const where = s.from === s.to ? `${s.from}` : `${s.from}-${s.to}`;
      const text = s.text.length > 110 ? `${s.text.slice(0, 107)}...` : s.text;
      out.push(`  ${d.doc}:${where}  ${text}`);
    }
  }
  if (result.problems.length > 0) out.push('', `Broken citations (${result.problems.length}):`, ...result.problems.map((p) => `  ${p}`));
  if (result.drift.length > 0) out.push('', `Cited text changed since the base (${result.drift.length}):`, ...result.drift.map((p) => `  ${p}`));
  if (result.stale.length > 0) out.push('', `Paths and scripts that do not exist (${result.stale.length}):`, ...result.stale.map((p) => `  ${p}`));
  if (result.notes.length > 0) out.push('', `Notes (${result.notes.length}):`, ...result.notes.map((p) => `  ${p}`));
  if (hasUncovered(result)) out.push('', 'Not decided: add a rule citing the line, or list it under `prose:` in the rule file.');
  return out.join('\n');
}
