-- Per-profile forge host allowlist (JSON array of canonical lowercase hostnames).
-- NULL means inherit every globally enabled forge host.
ALTER TABLE profiles ADD COLUMN forge_hosts TEXT;
