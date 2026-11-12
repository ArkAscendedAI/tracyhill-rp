import type {
  CampaignPerspectiveResponse,
  CampaignsListResponse,
  CampaignVersionsResponse,
  CreateCampaignRequest,
  RestoreCampaignVersionRequest,
  SwitchPerspectiveRequest,
  UpdateCampaignRequest,
} from "@tracyhill-rp/contracts";

import { apiFetch } from "../../shared/api/client";

export function getCampaigns() {
  return apiFetch<CampaignsListResponse>("/api/campaigns", { method: "GET" });
}

export function createCampaign(payload: CreateCampaignRequest) {
  return apiFetch<CampaignsListResponse>("/api/campaigns", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function updateCampaign(campaignId: string, payload: UpdateCampaignRequest) {
  return apiFetch<CampaignsListResponse>(`/api/campaigns/${campaignId}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export function deleteCampaign(campaignId: string) {
  return apiFetch<CampaignsListResponse>(`/api/campaigns/${campaignId}`, {
    method: "DELETE",
  });
}

export function getCampaignVersions(campaignId: string) {
  return apiFetch<CampaignVersionsResponse>(`/api/campaigns/${campaignId}/versions`, {
    method: "GET",
  });
}

/** Restores a history row. `archiveId` (the row's `id`) names that exact row: the number alone can
 *  match two rows, or the current one, after a Version edit rewound the counter. Without it the server restores
 *  by number, as for older clients. `expectedSystemPromptHash` (the current row's hash in the list the person chose
 *  from) makes the server refuse the restore (409) when the live prompt has changed since. */
export function restoreCampaignVersion(campaignId: string, version: number, archiveId: string | null, expectedSystemPromptHash: string | null = null) {
  const body: RestoreCampaignVersionRequest | null = archiveId || expectedSystemPromptHash
    ? { ...(archiveId ? { archiveId } : {}), ...(expectedSystemPromptHash ? { expectedSystemPromptHash } : {}) }
    : null;
  return apiFetch<CampaignsListResponse>(`/api/campaigns/${campaignId}/versions/${version}/restore`, {
    method: "POST",
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

/** Who the session plays, and the campaign's characters it could play instead. */
export function getCampaignPerspective(campaignId: string, sessionId: string) {
  return apiFetch<CampaignPerspectiveResponse>(`/api/campaigns/${campaignId}/perspective?sessionId=${encodeURIComponent(sessionId)}`, {
    method: "GET",
  });
}

/** Plays the session as another character: the campaign prompt's Section A and the session's player character names
 *  change together. */
export function switchCampaignPerspective(campaignId: string, payload: SwitchPerspectiveRequest) {
  return apiFetch<CampaignsListResponse>(`/api/campaigns/${campaignId}/perspective`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}
