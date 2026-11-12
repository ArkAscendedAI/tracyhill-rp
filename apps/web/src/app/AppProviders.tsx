import type { PropsWithChildren } from "react";
import { MutationCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { IconSprite } from "../shared/ui/iconSprite";
import { ToastProvider } from "../shared/ui/Toast";
import { reportMutationError } from "./mutationErrors";

// Global mutation-error layer: every failed mutation is said in a toast instead of failing silently (it runs in
// addition to a mutation's own onError). A form that prints its own error marks its mutation
// `meta: { inlineError: true }` so the message is not shown twice; a lapsed sign-in is left to the re-login overlay.
const mutationCache = new MutationCache({
  onError: (error, _variables, _context, mutation) => reportMutationError(error, mutation.meta),
});

const queryClient = new QueryClient({ mutationCache });

export function AppProviders({ children }: PropsWithChildren) {
  return (
    <QueryClientProvider client={queryClient}>
      <IconSprite />
      <ToastProvider>{children}</ToastProvider>
    </QueryClientProvider>
  );
}
