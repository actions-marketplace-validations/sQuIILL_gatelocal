#!/usr/bin/env -S npx tsx
/**
 * GateLocal CLI.
 *
 *   gatelocal check [--repo DIR] [--config FILE] [--commit SHA | --base REF] [--report-only]
 *                   [--format text|json|github|sarif] [--baseline FILE]
 *       Checks staged changes (default), one commit, or what HEAD adds on top of REF.
 *       Exit 1 on findings of enforce rules unless --report-only.
 *       Staged checks are logged to <git-common-dir>/gatelocal/log.jsonl.
 *   gatelocal test [--config FILE]
 *   gatelocal coverage [--repo DIR] [--config FILE] [--base REF] [--strict]
 *   gatelocal baseline [--repo DIR] [--config FILE] [--commit REF] [--out FILE]
 *   gatelocal weaken --base REF [--repo DIR] [--config FILE]
 *   gatelocal hook [--config FILE] [--mode shadow|rules] [--agent claude|codex|cursor]
 *       Reads a coding agent's "before tool" event on stdin and checks the tool call. NAME is
 *       claude (default), codex or cursor.
 *       With --shell-writes, also registered after shell calls, it reports what a command wrote.
 *   gatelocal setup [--repo DIR] [--agent LIST] [--mode shadow|rules]
 *       Adds the hook entries to each agent's config file in the repository.
 *   gatelocal mark <id> hit|false [--repo DIR]
 *   gatelocal stats [--repo DIR]
 *   gatelocal report [DIR...] [--since DATE]
 *       Totals for several repositories and every unmarked finding, with its mark command.
 *   gatelocal backtest --since DATE [--repo DIR] [--config FILE] [--out FILE]
 *
 * Exit 2 on a usage, config or git error. Nothing leaves the machine.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { backtest, backtestSummary, backtestTsv } from './backtest.js';
import { applyBaseline, buildBaseline, formatBaseline, loadBaseline } from './baseline.js';
import { loadConfig, type Config } from './config.js';
import { coverage, diskEnv, formatCoverage, hasUncovered, parseBaseConfig } from './coverage.js';
import { commitChanges, isIgnored, listFiles, rangeChanges, repoRoot, repositoryProblem, showFile, stagedChanges, mergeBase } from './diff.js';
import { logPath, readLog, recordMark, recordRun, ruleStats, summarize, weeklyStats, type Verdict } from './log.js';
import { falseShare, nextStep } from './readiness.js';
import { formatGithub, formatReport, formatSarif, formatSummaries } from './report.js';
import { runRules } from './rules/index.js';
import { ruleVersion } from './rules/types.js';
import { loadCheckedConfig, runRuleTests } from './ruletests.js';
import { AGENTS, hookOutput, parseHookInput, type Agent } from './agents.js';
import { runHook, writesOnly, type HookInput, type HookMode, agentRoot, callRoots, mergeResults, type HookResult } from './hook.js';
import { setupHooks } from './setup.js';
import { formatWeakenings, weakenings } from './weaken.js';

const USAGE = `Usage:
  gatelocal check [--repo DIR] [--config FILE] [--commit SHA | --base REF] [--report-only]
                  [--format text|json|github|sarif] [--baseline FILE]
  gatelocal test [--config FILE]
  gatelocal coverage [--repo DIR] [--config FILE] [--base REF] [--strict]
  gatelocal baseline [--repo DIR] [--config FILE] [--commit REF] [--out FILE]
  gatelocal weaken --base REF [--repo DIR] [--config FILE]
  gatelocal hook [--config FILE] [--mode shadow|rules] [--agent claude|codex|cursor] [--shell-writes]
  gatelocal setup [--repo DIR] [--agent claude,codex,cursor] [--mode shadow|rules]
  gatelocal mark <id> hit|false [--repo DIR]
  gatelocal stats [--repo DIR]
  gatelocal report [DIR...] [--since DATE]
  gatelocal backtest --since DATE [--repo DIR] [--config FILE] [--out FILE]`;

/** The options each command takes besides `--repo`. */
const OPTIONS: Record<string, string[]> = {
  check: ['config', 'commit', 'base', 'report-only', 'json', 'format', 'baseline'],
  test: ['config'],
  coverage: ['config', 'base', 'strict'],
  baseline: ['config', 'commit', 'out'],
  weaken: ['config', 'base'],
  hook: ['config', 'mode', 'agent', 'shell-writes'],
  setup: ['agent', 'mode'],
  mark: [],
  stats: ['config'],
  report: ['since'],
  backtest: ['config', 'since', 'out'],
};

function main(argv: string[]): number {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      repo: { type: 'string', default: '.' },
      config: { type: 'string' },
      commit: { type: 'string' },
      base: { type: 'string' },
      'report-only': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      format: { type: 'string' },
      baseline: { type: 'string' },
      strict: { type: 'boolean', default: false },
      mode: { type: 'string' },
      agent: { type: 'string', default: 'claude' },
      'shell-writes': { type: 'boolean', default: false },
      since: { type: 'string' },
      out: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const [command, ...rest] = positionals;
  if (values.help || !command) {
    console.log(USAGE);
    return values.help ? 0 : 2;
  }
  // An option or argument a command does not take is refused: ignored, it would check something else.
  const allowed = OPTIONS[command];
  if (allowed) {
    const extra = argv.slice(0, argv.indexOf('--') === -1 ? argv.length : argv.indexOf('--')).filter((a) => a.startsWith('--')).map((a) => a.slice(2).split('=')[0]).find((name) => name !== 'repo' && !allowed.includes(name));
    if (extra !== undefined) return usage(`${command}: --${extra} is not an option of this command`);
    // lint-staged appends file names to `check`, which checks every staged change anyway.
    if (rest.length > 0 && command === 'check' && rest.every((a) => existsSync(a))) console.error('gatelocal: check takes no file names; it checks every staged change');
    else if (rest.length > 0 && command !== 'mark' && command !== 'report') return usage(`${command}: unexpected argument "${rest[0]}"`);
    for (const [name, value] of Object.entries(values)) if (value === '') return usage(`${command}: --${name} is empty`);
  }
  const repo = resolve(values.repo as string);
  const near = resolve(repo, 'gatelocal.yml');
    const configPath = resolve(values.config ?? (existsSync(near) ? near : resolve(topFolder(repo), 'gatelocal.yml')));

  const problem = ['check', 'coverage', 'weaken', 'baseline', 'backtest', 'setup', 'mark', 'stats'].includes(command) ? repositoryProblem(repo) : null;
  if (problem !== null) {
    console.error(`${command}: ${problem}`);
    return 2;
  }

  switch (command) {
    case 'check': {
      if (values.commit !== undefined && values.base !== undefined) return usage('check: use --commit or --base, not both');
      if (values.json && values.format && values.format !== 'json') return usage('check: --json and --format disagree');
      const format = values.json ? 'json' : (values.format ?? 'text');
      if (!['text', 'json', 'github', 'sarif'].includes(format)) return usage(`check: unknown --format "${format}"`);
      const config = loadCheckedConfig(configPath);
      const changes = values.commit
        ? commitChanges(repo, values.commit)
        : values.base
          ? rangeChanges(repo, values.base)
          : stagedChanges(repo);
      const all = runRules(config, changes);
      const { kept: findings, known } = values.baseline
        ? applyBaseline(all, loadBaseline(resolve(values.baseline)))
        : { kept: all, known: [] };
      const logged = changes.ref === 'staged';
      const ids = logged ? recordRun(logPath(repo), changes.ref, findings).map((f) => f.id) : undefined;
      if (format === 'json') console.log(JSON.stringify({ ref: changes.ref, findings, ids: ids ?? null, known: known.length }, null, 2));
      else if (format === 'github') console.log(formatGithub(findings));
      else if (format === 'sarif') console.log(formatSarif(findings));
      else console.log(formatReport(changes.ref, findings, ids, known.length));
      const blocking = findings.some((f) => f.level === 'enforce');
      if (blocking && values['report-only'] && format === 'text') console.log('\n(report-only: commit not blocked)');
      return blocking && !values['report-only'] ? 1 : 0;
    }
    case 'test': {
      const config = loadConfig(configPath);
      let failed = 0;
      for (const rule of config.rules) {
        const result = runRuleTests(rule);
        failed += result.failures.length;
        if (result.cases === 0) console.log(`no tests  ${rule.id}`);
        else if (result.failures.length === 0) console.log(`ok        ${rule.id}  (${result.cases} case(s))`);
        else for (const f of result.failures) console.log(`FAIL      ${f}`);
      }
      return failed > 0 ? 1 : 0;
    }
    case 'coverage': {
      const config = loadCheckedConfig(configPath);
      const root = repoRoot(repo);
      let base: { config: Config; readDoc: (doc: string) => string | null } | undefined;
      if (values.base) {
        const ref = mergeBase(root, values.base);
        const rel = trackedPath(root, configPath);
        // A rule file kept outside the repository has no history there: compare documents only.
        const baseConfig = rel === null ? config : parseBaseConfig(showFile(root, ref, rel), `${ref}:${rel}`);
        if (baseConfig) base = { config: baseConfig, readDoc: (doc) => showFile(root, ref, doc) };
      }
      const result = coverage(config, diskEnv(root, (path) => isIgnored(root, path), listFiles(root)), base);
      console.log(formatCoverage(result));
      const strictFail = values.strict && (hasUncovered(result) || result.stale.length > 0);
      return result.problems.length > 0 || result.drift.length > 0 || strictFail ? 1 : 0;
    }
    case 'baseline': {
      const config = loadCheckedConfig(configPath);
      const baseline = buildBaseline(repo, config, values.commit ?? 'HEAD');
      const out = resolve(values.out ?? resolve(topFolder(repo), 'gatelocal.baseline.json'));
      writeFileSync(out, formatBaseline(baseline));
      console.log(`Recorded ${baseline.entries.length} existing line-level finding(s) at ${baseline.ref.slice(0, 12)} in ${out}`);
      return 0;
    }
    case 'hook': {
      const mode = (values.mode ?? 'shadow') as HookMode;
      if (mode !== 'shadow' && mode !== 'rules') return usage(`hook: --mode must be shadow or rules, not "${mode}"`);
      const agent = values.agent as Agent;
      if (!AGENTS.includes(agent)) return usage(`hook: --agent must be one of ${AGENTS.join(', ')}, not "${agent}"`);
      const input = parseHookInput(readFileSync(0, 'utf8'), agent);
      const after = input.hook_event_name?.startsWith('PostToolUse') ? (input.hook_event_name as 'PostToolUse') : undefined;
      try {
        return runHookCommand(input, mode, agent, values.config ? configPath : null, values['shell-writes']);
      } catch (error) {
        if (after === undefined) throw error;
        // The call already ran, so exit 2 would protect nothing: say that it went unchecked.
        const warn = `GateLocal could not check what the command wrote: ${error instanceof Error ? error.message : String(error)}`;
        console.error(warn);
        const output = hookOutput({ findings: [], deny: null, warn, after }, agent);
        if (output) console.log(JSON.stringify(output));
        return 0;
      }
    }
    case 'setup': {
      const mode = values.mode as HookMode | undefined;
      if (mode !== undefined && mode !== 'shadow' && mode !== 'rules') return usage(`setup: --mode must be shadow or rules, not "${mode}"`);
      const agents = values.agent.split(',').map((a) => a.trim()) as Agent[];
      const unknown = agents.find((a) => !AGENTS.includes(a));
      if (unknown !== undefined) return usage(`setup: --agent takes ${AGENTS.join(', ')} (comma separated), not "${unknown}"`);
      const root = repoRoot(repo);
      if (!existsSync(resolve(root, 'node_modules', '.bin', 'gatelocal'))) {
        console.error('setup: the hooks run the copy in node_modules; run `npm install --save-dev gatelocal` here first');
        return 2;
      }
      for (const line of setupHooks(root, agents, mode)) console.log(line);
      if (agents.includes('codex')) console.log('Codex: trust the project and approve the hook with /hooks, or Codex skips it.');
      if (agents.includes('claude') && agents.includes('cursor')) console.log('Cursor also runs the Claude Code hook, so it checks each call twice; a problem is still counted once.');
      if (!existsSync(resolve(root, 'gatelocal.yml'))) console.log('There is no gatelocal.yml yet: until there is, hooks in rules mode block the calls they check.');
      return 0;
    }
    case 'weaken': {
      if (!values.base) return usage('weaken needs --base REF (the commit to compare the rule file with)');
      const head = loadCheckedConfig(configPath);
      const root = repoRoot(repo);
      const rel = trackedPath(root, configPath);
      if (rel === null) {
        console.error(`weaken: ${configPath} is outside the repository, so it has no version at ${values.base}`);
        return 2;
      }
      // What changed since the branch was cut, not what the base gained meanwhile.
      const base = parseBaseConfig(showFile(root, mergeBase(root, values.base), rel), `${values.base}:${rel}`);
      if (!base) {
        console.log(`GateLocal: no ${rel} at ${values.base}; nothing to compare.`);
        return 0;
      }
      const list = weakenings(base, head);
      console.log(formatWeakenings(list, values.base));
      return list.some((w) => !w.declared) ? 1 : 0;
    }
    case 'mark': {
      const [id, verdict] = rest;
      if (!id || (verdict !== 'hit' && verdict !== 'false')) {
        console.error(USAGE);
        return 2;
      }
      const finding = recordMark(logPath(repo), id, verdict as Verdict);
      console.log(`Marked ${id} as ${verdict}: ${finding.path}${finding.line ? `:${finding.line}` : ''} [${finding.rule}]`);
      return 0;
    }
    case 'stats': {
      // Without a rule file there are no levels to advise on; a broken one is still an error.
      const config = existsSync(configPath) ? loadCheckedConfig(configPath) : null;
      const path = logPath(repo);
      const events = readLog(path);
      const weeks = weeklyStats(events);
      if (weeks.length === 0) {
        console.log(`No runs logged yet in ${path}.`);
        return 0;
      }
      console.log('week\truns\tfindings\thit\tfalse\tunmarked');
      for (const w of weeks) console.log([w.week, w.runs, w.findings, w.hit, w.false, w.unmarked].join('\t'));
      const rules = ruleStats(events, config ? new Map(config.rules.map((r) => [r.id, ruleVersion(r)])) : undefined);
      if (rules.length > 0) {
        const levels = config ? new Map(config.rules.map((r) => [r.id, r.level])) : null;
        console.log(`\nrule\tlevel\tfindings\thit\tfalse\tunmarked\tfalse %\tolder${levels ? '\tnext' : ''}`);
        for (const r of rules) {
          const level = levels?.get(r.rule) ?? null;
          const share = falseShare(r);
          const row = [r.rule, level ?? '-', r.findings, r.hit, r.false, r.unmarked, share === null ? '-' : Math.round(share * 100), r.older];
          if (levels) row.push(nextStep(r, level));
          console.log(row.join('\t'));
        }
      }
      return 0;
    }
    case 'report': {
      let since: Date | undefined;
      if (values.since !== undefined) {
        since = new Date(values.since);
        if (Number.isNaN(since.getTime())) {
          console.error(`report: --since "${values.since}" is not a date (use e.g. 2026-11-23)`);
          return 2;
        }
      }
      const repos = (rest.length > 0 ? rest : ['.']).map((dir) => topFolder(resolve(dir)));
      const other = repos.map(repositoryProblem).find((p) => p !== null);
      if (other !== undefined) {
        console.error(`report: ${other}`);
        return 2;
      }
      const rows = repos.map((dir) => ({ repo: dir, summary: summarize(readLog(logPath(dir)), since) }));
      console.log(formatSummaries(rows));
      return 0;
    }
    case 'backtest': {
      if (!values.since) {
        console.error('backtest needs --since (a date git understands, e.g. 2026-08-28)');
        return 2;
      }
      const since = gitDate(values.since);
      if (since === null) {
        console.error(`backtest: --since "${values.since}" is not a date (use YYYY-MM-DD, or e.g. "2 weeks ago")`);
        return 2;
      }
      const config = loadCheckedConfig(configPath);
      const result = backtest(repo, config, since);
      const out = resolve(values.out ?? 'backtest.tsv');
      writeFileSync(out, backtestTsv(result));
      console.log(backtestSummary(result));
      console.log(`Details: ${out}`);
      return 0;
    }
    default:
      console.error(`Unknown command "${command}"\n${USAGE}`);
      return 2;
  }
}

/** The root of the repository `dir` is in, or `dir` itself outside git (`test` needs no repository). */
function topFolder(dir: string): string {
  try {
    return repoRoot(dir);
  } catch {
    return dir;
  }
}

/** Checks one hooked call with the rule file of each repository it changes. */
function runHookCommand(input: HookInput, mode: HookMode, agent: Agent, explicit: string | null, shellWrites: boolean): number {
  if (input.hook_event_name === 'CursorAfter') return allow(agent);
  const after = input.hook_event_name?.startsWith('PostToolUse') ?? false;
  const results: HookResult[] = [];
  const failures: Error[] = [];
  for (const root of callRoots(input)) {
    // The rule file defaults to gatelocal.yml at the root of the repository. Another repository
    // than the agent's without one has no rules; the agent's own must have it.
    const hookConfig = explicit ?? resolve(root, 'gatelocal.yml');
    if (explicit === null && !existsSync(hookConfig)) {
      // After a call, a missing rule file means the command itself removed it or left the project.
      if (after || root !== agentRoot(input)) continue;
      // Shadow mode blocks nothing, also not on a branch that has no rule file yet.
      if (mode === 'shadow') {
        console.error(`gatelocal: no rule file at ${hookConfig}; nothing checked`);
        continue;
      }
    }
    try {
      results.push(runHook(loadCheckedConfig(hookConfig), input, mode, new Date(), shellWrites, root));
    } catch (error) {
      // Refusing this too would leave the agent no way to repair the rule file.
      if (writesOnly(input, hookConfig)) console.error(`gatelocal: ${(error as Error).message} (letting the edit of the rule file through)`);
      else failures.push(error as Error);
    }
  }
  const merged = mergeResults(results);
  if (failures.length > 0) {
    // Before a call this refuses it. After one, what was found elsewhere must still reach the agent.
    const said = merged.deny ?? merged.warn;
    if (!after || said === null) throw failures[0];
    const text = `${said}\nGateLocal could not check everything: ${failures[0].message}`;
    if (merged.deny !== null) merged.deny = text;
    else merged.warn = text;
  }
  const output = hookOutput(merged, agent);
  if (output) console.log(JSON.stringify(output));
  return 0;
}

/**
 * git fills an unreadable date with the current moment and a bare date with the current time of
 * day, both of which drop commits without a word: accept what it reads right, from midnight.
 */
function gitDate(since: string): string | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(since)) {
    const day = new Date(`${since}T00:00:00Z`);
    return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(since) ? `${since} 00:00:00` : null;
  }
  return /^(\d{4}-\d{2}-\d{2}[ T][\d:+Z.-]+|yesterday|\d+[ .](second|minute|hour|day|week|month|year)s?[ .]ago)$/.test(since) ? since : null;
}

/** Lets a hooked call run without checking it. */
function allow(agent: Agent): number {
  const output = hookOutput({ findings: [], deny: null, warn: null }, agent);
  if (output) console.log(JSON.stringify(output));
  return 0;
}

function usage(problem: string): number {
  console.error(`${problem}\n${USAGE}`);
  return 2;
}

/** The rule file's path inside the repository, or null when it lives outside it. */
function trackedPath(root: string, file: string): string | null {
  const rel = relative(root, file);
  return rel === '..' || /^\.\.[\\/]/.test(rel) || isAbsolute(rel) ? null : rel.split('\\').join('/');
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  console.error(`gatelocal: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 2;
}
