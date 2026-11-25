-- Replay guard for wallet-signed requests (questions, follows, pack backups): a signature seen inside its 300 s window
-- is refused, also after a restart, so a restart no longer has to invalidate every message signed before it.
CREATE TABLE IF NOT EXISTS signed_seen (
  sig     text PRIMARY KEY,
  seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS signed_seen_at ON signed_seen (seen_at);
