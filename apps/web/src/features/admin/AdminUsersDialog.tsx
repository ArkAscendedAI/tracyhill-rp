import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import type { AdminUser, Role } from "@tracyhill-rp/contracts";

import {
  createAdminUser,
  deleteAdminUser,
  resetAdminUserTwoFactor,
  getAdminUserSessionDetail,
  getAdminUserSessions,
  getAdminUsers,
  resetAdminUserPassword,
  updateAdminUserDefaultModel,
  updateAdminUserRole,
} from "./adminApi";
import { removeDeletedUser, replaceSavedUser } from "./adminUsersCache";
import { AdminTranscript, AdminUserPage, AdminUserRow, TRANSCRIPT_PAGE } from "./adminUsersViews";
import { InviteLinks } from "./InviteLinks";
import { Dialog } from "../../shared/ui/Dialog";
import "../../styles/feature-admin.css";

type AdminUsersDialogProps = {
  open: boolean;
  currentUserId: string;
  onClose: () => void;
};

export function AdminUsersDialog({ open, currentUserId, onClose }: AdminUsersDialogProps) {
  const queryClient = useQueryClient();
  const [creating, setCreating] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("user");
  const [resettingUser, setResettingUser] = useState<AdminUser | null>(null);
  const [resetPassword, setResetPassword] = useState("");
  const [confirmingDelete, setConfirmingDelete] = useState<AdminUser | null>(null);
  const [confirmingRoleId, setConfirmingRoleId] = useState<string | null>(null);
  // A lost phone: the account awaiting the reset confirmation, and the last reset done.
  const [confirmingTwoFactorReset, setConfirmingTwoFactorReset] = useState<AdminUser | null>(null);
  const [twoFactorResetDone, setTwoFactorResetDone] = useState<string | null>(null);
  // The user whose page is open, by id, so the page follows the list (a role change shows at once).
  const [viewingUserId, setViewingUserId] = useState<string | null>(null);
  const [viewingSessionId, setViewingSessionId] = useState<string | null>(null);
  const [transcriptLimit, setTranscriptLimit] = useState(TRANSCRIPT_PAGE);
  const [invitesOpen, setInvitesOpen] = useState(false);
  const usersQuery = useQuery({
    queryKey: ["admin-users"],
    queryFn: getAdminUsers,
    enabled: open,
  });
  const viewingUser = usersQuery.data?.users.find((user) => user.id === viewingUserId) ?? null;
  const sessionsQuery = useQuery({
    queryKey: ["admin-user-sessions", viewingUser?.id],
    queryFn: () => getAdminUserSessions(viewingUser!.id),
    enabled: open && Boolean(viewingUser),
  });
  const sessionDetailQuery = useQuery({
    queryKey: ["admin-user-session-detail", viewingUser?.id, viewingSessionId],
    queryFn: () => getAdminUserSessionDetail(viewingUser!.id, viewingSessionId!),
    enabled: open && Boolean(viewingUser) && Boolean(viewingSessionId),
  });

  const invalidateUsers = async () => {
    await queryClient.invalidateQueries({ queryKey: ["admin-users"] });
    if (viewingUser) await queryClient.invalidateQueries({ queryKey: ["admin-user-sessions", viewingUser.id] });
  };
  const createMutation = useMutation({
    meta: { inlineError: true },
    mutationFn: createAdminUser,
    onSuccess: async () => {
      setCreating(false);
      setUsername("");
      setPassword("");
      setEmail("");
      setRole("user");
      await invalidateUsers();
    },
  });
  const resetMutation = useMutation({
    meta: { inlineError: true },
    mutationFn: ({ userId, value }: { userId: string; value: string }) => resetAdminUserPassword(userId, { password: value }),
    onSuccess: async () => {
      setResettingUser(null);
      setResetPassword("");
      await invalidateUsers();
    },
  });
  const roleMutation = useMutation({
    meta: { inlineError: true },
    mutationFn: ({ userId, nextRole }: { userId: string; nextRole: Role }) => updateAdminUserRole(userId, { role: nextRole }),
    onSuccess: invalidateUsers,
  });
  // The saved account replaces its row at once, so the select shows the model the server stored.
  const defaultModelMutation = useMutation({
    meta: { inlineError: true },
    mutationFn: ({ userId, modelId }: { userId: string; modelId: string | null }) => updateAdminUserDefaultModel(userId, { modelId }),
    onSuccess: async (response) => {
      replaceSavedUser(queryClient, response.user);
      await invalidateUsers();
    },
  });
  const deleteMutation = useMutation({
    meta: { inlineError: true },
    mutationFn: deleteAdminUser,
    onSuccess: async (_response, userId) => {
      if (viewingUserId === userId) {
        setViewingUserId(null);
        setViewingSessionId(null);
      }
      setConfirmingDelete(null);
      removeDeletedUser(queryClient, userId);
      await invalidateUsers();
    },
  });

  const twoFactorResetMutation = useMutation({
    meta: { inlineError: true },
    mutationFn: resetAdminUserTwoFactor,
    onSuccess: () => {
      setTwoFactorResetDone(confirmingTwoFactorReset?.username ?? null);
      setConfirmingTwoFactorReset(null);
    },
  });

  const busy = usersQuery.isLoading
    || createMutation.isPending
    || resetMutation.isPending
    || roleMutation.isPending
    || defaultModelMutation.isPending
    || deleteMutation.isPending
    || twoFactorResetMutation.isPending;
  const users = usersQuery.data?.users ?? [];
  const actionError = createMutation.error?.message
    ?? resetMutation.error?.message
    ?? roleMutation.error?.message
    ?? defaultModelMutation.error?.message
    ?? deleteMutation.error?.message
    ?? twoFactorResetMutation.error?.message
    ?? usersQuery.error?.message
    ?? sessionsQuery.error?.message
    ?? sessionDetailQuery.error?.message
    ?? null;
  // The forms and confirmations open over a user's page, so they come first; Cancel returns to the page.
  const title = useMemo(() => {
    if (resettingUser) return `Reset ${resettingUser.username}`;
    if (confirmingTwoFactorReset) return `Reset Two-Step Sign-In`;
    if (confirmingDelete) return `Delete ${confirmingDelete.username}`;
    if (creating) return "Create User";
    if (invitesOpen) return "Invite Links";
    if (viewingUser && viewingSessionId) return sessionDetailQuery.data?.session.name ?? "Session";
    if (viewingUser) return viewingUser.username;
    return "Users";
  }, [confirmingDelete, confirmingTwoFactorReset, creating, invitesOpen, resettingUser, sessionDetailQuery.data, viewingSessionId, viewingUser]);

  if (!open) return null;

  const listView = !resettingUser && !confirmingTwoFactorReset && !confirmingDelete && !creating && !invitesOpen && !viewingUser;
  const footer = listView ? (
    <>
      <button type="button" className="secondary-button" disabled={busy} onClick={onClose}>
        Close
      </button>
      <button type="button" className="secondary-button" disabled={busy} onClick={() => setInvitesOpen(true)}>
        Invite Links
      </button>
      <button type="button" disabled={busy} onClick={() => setCreating(true)}>
        New User
      </button>
    </>
  ) : undefined;

  return (
    <Dialog open onClose={onClose} label="Users" eyebrow="Admin" title={title} icon="users" size="lg" className="admin-users-dialog" footer={footer} closeDisabled={createMutation.isPending || resetMutation.isPending || roleMutation.isPending || deleteMutation.isPending}>
        <div className="stack stack-tight">
          {actionError ? <p className="error">{actionError}</p> : null}
          {usersQuery.isLoading ? <p className="muted small-copy">Loading users...</p> : null}
          {resettingUser ? (
            <div className="stack stack-tight">
              <p className="muted small-copy">Reset password for <strong>{resettingUser.username}</strong>.</p>
              <label className="stack stack-tight">
                <span>New Password</span>
                <input aria-label={`Reset password for ${resettingUser.username}`} type="password" value={resetPassword} onChange={(event) => setResetPassword(event.target.value)} />
              </label>
              <div className="row gap-sm end">
                <button type="button" className="secondary-button" disabled={busy} onClick={() => setResettingUser(null)}>
                  Cancel
                </button>
                <button type="button" disabled={busy || !resetPassword} onClick={() => resetMutation.mutate({ userId: resettingUser.id, value: resetPassword })}>
                  Reset Password
                </button>
              </div>
            </div>
          ) : confirmingTwoFactorReset ? (
            <div className="stack stack-tight">
              <p>Reset two-step sign-in for <strong>{confirmingTwoFactorReset.username}</strong>?</p>
              <p className="muted small-copy">Their authenticator app, recovery codes and trusted devices are removed. If this server requires two-step sign-in, they set up a new authenticator at their next sign-in.</p>
              <div className="row gap-sm end">
                <button type="button" className="secondary-button" disabled={busy} onClick={() => setConfirmingTwoFactorReset(null)}>
                  Cancel
                </button>
                <button type="button" className="danger-button" disabled={busy} onClick={() => twoFactorResetMutation.mutate(confirmingTwoFactorReset.id)}>
                  Confirm Reset
                </button>
              </div>
            </div>
          ) : confirmingDelete ? (
            <div className="stack stack-tight">
              <p className="error">Delete user <strong>{confirmingDelete.username}</strong> and all owned data?</p>
              <div className="row gap-sm end">
                <button type="button" className="secondary-button" disabled={busy} onClick={() => setConfirmingDelete(null)}>
                  Cancel
                </button>
                <button type="button" className="danger-button" disabled={busy} onClick={() => deleteMutation.mutate(confirmingDelete.id)}>
                  Confirm Delete User
                </button>
              </div>
            </div>
          ) : creating ? (
            <div className="stack stack-tight">
              <label className="stack stack-tight">
                <span>Username</span>
                <input aria-label="Admin create username" value={username} onChange={(event) => setUsername(event.target.value)} />
              </label>
              <label className="stack stack-tight">
                <span>Password</span>
                <input aria-label="Admin create password" type="password" value={password} onChange={(event) => setPassword(event.target.value)} />
              </label>
              <label className="stack stack-tight">
                <span>Email (optional)</span>
                <input aria-label="Admin create email" type="email" autoComplete="off" value={email} onChange={(event) => setEmail(event.target.value)} />
                <span className="muted small-copy">Saved as verified, so sign-in codes and account email reach it from the start. They can change it later in Options.</span>
              </label>
              <label className="stack stack-tight">
                <span>Role</span>
                <select aria-label="Admin create role" value={role} onChange={(event) => setRole(event.target.value as Role)}>
                  <option value="user">User</option>
                  <option value="admin">Admin</option>
                </select>
              </label>
              <div className="row gap-sm end">
                <button type="button" className="secondary-button" disabled={busy} onClick={() => setCreating(false)}>
                  Cancel
                </button>
                <button type="button" disabled={busy || !username.trim() || !password} onClick={() => createMutation.mutate({ username, password, role, ...(email.trim() ? { email: email.trim() } : {}) })}>
                  Create User
                </button>
              </div>
            </div>
          ) : invitesOpen ? (
            <InviteLinks onBack={() => { setInvitesOpen(false); void invalidateUsers(); }} />
          ) : viewingUser && viewingSessionId ? (
            <AdminTranscript
              username={viewingUser.username}
              detail={sessionDetailQuery.data}
              loading={sessionDetailQuery.isLoading}
              limit={transcriptLimit}
              onBack={() => setViewingSessionId(null)}
              onShowEarlier={() => setTranscriptLimit((limit) => limit + TRANSCRIPT_PAGE)}
            />
          ) : viewingUser ? (
            <AdminUserPage
              user={viewingUser}
              isSelf={viewingUser.id === currentUserId}
              sessions={sessionsQuery.data?.sessions ?? []}
              sessionsLoading={sessionsQuery.isLoading}
              busy={busy}
              confirmingRole={confirmingRoleId === viewingUser.id}
              twoFactorResetDone={twoFactorResetDone === viewingUser.username}
              onBack={() => {
                setViewingUserId(null);
                setConfirmingRoleId(null);
              }}
              onAskRole={() => setConfirmingRoleId(viewingUser.id)}
              onConfirmRole={() => { roleMutation.mutate({ userId: viewingUser.id, nextRole: viewingUser.role === "admin" ? "user" : "admin" }); setConfirmingRoleId(null); }}
              onCancelRole={() => setConfirmingRoleId(null)}
              onDefaultModel={(modelId) => defaultModelMutation.mutate({ userId: viewingUser.id, modelId })}
              onResetPassword={() => { setResettingUser(viewingUser); setResetPassword(""); }}
              onResetTwoFactor={() => { setTwoFactorResetDone(null); setConfirmingTwoFactorReset(viewingUser); }}
              onDelete={() => setConfirmingDelete(viewingUser)}
              onOpenSession={(sessionId) => { setViewingSessionId(sessionId); setTranscriptLimit(TRANSCRIPT_PAGE); }}
            />
          ) : (
            <>
              {twoFactorResetDone ? <p className="muted small-copy" role="status">Two-step sign-in was reset for {twoFactorResetDone}.</p> : null}
              {users.length ? (
                <ul className="admin-list">
                  {users.map((user) => (
                    <AdminUserRow
                      key={user.id}
                      user={user}
                      isSelf={user.id === currentUserId}
                      onOpen={(userId) => {
                        setViewingUserId(userId);
                        setViewingSessionId(null);
                        setConfirmingRoleId(null);
                      }}
                    />
                  ))}
                </ul>
              ) : null}
            </>
          )}
        </div>
    </Dialog>
  );
}
