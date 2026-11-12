import { json } from "./guards.js";
import { isSessionId, sessionPanel } from "./ownership.js";
import { handleFsTree, handleMemoryList, handleMemoryRead, handleMemoryWrite, handleUpload } from "./handlers/misc.js";
import {
  handleDelete, handleExport, handleInterrupt, handleList, handleMessages,
  handlePatchSession, handlePost, handleStatus, handleStream,
} from "./handlers/sessions.js";
import {
  handleAnswer, handleApprovePlan, handleCommands, handleCompact, handleContext,
  handleDoctor, handleExecutePlan, handleFork, handleMcp, handleMcpAction, handleMode,
  handleModel, handleRejectPlan, handleRewind, handleServing, handleServingInfo,
  handleServingProbe, handleSuggestions, handleTasks,
} from "./handlers/controls.js";

// The Claude Code and Kimi panels' routes, relative to the panel: the paths the
// Claude agent service answered at its root (/sessions, /upload, /memory …).
// `panel` decides whose sessions a route sees; Kimi adds its serving routes.
export async function routeClaude(panel, req, res, path) {
  const method = req.method;
  if (method === "POST" && path === "/upload") return handleUpload(req, res, panel);
  if (method === "POST" && path === "/sessions") return handlePost(req, res, panel);
  if (method === "GET" && path === "/sessions") return handleList(req, res, panel);
  if (method === "GET" && path === "/fs/tree") return handleFsTree(req, res);
  if (method === "GET" && path === "/commands") return handleCommands(req, res, null);
  if (method === "GET" && path === "/memory") return handleMemoryList(req, res);
  if (method === "GET" && path === "/memory/read") return handleMemoryRead(req, res);
  if (method === "PUT" && path === "/memory/write") return handleMemoryWrite(req, res);
  if (panel === "kimi") {
    if (method === "GET" && path === "/serving") return handleServingInfo(req, res);
    if (method === "POST" && path === "/serving/probe") return handleServingProbe(req, res);
  }

  const match = path.match(/^\/sessions\/([^/]+)(?:\/(.+))?$/);
  if (!match) return json(res, 404, { error: "Not found" });
  let id;
  try { id = decodeURIComponent(match[1]); } catch { return json(res, 400, { error: "Bad session id" }); }
  if (!isSessionId(id)) return json(res, 400, { error: "Bad session id" });
  if (sessionPanel(id) !== panel) return json(res, 404, { error: "session not found" });
  const action = match[2] || "";

  if (method === "GET" && action === "stream") return handleStream(req, res, id);
  if (method === "GET" && action === "status") return handleStatus(req, res, id);
  if (method === "POST" && action === "interrupt") return handleInterrupt(req, res, id);
  if (method === "GET" && action === "messages") return handleMessages(req, res, id);
  if (method === "GET" && action === "export") return handleExport(req, res, id);
  if (method === "GET" && action === "doctor") return handleDoctor(req, res, id);
  if (method === "POST" && action === "answer") return handleAnswer(req, res, id);
  if (method === "POST" && action === "rewind") return handleRewind(req, res, id);
  if (method === "POST" && action === "mode") return handleMode(req, res, id);
  if (method === "POST" && action === "approve-plan") return handleApprovePlan(req, res, id);
  if (method === "POST" && action === "reject-plan") return handleRejectPlan(req, res, id);
  if (method === "POST" && action === "execute-plan") return handleExecutePlan(req, res, id);
  if (method === "GET" && action === "context") return handleContext(req, res, id);
  if (method === "POST" && action === "compact") return handleCompact(req, res, id);
  if (method === "POST" && action === "model") return handleModel(req, res, id, panel);
  if (method === "POST" && action === "fork") return handleFork(req, res, id);
  if (method === "GET" && action === "tasks") return handleTasks(req, res, id);
  if (method === "GET" && action === "suggestions") return handleSuggestions(req, res, id);
  if (method === "GET" && action === "commands") return handleCommands(req, res, id);
  if (method === "GET" && action === "mcp") return handleMcp(req, res, id);
  if (panel === "kimi" && method === "POST" && action === "serving") return handleServing(req, res, id);
  const mcpAction = action.match(/^mcp\/([^/]+)\/(toggle|reconnect)$/);
  if (method === "POST" && mcpAction) {
    let serverName;
    try { serverName = decodeURIComponent(mcpAction[1]); } catch { return json(res, 400, { error: "Bad server name" }); }
    return handleMcpAction(req, res, id, serverName, mcpAction[2]);
  }
  if (method === "PATCH" && !action) return handlePatchSession(req, res, id);
  if (method === "DELETE" && !action) return handleDelete(req, res, id);
  return json(res, 404, { error: "Not found" });
}
