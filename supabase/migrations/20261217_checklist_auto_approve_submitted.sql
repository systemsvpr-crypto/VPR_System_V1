-- Checklist has no approval step any more: a doer's submission is final.
-- Mark everything already submitted-but-unapproved as done.
UPDATE public.checklist
   SET admin_done = true
 WHERE submission_date IS NOT NULL
   AND admin_done IS NOT TRUE
   AND (status IS NULL OR status NOT IN ('rejected','extend','extended'));

UPDATE public.checklist_completions
   SET admin_done = true
 WHERE submission_date IS NOT NULL
   AND admin_done IS NOT TRUE
   AND status NOT IN ('rejected','extend','extended');
