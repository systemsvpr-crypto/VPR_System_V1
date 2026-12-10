-- User daily activity: ONE row per user per day (IST), for admin productivity reports.
--
-- The app logs a user out after 15 min of inactivity, so a user can log in many
-- times a day. Instead of one row per login/logout, every login, heartbeat and
-- logout of the day updates the same row:
--   first_login_at    first login of the day (never overwritten)
--   last_logout_at    latest logout of the day (manual, or the moment the
--                     15-min inactivity expiry hit)
--   last_activity_at  latest login / heartbeat
--   active_seconds    time the user was actually working (heartbeats of 60s are
--                     sent only while the user is active in the app)
--   login_count       logins that day
--   auto_logout_count inactivity logouts that day
--
-- Writes go only through the SECURITY DEFINER functions below so the counters
-- are incremented atomically.

CREATE TABLE IF NOT EXISTS public.user_daily_activity (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid NOT NULL REFERENCES public.users(user_id) ON DELETE CASCADE,
  work_date          date NOT NULL,
  first_login_at     timestamptz,
  last_logout_at     timestamptz,
  last_activity_at   timestamptz,
  last_heartbeat_at  timestamptz,
  active_seconds     integer NOT NULL DEFAULT 0,
  login_count        integer NOT NULL DEFAULT 0,
  auto_logout_count  integer NOT NULL DEFAULT 0,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT user_daily_activity_user_date_uniq UNIQUE (user_id, work_date)
);

CREATE INDEX IF NOT EXISTS user_daily_activity_work_date_idx
  ON public.user_daily_activity (work_date DESC);

-- "Today" in India, whatever the server timezone is.
CREATE OR REPLACE FUNCTION public.ist_today()
RETURNS date LANGUAGE sql STABLE AS $$
  SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date;
$$;

-- Called on every successful login.
CREATE OR REPLACE FUNCTION public.log_user_login(p_user_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO public.user_daily_activity
    (user_id, work_date, first_login_at, last_activity_at, login_count)
  VALUES (p_user_id, public.ist_today(), now(), now(), 1)
  ON CONFLICT (user_id, work_date) DO UPDATE SET
    first_login_at   = COALESCE(user_daily_activity.first_login_at, EXCLUDED.first_login_at),
    last_activity_at = now(),
    login_count      = user_daily_activity.login_count + 1,
    updated_at       = now();
END;
$$;

-- Called every 60s while the user is active. Adds the seconds to today's row
-- (creating it if the user stayed logged in across midnight). Capped at 120s per
-- call, and a heartbeat arriving < 45s after the previous one is ignored, so
-- several open tabs do not double-count.
CREATE OR REPLACE FUNCTION public.log_user_heartbeat(p_user_id uuid, p_seconds integer DEFAULT 60)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_secs integer := LEAST(GREATEST(COALESCE(p_seconds, 0), 0), 120);
BEGIN
  INSERT INTO public.user_daily_activity
    (user_id, work_date, first_login_at, last_activity_at, last_heartbeat_at, active_seconds)
  VALUES (p_user_id, public.ist_today(), now(), now(), now(), v_secs)
  ON CONFLICT (user_id, work_date) DO UPDATE SET
    active_seconds = user_daily_activity.active_seconds
      + CASE
          WHEN user_daily_activity.last_heartbeat_at IS NULL
            OR now() - user_daily_activity.last_heartbeat_at >= interval '45 seconds'
          THEN v_secs ELSE 0
        END,
    last_heartbeat_at = CASE
          WHEN user_daily_activity.last_heartbeat_at IS NULL
            OR now() - user_daily_activity.last_heartbeat_at >= interval '45 seconds'
          THEN now() ELSE user_daily_activity.last_heartbeat_at
        END,
    last_activity_at = now(),
    updated_at       = now();
END;
$$;

-- Called on logout. p_auto = true for the 15-min inactivity expiry; p_at is when
-- the session really ended (for an expiry, the expiry moment, which can be
-- earlier than now if the laptop was asleep). Updates the user's latest row
-- on or before that date.
CREATE OR REPLACE FUNCTION public.log_user_logout(p_user_id uuid, p_auto boolean DEFAULT false, p_at timestamptz DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_at timestamptz := LEAST(COALESCE(p_at, now()), now());
BEGIN
  UPDATE public.user_daily_activity
  SET last_logout_at    = GREATEST(COALESCE(last_logout_at, v_at), v_at),
      auto_logout_count = auto_logout_count + CASE WHEN p_auto THEN 1 ELSE 0 END,
      updated_at        = now()
  WHERE id = (
    SELECT id FROM public.user_daily_activity
    WHERE user_id = p_user_id
      AND work_date <= (v_at AT TIME ZONE 'Asia/Kolkata')::date
    ORDER BY work_date DESC
    LIMIT 1
  );
END;
$$;

-- Grants + RLS: the app reads with the anon key; writes only via the functions.
GRANT SELECT ON TABLE public.user_daily_activity TO anon, authenticated;
GRANT ALL ON TABLE public.user_daily_activity TO service_role;
ALTER TABLE public.user_daily_activity ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow read access on user_daily_activity" ON public.user_daily_activity;
CREATE POLICY "Allow read access on user_daily_activity" ON public.user_daily_activity
  FOR SELECT USING (true);

GRANT EXECUTE ON FUNCTION public.log_user_login(uuid) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.log_user_heartbeat(uuid, integer) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.log_user_logout(uuid, boolean, timestamptz) TO anon, authenticated;

NOTIFY pgrst, 'reload schema';
