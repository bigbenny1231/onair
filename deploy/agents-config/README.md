Optional agent config, mounted read-only at /config in the agents container.

- `policies.json`: overrides the vault policies (set `AGENTS_POLICY_PATH=/config/policies.json`).
  Amounts are decimal strings in base units: Play in PTS x 1e6, Real in lamports.
- `screening-terms.txt`: extra coin screening terms, one per line, `#` for comments
  (set `SCREENING_EXTRA_TERMS_FILE=/config/screening-terms.txt`).
