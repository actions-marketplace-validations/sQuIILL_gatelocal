/**
 * What each coding agent sends to a "before tool" hook, turned into the one shape hook.ts
 * checks, and the answer in the form that agent reads.
 *
 * Agents name the same three things (write a file, edit a file, run a command) differently, so
 * one table maps their tool names and argument keys. A tool the table does not know changes
 * nothing and is let through; a known tool with arguments it cannot read throws.
 *
 * - `claude` (default), `codex`: `PreToolUse`; also what Copilot and others send when they load a
 *   `.claude/settings.json` hook.
 * - `cursor`, `copilot`, `gemini`, `antigravity`, `windsurf`, `cline`: their own events.
 * - `generic`: a Claude-like event from any other agent, answered only by exit code 2, which
 *   those agents all treat as "do not run".
 */
import { isAbsolute, relative } from 'node:path';
import type { HookInput, HookResult } from './hook.js';

export const AGENTS = ['claude', 'codex', 'cursor', 'copilot', 'gemini', 'antigravity', 'windsurf', 'cline', 'generic'] as const;
export type Agent = (typeof AGENTS)[number];

type Raw = Record<string, unknown>;
type Call = Pick<HookInput, 'tool_name' | 'tool_input'>;

const SHELL = ['Bash', 'Shell', 'Execute', 'bash', 'powershell', 'shell', 'run_shell_command', 'run_terminal_command', 'run_command', 'run_commands', 'execute_bash', 'execute_pwsh', 'exec'];
const WRITE = ['Write', 'Create', 'write', 'write_file', 'create', 'fs_write'];
const EDIT = ['Edit', 'edit', 'replace', 'search_replace', 'str_replace', 'str_replace_editor', 'edit_file', 'editor', 'insert'];
const PATCH = ['apply_patch', 'ApplyPatch', 'patch', 'git_apply_patch'];

const PATH_KEYS = ['file_path', 'path', 'Path', 'filePath', 'filepath'];
const CONTENT_KEYS = ['content', 'file_text', 'Content'];
const OLD_KEYS = ['old_string', 'old_str', 'old_text', 'oldText', 'oldString', 'Target', 'before'];
const NEW_KEYS = ['new_string', 'new_str', 'new_text', 'newText', 'newString', 'Replacement', 'after'];
const COMMAND_KEYS = ['command', 'CommandLine', 'command_line', 'cmd'];
const PATCH_KEYS = ['command', 'input', 'patch', 'patchText'];

function isObject(value: unknown): value is Raw {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pick(input: Raw, keys: string[]): string | undefined {
  return keys.map((k) => input[k]).find((v): v is string => typeof v === 'string');
}

function need(input: Raw, keys: string[], tool: string): string {
  const v = pick(input, keys);
  if (v === undefined) throw new Error(`hook: ${tool} has none of ${keys.join(', ')}`);
  return v;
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

/** `args` of the tool `name` in the names and keys hook.ts reads. */
export function normaliseCall(name: string, args: unknown): Call {
  // Copilot sends the arguments as a JSON string, and a patch as the bare patch text.
  if (typeof args === 'string') {
    if (PATCH.includes(name) || args.trimStart().startsWith('*** Begin Patch')) return { tool_name: 'apply_patch', tool_input: { command: args } };
    args = parseJson(args);
  }
  if (!isObject(args)) throw new Error(`hook: the arguments of ${name} are not an object`);
  if (PATCH.includes(name)) return { tool_name: 'apply_patch', tool_input: { command: need(args, PATCH_KEYS, name) } };
  if (SHELL.includes(name)) {
    const many = args.commands;
    const command = Array.isArray(many) ? many.map(String).join('\n') : need(args, COMMAND_KEYS, name);
    const cwd = pick(args, ['cwd', 'dir_path', 'workdir']);
    return { tool_name: 'Bash', tool_input: cwd ? { command, cwd } : { command } };
  }
  const isWrite = WRITE.includes(name);
  if (!isWrite && !EDIT.includes(name) && name !== 'MultiEdit') return { tool_name: name, tool_input: args };
  if (name === 'str_replace_editor' && args.command === 'view') return { tool_name: 'view', tool_input: args };
  const file_path = need(args, PATH_KEYS, name);
  if (name === 'MultiEdit' || Array.isArray(args.edits)) {
    if (!Array.isArray(args.edits)) throw new Error(`hook: ${name} has no list of edits`);
    const edits = args.edits.map((e) => {
      const edit = isObject(e) ? e : {};
      return { old_string: need(edit, OLD_KEYS, name), new_string: need(edit, NEW_KEYS, name), replace_all: edit.replace_all === true };
    });
    return { tool_name: 'MultiEdit', tool_input: { file_path, edits } };
  }
  const content = pick(args, CONTENT_KEYS);
  if (content !== undefined && (isWrite || args.command === 'create')) {
    const append = args.Append === true || args.append === true;
    return append
      ? { tool_name: 'Insert', tool_input: { file_path, new_string: content } }
      : { tool_name: 'Write', tool_input: { file_path, content } };
  }
  const old = pick(args, OLD_KEYS);
  const added = need(args, NEW_KEYS, name);
  if (old === undefined) {
    // No text to replace: an insertion at a line, or a whole new file.
    return typeof args.insert_line === 'number'
      ? { tool_name: 'Insert', tool_input: { file_path, new_string: added, insert_line: args.insert_line } }
      : { tool_name: 'Write', tool_input: { file_path, content: added } };
  }
  const all = args.replace_all === true || args.allow_multiple === true;
  return { tool_name: 'Edit', tool_input: { file_path, old_string: old, new_string: added, replace_all: all } };
}

function inside(root: string, file: string): boolean {
  const rel = relative(root, file);
  return !rel.startsWith('..') && !isAbsolute(rel);
}

/** The folder the call runs in: the first one the event names, among several the one holding the file. */
function folder(call: Call, stated: unknown[], roots: unknown): string {
  const list = Array.isArray(roots) ? roots.filter((r): r is string => typeof r === 'string') : [];
  const file = call.tool_input.file_path;
  const holding = typeof file === 'string' ? list.find((root) => inside(root, file)) : undefined;
  const cwd = [...stated, holding, list[0]].find((v): v is string => typeof v === 'string' && v !== '');
  if (!cwd) throw new Error('hook: the event names no working folder');
  return cwd;
}

function called(name: unknown, args: unknown): Call {
  if (typeof name !== 'string' || args === undefined || args === null) throw new Error('hook: the event needs a tool name and its arguments');
  return normaliseCall(name, args);
}

function unhandled(agent: Agent, event: unknown): never {
  throw new Error(`hook: --agent ${agent} does not handle the event "${String(event)}"`);
}

function eventInput(raw: Raw, agent: Agent, processCwd: string): HookInput {
  const event = raw.hook_event_name;
  switch (agent) {
    case 'claude':
    case 'codex': {
      if (typeof raw.cwd !== 'string' || typeof raw.tool_name !== 'string' || !isObject(raw.tool_input) && typeof raw.tool_input !== 'string') {
        throw new Error('hook: stdin needs "cwd", "tool_name" and "tool_input" (a PreToolUse event)');
      }
      if (event !== undefined && event !== 'PreToolUse') return { cwd: raw.cwd, hook_event_name: String(event), tool_name: raw.tool_name, tool_input: {} };
      return { cwd: raw.cwd, ...normaliseCall(raw.tool_name, raw.tool_input) };
    }
    case 'generic': {
      const call = called(raw.tool_name ?? raw.toolName, raw.tool_input ?? raw.toolInput);
      return { cwd: folder(call, [call.tool_input.cwd, raw.cwd, raw.working_dir, processCwd], raw.workspace_roots), ...call };
    }
    case 'cursor': {
      if (event === 'beforeShellExecution') {
        const call = normaliseCall('Shell', { command: raw.command });
        return { cwd: folder(call, [raw.cwd], raw.workspace_roots), ...call };
      }
      if (event !== 'preToolUse') unhandled(agent, event);
      const call = called(raw.tool_name, raw.tool_input);
      // Cursor sends an empty `cwd` for a command run in the workspace folder.
      return { cwd: folder(call, [call.tool_input.cwd, raw.cwd], raw.workspace_roots), ...call };
    }
    case 'copilot': {
      const call = called(raw.toolName, raw.toolArgs);
      return { cwd: folder(call, [call.tool_input.cwd, raw.cwd], undefined), ...call };
    }
    case 'gemini': {
      if (event !== 'BeforeTool') unhandled(agent, event);
      const call = called(raw.tool_name, raw.tool_input);
      return { cwd: folder(call, [raw.cwd], undefined), ...call };
    }
    case 'antigravity': {
      const tool = isObject(raw.toolCall) ? raw.toolCall : {};
      const call = called(tool.name, tool.args);
      return { cwd: folder(call, [raw.cwd], raw.workspacePaths), ...call };
    }
    case 'windsurf': {
      const info = isObject(raw.tool_info) ? raw.tool_info : {};
      const action = raw.agent_action_name;
      if (action !== 'pre_write_code' && action !== 'pre_run_command') unhandled(agent, action);
      const call = normaliseCall(action === 'pre_write_code' ? 'MultiEdit' : 'Bash', info);
      // Windsurf runs hooks in the workspace folder.
      return { cwd: folder(call, [info.cwd, processCwd], undefined), ...call };
    }
    case 'cline': {
      const tool = isObject(raw.tool_call) ? raw.tool_call : isObject(raw.preToolUse) ? raw.preToolUse : {};
      const call = called(tool.name ?? tool.toolName, tool.input ?? tool.parameters);
      return { cwd: folder(call, [], raw.workspaceRoots), ...call };
    }
  }
}

export function parseHookInput(text: string, agent: Agent = 'claude', processCwd = process.cwd()): HookInput {
  return eventInput(parseJson(text), agent, processCwd);
}

export interface HookResponse {
  stdout: object | null;
  stderr: string | null;
  exit: number;
}

const json = (stdout: object | null): HookResponse => ({ stdout, stderr: null, exit: 0 });

/** What to print and how to exit for `agent`. A warning reaches only agents that can carry one. */
export function hookResponse(result: HookResult, agent: Agent): HookResponse {
  const { deny, warn } = result;
  switch (agent) {
    case 'claude':
    case 'codex':
      if (deny !== null) return json({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: deny } });
      return json(warn === null ? null : { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: warn } });
    case 'cursor':
      // Cursor reads an answer to every call, and passes a message to the agent only with a denial.
      return json(deny !== null ? { permission: 'deny', user_message: deny, agent_message: deny } : { permission: 'allow' });
    case 'copilot':
      // No "allow" answer: it would skip Copilot's own approval prompt.
      if (deny !== null) return json({ permissionDecision: 'deny', permissionDecisionReason: deny });
      return json(warn === null ? null : { additionalContext: warn });
    case 'gemini':
      if (deny !== null) return json({ decision: 'deny', reason: deny });
      return json(warn === null ? null : { systemMessage: warn });
    case 'antigravity':
      return json(deny === null ? null : { decision: 'deny', reason: deny });
    case 'cline':
      if (deny !== null) return json({ cancel: true, errorMessage: deny });
      return json(warn === null ? {} : { context: warn });
    case 'windsurf':
    case 'generic':
      return deny === null ? json(null) : { stdout: null, stderr: deny, exit: 2 };
  }
}

/**
 * The answer when the call cannot be checked. Antigravity and Cline let a call run when the hook
 * exits with an error, so they get an explicit refusal; the others block on exit 2.
 */
export function hookFailure(message: string, agent: Agent): HookResponse {
  const why = `GateLocal could not check this call: ${message}`;
  if (agent === 'antigravity' || agent === 'cline') return hookResponse({ findings: [], deny: why, warn: null }, agent);
  return { stdout: null, stderr: why, exit: 2 };
}
