-- P5-07: pack backups look a Commitment up by its hash, and the web's verify() lists a creator's commitments by kind and time.
CREATE INDEX IF NOT EXISTS accounts_commitment_hash ON accounts ((data->>'hash')) WHERE name = 'Commitment';
CREATE INDEX IF NOT EXISTS accounts_commitment_creator ON accounts ((data->>'creator'), ((data->>'kind')::int)) WHERE name = 'Commitment';
