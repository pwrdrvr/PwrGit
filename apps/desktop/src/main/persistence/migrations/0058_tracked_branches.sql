-- PwrGit sync preferences are separate from Git's branch.*.merge and pins.
CREATE TABLE tracked_branches (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  remote TEXT NOT NULL,
  branch TEXT NOT NULL,
  PRIMARY KEY (repo_id, remote, branch)
) WITHOUT ROWID;
