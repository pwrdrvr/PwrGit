CREATE TABLE automatic_sync_pauses (
  repo_id TEXT PRIMARY KEY REFERENCES repos(id) ON DELETE CASCADE,
  paused_at_ms INTEGER NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('fetch', 'soft-pull')),
  cpu_ms INTEGER NOT NULL,
  command TEXT NOT NULL
);
