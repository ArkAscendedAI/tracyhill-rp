import type { Campaign, SessionSummary } from "@tracyhill-rp/contracts";

/** The campaigns that already have a live session (one in the recycle bin does not count). */
export function campaignIdsWithLiveSession(sessions: readonly Pick<SessionSummary, "campaignId" | "deletedAt">[]): Set<string> {
  return new Set(sessions.flatMap((session) => (session.campaignId && !session.deletedAt ? [session.campaignId] : [])));
}

/** One entry of the Link to Campaign picker. A taken entry is shown but cannot be picked. */
export type CampaignLinkChoice = { id: string; label: string; taken: boolean };

/** The Link to Campaign picker's entries, in the campaign list's order. A campaign has one session, so a campaign that
 *  already has a live session is listed disabled, with a note saying so. */
export function campaignLinkChoices(
  campaigns: readonly Pick<Campaign, "id" | "name">[],
  campaignIdsWithSession: ReadonlySet<string>,
): CampaignLinkChoice[] {
  return campaigns.map(({ id, name }) => {
    const taken = campaignIdsWithSession.has(id);
    return { id, label: taken ? `${name} (already has its session)` : name, taken };
  });
}

/** The Link to Campaign button: usable while some campaign can take the session, with a title saying why when not. */
export function linkCampaignButton(choices: readonly CampaignLinkChoice[]): { enabled: boolean; title: string } {
  if (!choices.length) return { enabled: false, title: "No campaigns available — create one first" };
  if (choices.every((choice) => choice.taken)) return { enabled: false, title: "Every campaign already has its session" };
  return { enabled: true, title: "Link this session to an existing campaign" };
}

/** The Link to Campaign picker. */
export function CampaignLinkSelect({ choices, disabled, onPick }: {
  choices: readonly CampaignLinkChoice[];
  disabled: boolean;
  onPick: (campaignId: string) => void;
}) {
  return (
    <select
      aria-label="Link to campaign"
      className="tb-btn"
      defaultValue=""
      onChange={(event) => {
        if (event.target.value) onPick(event.target.value);
      }}
      disabled={disabled}
      autoFocus
    >
      <option value="" disabled>Select campaign...</option>
      {choices.map((choice) => (
        <option key={choice.id} value={choice.id} disabled={choice.taken}>{choice.label}</option>
      ))}
    </select>
  );
}
