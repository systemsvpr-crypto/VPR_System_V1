import { supabase, fetchAllRows } from '../supabase';

// Login/logout/active-time logging into user_daily_activity (one row per user
// per day; see supabase/migrations/20261218_add_user_daily_activity.sql).
// Logging must never break the app, so every write swallows its own errors.

export const HEARTBEAT_INTERVAL_MS = 60 * 1000;

const callRpc = async (fn, args) => {
  try {
    const { error } = await supabase.rpc(fn, args);
    if (error) console.warn(`${fn} failed:`, error.message || error);
  } catch (err) {
    console.warn(`${fn} failed:`, err?.message || err);
  }
};

export const logLogin = (userId) => {
  if (!userId) return;
  callRpc('log_user_login', { p_user_id: userId });
};

export const logHeartbeat = (userId, seconds = HEARTBEAT_INTERVAL_MS / 1000) => {
  if (!userId) return;
  callRpc('log_user_heartbeat', { p_user_id: userId, p_seconds: Math.round(seconds) });
};

export const logLogout = (userId, { auto = false, at = null } = {}) => {
  if (!userId) return;
  callRpc('log_user_logout', {
    p_user_id: userId,
    p_auto: auto,
    p_at: at ? new Date(at).toISOString() : null,
  });
};

// Admin report: rows between two dates (YYYY-MM-DD, inclusive) with the user's
// name / department / designation.
export const fetchUserDailyActivity = async ({ fromDate, toDate }) => {
  return fetchAllRows(() =>
    supabase
      .from('user_daily_activity')
      .select('*, users(user_id, full_name, username, department, designation)')
      .gte('work_date', fromDate)
      .lte('work_date', toDate)
      .order('work_date', { ascending: false })
      .order('first_login_at', { ascending: true })
  );
};
