-- Checklist tasks: the admin who assigns a task chooses who (if anyone) must
-- approve the doer's submission.
--   approver IS NULL  -> the doer's "done" is final (admin_done = true on submit)
--   approver = <name> -> the submission waits in that user's Approval page until
--                        they approve it; only then is the task completed.
-- Delegation tasks are unaffected: the doer's done is always final.
ALTER TABLE public.checklist           ADD COLUMN IF NOT EXISTS approver text;
ALTER TABLE public.checklist_templates ADD COLUMN IF NOT EXISTS approver text;

-- Rows made by generate_checklist_rows() (cron) inherit the template's approver.
CREATE OR REPLACE FUNCTION public.checklist_inherit_approver()
RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.approver IS NULL THEN
    SELECT t.approver INTO NEW.approver
      FROM public.checklist_templates t
     WHERE t.doer = NEW.name AND t.description = NEW.task_description AND t.is_active
     ORDER BY t.id DESC
     LIMIT 1;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_checklist_inherit_approver ON public.checklist;
CREATE TRIGGER trg_checklist_inherit_approver
  BEFORE INSERT ON public.checklist
  FOR EACH ROW EXECUTE FUNCTION public.checklist_inherit_approver();

-- The Task Management list reads this view; `c.*` is expanded when a view is
-- created, so it must be rebuilt to expose the new `approver` column.
drop view if exists public.checklist_unique_tasks;
create view public.checklist_unique_tasks
with (security_invoker = true) as
select s.*
from (
  select
    c.*,
    row_number() over (series order by c.planned_date desc nulls last, c.task_id desc) as series_rank,
    count(*) over (series) as open_occurrences
  from public.checklist c
  where (c.submission_date is null or c.status in ('extend', 'extended'))
    and c.is_deleted = false
  window series as (
    partition by
      coalesce(btrim(c.department), ''),
      coalesce(btrim(c.task_description), ''),
      coalesce(btrim(c.name), '')
  )
) s
where s.series_rank = 1;
grant select on public.checklist_unique_tasks to anon, authenticated, service_role;
