import "express-session";

declare module "express-session" {
  interface SessionData {
    userId?: string;
    role?: "admin" | "user";
    /** When this session signed in (epoch ms): it ends at the first sign-out hour after it is a week old. */
    signedInAt?: number;
    /** The session's expiry (epoch ms), kept so a request sent while the person is away can leave it unchanged. */
    expiresAt?: number;
  }
}
