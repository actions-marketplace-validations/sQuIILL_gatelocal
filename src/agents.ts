/**
 * What each coding agent sends to a "before tool" hook, turned into the one shape hook.ts
 * checks, and the answer in the form that agent reads.
 *
 * - `claude` (default) and `codex`: a `PreToolUse` event. Codex uses the same events and
 *   answers; its edit tool is `apply_patch`, which hook.ts reads itself.
 * - `cursor`: `preToolUse` (tools `Shell` and `Write`) or `beforeShellExecution`. Cursor reads
 *   an answer to every call, so an allowed call prints one too.
 *
 * Cursor also runs the hooks of `.claude/settings.json`, sending them its own events; those are
 * read as Cursor's whatever `--agent` says, and answered in the form `--agent` names.
 */
import { isAbsolute, relative } from 'node:path';
import type { HookInput, HookResult } from './hook.js';

export const AGENTS = ['claude', 'codex', 'cursor'] as const;
export type Agent = (typeof AGENTS)[number];

type Raw = Record<string, unknown>;

function isObject(value: unknown): value is Raw {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson(text: string): Raw {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error(`hook: stdin is not JSON: ${(error as Error).message}`);
  }
  if (!isObject(raw)) throw new Error('hook: stdin must be a JSON object');
  return raw;
}

function inside(root: string, file: string): boolean {
  const rel = relative(root, file);
  return rel !== '..' && !/^\.\.[\\/]/.test(rel) && !isAbsolute(rel);
}

function cursorInput(raw: Raw): HookInput {
  const roots = Array.isArray(raw.workspace_roots) ? raw.workspace_roots.filter((r): r is string => typeof r === 'string') : [];
  // Cursor sends an empty `cwd` for a command run in the workspace folder.
  const firstPath = (...values: unknown[]) => values.find((v): v is string => typeof v === 'string' && v !== '');
  const event = raw.hook_event_name;
  if (event === 'beforeShellExecution') {
    const cwd = firstPath(raw.cwd, roots[0]);
    if (!cwd || typeof raw.command !== 'string') throw new Error('hook: beforeShellExecution needs "command" and "cwd" or "workspace_roots"');
    return { cwd, cursor: true, tool_name: 'Bash', tool_input: { command: raw.command } };
  }
  // Cursor also runs the after-call hooks of `.claude/settings.json`; it has no answer to read there.
  if (typeof event === 'string' && /^(postToolUse|afterShellExecution)/.test(event)) {
    return { cwd: firstPath(raw.cwd, roots[0]) ?? '.', hook_event_name: 'CursorAfter', tool_name: 'Bash', tool_input: {} };
  }
  if (event !== 'preToolUse') throw new Error(`hook: --agent cursor handles preToolUse and beforeShellExecution, not "${String(event)}"`);
  if (typeof raw.tool_name !== 'string' || !isObject(raw.tool_input)) throw new Error('hook: preToolUse needs "tool_name" and "tool_input"');
  const input = raw.tool_input;
  const file = input.file_path;
  // With several workspace folders, the one holding the edited file.
  const holding = typeof file === 'string' ? roots.find((root) => inside(root, file)) : undefined;
  const cwd = firstPath(input.cwd, raw.cwd, holding, roots[0]);
  if (!cwd) throw new Error('hook: preToolUse has no "cwd" and no "workspace_roots"');
  // Cursor's documentation names the shell's folder `working_directory`.
  const folder = firstPath(input.working_directory);
  return { cwd, cursor: true, tool_name: raw.tool_name === 'Shell' ? 'Bash' : raw.tool_name, tool_input: folder ? { ...input, cwd: folder } : input };
}

export function parseHookInput(text: string, agent: Agent = 'claude'): HookInput {
  const raw = parseJson(text);
  if (agent === 'cursor' || typeof raw.cursor_version === 'string') return cursorInput(raw);
  if (typeof raw.cwd !== 'string' || typeof raw.tool_name !== 'string' || !isObject(raw.tool_input)) {
    throw new Error('hook: stdin needs "cwd", "tool_name" and "tool_input" (a PreToolUse event)');
  }
  return raw as unknown as HookInput;
}

/** The JSON to print for `agent`, or null to print nothing (the call runs). */
export function hookOutput(result: HookResult, agent: Agent): object | null {
  const { deny, warn, after } = result;
  if (after !== undefined) {
    // The call already ran: the agent is told, and `decision: block` only marks the result.
    if (after === 'PostToolUse' && deny !== null) return { decision: 'block', reason: deny };
    const context = deny ?? warn;
    return context === null ? null : { hookSpecificOutput: { hookEventName: after, additionalContext: context } };
  }
  if (agent === 'cursor') {
    // Cursor passes a message to the agent only with a denial, so a warning is just in the log.
    return deny !== null ? { permission: 'deny', user_message: deny, agent_message: deny } : { permission: 'allow' };
  }
  if (deny !== null) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: deny } };
  return warn === null ? null : { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: warn } };
}
