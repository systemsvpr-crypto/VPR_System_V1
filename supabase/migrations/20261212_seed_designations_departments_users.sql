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
