-- Stream follows (P5-15): a wallet follows a stream, signed by the wallet. Public data like the on-chain accounts it points at.
CREATE TABLE IF NOT EXISTS follows (
  wallet     text NOT NULL,
  stream     text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (wallet, stream)
);
CREATE INDEX IF NOT EXISTS follows_stream ON follows (stream);
