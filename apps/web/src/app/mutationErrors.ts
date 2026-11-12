import { ApiError } from "../shared/api/client";
import { emitGlobalToast } from "../shared/ui/globalToast";

/** `meta.inlineError`: the mutation's form shows its own failure, so the global toast stays quiet for it. */
export type AppMutationMeta = { inlineError?: boolean };

declare module "@tanstack/react-query" {
  interface Register {
    mutationMeta: AppMutationMeta;
  }
}

/**
 * The global mutation-error layer: a failed mutation is said in a toast, so none fails silently, except a lapsed
 * sign-in (the re-login overlay says that) and a mutation marked `meta: { inlineError: true }`, whose form prints the
 * message itself and would otherwise show it twice.
 */
export function reportMutationError(error: unknown, meta: AppMutationMeta | undefined, emit: (message: string) => void = (message) => emitGlobalToast(message, "error")) {
  if (meta?.inlineError) return;
  if (error instanceof ApiError && error.authInvalidated) return;
  emit(error instanceof Error ? error.message : "Request failed");
}
