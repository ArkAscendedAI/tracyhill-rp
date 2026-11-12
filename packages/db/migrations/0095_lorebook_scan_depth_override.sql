-- An entry follows the session's Scan depth unless it carries its own (scan_depth_override = 1).
--
-- Since 2026-06-12 the keyword scan used each entry's stored scan_depth whenever it differed from the session dial, and
-- every entry stored one (4 unless a writer or an import chose otherwise), so the session dial reached no entry's scan.
-- Entries stored at the default now follow the session; the rest keep their own depth, as they did. Revisions carry the
-- flag from here on (NULL on older ones: a revert leaves the entry's current value, as for the other dials).
ALTER TABLE lorebook_entries ADD COLUMN scan_depth_override INTEGER NOT NULL DEFAULT 0;
UPDATE lorebook_entries SET scan_depth_override = 1 WHERE scan_depth <> 4;
ALTER TABLE lorebook_entry_revisions ADD COLUMN scan_depth_override INTEGER;
