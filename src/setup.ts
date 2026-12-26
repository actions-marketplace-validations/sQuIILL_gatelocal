/**
 * `setup`: writes the hook entries into each agent's config file in the repository. Entries
 * already there are left alone, everything else in the file is kept, and a file it cannot read
 * is an error rather than something to overwrite.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Agent } from './agents.js';
import { ConfigError } from './config.js';
import type { HookMode } from './hook.js';

/** Found from any folder of the repository, since an agent's shell may have moved into one. */
const BIN = '"$(git rev-parse --show-toplevel)"/node_modules/.bin/gatelocal';
/** Claude Code names the project, so the hook also runs after the shell left the repository. */
const CLAUDE_BIN = '"${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel)}"/node_modules/.bin/gatelocal';

type Json = Record<string, unknown>;

interface Plan {
  file: string;
  /** Top-level keys the file needs. */
  base: Json;
  events: Record<string, Json>;
}

function plan(agent: Agent, mode: HookMode): Plan {
  if (agent === 'cursor') {
    const command = `./node_modules/.bin/gatelocal hook --agent cursor --mode ${mode}`;
    return { file: '.cursor/hooks.json', base: { version: 1 }, events: { preToolUse: { command, matcher: 'Shell|Write', failClosed: true, timeout: 30 } } };
  }
  const command = `${agent === 'claude' ? CLAUDE_BIN : BIN} hook${agent === 'codex' ? ' --agent codex' : ''} --mode ${mode} --shell-writes`;
  const entry = (matcher: string, extra: Json = {}) => ({ matcher, hooks: [{ type: 'command', command, timeout: 30, ...extra }] });
  if (agent === 'codex') {
    return { file: '.codex/hooks.json', base: {}, events: { PreToolUse: entry('Bash|apply_patch'), PostToolUse: entry('Bash') } };
  }
  return {
    file: '.claude/settings.json',
    base: {},
    events: {
      PreToolUse: entry('Write|Edit|MultiEdit|Bash', { onFailure: 'block' }),
      PostToolUse: entry('Bash'),
      PostToolUseFailure: entry('Bash'),
    },
  };
}

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

function readObject(path: string): Json {
  if (!existsSync(path)) return {};
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new ConfigError(`setup: ${path} is not valid JSON, so it was left alone: ${(error as Error).message}`);
  }
  if (!isObject(value)) throw new ConfigError(`setup: ${path} must hold a JSON object; it was left alone`);
  return value;
}

const GATELOCAL_HOOK = /gatelocal(\.mjs)?["']? hook\b/;

/** Whether a command runs the hook, rather than only printing its name. */
const runsHook = (command: string) => GATELOCAL_HOOK.test(command) && !/^\s*(echo|printf)\b/.test(command);

/** Every gatelocal hook command under `value`. */
function commands(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(commands);
  if (!isObject(value)) return [];
  if (typeof value.command === 'string' && runsHook(value.command)) return [value.command];
  return Object.values(value).flatMap(commands);
}

/** The mode the first gatelocal hook already there runs in, if any names one. */
function modeOf(hooks: unknown): HookMode | undefined {
  const found = commands(hooks).map((c) => /--mode[ =](shadow|rules)/.exec(c)?.[1]).find(Boolean);
  return found as HookMode | undefined;
}

/** `flag` added to the gatelocal command, before any command chained after it. */
function addFlag(command: string, flag: string): string {
  const at = GATELOCAL_HOOK.exec(command)!;
  const rest = command.slice(at.index + at[0].length);
  // `2>&1` is a redirection, not the end of the command.
  const bare = rest.replace(/"[^"]*"|'[^']*'/g, (quoted) => '_'.repeat(quoted.length));
  const chained = /\s*(?:;|&&|\||&\s*$)/.exec(bare);
  const end = chained ? at.index + at[0].length + chained.index : command.length;
  return `${command.slice(0, end)} ${flag}${command.slice(end)}`;
}

/**
 * Brings gatelocal entries already there up to date: the mode when one was asked for,
 * `--shell-writes` and a path that works from any folder where the agent supports them, and the
 * matcher and failure setting of an entry that holds nothing else. Other flags stay.
 */
function upgrade(value: unknown, mode: HookMode | undefined, planned: Json, agent: Agent, only = true): boolean {
  if (Array.isArray(value)) {
    // Two gatelocal entries split the tools between them: widening their matchers would run both.
    const alone = value.filter((v) => commands(v).length > 0).length === 1;
    return value.map((v) => upgrade(v, mode, planned, agent, only && alone)).includes(true);
  }
  if (!isObject(value)) return false;
  const before = JSON.stringify(value);
  const own = (v: unknown) => isObject(v) && typeof v.command === 'string' && runsHook(v.command);
  const inner = Array.isArray(value.hooks) ? value.hooks : null;
  if (own(value)) {
    let next = value.command as string;
    if (mode !== undefined) {
      next = /--mode[ =]\w+/.test(next) ? next.replace(/--mode[ =]\w+/, `--mode ${mode}`) : addFlag(next, `--mode ${mode}`);
    }
    if (agent !== 'cursor') {
      next = next.replace(/^(\.\/)?node_modules\/\.bin\/gatelocal\b/, () => (agent === 'claude' ? CLAUDE_BIN : BIN));
      if (agent === 'claude' && next.startsWith(BIN)) next = CLAUDE_BIN + next.slice(BIN.length);
      if (!next.includes('--shell-writes')) next = addFlag(next, '--shell-writes');
    }
    value.command = next;
  } else if (inner !== null && inner.length > 0 && inner.every(own)) {
    if (only) value.matcher = planned.matcher;
    const [first] = planned.hooks as Json[];
    for (const hook of inner as Json[]) {
      if (first.onFailure !== undefined) hook.onFailure ??= first.onFailure;
      upgrade(hook, mode, planned, agent, only);
    }
  } else {
    for (const v of Object.values(value)) upgrade(v, mode, planned, agent, only);
  }
  return JSON.stringify(value) !== before;
}

/** Returns one line per file saying what happened. Nothing is written unless every file can be. */
export function setupHooks(root: string, agents: readonly Agent[], mode?: HookMode): string[] {
  const writes = agents.map((agent) => {
    const path = join(root, plan(agent, 'shadow').file);
    const content = readObject(path);
    // New entries run in the mode the ones already there do, unless a mode was asked for.
    const { file, base, events } = plan(agent, mode ?? modeOf(content.hooks) ?? 'shadow');
    const hooks = content.hooks ?? {};
    if (!isObject(hooks)) throw new ConfigError(`setup: "hooks" in ${path} must be an object; it was left alone`);
    const added: string[] = [];
    const updated: string[] = [];
    for (const [event, entry] of Object.entries(events)) {
      const list = hooks[event] ?? [];
      if (!Array.isArray(list)) throw new ConfigError(`setup: "hooks.${event}" in ${path} must be a list; it was left alone`);
      if (commands(list).length > 0) {
        if (upgrade(list, mode, entry, agent)) updated.push(event);
        continue;
      }
      hooks[event] = [...list, entry];
      added.push(event);
    }
    return { file, path, added, updated, content: { ...base, ...content, hooks } };
  });
  return writes.map(({ file, path, added, updated, content }) => {
    if (added.length === 0 && updated.length === 0) return `${file}: a gatelocal hook is already there, left unchanged`;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(content, null, 2)}\n`);
    const what = [added.length > 0 ? `added ${added.join(', ')}` : '', updated.length > 0 ? `updated ${updated.join(', ')}` : ''];
    return `${file}: ${what.filter(Boolean).join('; ')}`;
  });
}
