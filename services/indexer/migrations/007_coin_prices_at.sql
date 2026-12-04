-- The hourly prune of coin_prices (DELETE ... WHERE at < now - 8 days) scans by time across every mint.
CREATE INDEX IF NOT EXISTS coin_prices_at ON coin_prices (at);
