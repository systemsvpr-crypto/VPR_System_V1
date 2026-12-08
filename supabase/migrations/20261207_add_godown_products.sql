-- Option 1: Many-to-many mapping between godowns and products so one product
-- can belong to multiple godowns without duplicating product rows or breaking
-- sales_orders / purchase_indents / transactions.
-- Existing products.godown_id and all other tables are left untouched.

CREATE TABLE IF NOT EXISTS public.godown_products (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  godown_id uuid NOT NULL REFERENCES public.godowns(godown_id),
  product_id uuid NOT NULL REFERENCES public.products(product_id),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_name text,
  updated_by text,
  updated_by_name text,
  updated_at timestamptz,
  is_deleted boolean NOT NULL DEFAULT false,
  deleted_by text,
  deleted_by_name text,
  deleted_at timestamptz,
  CONSTRAINT godown_products_pkey PRIMARY KEY (id)
);

CREATE UNIQUE INDEX IF NOT EXISTS godown_products_godown_product_uidx
  ON public.godown_products (godown_id, product_id)
  WHERE NOT is_deleted;

CREATE INDEX IF NOT EXISTS godown_products_godown_id_idx
  ON public.godown_products (godown_id)
  WHERE NOT is_deleted;

CREATE INDEX IF NOT EXISTS godown_products_product_id_idx
  ON public.godown_products (product_id)
  WHERE NOT is_deleted;

DROP TRIGGER IF EXISTS track_row_change ON public.godown_products;
CREATE TRIGGER track_row_change
  BEFORE INSERT OR UPDATE ON public.godown_products
  FOR EACH ROW EXECUTE FUNCTION public.track_row_change();

DROP TRIGGER IF EXISTS soft_delete_row ON public.godown_products;
CREATE TRIGGER soft_delete_row
  BEFORE DELETE ON public.godown_products
  FOR EACH ROW EXECUTE FUNCTION public.soft_delete_row();

ALTER TABLE public.godown_products ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS all_access ON public.godown_products;
CREATE POLICY all_access
  ON public.godown_products
  FOR ALL
  TO anon, authenticated
  USING (true)
  WITH CHECK (true);

GRANT ALL ON TABLE public.godown_products TO anon, authenticated, service_role;

-- Backfill existing single-godown assignments from public.products
INSERT INTO public.godown_products (godown_id, product_id)
SELECT p.godown_id, p.product_id
FROM public.products p
JOIN public.godowns g ON g.godown_id = p.godown_id
WHERE p.godown_id IS NOT NULL
  AND p.is_deleted = false
  AND g.is_deleted = false
ON CONFLICT (godown_id, product_id) WHERE NOT is_deleted DO NOTHING;
