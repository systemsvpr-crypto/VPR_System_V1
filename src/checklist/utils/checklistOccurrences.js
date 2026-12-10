// Expands a checklist_templates row (the recurring rule) into due dates.
// Mirrors the generator in BulkImportModal so a template yields the same
// dates the importer used to write one-row-per-occurrence.
//
// Dates are 'YYYY-MM-DD' strings throughout (local calendar, no timezone).

export const ymd = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export const parseYmd = (s) => {
  const [y, m, d] = String(s).slice(0, 10).split("-").map(Number);
  return new Date(y, m - 1, d);
};

const DAY_NAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const MONTH_STEP = { monthly: 1, quarterly: 3, "half-yearly": 6, yearly: 12 };
const END_OF_WEEK = {
  "end-of-1st-week": 1,
  "end-of-2nd-week": 2,
  "end-of-3rd-week": 3,
  "end-of-4rth-week": 4,
};

// Builds `isExcluded(date)` from the holiday list, the working-day calendar
// and the doer's weekly day off. Where the working-day calendar does not cover
// a date, Sundays are skipped instead.
export const makeExcludedChecker = ({ holidays = [], workingDays = [], dayOff = null }) => {
  const holidaySet = new Set(holidays);
  const workingSet = new Set(workingDays);
  const sorted = [...workingSet].sort();
  const minW = sorted[0];
  const maxW = sorted[sorted.length - 1];
  const off = dayOff ? String(dayOff).toLowerCase().trim() : null;
  return (d) => {
    const s = ymd(d);
    if (d.getDay() === 0) return true; // checklist never runs on Sundays
    if (holidaySet.has(s)) return true;
    if (off && DAY_NAMES[d.getDay()] === off) return true;
    if (minW && s >= minW && s <= maxW) return !workingSet.has(s);
    return d.getDay() === 0;
  };
};

const addMonthsClamped = (anchor, months, dom) => {
  const first = new Date(anchor.getFullYear(), anchor.getMonth() + months, 1);
  const last = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  return new Date(first.getFullYear(), first.getMonth(), Math.min(dom, last));
};

// Due dates of `template` from its start_date through `upTo` (inclusive).
export const generateDueDates = (template, upTo, isExcluded) => {
  const freq = String(template.frequency || "").toLowerCase();
  const start = parseYmd(template.start_date);
  let end = upTo;
  if (template.end_date) {
    const e = parseYmd(template.end_date);
    if (e < end) end = e;
  }
  const out = [];
  if (start > end) return out;

  const shiftForward = (d) => {
    const t = new Date(d);
    for (let i = 0; i < 60 && t <= end && isExcluded(t); i++) t.setDate(t.getDate() + 1);
    return t <= end && !isExcluded(t) ? t : null;
  };

  if (freq === "daily" || freq === "alternate-day") {
    let n = 0;
    for (const d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
      if (isExcluded(d)) continue;
      if (freq === "daily" || n % 2 === 0) out.push(ymd(d));
      n++;
    }
    return out;
  }

  if (END_OF_WEEK[freq]) {
    const weekNum = END_OF_WEEK[freq];
    const dow = start.getDay();
    const first = shiftForward(start);
    if (first) out.push(ymd(first));
    for (let k = 1; k <= 36; k++) {
      const m = new Date(start.getFullYear(), start.getMonth() + k, 1);
      if (m > end) break;
      const firstOcc = 1 + ((dow - m.getDay() + 7) % 7);
      const day = firstOcc + (weekNum - 1) * 7;
      if (day > new Date(m.getFullYear(), m.getMonth() + 1, 0).getDate()) continue;
      const t = shiftForward(new Date(m.getFullYear(), m.getMonth(), day));
      if (t) out.push(ymd(t));
    }
    return out;
  }

  const dom = template.day_of_month || start.getDate();
  for (let k = 0; k < 2000; k++) {
    let cur;
    if (freq === "weekly") cur = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 7 * k);
    else if (freq === "fortnight") cur = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 14 * k);
    else if (MONTH_STEP[freq]) cur = k === 0 ? new Date(start) : addMonthsClamped(start, MONTH_STEP[freq] * k, dom);
    else {
      // one-time or unknown: just the start date
      const t = shiftForward(start);
      if (t) out.push(ymd(t));
      break;
    }
    if (cur > end) break;
    const t = shiftForward(cur);
    if (t) out.push(ymd(t));
  }
  return out;
};
