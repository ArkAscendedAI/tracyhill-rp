import { QueryError } from "../../shared/ui/QueryError";
import { useEffect, useRef, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { createUserScopedCacheWriter } from "../auth/authCache";

import { getClaudeCodeDoctor, listClaudeCodeMemory, readClaudeCodeMemory, writeClaudeCodeMemory } from "./claudeCodeApi";
import { useCodingBackend } from "./backend";
import { Icon } from "../../shared/ui/Icon";
import { Dialog } from "../../shared/ui/Dialog";
import { ApiError } from "../../shared/api/client";

// ─── Doctor modal ────────────────────────────────────────────────────────────

export function DoctorModal({ sessionId, open, onClose }: { sessionId: string | null; open: boolean; onClose: () => void }) {
  const { apiBase, id } = useCodingBackend();
  const q = useQuery({
    queryKey: [`${id}-doctor`, sessionId],
    queryFn: () => getClaudeCodeDoctor(apiBase, sessionId!),
    enabled: !!sessionId && open,
  });

  if (!open) return null;

  const d = q.data;

  return (
    <div className="ccp-modal-backdrop" onClick={onClose}>
      <div className="ccp-modal ccp-modal-doctor" onClick={(e) => e.stopPropagation()}>
        <div className="ccp-modal-head">
          <span className="ccp-modal-title"><Icon name="stethoscope" size={14} /> Session Doctor</span>
          <button type="button" className="ccp-modal-close" onClick={onClose}><Icon name="x" size={16} /></button>
        </div>
        <div className="ccp-modal-body">
          {!sessionId ? <div className="ccp-modal-muted">No active session.</div> : null}
          {q.isLoading ? <div className="ccp-modal-muted">Loading…</div> : null}
          {q.error ? <div className="ccp-modal-error">{q.error.message}</div> : null}
          {d ? (
            <dl className="ccp-doctor-grid">
              <dt>Session ID</dt><dd>{d.sessionId}</dd>
              <dt>Status</dt><dd>{d.status ?? "—"}</dd>
              <dt>Mode</dt><dd>{d.mode ?? "—"}</dd>
              <dt>Permission Mode</dt><dd>{d.permissionMode}</dd>
              <dt>Model</dt><dd>{d.model ?? "—"}</dd>
              <dt>Effort</dt><dd>{d.effort ?? "—"}</dd>
              <dt>Thinking</dt><dd>{d.thinking ?? "—"}</dd>
              <dt>CWD</dt><dd><code>{d.cwd}</code></dd>
              <dt>Additional dirs</dt><dd><code>{d.additionalDirectories.join(", ")}</code></dd>
              <dt>Disallowed tools</dt><dd><code>{d.disallowedTools?.length ? d.disallowedTools.join(", ") : "(none)"}</code></dd>
              <dt>Research-allowed</dt><dd><code>{d.researchAllowedTools.join(", ")}</code></dd>
              <dt>SDK version</dt><dd>{d.sdkVersion}</dd>
              <dt>Started</dt><dd>{d.startedAt ?? "—"}</dd>
              <dt>Last event</dt><dd>{d.lastEventAt ? new Date(d.lastEventAt).toLocaleString() : "—"}</dd>
              <dt>Event count</dt><dd>{d.eventCount ?? 0}</dd>
              <dt>Subscribers</dt><dd>{d.subscribers}</dd>
              <dt>Pinned</dt><dd>{d.pinned ? "yes" : "no"}</dd>
              {d.title ? (<><dt>Title</dt><dd>{d.title}</dd></>) : null}
              {d.lastError ? (<><dt>Last error</dt><dd className="ccp-doctor-err">{d.lastError}</dd></>) : null}
            </dl>
          ) : null}
        </div>
      </div>
    </div>
  );
}

// ─── Memory modal ────────────────────────────────────────────────────────────

// The person's edit of one file: its text and the hash of the file it was
// written over (the read's `sha256`; null from a service that sends none).
type MemoryEdit = { path: string; text: string; baseSha: string | null };
// Where a leave confirmed over unsaved edits goes: the modal closes, or another file opens.
type MemoryLeave = { kind: "close" } | { kind: "select"; path: string };

export const MEMORY_CHANGED_NOTICE = "This file changed since you opened it.";

/** Whether the file as last read is no longer the one the edit was written over. */
export function memoryFileChanged(edit: MemoryEdit | null, read: { sha256?: string } | undefined): boolean {
  if (!edit || !read?.sha256 || edit.baseSha == null) return false;
  return read.sha256 !== edit.baseSha;
}

export function MemoryModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { apiBase, id } = useCodingBackend();
  const queryClient = useQueryClient();
  const cacheUserQuery = createUserScopedCacheWriter(queryClient);
  const listQuery = useQuery({ queryKey: [`${id}-memory-list`], queryFn: () => listClaudeCodeMemory(apiBase), enabled: open });
  const [selected, setSelected] = useState<string | null>(null);
  // Null while the person has not typed: the editor then shows the file as read.
  const [edit, setEdit] = useState<MemoryEdit | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [pendingLeave, setPendingLeave] = useState<MemoryLeave | null>(null);
  const draftGenerationRef = useRef(0);

  const readQuery = useQuery({
    queryKey: [`${id}-memory-read`, selected],
    queryFn: () => readClaudeCodeMemory(apiBase, selected!),
    enabled: !!selected && open,
  });

  useEffect(() => {
    if (!open) { draftGenerationRef.current += 1; setSelected(null); setEdit(null); setSaveError(null); setPendingLeave(null); }
  }, [open]);

  const writeMut = useMutation({
    meta: { inlineError: true },
    mutationFn: ({ generation: _generation, ...payload }: Parameters<typeof writeClaudeCodeMemory>[1] & { generation: number }) => writeClaudeCodeMemory(apiBase, payload),
    onSuccess: async (result, submitted) => {
      cacheUserQuery([`${id}-memory-read`, submitted.path], { path: submitted.path, content: submitted.content, sha256: result.sha256 });
      if (draftGenerationRef.current === submitted.generation) setEdit(null);
      else setEdit((current) => (current && current.path === submitted.path ? { ...current, baseSha: result.sha256 ?? null } : current));
      setSaving(false); setSaveError(null);
      await queryClient.invalidateQueries({ queryKey: [`${id}-memory-list`] });
      await queryClient.invalidateQueries({ queryKey: [`${id}-memory-read`, submitted.path] });
    },
    onError: async (e: Error, submitted) => {
      setSaving(false);
      if (e instanceof ApiError && e.status === 409) {
        // The file moved under the draft: keep the draft and re-read the file,
        // whose newer text then shows beside it.
        setSaveError(MEMORY_CHANGED_NOTICE);
        await queryClient.invalidateQueries({ queryKey: [`${id}-memory-read`, submitted.path] });
        return;
      }
      setSaveError(e.message);
    },
  });

  if (!open) return null;

  const read = readQuery.data;
  const dirtyEdit = edit && edit.path === selected ? edit : null;
  const dirty = dirtyEdit != null;
  const draft = dirtyEdit ? dirtyEdit.text : read?.content ?? null;
  const changed = memoryFileChanged(dirtyEdit, read);

  const leave = (next: MemoryLeave) => {
    setPendingLeave(null);
    if (next.kind === "close") { onClose(); return; }
    draftGenerationRef.current += 1; setSelected(next.path); setEdit(null); setSaveError(null);
  };
  // Closing or opening another file over unsaved edits asks first.
  const requestLeave = (next: MemoryLeave) => {
    if (dirty) { setPendingLeave(next); return; }
    leave(next);
  };

  const save = () => {
    if (!selected || !dirtyEdit || saving) return;
    setSaving(true); setSaveError(null);
    writeMut.mutate({ path: selected, content: dirtyEdit.text, ...(dirtyEdit.baseSha ? { baseSha256: dirtyEdit.baseSha } : {}), generation: draftGenerationRef.current });
  };

  const selectedName = listQuery.data?.files.find((f) => f.path === selected)?.name ?? selected ?? "";

  return (
    <>
      <div className="ccp-modal-backdrop" onClick={() => requestLeave({ kind: "close" })}>
        <div className="ccp-modal ccp-modal-memory" onClick={(e) => e.stopPropagation()}>
          <div className="ccp-modal-head">
            <span className="ccp-modal-title"><Icon name="book" size={14} /> Memory Files</span>
            <button type="button" className="ccp-modal-close" aria-label="Close" onClick={() => requestLeave({ kind: "close" })}><Icon name="x" size={16} /></button>
          </div>
          <div className="ccp-modal-body ccp-memory-body">
            <div className="ccp-memory-list">
              <QueryError query={listQuery} label="Unable to load memory files" />
              {listQuery.isLoading ? <div className="ccp-modal-muted">Loading…</div> : null}
              {listQuery.data?.files.map((f) => (
                <button
                  key={f.path}
                  type="button"
                  className={`ccp-memory-row ${selected === f.path ? "is-sel" : ""}`}
                  onClick={() => { if (selected === f.path) return; requestLeave({ kind: "select", path: f.path }); }}
                >
                  <div className="ccp-memory-name">{f.name}</div>
                  <div className="ccp-memory-path">{f.path.replace(/^\/home\/[^/]+\//, "~/")}</div>
                  <div className="ccp-memory-size">{f.size} bytes</div>
                </button>
              ))}
              {listQuery.isSuccess && !listQuery.data?.files.length ? <div className="ccp-modal-muted">No memory files found.</div> : null}
            </div>
            <div className="ccp-memory-editor">
              {selected ? <QueryError query={readQuery} label="Unable to read memory file" /> : null}
              {!selected ? <div className="ccp-modal-muted">Select a file to view/edit.</div> : null}
              {selected && readQuery.isLoading ? <div className="ccp-modal-muted">Loading…</div> : null}
              {selected && draft != null ? (
                <>
                  <div className="ccp-memory-editor-head">
                    <code>{selected}</code>
                    {dirty ? <span className="ccp-memory-dirty">• unsaved</span> : null}
                    <span className="ccp-memory-editor-spacer" />
                    <button type="button" className="ccp-memory-save" disabled={!dirty || saving} onClick={save}>
                      {saving ? "Saving…" : "Save"}
                    </button>
                  </div>
                  {saveError && !(changed && saveError === MEMORY_CHANGED_NOTICE) ? <div className="ccp-modal-error">{saveError}</div> : null}
                  {changed && read && dirtyEdit ? (
                    <div className="ccp-memory-conflict" role="alert">
                      <div className="ccp-modal-error">{MEMORY_CHANGED_NOTICE} Its current text is below your edits.</div>
                      <div className="ccp-memory-conflict-actions">
                        <button type="button" className="secondary-button" onClick={() => { draftGenerationRef.current += 1; setEdit(null); setSaveError(null); }}>Reload</button>
                        <button type="button" className="secondary-button" onClick={() => { setEdit({ ...dirtyEdit, baseSha: read.sha256 ?? null }); setSaveError(null); }}>Keep mine</button>
                      </div>
                    </div>
                  ) : null}
                  <textarea
                    className="ccp-memory-textarea"
                    aria-label="Memory file text"
                    value={draft}
                    onChange={(e) => {
                      draftGenerationRef.current += 1;
                      const text = e.target.value;
                      setEdit((current) => (current && current.path === selected ? { ...current, text } : { path: selected, text, baseSha: read?.sha256 ?? null }));
                    }}
                    spellCheck={false}
                  />
                  {changed && read ? <textarea className="ccp-memory-textarea ccp-memory-current" aria-label="The file's current text" value={read.content} readOnly spellCheck={false} /> : null}
                </>
              ) : null}
            </div>
          </div>
        </div>
      </div>
      <Dialog
        open={pendingLeave != null}
        onClose={() => setPendingLeave(null)}
        label="Discard unsaved changes"
        title="Discard unsaved changes"
        icon="alert"
        size="sm"
        zIndex={2500}
        footer={<>
          <button type="button" className="secondary-button" onClick={() => setPendingLeave(null)}>Keep editing</button>
          <button type="button" className="danger-button" onClick={() => { if (pendingLeave) leave(pendingLeave); }}>Discard</button>
        </>}
      >
        <p className="muted">Discard your unsaved changes to {selectedName}?</p>
      </Dialog>
    </>
  );
}
