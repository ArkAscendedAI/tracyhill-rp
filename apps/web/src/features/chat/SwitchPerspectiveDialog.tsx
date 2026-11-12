import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import type { CampaignPerspectiveResponse } from "@tracyhill-rp/contracts";

import { Dialog } from "../../shared/ui/Dialog";
import { getCampaignPerspective, switchCampaignPerspective } from "../campaigns/campaignApi";

/**
 * Switch perspective, from the composer's button for a session with perspective switching on: play the campaign's
 * session as another of its characters. One request stamps the campaign prompt's Section A for them and sets the
 * session's player character names.
 */
export function SwitchPerspectiveDialog({ open, onClose, campaignId, sessionId }: {
  open: boolean;
  onClose: () => void;
  campaignId: string;
  sessionId: string;
}) {
  const queryClient = useQueryClient();
  const perspective = useQuery({
    queryKey: ["campaign-perspective", campaignId, sessionId],
    queryFn: () => getCampaignPerspective(campaignId, sessionId),
    enabled: open,
  });
  const [choice, setChoice] = useState("");
  const [names, setNames] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!open) return;
    setChoice("");
    setNames("");
    setError("");
  }, [open]);

  const submit = async () => {
    if (!choice.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      await switchCampaignPerspective(campaignId, { sessionId, playerCharacterName: choice.trim(), names: splitNames(names) });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["workspace-state"] }),
        queryClient.invalidateQueries({ queryKey: ["session-detail", sessionId] }),
        queryClient.invalidateQueries({ queryKey: ["campaigns"] }),
        queryClient.invalidateQueries({ queryKey: ["campaign-versions", campaignId] }),
        queryClient.invalidateQueries({ queryKey: ["campaign-perspective", campaignId, sessionId] }),
      ]);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "The switch failed.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <SwitchPerspectiveView
      open={open}
      onClose={onClose}
      data={perspective.data ?? null}
      loadError={perspective.isError ? (perspective.error instanceof Error ? perspective.error.message : "The campaign's characters could not be loaded.") : null}
      choice={choice}
      names={names}
      busy={busy}
      error={error}
      onPick={(name) => { setChoice(name); setNames(name); }}
      onNames={setNames}
      onSwitch={() => void submit()}
    />
  );
}

/** The names typed in the dialog, comma-separated. */
export function splitNames(text: string): string[] {
  return text.split(",").map((name) => name.trim()).filter(Boolean);
}

/** The dialog as it shows its state (exported for the static-markup tests). */
export function SwitchPerspectiveView({ open, onClose, data, loadError, choice, names, busy, error, onPick, onNames, onSwitch }: {
  open: boolean;
  onClose: () => void;
  data: CampaignPerspectiveResponse | null;
  loadError: string | null;
  choice: string;
  names: string;
  busy: boolean;
  error: string;
  onPick: (name: string) => void;
  onNames: (text: string) => void;
  onSwitch: () => void;
}) {
  const current = data?.playerCharacterName ?? null;
  const characters = (data?.characters ?? []).filter((c) => c.name.toLowerCase() !== (current ?? "").toLowerCase());
  const chosen = choice.trim();
  return (
    <Dialog
      open={open}
      onClose={onClose}
      label="Switch perspective"
      title="Switch perspective"
      icon="masks"
      size="sm"
      bodyClassName="dialog-body-stack"
      closeDisabled={busy}
      footer={<>
        <button type="button" className="secondary-button" onClick={onClose} disabled={busy}>{current ? `Keep playing ${current}` : "Cancel"}</button>
        <button type="button" className="primary-button" onClick={onSwitch} disabled={!chosen || busy}>{busy ? "Switching…" : "Switch"}</button>
      </>}
    >
      {!data && !loadError ? <p className="muted">Loading the campaign's characters…</p> : null}
      {loadError ? <p className="error">{loadError}</p> : null}
      {data ? (
        <>
          <p className="muted">{current ? `You play ${current}.` : "The campaign prompt names no player character."}</p>
          <label className="field">
            <span>Play as</span>
            {characters.length > 0 ? (
              <select aria-label="Play as" value={choice} onChange={(event) => onPick(event.target.value)} disabled={busy}>
                <option value="">Choose a character</option>
                {characters.map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
              </select>
            ) : (
              <input type="text" aria-label="Play as" value={choice} placeholder="The character's name" onChange={(event) => onPick(event.target.value)} disabled={busy} />
            )}
          </label>
          <label className="field">
            <span>Player character names</span>
            <input type="text" aria-label="Player character names after the switch" value={names} placeholder="Name, alias" onChange={(event) => onNames(event.target.value)} disabled={busy || !chosen} />
          </label>
          {chosen ? (
            <p className="muted">{`The campaign prompt will name ${chosen} as the player character.${current ? ` ${current} becomes a character the world plays.` : ""}`}</p>
          ) : null}
          {error ? <p className="error" role="alert">{error}</p> : null}
        </>
      ) : null}
    </Dialog>
  );
}
