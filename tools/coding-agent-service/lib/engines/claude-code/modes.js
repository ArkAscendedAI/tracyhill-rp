import { z } from "zod";

// ── Binary permission model ──────────────────────────────────────────────────
// Two public modes:
//   "research" — Research & Planning. Read-only; unrestricted READ of the
//                entire filesystem. SDK permissionMode "plan". Bash optionally
//                allowed per session (researchBash, dynamic mid-session).
//   "execute"  — Full Execution. Carte blanche: bypassPermissions, no
//                dialogs, no gating.
// Legacy values from older clients (such as "normal") are accepted and mapped.

export const MODE_SCHEMA = z.enum(["research", "execute", "normal", "plan", "acceptEdits", "auto"]);

export function normalizeMode(raw) {
  const parsed = MODE_SCHEMA.safeParse(raw ?? "execute");
  const m = parsed.success ? parsed.data : "execute";
  if (m === "research" || m === "plan") return "research";
  return "execute"; // normal | acceptEdits | auto | execute
}

// Tools available in research mode. Evaluated LIVE per tool call (the
// PreToolUse hook and canUseTool both read session state), so flipping
// session.researchBash or session.mode mid-session takes effect on the next
// tool call with no query restart.
const RESEARCH_ALLOWED_BASE = new Set([
  "Read", "Glob", "Grep", "WebFetch", "WebSearch",
  "AskUserQuestion", "Task",
  "TaskCreate", "TaskUpdate", "TaskGet", "TaskList", "TodoWrite",
  "EnterPlanMode", "ExitPlanMode",
  "NotebookRead", "ListMcpResources", "ReadMcpResource",
]);
const RESEARCH_BASH_TOOLS = new Set(["Bash", "BashOutput", "KillShell", "KillBash"]);

// Kimi's endpoints do not support the web tools; they are also disallowed for
// Kimi sessions in buildSessionOpts, so this is defense in depth.
const KIMI_UNSUPPORTED_TOOLS = new Set(["WebFetch", "WebSearch"]);

export function isToolAllowedInResearch(toolName, session) {
  if (!toolName) return true;
  if (session?.panel === "kimi" && KIMI_UNSUPPORTED_TOOLS.has(toolName)) return false;
  if (RESEARCH_ALLOWED_BASE.has(toolName)) return true;
  if (session.researchBash && RESEARCH_BASH_TOOLS.has(toolName)) return true;
  return false;
}

export function researchDenyReason(toolName, session) {
  if (RESEARCH_BASH_TOOLS.has(toolName) && !session.researchBash) {
    return `Research & Planning mode: shell access is disabled for this session (toggle "allow shell" to enable). '${toolName}' is unavailable; use Read/Glob/Grep for file access.`;
  }
  return `Research & Planning mode is read-only: tool '${toolName}' is unavailable. Present a plan via ExitPlanMode when you're ready — approval switches the session to Full Execution.`;
}

export function researchAllowedList(session) {
  const list = [...RESEARCH_ALLOWED_BASE].filter((name) => !(session?.panel === "kimi" && KIMI_UNSUPPORTED_TOOLS.has(name)));
  if (session?.researchBash) list.push(...RESEARCH_BASH_TOOLS);
  return list;
}

export function sdkPermissionModeFor(mode) {
  return mode === "research" ? "plan" : "bypassPermissions";
}
