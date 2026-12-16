BEGIN;

CREATE SCHEMA IF NOT EXISTS nex_credits;
REVOKE ALL ON SCHEMA nex_credits FROM PUBLIC;

DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'nex_coins_runtime') THEN
    CREATE ROLE nex_coins_runtime NOLOGIN;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS nex_credits.wallets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cluster_id text NOT NULL,
  school_id integer NOT NULL REFERENCES public.schools(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (cluster_id, school_id),
  UNIQUE (cluster_id, id)
);

CREATE TABLE IF NOT EXISTS nex_credits.orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cluster_id text NOT NULL,
  wallet_id uuid NOT NULL,
  buyer_id uuid NOT NULL,
  quote_id uuid NOT NULL UNIQUE,
  merchant_order_id text NOT NULL UNIQUE,
  principal_paise bigint NOT NULL CHECK (principal_paise > 0),
  tax_paise bigint NOT NULL CHECK (tax_paise >= 0),
  total_paise bigint GENERATED ALWAYS AS (principal_paise + tax_paise) STORED,
  credit_units bigint GENERATED ALWAYS AS (principal_paise * 100) STORED,
  pricing_version text NOT NULL,
  state text NOT NULL DEFAULT 'preparing'
    CHECK (state IN ('preparing', 'pending', 'completed', 'failed', 'expired', 'review')),
  provider_order_id text UNIQUE,
  provider_transaction_id text UNIQUE,
  checkout_url text,
  expires_at timestamptz NOT NULL,
  next_check_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  failure_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (cluster_id, wallet_id) REFERENCES nex_credits.wallets(cluster_id, id),
  UNIQUE (cluster_id, wallet_id, id),
  CHECK (state <> 'completed' OR (completed_at IS NOT NULL AND provider_transaction_id IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS nex_orders_wallet_recent ON nex_credits.orders (wallet_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS nex_orders_due ON nex_credits.orders (cluster_id, next_check_at)
  WHERE state IN ('preparing', 'pending');
CREATE UNIQUE INDEX IF NOT EXISTS nex_one_open_order_per_wallet ON nex_credits.orders (wallet_id)
  WHERE state IN ('preparing', 'pending', 'review');

CREATE TABLE IF NOT EXISTS nex_credits.payment_events (
  cluster_id text NOT NULL,
  wallet_id uuid NOT NULL,
  order_id uuid NOT NULL,
  event_kind text NOT NULL,
  payload_digest text NOT NULL CHECK (payload_digest ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (order_id, payload_digest),
  FOREIGN KEY (cluster_id, wallet_id, order_id) REFERENCES nex_credits.orders(cluster_id, wallet_id, id)
);

CREATE TABLE IF NOT EXISTS nex_credits.credit_lots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cluster_id text NOT NULL,
  wallet_id uuid NOT NULL,
  order_id uuid NOT NULL UNIQUE,
  issued_units bigint NOT NULL CHECK (issued_units > 0),
  remaining_units bigint NOT NULL CHECK (remaining_units >= 0 AND remaining_units <= issued_units),
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at > issued_at),
  FOREIGN KEY (cluster_id, wallet_id, order_id) REFERENCES nex_credits.orders(cluster_id, wallet_id, id),
  UNIQUE (cluster_id, wallet_id, id)
);

CREATE INDEX IF NOT EXISTS nex_lots_fefo ON nex_credits.credit_lots (wallet_id, expires_at, issued_at, id)
  WHERE remaining_units > 0;
CREATE INDEX IF NOT EXISTS nex_lots_due ON nex_credits.credit_lots (cluster_id, expires_at)
  WHERE remaining_units > 0;

CREATE TABLE IF NOT EXISTS nex_credits.ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cluster_id text NOT NULL,
  wallet_id uuid NOT NULL,
  lot_id uuid NOT NULL,
  operation_key text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('top_up', 'spend', 'reversal', 'expiry')),
  units bigint NOT NULL CHECK (units <> 0),
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (cluster_id, wallet_id, lot_id) REFERENCES nex_credits.credit_lots(cluster_id, wallet_id, id),
  UNIQUE (wallet_id, operation_key, lot_id, kind),
  CHECK ((kind IN ('top_up', 'reversal') AND units > 0) OR (kind IN ('spend', 'expiry') AND units < 0))
);

CREATE INDEX IF NOT EXISTS nex_ledger_recent ON nex_credits.ledger (wallet_id, created_at DESC, id DESC);

DO $$ DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['wallets', 'orders', 'payment_events', 'credit_lots', 'ledger'] LOOP
    EXECUTE format('ALTER TABLE nex_credits.%I ENABLE ROW LEVEL SECURITY', relation);
    EXECUTE format('ALTER TABLE nex_credits.%I FORCE ROW LEVEL SECURITY', relation);
    IF NOT EXISTS (SELECT FROM pg_policies WHERE schemaname = 'nex_credits' AND tablename = relation AND policyname = 'runtime_cluster') THEN
      EXECUTE format('CREATE POLICY runtime_cluster ON nex_credits.%I TO nex_coins_runtime USING (cluster_id = current_setting(''nex_credits.cluster_id'', true)) WITH CHECK (cluster_id = current_setting(''nex_credits.cluster_id'', true))', relation);
    END IF;
  END LOOP;
END $$;

GRANT USAGE ON SCHEMA nex_credits TO nex_coins_runtime;
GRANT SELECT, INSERT ON nex_credits.wallets, nex_credits.orders, nex_credits.payment_events,
  nex_credits.credit_lots, nex_credits.ledger TO nex_coins_runtime;
GRANT UPDATE (state, provider_order_id, provider_transaction_id, checkout_url, next_check_at, completed_at, failure_code)
  ON nex_credits.orders TO nex_coins_runtime;
GRANT UPDATE (remaining_units) ON nex_credits.credit_lots TO nex_coins_runtime;

COMMIT;
