-- Production Factory per Product Group.
-- Stock stays tracked per (product, godown); this column only says WHERE a group
-- is produced (Darba / DP / Dusera / PP FACTORY). Production Planning uses it to
-- pick the tab a product's shortage shows up in. NULL = not produced in-house
-- (shortage goes to Purchase Indent / "Unassigned").
ALTER TABLE public.product_groups
  ADD COLUMN IF NOT EXISTS production_factory_id uuid
  REFERENCES public.godowns(godown_id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_product_groups_production_factory
  ON public.product_groups (production_factory_id);

-- Initial mapping (by exact group_name + godown name). Safe to re-run.
DO $$
DECLARE
  darba uuid := (SELECT godown_id FROM public.godowns WHERE lower(trim(name)) = 'darba' LIMIT 1);
  dp    uuid := (SELECT godown_id FROM public.godowns WHERE lower(trim(name)) = 'dp' LIMIT 1);
  dus   uuid := (SELECT godown_id FROM public.godowns WHERE lower(trim(name)) = 'dusera' LIMIT 1);
  ppf   uuid := (SELECT godown_id FROM public.godowns WHERE lower(trim(name)) = 'pp factory' LIMIT 1);
BEGIN
  -- Darba
  UPDATE public.product_groups SET production_factory_id = darba
  WHERE group_name IN ('SarthiNT 200g', 'ShivaNT 200g', 'No.1NT 140g', 'SarthiNSP 200g', 'SkyFC 200g', 'SarthiLDFC 160g');

  -- DP
  UPDATE public.product_groups SET production_factory_id = dp
  WHERE group_name IN ('SkyNT 200g', 'Sarthi NvNT 140g', 'SarthiNT 140g');

  -- Dusera (LD / kirana / liner / plane / Gwala / Sagar / Satguru)
  UPDATE public.product_groups SET production_factory_id = dus
  WHERE group_name IN (
    '51 MicLd', '51 MicLd Kirana', '51MicLd', 'Kirana 51 MicronLd',
    'GwalaLd', 'LdLiner', 'Ld Liner', 'Ld Liner ClrBlue', 'Ld Liner Clr Yellow', 'HMLiner', 'LinerHM',
    'PlaneLd', 'Plane Kirana 10*15', 'SagarDairy', 'Sagar Mix', 'Satguru',
    'DamruLd Kirana', 'Damru Ld Kirana', 'Damru HM Kirana', 'Rs KiranaLd', 'SahebLd Kirana'
  );

  -- PP (all PP products are one "PP" group, produced only at PP FACTORY)
  UPDATE public.product_groups SET production_factory_id = ppf
  WHERE group_name = 'PP';
END $$;
