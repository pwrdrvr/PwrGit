-- A profile's avatar choice (JSON ProfileAvatar). NULL is automatic: the email
-- domain's best icon, else the monogram.
ALTER TABLE profiles ADD COLUMN avatar TEXT;

-- One row per email domain PwrGit has asked for icons. A domain is asked once;
-- 'ready' and 'none' answers are kept until the user asks again, and an
-- 'unreachable' answer waits next_retry_at before the next automatic try.
CREATE TABLE domain_icon_lookups (
  domain TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK (state IN ('ready', 'none', 'unreachable')),
  checked_at INTEGER NOT NULL,
  failure_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER
);

-- The icons a 'ready' lookup found, best first by rank. Small (each is capped
-- at 256 KiB), so the bytes live here rather than in a cache folder.
CREATE TABLE domain_icons (
  domain TEXT NOT NULL REFERENCES domain_icon_lookups(domain) ON DELETE CASCADE,
  icon_id TEXT NOT NULL,
  rank INTEGER NOT NULL,
  label TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  width INTEGER,
  bytes BLOB NOT NULL,
  PRIMARY KEY (domain, icon_id)
);
