ALTER TABLE automatic_sync_pauses
  ADD COLUMN source TEXT NOT NULL DEFAULT 'cpu' CHECK (source IN ('cpu', 'manual'));

CREATE TABLE automatic_sync_auto_pause_overrides (
  repo_id TEXT PRIMARY KEY REFERENCES repos(id) ON DELETE CASCADE,
  resumed_at_ms INTEGER NOT NULL
);
