// Data access for `checklist` — one row per occurrence of a recurring task
// (ChecklistTask.jsx expands a frequency into a year of rows up front).
// Every row has id === task_id (a DB trigger keeps them equal) because some
// pages key on `id` and others on `task_id`.
//
// Lifecycle of an occurrence:
//   pending          submission_date is null (or status 'extend' — an
//                    extension keeps the occurrence open at a later
//                    planned_date)
//   awaiting review  submission_date set, admin_done false
//   approved         admin_done true (+ admin_approved_by / _date)
//   rejected         submission_date cleared again, status 'rejected' and
//                    rejection_reason kept so approval history can show it
//
// These helpers back SalesDataPage (doer submit + admin "Mark Done") and the
// Settings history purge; approval-page helpers live in quickTaskApi.js.
import supabase from "../../SupabaseClient";
import {
  generateDueDates,
  makeExcludedChecker,
  parseYmd,
  ymd,
} from "../../utils/checklistOccurrences";
import {
  chunk,
  currentUserName,
  nowIST,
  scopeToCurrentUser,
  uploadProofFiles,
} from "./taskApiUtils";

export const CHECKLIST_PAGE_SIZE = 50;
export const CHECKLIST_PENDING_FILTER =
  "submission_date.is.null,status.in.(extend,extended)";
const BUCKET = "checklist";

// ───────────────────────── Template-based mode ─────────────────────────
// Recurring rules live in `checklist_templates`; only the outcome of a given
// date is stored, in `checklist_completions` (unique per template + date).
// Pending occurrences are computed here from the rule. Rows handed to the page
// keep the legacy `checklist` shape, with id = "t<templateId>_<YYYY-MM-DD>".
// If the new tables are missing or empty, every function below falls back to
// the legacy `checklist` table, so the page keeps working before the migration.
const OVERDUE_WINDOW_DAYS = 90;
const TPL_ID = /^t(\d+)_(\d{4}-\d{2}-\d{2})$/;
const occId = (templateId, due) => `t${templateId}_${due}`;
const parseOccId = (id) => {
  const m = TPL_ID.exec(String(id));
  return m ? { templateId: Number(m[1]), due: m[2] } : null;
};
const yesNo = (b) => (b ? "yes" : "no");

const toRow = (tpl, due, comp) => {
  const time = tpl.due_time || "00:00";
  const id = occId(tpl.id, due);
  const extended =
    comp && ["extend", "extended"].includes(comp.status) && comp.next_extend_date
      ? String(comp.next_extend_date).slice(0, 10)
      : null;
  const planned = `${extended || due}T${time}:00`;
  return {
    id,
    task_id: id,
    template_id: tpl.id,
    department: tpl.department,
    given_by: tpl.given_by,
    name: tpl.doer,
    task_description: tpl.description,
    frequency: tpl.frequency,
    duration: tpl.duration,
    priority: tpl.priority,
    enable_reminder: yesNo(tpl.enable_reminder),
    require_attachment: yesNo(tpl.require_attachment),
    task_start_date: `${tpl.start_date}T${time}:00`,
    planned_date: planned,
    due_date: due,
    status: comp?.status || "pending",
    submission_date: comp?.submission_date || null,
    remark: comp?.remark || null,
    image: comp?.image || null,
    image_urls: comp?.image_urls || null,
    image_location_data: comp?.image_location_data || null,
    next_extend_date: comp?.next_extend_date || null,
    approver: tpl.approver || null,
    admin_done: comp?.admin_done || false,
    admin_approved_by: comp?.admin_approved_by || null,
    admin_approval_date: comp?.admin_approval_date || null,
    rejection_reason: comp?.rejection_reason || null,
    created_at: comp?.created_at || tpl.created_at,
  };
};

// null → templates not usable (fall back to legacy).
const loadTemplates = async () => {
  let q = supabase.from("checklist_templates").select("*").eq("is_active", true);
  q = scopeToCurrentUser(q, "doer");
  const { data, error } = await q;
  if (error) return null;
  if (!data || data.length === 0) {
    // Empty for this user: only treat as "not migrated" if the table is empty for everyone.
    const { count, error: cErr } = await supabase
      .from("checklist_templates")
      .select("id", { count: "exact", head: true });
    if (cErr || !count) return null;
  }
  return data || [];
};

const loadCalendar = async (doers) => {
  const [h, w, u] = await Promise.all([
    supabase.from("holidays").select("holiday_date"),
    supabase.from("working_day_calender").select("working_date").limit(5000),
    supabase.from("checklist_users").select("user_name, day_off").in("user_name", doers),
  ]);
  const dayOff = {};
  (u.data || []).forEach((r) => {
    dayOff[String(r.user_name).toLowerCase().trim()] = r.day_off;
  });
  return {
    holidays: (h.data || []).map((r) => r.holiday_date),
    workingDays: (w.data || []).map((r) => r.working_date),
    dayOff,
  };
};

const fetchTemplatePending = async (templates) => {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const todayStr = ymd(today);
  const lookback = new Date(today);
  lookback.setDate(lookback.getDate() - OVERDUE_WINDOW_DAYS);
  const lookbackStr = ymd(lookback);
  const horizon = new Date(today);
  horizon.setFullYear(horizon.getFullYear() + 1);

  const doers = [...new Set(templates.map((t) => t.doer))];
  const cal = await loadCalendar(doers);

  const ids = templates.map((t) => t.id);
  const comps = [];
  for (const part of chunk(ids, 200)) {
    const { data } = await supabase
      .from("checklist_completions")
      .select("*")
      .in("template_id", part)
      .gte("due_date", lookbackStr);
    comps.push(...(data || []));
  }
  const compMap = new Map(comps.map((c) => [`${c.template_id}_${c.due_date}`, c]));

  const rows = [];
  for (const tpl of templates) {
    const excluded = makeExcludedChecker({
      holidays: cal.holidays,
      workingDays: cal.workingDays,
      dayOff: cal.dayOff[String(tpl.doer).toLowerCase().trim()],
    });
    const dates = generateDueDates(tpl, horizon, excluded);
    let upcomingTaken = false;
    for (const due of dates) {
      const comp = compMap.get(`${tpl.id}_${due}`);
      const open =
        !comp ||
        !comp.submission_date ||
        ["extend", "extended"].includes(comp.status);
      if (!open) continue;
      if (due > todayStr) {
        if (upcomingTaken) continue; // only the next occurrence of a series
        upcomingTaken = true;
      } else if (due < lookbackStr) {
        continue;
      }
      rows.push(toRow(tpl, due, comp));
    }
  }
  rows.sort((a, b) => String(a.planned_date).localeCompare(String(b.planned_date)));
  return rows;
};

// Keeps the legacy `checklist` row for the same series/date in step, so the
// pages not yet moved to templates (dashboards, reminders, approvals) stay right.
const syncLegacy = async (tpl, due, updates) => {
  try {
    const next = ymd(new Date(parseYmd(due).getTime() + 86400000));
    await supabase
      .from("checklist")
      .update(updates)
      .eq("name", tpl.doer)
      .eq("task_description", tpl.description)
      .gte("planned_date", `${due}T00:00:00`)
      .lt("planned_date", `${next}T00:00:00`);
  } catch (err) {
    console.warn("Legacy checklist sync skipped:", err?.message || err);
  }
};

const getTemplate = async (id) => {
  const { data } = await supabase.from("checklist_templates").select("*").eq("id", id).maybeSingle();
  return data;
};

// Pending occurrences, earliest due first (SalesDataPage pages by 50).
export const fetchChecklistPendingApi = async ({ page = 1, pageSize = CHECKLIST_PAGE_SIZE } = {}) => {
  const templates = await loadTemplates();
  if (templates) {
    // Computed in one go, so only page 1 carries data.
    if (page > 1) return { data: [], page, hasMore: false };
    return { data: await fetchTemplatePending(templates), page: 1, hasMore: false };
  }
  const from = (Math.max(1, page) - 1) * pageSize;
  let query = supabase
    .from("checklist")
    .select("*")
    .or(CHECKLIST_PENDING_FILTER)
    .order("planned_date", { ascending: true })
    .order("task_id", { ascending: true })
    .range(from, from + pageSize - 1);
  query = scopeToCurrentUser(query);
  const { data, error } = await query;
  if (error) throw error;
  return { data: data || [], page: Math.max(1, page), hasMore: (data || []).length === pageSize };
};

// Submitted occurrences, most recent first.
export const fetchChecklistHistoryApi = async ({ page = 1, pageSize = CHECKLIST_PAGE_SIZE } = {}) => {
  if (await loadTemplates()) {
    const from = (Math.max(1, page) - 1) * pageSize;
    let q = supabase
      .from("checklist_completions")
      .select("*, tpl:checklist_templates!inner(*)")
      .not("submission_date", "is", null)
      .order("submission_date", { ascending: false })
      .range(from, from + pageSize - 1);
    q = scopeToCurrentUser(q, "tpl.doer");
    const { data, error } = await q;
    if (error) throw error;
    const rows = (data || []).map((c) => toRow(c.tpl, c.due_date, c));
    return { data: rows, page: Math.max(1, page), hasMore: rows.length === pageSize };
  }
  const from = (Math.max(1, page) - 1) * pageSize;
  let query = supabase
    .from("checklist")
    .select("*")
    .not("submission_date", "is", null)
    .order("submission_date", { ascending: false })
    .range(from, from + pageSize - 1);
  query = scopeToCurrentUser(query);
  const { data, error } = await query;
  if (error) throw error;
  return { data: data || [], page: Math.max(1, page), hasMore: (data || []).length === pageSize };
};

// Doer submission from SalesDataPage:
// [{ taskId, status: "yes"|"no", remarks, image: { name, type, previewUrl } | null, … }]
// Returns the updated rows.
export const submitChecklistApi = async (items = []) => {
  const updated = [];
  for (const item of items) {
    const taskId = item.taskId ?? item.task_id ?? item.id;
    if (taskId === undefined || taskId === null) continue;
    const occ = parseOccId(taskId);
    if (occ) {
      const tpl = await getTemplate(occ.templateId);
      if (!tpl) throw new Error("Checklist template not found");
      const comp = {
        template_id: occ.templateId,
        due_date: occ.due,
        status: item.status || "yes",
        remark: item.remarks ?? item.remark ?? null,
        submission_date: nowIST(),
        // No approver chosen at assign time: submitted = final done.
        // Otherwise it waits for that approver on the Approval page.
        admin_done: !tpl.approver,
        rejection_reason: null,
      };
      if (item.image) {
        const urls = await uploadProofFiles(BUCKET, taskId, [item.image]);
        if (urls.length) {
          comp.image = urls[0];
          comp.image_urls = urls;
        }
      }
      const { data, error } = await supabase
        .from("checklist_completions")
        .upsert(comp, { onConflict: "template_id,due_date" })
        .select()
        .single();
      if (error) throw error;
      const { template_id, due_date, ...legacy } = comp;
      await syncLegacy(tpl, occ.due, legacy);
      updated.push(toRow(tpl, occ.due, data));
      continue;
    }
    const { data: cur } = await supabase
      .from("checklist")
      .select("approver")
      .eq("task_id", taskId)
      .maybeSingle();
    const updates = {
      status: item.status || "yes",
      remark: item.remarks ?? item.remark ?? null,
      submission_date: nowIST(),
      admin_done: !cur?.approver, // approver set → waits for approval
    };
    if (item.image) {
      const urls = await uploadProofFiles(BUCKET, taskId, [item.image]);
      if (urls.length) {
        updates.image = urls[0];
        updates.image_urls = urls;
      }
    }
    const { data, error } = await supabase
      .from("checklist")
      .update(updates)
      .eq("task_id", taskId)
      .select();
    if (error) throw error;
    updated.push(...(data || []));
  }
  return updated;
};

// Admin "Mark Done" on submitted rows. Returns { data, error } (never
// throws) — SalesDataPage destructures `error` itself.
export const postChecklistAdminDoneAPI = async (ids = []) => {
  try {
    const list = (Array.isArray(ids) ? ids : [ids])
      .map((v) => (v && typeof v === "object" ? v.task_id ?? v.id : v))
      .filter((v) => v !== undefined && v !== null);
    const data = [];
    const tplIds = list.filter((v) => parseOccId(v));
    for (const id of tplIds) {
      const occ = parseOccId(id);
      const upd = {
        admin_done: true,
        admin_approved_by: currentUserName() || "Admin",
        admin_approval_date: nowIST(),
        rejection_reason: null,
      };
      const { data: rows, error } = await supabase
        .from("checklist_completions")
        .update(upd)
        .eq("template_id", occ.templateId)
        .eq("due_date", occ.due)
        .select();
      if (error) return { data, error };
      data.push(...(rows || []));
      const tpl = await getTemplate(occ.templateId);
      if (tpl) await syncLegacy(tpl, occ.due, upd);
    }
    list.splice(0, list.length, ...list.filter((v) => !parseOccId(v)));
    for (const part of chunk(list)) {
      const { data: rows, error } = await supabase
        .from("checklist")
        .update({
          admin_done: true,
          admin_approved_by: currentUserName() || "Admin",
          admin_approval_date: nowIST(),
          rejection_reason: null,
        })
        .in("task_id", part)
        .select();
      if (error) return { data, error };
      data.push(...(rows || []));
    }
    return { data, error: null };
  } catch (error) {
    return { data: null, error };
  }
};

// Settings → "Purge history": permanently removes approved occurrences
// submitted more than `days` days ago. Returns { count }.
export const bulkDeleteApprovedChecklists = async (days = 90) => {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - (Number(days) || 0));
  const cutoffDate = cutoff.toISOString().split("T")[0];
  const { error, count } = await supabase
    .from("checklist")
    .delete({ count: "exact" })
    .eq("admin_done", true)
    .lt("submission_date", cutoffDate);
  if (error) throw error;
  return { count: count || 0 };
};
