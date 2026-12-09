-- Designations master. Includes grants/RLS, row tracking + soft-delete columns
-- (src/supabase.js appends is_deleted=eq.false to every GET) and triggers.
CREATE TABLE IF NOT EXISTS public.designations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  description text,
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
  deleted_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS designations_name_uniq ON public.designations (lower(name)) WHERE NOT is_deleted;

DROP TRIGGER IF EXISTS track_row_change ON public.designations;
CREATE TRIGGER track_row_change BEFORE INSERT OR UPDATE ON public.designations
  FOR EACH ROW EXECUTE FUNCTION public.track_row_change();
DROP TRIGGER IF EXISTS soft_delete_row ON public.designations;
CREATE TRIGGER soft_delete_row BEFORE DELETE ON public.designations
  FOR EACH ROW EXECUTE FUNCTION public.soft_delete_row();

GRANT ALL ON TABLE public.designations TO anon, authenticated, service_role;
ALTER TABLE public.designations ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS all_access ON public.designations;
CREATE POLICY all_access ON public.designations FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);

-- Seed from designations already typed on users
INSERT INTO public.designations (name)
SELECT DISTINCT trim(designation) FROM public.users
WHERE designation IS NOT NULL AND trim(designation) <> ''
ON CONFLICT DO NOTHING;

NOTIFY pgrst, 'reload schema';
