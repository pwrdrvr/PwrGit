-- 0055_remote_tag_visibility — what PwrGit does with the tags a remote brings.
--
-- Git keeps one refs/tags/* for every remote, so a fork that moved on from its
-- source still receives the source's release tags on every fetch of it. A row
-- here is that remote's Tags setting; no row means Show.
--
-- `mode`: 'show', 'hide' (left out of the sidebar, lineage and the Tags tab's
-- All), or 'skip' (as hide, and `remote.<name>.tagOpt --no-tags`).
-- `auto`: set by the fork's moved-on answer, not picked on the remote; it ends
-- when that answer changes. A setting the user picked is never auto.
-- `tag_opt_set`: PwrGit wrote `tagOpt --no-tags` for 'skip', so leaving 'skip'
-- unsets it. A tagOpt that was already configured is never touched.
-- Design: design/Upstream Tags After Moving On - UX Review.dc.html.

CREATE TABLE IF NOT EXISTS remote_tag_visibility (
  repo_id     TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  remote      TEXT NOT NULL,
  mode        TEXT NOT NULL CHECK (mode IN ('show', 'hide', 'skip')),
  auto        INTEGER NOT NULL DEFAULT 0,
  tag_opt_set INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (repo_id, remote)
);
