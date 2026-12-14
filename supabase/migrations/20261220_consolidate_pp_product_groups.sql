-- Consolidate all PP products (brand_name starting with "PP", case-insensitive)
-- into a single "PP" product_groups row so there are no separate PP+150g / PP+51mic groups.
DO $$
DECLARE
  pp_group_id uuid;
BEGIN
  SELECT group_id INTO pp_group_id
  FROM public.product_groups
  WHERE lower(trim(group_name)) = 'pp'
  LIMIT 1;

  IF pp_group_id IS NULL THEN
    INSERT INTO public.product_groups (group_name)
    VALUES ('PP')
    RETURNING group_id INTO pp_group_id;
  END IF;

  -- Re-link every product whose brand_name starts with "PP" to the single "PP" group.
  UPDATE public.products
  SET group_id = pp_group_id
  WHERE upper(trim(coalesce(brand_name, ''))) LIKE 'PP%'
    AND group_id IS DISTINCT FROM pp_group_id;

  -- Re-link historical purchase records from old PP-* groups to the single "PP" group
  -- so those old PP-* groups can be cleanly deleted.
  UPDATE public.purchase_indents t
  SET group_id = pp_group_id
  FROM public.product_groups pg
  WHERE t.group_id = pg.group_id
    AND pg.group_id <> pp_group_id
    AND upper(trim(pg.group_name)) LIKE 'PP%';

  UPDATE public.purchase_indent_items t
  SET group_id = pp_group_id
  FROM public.product_groups pg
  WHERE t.group_id = pg.group_id
    AND pg.group_id <> pp_group_id
    AND upper(trim(pg.group_name)) LIKE 'PP%';

  UPDATE public.purchase_deliveries t
  SET group_id = pp_group_id
  FROM public.product_groups pg
  WHERE t.group_id = pg.group_id
    AND pg.group_id <> pp_group_id
    AND upper(trim(pg.group_name)) LIKE 'PP%';

  UPDATE public.purchase_delivery_godowns t
  SET group_id = pp_group_id
  FROM public.product_groups pg
  WHERE t.group_id = pg.group_id
    AND pg.group_id <> pp_group_id
    AND upper(trim(pg.group_name)) LIKE 'PP%';

  -- Remove manual group-member rows for old PP-* groups.
  DELETE FROM public.product_group_members pgm
  USING public.product_groups pg
  WHERE pgm.group_id = pg.group_id
    AND pg.group_id <> pp_group_id
    AND upper(trim(pg.group_name)) LIKE 'PP%';

  -- Remove old PP-* groups that are no longer referenced anywhere.
  DELETE FROM public.product_groups pg
  WHERE pg.group_id <> pp_group_id
    AND upper(trim(pg.group_name)) LIKE 'PP%'
    AND NOT EXISTS (SELECT 1 FROM public.products p WHERE p.group_id = pg.group_id)
    AND NOT EXISTS (SELECT 1 FROM public.product_group_members m WHERE m.group_id = pg.group_id)
    AND NOT EXISTS (SELECT 1 FROM public.purchase_indents pi WHERE pi.group_id = pg.group_id)
    AND NOT EXISTS (SELECT 1 FROM public.purchase_indent_items pii WHERE pii.group_id = pg.group_id)
    AND NOT EXISTS (SELECT 1 FROM public.purchase_deliveries pd WHERE pd.group_id = pg.group_id)
    AND NOT EXISTS (SELECT 1 FROM public.purchase_delivery_godowns pdg WHERE pdg.group_id = pg.group_id);
END $$;
