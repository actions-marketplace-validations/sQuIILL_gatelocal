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

export interface Word {
  text: string;
  /** Had an unquoted `*`, `?`, `[` or a leading `~`: the shell expands it before git sees it. */
  expands: boolean;
}

/**
 * `{a,b}` of an unquoted word, as the shell writes it out. A word that would grow past a few
 * hundred (pasted JSON, say) stays as it is: every further group multiplies the work.
 */
function braces(text: string): string[] {
  if (text.length > 4000 || !text.includes('{')) return [text];
  const done: string[] = [];
  const todo = [text];
  // Each step turns one word into at least two, so the number of words bounds the work.
  for (let word = todo.pop(); word !== undefined; word = todo.pop()) {
    let group: RegExpExecArray | undefined;
    for (const m of word.matchAll(/\{([^{}]*)\}/g)) {
      if (m[1].includes(',') && word[m.index - 1] !== '$') {
        group = m;
        break;
      }
    }
    if (!group) {
      done.push(word);
      continue;
    }
    const head = word.slice(0, group.index);
    const tail = word.slice(group.index + group[0].length);
    const parts = group[1].split(',');
    if (done.length + todo.length + parts.length > 200) return [text];
    for (let i = parts.length - 1; i >= 0; i--) todo.push(head + parts[i] + tail);
  }
  return done;
}

/** The commands of a command line, each as its words with quotes removed. */
export function shellWords(line: string): Word[][] {
  const text = withoutHereDocuments(line.replace(/\\\n/g, ' '));
  const commands: Word[][] = [];
  let words: Word[] = [];
  let word: string | null = null;
  let expands = false;
  let braced = true; // every `{`, `,` and `}` of the word so far is unquoted
  let target = false; // the next word names a redirection's file
  const literal = (chars: string) => {
    if (/[{},]/.test(chars)) braced = false;
    word = (word ?? '') + chars;
  };
  const endWord = () => {
    if (word !== null) {
      if (target) target = false;
      else for (const out of braced ? braces(word) : [word]) words.push({ text: out, expands });
    }
    word = null;
    expands = false;
    braced = true;
  };
  const endCommand = () => {
    endWord();
    target = false;
    if (words.length > 0) commands.push(words);
    words = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "'") {
      const end = text.indexOf("'", i + 1);
      literal(text.slice(i + 1, end === -1 ? text.length : end));
      i = end === -1 ? text.length : end;
    } else if (c === '"') {
      let quoted = '';
      for (i++; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === '\\' && '"\\$`'.includes(text[i + 1] ?? '')) i++;
        quoted += text[i];
      }
      literal(quoted);
    } else if (c === '\\') {
      literal(text[++i] ?? '');
    } else if (c === '>' || c === '<') {
      // A redirection: drop it with its target.
      if (word !== null && /^\d+$/.test(word)) word = null;
      endWord();
      while (i + 1 < text.length && '<>&'.includes(text[i + 1])) i++;
      target = true;
    } else if (c === '#' && word === null) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i++;
    } else if (c === '&' && text[i + 1] === '>') {
      continue; // `&>file` redirects, it does not end the command
    } else if (';|&()\n'.includes(c)) {
      endCommand();
      if (c === '(' || c === ')') commands.push([{ text: c, expands: false }]); // a subshell keeps its `cd` to itself
    } else if (c === ' ' || c === '\t') {
      endWord();
    } else {
      if ('*?['.includes(c) || (c === '~' && word === null)) expands = true;
      word = (word ?? '') + c;
    }
  }
  endCommand();
  return commands;
}

export function shellCommands(line: string): string[][] {
  return shellWords(line).map((words) => words.map((w) => w.text));
}

/** Words that may stand before the program of a command. */
const PREFIX = /^(?:[A-Za-z_]\w*=.*|sudo|command|time|exec|nohup|nice|env|if|elif|while|until|then|do|else|!|\{)$/;

/** Index of the program of a command, after assignments, `sudo`, `timeout 10` and the like. */
function programAt(words: string[]): number {
  let i = 0;
  for (;;) {
    while (i < words.length && PREFIX.test(words[i])) i++;
    if (words[i] !== 'timeout') return i;
    for (i++; i < words.length && words[i].startsWith('-'); i++) if (words[i] === '-s' || words[i] === '-k') i++;
    i++; // the duration
  }
}

export interface Staging {
  /** Folder the git command runs in, relative parts still to be resolved in order. */
  dirs: string[];
  /** Pathspecs; empty means the whole repository. */
  paths: string[];
  /** Paths and folders the shell expands (a glob or `~`) before git or `cd` sees them. */
  expands: Set<string>;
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
  const expandedDirs = new Set<string>();
  for (const parsed of shellWords(line)) {
    const words = parsed.map((w) => w.text);
    // Per command: the same text may be quoted in one place and not in another.
    const expands = new Set([...expandedDirs, ...parsed.filter((w) => w.expands).map((w) => w.text)]);
    if (words[0] === '(') outer.push([...cds]);
    if (words[0] === ')') cds = outer.pop() ?? [];
    let i = programAt(words);
    if (words[i] === 'cd') {
      while (words[i + 1] === '--' || words[i + 1] === '-L' || words[i + 1] === '-P') i++;
      if (words[i + 1] === '-') cds.pop();
      else if (words[i + 1]) cds.push(words[i + 1]);
      if (words[i + 1] && expands.has(words[i + 1])) expandedDirs.add(words[i + 1]);
      continue;
    }
    if (words[i]?.split('/').pop() !== 'git') continue;
    const dirs = [...cds];
    for (i++; i < words.length && words[i].startsWith('-'); i++) {
      if (words[i] === '-C') dirs.push(words[++i] ?? '.');
      else if (/^(-c|--git-dir|--work-tree|--namespace|--config-env)$/.test(words[i])) i++;
    }
    const sub = words[i] === 'stage' ? 'add' : words[i];
    if (sub !== 'add' && sub !== 'commit') continue;
    const paths: string[] = [];
    let all = false;
    let update = false;
    let force = false;
    let literal = false;
    let dry = false;
    for (i++; i < words.length; i++) {
      const w = words[i];
      if (literal || !w.startsWith('-')) paths.push(w);
      else if (w === '--') literal = true;
      else if (w.startsWith('--')) {
        if (w === '--all') all = true;
        else if (w === '--update') update = true;
        else if (w === '--force') force = true;
        else if (w === '--dry-run') dry = true;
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
          else if (w[k] === 'n' && sub === 'add') dry = true;
        }
      }
    }
    if (dry) continue; // nothing is staged
    if (sub === 'add') {
      if (paths.length > 0 || all || update) out.push({ dirs, paths, expands, untracked: !update, force });
    } else if (all || paths.length > 0) {
      out.push({ dirs, paths: all ? [] : paths, expands, untracked: false, force: false });
    }
  }
  return out;
}
