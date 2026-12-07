-- Rounds nobody called show their signed verdict's side (views.ts verdictOutcomes): look Verdicts up by subject without a scan.
CREATE INDEX IF NOT EXISTS accounts_verdict_subject ON accounts ((data->>'subject')) WHERE name = 'Verdict';
