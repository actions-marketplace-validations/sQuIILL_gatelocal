/**
 * Where coding agents look for a repository's written rules, so `coverage` can report
 * instructions in a file that no rule cites yet instead of passing over it.
 */
import picomatch from 'picomatch';

const RULE_DOCS = [
  // Read by most agents
  '**/{AGENTS,Agents,agents,AGENT}.md',
  '**/{CLAUDE,Claude}.md',
  '**/{AGENTS,CLAUDE}.local.md',
  '**/AGENTS.override.md', // Codex, Perplexity
  '**/GEMINI.md',
  '.agents/rules/**/*.md',
  '.agent/rules/**/*.md',
  // One agent's own
  '.claude/rules/**/*.md',
  '.cursor/rules/**/*.{md,mdc}',
  '.cursorrules',
  '.github/copilot-instructions.md',
  '.github/instructions/**/*.instructions.md',
  '.windsurfrules',
  '.windsurf/{rules/**/*.md,global_rules.md}',
  '.devin/{rules/**/*.md,global_rules.md}',
  '.clinerules',
  '.clinerules/**/*.md',
  '.cline/rules/**/*.md',
  '**/QWEN.md',
  '.qwen/rules/**/*.md',
  '**/WARP.md',
  '.grok/rules/**/*.md',
  '.augment/rules/**/*.{md,mdc}',
  '.augment-guidelines',
  '.junie/{guidelines.md,playbook.md}',
  '.junie/{rules,guidelines}/**/*.md',
  '.kiro/steering/**/*.md',
  '.continue/rules/**/*.md',
  '.kilo/rules/**/*.md',
  '.kilocode/rules/**/*.md',
  '.roo/rules*/**/*.md',
  '.roorules',
  '**/.goosehints',
  '.rules', // Zed
  'CONVENTIONS.md', // Aider
];

const matches = picomatch(RULE_DOCS, { dot: true });

/** The rule documents among repo-relative paths. */
export function ruleDocs(paths: string[]): string[] {
  return paths.filter((path) => matches(path)).sort();
}
