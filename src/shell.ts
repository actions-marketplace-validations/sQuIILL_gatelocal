/**
 * Just enough shell to see which `git add` and `git commit` a command line runs: quoting, the
 * separators between commands, `cd`, and here-documents. Anything it cannot follow (variables,
 * substitutions, scripts) is left to the pre-commit hook and CI.
 */

/** Drops the body and end word of every here-document that has one, in one pass over the lines. */
function withoutHereDocuments(text: string): string {
  const lines = text.split('\n');
  const ends = new Map<string, { at: number[]; next: number }>();
  lines.forEach((l, i) => {
    const word = /^\s*(\w+)(?=$|\))/.exec(l)?.[1];
    if (word === undefined) return;
    const found = ends.get(word);
    if (found) found.at.push(i);
    else ends.set(word, { at: [i], next: 0 });
  });
  const out: string[] = [];
  let kept = '';
  let line = lines[0];
  for (let i = 0; i < lines.length; ) {
    // The first `<<word` of the line with an end word further down: one in quotes usually has none.
    let start: RegExpExecArray | undefined;
    let end: { at: number[]; next: number } | undefined;
    for (const found of line.matchAll(/<<-?\s*(['"]?)(\w+)\1/g)) {
      end = ends.get(found[2]);
      while (end && end.next < end.at.length && end.at[end.next] <= i) end.next++;
      if (end && end.next < end.at.length) {
        start = found;
        break;
      }
    }
    if (start && end) {
      kept += line.slice(0, start.index) + line.slice(start.index + start[0].length);
      i = end.at[end.next];
      line = lines[i].replace(/^\s*\w+/, ''); // what follows the end word, such as `)`
    } else {
      out.push(kept + line);
      kept = '';
      line = lines[++i];
    }
  }
  return out.join('\n');
}

/** The commands of a command line, each as its words with quotes removed. */
export function shellCommands(line: string): string[][] {
  // A here-document is data, not commands.
  const text = withoutHereDocuments(line.replace(/\\\n/g, ' '));
  const commands: string[][] = [];
  let words: string[] = [];
  let word: string | null = null;
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "'") {
      const end = text.indexOf("'", i + 1);
      word = (word ?? '') + text.slice(i + 1, end === -1 ? text.length : end);
      i = end === -1 ? text.length : end;
    } else if (c === '"') {
      word ??= '';
      for (i++; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === '\\' && '"\\$`'.includes(text[i + 1] ?? '')) i++;
        word += text[i];
      }
    } else if (c === '\\') {
      word = (word ?? '') + (text[++i] ?? '');
    } else if (c === '>' || c === '<') {
      // A redirection: drop it with its target.
      if (word !== null && /^\d+$/.test(word)) word = null;
      endWord();
      while (i + 1 < text.length && '<>&'.includes(text[i + 1])) i++;
      while (text[i + 1] === ' ') i++;
      while (i + 1 < text.length && !' \t\n;|&()<>'.includes(text[i + 1])) i++;
    } else if (c === '#' && word === null) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i++;
    } else if (';|&()\n'.includes(c)) {
      endCommand();
      if (c === '(' || c === ')') commands.push([c]); // a subshell keeps its `cd` to itself
    } else if (c === ' ' || c === '\t') {
      endWord();
    } else {
      word = (word ?? '') + c;
    }
  }
  endCommand();
  return commands;
}

/** Words that may stand before the program of a command. */
const PREFIX = /^(?:[A-Za-z_]\w*=.*|sudo|command|time|exec|nohup|env|if|elif|while|until|then|do|else|!|\{)$/;

export interface Staging {
  /** Folder the git command runs in, relative parts still to be resolved in order. */
  dirs: string[];
  /** Pathspecs; empty means the whole repository. */
  paths: string[];
  untracked: boolean;
  /** `add -f`: ignored files are staged too. */
  force: boolean;
}

/** Short options of `git commit` that take a value. */
const COMMIT_VALUE = 'mFCct';

/** What each `git add` / `git commit` in `line` would stage. */
export function stagings(line: string): Staging[] {
  const out: Staging[] = [];
  let cds: string[] = [];
  const outer: string[][] = [];
  for (const words of shellCommands(line)) {
    if (words[0] === '(') outer.push([...cds]);
    if (words[0] === ')') cds = outer.pop() ?? [];
    let i = 0;
    while (i < words.length && PREFIX.test(words[i])) i++;
    if (words[i] === 'cd') {
      if (words[i + 1] === '-') cds.pop();
      else if (words[i + 1]) cds.push(words[i + 1]);
      continue;
    }
    if (words[i]?.split('/').pop() !== 'git') continue;
    const dirs = [...cds];
    for (i++; i < words.length && words[i].startsWith('-'); i++) {
      if (words[i] === '-C') dirs.push(words[++i] ?? '.');
      else if (words[i] === '-c') i++;
    }
    const sub = words[i] === 'stage' ? 'add' : words[i];
    if (sub !== 'add' && sub !== 'commit') continue;
    const paths: string[] = [];
    let all = false;
    let update = false;
    let force = false;
    let literal = false;
    for (i++; i < words.length; i++) {
      const w = words[i];
      if (literal || !w.startsWith('-')) paths.push(w);
      else if (w === '--') literal = true;
      else if (w.startsWith('--')) {
        if (w === '--all') all = true;
        else if (w === '--update') update = true;
        else if (w === '--force') force = true;
        else if (sub === 'commit' && /^--(message|file|reuse-message|reedit-message|template|author|date)$/.test(w)) i++;
      } else {
        for (let k = 1; k < w.length; k++) {
          if (sub === 'commit' && COMMIT_VALUE.includes(w[k])) {
            if (k === w.length - 1) i++;
            break;
          }
          if (w[k] === 'A' && sub === 'add') all = true;
          else if (w[k] === 'a' && sub === 'commit') all = true;
          else if (w[k] === 'u' && sub === 'add') update = true;
          else if (w[k] === 'f' && sub === 'add') force = true;
        }
      }
    }
    if (sub === 'add') {
      if (paths.length > 0 || all || update) out.push({ dirs, paths, untracked: !update, force });
    } else if (all || paths.length > 0) {
      out.push({ dirs, paths: all ? [] : paths, untracked: false, force: false });
    }
  }
  return out;
}
