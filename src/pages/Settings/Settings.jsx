import { useState, useEffect, useCallback, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Search, Plus, Users } from 'lucide-react';
import toast from 'react-hot-toast';
import { fetchUsersPage } from '../../services/settingsService';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { TabSwitcher } from '@/components/StandardButtons';
import UserModal from './components/UserModal';
import { UserRow, MobileUserCard } from './components/UserTable';
import MasterListManager from './components/MasterListManager';
import { Building2, BadgeCheck } from 'lucide-react';
import {
  fetchDepartments, createDepartment, updateDepartment, deleteDepartment,
  fetchDesignations, createDesignation, updateDesignation, deleteDesignation,
} from '../../services/settingsService';

const DEPARTMENT_API = { fetch: fetchDepartments, create: createDepartment, update: updateDepartment, remove: deleteDepartment };
const DESIGNATION_API = { fetch: fetchDesignations, create: createDesignation, update: updateDesignation, remove: deleteDesignation };
import PageAccessManager from './components/PageAccessManager';
import UserActivityReport from './components/UserActivityReport';
import DataTable from '@/components/DataTable';
import useAuthStore from '../../store/authStore';
import { canEditOrDelete } from '../../lib/permissions';
import { resolvePageSize } from '@/lib/pagination';

const SETTINGS_TABS = [
  { id: 'users', label: 'User Management' },
  { id: 'page-access', label: 'Page Access Management' },
  { id: 'departments', label: 'Departments' },
  { id: 'designations', label: 'Designations' },
  { id: 'user-activity', label: 'User Activity' },
];

const Settings = () => {
  const { user: currentUser } = useAuthStore();
  const canModify = canEditOrDelete(currentUser);
  const [searchParams, setSearchParams] = useSearchParams();
  const rawTab = searchParams.get('tab');
  const activeTab = SETTINGS_TABS.some((t) => t.id === rawTab) ? rawTab : 'users';

  const setActiveTab = (tabId) => {
    setSearchParams({ tab: tabId });
  };

  const [users, setUsers] = useState([]);
  const [totalUsers, setTotalUsers] = useState(0);
  const [loading, setLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingUser, setEditingUser] = useState(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [itemsPerPage, setItemsPerPage] = useState(10);
  const [accessTargetUserId, setAccessTargetUserId] = useState(null);
  const [accessRefreshKey, setAccessRefreshKey] = useState(0);
  const fetchSeqRef = useRef(0);

  useEffect(() => {
    if (!searchTerm.trim()) {
      setDebouncedSearch('');
      setCurrentPage(1);
      return;
    }
    const timer = setTimeout(() => {
      setDebouncedSearch(searchTerm.trim());
      setCurrentPage(1);
    }, 250);
    return () => clearTimeout(timer);
  }, [searchTerm]);

  const fetchUsers = useCallback(async () => {
    const seq = ++fetchSeqRef.current;
    setLoading(true);
    try {
      const res = await fetchUsersPage({
        page: currentPage,
        pageSize: itemsPerPage,
        search: debouncedSearch,
      });
      if (seq !== fetchSeqRef.current) return;
      setUsers(res.data || []);
      setTotalUsers(res.total || 0);
    } catch {
      if (seq === fetchSeqRef.current) toast.error('Failed to fetch users');
    } finally {
      if (seq === fetchSeqRef.current) setLoading(false);
    }
  }, [currentPage, itemsPerPage, debouncedSearch]);

  useEffect(() => {
    fetchUsers();
  }, [fetchUsers]);

  const handleOpenModal = (user = null) => {
    if (user && !canModify) {
      // Non-admin can only view if opened in view mode, or blocked if editing
      setEditingUser(user);
      setIsModalOpen(true);
      return;
    }
    if (!user && !canModify) {
      toast.error('You do not have permission to add users');
      return;
    }
    setEditingUser(user);
    setIsModalOpen(true);
  };

  const handleManageUserAccess = (user) => {
    setAccessTargetUserId(user.user_id);
    setActiveTab('page-access');
  };

  const handleUserModalSuccess = () => {
    fetchUsers();
    setAccessRefreshKey((k) => k + 1);
  };

  const effectiveItemsPerPage = resolvePageSize(itemsPerPage, totalUsers, [10, 20, 50, 100]);
  const totalPages = Math.max(1, Math.ceil(totalUsers / effectiveItemsPerPage));

  const handlePageChange = (page) => {
    if (page >= 1 && page <= totalPages) setCurrentPage(page);
  };

  return (
    <div className="flex flex-col gap-4 h-full min-h-[500px]">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 shrink-0">
        <TabSwitcher
          activeTab={activeTab}
          onTabChange={setActiveTab}
          tabs={SETTINGS_TABS}
        />

        {activeTab === 'users' && (
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
            <div className="relative w-full sm:w-72">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 z-10" size={18} />
              <Input
                type="text"
                placeholder="Search users..."
                className="pl-9"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
              />
            </div>
            {canModify && !loading && (
              <Button onClick={() => handleOpenModal()} className="gap-2 px-4 font-medium shrink-0">
                <Plus size={20} />
                <span>Add User</span>
              </Button>
            )}
          </div>
        )}
      </div>

      {activeTab === 'users' ? (
        <div className="flex-1 min-h-0 bg-white rounded-xl border border-slate-200 overflow-hidden flex flex-col">
          {loading ? (
            <div className="p-12 text-center flex-1 flex flex-col justify-center items-center">
              <div className="animate-spin rounded-full h-8 w-8 border-t-2 border-b-2 border-primary mx-auto mb-3"></div>
              <p className="text-sm text-slate-400">Loading users...</p>
            </div>
          ) : users.length === 0 ? (
            <div className="p-12 text-center flex-1 flex flex-col justify-center items-center">
              <div className="w-16 h-16 rounded-2xl bg-slate-50 flex items-center justify-center mx-auto mb-4 border border-slate-100">
                <Users size={32} className="text-slate-300" />
              </div>
              <h3 className="text-base font-semibold text-slate-600 mb-1">No Users Found</h3>
              <p className="text-sm text-slate-400">
                {searchTerm ? 'No users match your search criteria.' : 'Click "Add User" above to create the first user.'}
              </p>
            </div>
          ) : (
            <DataTable
              headers={['User Details', 'Role & Designation', 'Department', 'Password', 'Status', { label: 'Actions', className: 'text-center' }]}
              data={users}
              renderRow={(user) => (
                <UserRow
                  key={user.user_id}
                  user={user}
                  onEdit={() => handleOpenModal(user)}
                  onView={() => handleOpenModal(user)}
                  onManageAccess={() => handleManageUserAccess(user)}
                />
              )}
              renderCard={(user) => (
                <MobileUserCard
                  key={user.user_id}
                  user={user}
                  onEdit={() => handleOpenModal(user)}
                  onManageAccess={() => handleManageUserAccess(user)}
                />
              )}
              minWidth="950px"
              currentPage={currentPage}
              totalPages={totalPages}
              itemsPerPage={itemsPerPage}
              onPageChange={handlePageChange}
              onItemsPerPageChange={(val) => { setItemsPerPage(val); setCurrentPage(1); }}
              totalResults={totalUsers}
              itemsPerPageOptions={[10, 20, 50, 100]}
            />
          )}
        </div>
      ) : activeTab === 'departments' ? (
        <MasterListManager key="department" noun="Department" icon={Building2} api={DEPARTMENT_API} />
      ) : activeTab === 'user-activity' ? (
        <UserActivityReport />
      ) : activeTab === 'designations' ? (
        <MasterListManager key="designation" noun="Designation" icon={BadgeCheck} api={DESIGNATION_API} />
      ) : (
        <PageAccessManager
          initialSelectedUserId={accessTargetUserId}
          refreshKey={accessRefreshKey}
          onAccessUpdated={fetchUsers}
        />
      )}

      <UserModal
        isOpen={isModalOpen}
        onClose={() => { setIsModalOpen(false); setEditingUser(null); }}
        editingUser={editingUser}
        users={users}
        onSuccess={handleUserModalSuccess}
      />
    </div>
  );
};

export default Settings;
