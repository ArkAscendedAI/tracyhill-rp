import { useEffect } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";

import type { ApiJob, ApiJobKind, ApiJobListQuery, ApiJobOf } from "@tracyhill-rp/contracts";

import { awaitJob, followJob, isAbortError, listJobs, mergeJobList, upsertJob } from "./jobs";

/** One list of jobs: a kind and the target fields the list route filters on. */
export type ApiJobsQuery<K extends ApiJobKind> = ApiJobListQuery & { kind: K };

/** A cache write that refuses (false) once the account that started the request has signed out. */
export type CacheWrite = <TData>(queryKey: readonly unknown[], data: TData) => boolean;

/** The cache key of one list of jobs. */
export function apiJobsKey(query: ApiJobListQuery) {
  return [
    "api-jobs",
    query.kind ?? null,
    query.sessionId ?? null,
    query.messageId ?? null,
    query.campaignId ?? null,
  ] as const;
}

/** The list's read: the route's answer, with any newer read of a job the page already holds kept (mergeJobList). */
export function apiJobsQuery<K extends ApiJobKind>(queryClient: QueryClient, query: ApiJobsQuery<K>) {
  const queryKey = apiJobsKey(query);
  return {
    queryKey,
    queryFn: async ({ signal }: { signal: AbortSignal }) => mergeJobList(queryClient.getQueryData<ApiJobOf<K>[]>(queryKey), await listJobs(query, signal)),
  };
}

/** A read of one job (a follow's, a cancel's answer) goes into its list in place of an older read. */
export function recordJobRead<K extends ApiJobKind>(queryClient: QueryClient, query: ApiJobsQuery<K>, job: ApiJobOf<K>): void {
  queryClient.setQueryData<ApiJobOf<K>[]>(apiJobsKey(query), (current) => upsertJob(current ?? [], job));
}

/**
 * A job this page started: waited on in this tab (with what it gives back when it is taken in), put into its list at
 * once, and the list read again, which also replaces a read already on its way from before the start.
 */
export function recordStartedJob<K extends ApiJobKind>(
  queryClient: QueryClient,
  write: CacheWrite,
  query: ApiJobsQuery<K>,
  job: ApiJobOf<K>,
  payload?: unknown,
): void {
  const queryKey = apiJobsKey(query);
  if (!write(queryKey, upsertJob(queryClient.getQueryData<ApiJobOf<K>[]>(queryKey) ?? [], job))) return;
  awaitJob(job, { started: true, payload });
  void queryClient.invalidateQueries({ queryKey });
}

/**
 * The account's jobs of one kind on one target, running or ended in the last ten minutes, read when a page shows them,
 * so a running job or a result is found again after the page was left or reloaded. While the page shows them, each
 * running job is read every second (followJob), and each read replaces it in the list; leaving the page stops the
 * reads, never the jobs. Every running job in the list is waited on in this tab (awaitJob), so the page takes its end
 * in once (takeEndedJob). Call it once per list; other parts of the page read the same list with useApiJobsSelect.
 */
export function useApiJobs<K extends ApiJobKind>(query: ApiJobsQuery<K>, enabled: boolean) {
  const queryClient = useQueryClient();
  const options = apiJobsQuery(queryClient, query);
  const list = useQuery({ ...options, enabled });
  const jobs = list.data;
  const running = (jobs ?? []).filter((job) => job.state === "running").map((job) => job.id).join(" ");
  const keyText = JSON.stringify(options.queryKey);

  useEffect(() => {
    for (const job of jobs ?? []) if (job.state === "running") awaitJob(job);
  }, [jobs]);

  useEffect(() => {
    if (!enabled || !running) return;
    const controller = new AbortController();
    followListedJobs(queryClient, JSON.parse(keyText) as unknown[], running.split(" "), controller.signal);
    return () => controller.abort();
  }, [enabled, running, keyText, queryClient]);

  return list;
}

/**
 * Follows the running jobs `ids` of a cached list until each ends or the signal aborts, writing each read into the
 * list. A job the server no longer answers for (gone, or the account signed out) leaves at the list's next read.
 */
export function followListedJobs(queryClient: QueryClient, queryKey: readonly unknown[], ids: readonly string[], signal: AbortSignal): void {
  for (const id of ids) {
    const job = queryClient.getQueryData<ApiJob[]>(queryKey)?.find((candidate) => candidate.id === id);
    if (!job || job.state !== "running") continue;
    followJob(job, {
      signal,
      onUpdate: (next) => { queryClient.setQueryData<ApiJob[]>(queryKey, (current) => upsertJob(current ?? [], next)); },
    }).catch((error: unknown) => {
      if (!isAbortError(error)) void queryClient.invalidateQueries({ queryKey });
    });
  }
}

/** A slice of a list of jobs that useApiJobs reads elsewhere on the page; it never fetches. */
export function useApiJobsSelect<K extends ApiJobKind, T>(query: ApiJobsQuery<K>, select: (jobs: ApiJobOf<K>[]) => T) {
  const queryClient = useQueryClient();
  return useQuery({ ...apiJobsQuery(queryClient, query), enabled: false, select });
}
