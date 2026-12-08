import { useState, useEffect, useCallback, useRef } from 'react';
import { Search, Plus, Users } from 'lucide-react';
import toast from 'react-hot-toast';
import { fetchUsersPage } from '../../services/settingsService';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import UserModal from './components/UserModal';
import { UserRow, MobileUserCard } from './components/UserTable';
import DataTable from '@/components/DataTable';
import useAuthStore from '../../store/authStore';
import { canEditOrDelete } from '../../lib/permissions';
import { resolvePageSize } from '@/lib/pagination';

const Settings = () => {
  const { user: currentUser } = useAuthStore();
  const canModify = canEditOrDelete(currentUser);
  const [users, setUsers] = useState([]);
  const [totalUsers, setTotalUsers] = useState(0);
  const [loading, setLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingUser, setEditingUser] = useState(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [itemsPerPage, setItemsPerPage] = useState(10);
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
    } catch (error) {
      if (seq === fetchSeqRef.current) toast.error('Failed to fetch users');
    } finally {
      if (seq === fetchSeqRef.current) setLoading(false);
    }
  }, [currentPage, itemsPerPage, debouncedSearch]);

  useEffect(() => { fetchUsers(); }, [fetchUsers]);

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

  const effectiveItemsPerPage = resolvePageSize(itemsPerPage, totalUsers, [10, 20, 50, 100]);
  const totalPages = Math.max(1, Math.ceil(totalUsers / effectiveItemsPerPage));

  const handlePageChange = (page) => {
    if (page >= 1 && page <= totalPages) setCurrentPage(page);
  };

  return (
    <div className="flex flex-col gap-6 h-full min-h-[500px]">

      <div className="flex flex-col gap-4 h-full flex-1 min-h-0">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 shrink-0">
          <div className="relative w-full md:w-72 order-2 md:order-1">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 z-10" size={18} />
            <Input type="text" placeholder="Search users..." className="pl-9" value={searchTerm} onChange={(e) => setSearchTerm(e.target.value)} />
          </div>
          <div className="flex flex-col sm:flex-row items-start sm:items-center gap-4 order-1 md:order-2">
            {canModify && !loading && (
              <Button onClick={() => handleOpenModal()} className="gap-2 px-4 font-medium">
                <Plus size={20} /><span>Add User</span>
              </Button>
            )}
          </div>
        </div>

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
              headers={['User Details', 'Role & Designation', 'Status', { label: 'Actions', className: 'text-center' }]}
              data={users}
              renderRow={(user) => <UserRow key={user.user_id} user={user} onEdit={() => handleOpenModal(user)} onView={() => handleOpenModal(user)} />}
              renderCard={(user) => <MobileUserCard key={user.user_id} user={user} onEdit={() => handleOpenModal(user)} />}
              minWidth="800px"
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
      </div>

      <UserModal isOpen={isModalOpen} onClose={() => { setIsModalOpen(false); setEditingUser(null); }}
        editingUser={editingUser} users={users} onSuccess={fetchUsers} />
    </div>
  );
};

export default Settings;
