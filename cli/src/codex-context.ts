import type { DossierFrontmatter } from '@ai-dossier/core';

const CHILD_MARKER = 'AI_DOSSIER_CODEX_CHILD';
const THREAD_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Codex puts the active thread ID in the environment of its shell commands. */
export function codexRunContext(env: NodeJS.ProcessEnv = process.env) {
  const threadId = env.CODEX_THREAD_ID;
  return {
    threadId: threadId && THREAD_ID.test(threadId) ? threadId : null,
    launched: env[CHILD_MARKER] === '1',
  };
}

/** Set the marker on a spawned Codex only. An override starts with clean routing. */
export function codexChildEnvironment(codex: boolean): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.CODEX_THREAD_ID;
  delete env.CODEX_SESSION_ID;
  delete env.CODEX_TOOL_CALL_ID;
  if (codex) env[CHILD_MARKER] = '1';
  else delete env[CHILD_MARKER];
  return env;
}

const CLAUDE_TOOLS = [
  'Claude Code',
  'claude',
  'claude-code',
  'Agent',
  'AskUserQuestion',
  'EnterPlanMode',
  'ExitPlanMode',
  'SendMessage',
  'SubagentHandback',
  'TaskCreate',
  'TaskGet',
  'TaskList',
  'TaskUpdate',
  'TeamCreate',
  'TeamDelete',
  'TodoWrite',
];
const CLAUDE_TOOL_NAMES = new Map(CLAUDE_TOOLS.map((name) => [name.toLowerCase(), name]));

/** Only structured requirements are grounds to refuse the workflow. */
export function requiredClaudeTools(fm: DossierFrontmatter): string[] {
  const required = new Set<string>();
  if (Array.isArray(fm.tools_required)) {
    for (const tool of fm.tools_required) {
      if (typeof tool?.name !== 'string') continue;
      const name = CLAUDE_TOOL_NAMES.get(tool.name.trim().toLowerCase());
      if (name) required.add(name);
    }
  }
  return [...required];
}

/** Recognize explicit host requirements and tool instructions outside fenced examples. */
export function statedClaudeRequirement(body: string): string | null {
  let fence: string | undefined;
  for (const line of body.split('\n')) {
    const codeFence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (codeFence) {
      if (!fence) fence = codeFence[1];
      else if (codeFence[1].startsWith(fence) && !codeFence[2].trim()) fence = undefined;
      continue;
    }
    if (fence) continue;
    if (
      /^ {0,3}(?:(?:[-*]|\d+\.|#{1,6}) )?(?:This (?:dossier|workflow) )?Requires? Claude Code\b/i.test(
        line
      )
    ) {
      return 'Claude Code';
    }
    const instruction =
      /^ {0,3}(?:(?:[-*]|\d+\.) )?(?:(?:You )?Must )?(?:Call|Invoke|Use) (?:the )?`([^`(\s]+)(?:\([^`]*\))?`/i.exec(
        line
      );
    const tool = instruction && CLAUDE_TOOL_NAMES.get(instruction[1].toLowerCase());
    if (tool) return tool;
  }
  return null;
}
