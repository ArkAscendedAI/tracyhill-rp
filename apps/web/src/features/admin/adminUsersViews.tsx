import type { AdminUser, AdminUserSessionDetailResponse, AdminUserSessionSummary } from "@tracyhill-rp/contracts";
import { CHAT_MODELS, getChatModel } from "@tracyhill-rp/model-catalog";

import { providerLabel } from "../chat/chatModelGroups";
import { formatShortWhen, sessionRecency } from "../workspace/sidebarOrder";
import { Icon } from "../../shared/ui/Icon";

// The views of Admin: Users, as plain components: the user rows, a user's page (account, actions, sessions) and a
// session's transcript. AdminUsersDialog owns the state and the requests.

/** How many messages the transcript shows at first, and how many more each "Show earlier" adds. */
export const TRANSCRIPT_PAGE = 200;

export function countLabel(count: number, noun: string): string {
  return `${count} ${count === 1 ? noun : `${noun}s`}`;
}

export function modelName(modelId: string | null): string {
  if (!modelId) return "No model";
  return getChatModel(modelId)?.label ?? modelId;
}

export function providerKeyNames(keys: AdminUser["providerKeys"]): string[] {
  return Object.entries(keys).filter(([, configured]) => configured).map(([provider]) => providerLabel(provider));
}

/** The catalog's chat models by provider, in catalog order: the choices for the model a person's new sessions start on. */
export function newSessionModelGroups(): Array<{ label: string; models: Array<{ id: string; label: string }> }> {
  const groups = new Map<string, { label: string; models: Array<{ id: string; label: string }> }>();
  for (const model of CHAT_MODELS) {
    const group = groups.get(model.provider) ?? { label: providerLabel(model.provider), models: [] };
    group.models.push({ id: model.id, label: model.label });
    groups.set(model.provider, group);
  }
  return [...groups.values()];
}

export function formatStamp(iso: string, timeZone?: string): string {
  return new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone }).format(new Date(iso));
}

function formatDay(iso: string, timeZone?: string): string {
  return new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone }).format(new Date(iso));
}

function initialOf(username: string): string {
  return (Array.from(username)[0] ?? "?").toUpperCase();
}

/** The session row's hover text: the full name, then what it is, its model, its size and its last turn. */
export function adminSessionDetails(session: AdminUserSessionSummary, timeZone?: string): string {
  const kind = session.campaignId ? "Campaign session" : "Chat";
  const last = session.lastMessageAt ? `last turn ${formatStamp(session.lastMessageAt, timeZone)}` : "no turns yet";
  const lines = [session.name, `${kind} · ${modelName(session.modelId)} · ${countLabel(session.messageCount, "message")} · ${last}`];
  if (session.deletedAt) lines.push(`In the recycle bin since ${formatStamp(session.deletedAt, timeZone)}`);
  return lines.join("\n");
}

/** The newest `limit` messages, and how many come before them. */
export function transcriptWindow<T>(messages: T[], limit: number): { earlier: number; visible: T[] } {
  const start = Math.max(0, messages.length - limit);
  return { earlier: start, visible: messages.slice(start) };
}

export function messageRoleLabel(role: string, username: string): string {
  if (role === "user") return username;
  if (role === "assistant") return "Assistant";
  if (role === "cold-start") return "Opening scene";
  return role;
}

export function AdminUserRow({ user, isSelf, onOpen }: { user: AdminUser; isSelf: boolean; onOpen: (userId: string) => void }) {
  return (
    <li>
      <button type="button" className="admin-row admin-user-row" onClick={() => onOpen(user.id)}>
        <span className="admin-avatar" aria-hidden="true">{initialOf(user.username)}</span>
        <span className="admin-row-name"><strong>{user.username}</strong></span>
        {user.role === "admin" ? <span className="admin-chip is-accent">Admin</span> : null}
        {isSelf ? <span className="admin-chip">You</span> : null}
        <span className="admin-row-meta">{countLabel(user.sessionCount, "session")}</span>
        <span className="admin-row-icon"><Icon name="chevron-right" size={14} /></span>
      </button>
    </li>
  );
}

export function AdminSessionRow({ session, onOpen, now, timeZone }: {
  session: AdminUserSessionSummary;
  onOpen: (sessionId: string) => void;
  now?: Date;
  timeZone?: string;
}) {
  return (
    <li>
      <button
        type="button"
        className={`admin-row admin-session-row${session.deletedAt ? " is-deleted" : ""}`}
        onClick={() => onOpen(session.id)}
        title={adminSessionDetails(session, timeZone)}
      >
        <span className="admin-row-icon">{session.campaignId ? <Icon name="book" size={13} /> : <Icon name="circle" size={10} />}</span>
        <span className="admin-row-name">{session.name}</span>
        <span className="admin-row-meta">
          {session.deletedAt ? <span className="admin-chip">In recycle bin</span> : null}
          {modelName(session.modelId)} · {countLabel(session.messageCount, "message")}
        </span>
        <span className="admin-row-when">{formatShortWhen(sessionRecency(session), now, timeZone)}</span>
      </button>
    </li>
  );
}

function BackButton({ onBack }: { onBack: () => void }) {
  return (
    <button type="button" className="ghost-button admin-back" onClick={onBack}>
      <Icon name="chevron-left" size={14} /> Back
    </button>
  );
}

export type AdminUserPageProps = {
  user: AdminUser;
  isSelf: boolean;
  sessions: AdminUserSessionSummary[];
  sessionsLoading: boolean;
  busy: boolean;
  confirmingRole: boolean;
  twoFactorResetDone: boolean;
  now?: Date;
  timeZone?: string;
  onBack: () => void;
  onAskRole: () => void;
  onConfirmRole: () => void;
  onCancelRole: () => void;
  onDefaultModel: (modelId: string | null) => void;
  onResetPassword: () => void;
  onResetTwoFactor: () => void;
  onDelete: () => void;
  onOpenSession: (sessionId: string) => void;
};

export function AdminUserPage(props: AdminUserPageProps) {
  const { user, isSelf, sessions, sessionsLoading, busy, confirmingRole, twoFactorResetDone, now, timeZone } = props;
  const nextRole = user.role === "admin" ? "user" : "admin";
  const roleAction = nextRole === "admin" ? "Make admin" : "Remove admin";
  const keys = providerKeyNames(user.providerKeys);
  return (
    <div className="admin-page">
      <div className="admin-nav">
        <BackButton onBack={props.onBack} />
      </div>
      {twoFactorResetDone ? <p className="muted small-copy" role="status">Two-step sign-in was reset for {user.username}.</p> : null}
      <section className="admin-account" aria-label="Account">
        <span className="admin-avatar is-large" aria-hidden="true">{initialOf(user.username)}</span>
        <dl className="admin-facts">
          <div><dt>Role</dt><dd>{user.role === "admin" ? "Admin" : "User"}{isSelf ? " (you)" : ""}</dd></div>
          <div><dt>Joined</dt><dd>{formatDay(user.createdAt, timeZone)}</dd></div>
          <div><dt>Provider keys</dt><dd>{keys.length ? keys.join(", ") : "None"}</dd></div>
          <div>
            <dt>New sessions</dt>
            <dd>
              <select
                aria-label={`Model for ${user.username}'s new sessions`}
                value={user.defaultModelId ?? ""}
                disabled={busy}
                onChange={(event) => props.onDefaultModel(event.target.value || null)}
              >
                <option value="">Server default</option>
                {user.defaultModelId && !getChatModel(user.defaultModelId) ? <option value={user.defaultModelId}>{user.defaultModelId}</option> : null}
                {newSessionModelGroups().map((group) => (
                  <optgroup key={group.label} label={group.label}>
                    {group.models.map((model) => <option key={model.id} value={model.id}>{model.label}</option>)}
                  </optgroup>
                ))}
              </select>
              <span className="admin-fact-note muted small-copy">New sessions for this account start on this model when the account can use it.</span>
            </dd>
          </div>
        </dl>
      </section>
      <div className="admin-actions">
        {confirmingRole ? (
          <>
            <button type="button" className="danger-button" disabled={busy} onClick={props.onConfirmRole}>{roleAction}?</button>
            <button type="button" className="ghost-button" onClick={props.onCancelRole}>Cancel</button>
          </>
        ) : (
          <button type="button" className="secondary-button" disabled={busy || isSelf} onClick={props.onAskRole} title={`Change role to ${nextRole}`}>
            {roleAction}
          </button>
        )}
        <button type="button" className="secondary-button" disabled={busy} onClick={props.onResetPassword}>Reset password</button>
        <button type="button" className="secondary-button" disabled={busy} title="Remove their authenticator, recovery codes and trusted devices (a lost phone)" onClick={props.onResetTwoFactor}>
          Reset two-step sign-in
        </button>
        {!isSelf ? <button type="button" className="danger-button" disabled={busy} onClick={props.onDelete}>Delete user</button> : null}
      </div>
      <section className="admin-section" aria-label="Sessions">
        <h3 className="admin-section-title">Sessions <span className="admin-section-count">{sessions.length}</span></h3>
        {sessionsLoading ? <p className="muted small-copy">Loading sessions...</p> : null}
        {!sessionsLoading && sessions.length === 0 ? <p className="muted small-copy">No sessions.</p> : null}
        {sessions.length ? (
          <ul className="admin-list">
            {sessions.map((session) => <AdminSessionRow key={session.id} session={session} onOpen={props.onOpenSession} now={now} timeZone={timeZone} />)}
          </ul>
        ) : null}
      </section>
    </div>
  );
}

export function AdminTranscript({ username, detail, loading, limit, timeZone, onBack, onShowEarlier }: {
  username: string;
  detail: AdminUserSessionDetailResponse | undefined;
  loading: boolean;
  limit: number;
  timeZone?: string;
  onBack: () => void;
  onShowEarlier: () => void;
}) {
  const { earlier, visible } = transcriptWindow(detail?.messages ?? [], limit);
  return (
    <div className="admin-page">
      <div className="admin-nav">
        <BackButton onBack={onBack} />
        {detail ? (
          <span className="admin-nav-meta">{username} · {modelName(detail.session.modelId)} · {countLabel(detail.messages.length, "message")}</span>
        ) : null}
      </div>
      {loading ? <p className="muted small-copy">Loading messages...</p> : null}
      {earlier > 0 ? (
        <button type="button" className="secondary-button admin-earlier" onClick={onShowEarlier}>
          Show {countLabel(Math.min(earlier, TRANSCRIPT_PAGE), "earlier message")}
        </button>
      ) : null}
      {visible.length ? (
        <ol className="admin-transcript">
          {visible.map((message) => (
            <li key={message.id} className={`admin-msg is-${message.role}`}>
              <div className="admin-msg-head">
                <span className="admin-msg-role">{messageRoleLabel(message.role, username)}</span>
                <time dateTime={message.createdAt}>{formatStamp(message.createdAt, timeZone)}</time>
              </div>
              <div className="admin-msg-body">{message.content}</div>
            </li>
          ))}
        </ol>
      ) : null}
      {detail && detail.messages.length === 0 ? <p className="muted small-copy">No messages yet.</p> : null}
    </div>
  );
}
