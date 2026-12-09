-- Departments master + users.department
CREATE TABLE IF NOT EXISTS public.departments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  description text,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS departments_name_uniq ON public.departments (lower(name));
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS department text;

-- Grants + RLS (same pattern as other tables; app talks to DB with the anon key)
GRANT ALL ON TABLE public.departments TO anon, authenticated, service_role;
ALTER TABLE public.departments ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow read access on departments" ON public.departments;
CREATE POLICY "Allow read access on departments" ON public.departments FOR SELECT USING (true);
DROP POLICY IF EXISTS "Allow insert access on departments" ON public.departments;
CREATE POLICY "Allow insert access on departments" ON public.departments FOR INSERT WITH CHECK (true);
DROP POLICY IF EXISTS "Allow update access on departments" ON public.departments;
CREATE POLICY "Allow update access on departments" ON public.departments FOR UPDATE USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS "Allow delete access on departments" ON public.departments;
CREATE POLICY "Allow delete access on departments" ON public.departments FOR DELETE USING (true);
NOTIFY pgrst, 'reload schema';

-- App-wide row tracking + soft delete: src/supabase.js appends `is_deleted=eq.false`
-- to every GET, so every table needs these columns (missing => HTTP 400 on fetch).
ALTER TABLE public.departments
  ADD COLUMN IF NOT EXISTS created_by text,
  ADD COLUMN IF NOT EXISTS created_by_name text,
  ADD COLUMN IF NOT EXISTS updated_by text,
  ADD COLUMN IF NOT EXISTS updated_by_name text,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz,
  ADD COLUMN IF NOT EXISTS is_deleted boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS deleted_by text,
  ADD COLUMN IF NOT EXISTS deleted_by_name text,
  ADD COLUMN IF NOT EXISTS deleted_at timestamptz;

DROP INDEX IF EXISTS public.departments_name_uniq;
CREATE UNIQUE INDEX IF NOT EXISTS departments_name_uniq ON public.departments (lower(name)) WHERE NOT is_deleted;

DROP TRIGGER IF EXISTS track_row_change ON public.departments;
CREATE TRIGGER track_row_change BEFORE INSERT OR UPDATE ON public.departments
  FOR EACH ROW EXECUTE FUNCTION public.track_row_change();
DROP TRIGGER IF EXISTS soft_delete_row ON public.departments;
CREATE TRIGGER soft_delete_row BEFORE DELETE ON public.departments
  FOR EACH ROW EXECUTE FUNCTION public.soft_delete_row();
NOTIFY pgrst, 'reload schema';
