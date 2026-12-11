import { PAGES, DEFAULT_USER_PAGES, PAGE_TABS } from '../constants/index.js';

/**
 * Checks whether a user (or role string) has Admin / Super Admin privileges.
 * Matches ProtectedRoute and Sidebar: ADMIN and SUPER ADMIN bypass page_access/tab_access.
 */
export const isAdminRole = (userOrRole) => {
  const role = typeof userOrRole === 'string' ? userOrRole : userOrRole?.role;
  const upper = String(role || '').trim().toUpperCase();
  return upper === 'SUPER ADMIN' || upper.includes('ADMIN');
};

/**
 * Returns full access object containing all pages and all sub-tabs.
 */
export const getFullPageAccess = () => ({
  page_access: PAGES.map((p) => p.id),
  tab_access: Object.fromEntries(
    Object.entries(PAGE_TABS).map(([pageId, tabs]) => [pageId, tabs.map((t) => t.id)])
  ),
});

/**
 * Returns completely empty access object.
 */
export const getEmptyPageAccess = () => ({
  page_access: [],
  tab_access: {},
});

/**
 * Normalizes a user's stored page_access and tab_access for editing.
 * Preserves existing tab selections and fills default-enabled tabs for granted
 * pages whose tab_access entry was previously undefined (legacy default).
 */
export const normalizeUserAccess = (user) => {
  const pageAccess = Array.isArray(user?.page_access)
    ? [...new Set(user.page_access)]
    : [...DEFAULT_USER_PAGES];

  const rawTabAccess =
    user?.tab_access && typeof user.tab_access === 'object' && !Array.isArray(user.tab_access)
      ? user.tab_access
      : {};

  const tabAccess = {};
  Object.entries(rawTabAccess).forEach(([pageId, tabs]) => {
    if (Array.isArray(tabs)) {
      tabAccess[pageId] = [...new Set(tabs)];
    }
  });

  Object.entries(PAGE_TABS).forEach(([pageId, tabs]) => {
    if (pageAccess.includes(pageId) && rawTabAccess[pageId] === undefined) {
      tabAccess[pageId] = tabs.filter((t) => !t.defaultDisabled).map((t) => t.id);
    }
  });

  return {
    page_access: pageAccess,
    tab_access: tabAccess,
  };
};

/**
 * Strips tabs marked defaultDisabled (e.g. when demoting an Admin to USER).
 */
export const stripDefaultDisabledTabs = (tabAccess = {}) => {
  const next = {};
  Object.entries(tabAccess || {}).forEach(([pageId, tabs]) => {
    if (!Array.isArray(tabs)) return;
    const disabledSet = new Set(
      (PAGE_TABS[pageId] || []).filter((t) => t.defaultDisabled).map((t) => t.id)
    );
    next[pageId] = tabs.filter((id) => !disabledSet.has(id));
  });
  return next;
};

/**
 * Checks whether a user can access Product Transfer under Stock Management.
 * Always enabled for Admin / Super Admin; for standard users requires explicit
 * tab_access['stock-management'] grant.
 */
export const canAccessProductTransfer = (user) => {
  if (!user) return false;
  if (isAdminRole(user) || user.Admin === 'Yes') return true;
  const stockTabs = user.tab_access?.['stock-management'];
  return Array.isArray(stockTabs) && stockTabs.includes('product-transfer');
};

/**
 * Returns default access object for a standard user.
 */
export const getDefaultPageAccess = () =>
  normalizeUserAccess({ page_access: DEFAULT_USER_PAGES, tab_access: {} });

/**
 * Toggles a top-level page in access state.
 */
export const togglePageInAccess = (access, pageId) => {
  const currentPages = access?.page_access || [];
  const currentTabs = access?.tab_access || {};

  if (currentPages.includes(pageId)) {
    const { [pageId]: _removed, ...restTabs } = currentTabs;
    return {
      page_access: currentPages.filter((id) => id !== pageId),
      tab_access: restTabs,
    };
  }

  const pageTabs = PAGE_TABS[pageId];
  const tabUpdate = pageTabs
    ? { [pageId]: pageTabs.filter((t) => !t.defaultDisabled).map((t) => t.id) }
    : {};

  return {
    page_access: [...currentPages, pageId],
    tab_access: { ...currentTabs, ...tabUpdate },
  };
};

/**
 * Toggles a sub-tab for a given page. Ensures the parent page is enabled when turning a tab on.
 */
export const toggleTabInAccess = (access, pageId, tabId) => {
  const currentPages = access?.page_access || [];
  const currentTabs = access?.tab_access?.[pageId] || [];
  const isRemoving = currentTabs.includes(tabId);

  const nextTabs = isRemoving
    ? currentTabs.filter((id) => id !== tabId)
    : [...currentTabs, tabId];

  const nextPages =
    !isRemoving && !currentPages.includes(pageId)
      ? [...currentPages, pageId]
      : currentPages;

  return {
    page_access: nextPages,
    tab_access: {
      ...(access?.tab_access || {}),
      [pageId]: nextTabs,
    },
  };
};

/**
 * Selects or clears all sub-tabs for a given page.
 */
export const setAllTabsForPage = (access, pageId, selectAll) => {
  const currentPages = access?.page_access || [];
  const currentTabAccess = access?.tab_access || {};

  if (selectAll) {
    const pageTabs = PAGE_TABS[pageId]?.map((t) => t.id) || [];
    const nextPages = currentPages.includes(pageId)
      ? currentPages
      : [...currentPages, pageId];

    return {
      page_access: nextPages,
      tab_access: {
        ...currentTabAccess,
        [pageId]: [...pageTabs],
      },
    };
  }

  const { [pageId]: _removed, ...restTabs } = currentTabAccess;
  return {
    page_access: currentPages,
    tab_access: restTabs,
  };
};

/**
 * Order-independent equality check for two access objects.
 */
export const areAccessEqual = (a, b) => {
  const pagesA = [...new Set(a?.page_access || [])].sort();
  const pagesB = [...new Set(b?.page_access || [])].sort();

  if (pagesA.length !== pagesB.length) return false;
  for (let i = 0; i < pagesA.length; i++) {
    if (pagesA[i] !== pagesB[i]) return false;
  }

  const allTabKeys = new Set([
    ...Object.keys(PAGE_TABS),
    ...Object.keys(a?.tab_access || {}),
    ...Object.keys(b?.tab_access || {}),
  ]);

  for (const key of allTabKeys) {
    const tabsA = [...new Set(a?.tab_access?.[key] || [])].sort();
    const tabsB = [...new Set(b?.tab_access?.[key] || [])].sort();
    if (tabsA.length !== tabsB.length) return false;
    for (let i = 0; i < tabsA.length; i++) {
      if (tabsA[i] !== tabsB[i]) return false;
    }
  }

  return true;
};

/**
 * Computes enabled page and sub-tab counts for display badges.
 */
export const getAccessSummary = (user) => {
  const totalPages = PAGES.length;
  const totalTabs = Object.values(PAGE_TABS).reduce((sum, tabs) => sum + tabs.length, 0);

  if (isAdminRole(user)) {
    return {
      isAdmin: true,
      enabledPages: totalPages,
      totalPages,
      enabledTabs: totalTabs,
      totalTabs,
    };
  }

  const normalized = normalizeUserAccess(user);
  const validPageIds = new Set(PAGES.map((p) => p.id));
  const enabledPages = normalized.page_access.filter((id) => validPageIds.has(id)).length;

  let enabledTabs = 0;
  Object.entries(PAGE_TABS).forEach(([pageId, tabs]) => {
    if (!normalized.page_access.includes(pageId)) return;
    const validTabIds = new Set(tabs.map((t) => t.id));
    enabledTabs += (normalized.tab_access[pageId] || []).filter((id) => validTabIds.has(id)).length;
  });

  return {
    isAdmin: false,
    enabledPages,
    totalPages,
    enabledTabs,
    totalTabs,
  };
};
