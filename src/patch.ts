/**
 * The patch format of Codex's `apply_patch` tool, so the hook can see a file as it will be after
 * the call. Follows openai/codex `codex-rs/apply-patch`: the same markers, the same four passes
 * for finding a hunk's old lines, and pure additions go to the end of the file. A patch that
 * cannot be read or does not fit its file throws, which blocks the call.
 */

export interface Chunk {
  /** Text after `@@ `: a line to look for before the chunk. */
  context: string | null;
  oldLines: string[];
  newLines: string[];
  endOfFile: boolean;
}

export type PatchOp =
  | { op: 'add'; path: string; content: string }
  | { op: 'delete'; path: string }
  | { op: 'update'; path: string; moveTo: string | null; chunks: Chunk[] };

const BEGIN = '*** Begin Patch';
const END = '*** End Patch';
const ADD = '*** Add File: ';
const DELETE = '*** Delete File: ';
const UPDATE = '*** Update File: ';
const MOVE = '*** Move to: ';
const EOF = '*** End of File';

function fail(why: string): never {
  throw new Error(`hook: apply_patch: ${why}`);
}

function isHeader(line: string): boolean {
  return line === END || [ADD, DELETE, UPDATE].some((marker) => line.startsWith(marker));
}

export function parsePatch(text: string): PatchOp[] {
  let lines = text.trim().split('\n').map((l) => l.replace(/\r$/, ''));
  if (/^<<(EOF|'EOF'|"EOF")$/.test(lines[0]) && lines.length >= 4 && lines[lines.length - 1].endsWith('EOF')) lines = lines.slice(1, -1);
  if (lines[0]?.trim() !== BEGIN || lines[lines.length - 1].trim() !== END) fail(`the patch must start with "${BEGIN}" and end with "${END}"`);
  const body = lines.slice(1, -1);
  if (body[0]?.startsWith('*** Environment ID:')) body.shift();

  const ops: PatchOp[] = [];
  let i = 0;
  while (i < body.length) {
    const header = body[i++].trim();
    if (header === '') continue;
    if (header.startsWith(ADD)) {
      const added: string[] = [];
      while (i < body.length && body[i].startsWith('+')) added.push(body[i++].slice(1));
      ops.push({ op: 'add', path: header.slice(ADD.length), content: added.map((l) => `${l}\n`).join('') });
    } else if (header.startsWith(DELETE)) {
      ops.push({ op: 'delete', path: header.slice(DELETE.length) });
    } else if (header.startsWith(UPDATE)) {
      const path = header.slice(UPDATE.length);
      let moveTo: string | null = null;
      if (body[i]?.trim().startsWith(MOVE)) moveTo = body[i++].trim().slice(MOVE.length);
      const chunks: Chunk[] = [];
      let chunk: Chunk | null = null;
      const open = (context: string | null): Chunk => {
        const next: Chunk = { context, oldLines: [], newLines: [], endOfFile: false };
        chunks.push(next);
        return next;
      };
      while (i < body.length && !isHeader(body[i].trimEnd())) {
        const line = body[i++];
        if (line === '@@' || line.startsWith('@@ ')) {
          chunk = open(line === '@@' ? null : line.slice(3));
        } else if (line.trim() === EOF) {
          if (!chunk) fail(`"${EOF}" before any line of ${path}`);
          chunk.endOfFile = true;
          chunk = null;
        } else if (line === '' || line.startsWith(' ')) {
          chunk ??= open(null);
          chunk.oldLines.push(line.slice(1));
          chunk.newLines.push(line.slice(1));
        } else if (line.startsWith('+')) {
          chunk ??= open(null);
          chunk.newLines.push(line.slice(1));
        } else if (line.startsWith('-')) {
          chunk ??= open(null);
          chunk.oldLines.push(line.slice(1));
        } else {
          fail(`unexpected line in the update of ${path}: ${line}`);
        }
      }
      if (chunks.length === 0 && moveTo === null) fail(`the update of ${path} is empty`);
      ops.push({ op: 'update', path, moveTo, chunks });
    } else {
      fail(`unknown line: ${header}`);
    }
  }
  if (ops.length === 0) fail('no file is changed');
  return ops;
}

/** Punctuation a model may write differently from the file: dashes, quotes and odd spaces. */
function normalise(line: string): string {
  return line
    .trim()
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/[\u2018-\u201B]/g, "'")
    .replace(/[\u201C-\u201F]/g, '"')
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, ' ');
}

const PASSES: Array<(line: string) => string> = [(l) => l, (l) => l.trimEnd(), (l) => l.trim(), normalise];

function seek(lines: string[], pattern: string[], start: number, endOfFile: boolean): number | null {
  if (pattern.length === 0) return start;
  const last = lines.length - pattern.length;
  const from = endOfFile ? Math.max(last, start) : start;
  for (const pass of PASSES) {
    for (let at = from; at <= last; at++) {
      if (pattern.every((p, i) => pass(lines[at + i]) === pass(p))) return at;
    }
  }
  return null;
}

/** The content of `path` after `chunks`, which must appear in file order. */
export function applyChunks(content: string, chunks: Chunk[], path: string): string {
  const lines = content.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const replacements: Array<{ at: number; length: number; lines: string[] }> = [];
  let index = 0;
  for (const chunk of chunks) {
    if (chunk.context !== null) {
      const at = seek(lines, [chunk.context], index, false);
      if (at === null) fail(`context "${chunk.context}" not found in ${path}`);
      index = at + 1;
    }
    if (chunk.oldLines.length === 0) {
      replacements.push({ at: lines.length, length: 0, lines: chunk.newLines });
      continue;
    }
    let { oldLines, newLines } = chunk;
    let at = seek(lines, oldLines, index, chunk.endOfFile);
    if (at === null && oldLines[oldLines.length - 1] === '') {
      oldLines = oldLines.slice(0, -1);
      if (newLines[newLines.length - 1] === '') newLines = newLines.slice(0, -1);
      at = seek(lines, oldLines, index, chunk.endOfFile);
    }
    if (at === null) fail(`the lines to replace were not found in ${path}`);
    replacements.push({ at, length: oldLines.length, lines: newLines });
    index = at + oldLines.length;
  }
  replacements.sort((a, b) => a.at - b.at);
  for (const r of replacements.reverse()) lines.splice(r.at, r.length, ...r.lines);
  return lines.map((l) => `${l}\n`).join('');
}
