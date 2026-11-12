import type { SessionSummary } from "@tracyhill-rp/contracts";

import type { FolderTreeNode } from "./folderTree";

// The sidebar lists everything newest turn first. A session ranks by its last message (a session with none yet, by
// when it was created); a folder sits where its newest session would, and an empty folder ranks by when it was
// created. Inside a folder its sessions and subfolders follow the same order.

export type SidebarItem =
  | { kind: "folder"; node: FolderTreeNode; recency: string; items: SidebarItem[] }
  | { kind: "session"; session: SessionSummary; recency: string };

export function sessionRecency(session: Pick<SessionSummary, "lastMessageAt" | "createdAt">): string {
  return session.lastMessageAt ?? session.createdAt;
}

// Newest first. Ties keep their input order (the server already lists by last turn); timestamps are ISO strings, so
// they compare as text.
function newestFirst(items: SidebarItem[]): SidebarItem[] {
  return [...items].sort((left, right) => (left.recency < right.recency ? 1 : left.recency > right.recency ? -1 : 0));
}

export function orderSidebarItems(
  tree: FolderTreeNode[],
  sessionsByFolder: Map<string, SessionSummary[]>,
  rootSessions: SessionSummary[],
): SidebarItem[] {
  const sessionItem = (session: SessionSummary): SidebarItem => ({ kind: "session", session, recency: sessionRecency(session) });
  const folderItem = (node: FolderTreeNode): SidebarItem => {
    const items = newestFirst([
      ...node.children.map(folderItem),
      ...(sessionsByFolder.get(node.folder.id) ?? []).map(sessionItem),
    ]);
    return { kind: "folder", node, recency: items[0]?.recency ?? node.folder.createdAt, items };
  };
  return newestFirst([...tree.map(folderItem), ...rootSessions.map(sessionItem)]);
}

// The row's short "when": how long ago a session's last turn was. Under an hour in minutes, under a day in hours,
// under a week the weekday, this year the date, before that the date with its year. The time zone defaults to the
// browser's.
export function formatShortWhen(iso: string, now: Date = new Date(), timeZone?: string): string {
  const then = new Date(iso);
  const minutes = Math.floor((now.getTime() - then.getTime()) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  if (hours < 24 * 7) return new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone }).format(then);
  const year = (date: Date) => new Intl.DateTimeFormat("en-US", { year: "numeric", timeZone }).format(date);
  const sameYear = year(then) === year(now);
  return new Intl.DateTimeFormat("en-US", sameYear ? { month: "short", day: "numeric", timeZone } : { month: "short", day: "numeric", year: "numeric", timeZone }).format(then);
}
