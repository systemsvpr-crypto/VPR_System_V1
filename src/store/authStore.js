import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import { logLogin, logLogout } from '../services/userActivityService';

export const SESSION_EXPIRY_MS = 15 * 60 * 1000; // 15 minutes
export const AUTH_STORAGE_KEY = 'vpr-systems';

const AUTH_STORAGE_KEYS = [
  'user',
  'user-name',
  'role',
  'user-id',
  'email_id',
  'phone',
  'can_self_assign',
  'token',
  'auth_token',
  'profile_image',
  'department',
  'division',
  'user_access',
  'page_access',
  'designation',
  AUTH_STORAGE_KEY,
];

const stripSensitiveFields = (userObj) => {
  if (!userObj || typeof userObj !== 'object') return userObj;
  const { password_hash: _ph, password: _pw, ...cleanUser } = userObj;
  return cleanUser;
};

export const clearAuthStorage = () => {
  if (typeof window === 'undefined') return;
  try {
    AUTH_STORAGE_KEYS.forEach((key) => {
      window.localStorage?.removeItem(key);
      window.sessionStorage?.removeItem(key);
    });
    window.sessionStorage?.removeItem('username');
  } catch {
    // Ignore storage access errors
  }
};

const syncSessionUserRecord = (cleanUser) => {
  if (typeof window === 'undefined') return;
  try {
    if (cleanUser) {
      window.sessionStorage?.setItem('user', JSON.stringify(cleanUser));
    } else {
      window.sessionStorage?.removeItem('user');
    }
    // Never keep auth state in localStorage so closing the tab logs the user out
    window.localStorage?.removeItem('user');
    window.localStorage?.removeItem(AUTH_STORAGE_KEY);
  } catch {
    // Ignore storage access errors
  }
};

export const getSessionUser = () => {
  if (typeof window === 'undefined') return null;
  try {
    const rawVpr = window.sessionStorage?.getItem(AUTH_STORAGE_KEY);
    if (!rawVpr) return null;
    const parsed = JSON.parse(rawVpr);
    const state = parsed?.state;
    if (
      !state?.isAuthenticated ||
      !state?.user ||
      typeof state?.expiresAt !== 'number' ||
      Date.now() >= state.expiresAt
    ) {
      return null;
    }
    return state.user;
  } catch {
    return null;
  }
};

const useAuthStore = create(
  persist(
    (set, get) => ({
      isAuthenticated: false,
      user: null,
      loginAt: null,
      expiresAt: null,

      login: (userObj) => {
        const cleanUser = stripSensitiveFields(userObj);
        const now = Date.now();
        syncSessionUserRecord(cleanUser);
        set({
          isAuthenticated: true,
          user: cleanUser,
          loginAt: now,
          expiresAt: now + SESSION_EXPIRY_MS,
        });
        logLogin(cleanUser?.user_id);
      },

      updateUser: (userObj) => {
        const { isAuthenticated, expiresAt } = get();
        if (!isAuthenticated || typeof expiresAt !== 'number' || Date.now() >= expiresAt) {
          get().logout();
          return;
        }
        const cleanUser = stripSensitiveFields(userObj);
        syncSessionUserRecord(cleanUser);
        set({ user: cleanUser });
      },

      refreshSession: () => {
        const { isAuthenticated, user, expiresAt } = get();
        if (!isAuthenticated || !user || typeof expiresAt !== 'number') {
          return false;
        }
        const now = Date.now();
        if (now >= expiresAt) {
          get().logout();
          return false;
        }
        set({ expiresAt: now + SESSION_EXPIRY_MS });
        return true;
      },

      isSessionValid: () => {
        const { isAuthenticated, user, expiresAt } = get();
        return Boolean(
          isAuthenticated &&
          user &&
          typeof expiresAt === 'number' &&
          Date.now() < expiresAt
        );
      },

      logout: () => {
        // Record the logout in user_daily_activity. A session past its expiry
        // is the 15-min inactivity logout: it ended at expiresAt, not now
        // (the tab may have been asleep or reopened later).
        const { user: prevUser, expiresAt: prevExpiresAt } = get();
        if (prevUser?.user_id) {
          const expired = typeof prevExpiresAt === 'number' && Date.now() >= prevExpiresAt;
          logLogout(prevUser.user_id, expired ? { auto: true, at: prevExpiresAt } : { auto: false });
        }
        set({
          isAuthenticated: false,
          user: null,
          loginAt: null,
          expiresAt: null,
        });
        clearAuthStorage();
      },
    }),
    {
      name: AUTH_STORAGE_KEY,
      storage: createJSONStorage(() => sessionStorage),
      onRehydrateStorage: () => (state) => {
        if (!state) return;
        const valid = Boolean(
          state.isAuthenticated &&
          state.user &&
          typeof state.expiresAt === 'number' &&
          Date.now() < state.expiresAt
        );
        if (!valid) {
          state.logout();
        } else {
          syncSessionUserRecord(stripSensitiveFields(state.user));
        }
      },
    }
  )
);

export default useAuthStore;
