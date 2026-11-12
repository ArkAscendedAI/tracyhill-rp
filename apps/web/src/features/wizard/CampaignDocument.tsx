import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";

import { WIZARD_DOCUMENT_SECTIONS, type WizardDocumentResponse, type WizardDocumentSectionKey } from "@tracyhill-rp/contracts";

import { AutoTextarea } from "../../shared/ui/AutoTextarea";
import { Dialog } from "../../shared/ui/Dialog";
import { updateWizardDocument } from "./wizardApi";
import { changedSections, documentDrafts, editingAfterSave, rewrittenSince, sectionMark, sectionStamp, type DocumentDrafts } from "./wizardDocumentView";
import "../../styles/feature-wizard.css";

/**
 * A wizard session's campaign document: every section to read and edit, and the web lookups with their results. On a
 * wide window it sits beside the conversation (`docked`), and narrower it opens as a dialog; one component holds the
 * edits in both, so a resize keeps them. A section the person is not editing follows the document as the interview
 * updates it, one the interview rewrites while they edit it says so, and hiding the document with unsaved edits asks
 * first.
 */
export function CampaignDocument({ sessionId, response, docked, shown, onHide }: {
  sessionId: string;
  response: WizardDocumentResponse | undefined;
  docked: boolean;
  shown: boolean;
  onHide: () => void;
}) {
  const queryClient = useQueryClient();
  const [drafts, setDrafts] = useState<DocumentDrafts>(() => documentDrafts(response?.document));
  // The sections being edited, each with its stored time when the edit began.
  const [editing, setEditing] = useState<Partial<Record<WizardDocumentSectionKey, string | null>>>({});
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const doc = response?.document;
  const changed = useMemo(() => changedSections(doc, drafts), [doc, drafts]);
  const dirty = Object.keys(changed).length > 0;

  // A section the person is not editing shows the document's current text.
  useEffect(() => {
    const stored = documentDrafts(doc);
    setDrafts((current) => {
      const next = { ...current };
      for (const section of WIZARD_DOCUMENT_SECTIONS) if (!(section.key in editing)) next[section.key] = stored[section.key];
      return next;
    });
  }, [doc, editing]);

  // The drafts as they stand when a save answers (typing may have gone on while it ran).
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const save = useMutation({
    meta: { inlineError: true },
    mutationFn: (sent: typeof changed) => updateWizardDocument(sessionId, { sections: sent }),
    onSuccess: (next, sent) => {
      queryClient.setQueryData(["wizard-document", sessionId], next);
      setEditing((current) => editingAfterSave(current, sent, draftsRef.current, next.document));
    },
  });

  const stopEditing = (key: WizardDocumentSectionKey) => setEditing((current) => {
    const next = { ...current };
    delete next[key];
    return next;
  });
  const requestHide = () => {
    if (dirty) setConfirmingDiscard(true);
    else onHide();
  };
  const discardAndHide = () => {
    setConfirmingDiscard(false);
    setEditing({});
    onHide();
  };

  const actions = confirmingDiscard ? (
    <div className="row gap-sm wizard-document-footer">
      <span className="small-copy">Discard your unsaved edits?</span>
      <button type="button" className="secondary-button" onClick={() => setConfirmingDiscard(false)}>Keep editing</button>
      <button type="button" className="danger-button" onClick={discardAndHide}>Discard</button>
    </div>
  ) : (
    <div className="row gap-sm wizard-document-footer">
      {dirty ? <span className="muted small-copy">Unsaved edits. The interview and Generate Campaign read the saved document.</span> : null}
      <button type="button" onClick={() => save.mutate(changed)} disabled={!dirty || save.isPending}>{save.isPending ? "Saving…" : "Save"}</button>
      <button type="button" className="secondary-button" onClick={requestHide}>{docked ? "Hide" : "Close"}</button>
    </div>
  );

  const lookups = doc?.lookups ?? [];
  const body = (
    <div className="stack">
      <p className="muted small-copy">
        The campaign as the interview has agreed it so far, updated after each answer. Generate Campaign builds the
        campaign from it. A section you edit is marked as yours, and the interview keeps your words.
      </p>
      {response && !response.ready ? <p className="small-copy">Still to fill in before Generate Campaign: {response.missing.join(", ")}.</p> : null}
      {WIZARD_DOCUMENT_SECTIONS.map((section) => {
        const isEditing = section.key in editing;
        const rewritten = isEditing && rewrittenSince(doc, section.key, editing[section.key] ?? null);
        return (
          <div key={section.key} className="stack stack-tight wizard-document-section">
            <span className="wizard-document-heading">
              <strong>{section.title}</strong>
              {section.required ? <span className="muted small-copy">Required</span> : null}
              <span className="muted small-copy">{isEditing ? "Editing" : sectionMark(doc, section.key)}</span>
            </span>
            {rewritten ? (
              <span className="row gap-sm wizard-document-rewritten">
                <span className="small-copy">The interview rewrote this section while you were editing it. Saving keeps your text.</span>
                <button type="button" className="secondary-button" onClick={() => stopEditing(section.key)}>Use the interview's text</button>
              </span>
            ) : null}
            <AutoTextarea
              aria-label={`Campaign document: ${section.title}`}
              className="wizard-document-textarea"
              minRows={2}
              maxRows={16}
              value={drafts[section.key]}
              onChange={(event) => {
                const value = event.target.value;
                setDrafts((current) => ({ ...current, [section.key]: value }));
                if (!isEditing) setEditing((current) => ({ ...current, [section.key]: sectionStamp(doc, section.key) }));
              }}
            />
          </div>
        );
      })}
      <section className="stack stack-tight wizard-document-lookups" aria-label="Lookups">
        <strong>Lookups</strong>
        {response && !response.lookupsAvailable ? (
          <p className="muted small-copy">This server does not search the web, so the wizard lists the facts it could not check under Facts to Verify.</p>
        ) : null}
        {lookups.length === 0 ? <p className="muted small-copy">The wizard has not looked anything up yet.</p> : null}
        {[...lookups].reverse().map((lookup) => (
          <div key={lookup.id} className="stack stack-tight wizard-document-lookup">
            <span className="small-copy"><strong>{lookup.query}</strong></span>
            {!lookup.ranAt ? <span className="muted small-copy">Searching…</span>
              : lookup.error ? <span className="muted small-copy">{lookup.error}</span>
              : lookup.results.length === 0 ? <span className="muted small-copy">No results.</span>
              : (
                <ol className="wizard-document-results">
                  {lookup.results.map((result) => (
                    <li key={result.url} className="small-copy">
                      <a href={result.url} target="_blank" rel="noopener noreferrer">{result.title}</a>
                      {result.snippet ? <span className="muted"> {result.snippet}</span> : null}
                    </li>
                  ))}
                </ol>
              )}
          </div>
        ))}
      </section>
      {save.error ? <p className="error small-copy" role="alert">{save.error instanceof Error ? save.error.message : "The document could not be saved."}</p> : null}
    </div>
  );

  if (!docked) {
    return (
      <Dialog open={shown} onClose={requestHide} label="Campaign document" eyebrow="Campaign Wizard" title="Campaign document" icon="sparkles" size="wide" className="wizard-document-dialog" footer={actions}>
        {body}
      </Dialog>
    );
  }
  if (!shown) return null;
  return (
    <aside className="wizard-document-pane" aria-label="Campaign document">
      <header className="wizard-document-pane-head">
        <p className="eyebrow">Campaign Wizard</p>
        <h3>Campaign document</h3>
      </header>
      <div className="wizard-document-pane-body">{body}</div>
      <footer className="wizard-document-pane-foot">{actions}</footer>
    </aside>
  );
}

/** A wizard session's conversation with its campaign document beside it (`pane`), or any other session's conversation alone. */
export function WithCampaignDocument({ pane, children }: { pane: ReactNode; children: ReactNode }) {
  if (!pane) return <>{children}</>;
  return <div className="wizard-document-layout">{children}{pane}</div>;
}
