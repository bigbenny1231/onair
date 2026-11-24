-- Onair indexer schema. Chain data is stored decoded (jsonb, u64 as decimal strings, bytes as hex);
-- API shapes are computed from it at request time, so a dropped transaction only has to be deleted.

-- Every transaction that touched an Onair program.
CREATE TABLE txs (
  signature    text PRIMARY KEY,
  slot         bigint NOT NULL,
  block_time   bigint,
  status       text NOT NULL CHECK (status IN ('confirmed', 'finalized')),
  failed       boolean NOT NULL DEFAULT false,
  fee_payer    text,
  account_keys text[] NOT NULL DEFAULT '{}',
  seen_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX txs_status_slot ON txs (status, slot);

-- Anchor events, in log order within a transaction.
CREATE TABLE events (
  signature  text NOT NULL REFERENCES txs (signature) ON DELETE CASCADE,
  seq        int NOT NULL,
  ix_index   int NOT NULL,
  slot       bigint NOT NULL,
  block_time bigint,
  program    text NOT NULL,
  name       text NOT NULL,
  data       jsonb NOT NULL,
  status     text NOT NULL CHECK (status IN ('confirmed', 'finalized')),
  PRIMARY KEY (signature, seq)
);
CREATE INDEX events_name_slot ON events (name, slot DESC);
CREATE INDEX events_program_slot ON events (program, slot DESC);
CREATE INDEX events_call ON events ((data->>'call')) WHERE data ? 'call';
CREATE INDEX events_owner ON events ((data->>'owner')) WHERE data ? 'owner';

-- Latest decoded state of every Onair program account.
CREATE TABLE accounts (
  address    text PRIMARY KEY,
  program    text NOT NULL,
  name       text NOT NULL,
  data       jsonb NOT NULL,
  lamports   bigint NOT NULL DEFAULT 0,
  slot       bigint NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX accounts_name ON accounts (name);
CREATE INDEX accounts_call_stream ON accounts ((data->>'stream')) WHERE name = 'Call';
CREATE INDEX accounts_owner ON accounts ((data->>'owner')) WHERE data ? 'owner';

-- Backfill position per program (newest signature already ingested).
CREATE TABLE cursors (
  program   text PRIMARY KEY,
  signature text NOT NULL,
  slot      bigint NOT NULL
);

-- Feed signatures (Ed25519 precompile) that settled a subject, for proofs.
CREATE TABLE feed_sigs (
  subject   text PRIMARY KEY,
  signature text NOT NULL REFERENCES txs (signature) ON DELETE CASCADE,
  feed_key  text NOT NULL,
  feed_sig  text NOT NULL,
  message   text NOT NULL
);

-- Off-chain metadata the chain does not carry: stream titles, question text by hash, coin pitch.
CREATE TABLE offchain_meta (
  kind       text NOT NULL,
  id         text NOT NULL,
  data       jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, id)
);
