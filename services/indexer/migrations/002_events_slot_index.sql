-- GET /v1/events with no name/program filter orders the whole table by (slot DESC, signature, seq): without this index
-- that is a top-N sort over every event (RT-D-7). With it the newest rows come straight off the index.
CREATE INDEX IF NOT EXISTS events_slot ON events (slot DESC, signature, seq);
