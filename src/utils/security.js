/**
 * Security & Storage Sanitizer
 * - Purges sensitive credentials (password_hash, passwords, tokens)
 * - Removes legacy localStorage auth state ('user', 'vpr-systems') so closing the tab always logs out
 * - Validates and strips sensitive fields from sessionStorage auth state
 */
export const sanitizeLocalStorage = () => {
  if (typeof window === "undefined") return;

  try {
    const redundantOrSensitiveKeys = [
      "password",
      "password_hash",
      "token",
      "auth_token",
      "can_self_assign",
      "email_id",
      "phone",
      "contact",
      "hasSeenLanguageHint",
    ];

    const optionalKeys = [
      "designation",
      "profile_image",
      "department",
      "division",
      "user_access",
      "page_access",
    ];

    if (window.localStorage) {
      // Never retain VPR login state in localStorage across tabs/restarts
      localStorage.removeItem("user");
      localStorage.removeItem("vpr-systems");

      redundantOrSensitiveKeys.forEach((key) => {
        localStorage.removeItem(key);
      });

      optionalKeys.forEach((key) => {
        const val = localStorage.getItem(key);
        if (val === "" || val === "null" || val === "undefined" || val === null) {
          localStorage.removeItem(key);
        }
      });
    }

    if (window.sessionStorage) {
      redundantOrSensitiveKeys.forEach((key) => {
        sessionStorage.removeItem(key);
      });

      // Purge password_hash and password from 'user' in sessionStorage
      const rawUser = sessionStorage.getItem("user");
      if (rawUser) {
        try {
          const userObj = JSON.parse(rawUser);
          if (userObj && typeof userObj === "object") {
            let touched = false;
            if ("password_hash" in userObj) {
              delete userObj.password_hash;
              touched = true;
            }
            if ("password" in userObj) {
              delete userObj.password;
              touched = true;
            }
            if (touched) {
              sessionStorage.setItem("user", JSON.stringify(userObj));
            }
          }
        } catch {
          sessionStorage.removeItem("user");
        }
      }

      // Validate expiry & purge sensitive fields from Zustand persisted store 'vpr-systems' in sessionStorage
      const rawVpr = sessionStorage.getItem("vpr-systems");
      if (rawVpr) {
        try {
          const vprObj = JSON.parse(rawVpr);
          const state = vprObj?.state;
          const isExpired =
            !state?.isAuthenticated ||
            !state?.user ||
            typeof state?.expiresAt !== "number" ||
            Date.now() >= state.expiresAt;

          if (isExpired) {
            sessionStorage.removeItem("vpr-systems");
            sessionStorage.removeItem("user");
          } else if (state?.user) {
            let touched = false;
            if ("password_hash" in state.user) {
              delete state.user.password_hash;
              touched = true;
            }
            if ("password" in state.user) {
              delete state.user.password;
              touched = true;
            }
            if (touched) {
              sessionStorage.setItem("vpr-systems", JSON.stringify(vprObj));
            }
          }
        } catch {
          sessionStorage.removeItem("vpr-systems");
          sessionStorage.removeItem("user");
        }
      }
    }
  } catch {
    // Fail-safe: never throw
  }
};
