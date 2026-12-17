-- Adds transactions.txn_at: the real moment a stock movement happened.
-- Ledger order (running balance, edit/void checks) uses txn_at instead of created_at,
-- so editing an entry (void + re-insert) can no longer reshuffle same-day order.
--
-- Rules (all automatic, no user input):
--   * entry for today                  -> txn_at = now()
--   * entry for an earlier date        -> stock IN  = start of that day (IST)
--                                         stock OUT = end of that day (IST)
--   * edit with same date              -> app copies the original txn_at
-- NOT APPLIED YET - review first.

BEGIN;

ALTER TABLE public.transactions ADD COLUMN IF NOT EXISTS txn_at timestamptz;
ALTER TABLE public.transactions ADD COLUMN IF NOT EXISTS updated_at timestamptz;

-- Backfill existing rows (same logic as the app/trigger below).
UPDATE public.transactions t
SET txn_at = CASE
  WHEN (t.created_at AT TIME ZONE 'Asia/Kolkata')::date = t.txn_date THEN t.created_at
  WHEN t.txn_type::text IN ('OPEN_STOCK','IN_FACTORY','PRODUCTION_IN','TRANSFER_IN','ADJUSTMENT_IN','PURCHASE_IN','PURCHASE_IN(TPT)')
    THEN (t.txn_date::timestamp) AT TIME ZONE 'Asia/Kolkata'
  ELSE ((t.txn_date::timestamp) + interval '23 hours 59 minutes 59 seconds') AT TIME ZONE 'Asia/Kolkata'
END
WHERE t.txn_at IS NULL;

-- Auto-fill txn_at on insert when the app does not send one.
CREATE OR REPLACE FUNCTION public.set_transaction_txn_at()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.txn_at IS NULL THEN
    IF NEW.txn_date >= (now() AT TIME ZONE 'Asia/Kolkata')::date THEN
      NEW.txn_at := now();
    ELSIF NEW.txn_type::text IN ('OPEN_STOCK','IN_FACTORY','PRODUCTION_IN','TRANSFER_IN','ADJUSTMENT_IN','PURCHASE_IN','PURCHASE_IN(TPT)') THEN
      NEW.txn_at := (NEW.txn_date::timestamp) AT TIME ZONE 'Asia/Kolkata';
    ELSE
      NEW.txn_at := ((NEW.txn_date::timestamp) + interval '23 hours 59 minutes 59 seconds') AT TIME ZONE 'Asia/Kolkata';
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_set_transaction_txn_at ON public.transactions;
CREATE TRIGGER trg_set_transaction_txn_at
BEFORE INSERT ON public.transactions
FOR EACH ROW EXECUTE FUNCTION public.set_transaction_txn_at();

ALTER TABLE public.transactions ALTER COLUMN txn_at SET NOT NULL;

CREATE INDEX IF NOT EXISTS idx_transactions_product_godown_txn_at
  ON public.transactions (product_id, godown_id, txn_at);

COMMIT;
