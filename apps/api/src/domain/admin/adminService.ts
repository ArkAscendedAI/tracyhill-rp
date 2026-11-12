import fs from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";

import type {
  AdminDeleteUserResponse,
  AdminResetUserPasswordRequest,
  AdminResetUserPasswordResponse,
  AdminUpdateUserDefaultModelRequest,
  AdminUpdateUserDefaultModelResponse,
  AdminUpdateUserRoleRequest,
  AdminUpdateUserRoleResponse,
  AdminUser,
  AdminUserSessionDetailResponse,
  AdminUserSessionsResponse,
  AdminUsersResponse,
  CreateAdminUserRequest,
  CreateAdminUserResponse,
  MessageRole,
} from "@tracyhill-rp/contracts";
import { getChatModel } from "@tracyhill-rp/model-catalog";

import { HttpError } from "../../lib/httpError";
import { createId } from "../../lib/ids";
import { hashPassword, validateEmail, validatePassword, validateUsername } from "../../lib/password";
import { MessageRepository } from "../chat/messageRepository";
import { ProviderKeyRepository } from "../providerKeys/providerKeyRepository";
import { PROVIDER_IDS, SERVER_MANAGED_PROVIDERS } from "../providerKeys/providerKeyService";
import { UserRepository, type UserCampaignCascade } from "../users/userRepository";
import { SessionRepository } from "../workspace/sessionRepository";
import { UserPreferencesRepository } from "../workspace/userPreferencesRepository";
import type { SqliteSessionStore } from "../../services/sqliteSessionStore";

export class AdminService {
  constructor(
    private readonly users: UserRepository,
    private readonly preferences: UserPreferencesRepository,
    private readonly sessions: SessionRepository,
    private readonly messages: MessageRepository,
    private readonly providerKeys: ProviderKeyRepository,
    private readonly dbFile: string,
    private readonly sessionStore?: SqliteSessionStore,
    // Same campaign-service cascade the self-delete path uses.
    private readonly deleteUserCampaigns?: UserCampaignCascade,
    // Subscription runner homes go with the user (best effort, asynchronous).
    private readonly disconnectSubscriptions?: (userId: string) => Promise<void>,
  ) {}

  getStorage() {
    // The disk read is the one that holds the data folder.
    const disk = readDiskStats(path.dirname(this.dbFile));
    const users = [this.dbFile, `${this.dbFile}-wal`, `${this.dbFile}-shm`].reduce((sum, filePath) => sum + readFileSize(filePath), 0);
    return {
      diskTotal: disk.diskTotal,
      diskUsed: disk.diskUsed,
      diskFree: disk.diskFree,
      diskRead: disk.diskRead,
      dataDir: {
        users,
        total: users,
      },
    };
  }

  listUsers(): AdminUsersResponse {
    return {
      users: this.users.listAll().sort((left, right) => left.username.localeCompare(right.username)).map((user) => this.toAdminUser(user.id)),
    };
  }

  async createUser(input: CreateAdminUserRequest): Promise<CreateAdminUserResponse> {
    const username = input.username.trim();
    const usernameError = validateUsername(username);
    if (usernameError) throw new HttpError(400, usernameError);
    const passwordError = validatePassword(input.password);
    if (passwordError) throw new HttpError(400, passwordError);
    if (this.users.findByUsername(username)) throw new HttpError(409, "Username already exists");
    // Optional email: without one an admin-created account could never
    // get MFA or use the staged self-delete, and no route existed to add one.
    const email = input.email?.trim().toLowerCase() || null;
    if (email) {
      const emailError = validateEmail(email);
      if (emailError) throw new HttpError(400, emailError);
      if (this.users.findByEmail(email)) throw new HttpError(409, "An account with this email already exists");
    }
    const now = new Date().toISOString();
    const id = createId();
    this.users.createUser({
      id,
      username,
      email,
      // The admin vouches for the address; the user can re-verify another one
      // through POST /api/account/email at any time.
      emailVerified: email ? 1 : 0,
      agreedToTerms: 0,
      trustedDevices: "[]",
      role: input.role,
      passwordHash: await hashPassword(input.password),
      createdAt: now,
      updatedAt: now,
    });
    this.preferences.ensureForUser(id, now);
    return {
      ok: true,
      user: this.toAdminUser(id),
    };
  }

  deleteUser(actorUserId: string, targetUserId: string): AdminDeleteUserResponse {
    if (actorUserId === targetUserId) throw new HttpError(400, "Cannot delete your own account");
    const user = this.users.findById(targetUserId);
    if (!user) throw new HttpError(404, "User not found");
    if (user.role === "admin" && this.users.countAdmins() <= 1) throw new HttpError(400, "Cannot delete the last admin account");
    void this.disconnectSubscriptions?.(targetUserId).catch(() => undefined);
    this.users.deleteAccount(targetUserId, this.deleteUserCampaigns);
    // Invalidate any active HTTP sessions for the deleted user. Stored as JSON
    // in http_sessions.sess, so we scan via the session store rather than the
    // userRepository transaction.
    try { this.sessionStore?.destroyByUserId(targetUserId); } catch { /* best effort */ }
    return { ok: true };
  }

  async resetUserPassword(targetUserId: string, input: AdminResetUserPasswordRequest): Promise<AdminResetUserPasswordResponse> {
    const passwordError = validatePassword(input.password);
    if (passwordError) throw new HttpError(400, passwordError);
    const user = this.users.findById(targetUserId);
    if (!user) throw new HttpError(404, "User not found");
    this.users.updatePasswordHash(targetUserId, await hashPassword(input.password), new Date().toISOString());
    // An admin reset is usually a compromise response: kill the target's live
    // sessions and MFA-bypassing trusted devices (both used to stay valid).
    try { this.sessionStore?.destroyByUserId(targetUserId); } catch { /* best effort */ }
    this.users.updateTrustedDevices(targetUserId, "[]", new Date().toISOString());
    return { ok: true };
  }

  updateUserRole(actorUserId: string, targetUserId: string, input: AdminUpdateUserRoleRequest): AdminUpdateUserRoleResponse {
    if (actorUserId === targetUserId) throw new HttpError(400, "Cannot change your own role");
    const user = this.users.findById(targetUserId);
    if (!user) throw new HttpError(404, "User not found");
    if (user.role === "admin" && input.role !== "admin" && this.users.countAdmins() <= 1) throw new HttpError(400, "Cannot demote the last admin account");
    this.users.updateRole(targetUserId, input.role, new Date().toISOString());
    return {
      ok: true,
      user: this.toAdminUser(targetUserId),
    };
  }

  /** The model the account's new sessions start on: a catalog chat model, or null for the server's rule. */
  updateUserDefaultModel(targetUserId: string, input: AdminUpdateUserDefaultModelRequest): AdminUpdateUserDefaultModelResponse {
    const user = this.users.findById(targetUserId);
    if (!user) throw new HttpError(404, "User not found");
    if (input.modelId !== null && !getChatModel(input.modelId)) throw new HttpError(400, `Unknown chat model: ${input.modelId}`);
    this.users.updateDefaultModel(targetUserId, input.modelId, new Date().toISOString());
    return {
      ok: true,
      user: this.toAdminUser(targetUserId),
    };
  }

  listUserSessions(targetUserId: string): AdminUserSessionsResponse {
    const user = this.users.findById(targetUserId);
    if (!user) throw new HttpError(404, "User not found");
    return {
      username: user.username,
      sessions: this.sessions.listForUser(targetUserId).map((session) => ({
        id: session.id,
        name: session.name,
        modelId: session.modelId,
        messageCount: session.messageCount,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        deletedAt: session.deletedAt,
        campaignId: session.campaignId,
        lastMessageAt: session.lastMessageAt,
      })),
    };
  }

  getUserSessionDetail(targetUserId: string, sessionId: string): AdminUserSessionDetailResponse {
    const user = this.users.findById(targetUserId);
    if (!user) throw new HttpError(404, "User not found");
    const session = this.sessions.findById(targetUserId, sessionId);
    if (!session) throw new HttpError(404, "Session not found");
    return {
      username: user.username,
      session: {
        id: session.id,
        name: session.name,
        modelId: session.modelId,
        messageCount: session.messageCount,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        deletedAt: session.deletedAt,
        campaignId: session.campaignId,
        lastMessageAt: session.lastMessageAt,
      },
      messages: this.messages.listForSession(targetUserId, sessionId).map((message) => ({
        id: message.id,
        role: message.role as MessageRole,
        content: message.content,
        createdAt: message.createdAt,
      })),
    };
  }

  private toAdminUser(userId: string): AdminUser {
    const user = this.users.findById(userId);
    if (!user) throw new HttpError(404, "User not found");
    const keys = this.providerKeys.listByUser(userId);
    return {
      id: user.id,
      username: user.username,
      role: user.role as "admin" | "user",
      createdAt: user.createdAt,
      sessionCount: this.sessions.listForUser(userId).length,
      defaultModelId: user.defaultModelId ?? null,
      // Per-USER key indicators. Single-sourced with providerKeyService's
      // SERVER_MANAGED_PROVIDERS: bridge providers never have per-user keys,
      // so they report false here without a second hand-maintained list.
      providerKeys: Object.fromEntries(
        PROVIDER_IDS.map((provider) => [provider, !SERVER_MANAGED_PROVIDERS.has(provider) && keys.some((key) => key.provider === provider)]),
      ) as AdminUser["providerKeys"],
    };
  }
}

function readFileSize(filePath: string) {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

/** The disk holding `targetPath`, in bytes; `diskRead` false (and zeros) when `df` cannot report it. */
export function readDiskStats(targetPath: string) {
  const unread = { diskTotal: 0, diskUsed: 0, diskFree: 0, diskRead: false };
  try {
    const output = execFileSync("df", ["-B1", targetPath], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const lines = output.trim().split("\n");
    if (lines.length < 2) return unread;
    const parts = lines[1]?.trim().split(/\s+/) ?? [];
    const diskTotal = Number(parts[1]) || 0;
    if (diskTotal <= 0) return unread;
    return {
      diskTotal,
      diskUsed: Number(parts[2]) || 0,
      diskFree: Number(parts[3]) || 0,
      diskRead: true,
    };
  } catch {
    return unread;
  }
}
