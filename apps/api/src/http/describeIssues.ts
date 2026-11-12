/** Name the fields a rejected request body got wrong, at most five, as "path: message" pairs
 *  joined by "; ": a bare "invalid …" left the clients, which show the server's message, with no
 *  way to tell which field failed. Every contract-checked route's 400 names its failing fields
 *  this way.
 *  `formatPath` lets a route name a path its own way (the world apply names the event);
 *  by default the path is dot-joined, "body" when empty. */
export function describeIssues(
  error: { issues: ReadonlyArray<{ path: ReadonlyArray<string | number>; message: string }> },
  formatPath: (path: ReadonlyArray<string | number>) => string = (path) => path.join(".") || "body",
): string {
  const issues = error.issues.slice(0, 5).map((issue) => `${formatPath(issue.path)}: ${issue.message}`);
  const more = error.issues.length > 5 ? `; ${error.issues.length - 5} more` : "";
  return `${issues.join("; ")}${more}`;
}
