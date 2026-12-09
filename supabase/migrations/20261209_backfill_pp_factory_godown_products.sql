-- Backfill PP FACTORY (and any other multi-product godowns that already have
-- stock/transactions in godown_stock but zero rows in godown_products).
INSERT INTO public.godown_products (godown_id, product_id, is_active)
SELECT DISTINCT gs.godown_id, gs.product_id, true
FROM public.godown_stock gs
JOIN public.godowns g ON g.godown_id = gs.godown_id
JOIN public.products p ON p.product_id = gs.product_id
WHERE lower(trim(g.name)) IN ('pp factory', 'pp godown')
  AND g.is_deleted = false
  AND p.is_deleted = false
ON CONFLICT (godown_id, product_id) WHERE NOT is_deleted DO NOTHING;
