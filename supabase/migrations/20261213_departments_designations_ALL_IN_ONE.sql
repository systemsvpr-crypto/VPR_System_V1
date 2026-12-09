-- ALL-IN-ONE: run this once in Supabase SQL Editor (VPR_NEW). Safe to re-run.

-- ===== 20261210_add_departments.sql =====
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

-- ===== 20261211_add_designations.sql =====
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

-- ===== 20261212_seed_designations_departments_users.sql =====
-- Seed department + designations and assign them to users.
-- Run AFTER 20261210_add_departments.sql and 20261211_add_designations.sql.

INSERT INTO public.departments (name)
SELECT 'Operations'
WHERE NOT EXISTS (SELECT 1 FROM public.departments WHERE lower(name) = 'operations' AND NOT is_deleted);

INSERT INTO public.designations (name)
SELECT v.name FROM (VALUES
  ('Account Manager'), ('Purchase Staff'), ('Executive Assistant'),
  ('Data Entry Operator'), ('MIS')
) AS v(name)
WHERE NOT EXISTS (
  SELECT 1 FROM public.designations d WHERE lower(d.name) = lower(v.name) AND NOT d.is_deleted
);

-- Assign to users (matched by first name; check the SELECT below before/after)
UPDATE public.users SET designation = 'Account Manager'      WHERE full_name ILIKE 'Shravan%';
UPDATE public.users SET designation = 'Purchase Staff',      department = 'Operations' WHERE full_name ILIKE 'Damini%';
UPDATE public.users SET designation = 'Executive Assistant', department = 'Operations' WHERE full_name ILIKE 'Namita%';
UPDATE public.users SET designation = 'Data Entry Operator', department = 'Operations' WHERE full_name ILIKE 'Monika%';
UPDATE public.users SET designation = 'Data Entry Operator', department = 'Operations' WHERE full_name ILIKE 'Ravi%';
UPDATE public.users SET designation = 'MIS',                 department = 'Operations' WHERE full_name ILIKE 'Jugal%';

-- Remove the separate "IT" / "Purchase" entries from profiles and master lists
-- (Shravan's existing department is left untouched).
UPDATE public.users SET department  = NULL WHERE lower(trim(department))  IN ('it', 'purchase');
UPDATE public.users SET designation = NULL WHERE lower(trim(designation)) IN ('it', 'purchase');
DELETE FROM public.departments  WHERE lower(trim(name)) IN ('it', 'purchase');
DELETE FROM public.designations WHERE lower(trim(name)) IN ('it', 'purchase');

SELECT full_name, designation, department FROM public.users
WHERE full_name ~* '^(shravan|damini|namita|monika|ravi|jugal)' ORDER BY full_name;
