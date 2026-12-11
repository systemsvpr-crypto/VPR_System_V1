import { useState, useEffect, useMemo, useCallback } from 'react';
import {
  Search,
  Shield,
  ShieldCheck,
  ShieldAlert,
  User,
  Users,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  RotateCcw,
  Save,
  Lock,
  BarChart3,
  Boxes,
  ArrowLeftRight,
  Truck,
  Package,
  IndianRupee,
  DollarSign,
  ShoppingCart,
  ListChecks,
  FolderLock,
  MessageCircle,
  History,
  Settings as SettingsIcon,
  AlertTriangle,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { fetchAllUsers, updateUser } from '../../../services/settingsService';
import { PAGES, PAGE_TABS, USER_ROLES } from '../../../constants';
import useAuthStore from '../../../store/authStore';
import { canEditOrDelete } from '../../../lib/permissions';
import {
  isAdminRole,
  normalizeUserAccess,
  getFullPageAccess,
  getEmptyPageAccess,
  getDefaultPageAccess,
  togglePageInAccess,
  toggleTabInAccess,
  setAllTabsForPage,
  areAccessEqual,
  getAccessSummary,
} from '../../../lib/pageAccess';
import { useConfirm } from '@/hooks/useConfirm';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/Select';

const PAGE_ICONS = {
  'live-stock-dashboard': BarChart3,
  'ultimate-ims': Boxes,
  'stock-management': ArrowLeftRight,
  'transporter-transactions': Truck,
  master: Package,
  pricing: IndianRupee,
  sales: DollarSign,
  purchase: ShoppingCart,
  checklist: ListChecks,
  docs: FolderLock,
  whatsapp: MessageCircle,
  'transaction-history': History,
  settings: SettingsIcon,
  'my-profile': User,
};

const PageAccessManager = ({
  initialSelectedUserId = null,
  refreshKey = 0,
  onAccessUpdated,
}) => {
  const confirm = useConfirm();
  const { user: currentUser } = useAuthStore();
  const canModify = canEditOrDelete(currentUser);

  const [allUsers, setAllUsers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const [userSearch, setUserSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState('all'); // 'all' | 'users' | 'admins'
  const [pageSearch, setPageSearch] = useState('');

  const [selectedUserId, setSelectedUserId] = useState(initialSelectedUserId);
  const [draftAccess, setDraftAccess] = useState(getEmptyPageAccess);
  const [savedAccess, setSavedAccess] = useState(getEmptyPageAccess);
  const [expandedPages, setExpandedPages] = useState(() =>
    Object.fromEntries(Object.keys(PAGE_TABS).map((id) => [id, true]))
  );
  const [copySourceId, setCopySourceId] = useState('');

  const loadUsers = useCallback(async () => {
    setLoading(true);
    try {
      const data = await fetchAllUsers();
      setAllUsers(data || []);
    } catch {
      toast.error('Failed to load users for access management');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadUsers();
  }, [loadUsers, refreshKey]);

  // Sync when navigated from UserTable "Manage Page Access" action
  useEffect(() => {
    if (initialSelectedUserId) {
      setSelectedUserId(initialSelectedUserId);
    }
  }, [initialSelectedUserId]);

  // Auto-select a sensible default user once list loads
  useEffect(() => {
    if (allUsers.length === 0) return;
    if (selectedUserId && allUsers.some((u) => u.user_id === selectedUserId)) return;

    const firstStandardUser =
      allUsers.find((u) => !isAdminRole(u) && u.is_active !== false) ||
      allUsers.find((u) => !isAdminRole(u)) ||
      allUsers[0];

    if (firstStandardUser) {
      setSelectedUserId(firstStandardUser.user_id);
    }
  }, [allUsers, selectedUserId]);

  const selectedUser = useMemo(
    () => allUsers.find((u) => u.user_id === selectedUserId) || null,
    [allUsers, selectedUserId]
  );

  const isSelectedAdmin = isAdminRole(selectedUser);

  // Sync draft & saved baseline whenever selected user changes (or refreshes from DB)
  useEffect(() => {
    if (!selectedUser) {
      const empty = getEmptyPageAccess();
      setDraftAccess(empty);
      setSavedAccess(empty);
      return;
    }
    const normalized = isAdminRole(selectedUser)
      ? getFullPageAccess()
      : normalizeUserAccess(selectedUser);
    setDraftAccess(normalized);
    setSavedAccess(normalized);
    setCopySourceId('');
  }, [selectedUser]);

  const isDirty = useMemo(
    () => !isSelectedAdmin && !areAccessEqual(draftAccess, savedAccess),
    [isSelectedAdmin, draftAccess, savedAccess]
  );

  const filteredUsers = useMemo(() => {
    const q = userSearch.trim().toLowerCase();
    return allUsers.filter((u) => {
      if (roleFilter === 'users' && isAdminRole(u)) return false;
      if (roleFilter === 'admins' && !isAdminRole(u)) return false;
      if (!q) return true;
      return (
        u.full_name?.toLowerCase().includes(q) ||
        u.username?.toLowerCase().includes(q) ||
        u.email?.toLowerCase().includes(q) ||
        u.designation?.toLowerCase().includes(q) ||
        u.role?.toLowerCase().includes(q)
      );
    });
  }, [allUsers, userSearch, roleFilter]);

  const filteredPages = useMemo(() => {
    const q = pageSearch.trim().toLowerCase();
    if (!q) return PAGES;
    return PAGES.filter((page) => {
      if (page.label.toLowerCase().includes(q) || page.id.toLowerCase().includes(q)) {
        return true;
      }
      const tabs = PAGE_TABS[page.id] || [];
      return tabs.some((t) => t.label.toLowerCase().includes(q));
    });
  }, [pageSearch]);

  const handleSelectUser = async (nextUserId) => {
    if (nextUserId === selectedUserId) return;
    if (isDirty) {
      const ok = await confirm({
        title: 'Unsaved Changes',
        message: `You have unsaved page access changes for ${selectedUser?.full_name || 'this user'}. Discard changes and switch user?`,
        confirmText: 'Discard & Switch',
        cancelText: 'Stay',
        variant: 'danger',
      });
      if (!ok) return;
    }
    setSelectedUserId(nextUserId);
  };

  const isEditable = canModify && !isSelectedAdmin && !!selectedUser;

  const handleTogglePage = (pageId) => {
    if (!isEditable) return;
    setDraftAccess((prev) => togglePageInAccess(prev, pageId));
    if (PAGE_TABS[pageId] && !draftAccess.page_access.includes(pageId)) {
      setExpandedPages((prev) => ({ ...prev, [pageId]: true }));
    }
  };

  const handleToggleTab = (pageId, tabId) => {
    if (!isEditable) return;
    setDraftAccess((prev) => toggleTabInAccess(prev, pageId, tabId));
  };

  const handleToggleAllTabsForPage = (pageId, selectAll) => {
    if (!isEditable) return;
    setDraftAccess((prev) => setAllTabsForPage(prev, pageId, selectAll));
  };

  const handleCopyFromUser = (sourceUserId) => {
    if (!isEditable || !sourceUserId) return;
    const source = allUsers.find((u) => u.user_id === sourceUserId);
    if (!source) return;
    const copied = isAdminRole(source) ? getFullPageAccess() : normalizeUserAccess(source);
    setDraftAccess(copied);
    setCopySourceId(sourceUserId);
    toast.success(`Copied access template from ${source.full_name}`);
  };

  const handleDiscard = () => {
    setDraftAccess(savedAccess);
    setCopySourceId('');
  };

  const handleSave = async () => {
    if (!isEditable || !selectedUser) return;
    setSaving(true);
    try {
      const payload = {
        page_access: draftAccess.page_access,
        tab_access: draftAccess.tab_access,
      };
      await updateUser(selectedUser.user_id, payload);

      setAllUsers((prev) =>
        prev.map((u) =>
          u.user_id === selectedUser.user_id ? { ...u, ...payload } : u
        )
      );
      setSavedAccess(draftAccess);
      setCopySourceId('');

      if (currentUser?.user_id === selectedUser.user_id) {
        const updatedUserCompat = {
          ...currentUser,
          ...payload,
          Name: currentUser.full_name || currentUser.Name,
          Admin:
            currentUser.role &&
            USER_ROLES.slice(0, -1).some(
              (r) => r.toLowerCase() === currentUser.role.toLowerCase()
            )
              ? 'Yes'
              : 'No',
        };
        useAuthStore.getState().updateUser(updatedUserCompat);
      }

      onAccessUpdated?.();
      toast.success(`Page access saved for ${selectedUser.full_name}`);
    } catch (err) {
      toast.error(`Failed to save page access: ${err.message}`);
    } finally {
      setSaving(false);
    }
  };

  const toggleExpandAll = (expand) => {
    setExpandedPages(
      Object.fromEntries(Object.keys(PAGE_TABS).map((id) => [id, expand]))
    );
  };

  const enabledPageCount = draftAccess.page_access.length;
  const enabledTabCount = useMemo(() => {
    let count = 0;
    Object.entries(PAGE_TABS).forEach(([pageId, tabs]) => {
      if (!draftAccess.page_access.includes(pageId)) return;
      const validIds = new Set(tabs.map((t) => t.id));
      count += (draftAccess.tab_access?.[pageId] || []).filter((id) =>
        validIds.has(id)
      ).length;
    });
    return count;
  }, [draftAccess]);

  if (loading) {
    return (
      <div className="flex-1 bg-white rounded-xl border border-slate-200 p-12 flex flex-col items-center justify-center">
        <div className="animate-spin rounded-full h-8 w-8 border-t-2 border-b-2 border-primary mb-3" />
        <p className="text-sm text-slate-400">Loading users & permissions...</p>
      </div>
    );
  }

  if (allUsers.length === 0) {
    return (
      <div className="flex-1 bg-white rounded-xl border border-slate-200 p-12 flex flex-col items-center justify-center text-center">
        <div className="w-14 h-14 rounded-2xl bg-slate-50 flex items-center justify-center mb-3 border border-slate-100">
          <Users size={28} className="text-slate-300" />
        </div>
        <h3 className="text-base font-semibold text-slate-700">No Users Available</h3>
        <p className="text-sm text-slate-400 mt-1">
          Create a user in User Management first to configure page access.
        </p>
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 flex-1 min-h-0">
      {/* Left Panel: User List */}
      <div className="lg:col-span-4 xl:col-span-3 bg-white rounded-xl border border-slate-200 flex flex-col min-h-[280px] lg:min-h-0 overflow-hidden">
        <div className="p-3.5 border-b border-slate-100 space-y-2.5 shrink-0">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Users size={16} className="text-blue-600" />
              <h3 className="text-sm font-semibold text-slate-800">Select User</h3>
            </div>
            <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-slate-100 text-slate-600">
              {filteredUsers.length}
            </span>
          </div>

          <div className="relative">
            <Search
              size={15}
              className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none"
            />
            <Input
              type="text"
              placeholder="Search user..."
              value={userSearch}
              onChange={(e) => setUserSearch(e.target.value)}
              className="pl-8 h-9 text-sm"
            />
          </div>

          <div className="flex items-center gap-1 bg-slate-100/80 p-1 rounded-lg">
            {[
              { id: 'all', label: 'All' },
              { id: 'users', label: 'Users' },
              { id: 'admins', label: 'Admins' },
            ].map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setRoleFilter(f.id)}
                className={`flex-1 py-1 text-xs font-medium rounded-md transition-colors ${
                  roleFilter === f.id
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-500 hover:text-slate-800'
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto custom-scrollbar divide-y divide-slate-100">
          {filteredUsers.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-400">
              No users match your search.
            </div>
          ) : (
            filteredUsers.map((u) => {
              const isSelected = u.user_id === selectedUserId;
              const summary = getAccessSummary(u);
              return (
                <button
                  key={u.user_id}
                  type="button"
                  onClick={() => handleSelectUser(u.user_id)}
                  className={`w-full text-left px-3.5 py-3 flex items-start gap-3 transition-colors ${
                    isSelected
                      ? 'bg-blue-50/80 border-l-3 border-l-blue-600'
                      : 'hover:bg-slate-50/80 border-l-3 border-l-transparent'
                  }`}
                >
                  <div className="w-9 h-9 rounded-full bg-slate-100 flex items-center justify-center text-slate-600 font-bold text-xs border border-slate-200 overflow-hidden shrink-0 mt-0.5">
                    {u.profile_picture ? (
                      <img
                        src={u.profile_picture}
                        alt={u.full_name}
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      u.full_name?.charAt(0).toUpperCase() || 'U'
                    )}
                  </div>

                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={`text-sm font-semibold truncate ${
                          isSelected ? 'text-blue-950' : 'text-slate-800'
                        }`}
                      >
                        {u.full_name}
                      </span>
                      <span
                        className={`w-2 h-2 rounded-full shrink-0 ${
                          u.is_active !== false ? 'bg-emerald-500' : 'bg-red-400'
                        }`}
                        title={u.is_active !== false ? 'Active' : 'Inactive'}
                      />
                    </div>

                    <p className="text-xs text-slate-500 truncate">
                      {u.email || (u.username ? `@${u.username}` : u.designation || '-')}
                    </p>

                    <div className="flex items-center flex-wrap gap-1.5 mt-1.5">
                      <span
                        className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] uppercase font-semibold border ${
                          summary.isAdmin
                            ? 'bg-indigo-50 text-indigo-700 border-indigo-100'
                            : 'bg-blue-50 text-blue-700 border-blue-100'
                        }`}
                      >
                        {u.role || 'USER'}
                      </span>
                      <span
                        className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium ${
                          summary.isAdmin
                            ? 'bg-purple-50 text-purple-700'
                            : summary.enabledPages > 0
                            ? 'bg-emerald-50 text-emerald-700'
                            : 'bg-slate-100 text-slate-500'
                        }`}
                      >
                        {summary.isAdmin
                          ? 'Full Access'
                          : `${summary.enabledPages}/${summary.totalPages} pages`}
                      </span>
                    </div>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* Right Panel: Selected User Page Access Matrix */}
      <div className="lg:col-span-8 xl:col-span-9 bg-white rounded-xl border border-slate-200 flex flex-col min-h-0 overflow-hidden">
        {selectedUser ? (
          <>
            {/* Selected User Header */}
            <div className="p-4 border-b border-slate-100 flex flex-col md:flex-row md:items-center justify-between gap-3 shrink-0 bg-slate-50/40">
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-11 h-11 rounded-full bg-white flex items-center justify-center text-slate-600 font-bold text-sm border border-slate-200 overflow-hidden shrink-0 shadow-xs">
                  {selectedUser.profile_picture ? (
                    <img
                      src={selectedUser.profile_picture}
                      alt={selectedUser.full_name}
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    selectedUser.full_name?.charAt(0).toUpperCase() || 'U'
                  )}
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h2 className="text-base font-bold text-slate-900 truncate">
                      {selectedUser.full_name}
                    </h2>
                    <span className="inline-flex items-center px-2 py-0.5 rounded text-[10px] uppercase font-semibold bg-blue-50 text-blue-700 border border-blue-100">
                      {selectedUser.role || 'USER'}
                    </span>
                    <span
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                        selectedUser.is_active !== false
                          ? 'bg-emerald-50 text-emerald-700 border border-emerald-100'
                          : 'bg-red-50 text-red-700 border border-red-100'
                      }`}
                    >
                      {selectedUser.is_active !== false ? 'ACTIVE' : 'INACTIVE'}
                    </span>
                  </div>
                  <p className="text-xs text-slate-500 truncate mt-0.5">
                    @{selectedUser.username}
                    {selectedUser.email ? ` · ${selectedUser.email}` : ''}
                    {selectedUser.designation ? ` · ${selectedUser.designation}` : ''}
                  </p>
                </div>
              </div>

              {isEditable && allUsers.length > 1 && (
                <div className="flex items-center gap-2 shrink-0">
                  <Copy size={14} className="text-slate-400 hidden sm:block" />
                  <Select value={copySourceId} onValueChange={handleCopyFromUser}>
                    <SelectTrigger className="w-full sm:w-52 h-9 bg-white text-xs">
                      <SelectValue placeholder="Copy access from user..." />
                    </SelectTrigger>
                    <SelectContent position="popper">
                      <SelectGroup>
                        <SelectLabel>Copy Permissions From</SelectLabel>
                        {allUsers
                          .filter((u) => u.user_id !== selectedUser.user_id)
                          .map((u) => (
                            <SelectItem key={u.user_id} value={u.user_id}>
                              {u.full_name} ({u.role || 'USER'})
                            </SelectItem>
                          ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>
              )}
            </div>

            {/* Info Banners */}
            {isSelectedAdmin && (
              <div className="mx-4 mt-3 px-3.5 py-2.5 rounded-lg bg-indigo-50/80 border border-indigo-200/80 flex items-start gap-2.5 text-xs text-indigo-900 shrink-0">
                <ShieldCheck size={16} className="text-indigo-600 shrink-0 mt-0.5" />
                <div>
                  <span className="font-semibold">{selectedUser.role} Full Access:</span>{' '}
                  Users with Admin or Super Admin role automatically have access to all pages
                  and sub-tabs across VPR Systems. To customize individual page access, change
                  their role to <span className="font-semibold">USER</span> in User Management.
                </div>
              </div>
            )}

            {!canModify && !isSelectedAdmin && (
              <div className="mx-4 mt-3 px-3.5 py-2.5 rounded-lg bg-amber-50 border border-amber-200 flex items-center gap-2.5 text-xs text-amber-900 shrink-0">
                <Lock size={15} className="text-amber-600 shrink-0" />
                <span>
                  Read-only mode: Only Admin or Super Admin users can modify page access.
                </span>
              </div>
            )}

            {/* Page Filter & Bulk Controls */}
            <div className="px-4 py-3 border-b border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 shrink-0">
              <div className="relative w-full sm:w-64">
                <Search
                  size={15}
                  className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none"
                />
                <Input
                  type="text"
                  placeholder="Filter pages or sub-tabs..."
                  value={pageSearch}
                  onChange={(e) => setPageSearch(e.target.value)}
                  className="pl-8 h-8 text-xs"
                />
              </div>

              <div className="flex items-center flex-wrap gap-2 text-xs">
                <span className="px-2.5 py-1 rounded-md bg-slate-100 text-slate-700 font-semibold">
                  {enabledPageCount}/{PAGES.length} Pages · {enabledTabCount} Sub-tabs
                </span>

                {isEditable && (
                  <>
                    <button
                      type="button"
                      onClick={() => setDraftAccess(getFullPageAccess())}
                      className="px-2.5 py-1 rounded-md border border-slate-200 bg-white hover:bg-blue-50 hover:text-blue-700 hover:border-blue-200 font-medium text-slate-700 transition-colors"
                    >
                      Select All
                    </button>
                    <button
                      type="button"
                      onClick={() => setDraftAccess(getDefaultPageAccess())}
                      className="px-2.5 py-1 rounded-md border border-slate-200 bg-white hover:bg-slate-50 font-medium text-slate-600 transition-colors"
                    >
                      Default
                    </button>
                    <button
                      type="button"
                      onClick={() => setDraftAccess(getEmptyPageAccess())}
                      className="px-2.5 py-1 rounded-md border border-slate-200 bg-white hover:bg-red-50 hover:text-red-600 hover:border-red-200 font-medium text-slate-600 transition-colors"
                    >
                      Clear All
                    </button>
                  </>
                )}

                <button
                  type="button"
                  onClick={() => toggleExpandAll(true)}
                  className="px-2 py-1 text-slate-500 hover:text-slate-800 hover:underline"
                >
                  Expand
                </button>
                <span className="text-slate-300">/</span>
                <button
                  type="button"
                  onClick={() => toggleExpandAll(false)}
                  className="px-2 py-1 text-slate-500 hover:text-slate-800 hover:underline"
                >
                  Collapse
                </button>
              </div>
            </div>

            {/* Pages & Sub-Tabs Matrix */}
            <div className="flex-1 overflow-y-auto custom-scrollbar p-4">
              {filteredPages.length === 0 ? (
                <div className="py-12 text-center text-sm text-slate-400">
                  No pages match "{pageSearch}".
                </div>
              ) : (
                <div className="grid grid-cols-1 xl:grid-cols-2 gap-3.5 items-start">
                  {filteredPages.map((page) => {
                    const PageIcon = PAGE_ICONS[page.id] || Shield;
                    const isPageChecked =
                      isSelectedAdmin || draftAccess.page_access.includes(page.id);
                    const pageTabs = PAGE_TABS[page.id];
                    const hasTabs = !!pageTabs?.length;
                    const selectedTabs = isSelectedAdmin
                      ? pageTabs?.map((t) => t.id) || []
                      : draftAccess.tab_access?.[page.id] || [];
                    const allTabsSelected =
                      hasTabs && pageTabs.every((t) => selectedTabs.includes(t.id));
                    const isExpanded = !!expandedPages[page.id];
                    const hasRequiredTabs = hasTabs && pageTabs.some((t) => !t.defaultDisabled);
                    const hasMissingTabsWarning =
                      !isSelectedAdmin &&
                      isPageChecked &&
                      hasRequiredTabs &&
                      selectedTabs.length === 0;

                    // Group tabs by section if defined (e.g. Docs & Subscriptions)
                    const groupedTabs = hasTabs
                      ? pageTabs.reduce((groups, tab) => {
                          const section = tab.section || '';
                          if (!groups[section]) groups[section] = [];
                          groups[section].push(tab);
                          return groups;
                        }, {})
                      : null;

                    return (
                      <div
                        key={page.id}
                        className={`rounded-xl border transition-all ${
                          isPageChecked
                            ? 'bg-white border-blue-200/90 shadow-xs'
                            : 'bg-slate-50/50 border-slate-200'
                        }`}
                      >
                        <div className="flex items-center justify-between px-3.5 py-3 gap-2">
                          <label
                            className={`flex items-center gap-3 flex-1 min-w-0 ${
                              isEditable ? 'cursor-pointer' : 'cursor-default'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={isPageChecked}
                              disabled={!isEditable}
                              onChange={() => handleTogglePage(page.id)}
                              className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500 disabled:opacity-60"
                            />
                            <div
                              className={`p-1.5 rounded-lg shrink-0 ${
                                isPageChecked
                                  ? 'bg-blue-50 text-blue-600'
                                  : 'bg-slate-100 text-slate-400'
                              }`}
                            >
                              <PageIcon size={16} />
                            </div>
                            <span
                              className={`text-sm font-semibold truncate ${
                                isPageChecked ? 'text-slate-900' : 'text-slate-500'
                              }`}
                            >
                              {page.label}
                            </span>
                          </label>

                          <div className="flex items-center gap-2 shrink-0">
                            {hasTabs ? (
                              <span
                                className={`text-[11px] font-semibold px-2 py-0.5 rounded-full ${
                                  !isPageChecked
                                    ? 'bg-slate-100 text-slate-400'
                                    : selectedTabs.length === 0 && hasRequiredTabs
                                    ? 'bg-amber-50 text-amber-700 border border-amber-200'
                                    : allTabsSelected
                                    ? 'bg-emerald-50 text-emerald-700'
                                    : 'bg-blue-50 text-blue-700'
                                }`}
                              >
                                {selectedTabs.length}/{pageTabs.length} tabs
                              </span>
                            ) : (
                              <span
                                className={`text-[11px] font-medium px-2 py-0.5 rounded-full ${
                                  isPageChecked
                                    ? 'bg-emerald-50 text-emerald-700'
                                    : 'bg-slate-100 text-slate-400'
                                }`}
                              >
                                {isPageChecked ? 'Enabled' : 'Disabled'}
                              </span>
                            )}

                            {hasTabs && (
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedPages((prev) => ({
                                    ...prev,
                                    [page.id]: !prev[page.id],
                                  }))
                                }
                                className="p-1 rounded-md text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors"
                                title={isExpanded ? 'Collapse sub-tabs' : 'Expand sub-tabs'}
                              >
                                {isExpanded ? (
                                  <ChevronDown size={16} />
                                ) : (
                                  <ChevronRight size={16} />
                                )}
                              </button>
                            )}
                          </div>
                        </div>

                        {hasTabs && isExpanded && (
                          <div className="px-3.5 pb-3.5 pt-2.5 border-t border-slate-100 space-y-2.5">
                            <div className="flex items-center justify-between text-xs">
                              <span className="text-slate-400 font-medium">
                                Sub-pages / Tabs
                              </span>
                              {isEditable && (
                                <div className="flex items-center gap-2">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      handleToggleAllTabsForPage(page.id, true)
                                    }
                                    className="text-blue-600 hover:underline font-medium"
                                  >
                                    All
                                  </button>
                                  <span className="text-slate-300">·</span>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      handleToggleAllTabsForPage(page.id, false)
                                    }
                                    className="text-slate-400 hover:text-slate-600 hover:underline"
                                  >
                                    None
                                  </button>
                                </div>
                              )}
                            </div>

                            {hasMissingTabsWarning && (
                              <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-amber-50 border border-amber-200 text-[11px] text-amber-800">
                                <AlertTriangle size={13} className="shrink-0 text-amber-600" />
                                <span>
                                  Select at least one sub-tab so the user can open sections
                                  inside {page.label}.
                                </span>
                              </div>
                            )}

                            <div className="space-y-2.5">
                              {Object.entries(groupedTabs).map(([sectionName, tabs]) => (
                                <div key={sectionName || 'default'}>
                                  {sectionName && (
                                    <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
                                      {sectionName}
                                    </p>
                                  )}
                                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                                    {tabs.map((tab) => {
                                      const checked =
                                        isPageChecked && selectedTabs.includes(tab.id);
                                      return (
                                        <label
                                          key={tab.id}
                                          className={`flex items-center gap-2 px-2 py-1.5 rounded-lg border text-xs transition-colors ${
                                            checked
                                              ? 'bg-blue-50/50 border-blue-100 text-slate-800 font-medium'
                                              : 'bg-white border-slate-100 text-slate-500'
                                          } ${
                                            isEditable
                                              ? 'cursor-pointer hover:border-blue-200'
                                              : 'cursor-default opacity-80'
                                          }`}
                                        >
                                          <input
                                            type="checkbox"
                                            checked={checked}
                                            disabled={!isEditable}
                                            onChange={() =>
                                              handleToggleTab(page.id, tab.id)
                                            }
                                            className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600 focus:ring-blue-500 disabled:opacity-60"
                                          />
                                          <span className="truncate">{tab.label}</span>
                                        </label>
                                      );
                                    })}
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Bottom Save Bar */}
            {!isSelectedAdmin && canModify && (
              <div className="px-4 py-3 border-t border-slate-200 bg-slate-50/80 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shrink-0">
                <div className="flex items-center gap-2 text-xs">
                  {isDirty ? (
                    <>
                      <ShieldAlert size={15} className="text-amber-600 shrink-0" />
                      <span className="font-medium text-amber-800">
                        You have unsaved permission changes for {selectedUser.full_name}.
                      </span>
                    </>
                  ) : (
                    <>
                      <Check size={15} className="text-emerald-600 shrink-0" />
                      <span className="text-slate-500">
                        All permissions for {selectedUser.full_name} are up to date.
                      </span>
                    </>
                  )}
                </div>

                <div className="flex items-center gap-2 self-end sm:self-auto">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={handleDiscard}
                    disabled={!isDirty || saving}
                    className="gap-1.5 h-9 px-3.5 text-xs"
                  >
                    <RotateCcw size={14} />
                    <span>Discard</span>
                  </Button>
                  <Button
                    type="button"
                    onClick={handleSave}
                    disabled={!isDirty || saving}
                    className="gap-1.5 h-9 px-4 text-xs font-semibold"
                  >
                    {saving ? (
                      <>
                        <div className="w-3.5 h-3.5 border-2 border-white/40 border-t-white rounded-full animate-spin" />
                        <span>Saving...</span>
                      </>
                    ) : (
                      <>
                        <Save size={14} />
                        <span>Save Page Access</span>
                      </>
                    )}
                  </Button>
                </div>
              </div>
            )}
          </>
        ) : (
          <div className="flex-1 flex items-center justify-center p-8 text-sm text-slate-400">
            Select a user from the list to manage page access.
          </div>
        )}
      </div>
    </div>
  );
};

export default PageAccessManager;
