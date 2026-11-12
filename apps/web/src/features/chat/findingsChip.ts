/**
 * The status strip's Findings chip: shown while findings wait for a ruling or rulings are being carried out, and also
 * when the findings could not be read, marked, so a failed read never looks like "nothing to rule on".
 */
export function findingsChipState(query: { isError: boolean; data?: { openCount: number; processing: boolean } }) {
  const unread = query.isError && !query.data;
  const openCount = query.data?.openCount ?? 0;
  const processing = query.data?.processing ?? false;
  return { shown: unread || openCount > 0 || processing, unread, openCount, processing };
}

export const FINDINGS_UNREAD_TITLE = "The audit findings could not be read";
