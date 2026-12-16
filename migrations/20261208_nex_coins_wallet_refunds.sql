BEGIN;

CREATE TABLE IF NOT EXISTS nex_credits.refunds (
  id uuid PRIMARY KEY,
  cluster_id text NOT NULL,
  wallet_id uuid NOT NULL,
  order_id uuid NOT NULL,
  requested_principal_paise bigint NOT NULL CHECK (requested_principal_paise > 0),
  approved_tax_paise bigint CHECK (approved_tax_paise >= 0),
  amount_paise bigint GENERATED ALWAYS AS (requested_principal_paise + approved_tax_paise) STORED,
  state text NOT NULL DEFAULT 'requested'
    CHECK (state IN ('requested', 'queued', 'submitting', 'pending', 'completed', 'failed', 'declined', 'review')),
  requested_by uuid NOT NULL,
  reviewed_by uuid CHECK (reviewed_by <> requested_by),
  merchant_refund_id text NOT NULL UNIQUE CHECK (merchant_refund_id ~ '^NXRF_[a-f0-9]{32}$'),
  provider_refund_id text UNIQUE,
  next_check_at timestamptz NOT NULL DEFAULT 'infinity',
  reviewed_at timestamptz,
  finalized_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (cluster_id, wallet_id, order_id) REFERENCES nex_credits.orders(cluster_id, wallet_id, id),
  UNIQUE (cluster_id, wallet_id, id),
  CHECK ((state = 'requested') = (reviewed_by IS NULL)),
  CHECK ((state IN ('requested', 'declined')) = (approved_tax_paise IS NULL)),
  CHECK (state <> 'completed' OR (provider_refund_id IS NOT NULL AND finalized_at IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS nex_one_active_refund_per_order ON nex_credits.refunds (order_id)
  WHERE state IN ('queued', 'submitting', 'pending', 'review');
CREATE INDEX IF NOT EXISTS nex_refunds_wallet_recent ON nex_credits.refunds (wallet_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS nex_refunds_due ON nex_credits.refunds (cluster_id, next_check_at, id)
  WHERE state IN ('queued', 'submitting', 'pending', 'review');

CREATE TABLE IF NOT EXISTS nex_credits.refund_audit (
  cluster_id text NOT NULL,
  wallet_id uuid NOT NULL,
  refund_id uuid NOT NULL,
  event_key text NOT NULL,
  event_kind text NOT NULL CHECK (event_kind IN ('requested', 'approved', 'declined', 'provider_event', 'completed', 'failed', 'review')),
  actor_id uuid,
  reason text CHECK (char_length(reason) <= 240),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (refund_id, event_key),
  FOREIGN KEY (cluster_id, wallet_id, refund_id) REFERENCES nex_credits.refunds(cluster_id, wallet_id, id)
);

ALTER TABLE nex_credits.ledger DROP CONSTRAINT IF EXISTS ledger_kind_check;
ALTER TABLE nex_credits.ledger DROP CONSTRAINT IF EXISTS ledger_check;
ALTER TABLE nex_credits.ledger DROP CONSTRAINT IF EXISTS ledger_direction_check;
ALTER TABLE nex_credits.ledger ADD CONSTRAINT ledger_kind_check
  CHECK (kind IN ('top_up', 'spend', 'reversal', 'expiry', 'refund_hold', 'refund_release', 'refund'));
ALTER TABLE nex_credits.ledger ADD CONSTRAINT ledger_direction_check
  CHECK ((kind IN ('top_up', 'reversal', 'refund_release') AND units > 0)
      OR (kind IN ('spend', 'expiry', 'refund_hold', 'refund') AND units < 0));

DO $$ DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['refunds', 'refund_audit'] LOOP
    EXECUTE format('ALTER TABLE nex_credits.%I ENABLE ROW LEVEL SECURITY', relation);
    EXECUTE format('ALTER TABLE nex_credits.%I FORCE ROW LEVEL SECURITY', relation);
    IF NOT EXISTS (SELECT FROM pg_policies WHERE schemaname = 'nex_credits' AND tablename = relation AND policyname = 'runtime_cluster') THEN
      EXECUTE format('CREATE POLICY runtime_cluster ON nex_credits.%I TO nex_coins_runtime USING (cluster_id = current_setting(''nex_credits.cluster_id'', true)) WITH CHECK (cluster_id = current_setting(''nex_credits.cluster_id'', true))', relation);
    END IF;
  END LOOP;
END $$;

GRANT SELECT, INSERT ON nex_credits.refunds, nex_credits.refund_audit TO nex_coins_runtime;
GRANT UPDATE (approved_tax_paise, state, reviewed_by, provider_refund_id, next_check_at, reviewed_at, finalized_at)
  ON nex_credits.refunds TO nex_coins_runtime;

COMMIT;
