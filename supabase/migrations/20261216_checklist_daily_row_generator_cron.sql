-- Daily generator: turns checklist_templates into the legacy `checklist` row
-- for a given date, so importing a recurring task no longer inserts a year of
-- rows. A pg_cron job runs it every morning (IST) for that day.
--
--   select public.generate_checklist_rows();              -- today (IST)
--   select public.generate_checklist_rows('2026-12-10');  -- a specific date
--
-- Rules mirror src/checklist/utils/checklistOccurrences.js: an occurrence that
-- lands on a holiday / non-working day / the doer's day off moves to the next
-- working day. Idempotent — a row already present for that task + date is not
-- duplicated. Requires 20261215_add_checklist_templates_and_completions.sql.

CREATE OR REPLACE FUNCTION public.checklist_is_excluded(p_date date, p_doer text)
RETURNS boolean
LANGUAGE plpgsql STABLE AS $$
DECLARE
  v_off text;
  v_min date;
  v_max date;
BEGIN
  IF extract(dow FROM p_date) = 0 THEN RETURN true; END IF;   -- never on Sundays
  IF EXISTS (SELECT 1 FROM public.holidays WHERE holiday_date = p_date) THEN RETURN true; END IF;

  SELECT day_off INTO v_off FROM public.checklist_users
   WHERE lower(trim(user_name)) = lower(trim(p_doer)) LIMIT 1;
  IF v_off IS NOT NULL AND lower(trim(v_off)) = lower(trim(to_char(p_date, 'FMDay'))) THEN RETURN true; END IF;

  SELECT min(working_date), max(working_date) INTO v_min, v_max FROM public.working_day_calender;
  IF v_min IS NOT NULL AND p_date BETWEEN v_min AND v_max THEN
    RETURN NOT EXISTS (SELECT 1 FROM public.working_day_calender WHERE working_date = p_date);
  END IF;
  RETURN extract(dow FROM p_date) = 0;   -- calendar doesn't cover it: skip Sundays
END $$;

-- Does `a` fall on the rule's own (un-shifted) schedule?
CREATE OR REPLACE FUNCTION public.checklist_anchor_matches(t public.checklist_templates, a date)
RETURNS boolean
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  v_step int;
  v_months int;
  v_dom int;
  v_first date;
  v_target date;
  v_n int;
BEGIN
  IF a < t.start_date THEN RETURN false; END IF;
  CASE t.frequency
    WHEN 'weekly'   THEN RETURN (a - t.start_date) % 7 = 0;
    WHEN 'fortnight' THEN RETURN (a - t.start_date) % 14 = 0;
    WHEN 'monthly', 'quarterly', 'half-yearly', 'yearly' THEN
      v_step := CASE t.frequency WHEN 'monthly' THEN 1 WHEN 'quarterly' THEN 3 WHEN 'half-yearly' THEN 6 ELSE 12 END;
      v_months := (extract(year FROM a)::int - extract(year FROM t.start_date)::int) * 12
                  + extract(month FROM a)::int - extract(month FROM t.start_date)::int;
      v_dom := COALESCE(t.day_of_month, extract(day FROM t.start_date)::int);
      RETURN v_months % v_step = 0
         AND extract(day FROM a)::int =
             LEAST(v_dom, extract(day FROM (date_trunc('month', a) + interval '1 month - 1 day'))::int);
    WHEN 'end-of-1st-week', 'end-of-2nd-week', 'end-of-3rd-week', 'end-of-4rth-week' THEN
      IF a = t.start_date THEN RETURN true; END IF;
      IF date_trunc('month', a) = date_trunc('month', t.start_date) THEN RETURN false; END IF;
      v_n := CASE t.frequency WHEN 'end-of-1st-week' THEN 1 WHEN 'end-of-2nd-week' THEN 2
                              WHEN 'end-of-3rd-week' THEN 3 ELSE 4 END;
      v_first := date_trunc('month', a)::date;
      v_target := v_first
                  + ((extract(dow FROM t.start_date)::int - extract(dow FROM v_first)::int + 7) % 7)
                  + (v_n - 1) * 7;
      RETURN a = v_target AND date_trunc('month', v_target) = date_trunc('month', a);
    ELSE RETURN a = t.start_date;
  END CASE;
END $$;

CREATE OR REPLACE FUNCTION public.generate_checklist_rows(
  p_date date DEFAULT (now() AT TIME ZONE 'Asia/Kolkata')::date
)
RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  t public.checklist_templates;
  v_due boolean;
  v_d date;
  v_n int;
  v_count int := 0;
  v_time text;
BEGIN
  FOR t IN
    SELECT * FROM public.checklist_templates
     WHERE is_active AND start_date <= p_date AND (end_date IS NULL OR end_date >= p_date)
  LOOP
    v_due := false;
    IF NOT public.checklist_is_excluded(p_date, t.doer) THEN
      IF t.frequency = 'daily' THEN
        v_due := true;
      ELSIF t.frequency = 'alternate-day' THEN
        v_n := 0;
        FOR v_d IN SELECT g::date FROM generate_series(t.start_date, p_date - 1, interval '1 day') g LOOP
          IF NOT public.checklist_is_excluded(v_d, t.doer) THEN v_n := v_n + 1; END IF;
        END LOOP;
        v_due := v_n % 2 = 0;
      ELSE
        -- Due today if today is the rule's date, or the rule's date fell on an
        -- excluded day and today is the first working day after it.
        v_d := p_date;
        FOR i IN 0..30 LOOP
          IF public.checklist_anchor_matches(t, v_d) THEN v_due := true; EXIT; END IF;
          v_d := v_d - 1;
          EXIT WHEN NOT public.checklist_is_excluded(v_d, t.doer);
        END LOOP;
      END IF;
    END IF;

    IF v_due AND NOT EXISTS (
      SELECT 1 FROM public.checklist c
       WHERE c.name = t.doer AND c.task_description = t.description
         AND c.planned_date >= p_date AND c.planned_date < p_date + 1
    ) THEN
      v_time := COALESCE(t.due_time, '00:00');
      INSERT INTO public.checklist
        (department, given_by, name, task_description, frequency, duration,
         enable_reminder, require_attachment, task_start_date, planned_date, status)
      VALUES
        (t.department, t.given_by, t.doer, t.description, t.frequency, t.duration,
         CASE WHEN t.enable_reminder THEN 'yes' ELSE 'no' END,
         CASE WHEN t.require_attachment THEN 'yes' ELSE 'no' END,
         (t.start_date::text || ' ' || v_time)::timestamp,
         (p_date::text || ' ' || v_time)::timestamp,
         'pending');
      v_count := v_count + 1;
    END IF;
  END LOOP;
  RETURN v_count;
END $$;

GRANT EXECUTE ON FUNCTION public.checklist_is_excluded(date, text) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.checklist_anchor_matches(public.checklist_templates, date) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.generate_checklist_rows(date) TO anon, authenticated, service_role;

-- Runs daily at 18:35 UTC = 00:05 IST, so the function sees the new IST date.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'checklist-generate-daily-rows';
    PERFORM cron.schedule('checklist-generate-daily-rows', '35 18 * * *',
                          'select public.generate_checklist_rows()');
  ELSE
    RAISE NOTICE 'pg_cron is not enabled — enable it (Database → Extensions) and re-run this file to schedule the job.';
  END IF;
END $$;
