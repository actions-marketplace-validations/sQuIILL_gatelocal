import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.js';
import { coverage, diskEnv, formatCoverage, splitBlocks, splitSentences, staleReferences, type CoverageEnv } from '../src/coverage.js';

const DOC = `# Project

Intro paragraph without rules.

- One module = one job. Modules never import
  each other.
- Keep functions small; you must not
  hide errors.
- Prefer short names.

\`\`\`sh
never-run-this
\`\`\`

| Rule | Never in a table |

Always run the tests.
`;

const config = (sources: string[], prose = '') =>
  parseConfig(
    `version: 1\n${prose}rules:\n${sources
      .map((s, i) => `  - {id: r${i}, kind: forbid-staged-path, message: m, source: '${s}', files: [x]}`)
      .join('\n')}`
  );

function env(docs: Record<string, string>, extra: Partial<CoverageEnv> = {}): CoverageEnv {
  return { readDoc: (doc) => docs[doc] ?? null, exists: () => true, isIgnored: () => false, files: Object.keys(docs), scripts: null, ...extra };
}

describe('splitting', () => {
  it('splits paragraphs and list items and skips headings, tables and fenced code', () => {
    expect(splitBlocks(DOC).map((b) => [b.from, b.to])).toEqual([
      [3, 3],
      [5, 6],
      [7, 8],
      [9, 9],
      [17, 17],
    ]);
    expect(splitBlocks(DOC)[1].text).toBe('- One module = one job. Modules never import each other.');
  });

  it('splits blocks into sentences with the lines each spans', () => {
    const text = '- Every route uses `auth: true`.\n  Keep routes thin. Run `lint.ts` → `build.ts` first.\n';
    expect(splitSentences(text)).toEqual([
      { from: 1, to: 1, text: '- Every route uses `auth: true`.' },
      { from: 2, to: 2, text: 'Keep routes thin.' },
      { from: 2, to: 2, text: 'Run `lint.ts` → `build.ts` first.' },
    ]);
    expect(splitSentences('- One module = one job. Modules never import\n  each other.\n').map((s) => [s.from, s.to])).toEqual([
      [1, 1],
      [1, 2],
    ]);
  });
});

describe('coverage', () => {
  it('sorts instruction sentences into cited, prose and not decided', () => {
    const result = coverage(config(['CLAUDE.md:5'], "prose: ['CLAUDE.md:17']\n"), env({ 'CLAUDE.md': DOC }));
    expect(result.problems).toEqual([]);
    expect(result.docs[0].instructions.map((s) => [s.from, s.status, s.rules])).toEqual([
      [5, 'cited', ['r0']],
      [7, 'uncovered', []],
      [17, 'prose', []],
    ]);
    expect(formatCoverage(result)).toContain('CLAUDE.md: 3 instruction(s), 1 cited by a rule, 1 marked prose, 1 not decided');
    expect(formatCoverage(result)).toContain('  CLAUDE.md:7-8  - Keep functions small; you must not hide errors.');
  });

  it('does not let one cited sentence cover the rest of its paragraph', () => {
    const doc = '- Every API handler uses `validate()`.\n  Keep handlers small: every input checked.\n- `src/server.ts` is the only entry point.\n';
    const result = coverage(config(['CLAUDE.md:1']), env({ 'CLAUDE.md': doc }));
    expect(result.docs[0].instructions.map((s) => [s.from, s.status])).toEqual([
      [1, 'cited'],
      [2, 'uncovered'],
      [3, 'uncovered'],
    ]);
  });

  it('reports citations that point at nothing', () => {
    const result = coverage(config(['CLAUDE.md:400', 'CLAUDE.md:2', 'AGENTS.md:1', 'see CLAUDE.md']), env({ 'CLAUDE.md': DOC }));
    expect(result.problems).toEqual([
      expect.stringMatching(/^rule r3: .*"see CLAUDE.md" is not a citation/),
      'AGENTS.md: cited by r2 but not found',
      'rule r0: CLAUDE.md:400 is past the end of CLAUDE.md (17 lines)',
      'rule r1: CLAUDE.md:2 is blank',
    ]);
  });

  it('notes a citation of sentences that state no instruction word', () => {
    const result = coverage(config(['CLAUDE.md:9']), env({ 'CLAUDE.md': DOC }));
    expect(result.notes).toEqual([expect.stringContaining('rule r0: CLAUDE.md:9 states no instruction word')]);
  });

  it('finds instructions in a Polish document', () => {
    const doc = [
      '# Silnik',
      '',
      '- `engine/` to zamrożony silnik. Nie dopisujemy do niego funkcji.',
      '- Każda zmiana w grze idzie do `engine2/`.',
      '- Engine2 nie importuje niczego z `engine/`.',
      '- Wywołanie modelu: zawsze `engine2/llm.mjs`. Źródła są w `docs/`.',
      '- Nieważne szczegóły opisuje README.',
      '',
    ].join('\n');
    const result = coverage(config(['AGENTS.md:3']), env({ 'AGENTS.md': doc }));
    expect(result.docs[0].instructions.map((s) => [s.from, s.status, s.text])).toEqual([
      [3, 'cited', 'Nie dopisujemy do niego funkcji.'],
      [4, 'uncovered', '- Każda zmiana w grze idzie do `engine2/`.'],
      [6, 'uncovered', '- Wywołanie modelu: zawsze `engine2/llm.mjs`.'],
    ]);
    expect(result.notes).toEqual([]);
  });

  it('reports drift when the cited text differs from the base', () => {
    const before = DOC;
    const after = DOC.replace('Intro paragraph without rules.', 'Intro.\n\nA new line pushes everything down.');
    const result = coverage(config(['CLAUDE.md:6']), env({ 'CLAUDE.md': after }), {
      config: config(['CLAUDE.md:6']),
      readDoc: (doc) => (doc === 'CLAUDE.md' ? before : null),
    });
    expect(result.drift).toEqual([expect.stringContaining('rule r0: cited text changed')]);
    const unchanged = coverage(config(['CLAUDE.md:8']), env({ 'CLAUDE.md': after }), {
      config: config(['CLAUDE.md:6']),
      readDoc: (doc) => (doc === 'CLAUDE.md' ? before : null),
    });
    expect(unchanged.drift).toEqual([]);
  });
});

describe('stale references', () => {
  const doc = [
    'Routes live in `src/api/routes.ts` and `src/gone.ts:12`.',
    'Generated: `.venv/bin/python`. Patterns: `dist/*.js`, `<OUT_DIR>/assets/`, `scripts/gen_*.sh`.',
    'Links: `https://example.com/a/b`. Folder: `src/lib/`. Next to the doc: `notes/a.md`.',
    'Run `npm run docs:build`, `npm run gone:script` or `npm test`.',
    'Per lens: `npm run docs:lens:<lens>` or `npm run gone:<lens>`. Script: `scripts/seed`, not `scripts/gone`.',
    '```sh',
    'cat src/in-a-fence.ts `src/also-fenced.ts`',
    '```',
  ].join('\n');
  const present = new Set(['src/api/routes.ts', 'src/lib', 'docs/notes/a.md', 'scripts/seed.mjs']);

  it('lists missing paths and scripts, skipping patterns, URLs, ignored files and fences', () => {
    const e = env({}, {
      exists: (p) => present.has(p),
      isIgnored: (p) => p.startsWith('.venv/'),
      scripts: new Set(['docs:build', 'docs:lens:global', 'test']),
    });
    expect(staleReferences('docs/CLAUDE.md', doc, e)).toEqual([
      'docs/CLAUDE.md:1: `src/gone.ts` does not exist',
      'docs/CLAUDE.md:4: npm script "gone:script" is not in package.json',
      'docs/CLAUDE.md:5: `scripts/gone` does not exist',
      'docs/CLAUDE.md:5: no npm script starts with "gone:"',
    ]);
  });

  it('checks no scripts when the repository has no package.json', () => {
    const e = env({}, { exists: () => true, scripts: null });
    expect(staleReferences('CLAUDE.md', doc, e)).toEqual([]);
  });
});

describe('disk environment', () => {
  it('accepts a path that starts with the repository folder name', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'gatelocal-cov-'));
    try {
      const repo = join(tmp, 'app');
      mkdirSync(repo);
      writeFileSync(join(repo, 'AGENTS.md'), '');
      const e = diskEnv(repo, () => false, []);
      expect(e.exists('app/AGENTS.md')).toBe(true);
      expect(e.exists('app/GONE.md')).toBe(false);
      expect(e.exists('other/AGENTS.md')).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('rule files nothing cites', () => {
  const rules = config(['AGENTS.md:1']);
  const docs = {
    'AGENTS.md': 'Never a.\n',
    'CLAUDE.md': 'Never a.\n',
    '.cursor/rules/x.mdc': '---\ndescription: never counted\n---\n\nNever b.\n',
    '.github/copilot-instructions.md': 'Only c.\n',
    'sub/GEMINI.md': 'No instruction here.\n',
    'docs/notes.md': 'Never d.\n',
  };

  it('lists their instructions as not decided, skipping copies, frontmatter and other markdown', () => {
    const result = coverage(rules, env(docs));
    expect(result.docs.map((d) => [d.doc, d.instructions.map((s) => [s.from, s.status])])).toEqual([
      ['.cursor/rules/x.mdc', [[5, 'uncovered']]],
      ['.github/copilot-instructions.md', [[1, 'uncovered']]],
      ['AGENTS.md', [[1, 'cited']]],
    ]);
  });
});
