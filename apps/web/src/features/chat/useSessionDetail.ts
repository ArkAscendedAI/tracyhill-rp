import { useQuery, type QueryClient } from "@tanstack/react-query";

import { getSessionDetail } from "./chatApi";

export function useSessionDetail(sessionId: string | null) {
  return useQuery({
    queryKey: ["session-detail", sessionId],
    queryFn: () => getSessionDetail(sessionId!),
    enabled: Boolean(sessionId),
    // The transcript can be multiple MB; without a staleTime, every window-focus
    // refetched the whole thing constantly. The chat surface fires an explicit
    // invalidation after every send/edit/truncate/scene-resolution, so a 30s
    // staleTime keeps focus-refetches off the hot path without going stale in use.
    staleTime: 30_000,
  });
}

/**
 * Puts a mutation's answer (an edit, a delete, a cut, a variant switch) in the transcript's cache. A read still in
 * flight saw the transcript before the mutation, so it is cancelled first; otherwise it would land after the answer
 * and show the old rows until the next read. `stillCurrent` is asked after the cancel: a newer mutation's answer wins.
 */
export async function installSessionDetail<T>(queryClient: QueryClient, sessionId: string, next: T, stillCurrent: () => boolean = () => true) {
  await queryClient.cancelQueries({ queryKey: ["session-detail", sessionId] });
  if (!stillCurrent()) return false;
  queryClient.setQueryData(["session-detail", sessionId], next);
  return true;
}
