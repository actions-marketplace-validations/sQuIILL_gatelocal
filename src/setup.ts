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
  const command = `${BIN} hook${agent === 'codex' ? ' --agent codex' : ''} --mode ${mode} --shell-writes`;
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

/**
 * Brings gatelocal commands already in `value` up to date: the mode when one was asked for, and
 * `--shell-writes` where the agent supports it. Everything else in the command stays.
 */
function upgrade(value: unknown, mode: HookMode | undefined, shellWrites: boolean): boolean {
  if (Array.isArray(value)) return value.map((v) => upgrade(v, mode, shellWrites)).includes(true);
  if (!isObject(value)) return false;
  let changed = Object.values(value).map((v) => upgrade(v, mode, shellWrites)).includes(true);
  const command = value.command;
  if (typeof command !== 'string' || !GATELOCAL_HOOK.test(command)) return changed;
  let next = command;
  if (mode !== undefined) {
    next = /--mode[ =]\w+/.test(next) ? next.replace(/--mode[ =]\w+/, `--mode ${mode}`) : `${next} --mode ${mode}`;
  }
  if (shellWrites && !next.includes('--shell-writes')) next = `${next} --shell-writes`;
  if (next !== command) {
    value.command = next;
    changed = true;
  }
  return changed;
}

/** Returns one line per file saying what happened. Nothing is written unless every file can be. */
export function setupHooks(root: string, agents: readonly Agent[], mode?: HookMode): string[] {
  const writes = agents.map((agent) => {
    const { file, base, events } = plan(agent, mode ?? 'shadow');
    const path = join(root, file);
    const content = readObject(path);
    const hooks = content.hooks ?? {};
    if (!isObject(hooks)) throw new ConfigError(`setup: "hooks" in ${path} must be an object; it was left alone`);
    const added: string[] = [];
    const updated: string[] = [];
    for (const [event, entry] of Object.entries(events)) {
      const list = hooks[event] ?? [];
      if (!Array.isArray(list)) throw new ConfigError(`setup: "hooks.${event}" in ${path} must be a list; it was left alone`);
      if (GATELOCAL_HOOK.test(JSON.stringify(list).replace(/\\"/g, '"'))) {
        if (upgrade(list, mode, agent !== 'cursor')) updated.push(event);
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
