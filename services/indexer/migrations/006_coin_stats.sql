-- Show Coin figures read off the chain by the coin-stats loop (src/coin-stats.ts): holders and top holders from the coin's
-- SPL token accounts, the price from the DBC pool's sqrt price. One row per base mint; NULL = not read yet (unknown).
CREATE TABLE IF NOT EXISTS coin_stats (
  mint         text PRIMARY KEY,
  holders      integer,
  top          jsonb,
  holders_at   bigint,          -- unix s of the token-account read
  holders_slot bigint,          -- the RPC context slot of that read
  price        double precision, -- SOL-equivalent per whole token (Play: points / 100), the app's coinCurve priceAtSqrt
  sqrt_price   numeric,
  price_at     bigint,          -- unix s of the pool read
  start_price  double precision, -- the same at the pool config's sqrt_start_price (where the curve starts)
  launched_at  bigint,          -- Coin.created_at (unix s)
  migrated     boolean NOT NULL DEFAULT false,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
-- Price history for the 24 h change: one sample per coin every few minutes (pruned after 8 days).
CREATE TABLE IF NOT EXISTS coin_prices (
  mint       text NOT NULL,
  at         bigint NOT NULL,   -- unix s
  price      double precision NOT NULL,
  sqrt_price numeric NOT NULL,
  PRIMARY KEY (mint, at)
);
