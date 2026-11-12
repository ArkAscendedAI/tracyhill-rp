import { useQuery } from "@tanstack/react-query";

import { adminStorageResponseSchema, type AdminStorageResponse } from "@tracyhill-rp/contracts";

import { getAdminStorage } from "./adminApi";
import { Dialog } from "../../shared/ui/Dialog";

/** The storage figures, read through their contract. */
export async function readStorage(): Promise<AdminStorageResponse> {
  return adminStorageResponseSchema.parse(await getAdminStorage());
}

type AdminStorageDialogProps = {
  open: boolean;
  onClose: () => void;
};

export function AdminStorageDialog({ open, onClose }: AdminStorageDialogProps) {
  const storageQuery = useQuery({
    queryKey: ["admin-storage"],
    queryFn: readStorage,
    enabled: open,
  });

  if (!open) return null;

  const busy = storageQuery.isLoading;
  const data = storageQuery.data;
  const lowSpace = data ? data.diskTotal > 0 && data.diskFree / data.diskTotal < 0.1 : false;
  // A server that could not read the disk says so (`diskRead: false`) and sends zeros; older servers send no flag.
  const diskUnread = (data as { diskRead?: unknown } | undefined)?.diskRead === false;

  return (
    <Dialog open onClose={onClose} label="Storage" eyebrow="Admin" title="Storage" icon="database" size="md" closeDisabled={busy}>
        <div className="stack stack-tight">
          {storageQuery.isLoading ? <p className="muted small-copy">Loading storage stats…</p> : null}
          {storageQuery.error ? <p className="error">{storageQuery.error.message}</p> : null}
          {data ? (
            <div className="stack stack-tight">
              <div className="stack stack-tight" style={{ fontFamily: "'JetBrains Mono', monospace", fontSize: 12 }}>
                {diskUnread ? <p className="error small-copy">Disk figures could not be read.</p> : <>
                  <div className="section-head"><span className="muted">Disk Total</span><span>{formatGiB(data.diskTotal)}</span></div>
                  <div className="section-head"><span className="muted">Disk Used</span><span style={{ color: lowSpace ? "var(--red)" : undefined }}>{formatGiB(data.diskUsed)} ({formatPercent(data.diskUsed, data.diskTotal)})</span></div>
                  <div className="section-head"><span className="muted">Disk Free</span><span style={{ color: lowSpace ? "var(--red)" : "var(--green)" }}>{formatGiB(data.diskFree)}</span></div>
                </>}
                <div className="section-head"><span className="muted">User Data</span><span>{formatMiB(data.dataDir.users)}</span></div>
                <div className="section-head"><span className="muted">Data Total</span><span>{formatMiB(data.dataDir.total)}</span></div>
              </div>
            </div>
          ) : null}
          <div className="row gap-sm end wrap-row">
            <button type="button" className="secondary-button" disabled={busy} onClick={() => storageQuery.refetch()}>
              Refresh
            </button>
            <button type="button" className="secondary-button" disabled={busy} onClick={onClose}>
              Close
            </button>
          </div>
        </div>
    </Dialog>
  );
}

function formatGiB(value: number) {
  return `${(value / 1073741824).toFixed(2)} GB`;
}

function formatMiB(value: number) {
  return `${(value / 1048576).toFixed(1)} MB`;
}

function formatPercent(value: number, total: number) {
  if (!total) return "0.0%";
  return `${((value / total) * 100).toFixed(1)}%`;
}
