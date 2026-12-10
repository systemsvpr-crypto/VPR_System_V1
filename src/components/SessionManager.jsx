import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import useAuthStore, { SESSION_EXPIRY_MS } from '../store/authStore';
import { logHeartbeat, HEARTBEAT_INTERVAL_MS } from '../services/userActivityService';

const ACTIVITY_REFRESH_THROTTLE_MS = 15 * 1000;
const EXPIRY_POLL_INTERVAL_MS = 15 * 1000;
const ACTIVITY_EVENTS = ['mousedown', 'keydown', 'touchstart', 'scroll', 'click'];

const SessionManager = () => {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const user = useAuthStore((state) => state.user);
  const expiresAt = useAuthStore((state) => state.expiresAt);
  const lastRefreshRef = useRef(0);

  const expireSession = () => {
    const state = useAuthStore.getState();
    if (!state.isAuthenticated && !state.user) return;
    state.logout();
    toast.error('Session expired due to 15 minutes of inactivity. Please sign in again.', {
      id: 'session-expired',
    });
    if (window.location.pathname !== '/login') {
      navigate('/login', { replace: true });
    }
  };

  // Active-time heartbeat for user_daily_activity: every minute, count that
  // minute as worked only if the tab is visible and the user did something in
  // it recently. Activity refreshes expiresAt (throttled to 15s), so the last
  // activity moment is expiresAt - SESSION_EXPIRY_MS.
  const userId = user?.user_id;
  useEffect(() => {
    if (!isAuthenticated || !userId) return;
    const intervalId = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      const { isAuthenticated: auth, expiresAt: exp } = useAuthStore.getState();
      if (!auth || typeof exp !== 'number' || Date.now() >= exp) return;
      const lastActivityAt = exp - SESSION_EXPIRY_MS;
      if (Date.now() - lastActivityAt > HEARTBEAT_INTERVAL_MS + ACTIVITY_REFRESH_THROTTLE_MS) return;
      logHeartbeat(userId);
    }, HEARTBEAT_INTERVAL_MS);
    return () => window.clearInterval(intervalId);
  }, [isAuthenticated, userId]);

  useEffect(() => {
    if (!isAuthenticated || !user) return;

    const checkExpiry = () => {
      const { isAuthenticated: auth, user: currentUser, expiresAt: exp } = useAuthStore.getState();
      if (!auth || !currentUser) return false;
      if (typeof exp !== 'number' || Date.now() >= exp) {
        expireSession();
        return false;
      }
      return true;
    };

    if (!checkExpiry()) return;

    const remainingMs = Math.max(0, expiresAt - Date.now());
    const timeoutId = window.setTimeout(checkExpiry, remainingMs + 50);
    const intervalId = window.setInterval(checkExpiry, EXPIRY_POLL_INTERVAL_MS);

    const handleActivity = () => {
      if (!checkExpiry()) return;
      const now = Date.now();
      if (now - lastRefreshRef.current >= ACTIVITY_REFRESH_THROTTLE_MS) {
        lastRefreshRef.current = now;
        useAuthStore.getState().refreshSession();
      }
    };

    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === 'hidden') return;
      checkExpiry();
    };

    ACTIVITY_EVENTS.forEach((eventName) => {
      window.addEventListener(eventName, handleActivity, { passive: true, capture: true });
    });
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    window.addEventListener('focus', handleVisibilityOrFocus);

    return () => {
      window.clearTimeout(timeoutId);
      window.clearInterval(intervalId);
      ACTIVITY_EVENTS.forEach((eventName) => {
        window.removeEventListener(eventName, handleActivity, { capture: true });
      });
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      window.removeEventListener('focus', handleVisibilityOrFocus);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthenticated, user, expiresAt, pathname]);

  return null;
};

export default SessionManager;
