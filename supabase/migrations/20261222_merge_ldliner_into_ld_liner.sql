-- Merge product group "LdLiner" into "Ld Liner" (all products, purchase records
-- and manual members move to "Ld Liner"; the old "LdLiner" group is removed).
DO $$
DECLARE
  target_id uuid;
  old_ids uuid[];
BEGIN
  SELECT group_id INTO target_id FROM public.product_groups
  WHERE group_name = 'Ld Liner' LIMIT 1;

  SELECT array_agg(group_id) INTO old_ids FROM public.product_groups
  WHERE group_name = 'LdLiner';

  IF old_ids IS NULL THEN RETURN; END IF;

  IF target_id IS NULL THEN
    -- No "Ld Liner" yet: simply rename the old group.
    UPDATE public.product_groups SET group_name = 'Ld Liner'
    WHERE group_id = old_ids[1];
    target_id := old_ids[1];
    old_ids := old_ids[2:array_length(old_ids, 1)];
    IF old_ids IS NULL THEN RETURN; END IF;
  END IF;

  UPDATE public.products SET group_id = target_id WHERE group_id = ANY(old_ids);
  UPDATE public.purchase_indents SET group_id = target_id WHERE group_id = ANY(old_ids);
  UPDATE public.purchase_indent_items SET group_id = target_id WHERE group_id = ANY(old_ids);
  UPDATE public.purchase_deliveries SET group_id = target_id WHERE group_id = ANY(old_ids);
  UPDATE public.purchase_delivery_godowns SET group_id = target_id WHERE group_id = ANY(old_ids);

  -- Manual members: move those not already in the target, drop the rest.
  UPDATE public.product_group_members m SET group_id = target_id
  WHERE m.group_id = ANY(old_ids)
    AND NOT EXISTS (SELECT 1 FROM public.product_group_members x
                    WHERE x.group_id = target_id AND x.product_id = m.product_id);
  DELETE FROM public.product_group_members WHERE group_id = ANY(old_ids);

  DELETE FROM public.product_groups WHERE group_id = ANY(old_ids);
END $$;
