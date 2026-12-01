-- branch_pr predates the repository foreign keys. A profile rescan can prune
-- a scanned repo while leaving its PR lookups behind. Rediscovery reuses the
-- same path-derived id, so that cache can resurface in the new checkout's
-- search rows. Clear lookups whose repository is already gone.
DELETE FROM branch_pr
 WHERE NOT EXISTS (SELECT 1 FROM repos WHERE repos.id = branch_pr.repo_id);

-- Match the other repository caches' delete behavior without rebuilding this
-- table and its search triggers. The branch_pr primary key starts with repo_id.
CREATE TRIGGER repos_ad_branch_pr AFTER DELETE ON repos
BEGIN
  DELETE FROM branch_pr WHERE repo_id = OLD.id;
END;
